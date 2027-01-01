// src/sensor_fusion.js — Волна B: слияние сенсоров нативно на MGRS.
// Контрбатарейный радар (КБР): зона вылета и приблизительное место прилёта, уточнение по
// визуальному подтверждению прилёта. РТР: пеленгация и триангуляция с радиогоризонтом и рельефом.
// Слияние независимых источников наблюдения с доктринальным ограничением классификации:
// 1 источник — только обобщённый класс цели, 2–3 независимых источника — эшелон и образец.
//
// Чистый ES-модуль без DOM и без node:. Состояние сериализуемо в JSON. Случайность только
// из ./rng.js (детерминированно). Все зоны — непрерывные метрические эллипсы в координатах MGRS.

import CATALOG from "../data/comms_ew_radar_uav.json" with { type: "json" };
import TRACKER_PARAMS from "../data/sensor_fusion_params.json" with { type: "json" };
import { toUtm, describePosition, distanceMeters, azimuthDeg, offsetMeters, latLonToUtm, utmToLatLon } from "./mgrs.js";
import { computeLineOfSight } from "./physical_los.js";
import { createRng, hashSeed } from "./rng.js";
import { getActiveAoGridFrame } from "./terrain_dem.js";
import { withBattleFrame, scopedBattleFrame, missingBattleFrame, contextBattleFrame, plainBattleFrame } from "./battle_grid_frame.js";

export const SENSOR_FUSION_VERSION = "1.0.0";
export const RENDER_STYLE_UNCERTAIN = "pale_red_dashed";
export const RADIO_HORIZON_FACTOR = 3.57;
export const DEFAULT_CORRELATION_RADIUS_M = 350;
export const SENSOR_FUSION_TRACKER_LIMITS = Object.freeze({
  ghostExpireTurns: TRACKER_PARAMS?.tracker?.ghostExpireTurns?.value ?? 6,
  maxTrackObservations: TRACKER_PARAMS?.tracker?.maxTrackObservations?.value ?? 8,
  maxObserverHistoryPerObserver: TRACKER_PARAMS?.tracker?.maxObserverHistoryPerObserver?.value ?? 16,
  maxClassificationHistoryPerTrack: TRACKER_PARAMS?.tracker?.maxClassificationHistoryPerTrack?.value ?? 8,
  maxRetiredTracks: TRACKER_PARAMS?.tracker?.maxRetiredTracks?.value ?? 64,
  maxSimilarGhostsInLog: TRACKER_PARAMS?.tracker?.maxSimilarGhostsInLog?.value ?? 3,
  maxCorrelatedGhostsPerTrack: TRACKER_PARAMS?.tracker?.maxCorrelatedGhostsPerTrack?.value ?? 8,
});

const DEG = Math.PI / 180;
// Сетка боя: явно заданная боем сетка AO, иначе сетка, выведенная из геопривязанных точек вызова.
let INFERRED_FRAME = null;

function battleFrame() {
  const f = scopedBattleFrame() ?? getActiveAoGridFrame();
  if (!f || !Number.isInteger(f.zone)) return null;
  return { zone: f.zone, hemisphere: f.hemisphere === "S" ? "S" : "N" };
}

function currentFrame() {
  return battleFrame() ?? INFERRED_FRAME ?? missingBattleFrame("sensor_fusion");
}

function adoptFrame(u) {
  if (battleFrame() || INFERRED_FRAME || !u || !Number.isInteger(u.zone)) return;
  INFERRED_FRAME = { zone: u.zone, hemisphere: u.hemisphere === "S" ? "S" : "N" };
}

function projectInto(u, f) {
  const h = u.hemisphere === "S" ? "S" : "N";
  if (u.zone === f.zone && h === f.hemisphere) return { e: u.eastingM, n: u.northingM };
  const ll = utmToLatLon(u.zone, h, u.eastingM, u.northingM);
  const re = latLonToUtm(ll.lat, ll.lon, { zone: f.zone });
  let n = re.northingM;
  if (f.hemisphere === "N" && re.hemisphere === "S") n -= 10000000;
  if (f.hemisphere === "S" && re.hemisphere === "N") n += 10000000;
  return { e: re.eastingM, n };
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------ справочник

export function getSensorCatalog() {
  INFERRED_FRAME = null;
  return CATALOG;
}

export function listCounterBatteryRadars() {
  INFERRED_FRAME = null;
  return (CATALOG.cbr ?? []).map((r) => ({ ...r }));
}

export function listSigintStations() {
  INFERRED_FRAME = null;
  return (CATALOG.sigint ?? []).map((r) => ({ ...r }));
}

// ------------------------------------------------------------------ позиции

/** Позиция любого поддерживаемого формата -> { e, n } в сетке UTM текущего боя. */
export function toGrid(pos) {
  INFERRED_FRAME = null;
  if (pos === null || pos === undefined) throw new TypeError("Позиция не задана");
  if (typeof pos === "object" && !Array.isArray(pos)) {
    if (pos.center && typeof pos.mgrs !== "string" && typeof pos.eastingM !== "number" && typeof pos.easting !== "number"
        && typeof pos.lat !== "number" && !pos.utm) return toGrid(pos.center);
    if (typeof pos.easting === "number" && typeof pos.northing === "number" && pos.zone === undefined
        && typeof pos.eastingM !== "number" && typeof pos.lat !== "number" && typeof pos.mgrs !== "string" && !pos.utm) {
      return { e: pos.easting, n: pos.northing };
    }
    if (typeof pos.eastingM === "number" && typeof pos.northingM === "number" && pos.zone === undefined
        && typeof pos.lat !== "number" && !pos.utm) {
      return { e: pos.eastingM, n: pos.northingM };
    }
    if (typeof pos.x === "number" && typeof pos.y === "number" && typeof pos.lat !== "number"
        && pos.eastingM === undefined && pos.easting === undefined) return { e: pos.x, n: pos.y };
    if (typeof pos.e === "number" && typeof pos.n === "number" && typeof pos.lat !== "number") return { e: pos.e, n: pos.n };
    for (const k of ["position", "pos", "location"]) {
      if (pos[k] !== undefined && pos[k] !== pos && typeof pos.mgrs !== "string" && typeof pos.lat !== "number"
          && pos.eastingM === undefined && pos.easting === undefined && !pos.utm) return toGrid(pos[k]);
    }
  }
  let p = pos;
  if (typeof p === "object" && p.utm && typeof p.utm === "object" && typeof p.utm.easting === "number" && typeof p.utm.eastingM !== "number") {
    p = { ...p, utm: { ...p.utm, eastingM: p.utm.easting, northingM: p.utm.northing } };
  }
  if (typeof p === "object" && !p.utm && !p.pose && typeof p.easting === "number" && typeof p.northing === "number"
      && p.zone !== undefined && typeof p.eastingM !== "number") {
    p = { zone: p.zone, hemisphere: p.hemisphere ?? currentFrame().hemisphere, eastingM: p.easting, northingM: p.northing };
  }
  const u = toUtm(p);
  adoptFrame(u);
  return projectInto(u, currentFrame());
}

function gridPoint(e, n) {
  const f = currentFrame();
  const d = describePosition({ zone: f.zone, hemisphere: f.hemisphere, eastingM: e, northingM: n });
  return {
    eastingM: r2(e), northingM: r2(n), easting: r2(e), northing: r2(n),
    zone: f.zone, hemisphere: f.hemisphere, mgrs: d.mgrs, lat: d.lat, lon: d.lon,
  };
}

const dist = (a, b) => Math.hypot(b.e - a.e, b.n - a.n);
function bearing(a, b) {
  let d = Math.atan2(b.e - a.e, b.n - a.n) / DEG;
  if (d < 0) d += 360;
  return d % 360;
}
function angDiff(a, b) {
  let d = ((a - b) % 360 + 540) % 360 - 180;
  return d;
}
const unit = (azDeg) => ({ e: Math.sin(azDeg * DEG), n: Math.cos(azDeg * DEG) });

// ------------------------------------------------------------------ рельеф

function elevationSampler(env) {
  if (!env) return null;
  if (typeof env === "function") return (e, n) => env(e, n);
  if (typeof env.elevationAt === "function") {
    return (e, n) => {
      const v = env.elevationAt(e, n);
      if (Number.isFinite(v)) return v;
      const w = env.elevationAt({ easting: e, northing: n });
      return Number.isFinite(w) ? w : 0;
    };
  }
  const t = env.terrain;
  if (typeof t === "function") return (e, n) => t(e, n);
  if (t && typeof t === "object" && typeof t.elevationAt === "function") {
    return (e, n) => {
      const v = t.elevationAt({ easting: e, northing: n });
      if (Number.isFinite(v)) return v;
      const w = t.elevationAt(e, n);
      return Number.isFinite(w) ? w : 0;
    };
  }
  return null;
}

function groundAt(sampler, p) {
  if (!sampler) return 0;
  const v = sampler(p.e, p.n);
  return Number.isFinite(v) ? v : 0;
}

/**
 * Проверка радиовидимости точки в воздухе (абсолютная высота altB) из точки A (абсолютная высота altA)
 * с учётом рельефа и кривизны Земли с радиорефракцией (эффективный радиус 4/3 R).
 */
function rayClear(A, altA, B, altB, sampler, obstacles, stepM = 20) {
  const D = dist(A, B);
  if (D < 1) return { clear: true, blockedAtM: null, minClearanceM: null };
  const n = Math.max(2, Math.ceil(D / stepM));
  let minClear = Infinity;
  let blockedAt = null;
  for (let i = 1; i < n; i++) {
    const f = i / n;
    const x = D * f;
    const p = { e: A.e + (B.e - A.e) * f, n: A.n + (B.n - A.n) * f };
    let top = groundAt(sampler, p);
    for (const o of obstacles) {
      if (Math.hypot(o.c.e - p.e, o.c.n - p.n) <= o.r) top = Math.max(top, groundAt(sampler, p) + o.h);
    }
    const bulge = (x * (D - x)) / (2 * 6371000 * 1.333);
    const ray = altA + (altB - altA) * f - bulge;
    const cl = ray - top;
    if (cl < minClear) minClear = cl;
    if (cl < 0 && blockedAt === null) blockedAt = x;
  }
  return { clear: blockedAt === null, blockedAtM: blockedAt === null ? null : r1(blockedAt), minClearanceM: r1(minClear) };
}

function envObstacles(env) {
  const out = [];
  if (!env || typeof env !== "object") return out;
  const lists = [env.obstacles, env.terrain && typeof env.terrain === "object" ? env.terrain.obstacles : null];
  for (const l of lists) {
    if (!Array.isArray(l)) continue;
    for (const o of l) {
      if (!o) continue;
      const type = String(o.type ?? o.kind ?? "").toLowerCase();
      if (type === "forest" || type === "лес") continue; // лес для радиоволн не жёсткая преграда на этих дистанциях
      try {
        if (o.polygon && Array.isArray(o.polygon) && o.polygon.length) {
          const pts = o.polygon.map((q) => toGrid(q));
          const c = { e: pts.reduce((s, q) => s + q.e, 0) / pts.length, n: pts.reduce((s, q) => s + q.n, 0) / pts.length };
          const r = o.radiusM ?? Math.max(...pts.map((q) => Math.hypot(q.e - c.e, q.n - c.n)));
          out.push({ c, r, h: o.heightM ?? 8 });
        } else if (o.position !== undefined || o.center !== undefined || typeof o.eastingM === "number" || typeof o.mgrs === "string") {
          out.push({ c: toGrid(o.position ?? o.center ?? o), r: o.radiusM ?? 30, h: o.heightM ?? 8 });
        }
      } catch { /* пропускаем нераспознанное препятствие */ }
    }
  }
  return out;
}

function losViaPhysicalLos(A, hA, B, hB, sampler) {
  // Дополнительная сверка через src/physical_los.js (непрерывная LOS с кривизной Земли).
  if (!sampler) return null;
  try {
    const D = dist(A, B);
    const res = computeLineOfSight({
      observer: { zone: currentFrame().zone, hemisphere: currentFrame().hemisphere, eastingM: A.e, northingM: A.n },
      target: { zone: currentFrame().zone, hemisphere: currentFrame().hemisphere, eastingM: B.e, northingM: B.n },
      observerEyeHeightM: hA,
      targetSilhouetteHeightM: Math.max(0.1, hB),
      targetSilhouetteBottomM: Math.max(0, hB - 0.1),
      terrain: { elevationAt: (x, p) => (p ? sampler(p.eastingM ?? p.easting, p.northingM ?? p.northing) : sampler(A.e + (B.e - A.e) * (D > 0 ? x / D : 0), A.n + (B.n - A.n) * (D > 0 ? x / D : 0))) },
      earthCurvature: true,
      refractionK: 0.25,
      sampleStepM: 20,
    });
    return res.hasLOS;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ детерминированная случайность

function rngFor(seed, ...parts) {
  const base = seed === undefined || seed === null ? 1 : seed;
  const key = parts.map((p) => (typeof p === "number" ? p.toFixed(2) : String(p))).join("|");
  return createRng(base, undefined, 0).fork(key);
}

/** Приблизительно нормальное отклонение (сумма 4 равномерных), sigma = 1. */
function gauss(rng) {
  return (rng.next() + rng.next() + rng.next() + rng.next() - 2) * Math.sqrt(3);
}

// ------------------------------------------------------------------ эллипсы

function makeZone(center, semiMajorM, semiMinorM, orientationDeg, extra = {}) {
  const a = Math.max(semiMajorM, semiMinorM);
  const b = Math.min(semiMajorM, semiMinorM);
  let o = orientationDeg;
  if (semiMinorM > semiMajorM) o += 90;
  o = ((o % 180) + 180) % 180;
  return {
    center: gridPoint(center.e, center.n),
    semiMajorM: r1(a),
    semiMinorM: r1(b),
    orientationDeg: r1(o),
    areaM2: Math.round(Math.PI * a * b),
    renderStyle: RENDER_STYLE_UNCERTAIN,
    ...extra,
  };
}

// ================================================================== КБР

function resolveRadar(radar) {
  const r = typeof radar === "string" ? { id: radar } : (radar ?? {});
  const id = r.radarId ?? r.typeId ?? r.specId ?? r.id;
  const spec = (CATALOG.cbr ?? []).find((c) => c.id === id) ?? null;
  const pos = r.position ?? r.pos ?? r.mgrs ?? null;
  if (pos === null) throw new TypeError("Позиция РЛС КБР не задана");
  const pick = (k, d) => (typeof r[k] === "number" ? r[k] : (spec && typeof spec[k] === "number" ? spec[k] : d));
  return {
    id: r.id ?? id ?? "cbr",
    specId: spec?.id ?? null,
    name: r.name ?? spec?.name ?? "РЛС КБР",
    side: r.side ?? spec?.side ?? null,
    sensorType: r.sensorType ?? spec?.sensorType ?? "radar",
    grid: toGrid(pos),
    rangeKm: pick("rangeKm", 15),
    mortarRangeKm: pick("mortarRangeKm", pick("rangeKm", 15)),
    artyRangeKm: pick("artyRangeKm", pick("rangeKm", 15)),
    mlrsRangeKm: pick("mlrsRangeKm", pick("artyRangeKm", pick("rangeKm", 15))),
    sectorDeg: pick("azimuthDeg", 360),
    facingDeg: typeof r.facingDeg === "number" ? r.facingDeg : (typeof r.boresightDeg === "number" ? r.boresightDeg : (typeof r.sectorCenterDeg === "number" ? r.sectorCenterDeg : null)),
    cepM: pick("cepM", 40),
    antennaHeightM: pick("antennaHeightM", 4),
    active: r.active !== false,
  };
}

function weaponKind(shot) {
  const w = String(shot.weaponType ?? shot.weapon ?? shot.kind ?? shot.ammoSystem ?? "artillery").toLowerCase();
  if (/mortar|мином/.test(w)) return "mortar";
  if (/mlrs|рсзо|град|ураган|смерч|himars/.test(w)) return "mlrs";
  return "artillery";
}

const WEAPON_RU = { mortar: "миномёт", artillery: "артиллерия", mlrs: "РСЗО" };

function apexFor(kind, rangeM, override) {
  if (typeof override === "number") return override;
  if (kind === "mortar") return Math.max(150, rangeM * 0.45);
  if (kind === "mlrs") return Math.max(200, rangeM * 0.2);
  return Math.max(100, rangeM * 0.16);
}

function buildTrajectory(L, I, kind, apexM, gL, gI, samples = 24) {
  const D = dist(L, I);
  const pts = [];
  for (let i = 0; i <= samples; i++) {
    const f = i / samples;
    const p = { e: L.e + (I.e - L.e) * f, n: L.n + (I.n - L.n) * f };
    const ground = gL + (gI - gL) * f;
    pts.push({ ...gridPoint(p.e, p.n), distanceM: r1(D * f), heightAboveGroundM: r1(4 * apexM * f * (1 - f)), altitudeM: r1(ground + 4 * apexM * f * (1 - f)) });
  }
  return {
    points: pts,
    azimuthDeg: r1(bearing(L, I)),
    backAzimuthDeg: r1(bearing(I, L)),
    apexM: r1(apexM),
    distanceM: r1(D),
    weaponKind: kind,
  };
}

/**
 * Обнаружение артиллерийского/миномётного выстрела контрбатарейным радаром.
 * radar: id из справочника или объект { radarId|id, position, facingDeg?, antennaHeightM?, cepM?, ... }.
 * shot: { launchPos|origin, impactPos|target, weaponType?, apexM?, turn? }.
 * options: { env?, seed?, radar? }.
 */
export function trackArtilleryShot(radar, shot, options = {}) {
  return withBattleFrame({ contexts: [options, radar, shot], active: getActiveAoGridFrame(), sources: [radar, options?.radar, shot?.launchPos, shot?.origin, shot?.from, shot?.firingPos, shot?.launch, shot?.impactPos, shot?.target, shot?.to, shot?.impact] }, () => trackArtilleryShotWithBattleFrame(radar, shot, options));
}

function trackArtilleryShotWithBattleFrame(radar, shot, options = {}) {
  INFERRED_FRAME = null;
  const R = resolveRadar(radar ?? options.radar);
  const s = shot ?? {};
  const launchRaw = s.launchPos ?? s.origin ?? s.from ?? s.firingPos ?? s.launch;
  const impactRaw = s.impactPos ?? s.target ?? s.to ?? s.impact;
  if (launchRaw === undefined || impactRaw === undefined) throw new TypeError("Выстрел: нужны launchPos и impactPos");
  const L = toGrid(launchRaw);
  const I = toGrid(impactRaw);
  const kind = weaponKind(s);
  const logEntries = [];
  const sampler = elevationSampler(options.env);
  const obstacles = envObstacles(options.env);
  const turn = s.turn ?? options.turn ?? null;

  const fail = (reason, code) => {
    logEntries.push("КБР «" + R.name + "»: выстрел (" + WEAPON_RU[kind] + ") не засечён — " + reason + ".");
    return { detected: false, code, reason, radarId: R.id, logEntries };
  };
  if (!R.active) return fail("станция выключена", "inactive");

  const dRadar = dist(R.grid, L);
  const maxRangeM = (kind === "mortar" ? R.mortarRangeKm : kind === "mlrs" ? R.mlrsRangeKm : R.artyRangeKm) * 1000;
  if (dRadar > maxRangeM) return fail("огневая позиция вне дальности обнаружения (" + Math.round(dRadar) + " м > " + Math.round(maxRangeM) + " м)", "out_of_range");

  const azToGun = bearing(R.grid, L);
  if (R.sectorDeg < 360 && R.facingDeg !== null) {
    const off = Math.abs(angDiff(azToGun, R.facingDeg));
    if (off > R.sectorDeg / 2) return fail("огневая позиция вне сектора обзора (отклонение " + Math.round(off) + "° при секторе " + Math.round(R.sectorDeg) + "°)", "out_of_sector");
  }

  const shotRange = dist(L, I);
  const apexM = apexFor(kind, shotRange, s.apexM);
  const gL = groundAt(sampler, L);
  const gI = groundAt(sampler, I);
  const traj = buildTrajectory(L, I, kind, apexM, gL, gI);
  const radarGround = groundAt(sampler, R.grid);
  const radarAlt = radarGround + R.antennaHeightM;

  // Видимость баллистической дуги: доля точек траектории, наблюдаемых радаром над рельефом.
  let visible = 0;
  let checked = 0;
  let firstBlocked = null;
  const arcVis = [];
  for (const p of traj.points) {
    const P = { e: p.eastingM, n: p.northingM };
    if (dist(R.grid, P) < 1) { visible++; checked++; arcVis.push(true); continue; }
    const rc = rayClear(R.grid, radarAlt, P, p.altitudeM, sampler, obstacles, 25);
    checked++;
    arcVis.push(rc.clear);
    if (rc.clear) visible++;
    else if (firstBlocked === null) firstBlocked = rc.blockedAtM;
  }
  const visibleFraction = checked ? visible / checked : 1;
  traj.points.forEach((p, i) => { p.visibleToRadar = arcVis[i]; });
  traj.visibleFraction = r3(visibleFraction);
  // Восходящая ветвь у огневой позиции: именно по ней КБР экстраполирует точку вылета.
  const ascCount = Math.max(1, Math.ceil(arcVis.length * 0.4));
  const ascendingVisibleFraction = arcVis.slice(0, ascCount).filter(Boolean).length / ascCount;
  traj.ascendingVisibleFraction = r3(ascendingVisibleFraction);

  // Акустический комплекс не требует радиовидимости дуги (пеленгует звук выстрела), но рельеф глушит звук частично.
  const acoustic = R.sensorType === "acoustic";
  if (!acoustic && (visibleFraction < 0.12 || ascendingVisibleFraction < 0.2)) {
    return fail("баллистическая дуга закрыта рельефом (видно " + Math.round(visibleFraction * 100) + "% дуги)", "arc_masked");
  }
  // Наземная LOS от радара до огневой позиции — справочно.
  const groundLos = sampler ? rayClear(R.grid, radarAlt, L, gL + 2, sampler, obstacles, 25).clear : null;

  const rangeFactor = 1 + 0.8 * (dRadar / Math.max(1, maxRangeM));
  const visFactor = acoustic ? 1.3 : 1 + 0.8 * (1 - visibleFraction) + 0.8 * (1 - ascendingVisibleFraction);
  const cep = R.cepM * rangeFactor * visFactor;

  const rng = rngFor(options.seed ?? s.seed, "cbr", R.id, L.e, L.n, I.e, I.n, turn ?? 0);
  const trajAz = bearing(L, I);
  const u = unit(trajAz);
  const v = { e: u.n, n: -u.e };

  // Ошибка оценки точки вылета: вдоль траектории (обратная экстраполяция) больше, поперёк — меньше.
  const sigAlong = cep * 1.1;
  const sigCross = cep * 0.55;
  const errAlong = gauss(rng) * sigAlong;
  const errCross = gauss(rng) * sigCross;
  const estL = { e: L.e + u.e * errAlong + v.e * errCross, n: L.n + u.n * errAlong + v.n * errCross };

  const launchSemiMajor = Math.max(25, cep * 2.2);
  const launchSemiMinor = Math.max(15, cep * 1.15);
  const launchZone = makeZone(estL, launchSemiMajor, launchSemiMinor, trajAz, { kind: "launch_zone", label: "Вероятная зона вылета (КБР)" });

  // Приблизительное место прилёта: радар экстраполирует нисходящую ветвь, ошибка больше.
  const impErrScale = cep * 1.6 * rangeFactor;
  const impAlong = gauss(rng) * impErrScale * 1.1;
  const impCross = gauss(rng) * impErrScale * 0.6;
  const estI = { e: I.e + u.e * impAlong + v.e * impCross, n: I.n + u.n * impAlong + v.n * impCross };
  const impactZone = makeZone(estI, Math.max(30, impErrScale * 2.4), Math.max(20, impErrScale * 1.25), trajAz, { kind: "impact_zone", label: "Приблизительное место прилёта (КБР)" });

  const launchCenterErrorM = dist(estL, L);
  logEntries.push(
    "КБР «" + R.name + "»: засечён выстрел (" + WEAPON_RU[kind] + ") на удалении " + Math.round(dRadar) + " м, видно " + Math.round(visibleFraction * 100)
    + "% баллистической дуги. Вероятная зона вылета " + launchZone.center.mgrs + " (полуоси " + Math.round(launchZone.semiMajorM) + "×" + Math.round(launchZone.semiMinorM)
    + " м), приблизительное место прилёта " + impactZone.center.mgrs + ".",
  );

  return {
    detected: true,
    kind: "cbr_track",
    trackId: "cbr_" + hashSeed([R.id, L.e.toFixed(1), L.n.toFixed(1), I.e.toFixed(1), I.n.toFixed(1), String(turn ?? 0), String(options.seed ?? s.seed ?? 1)].join("|")).toString(16),
    radarId: R.id,
    radarName: R.name,
    radarSide: R.side,
    sensorType: R.sensorType,
    turn,
    weaponKind: kind,
    distanceToLaunchM: r1(dRadar),
    azimuthToLaunchDeg: r1(azToGun),
    arcVisibleFraction: r3(visibleFraction),
    groundLosToLaunch: groundLos,
    launchZone,
    impactZone,
    trajectory: traj,
    impactConfirmed: false,
    impactExactPos: null,
    launchCenterErrorM: r1(launchCenterErrorM),
    estimatedCepM: r1(cep),
    classification: { classificationLevel: "generic", targetClass: "artillery", targetClassRu: "Пушка/Артиллерия", echelon: null, model: null },
    // Служебные данные для детерминированного уточнения (фактические точки выстрела известны движку).
    _truth: { launch: gridPoint(L.e, L.n), impact: gridPoint(I.e, I.n), launchGroundM: r1(gL), impactGroundM: r1(gI) },
    seed: options.seed ?? s.seed ?? null,
    refinements: [],
    logEntries,
  };
}

export const detectCounterBatteryShot = trackArtilleryShot;

const OBSERVER_RU = { ground_observer: "наземный наблюдатель", uav: "воздушная разведка (БпЛА)", aerial_recon: "воздушная разведка", drone: "БпЛА" };

function normalizeObserver(src) {
  if (!src) return null;
  const t = typeof src === "string" ? src : (src.sourceType ?? src.type ?? src.kind ?? src.observerType ?? "");
  const k = String(t).toLowerCase();
  if (["ground_observer", "ground", "observer", "forward_observer", "наземный наблюдатель"].includes(k)) return "ground_observer";
  if (["uav", "drone", "aerial_recon", "aerial", "бпла"].includes(k)) return "uav";
  return k || null;
}

/**
 * Визуальное подтверждение места прилёта наземными силами или воздушной разведкой.
 * Точка прилёта фиксируется точно, обратная баллистическая траектория и зона вылета сужаются.
 */
export function refineCbrTrackWithVisualConfirmation(track, visualImpactPos, observerSource = "ground_observer") {
  return withBattleFrame({ contexts: [track], active: getActiveAoGridFrame(), sources: [track?.launchZone?.center, visualImpactPos, track] }, () => refineCbrTrackWithVisualConfirmationWithBattleFrame(track, visualImpactPos, observerSource));
}

function refineCbrTrackWithVisualConfirmationWithBattleFrame(track, visualImpactPos, observerSource = "ground_observer") {
  INFERRED_FRAME = null;
  if (!track || track.detected === false) {
    return { ...(track ?? {}), refined: false, reason: "Нет трека КБР для уточнения", logEntries: [...(track?.logEntries ?? []), "Уточнение КБР невозможно: трек отсутствует или выстрел не был засечён."] };
  }
  const obs = normalizeObserver(observerSource);
  const logEntries = [...(track.logEntries ?? [])];
  if (obs !== "ground_observer" && obs !== "uav") {
    logEntries.push("Уточнение КБР отклонено: источник «" + (obs ?? "не указан") + "» не даёт визуального подтверждения прилёта.");
    return { ...track, refined: false, reason: "Источник не является визуальным подтверждением", logEntries };
  }
  const V = toGrid(visualImpactPos);
  const truth = track._truth ?? null;
  const trueL = truth ? { e: truth.launch.eastingM, n: truth.launch.northingM } : null;
  const estL = { e: track.launchZone.center.eastingM, n: track.launchZone.center.northingM };

  // Сужение осей: детерминированно на 45–65 %, сильнее при хорошей видимости дуги и для визуального БпЛА.
  const vis = typeof track.arcVisibleFraction === "number" ? track.arcVisibleFraction : 1;
  let shrink = 0.45 + 0.15 * vis + (obs === "uav" ? 0.05 : 0);
  shrink = clamp(shrink, 0.45, 0.65);
  const keep = 1 - shrink;

  let newL;
  if (trueL) {
    // Подтверждённый прилёт задаёт точный вектор обратной траектории: центр подтягивается к фактической точке вылета.
    const pull = 0.55 + 0.2 * vis;
    newL = { e: estL.e + (trueL.e - estL.e) * pull, n: estL.n + (trueL.n - estL.n) * pull };
  } else {
    // Без якоря: сдвигаем центр вдоль подтверждённого направления «прилёт → вылет» пропорционально сужению.
    const oldI = { e: track.impactZone.center.eastingM, n: track.impactZone.center.northingM };
    const shift = { e: V.e - oldI.e, n: V.n - oldI.n };
    newL = { e: estL.e + shift.e * keep, n: estL.n + shift.n * keep };
  }

  const newMajor = Math.max(10, track.launchZone.semiMajorM * keep);
  const newMinor = Math.max(8, track.launchZone.semiMinorM * keep);
  let orient = track.launchZone.orientationDeg;
  if (trueL && dist(V, trueL) > 1) orient = bearing(V, trueL);
  else if (dist(V, newL) > 1) orient = bearing(V, newL);
  const launchZone = makeZone(newL, newMajor, newMinor, orient, { kind: "launch_zone", label: "Уточнённая зона вылета (КБР + визуальное подтверждение)" });

  const exact = gridPoint(V.e, V.n);
  const impactZone = makeZone(V, 10, 10, 0, { kind: "impact_zone", label: "Подтверждённая точка прилёта", confirmed: true });

  const kind = track.weaponKind ?? "artillery";
  const shotRange = trueL ? dist(trueL, V) : dist(newL, V);
  const apexM = track.trajectory?.apexM ?? apexFor(kind, shotRange);
  const gL = truth?.launchGroundM ?? 0;
  const gI = truth?.impactGroundM ?? 0;
  const refinedTraj = buildTrajectory(newL, V, kind, apexM, gL, gI);
  refinedTraj.reversed = true;
  refinedTraj.narrowed = true;
  refinedTraj.previousLaunchCenter = track.launchZone.center;

  const prevErr = trueL ? dist(estL, trueL) : (track.launchCenterErrorM ?? null);
  const newErr = trueL ? dist(newL, trueL) : null;
  const obsRu = OBSERVER_RU[obs] ?? obs;
  const srcName = typeof observerSource === "object" && observerSource ? (observerSource.sourceId ?? observerSource.id ?? null) : null;
  logEntries.push(
    "Визуальное подтверждение прилёта (" + obsRu + (srcName ? " " + srcName : "") + "): точка прилёта зафиксирована точно — " + exact.mgrs
    + ". Обратная баллистическая траектория уточнена, эллипс зоны вылета КБР сужен на " + Math.round(shrink * 100) + "% (полуоси "
    + Math.round(track.launchZone.semiMajorM) + "×" + Math.round(track.launchZone.semiMinorM) + " → " + Math.round(launchZone.semiMajorM) + "×" + Math.round(launchZone.semiMinorM)
    + " м), центр " + launchZone.center.mgrs + ".",
  );

  return {
    ...track,
    refined: true,
    launchZone,
    impactZone,
    trajectory: refinedTraj,
    impactConfirmed: true,
    impactExactPos: exact,
    impactConfirmationSource: obs,
    launchCenterErrorM: newErr === null ? track.launchCenterErrorM : r1(newErr),
    previousLaunchZone: track.launchZone,
    previousImpactZone: track.impactZone,
    launchShrinkFraction: r3(shrink),
    refinements: [...(track.refinements ?? []), { source: obs, sourceId: srcName, impact: exact, shrinkFraction: r3(shrink), previousCenterErrorM: prevErr === null ? null : r1(prevErr), centerErrorM: newErr === null ? null : r1(newErr) }],
    logEntries,
  };
}

// ================================================================== РТР

/** Радиогоризонт, км: d ≈ 3.57·(√h1 + √h2), высоты антенн в метрах над местным рельефом. */
export function radioHorizonKm(h1M, h2M) {
  INFERRED_FRAME = null;
  return RADIO_HORIZON_FACTOR * (Math.sqrt(Math.max(0, h1M)) + Math.sqrt(Math.max(0, h2M)));
}
export function radioHorizonM(h1M, h2M) {
  INFERRED_FRAME = null;
  return 1000 * radioHorizonKm(h1M, h2M);
}

// ------------------------------------------------------------------ высота установки поста РТР / излучателя

/** Типовые высоты установки поста наблюдения, сенсора или антенны над местным рельефом, м. */
export const SENSOR_MOUNT_HEIGHTS_M = Object.freeze({
  trench: 1.0,
  standing: 1.7,
  upper_floor: 10,
  tower: 20,
  mast: 15,
});

const MOUNT_ALIASES = Object.freeze({
  trench: "trench", dug_in: "trench", foxhole: "trench", "окоп": "trench",
  standing: "standing", stand: "standing", ground: "standing", "стоя": "standing",
  upper_floor: "upper_floor", upperfloor: "upper_floor", floor: "upper_floor", building: "upper_floor", roof: "upper_floor",
  "верхний этаж": "upper_floor", "этаж": "upper_floor", "крыша": "upper_floor",
  tower: "tower", watchtower: "tower", "вышка": "tower",
  mast: "mast", "мачта": "mast",
});

export function normalizeMountType(m) {
  INFERRED_FRAME = null;
  if (m === undefined || m === null || m === "") return null;
  return MOUNT_ALIASES[String(m).toLowerCase().trim()] ?? null;
}

function explicitMountHeightM(o) {
  if (!o || typeof o !== "object") return null;
  if (typeof o.observerHeightM === "number") return o.observerHeightM;
  if (typeof o.mountHeightM === "number") return o.mountHeightM;
  const mt = normalizeMountType(o.mountType ?? o.sensorMount ?? o.mount);
  return mt ? SENSOR_MOUNT_HEIGHTS_M[mt] : null;
}

/**
 * Высота установки поста/сенсора/антенны, м.
 * Приоритет: observerHeightM -> antennaHeightM -> mountHeightM -> mountType -> fallback (по умолчанию 1.7).
 */
export function resolveObserverHeightM(observer = {}, opts = {}) {
  INFERRED_FRAME = null;
  const o = observer ?? {};
  if (typeof o.observerHeightM === "number") return o.observerHeightM;
  if (typeof opts.observerHeightM === "number") return opts.observerHeightM;
  if (typeof o.antennaHeightM === "number") return o.antennaHeightM;
  const m = explicitMountHeightM({ mountHeightM: o.mountHeightM, mountType: o.mountType ?? o.sensorMount ?? o.mount ?? opts.mountType });
  if (m !== null) return m;
  if (typeof opts.fallback === "number") return opts.fallback;
  return SENSOR_MOUNT_HEIGHTS_M.standing;
}

// ------------------------------------------------------------------ активные РЛС разведки движения (GMTI) для РТР

export function listGmtiRadars() {
  INFERRED_FRAME = null;
  return (CATALOG.gmti_radars ?? []).map((r) => ({ ...r }));
}

const GMTI_ALIASES = Object.freeze({
  fara_vr: "fara_vr", fara: "fara_vr", "фара": "fara_vr", "фара-вр": "fara_vr",
  kredo_m1: "kredo_m1", kredo: "kredo_m1", "кредо": "kredo_m1", "кредо-м1": "kredo_m1",
  go12_radar: "go12_radar", go12: "go12_radar", go_12: "go12_radar", ground_observer_12: "go12_radar",
});

export function resolveGmtiRadar(radar) {
  INFERRED_FRAME = null;
  const r = typeof radar === "string" ? { radarId: radar } : (radar ?? {});
  const rawId = r.radarId ?? r.gmtiRadarId ?? r.typeId ?? r.specId ?? r.model ?? r.id ?? null;
  const key = rawId === null ? null : (GMTI_ALIASES[String(rawId).toLowerCase().trim()] ?? String(rawId));
  const spec = (CATALOG.gmti_radars ?? []).find((c) => c.id === key) ?? null;
  if (!spec) return null;
  return { ...spec, ...r, specId: spec.id, name: r.name ?? spec.name };
}

/**
 * РТР против активной наземной РЛС разведки движения (GMTI).
 * Излучает только при active === true (по умолчанию РЛС выключена). Учитывает высоту установки
 * РЛС и постов РТР (observerHeightM / mountType), радиогоризонт и складки рельефа.
 */
export function detectActiveGmtiRadarBySigint(stations, radar, options = {}) {
  return withBattleFrame({ contexts: [options, radar], active: getActiveAoGridFrame(), sources: [stations, radar] }, () => detectActiveGmtiRadarBySigintWithBattleFrame(stations, radar, options));
}

function detectActiveGmtiRadarBySigintWithBattleFrame(stations, radar, options = {}) {
  INFERRED_FRAME = null;
  const spec = resolveGmtiRadar(radar);
  const rd = typeof radar === "object" && radar ? radar : {};
  const active = rd.active === true || (rd.active === undefined && rd.radarActive === true);
  const name = spec?.name ?? "РЛС разведки движения";
  if (!spec) {
    return { kind: "gmti_sigint", detected: false, emitting: false, zone: null, method: null, bearings: [], reason: "unknown_radar",
      logEntries: ["РТР: неизвестная РЛС разведки движения — пеленгация невозможна."] };
  }
  if (!active || spec.emitsWhenActive === false) {
    return { kind: "gmti_sigint", radarId: spec.specId, radarName: name, active: false, emitting: false, detected: false,
      zone: null, method: null, bearings: [], detectingStations: 0, reason: "radar_inactive",
      logEntries: ["РТР: РЛС " + name + " не излучает (выключена) — признаков работы РЛС нет."] };
  }
  const pos = rd.position ?? rd.pos ?? rd.mgrs;
  const hEmit = typeof rd.observerHeightM === "number" ? rd.observerHeightM
    : (explicitMountHeightM(rd) ?? (typeof rd.antennaHeightM === "number" ? rd.antennaHeightM : (spec.antennaHeightM ?? 1.5)));
  const emitter = {
    position: pos,
    antennaHeightM: hEmit,
    powerW: typeof rd.emissionPowerW === "number" ? rd.emissionPowerW : (spec.emissionPowerW ?? 1),
    freqMHz: typeof rd.freqMHz === "number" ? rd.freqMHz : spec.freqMHz,
    seed: rd.seed,
  };
  const fix = locateSigintEmitter(stations, emitter, options);
  const logEntries = ["РТР: РЛС " + name + " работает на излучение (" + (spec.band ?? "") + "-диапазон, " + emitter.freqMHz + " МГц).", ...(fix.logEntries ?? [])];
  return {
    ...fix,
    kind: "gmti_sigint",
    radarId: spec.specId,
    radarName: name,
    active: true,
    emitting: true,
    emitterAntennaHeightM: hEmit,
    freqMHz: emitter.freqMHz,
    band: spec.band ?? null,
    reason: fix.detected ? "emission_detected" : "emission_not_detected",
    logEntries,
  };
}

export const locateActiveGmtiRadar = detectActiveGmtiRadarBySigint;

/** Коэффициенты горизонта: оптика/ИК < радиолокация < пассивная РТР. */
export const HORIZON_BAND_COEFFICIENTS = Object.freeze({
  optical: 1.06, optics: 1.06, ir: 1.06, thermal: 1.06,
  radar: 1.23, cbr: 1.23, gmti: 1.23,
  sigint: 1.5, passive_sigint: 1.5, rtr: 1.5,
});

export function horizonBandCoefficient(band = "radar") {
  INFERRED_FRAME = null;
  const k = HORIZON_BAND_COEFFICIENTS[String(band ?? "radar").toLowerCase().trim()];
  if (!k) throw new RangeError("Unknown horizon band: " + band);
  return k;
}

/** Горизонт по диапазону, км: коэффициент диапазона × 3.57·(√h1 + √h2). radioHorizonKm остаётся базовым (коэффициент 1). */
export function computeBandHorizonKm(h1M, h2M, band = "radar") {
  INFERRED_FRAME = null;
  return horizonBandCoefficient(band) * radioHorizonKm(h1M, h2M);
}
export function computeBandHorizonM(h1M, h2M, band = "radar") {
  INFERRED_FRAME = null;
  return 1000 * computeBandHorizonKm(h1M, h2M, band);
}

function resolveSigintStation(st, idx) {
  const s = typeof st === "string" ? { id: st } : (st ?? {});
  const id = s.stationId ?? s.typeId ?? s.specId ?? s.id;
  const spec = (CATALOG.sigint ?? []).find((c) => c.id === id) ?? null;
  const pos = s.position ?? s.pos ?? s.mgrs ?? null;
  if (pos === null) throw new TypeError("Позиция станции РТР не задана");
  const pick = (k, d) => (typeof s[k] === "number" ? s[k] : (spec && typeof spec[k] === "number" ? spec[k] : d));
  const mountH = explicitMountHeightM(s);
  return {
    id: s.id ?? id ?? "sigint_" + idx,
    specId: spec?.id ?? null,
    name: s.name ?? spec?.name ?? "станция РТР",
    side: s.side ?? spec?.side ?? null,
    grid: toGrid(pos),
    antennaHeightM: typeof s.observerHeightM === "number" ? s.observerHeightM
      : (typeof s.antennaHeightM === "number" ? s.antennaHeightM
        : (mountH !== null ? mountH : pick("antennaHeightM", spec?.platform ? 300 : 8))),
    mountType: normalizeMountType(s.mountType ?? s.sensorMount ?? s.mount),
    maxRangeM: typeof s.maxRangeM === "number" ? s.maxRangeM : pick("rangeKm", 20) * 1000,
    bearingErrorDeg: typeof s.bearingErrorDeg === "number" ? s.bearingErrorDeg : pick("dfAccuracyDeg", 2.5),
    bands: s.frequencyBandsMHz ?? spec?.frequencyBandsMHz ?? null,
    airborne: Boolean(s.airborne ?? spec?.platform),
    active: s.active !== false,
  };
}

function bandCovers(bands, freq) {
  if (!bands || !bands.length || typeof freq !== "number") return true;
  return bands.some(([a, b]) => freq >= a && freq <= b);
}

function dbmToW(dbm) { return Math.pow(10, (dbm - 30) / 10); }

/**
 * РТР: пеленгация излучающей цели станциями с учётом радиогоризонта, рельефа и дальности.
 * stations: массив станций (id справочника или объекты с position, antennaHeightM, maxRangeM, bearingErrorDeg, side).
 * emitter: { position, antennaHeightM?, powerW? | txPowerDbm?, freqMHz? | band? }.
 * options: { env?, seed? }.
 */
export function locateSigintEmitter(stations, emitter, options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [emitter, stations] }, () => locateSigintEmitterWithBattleFrame(stations, emitter, options));
}

function locateSigintEmitterWithBattleFrame(stations, emitter, options = {}) {
  INFERRED_FRAME = null;
  const list = (Array.isArray(stations) ? stations : [stations]).map(resolveSigintStation);
  const em = emitter ?? {};
  const E = toGrid(em.position ?? em.pos ?? em.mgrs ?? em);
  const sampler = elevationSampler(options.env);
  const obstacles = envObstacles(options.env);
  const emMountH = explicitMountHeightM(em);
  const h2 = typeof em.observerHeightM === "number" ? em.observerHeightM
    : (typeof em.antennaHeightM === "number" ? em.antennaHeightM : (emMountH !== null ? emMountH : 3));
  const powerW = typeof em.powerW === "number" ? em.powerW : (typeof em.txPowerDbm === "number" ? dbmToW(em.txPowerDbm) : 5);
  const freq = typeof em.freqMHz === "number" ? em.freqMHz : (typeof em.frequencyMHz === "number" ? em.frequencyMHz : null);
  const gE = groundAt(sampler, E);
  const logEntries = [];
  const bearings = [];

  list.forEach((S, idx) => {
    const D = dist(S.grid, E);
    const h1 = S.antennaHeightM;
    const horizonM = radioHorizonM(h1, h2);
    const powerFactor = clamp(Math.pow(Math.max(0.01, powerW) / 5, 0.25), 0.35, 2.5);
    const effRangeM = S.maxRangeM * powerFactor;
    const rec = {
      stationId: S.id, stationName: S.name, side: S.side, stationPos: gridPoint(S.grid.e, S.grid.n),
      distanceM: r1(D), antennaHeightM: h1, emitterAntennaHeightM: h2,
      radioHorizonM: r1(horizonM), effectiveRangeM: r1(effRangeM),
      sigintHorizonM: r1(horizonM * HORIZON_BAND_COEFFICIENTS.sigint),
      detected: false, bearingDeg: null, bearingErrorDeg: S.bearingErrorDeg, reason: null, code: null,
    };
    const no = (code, reason) => {
      rec.code = code; rec.reason = reason;
      logEntries.push("РТР «" + S.name + "»: источник излучения не запеленгован — " + reason + ".");
      bearings.push(rec);
    };
    if (!S.active) return no("inactive", "станция выключена");
    if (!bandCovers(S.bands, freq)) return no("out_of_band", "частота " + freq + " МГц вне диапазона станции");
    if (D > horizonM) return no("beyond_radio_horizon", "цель за радиогоризонтом (" + Math.round(D) + " м > " + Math.round(horizonM) + " м при высотах антенн " + h1 + " и " + h2 + " м)");
    if (D > effRangeM) return no("out_of_range", "цель вне дальности станции (" + Math.round(D) + " м > " + Math.round(effRangeM) + " м)");
    const gS = groundAt(sampler, S.grid);
    const rc = rayClear(S.grid, gS + h1, E, gE + h2, sampler, obstacles, 15);
    if (!rc.clear) {
      const losCheck = losViaPhysicalLos(S.grid, h1, E, h2, sampler);
      rec.physicalLos = losCheck;
      return no("terrain_ridge", "радиотрасса перекрыта складкой рельефа на удалении " + Math.round(rc.blockedAtM) + " м от станции");
    }
    const trueBearing = bearing(S.grid, E);
    const rng = rngFor(options.seed ?? em.seed, "sigint", S.id, idx, S.grid.e, S.grid.n, E.e, E.n);
    const err = gauss(rng) * S.bearingErrorDeg * 0.5;
    rec.detected = true;
    rec.bearingDeg = r2(((trueBearing + err) % 360 + 360) % 360);
    rec.reason = "пеленг получен";
    logEntries.push("РТР «" + S.name + "»: получен пеленг " + rec.bearingDeg.toFixed(1) + "° ± " + S.bearingErrorDeg + "° на источник излучения (удаление около " + Math.round(D) + " м).");
    bearings.push(rec);
  });

  const det = bearings.filter((b) => b.detected);
  const base = {
    kind: "sigint_fix",
    bearings,
    detectingStations: det.length,
    model: null,
    echelon: null,
    renderStyle: RENDER_STYLE_UNCERTAIN,
  };
  if (det.length === 0) {
    logEntries.push("РТР: ни одна станция не запеленговала источник излучения.");
    return { ...base, detected: false, zone: null, method: null, logEntries };
  }

  const stationOf = (b) => ({ e: b.stationPos.eastingM, n: b.stationPos.northingM });

  if (det.length === 1) {
    const b = det[0];
    const S = stationOf(b);
    const u = unit(b.bearingDeg);
    // Дальность неизвестна: сектор от ближней границы до предела обнаружения.
    const near = Math.min(300, b.effectiveRangeM * 0.05);
    const far = Math.min(b.effectiveRangeM, b.radioHorizonM);
    const mid = (near + far) / 2;
    const c = { e: S.e + u.e * mid, n: S.n + u.n * mid };
    const semiMajor = Math.max(200, (far - near) / 2);
    const semiMinor = Math.max(30, mid * Math.tan(b.bearingErrorDeg * DEG) * 1.5);
    const zone = makeZone(c, semiMajor, semiMinor, b.bearingDeg, {
      kind: "sigint_sector", label: "Сектор пеленга РТР (1 станция)",
      sector: { apex: b.stationPos, bearingDeg: b.bearingDeg, halfWidthDeg: r2(b.bearingErrorDeg * 1.5), nearM: r1(near), farM: r1(far) },
    });
    logEntries.push("РТР: одна станция даёт широкий сектор по азимуту " + b.bearingDeg.toFixed(1) + "° — приблизительный район источника " + zone.center.mgrs + ", образец техники не определяется.");
    return { ...base, detected: true, zone, method: "single_bearing_sector", classificationLevel: "generic", logEntries };
  }

  // 2–3+ станции: взвешенный МНК по перпендикулярам к линиям пеленгов.
  let A11 = 0; let A12 = 0; let A22 = 0; let b1 = 0; let b2 = 0;
  const lines = det.map((b) => {
    const S = stationOf(b);
    const u = unit(b.bearingDeg);
    const nrm = { e: u.n, n: -u.e }; // нормаль к линии пеленга
    const sigma = Math.max(15, b.distanceM * Math.tan(b.bearingErrorDeg * DEG));
    const w = 1 / (sigma * sigma);
    A11 += w * nrm.e * nrm.e; A12 += w * nrm.e * nrm.n; A22 += w * nrm.n * nrm.n;
    const c = nrm.e * S.e + nrm.n * S.n;
    b1 += w * nrm.e * c; b2 += w * nrm.n * c;
    return { S, u, nrm, sigma, bearingDeg: b.bearingDeg };
  });
  const detA = A11 * A22 - A12 * A12;
  let est;
  if (Math.abs(detA) < 1e-18) {
    // почти параллельные пеленги — пересечение неустойчиво
    const b = det[0];
    const S = stationOf(b);
    const u = unit(b.bearingDeg);
    est = { e: S.e + u.e * b.distanceM, n: S.n + u.n * b.distanceM };
  } else {
    est = { e: (A22 * b1 - A12 * b2) / detA, n: (A11 * b2 - A12 * b1) / detA };
  }
  // Ковариация оценки = A^{-1}
  let C11; let C12; let C22;
  if (Math.abs(detA) < 1e-18) {
    C11 = 1e6; C22 = 1e6; C12 = 0;
  } else {
    C11 = A22 / detA; C22 = A11 / detA; C12 = -A12 / detA;
  }
  const tr = C11 + C22;
  const dsc = Math.sqrt(Math.max(0, ((C11 - C22) / 2) ** 2 + C12 * C12));
  const l1 = Math.max(1, tr / 2 + dsc);
  const l2 = Math.max(1, tr / 2 - dsc);
  // собственный вектор для l1: (C11 - l1, C12) либо (C12, C22 - l1)
  let ve; let vn;
  if (Math.abs(C12) > 1e-12) { ve = l1 - C22; vn = C12; } else { ve = C11 >= C22 ? 1 : 0; vn = C11 >= C22 ? 0 : 1; }
  const orient = ((Math.atan2(ve, vn) / DEG) % 180 + 180) % 180;
  // 90 % доверительный эллипс для 2 степеней свободы: sqrt(4.605) ≈ 2.146
  const k = 2.146;
  let semiMajor = Math.sqrt(l1) * k;
  let semiMinor = Math.sqrt(l2) * k;
  // почти параллельные пеленги: ограничим вытянутость разумным пределом обнаружения
  const maxAxis = Math.max(...det.map((b) => Math.min(b.effectiveRangeM, b.radioHorizonM)));
  semiMajor = clamp(semiMajor, 20, maxAxis);
  semiMinor = clamp(semiMinor, 15, semiMajor);

  // Геометрия пересечения лучей (точки пересечения пар пеленгов) — для отображения.
  const intersections = [];
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i]; const c = lines[j];
      const den = a.u.e * c.u.n - a.u.n * c.u.e;
      if (Math.abs(den) < 1e-9) continue;
      const dx = c.S.e - a.S.e; const dy = c.S.n - a.S.n;
      const t = (dx * c.u.n - dy * c.u.e) / den;
      intersections.push(gridPoint(a.S.e + a.u.e * t, a.S.n + a.u.n * t));
    }
  }
  const zone = makeZone(est, semiMajor, semiMinor, orient, { kind: "sigint_triangulation", label: "Триангуляционная зона РТР (" + det.length + " станции)", rayIntersections: intersections });
  logEntries.push("РТР: триангуляция по " + det.length + " станциям — приблизительный район источника излучения " + zone.center.mgrs + " (полуоси " + Math.round(zone.semiMajorM) + "×" + Math.round(zone.semiMinorM) + " м), образец техники по данным РТР не раскрывается.");
  return { ...base, detected: true, zone, method: "triangulation", classificationLevel: "generic", logEntries };
}

export const triangulateSigint = locateSigintEmitter;

// ================================================================== слияние

export const GENERIC_CLASS_RU = Object.freeze({
  artillery: "Пушка/Артиллерия",
  infantry: "Пехота",
  armor: "Бронетехника",
  vehicle: "Техника",
  hq: "Штаб",
});

export const ECHELON_RU = Object.freeze({
  squad: "Отделение",
  platoon: "Взвод",
  battery: "Батарея",
  company: "Рота",
  battalion: "Батальон",
  team: "Группа",
});

const CLASS_ALIASES = {
  artillery: "artillery", gun: "artillery", howitzer: "artillery", mortar: "artillery", mlrs: "artillery", cannon: "artillery", "артиллерия": "artillery", "миномёт": "artillery", "пушка": "artillery",
  infantry: "infantry", troops: "infantry", personnel: "infantry", "пехота": "infantry",
  armor: "armor", armour: "armor", tank: "armor", ifv: "armor", apc: "armor", "бронетехника": "armor", "танк": "armor",
  vehicle: "vehicle", truck: "vehicle", car: "vehicle", "техника": "vehicle", "автомобиль": "vehicle",
  hq: "hq", command: "hq", command_post: "hq", "штаб": "hq", "кп": "hq",
};

const SOURCE_ALIASES = {
  uav: "uav", drone: "uav", aerial: "uav", aerial_recon: "uav", "бпла": "uav",
  ground_observer: "ground_observer", ground: "ground_observer", observer: "ground_observer", forward_observer: "ground_observer",
  sigint: "sigint", rtr: "sigint", df: "sigint", "ртр": "sigint",
  cbr: "cbr", counter_battery: "cbr", counterbattery: "cbr", "кбр": "cbr",
  radar: "radar", ground_radar: "radar",
};

export function normalizeSourceType(t) {
  INFERRED_FRAME = null;
  const k = String(t ?? "").toLowerCase().trim();
  return SOURCE_ALIASES[k] ?? (k || "unknown");
}

function contactPosition(c) {
  const cand = c.position ?? c.pos ?? c.mgrs ?? c.zone ?? c.launchZone ?? c.estimatedPosition ?? null;
  if (cand === null || cand === undefined) return null;
  try { return toGrid(cand); } catch { return null; }
}

function contactUncertainty(c) {
  if (typeof c.uncertaintyM === "number") return c.uncertaintyM;
  const z = c.zone ?? c.launchZone ?? (c.position && typeof c.position === "object" && typeof c.position.semiMajorM === "number" ? c.position : null);
  if (z && typeof z.semiMajorM === "number") return Math.sqrt(z.semiMajorM * (z.semiMinorM ?? z.semiMajorM));
  const st = normalizeSourceType(c.sourceType ?? c.source ?? c.type);
  return { uav: 40, ground_observer: 60, sigint: 400, cbr: 150, radar: 120 }[st] ?? 150;
}

function genericClassOf(c) {
  const raw = c.targetClass ?? c.genericClass ?? c.category ?? c.contactClass ?? null;
  if (raw !== null && raw !== undefined) {
    const k = CLASS_ALIASES[String(raw).toLowerCase().trim()];
    if (k) return k;
  }
  const m = String(c.model ?? "").toLowerCase();
  if (/д-30|2с1|2с3|2с19|мста|гвоздика|мином|бм-21|град|himars|m777|fh70|caesar/.test(m)) return "artillery";
  if (/т-\d|т72|т-72|т-80|т-64|бмп|бтр|leopard|bradley|m113|танк/.test(m)) return "armor";
  const st = normalizeSourceType(c.sourceType ?? c.source ?? c.type);
  if (st === "cbr") return "artillery";
  return null;
}

/**
 * Слияние независимых наблюдений по целям.
 * contacts: [{ sourceType, sourceId, position|zone, turn?, targetClass?, echelon?, model?, confidence? }]
 * options: { correlationRadiusM = 350, turnWindow? }
 * Возвращает { tracks, logEntries }.
 */
function createSpatialGrid(cellSize) {
  const cs = Math.max(1, Number.isFinite(cellSize) ? cellSize : 250);
  const cells = new Map();
  const keyOf = (cx, cy) => cx + "," + cy;
  return {
    cellSize: cs,
    add(item, e, n) {
      const cx = Math.floor(e / cs);
      const cy = Math.floor(n / cs);
      const k = keyOf(cx, cy);
      let bucket = cells.get(k);
      if (!bucket) { bucket = []; cells.set(k, bucket); }
      bucket.push(item);
    },
    query(e, n, radiusM, fn) {
      const r = Math.max(0, radiusM);
      const span = Math.ceil(r / cs);
      const cx0 = Math.floor(e / cs);
      const cy0 = Math.floor(n / cs);
      for (let dx = -span; dx <= span; dx++) {
        for (let dy = -span; dy <= span; dy++) {
          const bucket = cells.get(keyOf(cx0 + dx, cy0 + dy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) fn(bucket[i]);
        }
      }
    },
  };
}

function fuseSensorContactsCore(contacts, options = {}) {
  const radius = typeof options.correlationRadiusM === "number" ? options.correlationRadiusM : DEFAULT_CORRELATION_RADIUS_M;
  const turnWindow = typeof options.turnWindow === "number" ? options.turnWindow : Infinity;
  const rawList = Array.isArray(contacts) ? contacts : [];
  const list = [];
  for (let i = 0; i < rawList.length; i++) {
    const c = rawList[i];
    const p = contactPosition(c);
    if (p !== null) list.push({ c, i, p, unc: contactUncertainty(c) });
  }

  // Предгруппировка по совпадающим координатам (и ходу, если задано окно) ускоряет слияние сотен одновременных наблюдений одной цели.
  const finiteWindow = Number.isFinite(turnWindow);
  const buckets = [];
  const bucketMap = new Map();
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    const bk = Math.round(x.p.e * 10) + "|" + Math.round(x.p.n * 10) + (finiteWindow ? ("|" + (typeof x.c.turn === "number" ? x.c.turn : "x")) : "");
    let b = bucketMap.get(bk);
    if (!b) {
      b = { idx: buckets.length, p: x.p, turn: typeof x.c.turn === "number" ? x.c.turn : null, items: [] };
      bucketMap.set(bk, b);
      buckets.push(b);
    }
    b.items.push(x);
  }

  // Кластеризация через пространственную сетку (O(B) вместо O(N^2)).
  const parent = buckets.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); };
  const grid = createSpatialGrid(Math.max(50, radius));
  for (let i = 0; i < buckets.length; i++) {
    const bi = buckets[i];
    grid.query(bi.p.e, bi.p.n, radius, (bj) => {
      if (dist(bi.p, bj.p) > radius) return;
      if (finiteWindow && bi.turn !== null && bj.turn !== null && Math.abs(bi.turn - bj.turn) > turnWindow) return;
      union(bi.idx, bj.idx);
    });
    grid.add(bi, bi.p.e, bi.p.n);
  }

  const groups = new Map();
  for (let i = 0; i < buckets.length; i++) {
    const r = find(i);
    let g = groups.get(r);
    if (!g) { g = []; groups.set(r, g); }
    const items = buckets[i].items;
    for (let k = 0; k < items.length; k++) g.push(items[k]);
  }

  const logEntries = [];
  const tracks = [];
  const ordered = [...groups.values()].sort((a, b) => a[0].i - b[0].i);
  const trackMembers = [];
  ordered.forEach((g, gi) => {
    const obs = g.map((x) => x.c);
    const sourceTypes = [...new Set(obs.map((c) => normalizeSourceType(c.sourceType ?? c.source ?? c.sensorType)))];
    const sourceIds = [...new Set(obs.map((c) => c.sourceId ?? c.sensorId ?? c.id ?? null).filter((v) => v !== null))];
    const independent = sourceTypes.length;

    // Взвешенный центр и стягивание неопределённости.
    let sw = 0; let se = 0; let sn = 0;
    const perSourceBest = new Map();
    for (let k = 0; k < g.length; k++) {
      const x = g[k];
      const st = normalizeSourceType(x.c.sourceType ?? x.c.source ?? x.c.sensorType);
      const unc = Math.max(5, x.unc);
      const conf = typeof x.c.confidence === "number" ? clamp(x.c.confidence, 0.05, 1) : 0.6;
      const w = conf / (unc * unc);
      sw += w; se += w * x.p.e; sn += w * x.p.n;
      const prev = perSourceBest.get(st);
      if (!prev || unc < prev) perSourceBest.set(st, unc);
    }
    const center = { e: se / sw, n: sn / sw };
    const uncs = [...perSourceBest.values()];
    const fusedUnc = 1 / Math.sqrt(uncs.reduce((s, u) => s + 1 / (u * u), 0));
    let spread = 0;
    for (let k = 0; k < g.length; k++) {
      const d = dist(g[k].p, center);
      if (d > spread) spread = d;
    }
    const semi = Math.max(8, fusedUnc + spread * 0.25);

    const classVotes = new Map();
    for (let k = 0; k < obs.length; k++) {
      const c = obs[k];
      const cl = genericClassOf(c);
      if (cl) classVotes.set(cl, (classVotes.get(cl) ?? 0) + (typeof c.confidence === "number" ? c.confidence : 0.6));
    }
    let targetClass = null;
    for (const [k, v] of classVotes) if (targetClass === null || v > classVotes.get(targetClass)) targetClass = k;
    if (targetClass === null) targetClass = "vehicle";

    const detailed = independent >= 2;
    let echelon = null;
    let model = null;
    if (detailed) {
      const byConf = [...obs].sort((a, b) => (b.confidence ?? 0.6) - (a.confidence ?? 0.6));
      for (const c of byConf) { if (echelon === null && c.echelon) echelon = String(c.echelon); }
      for (const c of byConf) { if (model === null && c.model) model = String(c.model); }
    }
    let confSum = 0;
    let maxTurn = null;
    for (let k = 0; k < obs.length; k++) {
      const c = obs[k];
      confSum += (typeof c.confidence === "number" ? c.confidence : 0.6);
      if (typeof c.turn === "number" && (maxTurn === null || c.turn > maxTurn)) maxTurn = c.turn;
    }
    const confidence = clamp(1 - Math.exp(-confSum * (detailed ? 0.9 : 0.6)), 0, 0.99);
    const orbat = orbatFromObservations(obs);
    const zone = makeZone(center, semi * 1.15, semi, 0, { kind: "fused_contact", label: detailed ? "Опознанная цель" : "Неопознанная цель" });
    if (Math.abs(zone.semiMajorM - zone.semiMinorM) < 0.05) zone.orientationDeg = 0;

    const track = {
      trackId: "fused_" + (gi + 1),
      position: gridPoint(center.e, center.n),
      zone,
      uncertaintyM: r1(semi),
      observations: obs.length,
      sourceTypes,
      sourceIds,
      independentSources: independent,
      classificationLevel: detailed ? "detailed" : "generic",
      targetClass,
      targetClassRu: GENERIC_CLASS_RU[targetClass] ?? "Техника",
      echelon: detailed ? echelon : null,
      echelonRu: detailed && echelon ? (ECHELON_RU[echelon] ?? echelon) : null,
      model: detailed ? model : null,
      label: detailed
        ? [GENERIC_CLASS_RU[targetClass] ?? "Техника", echelon ? (ECHELON_RU[echelon] ?? echelon) : null, model].filter(Boolean).join(", ")
        : (GENERIC_CLASS_RU[targetClass] ?? "Техника"),
      confidence: r3(confidence),
      lastTurn: maxTurn,
      renderStyle: detailed ? "confirmed" : RENDER_STYLE_UNCERTAIN,
      vehicleType: opticalVehicleType(obs),
      ...orbat,
    };
    tracks.push(track);
    trackMembers.push(obs);
    if (detailed) {
      logEntries.push("Слияние данных (" + sourceTypes.length + " независимых источника: " + sourceTypes.join(", ") + "): цель в " + track.position.mgrs + " опознана — " + track.label + ".");
    } else {
      logEntries.push("Обнаружена цель в " + track.position.mgrs + " одним источником (" + sourceTypes.join(", ") + "): только обобщённый класс «" + track.targetClassRu + "», эшелон и образец не установлены.");
    }
  });

  return { tracks, correlationRadiusM: radius, logEntries, _trackMembers: trackMembers, _list: list };
}

export function createSensorFusionState(options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [] }, () => createSensorFusionStateWithBattleFrame(options));
}

function createSensorFusionStateWithBattleFrame(options = {}) {
  INFERRED_FRAME = null;
  return { ...(contextBattleFrame(options) ? { frame: plainBattleFrame(contextBattleFrame(options)) } : {}), version: SENSOR_FUSION_VERSION, correlationRadiusM: options.correlationRadiusM ?? DEFAULT_CORRELATION_RADIUS_M, contacts: [], cbrTracks: [], sigintFixes: [], fusedTracks: [], logEntries: [] };
}

export function addSensorContact(state, contact) {
  return withBattleFrame({ contexts: [state], active: getActiveAoGridFrame(), sources: [state, contact] }, () => addSensorContactWithBattleFrame(state, contact));
}

function addSensorContactWithBattleFrame(state, contact) {
  INFERRED_FRAME = null;
  const contacts = [...(state.contacts ?? []), JSON.parse(JSON.stringify(contact))];
  const fused = fuseSensorContacts(contacts, { correlationRadiusM: state.correlationRadiusM });
  return { ...state, contacts, fusedTracks: fused.tracks, logEntries: [...(state.logEntries ?? []), ...fused.logEntries] };
}


// ------------------------------------------------------------------ оптика и ОРБАТ

export const VEHICLE_TYPE_RU = Object.freeze({
  btr: "БТР", bmp: "БМП", tank: "танк", gun: "пушка", infantry: "пехота", hq: "штаб", vehicle: "техника",
});

function isOpticalSource(c) {
  const st = normalizeSourceType(c.sourceType ?? c.source ?? c.sensorType);
  return st === "uav" || st === "ground_observer";
}

/** Тип/класс машины по оптическому наблюдению (БТР, БМП, танк, пушка, пехота) — без конкретной модификации. */
export function opticalVehicleType(observations) {
  INFERRED_FRAME = null;
  const obs = (Array.isArray(observations) ? observations : [observations]).filter((c) => c && isOpticalSource(c));
  for (const c of obs) {
    const explicit = c.vehicleType ?? c.vehicleClass ?? null;
    if (explicit) {
      const k = String(explicit).toLowerCase();
      if (/бтр|btr|apc/.test(k)) return "БТР";
      if (/бмп|bmp|ifv/.test(k)) return "БМП";
      if (/танк|tank/.test(k)) return "танк";
      if (/пушк|артиллер|gun|howitzer|artillery|мином/.test(k)) return "пушка";
      if (/пехот|infantry/.test(k)) return "пехота";
      return String(explicit);
    }
  }
  for (const c of obs) {
    const m = String(c.model ?? "").toLowerCase();
    if (/бтр|btr/.test(m)) return "БТР";
    if (/бмп|bmp|bradley/.test(m)) return "БМП";
    if (/т-\d|танк|tank|leopard|abrams/.test(m)) return "танк";
    if (/д-30|2с\d|мста|гвоздика|пушк|гаубиц|мином|himars|m777|бм-21/.test(m)) return "пушка";
    const cls = genericClassOf(c);
    if (cls === "infantry") return "пехота";
    if (cls === "artillery") return "пушка";
    if (cls === "armor") return "бронетехника";
    if (cls === "hq") return "штаб";
    if (cls === "vehicle") return "техника";
  }
  return null;
}

/**
 * Принадлежность к ОРБАТ раскрывает только радиоперехват/пеленгация РТР.
 * Оптика (БпЛА, наземный наблюдатель) даёт тип машины, но не ОРБАТ и не позывной.
 */
export function orbatFromObservations(observations) {
  INFERRED_FRAME = null;
  const obs = Array.isArray(observations) ? observations : [observations];
  const sig = obs.filter((c) => c && normalizeSourceType(c.sourceType ?? c.source ?? c.sensorType) === "sigint");
  let affiliation = null;
  let callsign = null;
  let echelon = null;
  for (const c of sig) {
    if (affiliation === null && (c.orbatAffiliation ?? c.orbat ?? c.unitName)) affiliation = String(c.orbatAffiliation ?? c.orbat ?? c.unitName);
    if (callsign === null && (c.callsign ?? c.callSign)) callsign = String(c.callsign ?? c.callSign);
    if (echelon === null && c.orbatEchelon) echelon = String(c.orbatEchelon);
    if (echelon === null && c.echelon && (affiliation !== null || callsign !== null)) echelon = String(c.echelon);
  }
  const known = sig.length > 0 && (affiliation !== null || callsign !== null);
  return {
    orbatKnown: known,
    orbatAffiliation: known ? affiliation : null,
    orbatEchelon: known ? echelon : null,
    orbatEchelonRu: known && echelon ? (ECHELON_RU[echelon] ?? echelon) : null,
    callsign: known ? callsign : null,
  };
}

// ------------------------------------------------------------------ трекер контактов с «призраками»

function createContactTrackerCore(options = {}) {
  return {
    version: SENSOR_FUSION_VERSION,
    kind: "contact_tracker",
    correlationRadiusM: options.correlationRadiusM ?? DEFAULT_CORRELATION_RADIUS_M,
    nextTrackSeq: 1,
    turn: null,
    tracks: [],
    retiredTracks: [],
    logEntries: [],
    observerHistories: {},
  };
}

function clone(o) {
  if (o === null || typeof o !== "object") return o;
  if (Array.isArray(o)) return o.map(clone);
  const out = {};
  for (const k of Object.keys(o)) out[k] = clone(o[k]);
  return out;
}

function pushRing(arr, item, maxLen) {
  if (!Array.isArray(arr)) return [item];
  arr.push(item);
  if (arr.length > maxLen) arr.splice(0, arr.length - maxLen);
  return arr;
}

function compactObservation(c) {
  if (!c || typeof c !== "object") return c;
  const out = {};
  const keys = [
    "sourceType", "source", "sensorType", "observerId", "sourceId", "sensorId", "id",
    "targetId", "unitId", "side", "confidence", "uncertaintyRadiusM", "uncertaintyM",
    "errorRadiusM", "turn", "vehicleType", "vehicleClass", "targetClass", "model",
    "echelon", "orbatAffiliation", "orbat", "unitName", "orbatEchelon", "callsign",
    "callSign", "classificationTier", "exactIdentity", "confirmCorrelation",
    "ghostTrackId", "correlatesWithGhost", "trackId", "crossSensorIntel", "speedMPerTurn",
  ];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (c[k] !== undefined) out[k] = c[k];
  }
  if (c.position && typeof c.position === "object") {
    const p = c.position;
    out.position = {};
    if (typeof p.lat === "number") out.position.lat = p.lat;
    if (typeof p.lon === "number") out.position.lon = p.lon;
    if (typeof p.mgrs === "string") out.position.mgrs = p.mgrs;
    if (typeof p.eastingM === "number") out.position.eastingM = p.eastingM;
    if (typeof p.northingM === "number") out.position.northingM = p.northingM;
    if (p.zone !== undefined) out.position.zone = p.zone;
    if (p.hemisphere !== undefined) out.position.hemisphere = p.hemisphere;
  } else if (typeof c.mgrs === "string") {
    out.mgrs = c.mgrs;
  }
  return out;
}

function compactRetiredTrack(g) {
  return {
    trackId: g.trackId,
    status: g.status,
    side: g.side ?? null,
    targetId: g.targetId ?? null,
    vehicleType: g.vehicleType ?? null,
    targetClass: g.targetClass ?? null,
    firstSeenTurn: g.firstSeenTurn ?? null,
    lastSeenTurn: g.lastSeenTurn ?? null,
    lostAtTurn: g.lostAtTurn ?? null,
    retiredAtTurn: g.retiredAtTurn ?? null,
    expiredAtTurn: g.expiredAtTurn ?? null,
    mergedIntoTrackId: g.mergedIntoTrackId ?? null,
    lastKnownPosition: g.lastKnownPosition ? { ...g.lastKnownPosition } : null,
  };
}

function cloneTrack(x) {
  return {
    ...x,
    position: x.position ? { ...x.position } : null,
    lastKnownPosition: x.lastKnownPosition ? { ...x.lastKnownPosition } : null,
    lastSeenAt: x.lastSeenAt ? { ...x.lastSeenAt, position: x.lastSeenAt.position ? { ...x.lastSeenAt.position } : null } : null,
    sourceTypes: Array.isArray(x.sourceTypes) ? x.sourceTypes.slice() : [],
    observerIds: Array.isArray(x.observerIds) ? x.observerIds.slice() : [],
    observations: Array.isArray(x.observations) ? x.observations.slice() : [],
    correlatedGhostIds: Array.isArray(x.correlatedGhostIds) ? x.correlatedGhostIds.slice() : [],
    classificationHistory: Array.isArray(x.classificationHistory) ? x.classificationHistory.slice() : [],
    sources: Array.isArray(x.sources) ? x.sources.map((s) => ({ ...s })) : [],
  };
}

function cloneTrackerState(state, options = {}) {
  if (!state) return createContactTracker(options);
  const obsHist = {};
  if (state.observerHistories && typeof state.observerHistories === "object") {
    for (const k of Object.keys(state.observerHistories)) {
      const arr = state.observerHistories[k];
      obsHist[k] = Array.isArray(arr) ? arr.slice() : [];
    }
  }
  return {
    ...state,
    tracks: Array.isArray(state.tracks) ? state.tracks.map(cloneTrack) : [],
    retiredTracks: Array.isArray(state.retiredTracks) ? state.retiredTracks.slice() : [],
    logEntries: Array.isArray(state.logEntries) ? state.logEntries.slice() : [],
    observerHistories: obsHist,
  };
}

function trackTargetKey(side, targetId) {
  if (targetId === undefined || targetId === null) return null;
  const s = side !== undefined && side !== null ? String(side) : "*";
  return s + "|" + String(targetId);
}

function sameSideOrAny(a, b) {
  if (a === undefined || a === null || b === undefined || b === null) return true;
  return String(a) === String(b);
}

function trackerVehicleType(c) {
  const t = opticalVehicleType([{ ...c, sourceType: isOpticalSource(c) ? (c.sourceType ?? "uav") : "uav" }]);
  return t;
}

/**
 * Обновление трекера контактов за ход.
 * Один активный трек на пару (сторона наблюдения, цель) с объединением одновременных наблюдателей.
 * Активный трек без наблюдения переходит в status "ghost", а спустя ghostExpireTurns ходов истекает.
 * Новый визуальный контакт вне непрерывного сопровождения не сливается автоматически со старым «призраком».
 */
function trackContactsCore(state, observations, turn, options = {}) {
  const st = options._alreadyCloned ? state : cloneTrackerState(state, options);
  const radius = typeof options.correlationRadiusM === "number" ? options.correlationRadiusM : (st.correlationRadiusM ?? DEFAULT_CORRELATION_RADIUS_M);
  const ghostExpireTurns = typeof options.ghostExpireTurns === "number" ? options.ghostExpireTurns : SENSOR_FUSION_TRACKER_LIMITS.ghostExpireTurns;
  const maxObs = typeof options.maxTrackObservations === "number" ? options.maxTrackObservations : SENSOR_FUSION_TRACKER_LIMITS.maxTrackObservations;
  const maxRetired = typeof options.maxRetiredTracks === "number" ? options.maxRetiredTracks : SENSOR_FUSION_TRACKER_LIMITS.maxRetiredTracks;
  const maxGhostsLog = SENSOR_FUSION_TRACKER_LIMITS.maxSimilarGhostsInLog;

  const obs = (Array.isArray(observations) ? observations : []).filter(Boolean);
  const log = [];
  // Сохранённые ранее треки тоже приводятся к ограничению кольцевого буфера.
  const maxCorrelated = SENSOR_FUSION_TRACKER_LIMITS.maxCorrelatedGhostsPerTrack;
  for (const tr of st.tracks) {
    if (Array.isArray(tr.correlatedGhostIds) && tr.correlatedGhostIds.length > maxCorrelated) {
      tr.correlatedGhostIds = tr.correlatedGhostIds.slice(-maxCorrelated);
    }
  }
  const t = typeof turn === "number" ? turn : ((st.turn ?? 0) + 1);
  const tracks = st.tracks;

  const visual = [];
  const sigint = [];
  for (let i = 0; i < obs.length; i++) {
    const c = obs[i];
    if (isOpticalSource(c) && c.lost !== true) {
      const p = contactPosition(c);
      if (p !== null) visual.push({ c, p });
    }
    if (normalizeSourceType(c.sourceType ?? c.source ?? c.sensorType) === "sigint") {
      sigint.push(c);
    }
  }

  // Индексы существующих активных треков: по (side, targetId) и пространственная сетка.
  const activeByTargetKey = new Map();
  const activeGrid = createSpatialGrid(Math.max(50, radius));
  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    if (tr.status !== "active") continue;
    const tk = trackTargetKey(tr.side, tr.targetId);
    if (tk !== null && !activeByTargetKey.has(tk)) activeByTargetKey.set(tk, tr);
    if (tr.position) activeGrid.add(tr, tr.position.eastingM, tr.position.northingM);
  }

  // 1. Непрерывное сопровождение: объединение одновременных наблюдателей в один трек.
  const seen = new Set();
  const unmatched = [];
  for (let i = 0; i < visual.length; i++) {
    const { c, p } = visual[i];
    const tk = trackTargetKey(c.side, c.targetId);
    let bestTr = null;
    if (tk !== null) {
      bestTr = activeByTargetKey.get(tk) ?? null;
    } else {
      let bestD = Infinity;
      activeGrid.query(p.e, p.n, radius, (tr) => {
        if (tr.status !== "active") return;
        if (!sameSideOrAny(tr.side, c.side)) return;
        if (tr.targetId !== undefined && tr.targetId !== null && c.targetId !== undefined && c.targetId !== null && String(tr.targetId) !== String(c.targetId)) return;
        const d = dist(p, { e: tr.position.eastingM, n: tr.position.northingM });
        if (d <= radius && d < bestD) { bestD = d; bestTr = tr; }
      });
    }
    if (bestTr) {
      const firstThisTurn = !seen.has(bestTr.trackId);
      seen.add(bestTr.trackId);
      if (firstThisTurn) {
        bestTr.position = gridPoint(p.e, p.n);
        bestTr.lastSeenTurn = t;
        bestTr.observerIds = [];
      }
      const oid = c.observerId ?? c.sourceId ?? c.sensorId ?? null;
      if (oid !== null && !bestTr.observerIds.includes(String(oid))) bestTr.observerIds.push(String(oid));
      bestTr.observerCount = bestTr.observerIds.length;
      pushRing(bestTr.observations, compactObservation(c), maxObs);
      const stn = normalizeSourceType(c.sourceType);
      if (!bestTr.sourceTypes.includes(stn)) bestTr.sourceTypes.push(stn);
      const vt = trackerVehicleType(c);
      if (vt) bestTr.vehicleType = vt;
    } else {
      unmatched.push({ c, p, tk });
    }
  }

  // 2. Потеря визуального контакта: активный трек без наблюдения становится «призраком».
  const visualScan = typeof options.visualScan === "boolean" ? options.visualScan : (visual.length > 0 || sigint.length === 0);
  const ghostsBeforeNew = [];
  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    if (visualScan && tr.status === "active" && !seen.has(tr.trackId)) {
      tr.status = "ghost";
      tr.lastKnownPosition = tr.position;
      tr.lostAtTurn = t;
      log.push("Контакт " + tr.trackId + " (" + (tr.vehicleType ?? "цель") + ") потерян на ходу " + t + " — статус «призрак» (" + tr.position.mgrs + ").");
    }
    if (tr.status === "ghost") ghostsBeforeNew.push(tr);
  }

  // 3. Новые визуальные контакты: 1 трек на (side, targetId) или радиус корреляции, без автослияния с «призраками».
  const newByTargetKey = new Map();
  const newGrid = createSpatialGrid(Math.max(50, radius));
  for (let i = 0; i < unmatched.length; i++) {
    const { c, p, tk } = unmatched[i];
    let existingNew = null;
    if (tk !== null) {
      existingNew = newByTargetKey.get(tk) ?? null;
    } else {
      let bestD = Infinity;
      newGrid.query(p.e, p.n, radius, (tr) => {
        if (!sameSideOrAny(tr.side, c.side)) return;
        const d = dist(p, { e: tr.position.eastingM, n: tr.position.northingM });
        if (d <= radius && d < bestD) { bestD = d; existingNew = tr; }
      });
    }
    if (existingNew) {
      const oid = c.observerId ?? c.sourceId ?? c.sensorId ?? null;
      if (oid !== null && !existingNew.observerIds.includes(String(oid))) existingNew.observerIds.push(String(oid));
      existingNew.observerCount = existingNew.observerIds.length;
      pushRing(existingNew.observations, compactObservation(c), maxObs);
      const stn = normalizeSourceType(c.sourceType);
      if (!existingNew.sourceTypes.includes(stn)) existingNew.sourceTypes.push(stn);
      const vt = trackerVehicleType(c);
      if (vt && !existingNew.vehicleType) existingNew.vehicleType = vt;
      continue;
    }

    const id = "trk_" + st.nextTrackSeq++;
    const vt = trackerVehicleType(c);
    const cls = genericClassOf(c) ?? (vt === "пехота" ? "infantry" : vt === "пушка" ? "artillery" : "armor");
    const oid = c.observerId ?? c.sourceId ?? c.sensorId ?? null;
    const tr = {
      trackId: id,
      status: "active",
      side: c.side ?? null,
      targetId: c.targetId ?? null,
      position: gridPoint(p.e, p.n),
      lastKnownPosition: null,
      lostAtTurn: null,
      firstSeenTurn: t,
      lastSeenTurn: t,
      vehicleType: vt,
      targetClass: cls,
      targetClassRu: GENERIC_CLASS_RU[cls] ?? "Техника",
      sourceTypes: [normalizeSourceType(c.sourceType)],
      observerIds: oid !== null ? [String(oid)] : [],
      observerCount: oid !== null ? 1 : 0,
      observations: [compactObservation(c)],
      classificationLevel: "generic",
      echelon: null,
      model: null,
      orbatKnown: false,
      orbatAffiliation: null,
      orbatEchelon: null,
      orbatEchelonRu: null,
      callsign: null,
      correlatedGhostIds: [],
      renderStyle: RENDER_STYLE_UNCERTAIN,
    };
    tracks.push(tr);
    if (tk !== null) newByTargetKey.set(tk, tr);
    newGrid.add(tr, tr.position.eastingM, tr.position.northingM);
    activeGrid.add(tr, tr.position.eastingM, tr.position.northingM);
    if (tk !== null) activeByTargetKey.set(tk, tr);

    let similarCount = 0;
    const similarIds = [];
    for (let gi = 0; gi < ghostsBeforeNew.length; gi++) {
      const g = ghostsBeforeNew[gi];
      if (!sameSideOrAny(g.side, tr.side)) continue;
      if (!vt || !g.vehicleType || g.vehicleType === vt) {
        similarCount++;
        if (similarIds.length < maxGhostsLog) similarIds.push(g.trackId);
      }
    }
    const extra = similarCount > similarIds.length ? " и ещё " + (similarCount - similarIds.length) : "";
    log.push("Новый контакт " + id + " (" + (vt ?? "цель") + ") в " + tr.position.mgrs + "."
      + (similarCount ? " Похожий «призрак» (" + similarIds.join(", ") + extra + ") не объединяется автоматически до подтверждения РТР." : ""));
  }

  // 4. РТР: принадлежность к ОРБАТ, позывной и подтверждение корреляции.
  const retired = [];
  for (let i = 0; i < sigint.length; i++) {
    const s = sigint[i];
    const sp = contactPosition(s);
    let target = null;
    if (s.trackId) target = tracks.find((x) => x.trackId === s.trackId) ?? null;
    if (!target && sp) {
      let bestD = Infinity;
      activeGrid.query(sp.e, sp.n, radius, (tr) => {
        if (tr.status !== "active") return;
        const d = dist(sp, { e: tr.position.eastingM, n: tr.position.northingM });
        if (d <= radius && d < bestD) { bestD = d; target = tr; }
      });
    }
    if (!target) {
      let single = null;
      let actCount = 0;
      for (let j = 0; j < tracks.length; j++) {
        if (tracks[j].status === "active") { single = tracks[j]; actCount++; if (actCount > 1) break; }
      }
      if (actCount === 1) target = single;
    }
    const orb = orbatFromObservations([s]);
    if (target && orb.orbatKnown) {
      target.orbatKnown = true;
      target.orbatAffiliation = orb.orbatAffiliation;
      target.orbatEchelon = orb.orbatEchelon;
      target.orbatEchelonRu = orb.orbatEchelonRu;
      target.callsign = orb.callsign;
      if (!target.sourceTypes.includes("sigint")) target.sourceTypes = [...target.sourceTypes, "sigint"];
      target.classificationLevel = "detailed";
      if (s.model && !target.model) target.model = String(s.model);
      if (orb.orbatEchelon) target.echelon = orb.orbatEchelon;
      log.push("Радиоперехват РТР: контакт " + target.trackId + " связан с подразделением ОРБАТ «" + (orb.orbatAffiliation ?? "не указано") + "»"
        + (orb.callsign ? ", позывной «" + orb.callsign + "»" : "") + ".");
    } else if (!target) {
      log.push("Радиоперехват РТР: подходящий визуальный контакт для привязки ОРБАТ не найден.");
    }

    const confirms = s.confirmCorrelation === true || s.correlatesWithGhost !== undefined || s.ghostTrackId !== undefined;
    if (confirms && target) {
      const ghostId = s.ghostTrackId ?? s.correlatesWithGhost ?? null;
      let ghosts = tracks.filter((g) => g.status === "ghost" && g.trackId !== target.trackId);
      if (ghostId) ghosts = ghosts.filter((g) => g.trackId === ghostId);
      else {
        const cs = orb.callsign;
        const byCall = cs ? ghosts.filter((g) => g.callsign && g.callsign === cs) : [];
        if (byCall.length) ghosts = byCall;
        else ghosts = ghosts.filter((g) => !g.vehicleType || !target.vehicleType || g.vehicleType === target.vehicleType);
      }
      for (const g of ghosts) {
        g.status = "retired";
        g.retiredAtTurn = t;
        g.mergedIntoTrackId = target.trackId;
        retired.push(compactRetiredTrack(g));
        target.correlatedGhostIds = pushRing(
          Array.isArray(target.correlatedGhostIds) ? target.correlatedGhostIds : [],
          g.trackId,
          SENSOR_FUSION_TRACKER_LIMITS.maxCorrelatedGhostsPerTrack,
        );
        if (!target.orbatKnown && g.orbatKnown) {
          target.orbatKnown = true; target.orbatAffiliation = g.orbatAffiliation; target.callsign = g.callsign;
          target.orbatEchelon = g.orbatEchelon; target.orbatEchelonRu = g.orbatEchelonRu;
        }
        if (target.lastKnownPosition === null && g.lastKnownPosition) target.previousKnownPosition = g.lastKnownPosition;
        log.push("Подтверждение РТР: новый контакт " + target.trackId + " — та же машина/подразделение, что и «призрак» " + g.trackId
          + (target.callsign ? " (позывной «" + target.callsign + "»" : "") + "; устаревший дубликат «призрака» снят с учёта.");
      }
    }
  }

  // 5. Истечение устаревших «призраков» спустя ghostExpireTurns ходов без наблюдения.
  const remaining = [];
  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    if (tr.status === "retired") continue;
    if (tr.status === "ghost" && ghostExpireTurns > 0) {
      const age = t - (tr.lostAtTurn ?? tr.lastSeenTurn ?? t);
      if (age >= ghostExpireTurns) {
        tr.status = "expired";
        tr.expiredAtTurn = t;
        retired.push(compactRetiredTrack(tr));
        continue;
      }
    }
    remaining.push(tr);
  }

  const allRetired = st.retiredTracks ?? [];
  for (let i = 0; i < retired.length; i++) pushRing(allRetired, retired[i], maxRetired);

  return {
    ...st,
    turn: t,
    tracks: remaining,
    retiredTracks: allRetired,
    logEntries: [...(st.logEntries ?? []), ...log],
  };
}

export { distanceMeters, azimuthDeg, offsetMeters };

// ================================================================== Блок 8: 8.1 классификация, 8.3 зона неопределённости, 8.4 история наблюдателей, 8.5 BDA

export const CONTACT_CLASSIFICATION_LEVELS = Object.freeze(["unknown", "type", "class_model", "exact_id"]);

export const CONTACT_CLASSIFICATION_TIER_RU = Object.freeze({
  unknown: "неопознанный контакт (только факт наличия)",
  type: "тип цели (техника / пехота)",
  class_model: "класс и модель",
  exact_id: "точная идентификация (подразделение / ОРБАТ)",
});

const TIER_RANK = { unknown: 0, type: 1, class_model: 2, exact_id: 3 };

export const AOU_DEFAULTS = Object.freeze({
  baseAouM: 60,
  maxAouM: 6000,
  speedMPerTurn: Object.freeze({ infantry: 120, vehicle: 400, armor: 350, artillery: 250, hq: 200 }),
});

function block8SensorKind(c) {
  const raw = String(c?.sensorType ?? c?.sourceType ?? c?.source ?? "").toLowerCase().trim();
  if (/acoustic|acoust|sound|акуст|звук|слухов/.test(raw)) return "acoustic";
  if (/gmti/.test(raw)) return "gmti";
  if (/sigint|rtr|ртр|intercept|перехват|elint|comint/.test(raw)) return "sigint";
  if (/cbr|counter_battery|counterbattery|кбр/.test(raw)) return "cbr";
  if (/radar|рлс/.test(raw)) return "radar";
  if (/uav|drone|aerial|бпла/.test(raw)) return "uav";
  if (/optic|thermal|visual|observer|ground|опт|теплов|наблюдат|нп/.test(raw)) return "optics";
  return raw || "unknown";
}

function isPresenceSensor(kind) { return kind === "acoustic" || kind === "radar" || kind === "gmti" || kind === "cbr"; }
function isVisualSensor(kind) { return kind === "uav" || kind === "optics"; }

function hasTypeInfo(c) {
  return [c.targetClass, c.genericClass, c.category, c.contactClass, c.vehicleType, c.vehicleClass, c.model].some((v) => v !== undefined && v !== null && v !== "");
}

function opticsSufficientDetail(c) {
  if (c.identified === true || c.sufficientDetail === true || c.detailSufficient === true) return true;
  if (c.zoomMode === "narrow_zoom" || c.uavZoom === "narrow_zoom" || c.detectionLevel === "identified" || c.observationLevel === "identified") return true;
  if (c.model || c.vehicleModel || c.exactModel) return true;
  if (typeof c.visibility === "number" && c.visibility >= 0.6) return true;
  if (typeof c.visibility === "string" && /good|clear|excellent|хорош|ясн/.test(c.visibility.toLowerCase())) return true;
  return false;
}

function exactIdentityOf(c) {
  const v = c.unitId ?? c.exactId ?? c.callsign ?? c.callSign ?? c.orbatAffiliation ?? c.orbat ?? c.unitName ?? null;
  return v === null || v === undefined ? null : String(v);
}

/** Ступень опознания, которую даёт одно наблюдение: unknown → type → class_model → exact_id. */
export function classifyContactTier(observation) {
  INFERRED_FRAME = null;
  const c = observation ?? {};
  const kind = block8SensorKind(c);
  const exact = exactIdentityOf(c);
  if (kind === "sigint" && exact !== null) return "exact_id";
  if ((c.crossSensorIntel === true || c.crossIntel === true) && exact !== null) return "exact_id";
  if (c.exactIdConfirmed === true && exact !== null) return "exact_id";
  if (isVisualSensor(kind)) {
    if (opticsSufficientDetail(c)) return "class_model";
    return hasTypeInfo(c) ? "type" : "type";
  }
  if (isPresenceSensor(kind)) return hasTypeInfo(c) ? "type" : "unknown";
  if (kind === "sigint") return hasTypeInfo(c) ? "type" : "unknown";
  return hasTypeInfo(c) ? "type" : "unknown";
}

function tierReasonRu(kind, tier, c) {
  const who = observerIdOf(c);
  if (tier === "exact_id") return "Наблюдатель " + who + " (" + sensorRu(kind) + ") установил точную принадлежность контакта" + (exactIdentityOf(c) ? " — «" + exactIdentityOf(c) + "»" : "") + ".";
  if (tier === "class_model") return "Наблюдатель " + who + " (" + sensorRu(kind) + ") различил класс/модель цели" + (c.model ? " — " + c.model : "") + ".";
  if (tier === "type") return "Наблюдатель " + who + " (" + sensorRu(kind) + ") определил тип цели.";
  return "Наблюдатель " + who + " (" + sensorRu(kind) + ") зафиксировал только факт наличия цели.";
}

function sensorRu(kind) {
  return { acoustic: "акустика", radar: "РЛС", gmti: "РЛС разведки движения", cbr: "контрбатарейный радар", sigint: "радиоперехват/РТР", uav: "БпЛА", optics: "оптика/НП" }[kind] ?? kind;
}

function observerIdOf(c) {
  return String(c?.observerId ?? c?.sourceId ?? c?.sensorId ?? c?.id ?? "наблюдатель");
}

function ensureTierFields(tr) {
  if (!Array.isArray(tr.classificationHistory)) tr.classificationHistory = [];
  if (!tr.classificationTier) tr.classificationTier = "unknown";
  if (!Array.isArray(tr.sources)) tr.sources = [];
}

/** Монотонное повышение ступени опознания контакта с записью в classificationHistory. */
export function upgradeContactClassification(contact, observation, ctx = {}) {
  INFERRED_FRAME = null;
  const tr = contact;
  ensureTierFields(tr);
  const c = observation ?? {};
  const kind = block8SensorKind(c);
  const tier = ctx.tier ?? classifyContactTier(c);
  const from = tr.classificationTier;
  if (TIER_RANK[tier] > TIER_RANK[from]) {
    tr.classificationTier = tier;
    tr.classificationTierRu = CONTACT_CLASSIFICATION_TIER_RU[tier];
    tr.classificationHistory.push({
      turn: ctx.turn ?? c.turn ?? null,
      fromTier: from,
      toTier: tier,
      observerId: observerIdOf(c),
      sensorType: kind,
      reasonRu: ctx.reasonRu ?? tierReasonRu(kind, tier, c),
    });
  }
  return tr;
}

function recordSource(tr, c) {
  ensureTierFields(tr);
  const kind = block8SensorKind(c);
  const id = observerIdOf(c);
  if (!tr.sources.some((s) => s.observerId === id && s.sensorType === kind)) tr.sources.push({ observerId: id, sensorType: kind });
  const kinds = new Set(tr.sources.map((s) => s.sensorType));
  const ids = new Set(tr.sources.map((s) => s.observerId));
  tr.independentSourceCount = Math.max(kinds.size, 1);
  tr.multiSensorConfirmed = kinds.size >= 2 && ids.size >= 2;
}

function defaultSpeedMPerTurn(tr) {
  if (typeof tr.speedMPerTurn === "number") return tr.speedMPerTurn;
  const cls = tr.targetClass ?? "vehicle";
  return AOU_DEFAULTS.speedMPerTurn[cls] ?? AOU_DEFAULTS.speedMPerTurn.vehicle;
}

function baseAouFor(c, tr) {
  if (typeof c?.uncertaintyM === "number") return c.uncertaintyM;
  const kind = c ? block8SensorKind(c) : null;
  if (kind && isPresenceSensor(kind)) return kind === "acoustic" ? 150 : 100;
  if (kind === "sigint") return 300;
  return tr?.baseAouM ?? AOU_DEFAULTS.baseAouM;
}

function initAou(tr, c) {
  if (typeof tr.baseAouM !== "number") tr.baseAouM = baseAouFor(c, tr);
  if (typeof tr.aouRadiusM !== "number") tr.aouRadiusM = tr.baseAouM;
  if (typeof tr.speedMPerTurn !== "number") {
    const sp = c?.speedMPerTurn ?? c?.plausibleSpeedMPerTurn;
    tr.speedMPerTurn = typeof sp === "number" ? sp : defaultSpeedMPerTurn(tr);
  }
}

function pushObserverHistory(hist, c, turn, contactId, tier, maxEntries = SENSOR_FUSION_TRACKER_LIMITS.maxObserverHistoryPerObserver) {
  const id = observerIdOf(c);
  if (!Array.isArray(hist[id])) hist[id] = [];
  const p = contactPosition(c);
  const kind = block8SensorKind(c);
  pushRing(hist[id], {
    turn,
    contactId,
    sensorType: kind,
    position: p ? gridPoint(p.e, p.n) : null,
    tier,
    summaryRu: "Наблюдатель " + id + " (" + sensorRu(kind) + "), ход " + turn + ": контакт " + (contactId ?? "—") + ", ступень опознания «" + (CONTACT_CLASSIFICATION_TIER_RU[tier] ?? tier) + "».",
  }, maxEntries);
}

function newBlock8Track(st, c, p, t) {
  const id = "trk_" + st.nextTrackSeq++;
  const kind = block8SensorKind(c);
  const cls = genericClassOf(c) ?? "vehicle";
  const oid = c.observerId ?? c.sourceId ?? c.sensorId ?? null;
  const tr = {
    trackId: id,
    status: "active",
    side: c.side ?? null,
    targetId: c.targetId ?? null,
    position: gridPoint(p.e, p.n),
    lastKnownPosition: null,
    lostAtTurn: null,
    firstSeenTurn: t,
    lastSeenTurn: t,
    vehicleType: isVisualSensor(kind) ? trackerVehicleType(c) : (c.vehicleType ?? null),
    targetClass: cls,
    targetClassRu: GENERIC_CLASS_RU[cls] ?? "Техника",
    sourceTypes: [normalizeSourceType(c.sourceType ?? c.source ?? c.sensorType)],
    observerIds: oid !== null ? [String(oid)] : [],
    observerCount: oid !== null ? 1 : 0,
    observations: [compactObservation(c)],
    classificationLevel: "generic",
    echelon: null,
    model: null,
    orbatKnown: false,
    orbatAffiliation: null,
    orbatEchelon: null,
    orbatEchelonRu: null,
    callsign: null,
    correlatedGhostIds: [],
    renderStyle: RENDER_STYLE_UNCERTAIN,
  };
  return tr;
}

function markLost(tr) {
  tr.markerStatus = "last_known";
  tr.lastKnownMarker = "last_known";
  const lp = tr.lastKnownPosition ?? tr.position;
  tr.lastSeenAt = { turn: tr.lastSeenTurn ?? null, lostAtTurn: tr.lostAtTurn ?? null, position: lp, mgrs: lp?.mgrs ?? null };
}

function sameExactIdentity(ghost, c) {
  const ids = [ghost.exactIdentity, ghost.callsign, ghost.unitId, ghost.orbatAffiliation].filter((v) => v !== null && v !== undefined).map(String);
  const cid = exactIdentityOf(c);
  if (cid !== null && ids.includes(cid)) return true;
  if (c.unitId !== undefined && ghost.unitId !== undefined && String(c.unitId) === String(ghost.unitId)) return true;
  return false;
}

export function createContactTracker(options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [] }, () => createContactTrackerWithBattleFrame(options));
}

function createContactTrackerWithBattleFrame(options = {}) {
  INFERRED_FRAME = null;
  const st = createContactTrackerCore(options);
  st.observerHistories = {};
  const initialFrame = contextBattleFrame(options);
  if (initialFrame) st.frame = plainBattleFrame(initialFrame);
  return st;
}

/**
 * Обновление трекера контактов (Блок 8 поверх базового трекера):
 * ступени опознания, ограниченная история наблюдателей, межисточниковая корреляция,
 * метка «была тут», расширение зоны неопределённости и её схлопывание только для exact_id.
 */
export function trackContacts(state, observations, turn, options = {}) {
  return withBattleFrame({ contexts: [options, state], active: getActiveAoGridFrame(), sources: [state, observations] }, () => trackContactsWithBattleFrame(state, observations, turn, options));
}

function trackContactsWithBattleFrame(state, observations, turn, options = {}) {
  INFERRED_FRAME = null;
  const prev = cloneTrackerState(state, options);
  if (!prev.observerHistories) prev.observerHistories = {};
  const radius = typeof options.correlationRadiusM === "number" ? options.correlationRadiusM : (prev.correlationRadiusM ?? DEFAULT_CORRELATION_RADIUS_M);
  const maxObs = typeof options.maxTrackObservations === "number" ? options.maxTrackObservations : SENSOR_FUSION_TRACKER_LIMITS.maxTrackObservations;
  const maxHist = typeof options.maxObserverHistoryPerObserver === "number" ? options.maxObserverHistoryPerObserver : SENSOR_FUSION_TRACKER_LIMITS.maxObserverHistoryPerObserver;
  const maxClsHist = typeof options.maxClassificationHistoryPerTrack === "number" ? options.maxClassificationHistoryPerTrack : SENSOR_FUSION_TRACKER_LIMITS.maxClassificationHistoryPerTrack;

  const obs = (Array.isArray(observations) ? observations : []).filter(Boolean);
  const prevIds = new Set();
  const prevById = new Map();
  const prevRetiredIds = new Set();
  for (let i = 0; i < prev.tracks.length; i++) {
    const x = prev.tracks[i];
    prevIds.add(x.trackId);
    prevById.set(x.trackId, { status: x.status, aouRadiusM: x.aouRadiusM });
  }
  for (let i = 0; i < prev.retiredTracks.length; i++) prevRetiredIds.add(prev.retiredTracks[i].trackId);

  const res = trackContactsCore(prev, obs, turn, { ...options, _alreadyCloned: true });
  const t = res.turn;
  const tracks = res.tracks;
  const log = [];
  const hist = prev.observerHistories;
  const retired = res.retiredTracks ?? [];

  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    ensureTierFields(tr);
    if (!prevIds.has(tr.trackId)) {
      tr.classificationTier = "unknown";
      tr.classificationHistory = [];
      tr.sources = [];
    }
    initAou(tr, (tr.observations ?? [])[0]);
  }

  const visual = [];
  const presence = [];
  const sigint = [];
  for (let i = 0; i < obs.length; i++) {
    const c = obs[i];
    const kind = block8SensorKind(c);
    if (kind === "sigint") sigint.push(c);
    if (c.lost !== true) {
      if (isVisualSensor(kind)) {
        const p = contactPosition(c);
        if (p !== null) visual.push({ c, p });
      } else if (isPresenceSensor(kind)) {
        const p = contactPosition(c);
        if (p !== null) presence.push({ c, p, kind });
      }
    }
  }

  // Пространственный индекс и карта (side, targetId) для активных треков.
  const activeByTargetKey = new Map();
  const activeGrid = createSpatialGrid(Math.max(50, radius));
  const exactIdGhosts = [];
  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    if (tr.status === "active") {
      const tk = trackTargetKey(tr.side, tr.targetId);
      if (tk !== null && !activeByTargetKey.has(tk)) activeByTargetKey.set(tk, tr);
      if (tr.position) activeGrid.add(tr, tr.position.eastingM, tr.position.northingM);
    } else if (tr.status === "ghost" && prevIds.has(tr.trackId) && tr.classificationTier === "exact_id" && tr.multiSensorConfirmed === true) {
      exactIdGhosts.push(tr);
    }
  }

  // Визуальные наблюдения: привязка к активному треку за O(1).
  const assigned = new Map();
  for (let i = 0; i < visual.length; i++) {
    const { c, p } = visual[i];
    const tk = trackTargetKey(c.side, c.targetId);
    let tr = tk !== null ? (activeByTargetKey.get(tk) ?? null) : null;
    if (!tr) {
      let bestD = Infinity;
      activeGrid.query(p.e, p.n, radius, (cand) => {
        if (cand.status !== "active") return;
        if (!sameSideOrAny(cand.side, c.side)) return;
        const d = dist(p, { e: cand.position.eastingM, n: cand.position.northingM });
        if (d <= radius && d < bestD) { bestD = d; tr = cand; }
      });
    }
    if (!tr) continue;
    let lst = assigned.get(tr.trackId);
    if (!lst) { lst = []; assigned.set(tr.trackId, lst); }
    lst.push(c);
  }

  // 8.3: схлопывание зоны неопределённости — только если есть exact_id-призраки с multiSensorConfirmed.
  const collapsedNew = new Set();
  if (exactIdGhosts.length > 0) {
    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i];
      if (prevIds.has(tr.trackId) || tr.status !== "active") continue;
      const obsOfNew = assigned.get(tr.trackId) ?? [];
      for (let gi = 0; gi < exactIdGhosts.length; gi++) {
        const g = exactIdGhosts[gi];
        if (g.trackId === tr.trackId || g.status !== "ghost") continue;
        const sameId = obsOfNew.some((c) => sameExactIdentity(g, c)) || sigint.some((s) => {
          const sp = contactPosition(s);
          const near = !sp || dist(sp, { e: tr.position.eastingM, n: tr.position.northingM }) <= radius;
          return near && sameExactIdentity(g, s) && (s.confirmCorrelation === true || block8SensorKind(s) === "sigint");
        });
        if (!sameId) continue;
        g.status = "active";
        g.position = tr.position;
        g.lastSeenTurn = t;
        g.lostAtTurn = null;
        g.lastKnownPosition = null;
        g.markerStatus = null;
        g.lastKnownMarker = null;
        g.lastSeenAt = { turn: t, position: g.position, mgrs: g.position.mgrs };
        const before = g.aouRadiusM;
        g.aouRadiusM = g.baseAouM ?? AOU_DEFAULTS.baseAouM;
        g.aouCollapsedTurn = t;
        for (const c of obsOfNew) {
          pushRing(g.observations, compactObservation(c), maxObs);
          recordSource(g, c);
          upgradeContactClassification(g, c, { turn: t });
        }
        collapsedNew.add(tr.trackId);
        log.push("Зона неопределённости контакта " + g.trackId + " схлопнута: точно опознанная единица («" + (g.exactIdentity ?? g.callsign ?? g.orbatAffiliation ?? "exact_id")
          + "», подтверждена несколькими независимыми источниками) вновь обнаружена в " + g.position.mgrs + "; радиус зоны " + Math.round(before ?? 0) + " м → " + Math.round(g.aouRadiusM) + " м, дубликат " + tr.trackId + " не создаётся.");
        let glst = assigned.get(g.trackId);
        if (!glst) { glst = []; assigned.set(g.trackId, glst); }
        for (const c of obsOfNew) glst.push(c);
        break;
      }
    }
  }
  const live = collapsedNew.size > 0 ? tracks.filter((x) => !collapsedNew.has(x.trackId)) : tracks;

  // Контакт, переведённый в «призрак» на этом ходу только из-за отсутствия оптики, остаётся активным при акустике/РЛС рядом.
  if (presence.length && visual.length === 0) {
    for (let i = 0; i < live.length; i++) {
      const tr = live[i];
      if (tr.status !== "ghost" || tr.lostAtTurn !== t || !prevIds.has(tr.trackId)) continue;
      const lp = tr.lastKnownPosition ?? tr.position;
      const hit = presence.find((x) => dist(x.p, { e: lp.eastingM, n: lp.northingM }) <= radius);
      if (!hit) continue;
      tr.status = "active";
      tr.lostAtTurn = null;
      tr.lastKnownPosition = null;
      tr.markerStatus = null;
      tr.lastKnownMarker = null;
      activeGrid.add(tr, tr.position.eastingM, tr.position.northingM);
      log.push("Контакт " + tr.trackId + " продолжает наблюдаться средством «" + sensorRu(hit.kind) + "» — активное сопровождение сохранено.");
    }
  }

  // Акустика / РЛС: корреляция с активным контактом рядом либо отдельный контакт.
  for (let i = 0; i < presence.length; i++) {
    const { c, p, kind } = presence[i];
    let tr = null;
    let bestD = Infinity;
    activeGrid.query(p.e, p.n, radius, (cand) => {
      if (cand.status !== "active" || collapsedNew.has(cand.trackId)) return;
      if (!sameSideOrAny(cand.side, c.side)) return;
      const d = dist(p, { e: cand.position.eastingM, n: cand.position.northingM });
      if (d <= radius && d < bestD) { bestD = d; tr = cand; }
    });
    if (!tr) {
      tr = newBlock8Track(res, c, p, t);
      ensureTierFields(tr);
      initAou(tr, c);
      live.push(tr);
      activeGrid.add(tr, tr.position.eastingM, tr.position.northingM);
      log.push("Контакт " + tr.trackId + " обнаружен средством «" + sensorRu(kind) + "» в " + tr.position.mgrs + ".");
    } else {
      const hadVisual = (tr.sources ?? []).some((s) => isVisualSensor(s.sensorType)) || (assigned.get(tr.trackId) ?? []).length > 0
        || (tr.sourceTypes ?? []).some((s) => s === "uav" || s === "ground_observer");
      pushRing(tr.observations, compactObservation(c), maxObs);
      if (!(tr.sourceTypes ?? []).includes(kind)) tr.sourceTypes.push(kind);
      if (hadVisual) {
        ensureTierFields(tr);
        pushRing(tr.classificationHistory, {
          turn: t, fromTier: tr.classificationTier, toTier: tr.classificationTier, observerId: observerIdOf(c), sensorType: kind,
          reasonRu: "Перекрёстная корреляция: " + sensorRu(kind) + " (наблюдатель " + observerIdOf(c) + ") и визуальное наблюдение рядом отнесены к одному контакту " + tr.trackId + ".",
        }, maxClsHist);
        tr.crossCorrelated = true;
        log.push("Перекрёстная корреляция: данные «" + sensorRu(kind) + "» от наблюдателя " + observerIdOf(c) + " соотнесены с визуальным контактом " + tr.trackId + " в " + tr.position.mgrs + " — контакт уточнён.");
      }
    }
    let lst = assigned.get(tr.trackId);
    if (!lst) { lst = []; assigned.set(tr.trackId, lst); }
    lst.push(c);
  }

  // Ступени опознания по наблюдениям этого хода.
  for (let i = 0; i < live.length; i++) {
    const tr = live[i];
    ensureTierFields(tr);
    const list = assigned.get(tr.trackId) ?? [];
    for (let k = 0; k < list.length; k++) {
      const c = list[k];
      recordSource(tr, c);
      upgradeContactClassification(tr, c, { turn: t });
      if (exactIdentityOf(c) !== null && classifyContactTier(c) === "exact_id") tr.exactIdentity = tr.exactIdentity ?? exactIdentityOf(c);
      if (c.unitId !== undefined && tr.unitId === undefined) tr.unitId = c.unitId;
      if (typeof c.speedMPerTurn === "number") tr.speedMPerTurn = c.speedMPerTurn;
    }
    if (tr.orbatKnown && tr.classificationTier !== "exact_id") {
      const s = sigint.find((x) => x.trackId === tr.trackId) ?? sigint[0] ?? { sourceType: "sigint" };
      recordSource(tr, s);
      upgradeContactClassification(tr, { ...s, sourceType: "sigint", orbatAffiliation: tr.orbatAffiliation ?? s.orbatAffiliation, callsign: tr.callsign ?? s.callsign }, { turn: t, tier: "exact_id" });
      tr.exactIdentity = tr.exactIdentity ?? tr.callsign ?? tr.orbatAffiliation ?? null;
    }
    if (list.length > 0 && tr.classificationTier !== "exact_id") {
      const kinds = new Set((tr.sources ?? []).map((s) => s.sensorType));
      if (kinds.size >= 2) {
        const c = list.find((x) => x.crossSensorIntel === true && exactIdentityOf(x) !== null);
        if (c) upgradeContactClassification(tr, c, { turn: t, tier: "exact_id" });
      }
    }
    if (tr.classificationHistory.length > maxClsHist) {
      tr.classificationHistory.splice(0, tr.classificationHistory.length - maxClsHist);
    }
    tr.classificationTierRu = CONTACT_CLASSIFICATION_TIER_RU[tr.classificationTier];
    pushHistoryFor(hist, list, t, tr, maxHist);
  }

  // Метки «была тут» и расширение зоны неопределённости (журнал только при первом расширении, без спама каждый ход).
  for (let i = 0; i < live.length; i++) {
    const tr = live[i];
    initAou(tr, null);
    if (tr.status === "ghost") {
      markLost(tr);
      const elapsed = Math.max(0, t - (tr.lostAtTurn ?? t));
      const prevAou = tr.aouRadiusM ?? 0;
      const grown = Math.min(AOU_DEFAULTS.maxAouM, (tr.baseAouM ?? AOU_DEFAULTS.baseAouM) + tr.speedMPerTurn * elapsed);
      if (grown > prevAou || elapsed === 0) tr.aouRadiusM = r1(Math.max(grown, tr.baseAouM ?? AOU_DEFAULTS.baseAouM));
      tr.aouElapsedTurns = elapsed;
      if (elapsed === 1 && tr.aouRadiusM > prevAou && prevById.has(tr.trackId)) {
        log.push("Контакт " + tr.trackId + ": зона неопределённости («была тут», " + (tr.lastSeenAt?.mgrs ?? "—") + ") расширена до " + Math.round(tr.aouRadiusM) + " м.");
      }
    } else if (tr.status === "active") {
      if (tr.markerStatus === "last_known" && tr.aouCollapsedTurn !== t) {
        tr.markerStatus = null;
        tr.lastKnownMarker = null;
      }
      if (tr.aouCollapsedTurn !== t) tr.aouRadiusM = tr.baseAouM ?? AOU_DEFAULTS.baseAouM;
    }
  }

  // Явное подтверждение РТР, снявшее «призрак»: зона неопределённости surviving-контакта схлопнута.
  for (let i = 0; i < retired.length; i++) {
    const r = retired[i];
    if (prevRetiredIds.has(r.trackId) || !r.mergedIntoTrackId) continue;
    const tgt = live.find((x) => x.trackId === r.mergedIntoTrackId);
    if (tgt) {
      tgt.aouRadiusM = tgt.baseAouM ?? AOU_DEFAULTS.baseAouM;
      tgt.aouCollapsedTurn = t;
    }
  }

  return { ...res, tracks: live, retiredTracks: retired, observerHistories: hist, logEntries: [...(res.logEntries ?? []), ...log] };
}

function pushHistoryFor(hist, list, t, tr, maxHist) {
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    pushObserverHistory(hist, c, t, tr.trackId, classifyContactTier(c), maxHist);
  }
}

/** Слияние контактов с добавлением ступени опознания Блока 8 (существующие поля не меняются). */
export function fuseSensorContacts(contacts, options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [contacts] }, () => fuseSensorContactsWithBattleFrame(contacts, options));
}

function fuseSensorContactsWithBattleFrame(contacts, options = {}) {
  INFERRED_FRAME = null;
  const out = fuseSensorContactsCore(contacts, options);
  const trackMembers = out._trackMembers ?? [];
  const rawList = out._list ?? [];
  delete out._trackMembers;
  delete out._list;
  const fallbackPool = rawList.map((x) => x.c);
  for (let i = 0; i < out.tracks.length; i++) {
    const tr = out.tracks[i];
    const members = trackMembers[i] ?? [];
    ensureTierFields(tr);
    tr.classificationTier = "unknown";
    tr.classificationHistory = [];
    tr.sources = [];
    const pool = members.length ? members : fallbackPool;
    for (let k = 0; k < pool.length; k++) {
      const c = pool[k];
      recordSource(tr, c);
      upgradeContactClassification(tr, c, { turn: c.turn ?? null });
    }
    if (tr.orbatKnown && tr.classificationTier !== "exact_id") {
      const s = pool.find((c) => block8SensorKind(c) === "sigint") ?? { sourceType: "sigint" };
      upgradeContactClassification(tr, { ...s, sourceType: "sigint", callsign: tr.callsign, orbatAffiliation: tr.orbatAffiliation }, { turn: s.turn ?? null, tier: "exact_id" });
    }
    tr.classificationTierRu = CONTACT_CLASSIFICATION_TIER_RU[tr.classificationTier];
  }
  return out;
}

export const BDA_CUE_RU = Object.freeze({ smoke: "дым", fire: "пожар", immobilized: "обездвижена", destroyed: "уничтожена" });

function bdaHasObserver(ctx) {
  if (!ctx || typeof ctx !== "object") return false;
  if (ctx.hasActiveObserver === false || ctx.observerActive === false || ctx.hasObserver === false) return false;
  if (ctx.hasActiveObserver === true || ctx.observerActive === true || ctx.hasObserver === true || ctx.observed === true) return true;
  const obs = ctx.observer ?? ctx.observers ?? null;
  if (Array.isArray(obs)) return obs.some((o) => o && o.active !== false);
  if (obs && typeof obs === "object") return obs.active !== false;
  if (typeof obs === "string") return true;
  if (ctx.sensorType || ctx.observerId) return ctx.active !== false;
  return false;
}

/**
 * Честная оценка результата поражения (BDA) строго по наблюдению.
 * Без активного наблюдателя — «результат не подтверждён». С наблюдателем — только видимые признаки.
 */
export function evaluateObservedBda(target, observationCtx = {}) {
  INFERRED_FRAME = null;
  const tg = target ?? {};
  const ctx = observationCtx ?? {};
  const targetId = tg.targetId ?? tg.id ?? tg.unitId ?? null;
  if (!bdaHasObserver(ctx)) {
    return {
      targetId,
      status: "unconfirmed",
      statusRu: "результат не подтверждён",
      labelRu: "результат не подтверждён",
      observed: false,
      observedCues: [],
      observedCuesRu: [],
      observerId: null,
      sensorType: null,
      summaryRu: "BDA по цели " + (targetId ?? "—") + ": результат не подтверждён — активного наблюдения (БпЛА, НП, оптика) нет.",
    };
  }
  const ds = tg.damageState ?? {};
  const cues = [];
  const destroyed = tg.destroyed === true || ds.destroyed === true || tg.catastrophicKill === true || ds.catastrophicKill === true
    || tg.status === "destroyed" || ds.fire?.burnedOut === true || tg.ammoDetonation === true;
  const fire = tg.fire === true || tg.burning === true || tg.onFire === true || ds.fire === true || ds.fire?.active === true || ds.burning === true;
  const smoke = tg.smoke === true || tg.smoking === true || ds.smoke === true || ds.smoking === true || fire || destroyed;
  const moving = tg.moving === true || tg.isMoving === true || (typeof tg.speedMps === "number" && tg.speedMps > 0.1);
  const immobileFlag = tg.immobilized === true || tg.mobilityKill === true || ds.immobilized === true || ds.mobilityKill === true || tg.moving === false;
  if (smoke) cues.push("smoke");
  if (fire && !destroyed) cues.push("fire");
  if (destroyed) cues.push("fire");
  if (immobileFlag && !moving && !destroyed) cues.push("immobilized");
  if (destroyed) cues.push("destroyed");
  const uniq = [...new Set(cues)];
  const observerId = ctx.observerId ?? ctx.observer?.observerId ?? ctx.observer?.id ?? (typeof ctx.observer === "string" ? ctx.observer : null);
  const sensorType = ctx.sensorType ?? ctx.observer?.sensorType ?? null;
  const status = destroyed ? "destroyed" : uniq.length ? "damaged_observed" : "no_visible_damage";
  const statusRu = destroyed ? "уничтожена (наблюдается)" : uniq.length ? "наблюдаются признаки поражения" : "видимых признаков поражения нет";
  return {
    targetId,
    status,
    statusRu,
    observed: true,
    observedCues: uniq,
    observedCuesRu: uniq.map((c) => BDA_CUE_RU[c]),
    observerId,
    sensorType,
    turn: ctx.turn ?? null,
    summaryRu: "BDA по цели " + (targetId ?? "—") + " по данным наблюдателя " + (observerId ?? "—") + (sensorType ? " (" + sensorType + ")" : "") + ": "
      + (uniq.length ? uniq.map((c) => BDA_CUE_RU[c]).join(", ") : "видимых признаков поражения нет") + ".",
  };
}

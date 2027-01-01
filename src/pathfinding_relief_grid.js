// Кэш отметок рельефа для планировщика маршрутов.
// elevationAt боевой местности переводит UTM -> широта/долгота на каждый вызов, и проверка уклона
// вызывает его десятки миллионов раз на длинном маршруте. Здесь отметки один раз снимаются
// в узлах регулярной сетки UTM (шаг RELIEF_GRID_STEP_M) и дальше читаются билинейно.
// Сетка хранится блоками и заполняется лениво, только для запрошенных узлов.
// Кэш привязан к функции elevationAt (WeakMap) и сбрасывается при смене elevationAt._demCacheId.
//
// Для функций боевой местности (_demCacheId >= BATTLE_DEM_ID_BASE) узел сетки запрашивается
// как elevationAt({ lat, lon }): перевод UTM -> широта/долгота делается локальной квадратичной
// аппроксимацией, построенной по точным значениям utmToLatLon (ошибка порядка сантиметров
// в пределах 9 км). Это допущение ради скорости; маршруты остаются в пределах 1% по стоимости.
// Координаты маршрута переводятся в зоне самого маршрута, даже если она отличается от зоны местности.
// За пределами 9 км от опорной точки используется точный utmToLatLon.

import { resolveHemisphere, utmToLatLon } from "./mgrs.js";

export const RELIEF_GRID_STEP_M = 5;
const BATTLE_DEM_ID_BASE = 1_000_000;
const SHIFT = 5;
const BLOCK = 1 << SHIFT; // 32 узла на сторону блока
const MASK = BLOCK - 1;
const NODES = BLOCK * BLOCK;
const MAX_BLOCKS = 4096; // ограничение памяти: ≈ 32 МБ на функцию рельефа

const FIT_RADIUS_M = 9000;
const MAX_FITS = 16;
const MAX_FRAMES = 4;

const caches = new WeakMap();
const terrainFrames = new WeakMap();
const fits = new Map();

/** Запоминает зону UTM, в которой функция боевой местности принимает числовые координаты. */
export function setBattleElevationFrame(elevationAt, zone, hemisphere) {
  terrainFrames.set(elevationAt, { zone, hemisphere: resolveHemisphere(hemisphere ?? null) });
}

function cacheFor(elevationAt, zone, hemisphere, step) {
  const id = typeof elevationAt._demCacheId === "number" ? elevationAt._demCacheId : null;
  let root = caches.get(elevationAt);
  if (!root || root.id !== id) {
    root = { id, frames: new Map(), count: 0 };
    caches.set(elevationAt, root);
  }
  const terrain = terrainFrames.get(elevationAt);
  const key = id !== null && id >= BATTLE_DEM_ID_BASE
    ? [zone, hemisphere, step, terrain?.zone ?? "", terrain?.hemisphere ?? ""].join("|")
    : String(step);
  let c = root.frames.get(key);
  if (c) {
    root.frames.delete(key);
    root.frames.set(key, c);
    return c;
  }
  if (root.frames.size >= MAX_FRAMES) {
    const first = root.frames.keys().next().value;
    root.count -= root.frames.get(first).table.size;
    root.frames.delete(first);
  }
  c = { id, table: new Map(), root };
  root.frames.set(key, c);
  return c;
}

// Квадратичная аппроксимация (e, n) -> (lat, lon) около (e0, n0) по МНК на сетке 7x7 в радиусе R.
function buildFit(zone, hemisphere, e0, n0) {
  const R = 9000;
  const rows = [];
  for (let i = -3; i <= 3; i++) {
    for (let j = -3; j <= 3; j++) {
      const e = (i * R) / 3;
      const n = (j * R) / 3;
      const ll = utmToLatLon(zone, hemisphere, e0 + e, n0 + n);
      rows.push([e, n, ll.lat, ll.lon]);
    }
  }
  // Разрыв долготы на антимеридиане: аппроксимация неприменима, используем точный перевод.
  let minLon = Infinity, maxLon = -Infinity;
  for (const row of rows) {
    if (row[3] < minLon) minLon = row[3];
    if (row[3] > maxLon) maxLon = row[3];
  }
  if (maxLon - minLon > 180) return null;
  const solve = (idx) => {
    const A = Array.from({ length: 6 }, () => new Array(7).fill(0));
    for (const p of rows) {
      const b = [1, p[0], p[1], p[0] * p[0], p[0] * p[1], p[1] * p[1]];
      for (let r = 0; r < 6; r++) {
        for (let k = 0; k < 6; k++) A[r][k] += b[r] * b[k];
        A[r][6] += b[r] * p[idx];
      }
    }
    for (let col = 0; col < 6; col++) {
      let piv = col;
      for (let r = col + 1; r < 6; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
      [A[col], A[piv]] = [A[piv], A[col]];
      for (let r = 0; r < 6; r++) {
        if (r === col) continue;
        const f = A[r][col] / A[col][col];
        for (let k = col; k < 7; k++) A[r][k] -= f * A[col][k];
      }
    }
    return A.map((row, i) => row[6] / row[i]);
  };
  return { e0, n0, lat: solve(2), lon: solve(3), zone, hemisphere };
}

/**
 * Возвращает функцию (eastingM, northingM) -> высота, билинейно интерполирующую узлы сетки.
 * У функции есть метод flatBetween(e1, n1, e2, n2, padM): true, если все узлы сетки,
 * участвующие в билинейной выборке внутри отрезка, расширенного на padM, имеют одну и ту же высоту.
 */
export function reliefGridSampler(elevationAt, zone, hemisphere, originE, originN, stepM) {
  if (stepM === undefined) {
    const resM = elevationAt && Number.isFinite(elevationAt._demResolutionM) ? elevationAt._demResolutionM : 0;
    stepM = resM >= 60 ? Math.min(25, Math.max(RELIEF_GRID_STEP_M, Math.floor(resM / 6))) : RELIEF_GRID_STEP_M;
  }
  const terrainFrame = elevationAt && (typeof elevationAt === "function" || typeof elevationAt === "object") ? terrainFrames.get(elevationAt) : null;
  const hemi = hemisphere === "N" || hemisphere === "S" ? hemisphere : resolveHemisphere(hemisphere ?? null, terrainFrame ?? null);
  const c = cacheFor(elevationAt, zone, hemi, stepM);
  const table = c.table;
  const inv = 1 / stepM;
  const step = stepM;
  const id = c.id;
  const useLatLon = id !== null && id >= BATTLE_DEM_ID_BASE && Number.isInteger(zone) && zone >= 1 && zone <= 60;

  // Каждая зона и опорная точка имеют собственную аппроксимацию; кэш ограничен.
  let fit = null;
  const terrain = terrainFrames.get(elevationAt);
  const sameFrame = !terrain || (terrain.zone === zone && terrain.hemisphere === hemi);
  if (useLatLon && sameFrame && Number.isFinite(originE) && Number.isFinite(originN)) {
    const key = zone + "|" + hemi + "|" + originE + "|" + originN;
    if (fits.has(key)) {
      fit = fits.get(key);
      fits.delete(key);
      fits.set(key, fit);
    } else {
      fit = buildFit(zone, hemi, originE, originN);
      if (fits.size >= MAX_FITS) fits.delete(fits.keys().next().value);
      fits.set(key, fit);
    }
  }
  const llPoint = { lat: 0, lon: 0 };
  const evalLL = (coef, e, n) => coef[0] + coef[1] * e + coef[2] * n + coef[3] * e * e + coef[4] * e * n + coef[5] * n * n;

  let lastBi = -1;
  let lastB = null;
  const blockOf = (ix, iy) => {
    const bi = ((ix >> SHIFT) + 32768) * 65536 + ((iy >> SHIFT) + 32768);
    if (bi === lastBi && lastB !== null) return lastB;
    let b = table.get(bi);
    if (b === undefined) {
      if (c.root.count >= MAX_BLOCKS) {
        for (const other of c.root.frames.values()) {
          // Не очищаем чужие таблицы частично: сбрасываем все системы координат этой функции.
          other.table.clear();
        }
        c.root.count = 0;
        lastBi = -1;
        lastB = null;
      }
      b = { z: new Float64Array(NODES), filled: new Uint8Array(NODES), count: 0, min: Infinity, max: -Infinity };
      table.set(bi, b);
      c.root.count++;
    }
    lastBi = bi;
    lastB = b;
    return b;
  };
  const nodeAt = (b, li, ix, iy) => {
    if (b.filled[li]) return b.z[li];
    const e = ix * step;
    const n = iy * step;
    let v;
    if (useLatLon) {
      const de = fit ? e - fit.e0 : 0;
      const dn = fit ? n - fit.n0 : 0;
      if (fit && de * de + dn * dn <= FIT_RADIUS_M * FIT_RADIUS_M) {
        llPoint.lat = evalLL(fit.lat, de, dn);
        llPoint.lon = evalLL(fit.lon, de, dn);
      } else {
        const ll = utmToLatLon(zone, hemi, e, n);
        llPoint.lat = ll.lat;
        llPoint.lon = ll.lon;
      }
      v = elevationAt(llPoint);
    } else {
      v = elevationAt(e, n);
    }
    b.z[li] = v;
    b.filled[li] = 1;
    b.count++;
    if (v < b.min) b.min = v;
    if (v > b.max) b.max = v;
    return v;
  };
  const fillBlock = (b, bx, by) => {
    if (b.count === NODES) return;
    const ix0 = bx << SHIFT;
    const iy0 = by << SHIFT;
    for (let ly = 0; ly < BLOCK; ly++) {
      for (let lx = 0; lx < BLOCK; lx++) nodeAt(b, (ly << SHIFT) | lx, ix0 + lx, iy0 + ly);
    }
  };
  const node = (ix, iy) => {
    const b = blockOf(ix, iy);
    return nodeAt(b, ((iy & MASK) << SHIFT) | (ix & MASK), ix, iy);
  };

  const sample = (e, n) => {
    const fx = e * inv;
    const fy = n * inv;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const lx = ix & MASK;
    const ly = iy & MASK;
    if (lx < MASK && ly < MASK) {
      const b = blockOf(ix, iy);
      const li = (ly << SHIFT) | lx;
      if (b.count === NODES) {
        const z = b.z;
        const z00 = z[li];
        if (tx === 0 && ty === 0) return z00;
        const z10 = tx === 0 ? z00 : z[li + 1];
        if (ty === 0) return z00 + (z10 - z00) * tx;
        const z01 = z[li + BLOCK];
        const z11 = tx === 0 ? z01 : z[li + BLOCK + 1];
        const a = z00 + (z10 - z00) * tx;
        const b2 = z01 + (z11 - z01) * tx;
        return a + (b2 - a) * ty;
      }
      const z00 = nodeAt(b, li, ix, iy);
      if (tx === 0 && ty === 0) return z00;
      const z10 = tx === 0 ? z00 : nodeAt(b, li + 1, ix + 1, iy);
      if (ty === 0) return z00 + (z10 - z00) * tx;
      const z01 = nodeAt(b, li + BLOCK, ix, iy + 1);
      const z11 = tx === 0 ? z01 : nodeAt(b, li + BLOCK + 1, ix + 1, iy + 1);
      const a = z00 + (z10 - z00) * tx;
      const b2 = z01 + (z11 - z01) * tx;
      return a + (b2 - a) * ty;
    }
    const z00 = node(ix, iy);
    if (tx === 0 && ty === 0) return z00;
    const z10 = tx === 0 ? z00 : node(ix + 1, iy);
    if (ty === 0) return z00 + (z10 - z00) * tx;
    const z01 = node(ix, iy + 1);
    const z11 = tx === 0 ? z01 : node(ix + 1, iy + 1);
    const a = z00 + (z10 - z00) * tx;
    const b2 = z01 + (z11 - z01) * tx;
    return a + (b2 - a) * ty;
  };

  let flatMinE = Infinity, flatMaxE = -Infinity, flatMinN = Infinity, flatMaxN = -Infinity;
  sample.flatBetween = (e1, n1, e2, n2, padM) => {
    const qMinE = Math.min(e1, e2) - padM, qMaxE = Math.max(e1, e2) + padM;
    const qMinN = Math.min(n1, n2) - padM, qMaxN = Math.max(n1, n2) + padM;
    if (qMinE >= flatMinE && qMaxE <= flatMaxE && qMinN >= flatMinN && qMaxN <= flatMaxN) return true;
    // Быстрый отказ для неровной местности без заполнения целых блоков 32x32.
    const z1 = sample(e1, n1);
    if (z1 !== sample(e2, n2)) return false;
    const ix0 = Math.floor((Math.min(e1, e2) - padM) * inv);
    const ix1 = Math.floor((Math.max(e1, e2) + padM) * inv) + 1;
    const iy0 = Math.floor((Math.min(n1, n2) - padM) * inv);
    const iy1 = Math.floor((Math.max(n1, n2) + padM) * inv) + 1;
    let ref = null;
    for (let bx = ix0 >> SHIFT; bx <= ix1 >> SHIFT; bx++) {
      for (let by = iy0 >> SHIFT; by <= iy1 >> SHIFT; by++) {
        const lx0 = Math.max(ix0, bx << SHIFT) & MASK;
        const lx1 = Math.min(ix1, (bx << SHIFT) + MASK) & MASK;
        const ly0 = Math.max(iy0, by << SHIFT) & MASK;
        const ly1 = Math.min(iy1, (by << SHIFT) + MASK) & MASK;
        const b = blockOf(bx << SHIFT, by << SHIFT);
        fillBlock(b, bx, by);
        if (b.min === b.max) {
          if (ref === null) ref = b.min;
          else if (b.min !== ref) return false;
          continue;
        }
        const whole = lx0 === 0 && ly0 === 0 && lx1 === MASK && ly1 === MASK;
        if (whole && b.count === NODES) {
          if (b.min !== b.max) return false;
          if (ref === null) ref = b.min;
          else if (b.min !== ref) return false;
          continue;
        }
        for (let ly = ly0; ly <= ly1; ly++) {
          for (let lx = lx0; lx <= lx1; lx++) {
            const v = nodeAt(b, (ly << SHIFT) | lx, (bx << SHIFT) + lx, (by << SHIFT) + ly);
            if (ref === null) ref = v;
            else if (v !== ref) return false;
          }
        }
      }
    }
    // Запоминаем именно проверенный плоский прямоугольник узлов (без объединения).
    const rMinE = ix0 * step, rMaxE = ix1 * step, rMinN = iy0 * step, rMaxN = iy1 * step;
    if ((rMaxE - rMinE) * (rMaxN - rMinN) > (flatMaxE - flatMinE) * (flatMaxN - flatMinN) || flatMinE === Infinity) {
      flatMinE = rMinE; flatMaxE = rMaxE; flatMinN = rMinN; flatMaxN = rMaxN;
    }
    return true;
  };
  return sample;
}

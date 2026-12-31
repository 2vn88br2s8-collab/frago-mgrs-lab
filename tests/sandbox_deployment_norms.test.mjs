// tests/sandbox_deployment_norms.test.mjs — Полигон: нормы фронта и глубины развёртывания,
// взаимное наблюдение и огневая связь, предупреждения при ручном перемещении.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Q from "../src/quick_battle.js";
import * as D from "../src/sandbox_deployment.js";
import { defaultSandboxPersonnelFactory } from "../src/sandbox_personnel_factory.js";
import { distanceMeters, azimuthDeg, offsetMeters } from "../src/mgrs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

const build = (setup) => Q.buildSandboxScenario(setup, { personnelFactory: defaultSandboxPersonnelFactory });
const STRUCT = "zsu_mb_btr_var0";

// Независимая локальная система: глубина — расстояние до оси в сторону своей стороны;
// «вправо» — направление взгляда на противника, повёрнутое на 90° по часовой.
function geom(sc, side) {
  const c = sc.location.center;
  const axis = sc.location.axisBearingDeg;
  const u = sc.units.find((x) => x.side === side);
  const rel = ((azimuthDeg(c, u.position) - axis) * Math.PI) / 180;
  const sideSign = Math.sign(Math.sin(rel));
  // Нормаль от оси к стороне: axis + 90 или axis - 90.
  const n1 = (axis + 90) % 360;
  const p1 = offsetMeters(c, n1, 1000);
  const r1 = ((azimuthDeg(c, p1) - axis) * Math.PI) / 180;
  const rearBearing = Math.sign(Math.sin(r1)) === sideSign ? n1 : (axis + 270) % 360;
  const facing = rearBearing; // rearBearingDeg указывает от стороны к противнику
  const rightBearing = (facing + 90) % 360;
  return {
    depth(pos) {
      const d = distanceMeters(c, pos);
      const a = ((azimuthDeg(c, pos) - axis) * Math.PI) / 180;
      return Math.abs(d * Math.sin(a));
    },
    right(pos) {
      const d = distanceMeters(c, pos);
      const a = ((azimuthDeg(c, pos) - rightBearing) * Math.PI) / 180;
      return d * Math.cos(a);
    },
    rightBearing,
  };
}

function squadsOf(sc, side) {
  const us = sc.units.filter((u) => u.side === side);
  return us.filter((u) => u.echelon === "squad" && u.structureRole === "mechanized");
}

function platoonOf(u, sc) {
  if (u.echelon === "platoon") return u.structureNodeId;
  const byNode = new Map(sc.units.filter((x) => x.side === u.side).map((x) => [x.structureNodeId, x]));
  let cur = byNode.get(u.parentNodeId);
  while (cur) {
    if (cur.echelon === "platoon") return cur.structureNodeId;
    cur = byNode.get(cur.parentNodeId);
  }
  return u.parentNodeId;
}
function companyOf(u) {
  const m = /^(mr\d+)_/.exec(u.structureNodeId || "");
  return m ? m[1] : null;
}

const COMBOS = [];
for (const battalion of ["line", "two_echelons"]) for (const company of ["line", "two_echelons"]) for (const platoon of ["line", "two_echelons"]) COMBOS.push({ battalion, company, platoon });

function setupFor(t, structureId = STRUCT) {
  return Q.createDefaultSandboxSetup({ sides: { zsu: { structureId }, rf: { structureId } }, deployment: { zsu: { templates: t }, rf: { templates: t } } });
}

const SQ_MIN = 50;
const TOL = 2;

test("1. Данные: нормы пользователя и зона под фронт 5 км и глубину 3 км", () => {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, "data/sandbox_deployment.json"), "utf8"));
  assert.equal(data.norms.squad.frontageMinM, 50);
  assert.equal(data.norms.squad.frontageMaxM, 100);
  assert.equal(data.norms.squad.intervalInPlatoonM, 50);
  assert.equal(data.norms.platoon.frontageMinM, 150);
  assert.equal(data.norms.platoon.frontageMaxM, 400);
  assert.equal(data.norms.platoon.intervalBetweenPlatoonsMinM, 50);
  assert.equal(data.norms.platoon.intervalBetweenPlatoonsMaxM, 300);
  assert.equal(data.norms.platoon.depthMaxM, 300);
  assert.equal(data.norms.company.frontageMaxM, 1500);
  assert.equal(data.norms.company.depthMaxM, 1000);
  assert.equal(data.norms.company.cpMaxDistanceM, 800);
  assert.equal(data.norms.battalion.frontageMaxM, 5000);
  assert.equal(data.norms.battalion.depthMaxM, 3000);
  for (const k of ["squad", "platoon", "company", "battalion", "mutualSupport"]) assert.equal(data.norms[k].source, "user requirement", k);
  assert.equal(data.placement.search.tag, "допущение");
  assert.ok(data.zone.depthM >= 3000, "глубина зоны не меньше глубины батальона");
  assert.ok(2 * data.zone.halfWidthM >= 5000, "ширина зоны не меньше фронта батальона");
});

test("2. Все сочетания шаблонов: фронт, интервалы и глубина в пределах норм на каждом уровне", () => {
  for (const t of COMBOS) {
    const sc = build(setupFor(t));
    for (const side of ["zsu", "rf"]) {
      const g = geom(sc, side);
      const sq = squadsOf(sc, side).map((u) => ({ u, r: g.right(u.position), d: g.depth(u.position) }));
      assert.ok(sq.length >= 9, side + " отделений: " + sq.length + " " + JSON.stringify(t));
      const tag = side + " " + JSON.stringify(t);
      const front = Math.min(...sq.map((x) => x.d));
      const bnF = Math.max(...sq.map((x) => x.r)) - Math.min(...sq.map((x) => x.r)) + SQ_MIN;
      assert.ok(bnF <= 5000 + TOL, "фронт батальона " + bnF + " " + tag);
      const fieldRoles = new Set(["depot", "transport", "repair_base"]);
      for (const u of sc.units.filter((x) => x.side === side && !fieldRoles.has(x.structureRole))) assert.ok(g.depth(u.position) - front <= 3000 + TOL, "глубина батальона " + u.id + " " + tag);
      for (const u of sc.units.filter((x) => x.side === side && fieldRoles.has(x.structureRole))) {
        const d = g.depth(u.position) - front;
        assert.ok(d >= 4000 - TOL && d <= 10000 + TOL, "полевой тыл " + u.id + " " + d + " " + tag);
      }

      const byPl = new Map();
      for (const x of sq) { const k = platoonOf(x.u, sc); if (!byPl.has(k)) byPl.set(k, []); byPl.get(k).push(x); }
      for (const [pl, list] of byPl) {
        const f = Math.max(...list.map((x) => x.r)) - Math.min(...list.map((x) => x.r)) + SQ_MIN;
        if (list.length > 1) assert.ok(f >= 150 - TOL && f <= 400 + TOL, "фронт взвода " + pl + " " + f + " " + tag);
        const dep = Math.max(...list.map((x) => x.d)) - Math.min(...list.map((x) => x.d));
        assert.ok(dep <= 300 + TOL, "глубина взвода " + pl + " " + dep + " " + tag);
        if (t.platoon === "two_echelons" && list.length >= 3) {
          const rear = list.filter((x) => x.d > Math.min(...list.map((y) => y.d)) + 50);
          assert.equal(rear.length, 1, "одно отделение во второй линии взвода " + pl + " " + tag);
        }
        const same = [...list].sort((a, b) => b.r - a.r);
        for (let i = 0; i < same.length - 1; i++) {
          if (Math.abs(same[i].d - same[i + 1].d) > TOL) continue;
          const spacing = same[i].r - same[i + 1].r;
          assert.ok(spacing >= 100 - TOL && spacing <= 150 + TOL, "шаг отделений взвода " + spacing + " " + tag);
        }
      }
      const byCo = new Map();
      for (const x of sq) { const k = companyOf(x.u); if (!byCo.has(k)) byCo.set(k, []); byCo.get(k).push(x); }
      for (const [co, list] of byCo) {
        const f = Math.max(...list.map((x) => x.r)) - Math.min(...list.map((x) => x.r)) + SQ_MIN;
        assert.ok(f <= 1500 + TOL, "фронт роты " + co + " " + f + " " + tag);
        const dep = Math.max(...list.map((x) => x.d)) - Math.min(...list.map((x) => x.d));
        assert.ok(dep <= 1000 + TOL, "глубина роты " + co + " " + dep + " " + tag);
      }
      // Соседи по фронту в одной линии: интервал между отделениями разных взводов 50–300 м.
      const lines = new Map();
      for (const x of sq) { const k = Math.round(x.d / 25); if (!lines.has(k)) lines.set(k, []); lines.get(k).push(x); }
      for (const list of lines.values()) {
        list.sort((a, b) => b.r - a.r);
        for (let i = 0; i < list.length - 1; i++) {
          if (platoonOf(list[i].u, sc) === platoonOf(list[i + 1].u, sc)) continue;
          const gap = list[i].r - list[i + 1].r - SQ_MIN;
          const a = list[i], b = list[i + 1];
          // Только тыловые группы за разными передовыми подразделениями.
          // На первой линии интервал 50–300 м обязателен и между соседними ротами.
          const rearSupportGroup = (x) => {
            if (x.d <= front + TOL) return null;
            const pl = platoonOf(x.u, sc);
            if (!pl) return null;
            if (sq.some((y) => platoonOf(y.u, sc) === pl && y.d < x.d - 50)) return "platoon:" + pl;
            const co = companyOf(x.u);
            if (co && sq.some((y) => companyOf(y.u) === co && y.d < x.d - 50)) return "company:" + co;
            return null;
          };
          const supportA = rearSupportGroup(a), supportB = rearSupportGroup(b);
          const separatedRear = supportA !== null && supportB !== null && supportA !== supportB;
          if (separatedRear) {
            assert.ok(gap >= 50 - TOL, "интервал между взводами " + gap + " " + a.u.id + "/" + b.u.id + " " + tag);
            continue;
          }
          assert.ok(gap >= 50 - TOL && gap <= 300 + TOL, "интервал между взводами " + gap + " " + list[i].u.id + "/" + list[i + 1].u.id + " " + tag);
        }
      }
    }
  }
});

test("2а. Первая линия: между соседними ротами интервал 50–300 м и есть предупреждение о превышении", () => {
  for (const t of COMBOS) {
    const sc = build(setupFor(t));
    for (const side of ["zsu", "rf"]) {
      const g = geom(sc, side);
      const all = squadsOf(sc, side);
      const front = Math.min(...all.map((u) => g.depth(u.position)));
      const line = all.filter((u) => g.depth(u.position) <= front + TOL)
        .sort((a, b) => g.right(b.position) - g.right(a.position));
      const boundaries = [];
      for (let i = 0; i + 1 < line.length; i++) {
        const a = line[i], b = line[i + 1];
        if (companyOf(a) === companyOf(b)) continue;
        const gap = g.right(a.position) - g.right(b.position) - SQ_MIN;
        assert.ok(gap >= 50 - TOL && gap <= 300 + TOL, side + " " + a.id + "/" + b.id + ": " + gap);
        boundaries.push([a, b]);
      }
      assert.ok(boundaries.length > 0);
    }
  }

  const sc = build(setupFor({ battalion: "two_echelons", company: "line", platoon: "line" }));
  const g = geom(sc, "zsu");
  const units = structuredClone(sc.units.filter((u) => u.side === "zsu"));
  const rad = g.rightBearing * Math.PI / 180;
  for (const u of units) {
    if (companyOf(u) !== "mr2") continue;
    const first = g.right(units.find((v) => companyOf(v) === "mr1").position);
    const dir = g.right(units.find((v) => v.structureNodeId === "mr2_pl1_sq1").position) < first ? -1 : 1;
    const moved = offsetMeters(u.position, Math.sin(rad) * 700 * dir, Math.cos(rad) * 700 * dir);
    u.position = { ...u.position, lat: moved.lat, lon: moved.lon };
  }
  const n = D.evaluateDeploymentNorms(sc, "zsu", units);
  assert.ok(n.violations.some((v) => v.code === "platoon_interval_max" && v.unitIds.some((id) => id.includes("mr1_")) && v.unitIds.some((id) => id.includes("mr2_"))),
    JSON.stringify(n.violations));
});

test("3. Справа налево: первое подразделение стоит правее следующих", () => {
  const sc = build(setupFor({ battalion: "line", company: "line", platoon: "line" }));
  const g = geom(sc, "zsu");
  const sq = squadsOf(sc, "zsu");
  const rOf = (re) => sq.filter((u) => re.test(u.structureNodeId)).map((u) => g.right(u.position));
  const a = rOf(/mr1_pl1_/), b = rOf(/mr1_pl2_/), c = rOf(/mr2_pl1_/);
  assert.ok(a.length && b.length && c.length);
  assert.ok(Math.min(...a) > Math.max(...b), "1-й взвод 1-й роты правее 2-го");
  assert.ok(Math.min(...b) > Math.max(...c), "1-я рота правее 2-й");
});

test("4. КСП роты не далее 800 м от передовых отделений своей роты", () => {
  for (const t of COMBOS) {
    const sc = build(setupFor(t));
    for (const side of ["zsu", "rf"]) {
      const g = geom(sc, side);
      const sq = squadsOf(sc, side);
      const hqs = sc.units.filter((u) => u.side === side && /_hq$/.test(u.structureNodeId || "") && companyOf(u, sc) && u.echelon !== "platoon");
      assert.ok(hqs.length >= 3, "КСП рот найдены: " + hqs.length);
      for (const hq of hqs) {
        const co = companyOf(hq);
        const own = sq.filter((s) => companyOf(s) === co);
        const front = Math.min(...own.map((s) => g.depth(s.position)));
        const fwd = own.filter((s) => g.depth(s.position) <= front + TOL);
        const d = Math.min(...fwd.map((s) => distanceMeters(hq.position, s.position)));
        assert.ok(d <= 800 + TOL, hq.id + " " + d + " " + JSON.stringify(t));
      }
    }
  }
});

test("5. Плоская карта: соседние отделения видят друг друга, вторая линия видит и достаёт первую", () => {
  D.setDeploymentLosProvider(() => true);
  try {
    for (const t of COMBOS) {
      const sc = build(setupFor(t));
      for (const side of ["zsu", "rf"]) {
        const n = D.evaluateDeploymentNorms(sc, side);
        assert.ok(n.checks.observation.length > 0);
        assert.ok(n.checks.observation.every((o) => o.ok), "наблюдение " + side + " " + JSON.stringify(t));
        if (t.platoon === "two_echelons" || t.company === "two_echelons" || t.battalion === "two_echelons") assert.ok(n.checks.cover.length > 0, "есть вторая линия");
        assert.ok(n.checks.cover.every((c) => c.observes && c.covers), "огневая связь " + side + " " + JSON.stringify(t) + " " + JSON.stringify(n.checks.cover.filter((c) => !c.covers)));
        assert.ok(n.ok, JSON.stringify(n.violations.slice(0, 3)));
      }
    }
  } finally { D.setDeploymentLosProvider(null); }
});

test("6. Гряда: авторасстановка сдвигается ради наблюдения или сообщает нарушение", () => {
  // Плоская карта с грядой вдоль фронта на глубине между первой и второй линией по умолчанию:
  // линия наблюдения, пересекающая полосу гряды, перекрыта.
  const base = build(setupFor({}));
  const g = geom(base, "zsu");
  const sq = squadsOf(base, "zsu");
  const front = Math.min(...sq.map((u) => g.depth(u.position)));
  const ridgeDepth = front + 100; // между первой линией и второй линией взвода (200 м)
  const blocks = (a, b) => {
    const da = g.depth(a) - ridgeDepth, db = g.depth(b) - ridgeDepth;
    return da * db < 0;
  };
  D.setDeploymentLosProvider((a, b) => !blocks(a, b));
  try {
    const sc = build(setupFor({}));
    const side = "zsu";
    const n = D.evaluateDeploymentNorms(sc, side);
    const shifted = sc.units.filter((u) => u.side === side);
    const coverOk = n.checks.cover.every((c) => c.observes && c.covers);
    const reported = n.violations.some((v) => v.code === "second_line_observation" || v.code === "second_line_cover" || v.code === "observation");
    assert.ok(coverOk || reported, "либо связь сохранена, либо нарушение указано: " + JSON.stringify(n.violations));
    if (!coverOk) assert.equal(n.ok, false);
    // Соседние отделения одной линии гряда не разделяет.
    assert.ok(n.checks.observation.every((o) => o.ok));
    assert.ok(shifted.length > 0);
    const ph = D.createDeploymentPhase(sc);
    const view = D.getDeploymentView(ph, side);
    assert.ok(view.norms && Array.isArray(view.norms.violations));
    if (!coverOk) assert.ok(view.norms.violations.length > 0);
  } finally { D.setDeploymentLosProvider(null); }
});

test("7. Ручное перемещение с нарушением нормы: предупреждение, но ok: true; вне зоны — отказ", () => {
  const sc = build(setupFor({}));
  const ph = D.createDeploymentPhase(sc);
  const g = geom(sc, "zsu");
  const sq = squadsOf(sc, "zsu").sort((a, b) => g.right(b.position) - g.right(a.position));
  const u = sq[0];
  const ok0 = D.validateDeploymentMove(ph, "zsu", u.id, u.position);
  assert.equal(ok0.ok, true);
  assert.ok(Array.isArray(ok0.warnings));
  // Сдвинуть крайнее отделение в тыл на 450 м: глубина взвода больше 300 м, но внутри зоны.
  let target = null;
  for (let b = 0; b < 360; b += 1) {
    const p = offsetMeters(u.position, b, 450);
    if (Math.abs(g.depth(p) - g.depth(u.position) - 450) < 3) { target = p; break; }
  }
  assert.ok(target, "точка в тыл найдена");
  assert.ok(Math.abs(g.depth(target) - g.depth(u.position) - 450) < 3, "сдвиг в тыл");
  assert.ok(target, "точка в тыл найдена");
  const res = D.validateDeploymentMove(ph, "zsu", u.id, target);
  assert.equal(res.ok, true, res.reasonRu);
  assert.ok(res.warnings.length > 0, "есть предупреждение");
  assert.ok(res.warnings.every((w) => typeof w === "string" && w.length > 0));
  const mv = D.moveDeploymentUnit(ph, "zsu", u.id, target);
  assert.equal(mv.ok, true);
  const chk = D.checkDeploymentNorms(ph, "zsu", u.id, target);
  assert.ok(chk.warnings.length > 0);
  // Вне зоны — прежний отказ.
  let far = null;
  for (let b = 0; b < 360 && !far; b += 1) {
    const p = offsetMeters(u.position, b, 16000);
    if (g.depth(p) > g.depth(u.position) + 15500) far = p;
  }
  const rej = D.validateDeploymentMove(ph, "zsu", u.id, far);
  assert.equal(rej.ok, false);
});

test("8. Детерминированность и отсутствие данных противника в представлении", () => {
  const a = build(setupFor({}));
  const b = build(setupFor({}));
  const pos = (sc) => sc.units.map((u) => u.id + ":" + u.position.lat + "," + u.position.lon).join("|");
  assert.equal(pos(a), pos(b));
  const view = JSON.stringify(D.getDeploymentView(D.createDeploymentPhase(a), "zsu"));
  for (const u of a.units.filter((x) => x.side === "rf")) assert.equal(view.includes(u.id), false, u.id);
});

test("9. Гигиена", () => {
  for (const f of ["src/sandbox_deployment.js", "src/quick_battle.js", "data/sandbox_deployment.json", "tests/sandbox_deployment_norms.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.equal(txt.includes("Math." + "random("), false, f);
    assert.equal(txt.includes("\u0411\u0420\u041E"), false, f);
  }
});

console.log("sandbox_deployment_norms: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);

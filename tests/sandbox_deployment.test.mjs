// tests/sandbox_deployment.test.mjs — Полигон: расстояние от оси линии соприкосновения,
// фаза развёртывания, шаблоны строи, ручное перемещение, отсутствие данных противника.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Q from "../src/quick_battle.js";
import * as D from "../src/sandbox_deployment.js";
import { defaultSandboxPersonnelFactory } from "../src/sandbox_personnel_factory.js";
import { createGameState, resolveTurn } from "../src/turn_engine.js";
import { distanceMeters, azimuthDeg, offsetMeters } from "../src/mgrs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0, pending = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

const build = (setup) => Q.buildSandboxScenario(setup, { personnelFactory: defaultSandboxPersonnelFactory });

// Независимая геометрия: расстояние от точки до прямой оси (через центр, по азимуту оси).
function distToAxisM(scenario, pos) {
  const c = scenario.location.center;
  const d = distanceMeters(c, pos);
  const rel = ((azimuthDeg(c, pos) - scenario.location.axisBearingDeg) * Math.PI) / 180;
  return Math.abs(d * Math.sin(rel));
}
function sideOfAxis(scenario, pos) {
  const c = scenario.location.center;
  const rel = ((azimuthDeg(c, pos) - scenario.location.axisBearingDeg) * Math.PI) / 180;
  return Math.sign(Math.sin(rel));
}
function firstLine(scenario, side) {
  return Math.min(...scenario.units.filter((u) => u.side === side).map((u) => distToAxisM(scenario, u.position)));
}

test("1. По умолчанию первая линия каждой стороны ≈3 км от оси, между первыми линиями ≈6 км", () => {
  const setup = Q.createDefaultSandboxSetup();
  assert.equal(setup.sides.zsu.distanceFromContactAxisM, 3000);
  assert.equal(setup.sides.rf.distanceFromContactAxisM, 3000);
  const sc = build(setup);
  const z = firstLine(sc, "zsu"), r = firstLine(sc, "rf");
  assert.ok(Math.abs(z - 3000) <= 50, "zsu " + z);
  assert.ok(Math.abs(r - 3000) <= 50, "rf " + r);
  const zf = sc.units.filter((u) => u.side === "zsu").reduce((a, u) => (distToAxisM(sc, u.position) < distToAxisM(sc, a.position) ? u : a));
  const rf = sc.units.filter((u) => u.side === "rf").reduce((a, u) => (distToAxisM(sc, u.position) < distToAxisM(sc, a.position) ? u : a));
  assert.notEqual(sideOfAxis(sc, zf.position), sideOfAxis(sc, rf.position), "стороны по разные стороны оси");
  // Расстояние между ближайшими отрядами первых линий, независимо от их ширины.
  const lineOf = (side) => {
    const front = firstLine(sc, side);
    return sc.units.filter((u) => u.side === side && distToAxisM(sc, u.position) <= front + 50);
  };
  let gap = Infinity;
  for (const a of lineOf("zsu")) for (const b of lineOf("rf")) gap = Math.min(gap, distanceMeters(a.position, b.position));
  assert.ok(Math.abs(gap - 6000) <= 150, "разрыв " + gap);
  // Прежняя «дистанция начала» больше не сближает стороны.
  const sc2 = build(Q.createDefaultSandboxSetup({ startDistance: "in_contact" }));
  assert.ok(Math.abs(firstLine(sc2, "zsu") - 3000) <= 50);
});

test("2. distanceFromContactAxisM задаётся для каждой стороны, сохраняется и восстанавливается из JSON", () => {
  const setup = Q.createDefaultSandboxSetup({ sides: { zsu: { distanceFromContactAxisM: 2500 }, rf: { distanceFromContactAxisM: 4000 } } });
  const back = Q.deserializeSandboxSetup(Q.serializeSandboxSetup(setup));
  assert.equal(back.sides.zsu.distanceFromContactAxisM, 2500);
  assert.equal(back.sides.rf.distanceFromContactAxisM, 4000);
  const sc = build(back);
  assert.ok(Math.abs(firstLine(sc, "zsu") - 2500) <= 50, "zsu " + firstLine(sc, "zsu"));
  assert.ok(Math.abs(firstLine(sc, "rf") - 4000) <= 50, "rf " + firstLine(sc, "rf"));
  const old = Q.createDefaultSandboxSetup();
  delete old.sides.zsu.distanceFromContactAxisM;
  assert.equal(Q.deserializeSandboxSetup(JSON.stringify(old)).sides.zsu.distanceFromContactAxisM, 3000, "старая настройка получает значение по умолчанию");
  const bad = Q.createDefaultSandboxSetup({ sides: { rf: { distanceFromContactAxisM: -5 } } });
  assert.equal(Q.validateSandboxSetup(bad).ok, false);
});

// Локальные координаты: depth — от оси в тыл стороны.
function local(sc, side, pos) { return D.toLocal(D.deploymentFrame(sc, side), pos); }
function byNode(sc, side) {
  const m = new Map();
  for (const u of sc.units) if (u.side === side) m.set(u.structureNodeId, u);
  return m;
}
function centroidLocal(sc, side, prefix) {
  const us = sc.units.filter((u) => u.side === side && u.structureNodeId.startsWith(prefix));
  assert.ok(us.length, "нет отрядов " + prefix);
  const ls = us.map((u) => local(sc, side, u.position));
  return { across: ls.reduce((a, l) => a + l.acrossM, 0) / ls.length, depth: ls.reduce((a, l) => a + l.depthM, 0) / ls.length, n: us.length };
}

function withTemplates(t) {
  return Q.createDefaultSandboxSetup({ deployment: { zsu: { templates: t } } });
}

test("3. Батальон: два эшелона — 2 роты впереди, 1 во втором эшелоне; в линию — все роты на одной глубине", () => {
  const two = build(withTemplates({ battalion: "two_echelons", company: "line", platoon: "line" }));
  const c1 = centroidLocal(two, "zsu", "mr1_pl"), c2 = centroidLocal(two, "zsu", "mr2_pl"), c3 = centroidLocal(two, "zsu", "mr3_pl");
  assert.ok(Math.abs(c1.depth - c2.depth) <= 30, "две передние роты на одной глубине");
  assert.ok(c3.depth - c1.depth >= 800, "третья рота сзади: " + (c3.depth - c1.depth));
  assert.ok(Math.abs(c1.across - c2.across) >= 800, "передние роты разнесены по фронту: " + Math.abs(c1.across - c2.across));
  assert.ok(Math.abs(c3.across - (c1.across + c2.across) / 2) <= 150, "вторая эшелонная рота между передними");

  const line = build(withTemplates({ battalion: "line", company: "line", platoon: "line" }));
  const l1 = centroidLocal(line, "zsu", "mr1_pl"), l2 = centroidLocal(line, "zsu", "mr2_pl"), l3 = centroidLocal(line, "zsu", "mr3_pl");
  assert.ok(Math.abs(l1.depth - l2.depth) <= 30 && Math.abs(l1.depth - l3.depth) <= 30, "в линию глубины равны");
  const across = [l1.across, l2.across, l3.across].sort((a, b) => a - b);
  assert.ok(across[1] - across[0] >= 700 && across[2] - across[1] >= 700, "роты разнесены по фронту");
  assert.ok(across[2] - across[0] > Math.abs(c1.across - c2.across) + 300, "линия шире двухэшелонного построения");
});

test("4. Рота: два эшелона — 2 взвода впереди, 1 сзади; в линию — три взвода рядом", () => {
  const two = build(withTemplates({ battalion: "line", company: "two_echelons", platoon: "line" }));
  const p1 = centroidLocal(two, "zsu", "mr1_pl1"), p2 = centroidLocal(two, "zsu", "mr1_pl2"), p3 = centroidLocal(two, "zsu", "mr1_pl3");
  assert.ok(Math.abs(p1.depth - p2.depth) <= 30);
  assert.ok(p3.depth - p1.depth >= 400, "третий взвод сзади: " + (p3.depth - p1.depth));
  assert.ok(Math.abs(p1.across - p2.across) >= 300, "передние взводы разнесены");

  const line = build(withTemplates({ battalion: "line", company: "line", platoon: "line" }));
  const q = ["mr1_pl1", "mr1_pl2", "mr1_pl3"].map((p) => centroidLocal(line, "zsu", p));
  assert.ok(Math.max(...q.map((x) => x.depth)) - Math.min(...q.map((x) => x.depth)) <= 30, "в линию глубины равны");
  const a = q.map((x) => x.across).sort((x, y) => x - y);
  assert.ok(a[1] - a[0] >= 250 && a[2] - a[1] >= 250, "взводы разнесены по фронту");
});

test("5. Взвод: два эшелона — 2 отделения впереди, 1 сзади; в линию — три отделения в ряд", () => {
  const two = build(withTemplates({ battalion: "line", company: "line", platoon: "two_echelons" }));
  const m = byNode(two, "zsu");
  const L = (id) => local(two, "zsu", m.get(id).position);
  const s1 = L("mr1_pl1_sq1"), s2 = L("mr1_pl1_sq2"), s3 = L("mr1_pl1_sq3");
  assert.ok(Math.abs(s1.depthM - s2.depthM) <= 10);
  assert.ok(s3.depthM - s1.depthM >= 150, "третье отделение сзади: " + (s3.depthM - s1.depthM));
  assert.ok(Math.abs(s1.acrossM - s2.acrossM) >= 99, "передние отделения разнесены (шаг 100 м по нормам, допуск 1 м на округление координат)");
  assert.ok(Math.abs(s3.acrossM - (s1.acrossM + s2.acrossM) / 2) <= 30, "отделение второго эшелона между передними");

  const line = build(withTemplates({ battalion: "line", company: "line", platoon: "line" }));
  const n = byNode(line, "zsu");
  const M = (id) => local(line, "zsu", n.get(id).position);
  const t = [M("mr1_pl1_sq1"), M("mr1_pl1_sq2"), M("mr1_pl1_sq3")];
  assert.ok(Math.max(...t.map((x) => x.depthM)) - Math.min(...t.map((x) => x.depthM)) <= 10, "в линию глубины равны");
  const a = t.map((x) => x.acrossM).sort((x, y) => x - y);
  assert.ok(a[1] - a[0] >= 80 && a[2] - a[1] >= 80, "отделения разнесены по фронту");
});

test("6. ИИ выбирает те же шаблоны по своей задаче: оборона и наступление", () => {
  const sc = build(Q.createDefaultSandboxSetup({
    sides: { zsu: { control: "ai", task: { type: "defense" } }, rf: { control: "ai", task: { type: "attack" } } },
  }));
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, "data/sandbox_deployment.json"), "utf8"));
  for (const [side, posture] of [["zsu", "defense"], ["rf", "offense"]]) {
    const d = sc.deployment.sides[side];
    assert.equal(d.posture, posture);
    for (const lvl of ["battalion", "company", "platoon"]) {
      assert.equal(d.templates[lvl], data.postureTemplates[posture][lvl], side + " " + lvl);
      assert.equal(d.templateSource[lvl], "posture");
    }
  }
  // Шаблон ИИ даёт те же позиции, что и тот же шаблон, заданный вручную.
  const manual = build(Q.createDefaultSandboxSetup({
    sides: { rf: { control: "ai", task: { type: "attack" } } },
    deployment: { rf: { templates: data.postureTemplates.offense } },
  }));
  const a = sc.units.filter((u) => u.side === "rf").map((u) => u.mgrs);
  const b = manual.units.filter((u) => u.side === "rf").map((u) => u.mgrs);
  assert.deepEqual(a, b);
});

test("7. Ручное перемещение: внутри зоны принимается, вне зоны или чужого отряда — отклоняется", () => {
  const sc = build(Q.createDefaultSandboxSetup());
  const phase = D.createDeploymentPhase(sc);
  const u = sc.units.filter((x) => x.side === "zsu").reduce((a, x) => (distToAxisM(sc, x.position) < distToAxisM(sc, a.position) ? x : a));
  const frame = D.deploymentFrame(sc, "zsu");
  const inside = offsetMeters(u.position, 0, 0);
  const ok = D.validateDeploymentMove(phase, "zsu", u.id, { lat: u.position.lat, lon: u.position.lon });
  assert.equal(ok.ok, true, ok.reasonRu);
  void inside;

  // За передний край зоны, ближе к оси.
  const fwd = (() => {
    const l = local(sc, "zsu", u.position);
    const p = D.toLocal;
    void p; void l;
    return null;
  })();
  void fwd;
  const rearDeg = frame.rearBearingDeg;
  const towardAxis = (rearDeg + 180) % 360;
  const rad = (towardAxis * Math.PI) / 180;
  const beyond = offsetMeters(u.position, Math.sin(rad) * 600, Math.cos(rad) * 600);
  const r1 = D.validateDeploymentMove(phase, "zsu", u.id, beyond);
  assert.equal(r1.ok, false, "ближе к оси за передним краем");

  // Далеко в сторону за боковой край.
  const sideRad = (sc.location.axisBearingDeg * Math.PI) / 180;
  const farSide = offsetMeters(u.position, Math.sin(sideRad) * 5000, Math.cos(sideRad) * 5000);
  assert.equal(D.validateDeploymentMove(phase, "zsu", u.id, farSide).ok, false, "за боковым краем");

  // На сторону противника.
  const enemyUnit = sc.units.find((x) => x.side === "rf");
  assert.equal(D.validateDeploymentMove(phase, "zsu", u.id, enemyUnit.position).ok, false, "в зоне противника");
  // Чужой отряд.
  assert.equal(D.validateDeploymentMove(phase, "zsu", enemyUnit.id, enemyUnit.position).ok, false, "чужой отряд");

  const moved = D.moveDeploymentUnit(phase, "zsu", u.id, beyond);
  assert.equal(moved.ok, false);
  assert.equal(moved.phase, phase, "при отказе фаза не меняется");

  // Допустимое перемещение в тыл на 300 м.
  const rr = (rearDeg * Math.PI) / 180;
  const back = offsetMeters(u.position, Math.sin(rr) * 300, Math.cos(rr) * 300);
  const mv = D.moveDeploymentUnit(phase, "zsu", u.id, back);
  assert.equal(mv.ok, true, mv.reasonRu);
  const nu = mv.phase.scenario.units.find((x) => x.id === u.id);
  assert.ok(distanceMeters(nu.position, back) < 2);
  assert.ok(distanceMeters(phase.scenario.units.find((x) => x.id === u.id).position, u.position) < 1, "исходная фаза не изменена");

  // Сохранение и повторная сборка сохраняют ручную позицию.
  const committed = D.commitDeployment(mv.phase);
  const restored = Q.deserializeSandboxSetup(Q.serializeSandboxSetup(committed.setup));
  const again = build(restored);
  assert.ok(distanceMeters(again.units.find((x) => x.id === u.id).position, back) < 2, "ручная позиция восстановлена");

  // Ручная позиция вне зоны в сохранённой настройке не применяется.
  const badSetup = JSON.parse(JSON.stringify(committed.setup));
  badSetup.deployment.zsu.positions[u.id] = { lat: beyond.lat, lon: beyond.lon };
  const badSc = build(badSetup);
  assert.equal(badSc.deployment.sides.zsu.rejectedManualMoves.length, 1);
  assert.ok(distanceMeters(badSc.units.find((x) => x.id === u.id).position, beyond) > 100);
});

test("8. Представление развёртывания стороны не раскрывает содержимое зоны противника", () => {
  const sc = build(Q.createDefaultSandboxSetup());
  const phase = D.createDeploymentPhase(sc);
  for (const side of ["zsu", "rf"]) {
    const enemy = side === "zsu" ? "rf" : "zsu";
    const view = D.getDeploymentView(phase, side);
    const txt = JSON.stringify(view);
    assert.ok(view.units.length > 0 && view.units.every((u) => sc.units.find((x) => x.id === u.id).side === side));
    for (const u of sc.units.filter((x) => x.side === enemy)) {
      assert.equal(txt.includes('"' + u.id + '"'), false, side + " видит " + u.id);
      assert.equal(txt.includes(u.mgrs), false, side + " видит позицию " + u.id);
    }
    assert.equal(view.zone.side, side);
    assert.equal("enemy" in view, false, "представление игрока не содержит данных противника");
  }
});

test("9. Все отряды стоят в зоне своей стороны; данные шаблонов помечены как допущение", () => {
  const sc = build(Q.createDefaultSandboxSetup());
  for (const side of ["zsu", "rf"]) {
    const z = D.deploymentZone(sc, side);
    for (const u of sc.units.filter((x) => x.side === side)) {
      const l = local(sc, side, u.position);
      const depth = l.depthM;
      const t = Math.max(0, Math.min(1, (depth - z.frontDepthM) / (z.rearDepthM - z.frontDepthM)));
      const half = 2500 + (5000 - 2500) * t;
      assert.ok(depth >= z.frontDepthM - 1 && depth <= z.rearDepthM + 1 && Math.abs(l.acrossM) <= half + 2, u.id);
    }
  }
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, "data/sandbox_deployment.json"), "utf8"));
  for (const k of ["start", "zone", "support", "postureTemplates"]) assert.equal(data[k].tag, "допущение", k);
  for (const lvl of ["squad", "platoon", "company", "battalion"]) assert.equal(data.norms[lvl].source, "user requirement", lvl);
});

test("10. Гигиена: без недетерминированной случайности и запрещённого сокращения", () => {
  for (const f of ["src/sandbox_deployment.js", "src/quick_battle.js", "data/sandbox_deployment.json", "tests/sandbox_deployment.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.equal(txt.includes("Math." + "random("), false, f);
    assert.equal(txt.includes("\u0411\u0420\u041E"), false, f);
  }
});

// Ход 1: без огневых контактов. Батальон на батальон может считаться долго — ограничение по времени.
const TURN_LIMIT_MS = Number(process.env.SANDBOX_TURN_LIMIT_MS) || 240000;
if (process.env.SANDBOX_SKIP_TURN1 === "1") {
  pending++;
  console.log("PENDING  11. Ход 1 без огневых контактов: пропущено по SANDBOX_SKIP_TURN1=1");
} else {
  test("11. Ход 1 при ИИ с обеих сторон: ноль огневых контактов", () => {
    const setup = Q.createDefaultSandboxSetup({ sides: { zsu: { control: "ai" }, rf: { control: "ai" } } });
    const sc = build(setup);
    const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
    Q.applySandboxScenarioToState(gs, sc);
    const t0 = performance.now();
    const rep = resolveTurn(gs, { returnFire: true });
    const dt = performance.now() - t0;
    console.log("TURN1  " + (dt / 1000).toFixed(1) + " с");
    assert.ok(dt <= TURN_LIMIT_MS, "ход 1 дольше предела");
    const eng = rep.engagements || [];
    const fs = (rep.fireSupport && (rep.fireSupport.missions || rep.fireSupport.impacts)) || [];
    assert.equal(eng.length, 0, "огневых контактов: " + eng.length);
    assert.equal(Array.isArray(fs) ? fs.length : 0, 0, "огневая поддержка на ходу 1");
  });
}

console.log(`sandbox_deployment: ${passed} passed, ${failed} failed, ${pending} pending`);
if (failed) process.exit(1);

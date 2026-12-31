// Расстановка миномётов, расчётов БпЛА и тыла Полигона.
import assert from "node:assert/strict";
import fs from "node:fs";
import * as Q from "../src/quick_battle.js";
import * as D from "../src/sandbox_deployment.js";
import { distanceMeters, offsetMeters } from "../src/mgrs.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const data = JSON.parse(fs.readFileSync(new URL("../data/sandbox_deployment.json", import.meta.url), "utf8"));
const cfg = data.supportPlacement;
const BENT = [{ lat: 50.56, lon: 30.23 }, { lat: 50.582, lon: 30.23 }, { lat: 50.60, lon: 30.25 }];

function build(structureId = "zsu_mb_btr_var2", bent = false) {
  return Q.buildSandboxScenario(Q.createDefaultSandboxSetup({
    ...(bent ? { contactAxis: BENT } : {}),
    sides: { zsu: { structureId }, rf: { structureId } },
  }));
}

function supportRows(sc, side) {
  const phase = D.createDeploymentPhase(sc);
  const view = D.getDeploymentView(phase, side);
  const dep = sc.deployment.sides[side];
  const d0 = dep.distanceFromContactAxisM;
  return view.units.map((u) => {
    const e = dep.echelonByUnit[u.id] || {};
    return {
      id: u.id,
      group: e.supportGroup,
      rearClass: e.rearClass || null,
      depth: u.local.depthM - d0,
      across: u.local.acrossM,
      position: u.position,
      tubes: e.tubePositions || [],
    };
  });
}

function adjacentGaps(rows) {
  if (rows.length < 2) return [];
  const left = rows.slice().sort((a, b) => a.id.localeCompare(b.id));
  const order = [left.shift()];
  while (left.length) {
    const last = order[order.length - 1];
    let best = 0;
    for (let i = 1; i < left.length; i++) {
      if (distanceMeters(last.position, left[i].position) < distanceMeters(last.position, left[best].position)) best = i;
    }
    order.push(left.splice(best, 1)[0]);
  }
  // Начать с конца цепочки: самый удалённый от центра.
  const gaps = [];
  for (let i = 0; i + 1 < order.length; i++) gaps.push(distanceMeters(order[i].position, order[i + 1].position));
  return gaps;
}

function at(pos, dist, brg) {
  const r = brg * Math.PI / 180;
  return offsetMeters(pos, dist * Math.sin(r), dist * Math.cos(r));
}

test("данные supportPlacement содержат нормы и источники", () => {
  assert.equal(cfg.ao.labelRu, "AO");
  assert.equal(cfg.mortar.depthMinM, 1000);
  assert.equal(cfg.mortar.depthMaxM, 3000);
  assert.equal(cfg.mortar.platoonSeparationMaxM, 300);
  assert.equal(cfg.mortar.tubeSpacingMinM, 40);
  assert.equal(cfg.mortar.tubeSpacingMaxM, 75);
  assert.equal(cfg.uav.depthMinM, 1500);
  assert.equal(cfg.uav.depthMaxM, 4000);
  assert.equal(cfg.uav.spacingTargetM, 1000);
  assert.ok(cfg.uav.spacingMinM >= 800);
  assert.equal(cfg.rear.maxDepthM, 10000);
  assert.equal(cfg.rear.roles.medical, "battalion_medical");
  assert.equal(cfg.rear.roles.maintenance, "maintenance");
  assert.equal(cfg.rear.roles.logistics, "combat_trains");
  assert.match(cfg.mortar.depthSource, /FM 7-90/);
  assert.match(cfg.rear.bandSource, /ARMOR 2016/);
  assert.equal(cfg.uav.spacingSource, "user requirement");
});

for (const bent of [false, true]) {
  test((bent ? "излом оси: " : "прямая ось: ") + "миномёты 1–3 км и взводы не далее 300 м", () => {
    const sc = build("zsu_mb_btr_var2", bent);
    for (const side of ["zsu", "rf"]) {
      const rows = supportRows(sc, side);
      const firing = rows.filter((r) => r.group === "mortar" && r.tubes.length);
      assert.ok(firing.length >= 2, side + " миномётные взводы");
      for (const r of firing) {
        assert.ok(r.depth >= cfg.mortar.depthMinM - 150 && r.depth <= cfg.mortar.depthMaxM + 150, side + " " + r.id + " глубина " + Math.round(r.depth));
        for (let i = 0; i + 1 < r.tubes.length; i++) {
          const gap = distanceMeters(r.tubes[i], r.tubes[i + 1]);
          assert.ok(gap >= cfg.mortar.tubeSpacingMinM - 2 && gap <= cfg.mortar.tubeSpacingMaxM + 2, r.id + " трубы " + Math.round(gap));
        }
      }
      for (const gap of adjacentGaps(firing)) {
        assert.ok(gap <= cfg.mortar.platoonSeparationMaxM + 1, side + " интервал взводов " + Math.round(gap));
      }
    }
  });

  test((bent ? "излом оси: " : "прямая ось: ") + "БпЛА около 1 км и 1,5–4 км", () => {
    const sc = build("zsu_mb_btr_var2", bent);
    for (const side of ["zsu", "rf"]) {
      const uav = supportRows(sc, side).filter((r) => r.group === "uav");
      assert.equal(uav.length, 3, side);
      for (const r of uav) {
        assert.ok(r.depth >= cfg.uav.depthMinM - 200 && r.depth <= cfg.uav.depthMaxM + 200, side + " " + r.id + " глубина " + Math.round(r.depth));
      }
      for (const gap of adjacentGaps(uav)) {
        assert.ok(gap >= cfg.uav.spacingMinM - 1, side + " интервал БпЛА " + Math.round(gap));
        assert.ok(gap <= cfg.uav.spacingTargetM + 400, side + " интервал БпЛА " + Math.round(gap));
      }
    }
  });

  test((bent ? "излом оси: " : "прямая ось: ") + "тыл не далее 10 км", () => {
    const sc = build("zsu_mb_btr_var2", bent);
    for (const side of ["zsu", "rf"]) {
      const rear = supportRows(sc, side).filter((r) => r.group === "rear");
      assert.ok(rear.length >= 1, side);
      for (const r of rear) {
        assert.ok(r.depth >= -1 && r.depth <= cfg.rear.maxDepthM + 1, side + " " + r.id + " глубина " + Math.round(r.depth));
      }
    }
  });
}

test("классификация по role, без разбора названий", () => {
  const sc = build();
  const rows = supportRows(sc, "zsu");
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId.zsu_minbat1_pl1.group, "mortar");
  assert.equal(byId.zsu_r_bpak_strike.group, "uav");
  assert.equal(byId.zsu_med.group, "rear");
  assert.equal(byId.zsu_med.rearClass, "battalion_medical");
  assert.equal(byId.zsu_rmtz_vtz.rearClass, "maintenance");
  assert.equal(byId.zsu_rmtz_vmz.rearClass, "combat_trains");
  assert.equal(byId.zsu_mr1_pl1_sq1.group, "company");
});

test("getSideAO возвращает полигон зоны стороны", () => {
  const sc = build();
  const ao = Q.getSideAO(sc, "zsu");
  assert.equal(ao.id, "ao_zsu");
  assert.equal(ao.labelRu, "AO");
  assert.deepEqual(ao.polygon.map((p) => [p.lat, p.lon]), D.deploymentZone(sc, "zsu").polygon.map((p) => [p.lat, p.lon]));
});

test("ручные перемещения миномётов, БпЛА и тыла", () => {
  const sc = build();
  const phase = D.createDeploymentPhase(sc);
  const z = D.deploymentZone(sc, "zsu");
  const rearBrg = z.rearBearingDeg;
  const mortar = sc.units.find((u) => u.id === "zsu_minbat1_pl1");
  const uav = sc.units.find((u) => u.id === "zsu_r_bpak_strike");
  const med = sc.units.find((u) => u.id === "zsu_med");
  assert.equal(D.validateDeploymentMove(phase, "zsu", mortar.id, mortar.position).ok, true);
  assert.equal(D.validateDeploymentMove(phase, "zsu", uav.id, uav.position).ok, true);
  const mortarOut = D.validateDeploymentMove(phase, "zsu", mortar.id, at(mortar.position, 7000, rearBrg + 90));
  assert.equal(mortarOut.ok, false);
  assert.match(mortarOut.reasonRu, /AO/);
  const uavOut = D.validateDeploymentMove(phase, "zsu", uav.id, at(uav.position, 7000, rearBrg + 90));
  assert.equal(uavOut.ok, false);
  assert.match(uavOut.reasonRu, /AO/);
  const rearSide = D.validateDeploymentMove(phase, "zsu", med.id, at(med.position, 7000, rearBrg + 90));
  assert.equal(rearSide.ok, true, rearSide.reasonRu);
  const rearFar = D.validateDeploymentMove(phase, "zsu", med.id, at(med.position, 8000, rearBrg));
  assert.equal(rearFar.ok, false);
  assert.match(rearFar.reasonRu, /10 км/);
  const rearFront = D.validateDeploymentMove(phase, "zsu", med.id, at(med.position, 4000, rearBrg + 180));
  assert.equal(rearFront.ok, false);
  assert.match(rearFront.reasonRu, /впереди/);
  const moved = D.moveDeploymentUnit(phase, "zsu", mortar.id, mortar.position);
  assert.equal(moved.ok, true);
});

test("детерминизм расстановки", () => {
  const a = build("zsu_mb_btr_var2", true);
  const b = build("zsu_mb_btr_var2", true);
  const snap = (sc) => sc.units.map((u) => [u.id, u.position.lat, u.position.lon]).sort((x, y) => x[0].localeCompare(y[0]));
  assert.deepEqual(snap(a), snap(b));
});

test("представление наступающего не содержит AO и позиций противника", () => {
  const sc = build();
  const phase = D.createDeploymentPhase(sc);
  const attacker = sc.playerSide || "zsu";
  const enemy = attacker === "zsu" ? "rf" : "zsu";
  const view = D.getDeploymentView(phase, attacker);
  const text = JSON.stringify(view);
  assert.equal(view.side, attacker);
  for (const u of sc.units.filter((x) => x.side === enemy)) assert.equal(text.includes(u.id), false, u.id);
  const enemyAo = D.getSideAO(sc, enemy);
  assert.equal(text.includes(enemyAo.id), false);
  assert.equal("enemy" in view, false);
});

console.log("sandbox_support_placement: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);

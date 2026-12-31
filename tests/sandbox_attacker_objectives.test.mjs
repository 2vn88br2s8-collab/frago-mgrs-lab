// Огрублённые цели наступающего: нет утечки точных ВОП/РОП.
import assert from "node:assert/strict";
import {
  createDefaultSandboxSetup,
  buildSandboxScenario,
  applySandboxScenarioToState,
  createDeploymentPhase,
  commitDeployment,
  getDeploymentView,
  getAttackerObjectives,
} from "../src/quick_battle.js";
import { evaluateSandboxVictory, getVictoryStatusForSide, getSideSaveView, isPointInZone } from "../src/victory.js";
import { assignStrongpointObjectives, buildSideStrongpoints } from "../src/sandbox_deployment.js";
import { createGameState, serializeGameState } from "../src/turn_engine.js";
import { createHistoryStore, exportSaveJson, importSaveJson, rewindToTurn } from "../src/save_history.js";
import { latLonToUtm, utmZoneFor, offsetMeters } from "../src/mgrs.js";
import { DeterministicRng, hashSeed } from "../src/rng.js";
import DEPLOY_DATA from "../data/sandbox_deployment.json" with { type: "json" };

let passed = 0, failed = 0;
function runTest(name, fn) {
  try { fn(); passed++; console.log("  PASS:", name); }
  catch (err) { failed++; console.error("  FAIL:", name); console.error(err && err.stack ? err.stack : err); }
}

function buildAD() {
  const setup = createDefaultSandboxSetup({
    sides: { zsu: { task: { type: "defense" }, control: "human" }, rf: { task: { type: "attack" }, control: "ai" } },
  });
  const sc = commitDeployment(createDeploymentPhase(buildSandboxScenario(setup))).scenario;
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  applySandboxScenarioToState(gs, sc);
  return { sc, gs, atk: "rf", def: "zsu" };
}

function walk(value, visit, seen = new Set()) {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  visit(value);
  if (Array.isArray(value)) { for (const v of value) walk(v, visit, seen); return; }
  for (const v of Object.values(value)) walk(v, visit, seen);
}

function coordKey(p) {
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return null;
  return p.lat.toFixed(6) + "," + p.lon.toFixed(6);
}

function collectExactKeys(sps) {
  const keys = new Set();
  for (const sp of sps) {
    for (const p of sp.polygon || []) { const k = coordKey(p); if (k) keys.add(k); }
    for (const p of sp.cpArea?.polygon || []) { const k = coordKey(p); if (k) keys.add(k); }
  }
  return keys;
}

function assertNoLeak(view, exact, defenderIds, label) {
  const exactKeys = collectExactKeys(exact);
  const hits = [];
  walk(view, (node) => {
    if (Array.isArray(node.polygon)) {
      const same = node.polygon.length >= 3 && node.polygon.every((p) => exactKeys.has(coordKey(p)));
      if (same) hits.push("exact polygon");
    }
    if (typeof node.id === "string" && defenderIds.has(node.id)) hits.push("defender unit id " + node.id);
    if (typeof node.unitId === "string" && defenderIds.has(node.unitId)) hits.push("defender unitId");
    if (Array.isArray(node.unitIds) && node.unitIds.some((id) => defenderIds.has(id))) hits.push("defender unitIds");
    if ("cpArea" in node) hits.push("cpArea");
    if (node.kind === "company_cp") hits.push("CP");
    if (node.ownerSide && node.echelon !== undefined && (node.kind === "platoon" || node.kind === "company")) hits.push("defender echelon");
  });
  assert.equal(hits.length, 0, label + " leaks: " + hits.join("; "));
}

function metric(origin, p) {
  const z = utmZoneFor(origin.lat, origin.lon);
  const u = latLonToUtm(p.lat, p.lon, { zone: z });
  return { x: u.eastingM, y: u.northingM };
}
function pointSeg(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
function segSeg(a, b, c, d) {
  const cross = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const o1 = cross(a, b, c), o2 = cross(a, b, d), o3 = cross(c, d, a), o4 = cross(c, d, b);
  if (o1 * o2 < 0 && o3 * o4 < 0) return 0;
  return Math.min(pointSeg(a, c, d), pointSeg(b, c, d), pointSeg(c, a, b), pointSeg(d, a, b));
}
function polygonsOf(sps) {
  return sps.flatMap((sp) => [sp.polygon, ...(sp.cpArea ? [sp.cpArea.polygon] : [])]);
}
function assertNoStrongpointInfo(view, exact, label) {
  const hits = [];
  const ids = new Set(exact.flatMap((sp) => [sp.id, sp.cpArea?.id]).filter(Boolean));
  const text = (v, where) => {
    if (ids.has(v)) hits.push(where + "=" + v);
    if (/Объект\s*\d|Об'єкт\s*\d|ВОП|РОП|КСП/.test(v)) hits.push(where + " label: " + v);
  };
  walk(view, (node) => {
    for (const [k, v] of Object.entries(node)) {
      text(k, "key");
      if (["strongpointIds", "strongpointCount", "platoonIds", "victoryPoint", "companyEchelon", "platoonEchelon"].includes(k)) hits.push("field " + k);
      if (typeof v === "string") text(v, k);
    }
  });
  assert.deepEqual(hits, [], label + " reveals strongpoint information: " + hits.slice(0, 10).join("; "));
}

function findTokens(view, tokens) {
  const hits = [];
  const seen = new Set();
  const visit = (v, path) => {
    if (typeof v === "string") {
      for (const token of tokens) {
        if (v === token || (token.length > 0 && v.includes(token) && !v.slice(v.indexOf(token) + token.length).match(/^[a-zA-Z0-9_]/))) hits.push(path + ": " + v);
      }
      return;
    }
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    for (const [k, x] of Object.entries(v)) {
      if (tokens.includes(k)) hits.push(path + " key " + k);
      visit(x, path + "." + k);
    }
  };
  visit(view, "");
  return hits;
}

function zoneLines(zone) {
  return {
    frontLine: zone.frontLine || [zone.corners[0], zone.corners[1]],
    rearLine: zone.rearLine || [zone.corners[3], zone.corners[2]],
    rearBearingDeg: zone.rearBearingDeg,
  };
}

function assertNoDefenderZoneLines(view, sc, def, label) {
  const zone = sc.deployment.sides[def].zone;
  const lines = zoneLines(zone);
  const points = [...(zone.corners || []), ...lines.frontLine, ...lines.rearLine];
  const keys = new Set(points.map(coordKey).filter(Boolean));
  const mgrs = new Set(points.map((p) => p.mgrs).filter(Boolean));
  const hits = [];
  walk(view, (node) => {
    if (keys.has(coordKey(node))) hits.push("defender zone coordinate");
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === "string" && mgrs.has(v)) hits.push("defender zone MGRS in " + k);
    }
  });
  assert.deepEqual(hits, [], label + " reveals defender deployment zone");
}

console.log("=== sandbox_attacker_objectives.test.mjs ===");

runTest("1. Attacker views contain one blurred AO and no strongpoint information", () => {
  const { sc, gs, atk, def } = buildAD();
  const exact = sc.strongpointsBySide[def];
  assert.ok(exact.some((s) => s.kind === "platoon") && exact.some((s) => s.kind === "company"));
  const coarse = getAttackerObjectives(sc, atk);
  assert.equal(coarse.length, 1, "one contour for the whole battalion");
  const o = coarse[0];
  assert.deepEqual(Object.keys(o).sort(), ["centre", "id", "labelRu", "labelUk", "number", "polygon", "radiusM"].sort());
  assert.equal(o.id, "obj_1");
  assert.equal(o.labelRu, "AO");
  assert.equal(o.labelUk, "AO");
  assert.ok(o.polygon.length > 4, "contour is resampled");
  assert.deepEqual(sc.sideTasks[atk].objectives, coarse);
  assert.deepEqual(sc.sideTasks[atk].strongpoints, coarse);

  const defenderIds = new Set(sc.units.filter((u) => u.side === def).map((u) => u.id));
  for (const sp of exact) {
    if (sp.unitId) defenderIds.add(sp.unitId);
    for (const id of sp.unitIds || []) defenderIds.add(id);
  }
  const phase = createDeploymentPhase(sc);
  const victory = getVictoryStatusForSide(gs, atk);
  assert.deepEqual(victory, { status: "in_progress", result: null }, "no capture or contact progress for attacker");
  const views = {
    objectives: coarse,
    sideTasks: sc.sideTasks[atk],
    deployment: getDeploymentView(phase, atk),
    victory,
    save: getSideSaveView(gs, atk),
    stateScenario: gs.scenario,
  };
  for (const [name, view] of Object.entries(views)) assertNoLeak(view, exact, defenderIds, name);
  for (const name of ["objectives", "sideTasks", "save", "stateScenario"]) {
    assertNoDefenderZoneLines(views[name], sc, def, name);
  }
  assert.deepEqual(gs.scenario, {
    sideTasks: { [def]: { type: "defense" }, [atk]: { type: "attack" } },
    attackerObjectivesBySide: { [atk]: coarse },
  });
  assert.deepEqual(views.save.scenario, gs.scenario);
  assert.deepEqual(findTokens(gs.scenario, exact.flatMap((sp) => [sp.id, sp.cpArea?.id]).filter(Boolean)), []);
  // Сторона сама знает состав своих сил; проверяем поля задач, целей и итогов.
  for (const name of ["objectives", "sideTasks", "victory"]) assertNoStrongpointInfo(views[name], exact, name);
  // Глубокая проверка всего сохранения стороны: идентификаторы и названия опорных пунктов обороны.
  const enemyTokens = exact.flatMap((sp) => [sp.id, sp.cpArea?.id]).filter(Boolean);
  assert.deepEqual(findTokens(views.save, enemyTokens), [], "save reveals defender strongpoints");
  assert.equal(views.save.sandboxVictoryState, undefined, "save omits capture progress");
  const savedObjectives = structuredClone({
    sideTasks: views.save.sideTasks,
    objectives: views.save.objectives,
    sandboxVictory: views.save.sandboxVictory,
    doctrineConfig: views.save.doctrineConfig,
  });
  // Собственный район наступающего содержит только его собственные опорные пункты.
  if (savedObjectives.sandboxVictory?.defensiveAreas) delete savedObjectives.sandboxVictory.defensiveAreas[atk];
  assertNoStrongpointInfo(savedObjectives, exact, "save objectives");

  // Промежуточное состояние победы и итог также фильтруются.
  gs.sandboxVictoryState = { lastUpdatedTurn: 1, hold: { [exact[0].id]: { captured: true } } };
  gs.sandboxVictoryResult = { status: "ongoing", winnerSide: null, result: null, reasonRu: exact[0].id, turn: 1, strongpoints: exact };
  const progressSave = getSideSaveView(gs, atk);
  assert.equal(progressSave.sandboxVictoryState, undefined);
  assert.deepEqual(findTokens(progressSave, enemyTokens), []);
  assert.deepEqual(Object.keys(progressSave.sandboxVictoryResult).sort(), ["reasonRu", "result", "status", "turn", "winnerSide"]);

  // Конец боя по сроку: наступающий получает только общий итог.
  gs.turn = gs.sandboxVictory.maxTurns;
  const final = getVictoryStatusForSide(gs, atk);
  assert.equal(final.status, "finished");
  assert.deepEqual(Object.keys(final).sort(), ["result", "status"]);
  assert.deepEqual(Object.keys(final.result).sort(), ["code", "reasonRu", "winner"]);
  assertNoStrongpointInfo(final, exact, "final victory");
  assert.equal(getAttackerObjectives(sc, def).length, 0);
});

runTest("2. Defender still sees own exact strongpoints; scoring still uses exact polygons", () => {
  const { sc, gs, def } = buildAD();
  const exact = sc.sideTasks[def].strongpoints;
  assert.ok(exact.some((s) => s.kind === "platoon" && Array.isArray(s.unitIds)));
  assert.deepEqual(exact, sc.strongpointsBySide[def]);
  const ev = evaluateSandboxVictory(gs);
  assert.ok(Array.isArray(ev.strongpoints) && ev.strongpoints.length >= exact.length);
  const defStatus = getVictoryStatusForSide(gs, def);
  assert.ok(Array.isArray(defStatus.strongpoints) && defStatus.strongpoints.length > 0);
});

runTest("3. AO contains every exact strongpoint with at least 300 m clearance and does not self-intersect", () => {
  const { sc, atk, def } = buildAD();
  const o = getAttackerObjectives(sc, atk)[0];
  const outer = o.polygon.map((p) => metric(o.centre, p));
  for (const poly of polygonsOf(sc.strongpointsBySide[def])) {
    const inner = poly.map((p) => metric(o.centre, p));
    for (const p of poly) assert.ok(isPointInZone(p, o), "exact vertex inside AO");
    for (let i = 0; i < inner.length; i++) {
      for (let j = 0; j < outer.length; j++) {
        const dist = segSeg(inner[i], inner[(i + 1) % inner.length], outer[j], outer[(j + 1) % outer.length]);
        assert.ok(dist >= 299, "clearance " + dist.toFixed(1) + " m");
      }
    }
  }
  const cross = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const n = outer.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const a = outer[i], b = outer[(i + 1) % n], c = outer[j], d = outer[(j + 1) % n];
      const hit = cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;
      assert.equal(hit, false, "edges " + i + " and " + j + " intersect");
    }
  }
});

runTest("4. Extra outward displacement stays within 0–800 m and varies between vertices", () => {
  const { sc, atk, def } = buildAD();
  const sps = sc.strongpointsBySide[def];
  const cfg = DEPLOY_DATA.attackerObjectives;
  assert.equal(cfg.inflateM, 300);
  assert.equal(cfg.blurMinM, 0);
  assert.equal(cfg.blurMaxM, 800);
  assert.equal(cfg.gridSnapM, undefined);
  assert.equal(cfg.source, "user requirement");

  for (const seed of [sc.seed, 1001, 2002, 5]) {
    const copy = { ...sc, seed, sideTasks: structuredClone(sc.sideTasks), sandboxVictory: structuredClone(sc.sandboxVictory), doctrineConfig: structuredClone(sc.doctrineConfig) };
    assignStrongpointObjectives(copy);
    const o = getAttackerObjectives(copy, atk)[0];
    const hull = convex(polygonsOf(sps).flat().map((p) => metric(o.centre, p)));
    const extras = o.polygon.map((p) => {
      const q = metric(o.centre, p);
      const dist = Math.min(...hull.map((h, i) => pointSeg(q, h, hull[(i + 1) % hull.length])));
      return dist - 300;
    });
    for (const x of extras) {
      assert.ok(x >= -1 && x <= 801, "extra displacement " + x.toFixed(1) + " m (1 m coordinate rounding tolerance)");
    }
    assert.ok(Math.max(...extras) - Math.min(...extras) > 100, "extra displacement differs across vertices");

    // Основные вершины соответствуют отдельному потоку ГПСЧ от seed сценария.
    const rng = new DeterministicRng(hashSeed(String(seed) + ":" + cfg.streamKey));
    let cursor = 0;
    const expectedCount = o.polygon.length;
    let matched = 0;
    // Число основных вершин определяется периметром; промежуточные вершины допустимы только для отступа.
    const draws = Array.from({ length: expectedCount }, () => 800 * rng.next());
    for (const x of extras) {
      if (cursor < draws.length && Math.abs(x - draws[cursor]) <= 1) {
        cursor++;
        matched++;
      }
    }
    assert.ok(matched >= expectedCount - 4, "vertices follow seeded outward offsets: " + matched + "/" + expectedCount);
  }
});

function convex(points) {
  const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const cr = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lo = [], up = [];
  for (const p of pts) {
    while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
    lo.push(p);
  }
  for (const p of pts.slice().reverse()) {
    while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop();
    up.push(p);
  }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

runTest("5. Same seed gives the same contour; a different seed changes it", () => {
  const { sc, atk } = buildAD();
  const make = (seed) => {
    const copy = { ...sc, seed, sideTasks: structuredClone(sc.sideTasks), sandboxVictory: structuredClone(sc.sandboxVictory), doctrineConfig: structuredClone(sc.doctrineConfig) };
    assignStrongpointObjectives(copy);
    return getAttackerObjectives(copy, atk)[0].polygon;
  };
  assert.deepEqual(make(sc.seed), getAttackerObjectives(sc, atk)[0].polygon);
  assert.deepEqual(make(111), make(111));
  assert.notDeepEqual(make(111), make(222));
});

runTest("6. Stored contour survives save round-trip unchanged", () => {
  const { sc, gs, atk } = buildAD();
  const before = getAttackerObjectives(sc, atk);
  const store = createHistoryStore(serializeGameState(gs), { seed: sc.seed, summary: "Старт" });
  const restored = rewindToTurn(importSaveJson(exportSaveJson(store)), 1);
  assert.deepEqual(restored.sandboxVictory.attackerObjectivesBySide[atk], sc.attackerObjectivesBySide[atk]);
  assert.deepEqual(getAttackerObjectives(restored, atk), before);

  // Загрузка и чтение используют сохранённый полигон, даже если изменился seed.
  restored.seed = sc.seed + 1;
  assert.deepEqual(getAttackerObjectives(restored, atk), before);
});

runTest("7. Each side stores only its own deployment zone lines, including on a bent axis", () => {
  for (const bent of [false, true]) {
    for (const [atk, def] of [["rf", "zsu"], ["zsu", "rf"]]) {
      const setup = createDefaultSandboxSetup({
        sides: { [def]: { task: { type: "defense" }, control: "human" }, [atk]: { task: { type: "attack" }, control: "ai" } },
      });
      if (bent) {
        const c = { lat: 50.585, lon: 30.235 };
        setup.contactAxis = [offsetMeters(c, -3000, -600), c, offsetMeters(c, 3000, 600)];
      }
      const built = buildSandboxScenario(setup);
      const sc = commitDeployment(createDeploymentPhase(built)).scenario;
      const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
      applySandboxScenarioToState(gs, sc);
      for (const source of [built, sc, gs]) {
        for (const side of [atk, def]) {
          const area = source.sideTasks[side].area;
          assert.deepEqual(
            { frontLine: area.frontLine, rearLine: area.rearLine, rearBearingDeg: area.rearBearingDeg },
            zoneLines(sc.deployment.sides[side].zone),
            side + " task area carries its own deployment zone lines",
          );
        }
      }
      const defenseZone = sc.deployment.sides[def].zone;
      if (bent) assert.ok(defenseZone.frontLine.length > 2, "bent front line is preserved");
      assert.equal(gs.sideTasks[def].area.ownerSide, def);
      assert.equal(gs.scenario.attackerObjectivesBySide[atk].length, 1);
      assert.deepEqual(Object.keys(gs.scenario.attackerObjectivesBySide), [atk]);
      assert.deepEqual(getAttackerObjectives(gs.scenario, atk), getAttackerObjectives(sc, atk));
      assert.equal(gs.scenario.attackerObjectivesBySide[atk][0].labelRu, "AO");
      assert.equal(gs.scenario.attackerObjectivesBySide[atk][0].labelUk, "AO");

      const exact = sc.strongpointsBySide[def];
      const defenderIds = new Set(sc.units.filter((u) => u.side === def).map((u) => u.id));
      const save = getSideSaveView(gs, atk);
      for (const [name, view] of Object.entries({
        stateScenario: gs.scenario, save, attackerTask: gs.sideTasks[atk],
      })) {
        assertNoLeak(view, exact, defenderIds, name);
        assertNoDefenderZoneLines(view, sc, def, name);
        assert.deepEqual(findTokens(view, exact.flatMap((sp) => [sp.id, sp.cpArea?.id]).filter(Boolean)), []);
      }
      assertNoStrongpointInfo(gs.scenario, exact, "state.scenario");
      const store = createHistoryStore(serializeGameState(gs), { seed: sc.seed, summary: "Старт" });
      const restored = rewindToTurn(importSaveJson(exportSaveJson(store)), 1);
      assert.deepEqual(restored.scenario, gs.scenario);
      for (const side of [atk, def]) assert.deepEqual(restored.sideTasks[side].area, gs.sideTasks[side].area);

      // Повторное перенесение копирует только разрешённые поля сохранённого AO.
      const copy = { ...sc, attackerObjectivesBySide: structuredClone(sc.attackerObjectivesBySide) };
      copy.attackerObjectivesBySide[atk][0].strongpointIds = exact.map((sp) => sp.id);
      copy.attackerObjectivesBySide[atk][0].polygon[0].strongpointCount = exact.length;
      copy.attackerObjectivesBySide[atk].push(structuredClone(copy.attackerObjectivesBySide[atk][0]));
      applySandboxScenarioToState(gs, copy);
      assert.deepEqual(gs.scenario.attackerObjectivesBySide, { [atk]: getAttackerObjectives(sc, atk) });
      assertNoStrongpointInfo(gs.scenario, exact, "reapplied state.scenario");
    }
  }
});

console.log("\nИтого: " + passed + " PASS, " + failed + " FAIL");
if (failed) process.exit(1);

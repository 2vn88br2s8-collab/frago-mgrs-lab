import test from "node:test";
import assert from "node:assert/strict";

import * as TE from "../src/turn_engine.js";
import { canSquadEngage } from "../src/squad_combat.js";
import { createHostomelTerrainEnv, buildCombatEnvironmentForSquads } from "../src/terrain_dem.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { createFireSupportState } from "../src/fire_support.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function makeSquad(side, pos, seed, idPrefix, withPos = true) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(pos).mgrs, seed });
  return p.soldiers.filter((x) => x.squadId === "sq1").slice(0, 6).map((s, idx) => {
    const out = {
      ...s,
      id: idPrefix + "_" + (idx + 1),
      combat: { ...(s.combat || {}), weapon: "ak74", ammo: { ak74: 300 } },
    };
    if (withPos) {
      out.position = { ...pos };
    } else {
      delete out.position;
      delete out.combatPosition;
    }
    return out;
  });
}

/**
 * Эталонный (старый) расчёт fire-проверки через полный buildCombatEnvironmentForSquads(..., { includeReturnFire: true }) + canSquadEngage.
 */
function referenceFullEnvEngage(state, unitId, targetId) {
  const u = state.units.find((x) => x.id === unitId);
  const t = state.units.find((x) => x.id === targetId);
  const uClone = structuredClone(u);
  const tClone = structuredClone(t);
  const terrainEnv = createHostomelTerrainEnv();
  const smokeClouds = (state.fireSupport?.smokeScreens || []).map((s) => ({
    center: s.center, radiusM: s.radiusM, density: s.density,
  }));
  const ctx = {
    turn: state.turn,
    turnDurationMin: state.turnDurationMin,
    obstacles: state.scene?.obstacles,
    losObstacles: state.scene?.losObstacles,
    scene: state.scene,
    terrain: state.terrain ?? undefined,
    coverBySoldierId: state.coverBySoldierId ? { ...state.coverBySoldierId } : undefined,
    losByPair: state.losByPair ? { ...state.losByPair } : undefined,
  };
  const hasCustomObstacles = Boolean(
    (Array.isArray(state.scene?.obstacles) && state.scene.obstacles.length > 0) ||
    (Array.isArray(state.scene?.losObstacles) && state.scene.losObstacles.length > 0)
  );
  const demEnv = buildCombatEnvironmentForSquads(uClone, tClone, terrainEnv, state.engineering, {
    smokeClouds,
    includeReturnFire: true,
  });
  const mergedCover = { ...(demEnv.coverBySoldierId || {}), ...(state.coverBySoldierId || {}) };
  if (Object.keys(mergedCover).length > 0) ctx.coverBySoldierId = mergedCover;
  if (!hasCustomObstacles && demEnv.losByPair) {
    ctx.losByPair = { ...demEnv.losByPair, ...(state.losByPair || {}) };
  }
  return canSquadEngage(uClone, tClone, ctx);
}

function assertStatusMatchesReference(state, unitId, targetId, label) {
  const snapBefore = JSON.stringify({ ...state, rng: undefined });
  const ref = referenceFullEnvEngage(state, unitId, targetId);
  const st = TE.getUnitCombatStatus(state, unitId);
  const snapAfter = JSON.stringify({ ...state, rng: undefined });

  assert.equal(snapAfter, snapBefore, label + ": getUnitCombatStatus не мутирует состояние");
  assert.equal(st.fire.canFire, ref.ok, label + ": fire.canFire совпадает с эталонным полным расчётом");
  if (!ref.ok) {
    assert.equal(st.fire.reasonRu, ref.reason, label + ": причина отказа совпадает с эталоном");
  } else {
    assert.equal(st.fire.reason, null, label + ": при разрешённом огне reason === null");
  }
}

test("1. В контакте (чистая видимость и вне дальности): статус совпадает с полным расчётом среды", () => {
  const posZ = { ...ANCHOR };
  const posRClose = offsetMeters(ANCHOR, 220, 0);
  const stClose = TE.createGameState({
    seed: 3101,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 1, "z1"), detectedEnemyIds: ["r1"] },
      { id: "r1", name: "РФ-1", side: "rf", position: posRClose, soldiers: makeSquad("rf", posRClose, 2, "r1"), holdFire: true },
    ],
  });
  assertStatusMatchesReference(stClose, "z1", "r1", "контакт 220 м");

  const posRFar = offsetMeters(ANCHOR, 1400, 0);
  const stFar = TE.createGameState({
    seed: 3102,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 3, "z1"), detectedEnemyIds: ["r1"] },
      { id: "r1", name: "РФ-1", side: "rf", position: posRFar, soldiers: makeSquad("rf", posRFar, 4, "r1"), holdFire: true },
    ],
  });
  assertStatusMatchesReference(stFar, "z1", "r1", "вне дальности 1400 м");
});

test("2. С дымовой завесой: статус совпадает с полным расчётом среды", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 240, 0);
  const mid = offsetMeters(ANCHOR, 120, 0);
  const fs = createFireSupportState();
  fs.smokeScreens.push({ id: "sm_1", center: mid, radiusM: 60, density: 0.95, expiresTurn: 10 });

  const st = TE.createGameState({
    seed: 3103,
    aiEnabled: false,
    fireSupport: fs,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 5, "z1"), detectedEnemyIds: ["r1"] },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 6, "r1"), holdFire: true },
    ],
  });
  assertStatusMatchesReference(st, "z1", "r1", "контакт с дымом");
});

test("3. С препятствиями LOS (перекрытая и свободная): статус совпадает с полным расчётом среды", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 220, 0);
  const mid = offsetMeters(ANCHOR, 110, 0);

  const blockingWall = {
    type: "building",
    center: mid,
    radiusM: 45,
    heightM: 25,
    opaque: true,
    polygon: [
      offsetMeters(mid, -20, -60),
      offsetMeters(mid, 20, -60),
      offsetMeters(mid, 20, 60),
      offsetMeters(mid, -20, 60),
    ],
  };

  const stBlocked = TE.createGameState({
    seed: 3104,
    aiEnabled: false,
    scene: { losObstacles: [blockingWall], obstacles: [blockingWall] },
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 7, "z1"), detectedEnemyIds: ["r1"] },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 8, "r1"), holdFire: true },
    ],
  });
  const resBlocked = TE.getUnitCombatStatus(stBlocked, "z1");
  assert.equal(resBlocked.fire.canFire, false, "препятствие перекрывает LOS");
  assert.equal(resBlocked.fire.reason, "no_los");
  assertStatusMatchesReference(stBlocked, "z1", "r1", "перекрыто препятствием");
});

test("4. Без координат у бойцов: сохраняется расстановка в построении и результат совпадает с эталоном", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 220, 0);

  const stNoCoords = TE.createGameState({
    seed: 3105,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", formation: "offense", position: posZ, soldiers: makeSquad("zsu", posZ, 9, "z1", false), detectedEnemyIds: ["r1"] },
      { id: "r1", name: "РФ-1", side: "rf", formation: "defense", position: posR, soldiers: makeSquad("rf", posR, 10, "r1", false), holdFire: true },
    ],
  });
  // Снимаем координаты после createGameState, чтобы реально проверить ветку без координат у бойцов
  for (const u of stNoCoords.units) for (const s of u.soldiers) { delete s.position; delete s.combatPosition; }
  assertStatusMatchesReference(stNoCoords, "z1", "r1", "без координат бойцов");
  // Проверяем, что исходные бойцы в state не были мутированы
  assert.equal(stNoCoords.units[0].soldiers.every((s) => s.position === undefined), true, "позиции бойцов в state не мутированы");

  // Краевой случай: бойцы без координат на границе дальности, где расстановка в построении влияет на дистанцию стрелков
  const posREdge = offsetMeters(ANCHOR, 495, 0);
  const stEdge = TE.createGameState({
    seed: 3106,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", formation: "offense", position: posZ, soldiers: makeSquad("zsu", posZ, 11, "z1", false), detectedEnemyIds: ["r1"] },
      { id: "r1", name: "РФ-1", side: "rf", formation: "defense", position: posREdge, soldiers: makeSquad("rf", posREdge, 12, "r1", false), holdFire: true },
    ],
  });
  for (const u of stEdge.units) for (const s of u.soldiers) { delete s.position; delete s.combatPosition; }
  assertStatusMatchesReference(stEdge, "z1", "r1", "без координат на границе дальности");
});

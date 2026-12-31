// tests/poligon_posture_ai.test.mjs — Проверка тактического манёвра ИИ в «Полигоне» по типу задачи (оборона / наступление).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, summarize } from "./harness.mjs";
import * as Q from "../src/quick_battle.js";
import * as PF from "../src/sandbox_personnel_factory.js";
import * as D from "../src/sandbox_deployment.js";
import * as TE from "../src/turn_engine.js";
import * as FOW from "../src/fow_istar.js";
import { planAiTurn, applyAiOrders, viewFor } from "../src/ai_commander.js";
import { weaponProfile, squadWeaponRangeCheck } from "../src/squad_combat.js";
import { isPointInZone } from "../src/victory.js";
const AI_VIEW = { viewFor };
import { distanceMeters, offsetMeters, describePosition } from "../src/mgrs.js";
import { createSoldier } from "../src/soldier_model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const sideOf = (side) => (String(side).toLowerCase().startsWith("z") ? "zsu" : "rf");
const capableUnit = (u) => u && (u.soldiers || []).some((x) => x.alive !== false && x.combatCapable !== false);
const isReconU = (u) => u.structureRole === "recon" || u.role === "recon";
const isManeuverNoReserve = (u) => (u.structureRole === "mechanized" && !u.id.includes("_mr3_")) || ["fire_support", "antitank", "recon"].includes(u.structureRole) || u.role === "recon";

function reconUs0(gs, side, frame) {
  const us = gs.units.filter((u) => u.side === side && capableUnit(u));
  const rec = us.filter(isReconU);
  const main = us.filter((u) => u.structureRole === "mechanized" && !u.id.includes("_mr3_"));
  return {
    recon: rec.length ? Math.min(...rec.map((u) => D.toLocal(frame, u.position).depthM)) : Infinity,
    main: main.length ? Math.min(...main.map((u) => D.toLocal(frame, u.position).depthM)) : -Infinity,
  };
}

/** Цели, известные стороне: контакты разведкартины и detectedEnemyIds своих подразделений. */
function knownTargetIds(gs, side) {
  const out = new Set();
  const view = FOW.buildIntelViewForSide(gs, side, { turn: gs.turn });
  for (const e of view.detectedEnemies || []) {
    if (e.id !== undefined && e.id !== null) out.add(String(e.id));
    if (e.targetId) out.add(String(e.targetId));
  }
  for (const c of Object.values(gs.intel?.contacts?.[side] || {})) {
    if (c?.targetId) out.add(String(c.targetId));
    if (c?.contactId) out.add(String(c.contactId));
  }
  for (const u of gs.units) {
    if (sideOf(u.side) !== side) continue;
    for (const id of u.detectedEnemyIds || []) out.add(String(id));
    for (const id of u.spottedEnemyIds || []) out.add(String(id));
  }
  return out;
}

function centroidPos(units) {
  const alive = units.filter((u) => u && u.alive !== false && u.position);
  const lat = alive.reduce((a, u) => a + u.position.lat, 0) / alive.length;
  const lon = alive.reduce((a, u) => a + u.position.lon, 0) / alive.length;
  return { lat, lon };
}

function runPoligonTurns(zsuTask, rfTask, turns = 6, seed = 20220224, contactAxis = null) {
  const setup = Q.createDefaultSandboxSetup({
    seed,
    ...(contactAxis ? { contactAxis } : {}),
    sides: {
      zsu: { control: "ai", task: { type: zsuTask } },
      rf: { control: "ai", task: { type: rfTask } },
    },
  });
  const sc = PF.buildSandboxScenarioWithPersonnel(setup);
  const gs = TE.createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  const frameZ = D.deploymentFrame(sc, "zsu");
  const frameR = D.deploymentFrame(sc, "rf");
  const zoneZ = D.deploymentZone(sc, "zsu");
  const zoneR = D.deploymentZone(sc, "rf");
  const atkSide = zsuTask === "attack" ? "zsu" : "rf";
  const defSide = zsuTask === "defense" ? "zsu" : "rf";
  const atkFrame = atkSide === "zsu" ? frameZ : frameR;
  const defFrame = defSide === "zsu" ? frameZ : frameR;
  const defZone = defSide === "zsu" ? zoneZ : zoneR;

  const history = [];
  for (let t = 1; t <= turns; t++) {
    const prevPos = new Map(gs.units.map((u) => [u.id, { ...u.position }]));
    const capBefore = new Set(gs.units.filter(capableUnit).map((u) => u.id));
    const startState = new Map(gs.units.map((u) => [u.id, { destroyed: u.destroyed === true, capable: capableUnit(u), position: { ...u.position } }]));
    const reconAheadBefore = reconUs0(gs, atkSide, atkFrame).recon < reconUs0(gs, atkSide, atkFrame).main;
    const knownBefore = { zsu: knownTargetIds(gs, "zsu"), rf: knownTargetIds(gs, "rf") };
    const fireBefore = new Map(gs.units.map((u) => [u.id, u.fireTargetId ?? null]));
    const rep = TE.resolveTurn(gs, { returnFire: true });
    const knownAfter = { zsu: knownTargetIds(gs, "zsu"), rf: knownTargetIds(gs, "rf") };
    const shooterSide = (id) => { const u = gs.units.find((x) => x.id === id); return u ? sideOf(u.side) : null; };
    const engagements = (rep.engagements || []).map((e) => {
      const sd = shooterSide(e.attackerId);
      const known = sd ? knownBefore[sd].has(String(e.targetId)) || knownAfter[sd].has(String(e.targetId)) : false;
      return { attackerId: e.attackerId, targetId: e.targetId, known };
    });
    const firedIds = new Set();
    for (const e of rep.engagements || []) {
      if ((e.shots ?? 1) > 0) firedIds.add(e.attackerId);
      if (e.returnFire && (e.returnShots ?? 0) > 0) firedIds.add(e.targetId);
    }
    // Приказы ИИ на огонь, выданные на этом ходу (aiAppliedBySide.applied), по Known-цели своей стороны.
    // Не требуем выстрела, если цель была небоеспособна к началу хода или выведена из строя в течение хода,
    // стрелок уничтожен или прижат огнём (подавление), либо движок отказал по дальности своего вооружения.
    const orderedFire = [];
    for (const sd of ["zsu", "rf"]) {
      for (const a of rep.aiAppliedBySide?.[sd]?.applied || []) {
        const tid = a.fireTargetId;
        if (!tid) continue;
        const u = gs.units.find((x) => x.id === a.unitId);
        const tgt = gs.units.find((x) => x.id === tid);
        if (!u || !tgt) continue;
        const roe = String(u.roe ?? "").toLowerCase();
        const hold = u.holdFire === true || ["hold", "hold_fire", "weapons_hold"].includes(roe);
        if (!capBefore.has(u.id) || hold) {
          if (!firedIds.has(u.id)) {
            orderedFire.push({ id: u.id, side: sd, targetId: tid, known: knownBefore[sd].has(String(tid)) || knownAfter[sd].has(String(tid)), fired: false, rangeM: Math.round(distanceMeters(u.position, tgt.position)), excused: hold ? "hold fire / ROE" : "shooter incapable at start" });
          }
          continue;
        }
        const known = knownBefore[sd].has(String(tid)) || knownAfter[sd].has(String(tid));
        const t0 = startState.get(tid);
        const targetDeadAtStart = !t0 || t0.destroyed || !t0.capable;
        const targetDeadAtEnd = !capableUnit(tgt) || tgt.destroyed === true;
        const shooterLost = !capableUnit(u) || u.destroyed === true;
        const pinned = (u.suppression ?? 0) >= 80 || /залегло|прижат/.test(String(u.haltedBySop ?? ""));
        const rangeRefused = (rep.fireRefusals || []).some((f) => f.unitId === u.id && f.reason === "range" && (!f.targetId || f.targetId === tid));
        // Отказ, явно записанный движком для этого стрелка (не ответный огонь по нему).
        const refusal = (rep.fireRefusals || []).find((f) => f.unitId === u.id && !f.returnFire && (!f.targetId || f.targetId === tid));
        const loggedRefusal = (rep.logEntries || []).find((l) => l.unitId === u.id && /назначенная цель выведена из строя|не может вести огонь|огонь не открыт|огонь запрещён/.test(String(l.text ?? "")));
        const fired = firedIds.has(u.id);
        let excused = null;
        if (!fired) {
          if (!known) excused = "not known to firing side";
          else if (targetDeadAtStart) excused = "target dead at start";
          else if (targetDeadAtEnd) excused = "target lost in turn";
          else if (shooterLost) excused = "shooter lost";
          else if (pinned) excused = "pinned by suppression";
          else if (rangeRefused) excused = "out of weapon range";
          else if (refusal) excused = "engine refusal: " + refusal.reason + (refusal.reasonRu ? " — " + refusal.reasonRu : "");
          else if (loggedRefusal) excused = "engine log: " + String(loggedRefusal.text);
        }
        orderedFire.push({
          id: u.id, side: sd, targetId: tid, known, fired,
          rangeM: Math.round(distanceMeters(prevPos.get(u.id) ?? u.position, t0 ? t0.position : tgt.position)),
          excused,
        });
      }
    }
    const zUnits = gs.units.filter((u) => u.side === "zsu" && u.alive !== false);
    const rUnits = gs.units.filter((u) => u.side === "rf" && u.alive !== false);
    const cZ = centroidPos(zUnits);
    const cR = centroidPos(rUnits);
    const movedZ = zUnits.filter((u) => distanceMeters(prevPos.get(u.id), u.position) > 1).length;
    const movedR = rUnits.filter((u) => distanceMeters(prevPos.get(u.id), u.position) > 1).length;
    const meanDistZ = zUnits.reduce((a, u) => a + distanceMeters(u.position, cR), 0) / zUnits.length;
    const meanDistR = rUnits.reduce((a, u) => a + distanceMeters(u.position, cZ), 0) / rUnits.length;

    const atkUnits = gs.units.filter((u) => u.side === atkSide && u.alive !== false);
    const reconUs = atkUnits.filter((u) => u.structureRole === "recon" || u.role === "recon");
    const mainUs = atkUnits.filter((u) => u.structureRole === "mechanized" && !u.id.includes("_mr3_"));
    const resUs = atkUnits.filter((u) => u.id.includes("_mr3_") && u.structureRole === "mechanized");
    // Метрика переката: знаменатель — маневренные подразделения наступающего без резерва
    // (mechanized вне mr3, fire_support, antitank, recon), боеспособные на начало хода;
    // числитель — из них сместившиеся > 1 м. movedAtk считает все подразделения стороны.
    const nonResManeuver = gs.units.filter((u) => u.side === atkSide && capBefore.has(u.id) && isManeuverNoReserve(u));
    const nonResMoved = nonResManeuver.filter((u) => distanceMeters(prevPos.get(u.id), u.position) > 1).length;
    const nonResMovedRatio = nonResMoved / Math.max(1, nonResManeuver.length);

    const reconMinDepth = Math.min(...reconUs.map((u) => D.toLocal(atkFrame, u.position).depthM));
    const mainMinDepth = Math.min(...mainUs.map((u) => D.toLocal(atkFrame, u.position).depthM));
    const resMoved = resUs.filter((u) => distanceMeters(prevPos.get(u.id), u.position) > 1).length;

    const defUnits = gs.units.filter((u) => u.side === defSide && u.alive !== false);
    const defOutOfZone = defUnits.filter((u) => {
      const l = D.toLocal(defFrame, u.position);
      return l.depthM < defZone.frontDepthM - 5 || l.depthM > defZone.rearDepthM + 5 || Math.abs(l.acrossM) > defZone.halfWidthM + 5;
    }).length;

    const vAtk = FOW.buildIntelViewForSide(gs, atkSide, { turn: gs.turn });
    const vDef = FOW.buildIntelViewForSide(gs, defSide, { turn: gs.turn });
    const atkOrders = rep.aiPlansBySide?.[atkSide]?.orders || [];
    const mainAssaulting = atkOrders.some((o) => o.role === "assault" && !o.unitId.includes("_mr3_"));

    history.push({
      turn: t,
      movedZ,
      movedR,
      movedAtk: atkSide === "zsu" ? movedZ : movedR,
      movedDef: defSide === "zsu" ? movedZ : movedR,
      nonResMovedRatio,
      mnvrMoved: nonResMoved,
      mnvrDenom: nonResManeuver.length,
      reconAheadBefore,
      engagements,
      orderedFire,
      meanDistZ: Math.round(meanDistZ),
      meanDistR: Math.round(meanDistR),
      fireContacts: (rep.engagements || []).length,
      knownAtk: (vAtk.detectedEnemies || []).length,
      knownDef: (vDef.detectedEnemies || []).length,
      reconMinDepth: Math.round(reconMinDepth),
      mainMinDepth: Math.round(mainMinDepth),
      resMoved,
      defOutOfZone,
      mainAssaulting,
      forts: (gs.engineering?.fortifications || []).length,
      mines: (gs.engineering?.minefields || []).length,
      wires: (gs.engineering?.obstacles || []).length,
      atkPlan: rep.aiPlansBySide?.[atkSide] || null,
      defPlan: rep.aiPlansBySide?.[defSide] || null,
    });
  }
  return { gs, sc, history };
}

suite("poligon posture ai");

const runA = runPoligonTurns("defense", "attack", 6, 20220224);
const runB = runPoligonTurns("attack", "defense", 6, 20220224);

test("1. Ход 1 при обеих расстановках задач: ноль огневых контактов", () => {
  assert(runA.history[0].fireContacts === 0, "вариант A ход 1 контактов: " + runA.history[0].fireContacts);
  assert(runB.history[0].fireContacts === 0, "вариант B ход 1 контактов: " + runB.history[0].fireContacts);
});

test("2. Смена задач (оборона/наступление) заметно меняет манёвр по ходам 1–5", () => {
  const sumA_Z = runA.history.slice(0, 5).reduce((a, h) => a + h.movedZ, 0);
  const sumA_R = runA.history.slice(0, 5).reduce((a, h) => a + h.movedR, 0);
  const sumB_Z = runB.history.slice(0, 5).reduce((a, h) => a + h.movedZ, 0);
  const sumB_R = runB.history.slice(0, 5).reduce((a, h) => a + h.movedR, 0);
  assert(sumA_R >= 50 && sumA_Z === 0, "A (rf attack, zsu defense): moved R=" + sumA_R + ", Z=" + sumA_Z);
  assert(sumB_Z >= 50 && sumB_R === 0, "B (zsu attack, rf defense): moved Z=" + sumB_Z + ", R=" + sumB_R);
  assert(runA.history[0].meanDistR - runA.history[4].meanDistR >= 1200, "A сокращение дистанции: " + (runA.history[0].meanDistR - runA.history[4].meanDistR));
  assert(runB.history[0].meanDistZ - runB.history[4].meanDistZ >= 1200, "B сокращение дистанции: " + (runB.history[0].meanDistZ - runB.history[4].meanDistZ));
});

test("3. Перекат: пока разведка впереди главных сил и контакта нет, >=40% маневренных подразделений без резерва движутся; метрика согласована", () => {
  for (const [label, run] of [["A", runA], ["B", runB]]) {
    const ff = run.history.find((h) => h.fireContacts > 0);
    console.log("INFO " + label + ": первый огневой контакт " + (ff ? "T" + ff.turn : "нет"));
    let checked = 0;
    for (const h of run.history) {
      assert(h.mnvrMoved <= h.movedAtk && h.mnvrDenom > 0, label + " T" + h.turn + ": метрика " + h.mnvrMoved + "/" + h.mnvrDenom + ", всего двинулось " + h.movedAtk);
      if (h.fireContacts === 0 && h.knownAtk === 0 && h.reconAheadBefore) {
        checked++;
        assert(h.nonResMovedRatio >= 0.40, label + " T" + h.turn + ": движущихся маневренных без резерва " + h.mnvrMoved + "/" + h.mnvrDenom);
      }
    }
    assert(checked >= 1, label + ": нет хода переката до контакта");
  }
});

test("4. Разведка наступающего впереди главных сил на Т1–Т2 и выдаёт Known-контакт до штурма главных сил", () => {
  for (const [label, run] of [["A", runA], ["B", runB]]) {
    for (const idx of [0, 1]) {
      const h = run.history[idx];
      assert(h.reconMinDepth < h.mainMinDepth - 200, label + " T" + h.turn + ": reconMin " + h.reconMinDepth + " vs mainMin " + h.mainMinDepth);
    }
    const firstKnown = run.history.find((h) => h.knownAtk > 0);
    const firstAssault = run.history.find((h) => h.mainAssaulting);
    assert(firstKnown, label + ": наступающий не получил Known-контакт");
    assert(!firstAssault || firstKnown.turn < firstAssault.turn, label + ": Known-контакт (T" + firstKnown?.turn + ") раньше штурма главных сил (T" + firstAssault?.turn + ")");
  }
});

test("5. Обороняющийся остаётся в своей зоне до контакта, окапывается и ставит мины и проволоку", () => {
  for (const [label, run] of [["A", runA], ["B", runB]]) {
    for (const h of run.history) {
      assert(h.defOutOfZone === 0, label + " T" + h.turn + ": вышли из зоны " + h.defOutOfZone);
      if (h.knownDef === 0) assert(h.movedDef === 0, label + " T" + h.turn + ": оборона сдвинулась без контакта " + h.movedDef);
    }
    const h1 = run.history[0];
    assert(h1.forts >= 10, label + ": начато окапывание (" + h1.forts + ")");
    assert(h1.mines >= 1, label + ": установлены мины (" + h1.mines + ")");
    assert(h1.wires >= 1, label + ": установлена проволока (" + h1.wires + ")");
  }
});

test("6. Наступающий держит резерв (≥1 подразделение) в тылу до штурма и разносит цели скачков", () => {
  for (const [label, run] of [["A", runA], ["B", runB]]) {
    for (const h of run.history.slice(0, 5)) {
      assert(h.resMoved === 0, label + " T" + h.turn + ": резерв двинулся до ближнего штурма (" + h.resMoved + ")");
    }
    const t2Orders = run.history[1].atkPlan.orders;
    const advancing = t2Orders.filter((o) => o.role === "advance" || o.role === "supporting_effort");
    const overwatch = t2Orders.filter((o) => o.role === "overwatch");
    const reserve = t2Orders.filter((o) => o.role === "reserve");
    assert(advancing.length >= 4, label + " T2: перекат вперёд " + advancing.length);
    assert(overwatch.length >= 4, label + " T2: прикрытие переката " + overwatch.length);
    assert(reserve.length >= 1, label + " T2: резерв " + reserve.length);
    const goals = advancing.map((o) => o.waypoints?.[o.waypoints.length - 1]).filter(Boolean);
    let minGap = Infinity;
    for (let i = 0; i < goals.length; i++) {
      for (let j = i + 1; j < goals.length; j++) {
        const d = distanceMeters(goals[i], goals[j]);
        if (d < minGap) minGap = d;
      }
    }
    assert(minGap >= 40, label + " T2: минимальный интервал между целями " + Math.round(minGap) + " м");
  }
});

test("7. Контратака второго эшелона обороны при прорыве и ввод резерва наступающего при штурме (только Known)", () => {
  const ANCHOR = describePosition({ lat: 50.60385, lon: 30.19215 }).mgrs;
  const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;
  const mkSq = (id, side, parentNodeId, pos) => ({
    id, side, parentNodeId, role: "infantry", structureRole: "mechanized", position: pos,
    soldiers: Array.from({ length: 6 }, (_, i) => createSoldier({ side, id: id + "_s" + i, seed: i + 1, position: pos })),
  });
  const units = [
    mkSq("zsu_mr1_pl1_sq1", "zsu", "mr1_pl1", at(-600, -150)),
    mkSq("zsu_mr1_pl1_sq2", "zsu", "mr1_pl1", at(-600, 0)),
    mkSq("zsu_mr2_pl1_sq1", "zsu", "mr2_pl1", at(-600, 150)),
    mkSq("zsu_mr3_pl1_sq1", "zsu", "mr3_pl1", at(-1100, -80)),
    mkSq("zsu_mr3_pl1_sq2", "zsu", "mr3_pl1", at(-1100, 80)),
    mkSq("rf_hidden", "rf", "mr1_pl1", at(-550, 0)),
  ];
  const st = TE.createGameState({ seed: 77, turn: 4, units, controllers: { zsu: "ai", rf: "ai" } });
  const taskDef = { type: "defense", areaId: "obj_main", area: { id: "obj_main", name: "Район", center: at(0, 0), radiusM: 300 } };
  const ownZ = st.units.filter((u) => u.side === "zsu");

  const planNoIntel = planAiTurn(st, "zsu", { view: { detectedEnemies: [], friendlyUnits: ownZ }, task: taskDef });
  assert(planNoIntel.orders.every((o) => o.role !== "counterattack"), "скрытый враг не вызывает контратаку");

  const penContact = { id: "C-10", contactId: "C-10", contactLevel: "detected", position: at(-550, 0) };
  const planPen = planAiTurn(st, "zsu", { view: { detectedEnemies: [penContact], friendlyUnits: ownZ }, task: taskDef });
  const caOrders = planPen.orders.filter((o) => o.role === "counterattack");
  const holdOrders = planPen.orders.filter((o) => o.role === "defend");
  assert(caOrders.length === 2 && caOrders.every((o) => o.unitId.includes("_mr3_")), "контратакует только 2-й эшелон");
  assert(holdOrders.length === 3, "1-й эшелон держит позиции");

  st.units[0].suppression = 85;
  const planWd = planAiTurn(st, "zsu", { view: { detectedEnemies: [penContact], friendlyUnits: st.units.filter((u) => u.side === "zsu") }, task: taskDef });
  assert(planWd.orders.find((o) => o.unitId === "zsu_mr1_pl1_sq1").role === "withdraw", "подавленный отряд отходит по порогу JSON");
  assert(planWd.orders.find((o) => o.unitId === "zsu_mr1_pl1_sq2").role === "defend", "неподавленный отряд держит позицию");

  const taskAtk = { type: "attack", areaId: "obj_main", area: { id: "obj_main", name: "Район", center: at(0, 0), radiusM: 300 } };
  const planAtkAssault = planAiTurn(st, "zsu", { view: { detectedEnemies: [penContact], friendlyUnits: ownZ }, task: taskAtk });
  const mr3Atk = planAtkAssault.orders.filter((o) => o.unitId.includes("_mr3_"));
  assert(mr3Atk.every((o) => o.role === "assault"), "при штурме резерв вводится в бой");
});

test("8. Данные ai_task_rules.json помечены «допущение» с обоснованием; без Math.random и запрещённых сокращений", () => {
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, "data/ai_task_rules.json"), "utf8"));
  assert(rules.tag === "допущение" && typeof rules.rationaleRu === "string" && rules.rationaleRu.length > 10);
  assert(rules.defense?.tag === "допущение" && typeof rules.defense.rationaleRu === "string");
  assert(rules.defense?.withdraw?.tag === "допущение" && typeof rules.defense.withdraw.rationaleRu === "string");
  assert(rules.attack?.tag === "допущение" && typeof rules.attack.rationaleRu === "string");
  for (const rel of ["src/ai_commander.js", "data/ai_task_rules.json", "tests/poligon_posture_ai.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert(!txt.includes("Math." + "random("), rel + ": запрещён Math.random");
    assert(!txt.includes("\u0411\u0420\u041E"), rel + ": запрещено сокращение");
  }
});

const combos = {
  DA: runA,
  AD: runB,
  AA: runPoligonTurns("attack", "attack", 8, 20220224),
  DD: runPoligonTurns("defense", "defense", 8, 20220224),
};

test("9. Все 4 сочетания задач: огонь только по Known-цели стреляющей стороны", () => {
  for (const [k, run] of Object.entries(combos)) {
    let n = 0;
    for (const h of run.history) for (const e of h.engagements) {
      n++;
      assert(e.known, k + " T" + h.turn + ": " + e.attackerId + " открыл огонь по цели вне Known своей стороны: " + e.targetId);
    }
    console.log("INFO " + k + ": огневых событий " + n);
  }
});

test("10. Подразделение с приказом на огонь по Known-цели в пределах досягаемости своего вооружения стреляет в тот же ход", () => {
  for (const [k, run] of Object.entries(combos)) {
    let checked = 0;
    const excused = {};
    const missed = [];
    for (const h of run.history) for (const u of h.orderedFire) {
      if (u.excused) { excused[u.excused] = (excused[u.excused] || 0) + 1; continue; }
      checked++;
      if (!u.fired) missed.push(k + " T" + h.turn + " " + u.id + "->" + u.targetId + " " + u.rangeM + " м (нет записи движка о причине)");
    }
    console.log("INFO " + k + ": приказов ИИ на огонь проверено " + checked + ", без стрельбы " + missed.length + ", исключено " + JSON.stringify(excused) + (missed.length ? ": " + missed.slice(0, 6).join("; ") : ""));
    assert(missed.length === 0, k + ": не стреляли при приказе и Known-цели: " + missed.join("; "));
  }
});

test("10a. Прямые случаи: Known-цель в дальности — огонь; известная уничтоженная цель или цель вне дальности — без приказа", () => {
  // Прямые случаи на небольших состояниях, построенных вручную.
  const DA = describePosition({ lat: 50.60385, lon: 30.19215 }).mgrs;
  const at = (dx, dy = 0) => {
    const q = offsetMeters(DA, dx, dy);
    return { lat: q.lat, lon: q.lon, mgrs: q.mgrs };
  };
  const make = (side, distance) => {
    const enemy = side === "zsu" ? "rf" : "zsu";
    const mk = (id, sd, pos) => ({
      id, name: id, side: sd, role: "infantry", structureRole: "mechanized", position: pos,
      soldiers: Array.from({ length: 6 }, (_, i) => {
        const so = createSoldier({ side: sd, id: id + "_s" + i, seed: i + 1, position: pos });
        so.weaponId = "ak74";
        so.secondaryWeaponId = null;
        so.extraWeapons = [];
        return so;
      }),
    });
    const me = side + "_mr1_pl1_sq1";
    const tg = enemy + "_mr1_pl1_sq1";
    const st = TE.createGameState({
      seed: 91, turn: 1, playerSide: side,
      units: [mk(me, side, at(0)), mk(tg, enemy, at(distance))],
      controllers: { [side]: "ai", [enemy]: "human" },
    });
    const own = st.units.find((u) => u.id === me);
    const target = st.units.find((u) => u.id === tg);
    for (const u of st.units) for (const so of u.soldiers) {
      so.weaponId = "ak74";
      so.secondaryWeaponId = null;
      so.extraWeapons = [];
      if (so.combat && typeof so.combat === "object") so.combat.ammo = { ...(so.combat.ammo || {}), ak74: weaponProfile("ak74").ammo };
      if (so.ammo && typeof so.ammo === "object") so.ammo.ak74 = weaponProfile("ak74").ammo;
    }
    target.holdFire = true;
    const task = { type: "defense", areaId: "band", area: { id: "band", name: "Район", center: at(0), radiusM: 500 } };
    st.mode = "poligon";
    st.sideTasks = { [side]: task };
    st.intel.contacts[side][tg] = {
      targetId: tg, contactId: "C-" + side + "-1", targetSide: enemy,
      level: "identified", observedLevel: "identified", confidence: 1,
      lastSeenTurn: st.turn, estimatedPosition: { ...target.position },
      uncertaintyRadiusM: 3, ageTurns: 0, stale: false, expired: false,
      reportedClass: "infantry", reportedType: "infantry",
      reportedAliveCount: target.soldiers.length, reportedSoldierCount: target.soldiers.length,
      reportedStatus: {}, reportedSoldiers: target.soldiers.map((x) => ({ id: x.id, alive: true })),
      lastSeenBy: [me],
    };
    const plan = (type = "defense") => {
      const t = { ...task, type };
      return planAiTurn(st, side, { view: FOW.buildIntelViewForSide(st, side, { turn: st.turn }), task: t });
    };
    const ordered = (type) => plan(type).orders.find((o) => o.unitId === me)?.fireTargetId ?? null;
    return { st, own, target, me, tg, enemy, plan, ordered };
  };

  for (const side of ["zsu", "rf"]) {
    // Known-цель в дальности: приказ на огонь и выстрел в тот же ход.
    {
      const f = make(side, 200);
      for (const type of ["defense", "attack"]) assert(f.ordered(type) === f.tg, side + " " + type + ": должен быть приказ на огонь, получено " + f.ordered(type));
      const rep = TE.resolveTurn(f.st, { returnFire: true });
      const applied = rep.aiAppliedBySide?.[side]?.applied?.find((a) => a.unitId === f.me);
      assert(applied && applied.fireTargetId === f.tg, side + ": ИИ применил приказ на огонь: " + JSON.stringify(applied ?? null));
      const fired = (rep.engagements || []).some((e) => (e.attackerId === f.me && e.targetId === f.tg && (e.shots ?? 1) > 0) || (e.targetId === f.me && e.returnFire && (e.returnShots ?? 0) > 0));
      assert(fired, side + ": подразделение с приказом открыло огонь в тот же ход");
    }
    // Цель уничтожена по BDA своей стороны.
    {
      const f = make(side, 200);
      f.st.sideIntel = { [side]: [{ kind: "bda", targetId: f.tg, targetDestroyed: true, turn: 1 }], [f.enemy]: [] };
      for (const type of ["defense", "attack"]) assert(!f.ordered(type), side + " " + type + ": BDA — цель уничтожена, приказа на огонь быть не должно");
      const pl = f.plan("defense");
      pl.orders[0].fireTargetId = f.tg;
      applyAiOrders(f.st, pl);
      assert(!f.own.fireTargetId, side + ": применение приказа не назначает уничтоженную по BDA цель");
      const generic = planAiTurn(f.st, side, { view: FOW.buildIntelViewForSide(f.st, side, { turn: f.st.turn }) });
      assert(generic.orders.every((o) => !o.fireTargetId), side + ": общий планировщик не стреляет по уничтоженной цели");
    }
    // Цель уничтожена по наблюдаемому контакту.
    {
      const f = make(side, 200);
      f.st.intel.contacts[side][f.tg].reportedAliveCount = 0;
      for (const type of ["defense", "attack"]) assert(!f.ordered(type), side + " " + type + ": наблюдаемое уничтожение — приказа на огонь быть не должно");
    }
    // Фактически цель уничтожена, но своей стороне это неизвестно: решение только по Known.
    {
      const f = make(side, 200);
      f.target.destroyed = true;
      f.st.sideIntel = { [side]: [], [f.enemy]: [{ kind: "bda", targetId: f.tg, targetDestroyed: true, turn: 1 }] };
      assert(f.ordered("defense") === f.tg, side + ": без известного BDA ИИ не использует фактическое состояние цели");
    }
    // Вне дальности движка. Дальнобойное оружие в общем списке подразделения движок не учитывает.
    {
      const distance = weaponProfile("ak74").maxRangeM + 200;
      const f = make(side, distance);
      f.own.weapons = ["stugna"];
      assert(!squadWeaponRangeCheck(f.own, { id: f.tg, side: f.enemy, position: f.target.position }), side + ": движок считает цель вне дальности");
      for (const type of ["defense", "attack"]) assert(!f.ordered(type), side + " " + type + ": вне дальности движка приказа на огонь быть не должно");
      const generic = planAiTurn(f.st, side, { view: FOW.buildIntelViewForSide(f.st, side, { turn: f.st.turn }) });
      assert(generic.orders.every((o) => !o.fireTargetId), side + ": общий планировщик не приказывает огонь вне дальности движка");
    }
  }
 });

test("11. Встречный бой (атака/атака): обе стороны ведут разведку впереди; оборона/оборона: держат позиции, разведка ищет в пределах своей зоны, без атаки", () => {
  const AA = combos.AA.history;
  const DD = combos.DD.history;
  for (const side of ["zsu", "rf"]) {
    const mv = AA.slice(0, 3).reduce((a, h) => a + (side === "zsu" ? h.movedZ : h.movedR), 0);
    assert(mv >= 10, "AA " + side + " выдвигается: " + mv);
  }
  const ddMoved = DD.reduce((a, h) => a + h.movedZ + h.movedR, 0);
  const ddReconMoved = DD.slice(0, 4).reduce((a, h) => a + h.movedZ + h.movedR, 0);
  assert(ddReconMoved >= 2, "DD разведка ведёт поиск: " + ddReconMoved);
  assert(DD.every((h) => h.fireContacts === 0), "DD без огня");
  for (const h of DD) {
    assert(h.movedZ <= 2 && h.movedR <= 2, "DD T" + h.turn + ": двигается только разведка: Z" + h.movedZ + " R" + h.movedR);
    assert(h.defOutOfZone === 0, "DD T" + h.turn + ": выход из зоны");
  }
  const aaFire = AA.reduce((a, h) => a + h.fireContacts, 0);
  assert(aaFire > 0 && ddMoved < AA.reduce((a, h) => a + h.movedZ + h.movedR, 0), "манёвр AA и DD различается");
});

test("12. Полигон: ИИ не использует запасные цели профиля Гостомеля", () => {
  const setup = Q.createDefaultSandboxSetup({ seed: 20220224, sides: { zsu: { control: "ai" }, rf: { control: "ai" } } });
  const sc = PF.buildSandboxScenarioWithPersonnel(setup);
  const gs = TE.createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  assert(gs.mode === "poligon");
  const { viewFor } = AI_VIEW;
  for (const side of ["zsu", "rf"]) {
    const v = viewFor(gs, side, {});
    const ids = v.objectives.map((o) => String(o.id));
    assert(!ids.some((id) => id.startsWith("kt_")), side + ": ключевая местность Гостомеля в представлении: " + ids.join(","));
  }
  const bare = TE.createGameState({ seed: 5, turn: 1, units: gs.units.map((u) => ({ ...u })) });
  bare.mode = "poligon"; // createGameState не переносит mode, Полигон помечает состояние сам
  for (const side of ["zsu", "rf"]) {
    const v = viewFor(bare, side, {});
    assert(v.objectives.length === 0, side + ": Полигон без целей не должен получать запасные цели: " + v.objectives.map((o) => o.id).join(","));
  }
});

test("13. Многоугольный район задачи: наступающий идёт в полосу, оборона удерживает позиции внутри", () => {
  const A = describePosition({ lat: 50.60385, lon: 30.19215 }).mgrs;
  const at = (dx, dy = 0) => {
    const q = offsetMeters(A, dx, dy);
    return { lat: q.lat, lon: q.lon, mgrs: q.mgrs };
  };
  const mk = (id, side, pos, parent = "mr1_pl1") => ({
    id, side, parentNodeId: parent, role: "infantry", structureRole: "mechanized", position: pos,
    soldiers: Array.from({ length: 6 }, (_, i) => createSoldier({ side, id: id + "_s" + i, seed: i + 1, position: pos })),
  });
  // Узкая длинная полоса: описывающий круг намного больше самой полосы.
  const polygon = [at(0, -2000), at(0, 2000), at(400, 2000), at(400, -2000)];
  const area = { id: "def_area_rf", name: "Район обороны", shape: "polygon", polygon, center: at(200, 0), radiusM: 2100 };
  const goal = (o) => { const w = o?.route?.waypoints; return w && w.length ? w[w.length - 1] : null; };

  {
    const st = TE.createGameState({
      seed: 12, turn: 1,
      units: [mk("rf_mr1_pl1_sq1", "rf", at(-300, 300)), mk("rf_mr1_pl1_sq2", "rf", at(200, -300))],
      controllers: { zsu: "ai", rf: "ai" },
    });
    st.mode = "poligon";
    st.objectivesBySide = { rf: area };
    const plan = planAiTurn(st, "rf", { view: { detectedEnemies: [], friendlyUnits: st.units }, task: { type: "defense", areaId: area.id } });
    const out = plan.orders.find((o) => o.unitId === "rf_mr1_pl1_sq1");
    const inn = plan.orders.find((o) => o.unitId === "rf_mr1_pl1_sq2");
    assert(goal(out) && isPointInZone(goal(out), area), "оборона вне полосы входит в многоугольник: " + JSON.stringify(out));
    assert(!goal(inn), "оборона внутри полосы удерживает позицию");
  }
  {
    const st = TE.createGameState({
      seed: 12, turn: 1,
      units: [mk("zsu_mr1_pl1_sq1", "zsu", at(-150, 1900))],
      controllers: { zsu: "ai", rf: "ai" },
    });
    st.mode = "poligon";
    const plan = planAiTurn(st, "zsu", { view: { detectedEnemies: [], friendlyUnits: st.units }, task: { type: "attack", areaId: area.id, area } });
    for (const o of plan.orders) {
      const g = goal(o);
      assert(g, "наступающий движется к полосе: " + o.unitId + " " + o.role);
      assert(isPointInZone(g, area), "цель скачка наступающего в полосе: " + o.unitId + " " + JSON.stringify(g));
    }
  }
});


// ------------------------------------------------------------------ гнутая ось из трёх сегментов и опорные пункты
const BENT_CENTER = { lat: 50.585, lon: 30.235 };
const bentAxis = [[-2500, -600], [-800, 500], [900, -400], [2600, 700]].map(([e, n]) => describePosition(offsetMeters(BENT_CENTER, e, n)).mgrs);

function buildPoligon(zsuTask, rfTask, axis = null) {
  const setup = Q.createDefaultSandboxSetup({
    seed: 20220224,
    ...(axis ? { contactAxis: axis } : {}),
    sides: { zsu: { control: "ai", task: { type: zsuTask } }, rf: { control: "ai", task: { type: rfTask } } },
  });
  const sc = PF.buildSandboxScenarioWithPersonnel(setup);
  const gs = TE.createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  return { sc, gs };
}

function planBoth(gs) {
  const out = {};
  for (const side of ["zsu", "rf"]) {
    const view = FOW.buildIntelViewForSide(gs, side, { turn: gs.turn });
    out[side] = planAiTurn(gs, side, { view, task: gs.sideTasks[side] });
  }
  return out;
}

const bentRuns = {};
for (const [k, zt, rt, turns] of [["DA", "defense", "attack", 6], ["AD", "attack", "defense", 6], ["AA", "attack", "attack", 8], ["DD", "defense", "defense", 8]]) {
  bentRuns[k] = runPoligonTurns(zt, rt, turns, 20220224, bentAxis);
}

test("14. Гнутая ось из трёх сегментов: все 4 сочетания задач — планы есть, огонь только по Known-цели", () => {
  for (const [k, run] of Object.entries(bentRuns)) {
    assert(Array.isArray(run.sc.location.contactAxis) && run.sc.location.contactAxis.length === 4, k + ": ось из трёх сегментов");
    assert(run.history.length >= 6, k + ": ходы разрешены");
    for (const h of run.history) {
      assert(h.atkPlan && Array.isArray(h.atkPlan.orders) && h.atkPlan.orders.length > 0, k + " T" + h.turn + ": план наступающего/первой стороны");
      for (const e of h.engagements) assert(e.known, k + " T" + h.turn + ": огонь по неизвестной цели " + e.attackerId + "->" + e.targetId);
    }
    const roles = new Set();
    for (const h of run.history) for (const o of [...(h.atkPlan?.orders || []), ...(h.defPlan?.orders || [])]) roles.add(o.role);
    console.log("INFO bent " + k + ": роли " + [...roles].sort().join(","));
  }
  const da = bentRuns.DA.history;
  assert(da.some((h) => (h.defPlan?.orders || []).some((o) => o.role === "defend" || o.role === "occupy")), "DA: оборона удерживает позиции");
  assert(da.some((h) => (h.atkPlan?.orders || []).some((o) => o.role === "recon")), "DA: наступающий ведёт разведку");
  const aa = bentRuns.AA.history;
  assert(aa.some((h) => (h.atkPlan?.orders || []).some((o) => o.role === "recon")), "AA: разведка впереди");
});

test("15. Наступающий не читает опорные пункты и точный многоугольник обороняющегося, сценарий и условия победы", () => {
  for (const axis of [null, bentAxis]) {
    for (const [zt, rt] of [["attack", "defense"], ["defense", "attack"]]) {
      const { gs, sc } = buildPoligon(zt, rt, axis);
      const atk = zt === "attack" ? "zsu" : "rf";
      const def = atk === "zsu" ? "rf" : "zsu";
      const reads = [];
      const trap = (obj, label) => new Proxy(obj, {
        get(t, prop, r) { reads.push(label + "." + String(prop)); return Reflect.get(t, prop, r); },
        has(t, prop) { reads.push(label + ".has " + String(prop)); return Reflect.has(t, prop); },
        ownKeys(t) { reads.push(label + ".keys"); return Reflect.ownKeys(t); },
      });
      const dTask = gs.sideTasks[def];
      if (Array.isArray(dTask.strongpoints)) {
        dTask.strongpoints = trap(dTask.strongpoints.map((sp) => (sp && typeof sp === "object" ? trap(sp, "strongpoint") : sp)), "defender.strongpoints");
      }
      if (dTask.area && typeof dTask.area === "object") dTask.area = trap(dTask.area, "defender.area");
      gs.sideTasks[def] = new Proxy(dTask, {
        get(t, prop, r) {
          if (prop === "strongpoints" || prop === "area") reads.push("defender." + String(prop));
          return Reflect.get(t, prop, r);
        },
      });
      const view = FOW.buildIntelViewForSide(gs, atk, { turn: gs.turn });
      gs.scenario.strongpointsBySide = trap(sc.strongpointsBySide, "scenario.strongpointsBySide");
      gs.strongpointsBySide = trap(sc.strongpointsBySide, "state.strongpointsBySide");
      gs.sandboxVictory = trap(gs.sandboxVictory, "state.sandboxVictory");
      const plan = planAiTurn(gs, atk, { view, task: gs.sideTasks[atk] });
      assert(plan.orders.length > 0, atk + ": план наступающего построен");
      const leaked = reads.filter((x) => x.startsWith("defender.strongpoints") || x.startsWith("strongpoint") || /\.polygon|\.frontLine|\.rearLine/.test(x) || x.startsWith("defender.area") || x.includes("strongpointsBySide") || x.startsWith("state.sandboxVictory"));
      assert(leaked.length === 0, (axis ? "bent " : "default ") + atk + ": наступающий прочитал скрытые данные: " + leaked.slice(0, 5).join(", "));
      // Обороняющийся тоже не читает условия победы и общий список опорных пунктов.
      reads.length = 0;
      gs.sideTasks[def] = dTask;
      dTask.strongpoints = JSON.parse(JSON.stringify(sc.sideTasks[def].strongpoints));
      dTask.area = JSON.parse(JSON.stringify(sc.sideTasks[def].area));
      const dv = FOW.buildIntelViewForSide(gs, def, { turn: gs.turn });
      const dp = planAiTurn(gs, def, { view: dv, task: gs.sideTasks[def] });
      assert(dp.orders.length > 0 && dp.task.areaId === dTask.area.id, def + ": план обороны");
      const defLeaks = reads.filter((x) => x.includes("strongpointsBySide") || x.startsWith("state.sandboxVictory"));
      assert(defLeaks.length === 0, def + ": обороняющийся прочитал общие данные: " + defLeaks.slice(0, 5).join(", "));
    }
  }
});

test("15a. Наступающий использует единый AO из getAttackerObjectives", () => {
  assert(typeof D.getAttackerObjectives === "function", "есть getAttackerObjectives");
  for (const axis of [null, bentAxis]) {
    for (const [zt, rt] of [["attack", "defense"], ["defense", "attack"]]) {
      const { gs, sc } = buildPoligon(zt, rt, axis);
      const atk = zt === "attack" ? "zsu" : "rf";
      const coarse = D.getAttackerObjectives(gs.scenario, atk);
      assert(JSON.stringify(coarse) === JSON.stringify(D.getAttackerObjectives(sc, atk)), "цели в состоянии совпадают со сценарием");
      assert(coarse.length === 1 && coarse[0]?.id === "obj_1" && coarse[0]?.labelRu === "AO" && coarse[0]?.labelUk === "AO", "единственный район — AO");
      let reads = 0;
      const scenario = gs.scenario;
      Object.defineProperty(gs, "scenario", { value: new Proxy(scenario, {
        get(t, prop, r) { if (prop === "attackerObjectivesBySide") reads++; return Reflect.get(t, prop, r); },
      }), configurable: true, enumerable: true, writable: true });

      // Отдельная огрублённая цель, отличная от собственной области задачи наступающего.
      const units = gs.units.filter((u) => u.side === atk && u.structureRole === "mechanized");
      const u0 = units[0];
      const c0 = offsetMeters(u0.position, 0, 250);
      const box = [[-700, -700], [700, -700], [700, 700], [-700, 700]].map(([e, n]) => {
        const q = describePosition(offsetMeters(c0, e, n));
        return { lat: q.lat, lon: q.lon, mgrs: q.mgrs };
      });
      const c = describePosition(c0);
      scenario.attackerObjectivesBySide[atk] = [{ id: "obj_1", number: 1, labelRu: "Объект 1", labelUk: "Об'єкт 1", polygon: box, centre: { lat: c.lat, lon: c.lon, mgrs: c.mgrs }, radiusM: 1000 }];
      const view = FOW.buildIntelViewForSide(gs, atk, { turn: gs.turn });
      const plan = planAiTurn(gs, atk, { view, task: gs.sideTasks[atk] });
      assert(reads > 0, atk + ": вызвано получение огрублённых целей");
      assert(plan.task.areaId === "obj_1", atk + ": район задачи obj_1, получено " + plan.task.areaId);

      const normal = buildPoligon(zt, rt, axis).gs;
      const nv = FOW.buildIntelViewForSide(normal, atk, { turn: normal.turn });
      const np = planAiTurn(normal, atk, { view: nv, task: normal.sideTasks[atk] });
      assert(np.task.areaId === coarse[0].id, atk + ": план направлен на " + coarse[0].id);
      assert(JSON.stringify(plan.orders.map((o) => o.route?.taskGoal ?? null)) !== JSON.stringify(np.orders.map((o) => o.route?.taskGoal ?? null)),
        atk + ": маршруты зависят от целей getAttackerObjectives");

      const inTarget = plan.orders.filter((o) => o.route?.taskGoal && isPointInZone(o.route.taskGoal, { polygon: box }));
      assert(inTarget.length > 0, atk + ": есть маршрут внутрь огрублённой цели");
    }
  }
});

test("16. Прямая ось по умолчанию: планы совпадают с задачей стороны, район обороны — свои опорные пункты", () => {
  for (const [zt, rt] of [["defense", "attack"], ["attack", "defense"], ["attack", "attack"], ["defense", "defense"]]) {
    const { gs, sc } = buildPoligon(zt, rt);
    assert(sc.location.contactAxis === undefined, "ось по умолчанию");
    const plans = planBoth(gs);
    for (const side of ["zsu", "rf"]) {
      assert(plans[side].orders.length > 0, side + ": план есть");
      assert(plans[side].task.type === gs.sideTasks[side].type, side + ": тип задачи");
      if (gs.sideTasks[side].type === "defense") {
        assert(plans[side].task.areaId === gs.sideTasks[side].area.id, side + ": оборона держит свой район");
        assert(Array.isArray(gs.sideTasks[side].strongpoints) && gs.sideTasks[side].strongpoints.length > 0, side + ": свои опорные пункты заданы");
      }
    }
  }
});

const sum = summarize();
for (const x of sum.results) console.log((x.ok ? "PASS " : "FAIL ") + x.suite + " :: " + x.name + (x.ok ? "" : "\n  " + x.error));
console.log("Итого: " + sum.passed + "/" + sum.total);
process.exit(sum.failed ? 1 : 0);

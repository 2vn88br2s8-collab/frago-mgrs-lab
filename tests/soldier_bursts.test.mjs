import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { createSoldier } from "../src/soldier_model.js";
import { offsetMeters } from "../src/mgrs.js";
import { createRng } from "../src/rng.js";
import {
  DIRECT_FIRE_RULES,
  COVER_PROFILES,
  resolveBurstPlan,
  sampleBinomial,
  resolveSquadVolley,
  resolveSquadEngagement,
  soldierAmmoFor,
} from "../src/squad_combat.js";

const BASE = { lat: 50.6025, lon: 30.1895 };
function pos(east, north) {
  const p = offsetMeters(BASE, east, north);
  return { lat: p.lat, lon: p.lon };
}

let uid = 0;
function makeSoldier(id, weaponId, side = "zsu", opts = {}) {
  uid++;
  const billetId = weaponId === "pkm" ? "machine_gunner"
    : weaponId === "svd" ? "sniper"
    : weaponId === "rpg7" ? "grenadier"
    : "rifleman";
  const s = createSoldier({ side, billetId, seed: 1000 + uid, id });
  s.weapon = weaponId;
  s.equipment = s.equipment || {};
  s.equipment.primaryWeapon = weaponId;
  const ammo = opts.ammo ?? (DIRECT_FIRE_RULES.weapons[weaponId]?.carryAmmo ?? 300);
  s.ammo = { [weaponId]: ammo };
  s.equipment.ammo = { [weaponId]: ammo };
  if (typeof opts.suppression === "number") {
    s.statuses.suppression = opts.suppression;
  }
  if (opts.position) s.position = opts.position;
  if (opts.cover) s.cover = opts.cover;
  return s;
}

function makeSquad(id, side, east, north, soldiers, extra = {}) {
  const p = pos(east, north);
  return {
    id,
    name: extra.name ?? id,
    side,
    type: extra.type ?? "infantry",
    position: p,
    morale: extra.morale ?? 100,
    suppression: extra.suppression ?? 0,
    soldiers: soldiers.map((s, idx) => ({
      ...s,
      position: s.position ?? pos(east + idx * 2, north),
    })),
    ...extra,
  };
}

function hashResult(obj) {
  return crypto.createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

// ------------------------------------------------------------------ 1. Ammo per turn for each weapon

test("burst plan: 10-min baseline ammo per turn matches direct_fire_rules for all weapons (AK-74=36, PKM=90)", () => {
  const weapons = DIRECT_FIRE_RULES.weapons;
  assert.ok(Object.keys(weapons).length >= 30, "expected full weapon catalog in direct_fire_rules.json");

  const ak74 = resolveBurstPlan("ak74", { fireIntensity: "normal", turnDurationMin: 10, suppression: 0 });
  const pkm = resolveBurstPlan("pkm", { fireIntensity: "normal", turnDurationMin: 10, suppression: 0 });
  assert.equal(ak74.rounds, 36, "AK-74 10-min baseline should be 36 rounds");
  assert.equal(pkm.rounds, 90, "PKM 10-min baseline should be 90 rounds");
  assert.equal(ak74.rateMode, "sustained");
  assert.equal(pkm.rateMode, "sustained");

  for (const [wid, rule] of Object.entries(weapons)) {
    const plan = resolveBurstPlan(wid, { fireIntensity: "normal", turnDurationMin: 10, suppression: 0, remainingAmmo: 10000 });
    assert.ok(plan.rounds >= 1, `${wid}: expected >= 1 round`);
    assert.ok(plan.burstCount >= 1, `${wid}: expected >= 1 burst`);
    assert.ok(plan.roundsPerBurst >= 1, `${wid}: expected roundsPerBurst >= 1`);
    if (typeof rule.barrelLimit === "number") {
      assert.ok(plan.rounds <= rule.barrelLimit, `${wid}: rounds must not exceed barrelLimit`);
    }
    const rapid = resolveBurstPlan(wid, { fireIntensity: "intensive", roeMode: "weapons_free", turnDurationMin: 10, suppression: 0, remainingAmmo: 10000 });
    assert.equal(rapid.rateMode, "rapid", `${wid}: intensive + weapons_free should use rapid`);
    assert.ok(rapid.rounds >= plan.rounds, `${wid}: rapid rounds (${rapid.rounds}) >= sustained (${plan.rounds})`);
  }
});

test("burst plan: sustained vs rapid controlled by fireIntensity, ROE, and own suppression", () => {
  const freeRapid = resolveBurstPlan("ak74", { fireIntensity: "intensive", roeMode: "weapons_free", suppression: 0 });
  const tightCap = resolveBurstPlan("ak74", { fireIntensity: "intensive", roeMode: "weapons_tight", suppression: 0 });
  const supCap = resolveBurstPlan("ak74", { fireIntensity: "intensive", roeMode: "weapons_free", suppression: 35 });
  const econ = resolveBurstPlan("ak74", { fireIntensity: "economical", roeMode: "weapons_free", suppression: 0 });
  const stopped = resolveBurstPlan("ak74", { fireIntensity: "intensive", roeMode: "weapons_free", suppression: 70 });

  assert.equal(freeRapid.rateMode, "rapid");
  assert.equal(tightCap.rateMode, "sustained");
  assert.equal(supCap.rateMode, "sustained");
  assert.ok(freeRapid.rounds > tightCap.rounds, "weapons_free rapid should expend more rounds than weapons_tight cap");
  assert.ok(tightCap.rounds > supCap.rounds, "suppression=35 should reduce tempo below unsuppressed sustained");
  assert.ok(econ.rounds < tightCap.rounds, "economical should expend fewer rounds than normal sustained");
  assert.equal(stopped.burstCount, 0);
  assert.equal(stopped.rounds, 0);
  assert.equal(stopped.stopReason, "suppressed");
});

// ------------------------------------------------------------------ 2. Cover effect ordering

test("cover effect ordering follows COVER_PROFILES (open > fold > crater > forest > building > trench > dugout)", () => {
  const covers = ["open", "fold", "crater", "forest", "building", "trench", "dugout"];
  const pHits = {};
  const pBursts = {};
  const empiricalHits = {};

  for (const cov of covers) {
    assert.ok(COVER_PROFILES[cov], `COVER_PROFILES must define ${cov}`);
    uid = 0;
    let hits = 0;
    let firstPH = null;
    let firstPB = null;
    for (let s = 1; s <= 40; s++) {
      const atk = makeSquad("atk", "zsu", 0, 0, [
        makeSoldier("a1", "ak74", "zsu"),
        makeSoldier("a2", "pkm", "zsu"),
      ]);
      const def = makeSquad("def", "rf", 0, 200, [
        makeSoldier("d1", "ak74", "rf"),
        makeSoldier("d2", "ak74", "rf"),
        makeSoldier("d3", "ak74", "rf"),
      ]);
      const res = resolveSquadVolley(atk, def, {
        rng: createRng(1000 + s),
        returnFire: false,
        coverBySoldierId: { d1: cov, d2: cov, d3: cov },
      });
      if (firstPH === null && res.shots.length > 0) {
        firstPH = res.shots[0].pHit;
        firstPB = res.shots[0].pBurst;
      }
      hits += res.hits;
    }
    pHits[cov] = firstPH;
    pBursts[cov] = firstPB;
    empiricalHits[cov] = hits;
  }

  for (let i = 0; i < covers.length - 1; i++) {
    const a = covers[i];
    const b = covers[i + 1];
    assert.ok(
      pHits[a] > pHits[b],
      `expected pHit(${a})=${pHits[a]} > pHit(${b})=${pHits[b]}`
    );
    assert.ok(
      pBursts[a] >= pBursts[b],
      `expected pBurst(${a})=${pBursts[a]} >= pBurst(${b})=${pBursts[b]}`
    );
  }
  assert.ok(pBursts.open > pBursts.forest && pBursts.forest > pBursts.building && pBursts.building > pBursts.trench && pBursts.trench > pBursts.dugout);
  assert.ok(empiricalHits.open > empiricalHits.forest, `open (${empiricalHits.open}) > forest (${empiricalHits.forest})`);
  assert.ok(empiricalHits.forest > empiricalHits.dugout, `forest (${empiricalHits.forest}) > dugout (${empiricalHits.dugout})`);
});

// ------------------------------------------------------------------ 3. Suppression accrual including near misses

test("suppression accrues on target even when every burst misses (near misses)", () => {
  let checkedMissCase = false;
  for (let seed = 1; seed <= 40; seed++) {
    const atk = makeSquad("atk", "zsu", 0, 0, [
      makeSoldier("a1", "pkm", "zsu"),
    ]);
    const def = makeSquad("def", "rf", 0, 480, [
      makeSoldier("d1", "ak74", "rf"),
    ]);
    const res = resolveSquadVolley(atk, def, {
      rng: createRng(seed),
      returnFire: false,
      coverBySoldierId: { d1: "dugout" },
    });
    if (res.hits === 0 && res.shots.length === 1) {
      checkedMissCase = true;
      assert.ok(res.shots[0].burstsFired > 1, "expected multiple bursts fired");
      assert.ok(res.suppressionDelta > 0, `near misses must add suppression to target unit, got ${res.suppressionDelta}`);
      assert.ok(def.soldiers[0].statuses.suppression > 0, "near misses must add suppression to target soldier");
      break;
    }
  }
  assert.ok(checkedMissCase, "should observe at least one all-miss burst volley to verify near-miss suppression");
});

// ------------------------------------------------------------------ 4. Stopping conditions

test("stopping conditions: no_ammo, own suppression >= 70, target lost (killed / out of LOS / out of Known)", () => {
  // 4a. Low ammo stops early and never exceeds available rounds.
  {
    const atk = makeSquad("atk", "zsu", 0, 0, [
      makeSoldier("a1", "ak74", "zsu", { ammo: 6 }),
    ]);
    const def = makeSquad("def", "rf", 0, 250, [
      makeSoldier("d1", "ak74", "rf"),
    ]);
    const res = resolveSquadVolley(atk, def, { rng: createRng(42), returnFire: false, coverBySoldierId: { d1: "trench" } });
    assert.equal(res.shots.length, 1);
    assert.equal(res.shots[0].rounds, 6, "must spend only remaining 6 rounds");
    assert.equal(res.shots[0].burstsFired, 2, "6 rounds at 3 rpb = 2 bursts");
    assert.equal(soldierAmmoFor(atk.soldiers[0], "ak74"), 0);
  }

  // 4b. Own suppression >= 70 prevents firing completely (both solo and alongside an unsuppressed buddy).
  {
    const atkSolo = makeSquad("atk_solo", "zsu", 0, 0, [
      makeSoldier("a1", "ak74", "zsu", { suppression: 70 }),
    ]);
    const defSolo = makeSquad("def_solo", "rf", 0, 100, [
      makeSoldier("d1", "ak74", "rf"),
    ]);
    const resSolo = resolveSquadVolley(atkSolo, defSolo, { rng: createRng(42), returnFire: false });
    assert.equal(resSolo.shots.length, 0);
    assert.equal(resSolo.ammoSpent, 0);

    const atkPair = makeSquad("atk_pair", "zsu", 0, 0, [
      makeSoldier("a1", "ak74", "zsu", { suppression: 70 }),
      makeSoldier("a2", "ak74", "zsu", { suppression: 0 }),
    ]);
    const defPair = makeSquad("def_pair", "rf", 0, 100, [
      makeSoldier("d1", "ak74", "rf"),
    ]);
    const resPair = resolveSquadVolley(atkPair, defPair, { rng: createRng(42), returnFire: false });
    assert.equal(resPair.shots.length, 1);
    assert.equal(resPair.shots[0].shooterId, "a2");
    assert.ok(resPair.skipped.some((s) => s.shooterId === "a1" && s.reason === "suppressed"), "shooter at suppression=70 must be skipped as suppressed");
  }

  // 4c. Target killed mid-turn with no backup stops with target_lost and saves remaining ammo.
  {
    let sawEarlyStop = false;
    for (let seed = 1; seed <= 60; seed++) {
      const atk = makeSquad("atk", "zsu", 0, 0, [
        makeSoldier("a1", "pkm", "zsu", { ammo: 200 }),
      ]);
      const def = makeSquad("def", "rf", 0, 60, [
        makeSoldier("d1", "ak74", "rf"),
      ]);
      const res = resolveSquadVolley(atk, def, { rng: createRng(seed), returnFire: false, coverBySoldierId: { d1: "open" } });
      if (res.shots[0]?.stopReason === "target_lost" && res.shots[0].burstsFired < 15) {
        sawEarlyStop = true;
        assert.ok(res.shots[0].rounds < 90, "early stop on target_lost should conserve ammo");
        break;
      }
    }
    assert.ok(sawEarlyStop, "should stop early with target_lost once sole target is incapacitated");
  }

  // 4d. Target out of LOS is skipped with los_blocked.
  {
    const atk = makeSquad("atk", "zsu", 0, 0, [
      makeSoldier("a1", "ak74", "zsu"),
    ]);
    const def = makeSquad("def", "rf", 0, 150, [
      makeSoldier("d1", "ak74", "rf"),
    ]);
    const res = resolveSquadVolley(atk, def, {
      rng: createRng(7),
      returnFire: false,
      losByPair: { "a1|d1": { hasLOS: false, visibleFraction: 0 } },
    });
    assert.equal(res.shots.length, 0);
    assert.ok(res.skipped.some((s) => s.reason === "los_blocked"));
  }

  // 4e. Target not in Known is skipped with target_not_known.
  {
    const atk = makeSquad("atk", "zsu", 0, 0, [
      makeSoldier("a1", "ak74", "zsu"),
    ]);
    const def = makeSquad("def", "rf", 0, 150, [
      makeSoldier("d1", "ak74", "rf"),
    ]);
    const res = resolveSquadVolley(atk, def, {
      rng: createRng(7),
      returnFire: false,
      knownTargetIds: new Set(["some_other_unit"]),
    });
    assert.equal(res.shots.length, 0);
    assert.ok(res.skipped.some((s) => s.reason === "target_not_known"));
  }
});

// ------------------------------------------------------------------ 5. Retargeting ONLY among Known targets

test("between-burst retargeting switches only to Known targets and never fires at Unknown units", () => {
  let sawKnownRetarget = false;
  for (let seed = 1; seed <= 60; seed++) {
    const atk = makeSquad("atk", "zsu", 0, 0, [
      makeSoldier("a1", "pkm", "zsu", { ammo: 200 }),
    ]);
    const tgt1 = makeSquad("tgt1", "rf", 0, 60, [
      makeSoldier("d1", "ak74", "rf"),
    ]);
    const unknownAlt = makeSquad("unknown_alt", "rf", 5, 65, [
      makeSoldier("u1", "ak74", "rf"),
    ]);
    const knownAlt = makeSquad("known_alt", "rf", -5, 70, [
      makeSoldier("k1", "ak74", "rf"),
    ]);

    const res = resolveSquadVolley(atk, tgt1, {
      rng: createRng(seed),
      returnFire: false,
      knownTargetIds: new Set(["tgt1", "known_alt"]),
      retargetUnits: [unknownAlt, knownAlt],
      coverBySoldierId: { d1: "open", u1: "open", k1: "open" },
    });

    // Unknown unit must NEVER be touched.
    assert.equal(unknownAlt.soldiers[0].statuses.suppression, 0, "unknown unit must receive zero suppression");
    assert.equal(unknownAlt.soldiers[0].statuses.wounds.length, 0, "unknown unit must suffer zero wounds");
    assert.ok(!res.casualties.some((c) => c.victimId === "u1"), "unknown unit must suffer zero casualties");

    if (res.shots[0]?.retargetedCount >= 1 && (knownAlt.soldiers[0].statuses.suppression > 0 || knownAlt.soldiers[0].statuses.wounds.length > 0)) {
      sawKnownRetarget = true;
      break;
    }
  }
  assert.ok(sawKnownRetarget, "expected shooter to retarget to known_alt after tgt1 is incapacitated");
});

// ------------------------------------------------------------------ 6. Determinism (same seed -> identical hash, different seed -> differs)

test("determinism: per-shooter RNG fork gives identical hash for same seed and differs for different seed", () => {
  function runScenario(seed) {
    uid = 0; // reset fixture soldier ids/seeds for exact repeatability
    const atk = makeSquad("atk", "zsu", 0, 0, [
      makeSoldier("a1", "ak74", "zsu"),
      makeSoldier("a2", "pkm", "zsu"),
      makeSoldier("a3", "svd", "zsu"),
      makeSoldier("a4", "rpk74", "zsu"),
    ]);
    const def = makeSquad("def", "rf", 0, 220, [
      makeSoldier("d1", "ak74", "rf"),
      makeSoldier("d2", "pkm", "rf"),
      makeSoldier("d3", "ak74", "rf"),
      makeSoldier("d4", "rpk74", "rf"),
    ]);
    const res = resolveSquadEngagement(atk, def, {
      rng: createRng(seed),
      turn: 3,
      fireIntensity: "normal",
      coverBySoldierId: { d1: "trench", d2: "trench", d3: "crater", d4: "open" },
    });
    return hashResult({
      shotsA: res.attackerVolley.shots,
      shotsB: res.returnFireVolley.shots,
      cas: res.casualties,
      ammo: res.ammoSpent,
    });
  }

  const h1 = runScenario(20261231);
  const h2 = runScenario(20261231);
  const h3 = runScenario(99999999);
  assert.equal(h1, h2, "identical seed must produce identical hash");
  assert.notEqual(h1, h3, "different seed must produce different hash");

  const b1 = sampleBinomial(20, 0.25, createRng(77));
  const b2 = sampleBinomial(20, 0.25, createRng(77));
  assert.equal(b1, b2);
});

// ------------------------------------------------------------------ 7. Performance check

test("perf: 100 full 8v8 squad burst engagements complete well under 500 ms", () => {
  const baseAtk = makeSquad("atk", "zsu", 0, 0, [
    makeSoldier("a1", "ak74", "zsu"), makeSoldier("a2", "ak74", "zsu"), makeSoldier("a3", "ak74", "zsu"), makeSoldier("a4", "ak74", "zsu"),
    makeSoldier("a5", "pkm", "zsu"), makeSoldier("a6", "rpk74", "zsu"), makeSoldier("a7", "svd", "zsu"), makeSoldier("a8", "gp25", "zsu"),
  ]);
  const baseDef = makeSquad("def", "rf", 0, 250, [
    makeSoldier("d1", "ak74", "rf"), makeSoldier("d2", "ak74", "rf"), makeSoldier("d3", "ak74", "rf"), makeSoldier("d4", "ak74", "rf"),
    makeSoldier("d5", "pkm", "rf"), makeSoldier("d6", "rpk74", "rf"), makeSoldier("d7", "svd", "rf"), makeSoldier("d8", "gp25", "rf"),
  ]);
  const pairs = Array.from({ length: 100 }, () => [structuredClone(baseAtk), structuredClone(baseDef)]);
  const t0 = performance.now();
  let totalBursts = 0;
  for (let i = 0; i < pairs.length; i++) {
    const [atk, def] = pairs[i];
    const res = resolveSquadVolley(atk, def, { rng: createRng(5000 + i), returnFire: true, turn: i + 1 });
    for (const s of res.shots) totalBursts += s.burstsFired || 0;
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(totalBursts > 2500, `expected thousands of bursts processed, got ${totalBursts}`);
  assert.ok(elapsedMs < 500, `200 8v8 burst volleys took ${elapsedMs.toFixed(1)} ms (budget 500 ms)`);
});

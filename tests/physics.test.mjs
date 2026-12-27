import { suite, test, assert, assertEqual, assertNear, assertThrows } from "./harness.mjs";
import * as P from "../src/physics_model.js";
import * as M from "../src/mgrs.js";

export function run() {
  suite("physics");

  test("Непрерывное движение в метрах обновляет MGRS", () => {
    const s = P.createPhysicalEntity({ id: "s1", profileId: "soldier", position: "36UUB0129709498" });
    const start = s.pose.mgrs;
    const target = M.offsetMeters(start, 300, 0);
    let total = 0;
    let steps = 0;
    let r;
    do {
      r = P.stepKinematics(s, target, 10, "dirt", { gait: "walk" });
      total += r.movedM;
      steps++;
      assert(steps < 1000);
    } while (!r.arrived);
    assert(steps > 5, "движение должно быть многошаговым");
    assertNear(M.distanceMeters(start, s.pose), 300, 0.01, "пройдено 300 м на восток");
    assertEqual(s.pose.mgrs, M.offsetMeters(start, 300, 0).mgrs);
    assert(s.pose.mgrs !== start);
    assertNear(s.pose.headingDeg, 90, 0.01);
    assert(s.pose.velocityMps > 0);
  });

  test("Шаг не перескакивает цель и останавливается", () => {
    const s = P.createPhysicalEntity({ profileId: "soldier", position: "36UUB0129709498" });
    const target = M.offsetMeters(s.pose, 0, 5);
    const r = P.stepKinematics(s, target, 60, "asphalt");
    assert(r.arrived);
    assertNear(r.movedM, 5, 0.01);
    const r2 = P.stepKinematics(s, target, 60, "asphalt");
    assertNear(r2.movedM, 0, 1e-6);
  });

  test("Силуэт: лёжа < с колена < стоя; dug_in низкий", () => {
    const s = P.createPhysicalEntity({ profileId: "soldier" });
    const h = {};
    for (const p of ["prone", "kneeling", "standing", "dug_in"]) {
      P.setPosture(s, p);
      h[p] = s.silhouette.exposedHeightM;
      assert(s.silhouette.frontalAreaM2 > 0);
    }
    assert(h.prone < h.kneeling && h.kneeling < h.standing, JSON.stringify(h));
    assert(h.dug_in < h.kneeling);
    assertThrows(() => P.setPosture(s, "flying"));
  });

  test("Груз, усталость, обезвоживание, ранение и подъём снижают скорость пехотинца", () => {
    const s = P.createPhysicalEntity({ profileId: "soldier", posture: "standing" });
    const base = P.computeMaxSpeedMps(s, "dirt", 0);
    s.mass = P.computeMass({ ...s.mass, gearMassKg: s.mass.gearMassKg + 30 });
    const heavy = P.computeMaxSpeedMps(s, "dirt", 0);
    assert(heavy < base, `heavy ${heavy} < base ${base}`);
    s.mass = P.computeMass({ bodyMassKg: 80 });
    const tired = P.computeMaxSpeedMps(s, "dirt", 0, { statuses: { fatigue: 85 } });
    const thirsty = P.computeMaxSpeedMps(s, "dirt", 0, { statuses: { dehydration: 60 } });
    const hurt = P.computeMaxSpeedMps(s, "dirt", 0, { woundLevel: "moderate" });
    const uphill = P.computeMaxSpeedMps(s, "dirt", 15);
    const mud = P.computeMaxSpeedMps(s, "mud", 0);
    for (const [name, v] of Object.entries({ tired, thirsty, hurt, uphill, mud })) assert(v < base, `${name} ${v} < ${base}`);
    assertEqual(P.computeMaxSpeedMps(s, "dirt", 0, { woundLevel: "severe" }), 0);
    P.setPosture(s, "prone");
    assert(P.computeMaxSpeedMps(s, "dirt", 0) < base);
  });

  test("Техника быстрее пехоты; бездорожье медленнее дороги; знаки APP-6 техники", () => {
    const soldier = P.createPhysicalEntity({ profileId: "soldier" });
    const foot = P.computeMaxSpeedMps(soldier, "asphalt", 0, { gait: "run" });
    for (const [pid, key, label] of [["bmp2", "ifv", "БМП"], ["btr80", "apc", "БТР"], ["t72b", "mbt", "Танк"], ["d30", "howitzer", "Гаубица (буксируемая)"]]) {
      const v = P.createPhysicalEntity({ profileId: pid, position: "36UUB0129709498" });
      assertEqual(v.mapSymbol.standard, "NATO_APP6_T40", pid);
      assertEqual(v.mapSymbol.symbolKey, key, pid);
      assertEqual(v.mapSymbol.labelRu, label, pid);
      assert(typeof v.mapSymbol.sidcEquipment === "string" && v.mapSymbol.sidcEquipment.length === 20, "sidc");
      assert(v.mapSymbol.geometrySpec && v.mapSymbol.symbolId);
      if (pid !== "d30") {
        const road = P.computeMaxSpeedMps(v, "asphalt", 0);
        const off = P.computeMaxSpeedMps(v, "forest", 0);
        assert(road > foot * 3, `${pid} road ${road} vs foot ${foot}`);
        assert(off < road, `${pid} forest slower`);
        assert(v.dimensions.lengthM > 6);
      }
    }
  });

  test("Масса: сумма компонентов = totalMassKg, carriedLoadKg без массы тела", () => {
    const m = P.computeMass({ bodyMassKg: 80, gearMassKg: 12, weaponAmmoMassKg: 7, medicalMassKg: 0.68, waterFoodMassKg: 2.5 });
    assertNear(m.totalMassKg, 102.18, 1e-9);
    assertNear(m.carriedLoadKg, 22.18, 1e-9);
  });
}

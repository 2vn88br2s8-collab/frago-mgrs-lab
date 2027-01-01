// Тестовые штатные средства старшего начальника; каталог на диске не изменяется.
import { registerHooks } from "node:module";

export const FIXTURE_FIRE = "fixture_hq_fire_a";
export const FIXTURE_FIRE_B = "fixture_hq_fire_b";
export const FIXTURE_RECON = "fixture_hq_recon";
export const OFF_STRUCTURE = "fixture_hq_off_structure";

function unit(id, category, support) {
  return {
    id,
    name: category === "fire" ? "Тестовая бригадная батарея" : "Тестовое бригадное разведывательное подразделение",
    availability: "higherHqSupport",
    grantKey: category,
    allowedSides: ["zsu", "rf"],
    root: { id: id + "_root", role: category },
    support,
  };
}

export const FIXTURE_UNITS = {
  fire: [
    unit(FIXTURE_FIRE, "fire", {
      roundsPerSalvo: 18, radiusM: 160, cepM: 32, suppressionPower: 55, leadTimeTurns: 2,
      impact: { assetId: "howitzer_152", lethalRadiusM: 16, fragRadiusM: 60, lethality: 1.25, suppressionPower: 1.2 },
    }),
    unit(FIXTURE_FIRE_B, "fire", {
      roundsPerSalvo: 40, radiusM: 280, cepM: 58, suppressionPower: 78, leadTimeTurns: 2,
      impact: { assetId: "howitzer_152", lethalRadiusM: 20, fragRadiusM: 70, lethality: 1.3, suppressionPower: 1.3 },
    }),
  ],
  recon: [
    unit(FIXTURE_RECON, "recon", {
      radiusM: 1500, baseDetectProb: 0.8, identifyProb: 0.6, leadTimeTurns: 1, durationTurns: 2,
    }),
  ],
};

export function fixtureHigherHqGrant(side = "zsu") {
  return { [side]: { fire: [FIXTURE_FIRE, FIXTURE_FIRE_B], recon: [FIXTURE_RECON] } };
}

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/data/orbat_catalog.json")) return result;
    const catalog = JSON.parse(String(result.source));
    for (const category of ["fire", "recon"]) {
      const current = catalog.higherHqSupport.categories[category];
      const units = (current?.source ? catalog[current.source]?.units : current?.units) ?? [];
      catalog.higherHqSupport.categories[category] = { units: [...units, ...FIXTURE_UNITS[category]] };
    }
    return { format: "module", source: "export default " + JSON.stringify(catalog) + ";", shortCircuit: true };
  },
});

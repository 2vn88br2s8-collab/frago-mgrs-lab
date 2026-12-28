// Личный состав режима «Полигон»: личности бойцов создаются в начале боя от seed партии.
// Контракт (/workspace/combat-model-plan/plan.md, раздел «Полигон»):
//   createPersonnelGenerator({ seed, side, faction: "zsu", serviceType })
//     → { generateUnitPersonnel({ unitId, role, echelon, count, billets?, weapons?, position }) → soldiers[] }
// Обе стороны Полигона — ЗСУ: личности, звания и снаряжение всегда из справочников ЗСУ,
// поле side бойца равно стороне движка ("zsu" | "rf"), faction = "zsu".
// Модуль не читает /workspace/wargamer-lab: соответствие role/echelon → должности встроено ниже
// (по пресетам ОШС wargamer-lab/data/orbat/presets и шаблонам data/ranks_roles.json).
import { readFileSync } from "node:fs";
import { createRng, hashSeed } from "./rng.js";
import { describePosition, offsetMeters } from "./mgrs.js";
import { createSoldier, setPrimaryWeapon, recomputeSoldierMass, normalizeServiceType, trainingRankGroup } from "./soldier_model.js";

const RANKS = JSON.parse(readFileSync(new URL("../data/ranks_roles.json", import.meta.url), "utf8"));
const SYMBOLS = JSON.parse(readFileSync(new URL("../data/nato_weapon_symbols.json", import.meta.url), "utf8"));

export const PERSONNEL_FACTION = "zsu";
export const ENGINE_SIDES = Object.freeze(["zsu", "rf"]);
const DEFAULT_POSITION = "36UUB0129709498";
const SOLDIER_SPACING_M = 3;

// ---------- роли и эшелоны ----------

export const SANDBOX_ROLES = Object.freeze([
  "mechanized", "infantry", "assault", "ad_hoc_assault", "hq", "staff", "mortar", "recon", "fire_support",
  "antitank", "air_defense", "engineer", "signal", "logistics", "maintenance", "medical",
  "uav", "uav_strike", "uav_recon", "ugv", "armor",
]);
export const SANDBOX_ECHELONS = Object.freeze(["fireteam", "squad", "section", "platoon", "company", "battalion", "task_force"]);

const ROLE_ALIASES = Object.freeze({
  mech: "mechanized", mechanised: "mechanized", motorized: "mechanized",
  inf: "infantry", rifle: "infantry",
  command: "hq", headquarters: "hq", command_post: "hq",
  mortar_crew: "mortar", mortars: "mortar",
  reconnaissance: "recon",
  atgm: "antitank", anti_tank: "antitank", at: "antitank",
  manpads: "air_defense", air_defence: "air_defense", ad: "air_defense",
  engineers: "engineer", sapper: "engineer",
  signals: "signal", communications: "signal",
  supply: "logistics", logistic: "logistics",
  maintenance_platoon: "maintenance", repair: "maintenance",
  med: "medical", medic: "medical",
  tank: "armor", armour: "armor",
  uav_bomber: "uav_strike", fpv: "uav_strike",
});
const ECHELON_ALIASES = Object.freeze({
  team: "fireteam", fire_team: "fireteam", crew: "fireteam",
  detachment: "section",
  battery: "company",
  battalion_tactical_group: "task_force", btg: "task_force",
});

export function normalizeSandboxRole(role) {
  if (role === undefined || role === null || role === "") return "mechanized";
  const r = String(role).toLowerCase().replace(/[\s-]+/g, "_");
  if (SANDBOX_ROLES.includes(r)) return r;
  if (ROLE_ALIASES[r]) return ROLE_ALIASES[r];
  return "mechanized";
}

export function normalizeSandboxEchelon(echelon) {
  if (echelon === undefined || echelon === null || echelon === "") return null;
  const e = String(echelon).toLowerCase().replace(/[\s-]+/g, "_");
  if (SANDBOX_ECHELONS.includes(e)) return e;
  if (ECHELON_ALIASES[e]) return ECHELON_ALIASES[e];
  return null;
}

// ---------- встроенные штатные раскладки (должности из data/ranks_roles.json, сторона ЗСУ) ----------

const MECH_SQUAD = ["squad_leader", "gunner_operator", "driver_mechanic", "senior_rifleman", "rifleman", "machine_gunner", "grenadier", "assistant_grenadier", "rifleman"];
const MECH_SQUAD_SNIPER = [...MECH_SQUAD.slice(0, 8), "sniper"];
const MECH_PLATOON_HQ = ["platoon_leader", "platoon_sergeant", "platoon_medic"];
const RIFLE_SQUAD = ["squad_leader", "senior_rifleman", "rifleman", "rifleman", "machine_gunner", "grenadier", "assistant_grenadier", "sniper"];
const COMPANY_HQ = ["company_leader", "company_sergeant", "platoon_medic", "senior_rifleman", "driver_mechanic", "gunner_operator", "rifleman", "rifleman", "rifleman"];
const BATTALION_HQ = ["company_leader", "company_leader", "platoon_leader", "platoon_leader", "platoon_leader", "platoon_leader", "battalion_sergeant_major", "platoon_medic", "rifleman", "rifleman"];
const STAFF = ["company_leader", "platoon_leader", "platoon_leader", "platoon_leader", "platoon_leader", "platoon_leader", "battalion_sergeant_major"];
const MORTAR_CREW = ["mortar_crew_leader", "mortar_gunner", "mortar_loader", "mortar_ammo_bearer", "mortar_ammo_bearer"];
const RECON_SQUAD = ["recon_squad_leader", "senior_scout", "scout", "scout", "scout_sniper", "scout_machine_gunner", "scout_radiotelephonist"];
const ATGM_SQUAD = ["atgm_squad_leader", "atgm_crew_leader", "atgm_crew", "atgm_assistant", "atgm_crew_leader", "atgm_crew", "atgm_assistant"];
const MANPADS_SQUAD = ["manpads_squad_leader", "manpads_crew", "manpads_assistant", "manpads_crew", "manpads_assistant", "manpads_crew", "manpads_assistant"];
const TANK_CREW = ["vehicle_commander_bmp", "gunner_operator", "driver_mechanic"];
const SUPPORT_SQUAD = ["squad_leader", "senior_rifleman", "rifleman", "rifleman", "driver_mechanic", "rifleman", "rifleman", "rifleman"];
const MEDICAL_SECTION = ["platoon_medic", "platoon_medic", "senior_rifleman", "rifleman", "platoon_medic", "driver_mechanic", "rifleman", "platoon_medic", "rifleman", "rifleman"];
const UAV_TEAM = ["squad_leader", "senior_rifleman", "rifleman", "rifleman"];

const repeat = (arr, n) => Array.from({ length: n }, () => arr).flat();
const MECH_PLATOON = [...MECH_PLATOON_HQ, ...MECH_SQUAD_SNIPER, ...MECH_SQUAD, ...MECH_SQUAD];

/**
 * Раскладка должностей по роли и эшелону. Ключ "role@echelon"; если эшелон не задан или
 * сочетания нет — ключ "role@*" (по типичному эшелону роли в пресетах ОШС).
 * tag: "допущение" — раскладки для ролей без отдельного шаблона в data/ranks_roles.json
 * (поддержка, БпАК, НРК, танковые экипажи) собраны из ближайших существующих должностей ЗСУ.
 */
export const ROLE_ECHELON_BILLETS = Object.freeze({
  "mechanized@fireteam": ["squad_leader", "machine_gunner", "rifleman", "grenadier"],
  "mechanized@squad": MECH_SQUAD_SNIPER,
  "mechanized@section": MECH_SQUAD_SNIPER,
  "mechanized@platoon": MECH_PLATOON,
  "mechanized@company": [...COMPANY_HQ, ...repeat(MECH_PLATOON, 3)],
  "mechanized@battalion": [...BATTALION_HQ, ...repeat([...COMPANY_HQ, ...repeat(MECH_PLATOON, 3)], 3)],
  "mechanized@*": MECH_SQUAD_SNIPER,

  "infantry@*": RIFLE_SQUAD,
  "infantry@platoon": [...MECH_PLATOON_HQ, ...repeat(RIFLE_SQUAD, 3)],
  "assault@*": RIFLE_SQUAD,
  "assault@platoon": [...MECH_PLATOON_HQ, ...repeat(RIFLE_SQUAD, 3)],
  "ad_hoc_assault@*": [...BATTALION_HQ, ...repeat(RIFLE_SQUAD, 3)],

  "hq@*": COMPANY_HQ,
  "hq@section": BATTALION_HQ,
  "hq@battalion": BATTALION_HQ,
  "hq@company": COMPANY_HQ,
  "staff@*": STAFF,

  "mortar@fireteam": MORTAR_CREW,
  "mortar@squad": MORTAR_CREW,
  "mortar@section": [...MORTAR_CREW, ...MORTAR_CREW],
  "mortar@platoon": ["platoon_leader", ...repeat(MORTAR_CREW, 3)],
  "mortar@company": [...COMPANY_HQ, "platoon_leader", ...repeat(MORTAR_CREW, 6)],
  "mortar@*": ["platoon_leader", ...repeat(MORTAR_CREW, 3)],

  "recon@fireteam": ["scout_sniper", "scout"],
  "recon@squad": RECON_SQUAD,
  "recon@section": RECON_SQUAD,
  "recon@platoon": ["platoon_leader", ...repeat(RECON_SQUAD, 3)],
  "recon@*": ["platoon_leader", ...repeat(RECON_SQUAD, 3)],

  "antitank@squad": ATGM_SQUAD,
  "antitank@section": ATGM_SQUAD,
  "antitank@platoon": ["platoon_leader", ...repeat(ATGM_SQUAD, 3)],
  "antitank@*": ["platoon_leader", ...repeat(ATGM_SQUAD, 3)],

  "air_defense@squad": MANPADS_SQUAD,
  "air_defense@section": MANPADS_SQUAD,
  "air_defense@platoon": ["platoon_leader", ...repeat(MANPADS_SQUAD, 3)],
  "air_defense@*": ["platoon_leader", ...repeat(MANPADS_SQUAD, 3)],

  "fire_support@squad": ["squad_leader", "machine_gunner", "rifleman", "grenadier", "assistant_grenadier", "machine_gunner", "rifleman"],
  "fire_support@platoon": ["platoon_leader", "platoon_sergeant", ...repeat(["squad_leader", "machine_gunner", "rifleman", "grenadier", "assistant_grenadier", "machine_gunner", "rifleman"], 3)],
  "fire_support@*": ["platoon_leader", "platoon_sergeant", ...repeat(["squad_leader", "machine_gunner", "rifleman", "grenadier", "assistant_grenadier", "machine_gunner", "rifleman"], 3)],

  "armor@fireteam": TANK_CREW,
  "armor@squad": TANK_CREW,
  // Танковые экипажи — тройки: командир танка, наводчик, механик-водитель.
  "armor@platoon": repeat(TANK_CREW, 3),
  "armor@company": repeat(TANK_CREW, 10),
  "armor@*": TANK_CREW,

  "engineer@*": ["platoon_leader", "platoon_sergeant", ...repeat(SUPPORT_SQUAD, 2)],
  "signal@*": ["platoon_leader", "platoon_sergeant", "scout_radiotelephonist", ...repeat(SUPPORT_SQUAD, 2)],
  "logistics@*": ["platoon_leader", "platoon_sergeant", ...repeat(SUPPORT_SQUAD, 3)],
  "logistics@company": [...COMPANY_HQ, ...repeat(SUPPORT_SQUAD, 6)],
  "maintenance@*": ["platoon_leader", "platoon_sergeant", "driver_mechanic", ...repeat(SUPPORT_SQUAD, 2)],
  "medical@*": MEDICAL_SECTION,

  "uav@*": ["platoon_leader", "platoon_sergeant", ...repeat(UAV_TEAM, 3)],
  "uav_strike@*": ["platoon_leader", "platoon_sergeant", ...repeat(UAV_TEAM, 3)],
  "uav_recon@*": ["squad_leader", "senior_scout", "scout", "scout_radiotelephonist"],
  "ugv@*": ["platoon_leader", "platoon_sergeant", "driver_mechanic", "gunner_operator", ...repeat(UAV_TEAM, 2)],
});

/**
 * Базовая раскладка должностей для роли и эшелона (копия массива).
 * parentEchelon уточняет hq@section: "company" → управление роты; "battalion" / "task_force" → управление батальона.
 */
export function billetsForRoleEchelon(role, echelon, parentEchelon) {
  const r = normalizeSandboxRole(role);
  const e = normalizeSandboxEchelon(echelon);
  const pe = normalizeSandboxEchelon(parentEchelon);
  if (r === "hq" && (e === "section" || e === null) && pe) {
    if (pe === "company") return [...COMPANY_HQ];
    if (pe === "battalion" || pe === "task_force") return [...BATTALION_HQ];
  }
  const exact = e ? ROLE_ECHELON_BILLETS[r + "@" + e] : undefined;
  const base = exact ?? ROLE_ECHELON_BILLETS[r + "@*"] ?? ROLE_ECHELON_BILLETS["mechanized@*"];
  return [...base];
}

const LEADER_BILLETS = new Set([
  "squad_leader", "recon_squad_leader", "atgm_squad_leader", "manpads_squad_leader", "mortar_crew_leader", "atgm_crew_leader",
]);

/**
 * Ровно count должностей: раскладка обрезается или дополняется повторением отделений с командирами
 * (последнее отделение раскладки, начиная с его командира), чтобы крупные подразделения не заполнялись одними рядовыми.
 */
export function fitBillets(base, count, role) {
  if (base.length >= count) return base.slice(0, count);
  const out = [...base];
  const r = normalizeSandboxRole(role);
  let block;
  if (r === "armor") block = [...TANK_CREW];
  else {
    let start = -1;
    for (let i = 0; i < base.length; i++) if (LEADER_BILLETS.has(base[i])) start = i;
    block = start >= 0 ? base.slice(start) : [...base];
  }
  if (!block.length) block = ["rifleman"];
  let i = 0;
  while (out.length < count) out.push(block[i++ % block.length]);
  return out;
}

// ---------- названия должностей из штатных структур Полигона ----------

/**
 * Названия должностей personnel.roles[].title → должность ЗСУ из data/ranks_roles.json.
 * Сопоставление по нормализованному тексту (нижний регистр, без скобок).
 */
export const TITLE_BILLET_RULES = Object.freeze([
  { match: "командир батальйону", billetId: "company_leader" },
  { match: "командир батальона", billetId: "company_leader" },
  { match: "заступники кб", billetId: "platoon_leader" },
  { match: "заступник кб", billetId: "platoon_leader" },
  { match: "заступник командира баталь", billetId: "platoon_leader" },
  { match: "офіцери рао", billetId: "platoon_leader" },
  { match: "офицеры рао", billetId: "platoon_leader" },
  { match: "головний сержант батальйону", billetId: "battalion_sergeant_major" },
  { match: "головний сержант батальону", billetId: "battalion_sergeant_major" },
  { match: "главный сержант батальона", billetId: "battalion_sergeant_major" },
  { match: "начальник штабу", billetId: "company_leader" },
  { match: "начальник штаба", billetId: "company_leader" },
  { match: "офіцери штабу", billetId: "platoon_leader" },
  { match: "офицеры штаба", billetId: "platoon_leader" },
  { match: "штаб-сержант", billetId: "battalion_sergeant_major" },
]);

function normalizeTitle(t) {
  return String(t ?? "").toLowerCase().replace(/[’'`]/g, "").replace(/\s+/g, " ").trim();
}

/** Должность по названию из структуры или null, если название неизвестно. */
export function billetForTitle(title) {
  const t = normalizeTitle(title);
  if (!t) return null;
  for (const rule of TITLE_BILLET_RULES) if (t.includes(rule.match)) return rule.billetId;
  return null;
}

function billetIdOf(b) {
  if (typeof b === "string") return b;
  if (b && typeof b === "object") return b.billetId ?? b.id ?? b.billet ?? null;
  return null;
}

/**
 * Явные должности → [{ billetId|null, title|null, weaponId|null }].
 * Форматы: массив id | массив { billetId, count } | массив { title, count, weaponId } (штатные структуры Полигона)
 * | объект { billetId: count }. Неизвестное название даёт billetId = null (должность берётся из раскладки роли).
 * Неизвестный явный billetId → RangeError.
 */
export function expandBillets(billets) {
  const out = [];
  const checkCount = (n, label) => {
    const c = n === undefined || n === null ? 1 : n;
    if (!Number.isInteger(c) || c < 0) throw new RangeError("Invalid billet count for " + label + ": " + JSON.stringify(n));
    return c;
  };
  const pushId = (id, count) => {
    if (!id || !RANKS.billets[id]) throw new RangeError("Unknown billetId: " + JSON.stringify(id));
    const n = checkCount(count, id);
    for (let i = 0; i < n; i++) out.push({ billetId: id, title: null, weaponId: null });
  };
  const pushEntry = (b) => {
    if (typeof b === "string") { pushId(b); return; }
    if (!b || typeof b !== "object") throw new RangeError("Invalid billet entry: " + JSON.stringify(b));
    const id = billetIdOf(b);
    if (id) {
      const before = out.length;
      pushId(id, b.count);
      for (let i = before; i < out.length; i++) { out[i].title = b.title ?? null; out[i].weaponId = b.weaponId ?? null; }
      return;
    }
    if (b.title !== undefined && b.title !== null) {
      const mapped = billetForTitle(b.title);
      const n = checkCount(b.count, b.title);
      for (let i = 0; i < n; i++) out.push({ billetId: mapped, title: String(b.title), weaponId: b.weaponId ?? null });
      return;
    }
    throw new RangeError("Invalid billet entry: " + JSON.stringify(b));
  };
  if (Array.isArray(billets)) billets.forEach(pushEntry);
  else if (billets && typeof billets === "object") for (const [id, n] of Object.entries(billets)) pushId(id, n);
  else throw new TypeError("billets must be an array or an object");
  return out;
}

// ---------- оружие ----------

/** Вооружение из штатных структур Полигона, которого нет в data/nato_weapon_symbols.json → ближайший личный образец. */
export const WEAPON_ALIASES = Object.freeze({
  rpg7_pg7vl: "rpg7",
  nlaw: "rpg26",
  spg9: "rpg7",
  mk19: "ags17",
  mortar60: "mortar82",
  mortar120: "mortar82",
});
/** Вооружение машин и комплексов, которое не выдаётся бойцу как личное оружие. */
export const NON_PERSONAL_WEAPONS = Object.freeze(["kpvt_145", "2a42", "tank125", "fpv_strike", "uav_recon", "ugv_combat"]);

const WEAPON_PREFERRED_BILLETS = Object.freeze({
  pkm: ["machine_gunner", "scout_machine_gunner"],
  rpk74: ["machine_gunner", "scout_machine_gunner", "senior_rifleman"],
  nsv: ["machine_gunner", "scout_machine_gunner"],
  ags17: ["grenadier", "assistant_grenadier"],
  rpg7: ["grenadier"],
  rpg26: ["grenadier", "assistant_grenadier"],
  javelin: ["grenadier", "atgm_crew"],
  svd: ["sniper", "scout_sniper"],
  mortar82: ["mortar_loader", "mortar_crew", "mortar_gunner"],
  igla: ["manpads_crew"],
  stinger: ["manpads_crew"],
  stugna: ["atgm_crew", "atgm_crew_leader"],
  fagot: ["atgm_crew", "atgm_crew_leader"],
  aks74u: ["driver_mechanic", "gunner_operator", "btr_driver", "vehicle_commander_bmp", "vehicle_commander_btr"],
});

function weaponIdOf(w) {
  if (typeof w === "string") return w;
  if (w && typeof w === "object") return w.weaponId ?? w.id ?? null;
  return null;
}

/** Роли записей вооружения, которые не являются личным оружием бойцов. */
export const NON_PERSONAL_WEAPON_ROLES = Object.freeze(["uav", "ugv"]);
const RIFLE_WEAPONS = new Set(["ak74", "ak74m", "aks74u"]);
const PISTOL_WEAPONS = new Set(["pm_pistol"]);

/**
 * Разворачивает weapons в список личного оружия: [{ weaponId, sourceWeaponId, secondary }].
 * Форматы: массив id | массив { id|weaponId, count, role, requiresEquipment } | объект { weaponId: count }.
 * Пропускаются записи с requiresEquipment (вооружение машины), роли uav / ugv и NON_PERSONAL_WEAPONS.
 * Неизвестные id → RangeError.
 */
export function expandWeapons(weapons) {
  const entries = [];
  if (Array.isArray(weapons)) {
    for (const w of weapons) {
      if (typeof w === "string") entries.push({ id: w, count: 1 });
      else entries.push({ id: weaponIdOf(w), count: w?.count ?? 1, role: w?.role, requiresEquipment: w?.requiresEquipment });
    }
  } else if (weapons && typeof weapons === "object") {
    for (const [id, n] of Object.entries(weapons)) entries.push(typeof n === "object" && n !== null ? { id, count: n.count ?? 1, role: n.role, requiresEquipment: n.requiresEquipment } : { id, count: n });
  } else {
    throw new TypeError("weapons must be an array or an object");
  }
  const out = [];
  for (const e of entries) {
    if (!e.id) throw new RangeError("Invalid weapon entry");
    if (!Number.isInteger(e.count) || e.count < 0) throw new RangeError("Invalid weapon count for " + e.id);
    if (e.requiresEquipment) continue;
    if (typeof e.role === "string" && NON_PERSONAL_WEAPON_ROLES.includes(e.role)) continue;
    if (NON_PERSONAL_WEAPONS.includes(e.id)) continue;
    const mapped = SYMBOLS.weapons[e.id] ? e.id : WEAPON_ALIASES[e.id];
    if (!mapped || !SYMBOLS.weapons[mapped]) throw new RangeError("Unknown weaponId: " + e.id);
    for (let i = 0; i < e.count; i++) out.push({ weaponId: mapped, sourceWeaponId: e.id, secondary: e.role === "secondary" });
  }
  return out;
}

function weaponEntry(weaponId) {
  const w = SYMBOLS.weapons[weaponId];
  return { weaponId, labelRu: w.labelRu, weaponClass: w.weaponClass, massKg: w.massKg, ammoMassKg: w.ammoMassKg };
}

function rankGroupOf(s) { return trainingRankGroup(s); }

function clearSoldierWeapons(s) {
  setPrimaryWeapon(s, null);
  s.equipment.secondaryWeapon = null;
  s.equipment.extraWeapons = [];
  s.assignedWeapons = [];
  recomputeSoldierMassSafe(s);
}
function recomputeSoldierMassSafe(s) {
  try { recomputeSoldierMass(s); } catch { /* масса не критична для распределения */ }
}

function givePrimary(s, w) {
  setPrimaryWeapon(s, w.weaponId);
  s.assignedWeaponId = w.sourceWeaponId;
  s.assignedWeapons.push({ weaponId: w.sourceWeaponId, slot: "primary" });
}
function giveSecondary(s, w) {
  s.equipment.secondaryWeapon = weaponEntry(w.weaponId);
  s.assignedWeapons.push({ weaponId: w.sourceWeaponId, slot: "secondary" });
}
function giveExtra(s, w) {
  s.equipment.extraWeapons.push(weaponEntry(w.weaponId));
  s.assignedWeapons.push({ weaponId: w.sourceWeaponId, slot: "extra" });
}

/**
 * Распределение оружия из структуры. Штатное оружие должности сбрасывается, выдаётся ровно список.
 * 1) специальное оружие — подходящим должностям; 2) автоматы; 3) прочее; пистолет — основное,
 *    только если автоматов и прочего не хватило на всех, иначе дополнительное.
 * Если оружия больше, чем бойцов: остаток идёт дополнительным оружием тем, у кого его нет;
 * если и этих мест нет — в equipment.extraWeapons (ничего не теряется и не дублируется).
 * weaponHints[i] — weaponId из billets[i]: такой боец получает это оружие в первую очередь.
 */
function assignWeapons(soldiers, weapons, weaponHints = []) {
  const list = expandWeapons(weapons);
  if (!list.length || !soldiers.length) return; // только вооружение машин/БпАК → штатное оружие должности остаётся
  for (const s of soldiers) clearSoldierWeapons(s);
  const n = soldiers.length;
  const hasPrimary = soldiers.map(() => false);
  const hasSecondary = soldiers.map(() => false);

  const special = [];
  const rifles = [];
  const pistols = [];
  const hinted = [];
  const hintUsed = new Set();
  // подсказки из billets[].weaponId: резервируем по одному экземпляру на бойца
  weaponHints.forEach((hint, i) => {
    if (!hint || i >= n) return;
    const idx = list.findIndex((w, k) => !hintUsed.has(k) && (w.sourceWeaponId === hint || w.weaponId === hint));
    if (idx < 0) return;
    hintUsed.add(idx);
    hinted.push({ soldier: i, w: list[idx] });
  });
  list.forEach((w, k) => {
    if (hintUsed.has(k)) return;
    if (PISTOL_WEAPONS.has(w.weaponId)) pistols.push(w);
    else if (RIFLE_WEAPONS.has(w.weaponId)) rifles.push(w);
    else special.push(w);
  });

  const freePrimary = () => hasPrimary.findIndex((x) => !x);
  const prefsOf = (w) => WEAPON_PREFERRED_BILLETS[w.weaponId] ?? WEAPON_PREFERRED_BILLETS[WEAPON_ALIASES[w.weaponId]] ?? [];
  const placeSpecial = (w) => {
    const prefs = prefsOf(w);
    for (const b of prefs) {
      const idx = soldiers.findIndex((s, i) => !hasPrimary[i] && s.billetId === b);
      if (idx >= 0) return idx;
    }
    return -1;
  };
  const overflow = [];
  const reserved = new Set(hinted.map((h) => h.soldier));

  // специальные образцы, помеченные в структуре как secondary (например, СВД отделения), при избытке оружия
  // сразу считаются дополнительными: основное место остаётся автомату.
  const secondaryTagged = [];
  const specialPrimary = [];
  for (const w of special) (w.secondary && list.length > n ? secondaryTagged : specialPrimary).push(w);

  for (const w of specialPrimary) {
    let idx = placeSpecial(w);
    if (idx >= 0 && reserved.has(idx)) {
      const prefs = prefsOf(w);
      const alt = soldiers.findIndex((s, i) => !hasPrimary[i] && !reserved.has(i) && prefs.includes(s.billetId));
      if (alt >= 0) idx = alt;
    }
    if (idx < 0) {
      idx = soldiers.findIndex((s, i) => !hasPrimary[i] && !reserved.has(i));
      if (idx < 0) idx = freePrimary();
    }
    if (idx < 0) { overflow.push(w); continue; }
    hasPrimary[idx] = true;
    givePrimary(soldiers[idx], w);
  }
  for (const h of hinted) {
    if (!hasPrimary[h.soldier]) { hasPrimary[h.soldier] = true; givePrimary(soldiers[h.soldier], h.w); }
    else overflow.push(h.w);
  }
  const fillPrimary = (arr) => {
    for (const w of arr) {
      const idx = freePrimary();
      if (idx < 0) { overflow.push(w); continue; }
      hasPrimary[idx] = true;
      givePrimary(soldiers[idx], w);
    }
  };
  // если без пистолетов оружия не хватает на всех, пистолеты становятся основным оружием офицеров и старших сержантов
  const nonPistol = specialPrimary.length + rifles.length + hinted.length;
  const pistolsAsPrimary = [];
  if (pistols.length && nonPistol < n) {
    for (const w of pistols) {
      const idx = soldiers.findIndex((s, i) => !hasPrimary[i] && !reserved.has(i) && ["officer", "senior_nco"].includes(rankGroupOf(s)));
      if (idx < 0) break;
      hasPrimary[idx] = true;
      givePrimary(soldiers[idx], w);
      pistolsAsPrimary.push(w);
    }
  }
  const pistolsLeft = pistols.slice(pistolsAsPrimary.length);
  fillPrimary(rifles);
  // пистолет как основное — только бойцам без оружия; сначала офицеры и старший сержантский состав
  for (const w of pistolsLeft) {
    let idx = soldiers.findIndex((s, i) => !hasPrimary[i] && ["officer", "senior_nco"].includes(rankGroupOf(s)));
    if (idx < 0) idx = freePrimary();
    if (idx < 0) { overflow.push(w); continue; }
    hasPrimary[idx] = true;
    givePrimary(soldiers[idx], w);
  }

  const rest = [...overflow, ...secondaryTagged];
  const leftover = [];
  for (const w of rest) {
    // дополнительное оружие: сначала подходящая должность, затем любой без дополнительного
    const prefs = prefsOf(w);
    let idx = -1;
    for (const b of prefs) {
      idx = soldiers.findIndex((s, i) => !hasSecondary[i] && s.billetId === b);
      if (idx >= 0) break;
    }
    if (idx < 0 && PISTOL_WEAPONS.has(w.weaponId)) {
      idx = soldiers.findIndex((s, i) => !hasSecondary[i] && ["lieutenant", "senior_lieutenant", "captain"].includes(s.rankId));
    }
    if (idx < 0) idx = hasSecondary.findIndex((x) => !x);
    if (idx < 0) { leftover.push(w); continue; }
    hasSecondary[idx] = true;
    giveSecondary(soldiers[idx], w);
  }
  leftover.forEach((w, i) => giveExtra(soldiers[i % n], w));
  for (const s of soldiers) recomputeSoldierMassSafe(s);
}

// ---------- позиции ----------

function isPositionLike(p) {
  if (typeof p === "string") return true;
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  return typeof p.mgrs === "string" || (typeof p.lat === "number" && typeof p.lon === "number")
    || (typeof p.eastingM === "number" && typeof p.northingM === "number") || p.utm !== undefined || p.pose !== undefined || p.position !== undefined;
}

function unwrapPosition(p) {
  if (p && typeof p === "object" && !Array.isArray(p) && p.position !== undefined && p.mgrs === undefined && p.lat === undefined && p.eastingM === undefined && p.utm === undefined && p.pose === undefined) {
    return { pos: p.position, elevationM: p.elevationM };
  }
  return { pos: p, elevationM: p && typeof p === "object" ? p.elevationM : undefined };
}

function formationOffset(i) {
  if (i === 0) return [0, 0];
  const ring = Math.ceil(i / 8);
  const k = (i - 1) % 8;
  const angle = (k / 8) * Math.PI * 2;
  return [Math.cos(angle) * SOLDIER_SPACING_M * ring, Math.sin(angle) * SOLDIER_SPACING_M * ring];
}

function placeSoldier(soldier, described) {
  const pose = soldier.physics.pose;
  pose.utm = { ...described.utm };
  pose.mgrs = described.mgrs;
  pose.lat = described.lat;
  pose.lon = described.lon;
  pose.elevationM = described.elevationM;
}


/**
 * buildBilletSlots({ unitId, role, echelon, count, billets? }) → [{ slotId, billetId }]
 * Штатные места подразделения: slotId = unitId + "#" + (i + 1). Та же раскладка, что у generateUnitPersonnel.
 * Чистая функция: не зависит от seed и не создаёт личностей.
 */
export function buildBilletSlots({ unitId, role, echelon, parentEchelon, count, billets } = {}) {
  if (unitId === undefined || unitId === null || String(unitId) === "") throw new RangeError("unitId is required");
  if (!Number.isInteger(count) || count < 0) throw new RangeError("count must be a non-negative integer, got " + JSON.stringify(count));
  const uid = String(unitId);
  const layout = fitBillets(billetsForRoleEchelon(role, echelon, parentEchelon), count, role);
  let list;
  if (billets !== undefined && billets !== null) {
    const explicit = expandBillets(billets);
    list = [];
    for (let i = 0; i < count; i++) {
      if (i < explicit.length) {
        const e = explicit[i];
        list.push({ billetId: e.billetId ?? layout[i], title: e.title, weaponId: e.weaponId });
      } else {
        list.push({ billetId: layout[i], title: null, weaponId: null });
      }
    }
  } else {
    list = layout.map((billetId) => ({ billetId, title: null, weaponId: null }));
  }
  return list.map((x, i) => ({ slotId: uid + "#" + (i + 1), billetId: x.billetId, ...(x.title ? { title: x.title } : {}), ...(x.weaponId ? { weaponId: x.weaponId } : {}) }));
}

function resolvePosition(position, index) {
  const posList = Array.isArray(position) ? position : null;
  if (posList) for (const p of posList) if (!isPositionLike(p)) throw new TypeError("Unrecognized position format in position[]");
  if (!posList && position !== undefined && position !== null && !isPositionLike(position)) throw new TypeError("Unrecognized position format");
  let anchor;
  let exact = false;
  let elevationM;
  if (posList && posList.length) {
    const u = unwrapPosition(posList[index % posList.length]);
    anchor = u.pos; elevationM = u.elevationM; exact = true;
  } else {
    const u = unwrapPosition(position ?? DEFAULT_POSITION);
    anchor = u.pos ?? DEFAULT_POSITION; elevationM = u.elevationM;
  }
  const base = describePosition(anchor, elevationM ?? (typeof anchor === "object" && anchor ? anchor.elevationM ?? 0 : 0));
  const [dx, dy] = exact ? [0, 0] : formationOffset(index);
  return dx === 0 && dy === 0 ? base : describePosition(offsetMeters(base, dx, dy), base.elevationM);
}

// ---------- генератор ----------

function engineSideOf(side) {
  const s = side ?? "zsu";
  if (!ENGINE_SIDES.includes(s)) throw new RangeError("Unknown side: " + JSON.stringify(side) + " (expected \"zsu\" or \"rf\")");
  return s;
}

/**
 * createPersonnelGenerator({ seed, side, faction = "zsu", serviceType })
 * Один генератор на сторону: общие множества ФИО и позывных на все вызовы generateUnitPersonnel.
 * side — сторона движка ("zsu" | "rf"); faction — только "zsu".
 */
export function createPersonnelGenerator({ seed = 1, side = "zsu", faction = PERSONNEL_FACTION, serviceType, existingSoldiers } = {}) {
  const engineSide = engineSideOf(side);
  if (faction !== PERSONNEL_FACTION) throw new RangeError("Unsupported faction: " + JSON.stringify(faction) + " (Полигон: обе стороны faction \"zsu\")");
  if (serviceType !== undefined && serviceType !== null) normalizeServiceType(serviceType);
  const fixedServiceType = serviceType ?? undefined;

  const usedNames = new Set();
  const usedCallsigns = new Set();
  const usedIds = new Set();
  const unitCalls = new Map();
  let generated = 0;
  // Сохранённые бойцы кампании: их id, ФИО и позывные считаются занятыми.
  if (existingSoldiers !== undefined && existingSoldiers !== null) {
    if (!Array.isArray(existingSoldiers)) throw new TypeError("existingSoldiers must be an array");
    for (const e of existingSoldiers) {
      if (!e || typeof e !== "object") continue;
      if (e.id !== undefined && e.id !== null) usedIds.add(String(e.id));
      if (typeof e.fullName === "string") usedNames.add(e.fullName);
      if (typeof e.callsign === "string") usedCallsigns.add(e.callsign);
    }
  }
  const reservedCount = usedIds.size;

  function generateUnitPersonnel(spec = {}) {
    const { unitId, role, echelon, parentEchelon, count, billets, weapons, position } = spec;
    if (unitId === undefined || unitId === null || String(unitId) === "") throw new RangeError("unitId is required");
    const uid = String(unitId);
    if (!Number.isInteger(count) || count < 0) throw new RangeError("count must be a non-negative integer, got " + JSON.stringify(count));

    const slots = buildBilletSlots({ unitId: uid, role, echelon, parentEchelon, count, billets });
    const billetList = slots.map((x) => x.billetId);

    const callIndex = unitCalls.get(uid) ?? 0;
    unitCalls.set(uid, callIndex + 1);
    const rng = createRng(hashSeed(["poligon", String(seed), engineSide, uid, callIndex].join("|")));

    const soldiers = [];
    for (let i = 0; i < count; i++) {
      let id = uid + "_" + String(i + 1).padStart(3, "0") + (callIndex ? "_r" + (callIndex + 1) : "");
      while (usedIds.has(id)) id += "_x";
      usedIds.add(id);

      const placed = resolvePosition(position, i);

      const soldier = createSoldier({
        side: PERSONNEL_FACTION, // личности, звания и снаряжение всегда ЗСУ
        billetId: billetList[i],
        rng,
        usedNames,
        usedCallsigns,
        position: placed,
        elevationM: placed.elevationM,
        id,
        squadId: uid,
        serviceType: fixedServiceType,
      });
      soldier.side = engineSide;
      soldier.faction = PERSONNEL_FACTION;
      soldier.unitId = uid;
      soldier.slotId = slots[i].slotId;
      if (slots[i].title) soldier.billetTitleRu = slots[i].title;
      soldier.physics.id = "phys_" + id;
      placeSoldier(soldier, placed);
      soldiers.push(soldier);
      generated++;
    }

    const hints = slots.map((x) => x.weaponId ?? null);
    if (weapons !== undefined && weapons !== null) assignWeapons(soldiers, weapons, hints);
    else if (hints.some(Boolean)) assignWeapons(soldiers, hints.filter(Boolean).map((id) => ({ id, count: 1 })), hints);
    else for (const s of soldiers) s.assignedWeapons = s.equipment.primaryWeapon ? [{ weaponId: s.equipment.primaryWeapon.weaponId, slot: "primary" }] : [];
    return soldiers;
  }

  /**
   * generateReplacement({ unitId, slotId, billetId, batch, position }) → soldier
   * Пополнение на штатное место. id = unitId + "_repl_" + batch + "_" + <slot>, детерминирован от seed, unitId, slotId, batch;
   * при совпадении с занятым id добавляется суффикс. ФИО и позывной уникальны среди всех занятых.
   */
  function generateReplacement(spec = {}) {
    const { unitId, slotId, billetId, batch, position } = spec;
    if (unitId === undefined || unitId === null || String(unitId) === "") throw new RangeError("unitId is required");
    if (slotId === undefined || slotId === null || String(slotId) === "") throw new RangeError("slotId is required");
    const uid = String(unitId);
    const sid = String(slotId);
    const billet = billetId ?? "rifleman";
    if (!RANKS.billets[billet]) throw new RangeError("Unknown billetId: " + JSON.stringify(billetId));
    const b = batch ?? 1;
    if (!(typeof b === "number" || typeof b === "string")) throw new RangeError("batch must be a number or string");
    const batchKey = String(b);

    const slotTail = sid.startsWith(uid + "#") ? sid.slice(uid.length + 1) : sid.replace(/[^A-Za-z0-9_-]+/g, "_");
    const batchTail = batchKey.replace(/[^A-Za-z0-9_-]+/g, "_");
    let id = uid + "_repl_" + batchTail + "_" + slotTail.replace(/[^A-Za-z0-9_-]+/g, "_");
    while (usedIds.has(id)) id += "_x";
    usedIds.add(id);

    const rng = createRng(hashSeed(["poligon-replacement", String(seed), engineSide, uid, sid, batchKey].join("|")));
    const placed = resolvePosition(position, 0);
    const soldier = createSoldier({
      side: PERSONNEL_FACTION,
      billetId: billet,
      rng,
      usedNames,
      usedCallsigns,
      position: placed,
      elevationM: placed.elevationM,
      id,
      squadId: uid,
      serviceType: fixedServiceType,
    });
    soldier.side = engineSide;
    soldier.faction = PERSONNEL_FACTION;
    soldier.unitId = uid;
    soldier.slotId = sid;
    soldier.replacement = { batch: b, slotId: sid };
    soldier.physics.id = "phys_" + id;
    placeSoldier(soldier, placed);
    generated++;
    return soldier;
  }

  return {
    seed,
    side: engineSide,
    faction: PERSONNEL_FACTION,
    serviceType: fixedServiceType ?? null,
    generateUnitPersonnel,
    generateReplacement,
    /** Сводка состояния генератора (для отладки и тестов). */
    stats() {
      return { generated, reservedIds: reservedCount, uniqueNames: usedNames.size, uniqueCallsigns: usedCallsigns.size, uniqueIds: usedIds.size };
    },
  };
}

export default createPersonnelGenerator;


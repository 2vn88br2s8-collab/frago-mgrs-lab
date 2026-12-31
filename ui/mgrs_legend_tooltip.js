// ui/mgrs_legend_tooltip.js — Лёгкая легенда условных знаков и активных слоёв через тултип.
// Контракт: LEGEND_TOOLTIP_CONTRACT_VERSION = "1.0.0".
// Десктоп: наведение (pointermove, дебаунс ~180 мс). Мобильный: долгий тап (>= 450 мс, сдвиг <= 10 px).
// Координаты: getUnitAtPoint(x, y, meta) получает координаты ОТНОСИТЕЛЬНО CANVAS (как hitTestSymbols),
// а meta = { clientX, clientY, canvasX, canvasY, pointerType } позволяет при необходимости взять клиентские.

import {
  renderUnitSvg,
  renderVehicleSvg,
  renderSoldierSvg,
  renderActionSvg,
  resolveUnitSymbol,
  resolveEquipmentSymbol,
  resolveWeaponSymbol,
  resolveActionSymbol,
  normalizeAffiliation,
  ECHELON_CODES,
  UNIT_CLASSES,
} from "../src/nato_symbol_renderer.js";

export const LEGEND_TOOLTIP_CONTRACT_VERSION = "1.0.0";

export const DEFAULT_LAYER_BUTTON_SELECTOR =
  "[data-layer-toggle], [data-layer], [data-layer-key], .layer-btn, .mgrs-layer-toggle, .tt-layer-row";

// ---------------------------------------------------------------- утилиты

function isObj(v) {
  return v !== null && typeof v === "object";
}

function finite(v, fallback) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

function clamp(v, lo, hi) {
  if (hi < lo) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeCall(fn, fallback) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------- принадлежность

const AFFILIATION_RU = Object.freeze({
  friendly: "ЗСУ",
  assumed_friendly: "ЗСУ (предположительно)",
  hostile: "РФ",
  suspect: "РФ (предположительно)",
  neutral: "Нейтральные",
  unknown: "Неизвестные",
  pending: "Неизвестные",
});

const AFFILIATION_COLOR = Object.freeze({
  friendly: "#80E0FF",
  assumed_friendly: "#80E0FF",
  hostile: "#FF8080",
  suspect: "#FF8080",
  neutral: "#AAFFAA",
  unknown: "#FFFF80",
  pending: "#FFFF80",
});

function affiliationOf(...sources) {
  for (const s of sources) {
    if (s === undefined || s === null) continue;
    const raw = typeof s === "string" ? s : (isObj(s) ? (s.affiliation ?? s.side) : undefined);
    if (raw === undefined || raw === null || raw === "") continue;
    const norm = safeCall(() => normalizeAffiliation(raw), null);
    if (norm) return norm;
  }
  return "unknown";
}

// ---------------------------------------------------------------- справочники на русском

const ECHELON_ALIASES = Object.freeze({
  fireteam: "team", fire_team: "team", crew: "crew",
  відділення: "squad", отделение: "squad",
  взвод: "platoon", рота: "company", батарея: "company", battery: "company",
  батальон: "battalion", дивизион: "battalion", полк: "regiment", бригада: "brigade",
});

const ECHELON_FALLBACK_RU = Object.freeze({
  team: "Расчёт / экипаж", crew: "Расчёт / экипаж", squad: "Отделение", section: "Секция",
  platoon: "Взвод", company: "Рота / батарея", battalion: "Батальон / дивизион",
  regiment: "Полк", brigade: "Бригада",
});

function echelonKeyOf(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const v = String(raw).trim().toLowerCase();
  if (ECHELON_CODES && Object.prototype.hasOwnProperty.call(ECHELON_CODES, v)) return v;
  if (ECHELON_ALIASES[v]) return ECHELON_ALIASES[v];
  for (const [k, e] of Object.entries(ECHELON_CODES || {})) if (e && e.code === v) return k;
  return null;
}

function echelonLabelOf(key) {
  if (!key) return null;
  const e = ECHELON_CODES ? ECHELON_CODES[key] : null;
  return (e && e.labelRu) || ECHELON_FALLBACK_RU[key] || null;
}

function soldiersOf(unit) {
  if (!isObj(unit)) return [];
  for (const k of ["soldiers", "personnel", "roster", "members"]) {
    if (Array.isArray(unit[k])) return unit[k];
  }
  return [];
}

function inferEchelon(unit) {
  const direct = echelonKeyOf(unit.echelon ?? unit.echelonLevel ?? unit.level);
  if (direct) return direct;
  // Сначала собственное имя подразделения (например, «1-е отделение»), затем id и шаблон.
  const texts = [
    ((unit.shortName || "") + " " + (unit.name || "")).toLowerCase(),
    ((unit.id || "") + " " + (unit.templateId || "")).toLowerCase(),
  ];
  for (const text of texts) {
    if (/бригад|brigade/.test(text)) return "brigade";
    if (/полк|regiment/.test(text)) return "regiment";
    if (/баталь|bn|battalion/.test(text)) return "battalion";
    if (/рот|company|\bco\b/.test(text)) return "company";
    if (/взвод|взв|platoon|\bplt\b/.test(text)) return "platoon";
    if (/отд|відд|squad|\bsq\d|\bsq\b|груп/.test(text)) return "squad";
  }
  const count = soldiersOf(unit).length;
  if (count > 14 && count <= 45) return "platoon";
  return "squad";
}

const UNIT_CLASS_ALIASES = Object.freeze({
  mech: "mechanized", mechanized_infantry: "mechanized", motorized: "mechanized",
  armour: "armor", tank: "armor", tanks: "armor", arty: "artillery",
  sp_artillery: "self_propelled_artillery", recon: "reconnaissance",
  antitank: "atgm", anti_tank: "atgm", airdefense: "air_defense", airdefence: "air_defense", sam: "air_defense",
  truck: "logistics", supply: "logistics", transport: "logistics",
});

const UNIT_CLASS_FALLBACK_RU = Object.freeze({
  infantry: "Пехота", mechanized: "Механизированная пехота", armor: "Танковое подразделение",
  artillery: "Артиллерия", self_propelled_artillery: "Самоходная артиллерия", mortar: "Миномётное подразделение",
  reconnaissance: "Разведка", atgm: "Противотанковое подразделение (ПТРК)", air_defense: "Противовоздушная оборона",
  logistics: "Тыл / транспорт (грузовики)",
});

function unitClassKeyOf(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const v = raw.trim().toLowerCase();
  if (UNIT_CLASSES && Object.prototype.hasOwnProperty.call(UNIT_CLASSES, v)) return v;
  if (UNIT_CLASS_ALIASES[v]) return UNIT_CLASS_ALIASES[v];
  return null;
}

function inferUnitClass(unit) {
  for (const c of [unit.unitClass, unit.unitType, unit.branch, unit.symbolKey]) {
    const k = unitClassKeyOf(c);
    if (k) return k;
  }
  const text = ((unit.templateId || "") + " " + (unit.name || "") + " " + (unit.shortName || "")).toLowerCase();
  if (/танк|armor|tank/.test(text)) return "armor";
  if (/мех|mech|бмп|бтр/.test(text)) return "mechanized";
  if (/арт|гауб|artillery|howitzer/.test(text)) return "artillery";
  if (/мін|мин|mortar/.test(text)) return "mortar";
  if (/розв|разв|recon/.test(text)) return "reconnaissance";
  if (/птрк|atgm|протитанк/.test(text)) return "atgm";
  if (/ппо|пво|air_defense/.test(text)) return "air_defense";
  if (/логіст|логист|пост|logistics|supply/.test(text)) return "logistics";
  return "infantry";
}

function unitClassLabel(key) {
  if (UNIT_CLASS_FALLBACK_RU[key]) return UNIT_CLASS_FALLBACK_RU[key];
  const c = UNIT_CLASSES ? UNIT_CLASSES[key] : null;
  return (c && c.labelRu) || "Подразделение";
}

const MOBILITY_RU = Object.freeze({
  "00": null,
  "31": "колёсная (ограниченной проходимости)",
  "32": "колёсная повышенной проходимости",
  "33": "гусеничная",
  "34": "колёсно-гусеничная",
  "35": "буксируемая",
  "36": "железнодорожная",
  "37": "вьючная",
  none: null,
  foot: "пешая (пехота)",
  dismounted: "пешая (пехота)",
  wheeled: "колёсная",
  wheeled_limited: "колёсная (ограниченной проходимости)",
  wheeled_cross_country: "колёсная повышенной проходимости",
  tracked: "гусеничная",
  wheeled_and_tracked: "колёсно-гусеничная",
  towed: "буксируемая",
  rail: "железнодорожная",
  pack_animals: "вьючная",
});

const UNIT_CLASS_MOBILITY_RU = Object.freeze({
  infantry: "пешая (пехота)",
  mechanized: "гусеничная / колёсная (на БМП, БТР)",
  armor: "гусеничная",
  artillery: "буксируемая",
  self_propelled_artillery: "гусеничная",
  mortar: "пешая / переносная",
  reconnaissance: "пешая / на технике",
  atgm: "пешая / на технике",
  air_defense: "на технике",
  logistics: "колёсная",
});

function mobilityLabelFromCode(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const k = String(raw).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(MOBILITY_RU, k) ? MOBILITY_RU[k] : null;
}

const ACTION_ALIASES = Object.freeze({
  assault: "attack", advance: "attack", abf: "attack_by_fire", fire_attack: "attack_by_fire",
  sbf: "support_by_fire", fire_support: "support_by_fire", screen: "recon", observe: "recon",
  retain: "defend", hold: "defend", retreat: "withdraw", move: "move_route", route: "move_route",
});

const ACTION_INFO = Object.freeze({
  attack_by_fire: { label: "Атака огнём", text: "поражение противника огнём с занимаемой позиции, без сближения." },
  support_by_fire: { label: "Поддержка огнём", text: "огневая поддержка манёвра соседнего подразделения с огневой позиции." },
  ambush: { label: "Засада", text: "скрытное расположение и внезапное огневое поражение противника в секторе засады." },
  attack: { label: "Наступление / штурм", text: "сближение с противником и овладение объектом или рубежом." },
  defend: { label: "Оборона / удержание", text: "удержание занимаемой позиции и отражение атак противника." },
  block: { label: "Блокирование", text: "воспрещение продвижения противника по направлению или через район." },
  suppress: { label: "Подавление / нейтрализация", text: "огонь, лишающий противника возможности вести эффективные действия." },
  recon: { label: "Разведка / наблюдение", text: "добывание сведений о противнике и местности, наблюдение в секторе." },
  withdraw: { label: "Отход", text: "организованный выход из боя и перемещение на новый рубеж." },
  move_route: { label: "Маршрут движения", text: "перемещение подразделения по заданному маршруту." },
});

function actionKeyOf(raw) {
  let v = raw;
  if (isObj(v)) v = v.actionKey ?? v.action ?? v.task ?? v.type ?? v.id;
  if (typeof v !== "string" || !v.trim()) return null;
  const k = v.trim().toLowerCase();
  const alias = ACTION_ALIASES[k] ?? k;
  return Object.prototype.hasOwnProperty.call(ACTION_INFO, alias) ? alias : null;
}

function rawActionOf(src) {
  if (!isObj(src)) return null;
  return src.tacticalAction ?? src.action ?? src.orderAction ?? src.actionKey ?? null;
}

// ---------------------------------------------------------------- определение вида объекта

function isHitWrapper(input) {
  return isObj(input) && isObj(input.unit) && ("distPx" in input || "soldier" in input || "soldierId" in input || "screenX" in input);
}

function looksLikeSoldier(o) {
  if (!isObj(o)) return false;
  if (o.kind === "soldier") return true;
  if (o.unitClass || o.echelon || Array.isArray(o.soldiers) || o.vehicleClass || o.equipmentClass) return false;
  return Boolean(o.billetId || o.equipment || o.statuses || o.currentWeapon || o.weaponId || o.squadId);
}

function looksLikeVehicle(o) {
  if (!isObj(o)) return false;
  if (o.kind === "vehicle" || o.kind === "equipment" || o.isVehicle === true) return true;
  if (o.unitClass || o.echelon) return false;
  if (o.vehicleClass || o.equipmentClass) return true;
  if (typeof o.profileId === "string" && o.profileId !== "soldier" && o.profileId !== "infantry") return true;
  return false;
}

function weaponKeyOf(s) {
  if (!isObj(s)) return null;
  const pick = (v) => (typeof v === "string" && v ? v : (isObj(v) && typeof v.weaponId === "string" ? v.weaponId : null));
  return pick(s.currentWeapon) ?? pick(s.weaponId)
    ?? (isObj(s.equipment) ? (pick(s.equipment.currentWeapon) ?? pick(s.equipment.primaryWeapon)) : null)
    ?? pick(s.primaryWeapon)
    ?? (isObj(s.mapSymbol) ? pick(s.mapSymbol.weaponId) : null)
    ?? (typeof s.weaponClass === "string" ? s.weaponClass : null);
}

function woundLabelOf(s) {
  if (!isObj(s)) return null;
  if (s.alive === false || s.statuses?.casualtyStatus === "dead") return "погиб";
  const w = s.medical?.worstWound ?? s.woundLevel ?? s.wound ?? s.statuses?.woundLevel;
  if (!w || w === "none" || w === "healthy") return null;
  const low = String(w).toLowerCase();
  if (/critical|fatal|severe|heavy/.test(low)) return "тяжёлое ранение";
  if (/moderate|medium/.test(low)) return "ранение средней тяжести";
  return "лёгкое ранение";
}

function isMedic(s) {
  if (!isObj(s)) return false;
  if (s.isPlatoonMedic === true || s.isMedic === true || s.medic === true) return true;
  const role = ((s.billetId || "") + " " + (s.role || "")).toLowerCase();
  return /medic|санінстр|санинстр|медик|cls/.test(role);
}

function unknownDescription() {
  return {
    kind: "unknown",
    svg: "",
    actionSvg: null,
    affiliation: "unknown",
    affiliationLabel: "Неизвестные",
    affiliationColor: AFFILIATION_COLOR.unknown,
    typeLabel: "Неизвестный объект",
    echelonLabel: null,
    mobilityLabel: null,
    action: null,
    actionLabel: null,
    actionDescription: null,
    title: "Неизвестный объект",
    summary: "Условный знак не распознан: нет данных об объекте.",
    meaning: "Условный знак не распознан: нет данных об объекте.",
    details: [],
    lines: [],
  };
}

/**
 * Компактная справка на русском по условному знаку подразделения, техники или отдельного бойца.
 * Принимает объект юнита либо результат hitTestSymbols вида { unit, soldier? }.
 * Не выбрасывает исключений: при неполных данных возвращает безопасное описание.
 */
export function describeUnitSymbol(input, opts = {}) {
  try {
    return describeUnitSymbolUnsafe(input, opts || {});
  } catch {
    return unknownDescription();
  }
}

function describeUnitSymbolUnsafe(input, opts) {
  if (input === undefined || input === null) return unknownDescription();
  let parent = null;
  let target = input;
  let soldier = null;
  if (isHitWrapper(input)) {
    parent = input.unit;
    if (isObj(input.soldier)) soldier = input.soldier;
    target = soldier ?? parent;
  } else if (typeof input === "string") {
    // Строковая ссылка: класс подразделения, техники или оружия.
    if (unitClassKeyOf(input)) target = { unitClass: input, side: opts.side ?? opts.affiliation };
    else if (safeCall(() => resolveEquipmentSymbol(input), null)) target = { equipmentClass: input, kind: "equipment", side: opts.side ?? opts.affiliation };
    else if (safeCall(() => resolveWeaponSymbol(input), null)) target = { weaponId: input, kind: "soldier", side: opts.side ?? opts.affiliation };
    else return unknownDescription();
  } else if (!isObj(input)) {
    return unknownDescription();
  }

  const size = Math.max(16, Math.round(finite(opts.size, 48)));
  let kind;
  if (soldier || looksLikeSoldier(target)) kind = "soldier";
  else if (looksLikeVehicle(target)) kind = "vehicle";
  else kind = "unit";

  const affSource = parent ?? null;
  const affiliation = affiliationOf(target, affSource, opts.affiliation ?? opts.side);
  // «Полигон»: вторая сторона ЗСУ (faction "zsu", оттенок dark_blue) подписывается как ЗСУ.
  const toneSource = parent ?? target;
  const zsuSecondSide = (toneSource && (toneSource.symbolTone === "dark_blue" || (toneSource.side === "rf" && toneSource.faction === "zsu")))
    || (target && (target.symbolTone === "dark_blue" || (target.side === "rf" && target.faction === "zsu")));
  const affiliationLabel = zsuSecondSide && (affiliation === "hostile" || affiliation === "suspect")
    ? (affiliation === "suspect" ? "ЗСУ (тёмно-синие, предположительно)" : "ЗСУ (тёмно-синие)")
    : (AFFILIATION_RU[affiliation] || "Неизвестные");
  const side = affiliation === "hostile" || affiliation === "suspect" ? "rf" : "zsu";

  const legendTone = zsuSecondSide ? "dark_blue" : null;
  let svg = "";
  let typeLabel = "";
  let echelonLabel = null;
  let mobilityLabel = null;
  let symbolId = null;
  let sidc = null;
  const extra = [];

  if (kind === "soldier") {
    const weaponRef = weaponKeyOf(target) ? target : "ak74";
    const sym = safeCall(() => resolveWeaponSymbol(weaponRef, { affiliation }), null)
      ?? safeCall(() => resolveWeaponSymbol("ak74", { affiliation }), null);
    svg = safeCall(() => renderSoldierSvg(weaponRef, { affiliation, size, halo: true, symbolTone: legendTone }), "");
    typeLabel = sym ? sym.labelRu : "Боец";
    symbolId = sym ? sym.symbolId : null;
    sidc = sym ? sym.sidc : null;
    echelonLabel = "Отдельный боец";
    mobilityLabel = "пеший";
    const wound = woundLabelOf(target);
    if (wound) extra.push("Состояние: " + wound);
    if (isMedic(target)) extra.push("Санинструктор (медик)");
    if (parent) {
      const pEch = echelonLabelOf(inferEchelon(parent));
      extra.push("В составе: " + (parent.shortName || parent.name || pEch || "подразделение") + " (часть ОШС)");
    }
  } else if (kind === "vehicle") {
    const sym = safeCall(() => resolveEquipmentSymbol(target, { affiliation }), null);
    svg = safeCall(() => renderVehicleSvg(target, { affiliation, size, halo: true, symbolTone: legendTone }), "");
    if (!sym) {
      svg = safeCall(() => renderVehicleSvg("ifv", { affiliation, size, halo: true, symbolTone: legendTone }), svg);
    }
    typeLabel = sym ? sym.labelRu : "Техника / вооружение";
    symbolId = sym ? sym.symbolId : null;
    sidc = sym ? sym.sidc : null;
    mobilityLabel = mobilityLabelFromCode(target.mobility ?? target.mobilityCode)
      ?? (sym ? mobilityLabelFromCode(sym.mobilityCode) : null);
    if (sym && sym.equipmentClass === "trench") mobilityLabel = "стационарный (фортификация)";
  } else {
    const unitClass = inferUnitClass(target);
    const echelon = inferEchelon(target);
    const hq = Boolean(target.hq || target.isHq);
    const sym = safeCall(() => resolveUnitSymbol({ unitClass, echelon, hq }, { affiliation }), null);
    svg = safeCall(() => renderUnitSvg({ unitClass, echelon, hq }, { affiliation, size, echelon, hq, halo: true, symbolTone: legendTone }), "");
    if (!svg) svg = safeCall(() => renderUnitSvg("infantry", { affiliation, size, echelon: "squad", halo: true, symbolTone: legendTone }), "");
    typeLabel = unitClassLabel(unitClass) || (sym ? sym.labelRu : "Подразделение");
    symbolId = sym ? sym.symbolId : null;
    sidc = sym ? sym.sidc : null;
    echelonLabel = echelonLabelOf(echelon);
    if (hq && echelonLabel) echelonLabel += " (штаб)";
    mobilityLabel = mobilityLabelFromCode(target.mobility ?? target.mobilityCode)
      ?? UNIT_CLASS_MOBILITY_RU[unitClass] ?? null;
    const n = soldiersOf(target).length;
    if (n > 0) extra.push("Личный состав: " + n + " чел. (бойцы — часть подразделения)");
  }

  // Тактическое действие: у бойца берётся действие его родительского подразделения.
  const actionSource = parent ?? target;
  const rawAction = rawActionOf(actionSource) ?? (parent ? rawActionOf(target) : null) ?? opts.tacticalAction ?? null;
  const actionKey = actionKeyOf(rawAction);
  let actionSvg = null;
  let actionLabel = null;
  let actionDescription = null;
  if (actionKey) {
    const info = ACTION_INFO[actionKey];
    const resolved = safeCall(() => resolveActionSymbol(actionKey, { affiliation }), null);
    actionLabel = info.label || (resolved && resolved.labelRu) || actionKey;
    actionDescription = info.text;
    actionSvg = safeCall(() => renderActionSvg(actionKey, { affiliation, size, halo: true }), null);
  } else if (typeof rawAction === "string" && rawAction.trim()) {
    actionLabel = rawAction.trim();
    actionDescription = "тактическое действие без отдельного условного знака.";
  }

  const kindRu = kind === "soldier" ? "боец" : kind === "vehicle" ? "техника / вооружение" : "подразделение";
  const titleParts = [affiliationLabel, typeLabel];
  if (kind === "unit" && echelonLabel) titleParts.push(echelonLabel.toLowerCase());
  const title = titleParts.join(" · ");

  const details = [];
  details.push("Принадлежность: " + affiliationLabel);
  details.push("Тип: " + typeLabel + " (" + kindRu + ")");
  if (echelonLabel) details.push((kind === "soldier" ? "Уровень: " : "Эшелон: ") + echelonLabel);
  if (mobilityLabel) details.push("Подвижность: " + mobilityLabel);
  if (actionLabel) details.push("Действие: " + actionLabel + (actionDescription ? " — " + actionDescription : ""));
  for (const e of extra) details.push(e);

  let summary = affiliationLabel + ": " + typeLabel;
  if (kind === "unit" && echelonLabel) summary += ", " + echelonLabel.toLowerCase();
  if (kind === "soldier") summary += " (отдельный боец, знак по оружию в руках)";
  if (mobilityLabel) summary += "; подвижность — " + mobilityLabel;
  summary += ".";
  if (actionLabel) summary += " Тактическое действие: " + actionLabel + (actionDescription ? " — " + actionDescription : "");

  return {
    kind,
    svg,
    actionSvg,
    affiliation,
    affiliationLabel,
    affiliationColor: AFFILIATION_COLOR[affiliation] || AFFILIATION_COLOR.unknown,
    side,
    typeLabel,
    echelonLabel,
    mobilityLabel,
    action: actionKey,
    actionLabel,
    actionDescription,
    symbolId,
    sidc,
    parentUnitId: parent ? (parent.id ?? null) : null,
    title,
    summary,
    meaning: summary,
    details,
    lines: details,
  };
}

// ---------------------------------------------------------------- активные слои

const LAYER_DEFS = Object.freeze([
  {
    key: "topo",
    aliases: ["topo", "basemap", "baseLayer", "base", "opentopomap", "openTopoMap", "osm", "tiles", "topoMap"],
    label: "Топоподложка OpenTopoMap / OSM",
    shortLabel: "Топо",
    description: "Двумерная топографическая подложка OpenTopoMap / OSM.",
    badgeColor: "#9aa7b5",
  },
  {
    key: "mgrsGrid",
    aliases: ["mgrsGrid", "grid", "mgrs", "mgrs_grid", "coordinateGrid"],
    label: "Координатная сетка MGRS",
    shortLabel: "MGRS",
    description: "Метровая координатная сетка MGRS с подписями квадратов.",
    badgeColor: "#38bdf8",
  },
  {
    key: "soil",
    aliases: ["soil", "soils", "terrain", "trafficability", "passability", "ground"],
    label: "Грунты и проходимость",
    shortLabel: "Грунты",
    description: "Типы грунтов и проходимость местности для пеших и техники.",
    badgeColor: "#c2a36b",
  },
  {
    key: "units",
    aliases: ["units", "symbols", "unitSymbols", "app6"],
    label: "Тактические знаки",
    shortLabel: "Знаки",
    description: "Условные знаки подразделений, техники и отдельных бойцов.",
    badgeColor: "#80E0FF",
  },
  {
    key: "los",
    aliases: ["los", "lineOfSight", "line_of_sight", "visibility"],
    label: "Линия видимости (LOS)",
    shortLabel: "LOS",
    description: "Физический луч прямой видимости с учётом рельефа и препятствий.",
    badgeColor: "#f5b942",
  },
  {
    key: "routes",
    aliases: ["routes", "routeArrows", "movementRoutes", "route", "paths"],
    label: "Маршруты движения со стрелками",
    shortLabel: "Маршруты",
    description: "Непрерывные маршруты движения со стрелками направления.",
    badgeColor: "#3ecf8e",
  },
  {
    key: "contours",
    aliases: ["contours", "contour", "elevation", "relief"],
    label: "Горизонтали рельефа",
    shortLabel: "Рельеф",
    description: "Линии равных высот (горизонтали) рельефа местности.",
    badgeColor: "#b08968",
  },
]);

function isActiveFlag(v) {
  if (v === true) return true;
  if (typeof v === "number") return v !== 0 && Number.isFinite(v);
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "true" || s === "on" || s === "1" || s === "yes";
  }
  if (isObj(v)) {
    if ("enabled" in v) return isActiveFlag(v.enabled);
    if ("visible" in v) return isActiveFlag(v.visible);
    if ("active" in v) return isActiveFlag(v.active);
    if ("on" in v) return isActiveFlag(v.on);
  }
  return false;
}

/**
 * Компактные записи только для активных сейчас слоёв карты.
 * Поддерживает имена флагов приложения (topo, mgrsGrid, soil, units, routes, los) и распространённые псевдонимы.
 */
export function describeActiveLayers(layerFlags) {
  const out = [];
  if (layerFlags === undefined || layerFlags === null) return out;
  let flags = layerFlags;
  if (Array.isArray(layerFlags)) {
    flags = {};
    for (const k of layerFlags) if (typeof k === "string") flags[k] = true;
  } else if (typeof layerFlags === "function") {
    flags = safeCall(() => layerFlags(), null);
  }
  if (!isObj(flags)) return out;
  if (isObj(flags.layers) && !Array.isArray(flags.layers)) flags = { ...flags, ...flags.layers };
  const lower = new Map();
  for (const [k, v] of Object.entries(flags)) lower.set(String(k).toLowerCase(), v);
  const known = new Set();
  for (const def of LAYER_DEFS) {
    let active = false;
    for (const a of def.aliases) {
      known.add(a.toLowerCase());
      const v = lower.get(a.toLowerCase());
      if (v !== undefined && isActiveFlag(v)) active = true;
    }
    if (active) {
      out.push({
        key: def.key,
        label: def.label,
        shortLabel: def.shortLabel,
        description: def.description,
        badgeColor: def.badgeColor,
        active: true,
      });
    }
  }
  // Неизвестные активные слои — показываем как есть, чтобы не терять информацию.
  for (const [k, v] of Object.entries(flags)) {
    if (k === "layers") continue;
    if (known.has(String(k).toLowerCase())) continue;
    if (!isActiveFlag(v)) continue;
    out.push({
      key: k,
      label: "Слой: " + k,
      shortLabel: k,
      description: "Дополнительный активный слой карты.",
      badgeColor: "#9aa7b5",
      active: true,
    });
  }
  return out;
}

// ---------------------------------------------------------------- позиционирование

/**
 * Детерминированно размещает тултип рядом с точкой (anchorX, anchorY), строго внутри вьюпорта.
 * Возвращает { left, top, width, height, maxWidth, placement, overflowX }.
 */
export function computeTooltipPosition(params = {}) {
  const p = isObj(params) ? params : {};
  const vw = Math.max(0, finite(p.viewportWidth, 0));
  const vh = Math.max(0, finite(p.viewportHeight, 0));
  const margin = Math.max(0, finite(p.margin, 8));
  const offset = Math.max(0, finite(p.offset, 12));
  const ax = finite(p.anchorX, 0);
  const ay = finite(p.anchorY, 0);
  const maxWidth = Math.max(0, vw - 2 * margin);
  const maxHeight = Math.max(0, vh - 2 * margin);
  const width = Math.min(Math.max(0, finite(p.tooltipWidth, 0)), maxWidth);
  const height = Math.min(Math.max(0, finite(p.tooltipHeight, 0)), maxHeight);

  let placement = "below-right";
  let left = ax + offset;
  let top = ay + offset;
  if (left + width > vw - margin) {
    left = ax - offset - width;
    placement = "below-left";
  }
  if (top + height > vh - margin) {
    top = ay - offset - height;
    placement = placement.replace("below", "above");
  }
  left = clamp(left, margin, vw - margin - width);
  top = clamp(top, margin, vh - margin - height);
  left = Math.round(left * 100) / 100;
  top = Math.round(top * 100) / 100;
  const overflowX = Math.max(0, -left) + Math.max(0, left + width - vw);
  const overflowY = Math.max(0, -top) + Math.max(0, top + height - vh);
  return { left, top, width, height, maxWidth, maxHeight, placement, overflowX, overflowY };
}

// ---------------------------------------------------------------- DOM-тултип

const TOOLTIP_STYLE = [
  "position:fixed",
  "left:0",
  "top:0",
  "z-index:10000",
  "display:none",
  "box-sizing:border-box",
  "max-width:calc(100vw - 16px)",
  "min-width:0",
  "padding:8px 10px",
  "border-radius:8px",
  "border:1px solid #3a4656",
  "background:rgba(18,22,28,0.96)",
  "color:#e6edf3",
  "font:12px/1.35 system-ui,-apple-system,Segoe UI,Roboto,sans-serif",
  "box-shadow:0 6px 18px rgba(0,0,0,0.45)",
  "pointer-events:none",
  "overflow:hidden",
  "overflow-wrap:anywhere",
].join(";");

function renderUnitHtml(d) {
  const icons = [];
  if (d.svg) icons.push('<span class="mgrs-legend-icon" style="display:inline-flex;width:48px;height:48px;flex:0 0 auto">' + d.svg + "</span>");
  if (d.actionSvg) icons.push('<span class="mgrs-legend-icon mgrs-legend-action" style="display:inline-flex;width:48px;height:48px;flex:0 0 auto">' + d.actionSvg + "</span>");
  const lines = (d.details || []).map((l) => '<div class="mgrs-legend-line" style="color:#c9d3de">' + escapeHtml(l) + "</div>").join("");
  return '<div class="mgrs-legend-head" style="display:flex;gap:8px;align-items:center">'
    + (icons.length ? '<span style="display:inline-flex;gap:4px;align-items:center">' + icons.join("") + "</span>" : "")
    + '<span style="min-width:0"><span class="mgrs-legend-title" style="display:block;font-weight:600;color:' + escapeHtml(d.affiliationColor) + '">'
    + escapeHtml(d.title) + "</span>"
    + '<span class="mgrs-legend-summary" style="display:block;color:#9aa7b5">' + escapeHtml(d.summary) + "</span></span></div>"
    + (lines ? '<div class="mgrs-legend-details" style="margin-top:6px">' + lines + "</div>" : "");
}

function renderLayersHtml(items) {
  const head = '<div class="mgrs-legend-title" style="font-weight:600;color:#e6edf3;margin-bottom:4px">Активные слои карты</div>';
  if (!items.length) {
    return head + '<div style="color:#9aa7b5">Нет активных слоёв</div>';
  }
  const chips = items.map((it) => '<span class="mgrs-legend-chip" data-layer="' + escapeHtml(it.key) + '" title="' + escapeHtml(it.description)
    + '" style="display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border-radius:999px;border:1px solid #2a3340;background:#1c232d;white-space:nowrap">'
    + '<span aria-hidden="true" style="width:8px;height:8px;border-radius:50%;background:' + escapeHtml(it.badgeColor) + ';display:inline-block"></span>'
    + escapeHtml(it.label) + "</span>").join("");
  const desc = items.map((it) => '<div class="mgrs-legend-line" style="color:#9aa7b5">' + escapeHtml(it.shortLabel) + " — " + escapeHtml(it.description) + "</div>").join("");
  return head + '<div class="mgrs-legend-chips" style="display:flex;flex-wrap:wrap;gap:4px">' + chips + "</div>"
    + '<div style="margin-top:6px">' + desc + "</div>";
}

function getDoc(root, canvas) {
  if (root && root.ownerDocument) return root.ownerDocument;
  if (root && root.nodeType === 9) return root;
  if (canvas && canvas.ownerDocument) return canvas.ownerDocument;
  return typeof document !== "undefined" ? document : null;
}

function getWin(doc) {
  if (doc && doc.defaultView) return doc.defaultView;
  return typeof window !== "undefined" ? window : null;
}

function viewportSize(win, doc) {
  const w = finite(win && win.innerWidth, finite(doc && doc.documentElement && doc.documentElement.clientWidth, 390));
  const h = finite(win && win.innerHeight, finite(doc && doc.documentElement && doc.documentElement.clientHeight, 844));
  return { width: w, height: h };
}

function normalizeHit(hit) {
  if (!hit) return null;
  if (Array.isArray(hit)) return hit.length ? normalizeHit(hit[0]) : null;
  if (isObj(hit)) return hit;
  if (typeof hit === "string") return hit;
  return null;
}

/**
 * Создаёт лёгкий тёмный тактический тултип-легенду.
 * getUnitAtPoint(canvasX, canvasY, meta) — координаты относительно canvas (как у hitTestSymbols);
 * meta.clientX / meta.clientY — клиентские координаты.
 */
export function createLegendTooltip(options = {}) {
  const o = isObj(options) ? options : {};
  const canvas = o.canvas ?? null;
  const doc = getDoc(o.root ?? null, canvas);
  const root = o.root ?? (doc ? doc.body : null);
  const win = getWin(doc);
  const getUnitAtPoint = typeof o.getUnitAtPoint === "function" ? o.getUnitAtPoint : null;
  const getLayerFlags = typeof o.getLayerFlags === "function" ? o.getLayerFlags : null;
  const longPressMs = Math.max(0, finite(o.longPressMs, 450));
  const hoverDelayMs = Math.max(0, finite(o.hoverDelayMs, 180));
  const moveThresholdPx = Math.max(0, finite(o.moveThresholdPx, 10));
  const layerButtonSelector = typeof o.layerButtonSelector === "string" && o.layerButtonSelector
    ? o.layerButtonSelector : DEFAULT_LAYER_BUTTON_SELECTOR;
  const margin = Math.max(0, finite(o.margin, 8));

  let el = null;
  let visible = false;
  let destroyed = false;
  let mode = null; // "unit" | "layers"
  const listeners = [];
  const timers = new Set();

  function setTimer(fn, ms) {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!destroyed) fn();
    }, ms);
    timers.add(id);
    return id;
  }
  function clearTimer(id) {
    if (id !== null && id !== undefined) {
      clearTimeout(id);
      timers.delete(id);
    }
  }
  function clearAllTimers() {
    for (const id of timers) clearTimeout(id);
    timers.clear();
  }

  let hoverTimer = null;
  let longPressTimer = null;
  let press = null; // { id, x, y, pointerType, fired }
  let suppressNextUp = false;

  if (doc && typeof doc.createElement === "function" && root && typeof root.appendChild === "function") {
    el = doc.createElement("div");
    el.className = "mgrs-legend-tooltip";
    el.setAttribute("role", "tooltip");
    el.setAttribute("aria-hidden", "true");
    el.setAttribute("data-legend-tooltip", "1");
    el.style.cssText = TOOLTIP_STYLE;
    root.appendChild(el);
  }

  function on(target, type, handler, opts) {
    if (!target || typeof target.addEventListener !== "function") return;
    target.addEventListener(type, handler, opts);
    listeners.push([target, type, handler, opts]);
  }

  function canvasRelative(clientX, clientY) {
    if (canvas && typeof canvas.getBoundingClientRect === "function") {
      const r = safeCall(() => canvas.getBoundingClientRect(), null);
      if (r) return { x: clientX - finite(r.left, 0), y: clientY - finite(r.top, 0) };
    }
    return { x: clientX, y: clientY };
  }

  function unitAt(clientX, clientY, pointerType) {
    if (!getUnitAtPoint) return null;
    const rel = canvasRelative(clientX, clientY);
    const meta = { clientX, clientY, canvasX: rel.x, canvasY: rel.y, pointerType: pointerType ?? null };
    return normalizeHit(safeCall(() => getUnitAtPoint(rel.x, rel.y, meta), null));
  }

  function layerButtonOf(target) {
    let node = target;
    let depth = 0;
    while (node && depth < 12) {
      if (typeof node.matches === "function" && safeCall(() => node.matches(layerButtonSelector), false)) return node;
      node = node.parentNode ?? node.parentElement ?? null;
      depth += 1;
    }
    if (target && typeof target.closest === "function") return safeCall(() => target.closest(layerButtonSelector), null);
    return null;
  }

  function isInsideTooltip(target) {
    if (!el || !target) return false;
    if (target === el) return true;
    return typeof el.contains === "function" ? Boolean(el.contains(target)) : false;
  }

  function measure() {
    let w = 0;
    let h = 0;
    if (el) {
      const r = typeof el.getBoundingClientRect === "function" ? safeCall(() => el.getBoundingClientRect(), null) : null;
      w = finite(r && r.width, 0) || finite(el.offsetWidth, 0);
      h = finite(r && r.height, 0) || finite(el.offsetHeight, 0);
    }
    const vp = viewportSize(win, doc);
    if (!w) w = Math.min(280, Math.max(0, vp.width - 2 * margin));
    if (!h) h = 120;
    return { w, h, vp };
  }

  function place(x, y) {
    if (!el) return;
    const { w, h, vp } = measure();
    const pos = computeTooltipPosition({
      anchorX: finite(x, 0),
      anchorY: finite(y, 0),
      tooltipWidth: w,
      tooltipHeight: h,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      margin,
    });
    el.style.maxWidth = Math.max(0, vp.width - 2 * margin) + "px";
    if (pos.width < w) el.style.width = pos.width + "px";
    el.style.left = pos.left + "px";
    el.style.top = pos.top + "px";
    el.dataset.overflowX = String(pos.overflowX);
  }

  function show(html, kind, x, y) {
    if (destroyed || !el) return;
    el.innerHTML = html;
    el.style.display = "block";
    el.style.visibility = "hidden";
    el.setAttribute("aria-hidden", "false");
    el.setAttribute("data-legend-kind", kind);
    visible = true;
    mode = kind;
    place(x, y);
    el.style.visibility = "visible";
  }

  function showForUnit(unit, x, y) {
    if (destroyed) return null;
    const d = describeUnitSymbol(unit);
    show(renderUnitHtml(d), "unit", x, y);
    return d;
  }

  function showForLayers(layerFlags, x, y) {
    if (destroyed) return [];
    const flags = layerFlags === undefined && getLayerFlags ? safeCall(() => getLayerFlags(), {}) : layerFlags;
    const items = describeActiveLayers(flags);
    show(renderLayersHtml(items), "layers", x, y);
    return items;
  }

  function hide() {
    clearTimer(hoverTimer);
    hoverTimer = null;
    if (!el) {
      visible = false;
      return;
    }
    visible = false;
    mode = null;
    el.style.display = "none";
    el.setAttribute("aria-hidden", "true");
  }

  function isVisible() {
    return visible && !destroyed;
  }

  function cancelLongPress() {
    clearTimer(longPressTimer);
    longPressTimer = null;
  }

  function isTouch(ev) {
    return ev && (ev.pointerType === "touch" || ev.pointerType === "pen");
  }

  function eventPoint(ev) {
    return { x: finite(ev && ev.clientX, 0), y: finite(ev && ev.clientY, 0) };
  }

  // --- десктоп: наведение на canvas
  function onCanvasPointerMove(ev) {
    if (destroyed) return;
    const pt = eventPoint(ev);
    if (press && (press.down)) {
      const dx = pt.x - press.x;
      const dy = pt.y - press.y;
      if (Math.hypot(dx, dy) > moveThresholdPx) {
        press.moved = true;
        cancelLongPress();
        if (visible) hide();
      }
      return;
    }
    if (isTouch(ev)) return;
    clearTimer(hoverTimer);
    hoverTimer = setTimer(() => {
      hoverTimer = null;
      const hit = unitAt(pt.x, pt.y, ev.pointerType || "mouse");
      if (hit) showForUnit(hit, pt.x, pt.y);
      else if (mode === "unit") hide();
    }, hoverDelayMs);
  }

  function onCanvasPointerLeave() {
    clearTimer(hoverTimer);
    hoverTimer = null;
    if (visible && mode === "unit" && !(press && press.fired)) hide();
  }

  function onPointerDown(ev) {
    if (destroyed) return;
    const pt = eventPoint(ev);
    if (visible && !isInsideTooltip(ev.target)) hide();
    press = { id: ev.pointerId ?? null, x: pt.x, y: pt.y, down: true, moved: false, fired: false, pointerType: ev.pointerType || "mouse", target: ev.target };
    suppressNextUp = false;
    if (isTouch(ev)) {
      cancelLongPress();
      const layerBtn = layerButtonOf(ev.target);
      longPressTimer = setTimer(() => {
        longPressTimer = null;
        if (!press || press.moved) return;
        press.fired = true;
        suppressNextUp = true;
        if (layerBtn) {
          showForLayers(getLayerFlags ? safeCall(() => getLayerFlags(), {}) : {}, pt.x, pt.y);
          return;
        }
        const hit = unitAt(pt.x, pt.y, press.pointerType);
        if (hit) showForUnit(hit, pt.x, pt.y);
      }, longPressMs);
    }
  }

  function onPointerUp(ev) {
    cancelLongPress();
    if (press) press.down = false;
    if (suppressNextUp) {
      suppressNextUp = false;
      if (ev && typeof ev.preventDefault === "function" && press && press.fired && isTouch(ev)) {
        // Долгий тап уже показал тултип — не даём последующему click переключить слой/выбор.
      }
    }
    press = null;
  }

  function onPointerCancel() {
    cancelLongPress();
    press = null;
    suppressNextUp = false;
  }

  function onWheel() {
    cancelLongPress();
    clearTimer(hoverTimer);
    hoverTimer = null;
    if (visible) hide();
  }

  function onKeyDown(ev) {
    if (ev && (ev.key === "Escape" || ev.key === "Esc" || ev.keyCode === 27)) {
      cancelLongPress();
      hide();
    }
  }

  // --- наведение на кнопки/переключатели слоёв (десктоп)
  let layerHoverTimer = null;
  let layerHoverBtn = null;
  function onRootPointerOver(ev) {
    if (destroyed || isTouch(ev)) return;
    const btn = layerButtonOf(ev.target);
    if (!btn) return;
    if (btn === layerHoverBtn && layerHoverTimer !== null) return;
    layerHoverBtn = btn;
    clearTimer(layerHoverTimer);
    const pt = eventPoint(ev);
    layerHoverTimer = setTimer(() => {
      layerHoverTimer = null;
      const r = typeof btn.getBoundingClientRect === "function" ? safeCall(() => btn.getBoundingClientRect(), null) : null;
      const x = pt.x || (r ? finite(r.left, 0) : 0);
      const y = pt.y || (r ? finite(r.bottom, 0) : 0);
      showForLayers(getLayerFlags ? safeCall(() => getLayerFlags(), {}) : {}, x, y);
    }, hoverDelayMs);
  }
  function onRootPointerOut(ev) {
    const btn = layerButtonOf(ev.target);
    if (!btn) return;
    const to = ev.relatedTarget;
    if (to && layerButtonOf(to) === btn) return;
    clearTimer(layerHoverTimer);
    layerHoverTimer = null;
    layerHoverBtn = null;
    if (visible && mode === "layers" && !(press && press.fired)) hide();
  }

  const passive = { passive: true };
  on(canvas, "pointermove", onCanvasPointerMove, passive);
  on(canvas, "pointerleave", onCanvasPointerLeave, passive);
  on(canvas, "pointerdown", onPointerDown, passive);
  on(canvas, "wheel", onWheel, passive);
  const upTarget = win ?? doc;
  on(upTarget, "pointerup", onPointerUp, passive);
  on(upTarget, "pointercancel", onPointerCancel, passive);
  on(upTarget, "pointermove", (ev) => {
    // Перетаскивание карты вне canvas (палец ушёл за пределы) — тоже отменяет долгий тап.
    if (press && press.down && ev && ev.target !== canvas) onCanvasPointerMove(ev);
  }, passive);
  const downTarget = doc ?? root;
  on(downTarget, "pointerdown", (ev) => {
    if (ev && canvas && ev.target === canvas) return; // обработано на canvas
    if (canvas && typeof canvas.contains === "function" && ev && canvas.contains(ev.target)) return;
    onPointerDown(ev);
  }, { passive: true, capture: true });
  on(doc ?? root, "keydown", onKeyDown);
  on(win && win !== doc ? win : null, "keydown", onKeyDown);
  const hoverRoot = root ?? doc;
  on(hoverRoot, "pointerover", onRootPointerOver, passive);
  on(hoverRoot, "pointerout", onRootPointerOut, passive);
  on(win, "resize", () => { if (visible) hide(); }, passive);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearAllTimers();
    hoverTimer = null;
    longPressTimer = null;
    layerHoverTimer = null;
    for (const [t, type, h, opts] of listeners) {
      if (t && typeof t.removeEventListener === "function") safeCall(() => t.removeEventListener(type, h, opts), null);
    }
    listeners.length = 0;
    if (el && el.parentNode && typeof el.parentNode.removeChild === "function") safeCall(() => el.parentNode.removeChild(el), null);
    visible = false;
    el = null;
  }

  return {
    showForUnit,
    showForLayers,
    hide,
    isVisible,
    destroy,
    get element() { return el; },
  };
}

export default {
  LEGEND_TOOLTIP_CONTRACT_VERSION,
  describeUnitSymbol,
  describeActiveLayers,
  computeTooltipPosition,
  createLegendTooltip,
};

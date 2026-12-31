// src/orbat_model.js — модель дерева штатной структуры (ОШС) для редактора ОШС.
// Чистый ES-модуль без DOM. Формат штата — элемент structures[] из data/sandbox_structures.json:
// { id, name, variantLabel, faction: "zsu", root }; узел: id, name, shortName, role, echelon,
// attachmentStatus, deployable, unitTypeRef, mobility, symbolSpec, personnel { authorized, current, roles? },
// equipment[], weapons[], children[].
// В штате нет бойцов и личностей: soldiers, personnelList, events запрещены.
// Идентификаторы новых узлов выдаёт детерминированный счётчик, уникальный внутри дерева.

import CATALOG from "../data/orbat_catalog.json" with { type: "json" };

export const STRUCTURE_SCHEMA = "frago-sandbox-structures-v1";
export const FORBIDDEN_KEYS = Object.freeze(["soldiers", "personnelList", "events"]);

export const ORBAT_CATALOG = CATALOG;

export const ATTACHMENT_STATUSES = Object.freeze((CATALOG.attachmentStatuses || []).map((x) => x.id));
export const MOBILITY_MODES = Object.freeze((CATALOG.mobilityModes || []).map((x) => x.id));

// Эшелоны по возрастанию ранга (только те, что встречаются в штатах Полигона).
export const RANK_ECHELONS = Object.freeze((CATALOG.echelons || []).map((x) => Object.freeze({ ...x })));

const ECHELON_ALIASES = Object.freeze({ team: "fireteam", crew: "fireteam", subgroup: "fireteam" });

export function deepClone(obj) {
  if (obj === undefined) return undefined;
  return JSON.parse(JSON.stringify(obj));
}

// --- Детерминированные идентификаторы ---

export function collectNodeIds(root, into = new Set()) {
  if (!root || typeof root !== "object") return into;
  if (typeof root.id === "string") into.add(root.id);
  for (const child of Array.isArray(root.children) ? root.children : []) collectNodeIds(child, into);
  return into;
}


// Следующий свободный id вида "<prefix>_<n>". Номер выводится из id, уже имеющихся в дереве:
// берётся наибольший номер среди id "<prefix>_<число>" плюс один, поэтому одно и то же состояние
// дерева всегда даёт один и тот же следующий id. Занятые id пропускаются.
// root — корень дерева или набор уже занятых id.
export function generateId(prefix = "node", root = null) {
  const used = root instanceof Set ? new Set(root) : root ? collectNodeIds(root) : new Set();
  const base = String(prefix || "node").replace(/[^\w-]+/g, "_") || "node";
  const re = new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "_(\\d+)$");
  let max = 0;
  for (const id of used) {
    const m = re.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  let n = max + 1;
  while (used.has(`${base}_${n}`)) n += 1;
  return `${base}_${n}`;
}

// --- Создание узлов и штатов ---

export function createNode(partial = {}, root = null) {
  const auth = Number.isFinite(partial.personnel?.authorized) ? partial.personnel.authorized : 0;
  const curr = Number.isFinite(partial.personnel?.current) ? partial.personnel.current : auth;
  const echelon = partial.echelon ?? "squad";
  const node = {
    id: partial.id || generateId(partial.echelon || "u", root),
    name: partial.name || "Новое подразделение",
    shortName: partial.shortName ?? "",
    role: partial.role || "mechanized",
    echelon,
    attachmentStatus: partial.attachmentStatus || "organic",
    deployable: partial.deployable ?? true,
    unitTypeRef: partial.unitTypeRef ?? null,
    mobility: partial.mobility || "foot",
    symbolSpec: {
      affiliation: "friendly",
      icon: "infantry",
      echelon,
      fallbackSymbol: "infantry",
      ...(partial.symbolSpec ? deepClone(partial.symbolSpec) : {}),
    },
    personnel: {
      authorized: auth,
      current: curr,
      ...(partial.personnel?.roles ? { roles: deepClone(partial.personnel.roles) } : {}),
    },
    equipment: Array.isArray(partial.equipment) ? deepClone(partial.equipment) : [],
    weapons: Array.isArray(partial.weapons) ? deepClone(partial.weapons) : [],
    children: [],
  };
  // Прочие поля исходного узла сохраняются как есть.
  for (const [k, v] of Object.entries(partial)) {
    if (!(k in node) && k !== "children" && !FORBIDDEN_KEYS.includes(k)) node[k] = deepClone(v);
  }
  if (partial.personnel) {
    for (const [k, v] of Object.entries(partial.personnel)) {
      if (!(k in node.personnel)) node.personnel[k] = deepClone(v);
    }
  }
  if (Array.isArray(partial.children)) node.children = partial.children.map((c) => createNode(c, root));
  return node;
}

export function createBlankStructure({
  name = "Новый штат",
  rootName = "Батальон (произвольная структура)",
  echelon = "battalion",
} = {}) {
  return {
    id: null,
    name,
    variantLabel: "Пользовательский штат",
    faction: "zsu",
    root: createNode({
      id: generateId("bn"),
      name: rootName,
      shortName: "Б-Н",
      role: "hq",
      echelon,
      deployable: false,
      unitTypeRef: "hq",
      mobility: "mixed",
      symbolSpec: { affiliation: "friendly", icon: "mechanized", echelon, hq: true, fallbackSymbol: "hq" },
      personnel: { authorized: 0, current: 0 },
    }),
  };
}

function reseedSubtreeIds(node, root) {
  const copy = deepClone(node);
  const used = collectNodeIds(root);
  const assignUnique = (n) => {
    let id;
    do { id = generateId(n.echelon || "u", used); } while (used.has(id));
    used.add(id);
    n.id = id;
    n.children = (n.children || []).map(assignUnique);
    return n;
  };
  assignUnique(copy);
  return copy;
}

// Копия штата для редактирования. Встроенный штат не меняется: копия получает id null,
// а при сохранении хранилище выдаёт ей пользовательский id user_*.
export function cloneStructureForEdit(structure, { newName } = {}) {
  const copy = deepClone(structure);
  const builtin = !(typeof copy.id === "string" && copy.id.startsWith("user_"));
  if (builtin) {
    copy.clonedFrom = copy.id ?? null;
    copy.id = null;
    copy.name = newName || `${structure.name || "Штат"} (копия)`;
  } else if (newName) {
    copy.name = newName;
  }
  delete copy.custom;
  return copy;
}

// --- Обход и поиск ---

export function walkTree(node, visitor, parent = null, depth = 0, path = []) {
  if (!node) return;
  const currentPath = [...path, node];
  visitor(node, { parent, depth, path: currentPath });
  for (const child of node.children || []) walkTree(child, visitor, node, depth + 1, currentPath);
}

export function findNode(root, nodeId) {
  if (!root) return null;
  if (root.id === nodeId) return root;
  for (const child of root.children || []) {
    const found = findNode(child, nodeId);
    if (found) return found;
  }
  return null;
}

export function findParent(root, nodeId) {
  if (!root || root.id === nodeId) return null;
  for (const child of root.children || []) {
    if (child.id === nodeId) return root;
    const found = findParent(child, nodeId);
    if (found) return found;
  }
  return null;
}

// --- Правка дерева ---

export function addChildNode(root, parentId, childPartial = {}) {
  const parent = findNode(root, parentId);
  if (!parent) throw new Error(`Родительский узел не найден: ${parentId}`);
  const partial = { ...childPartial };
  if (!partial.id) partial.id = generateId(partial.echelon || "u", root);
  else if (collectNodeIds(root).has(partial.id)) partial.id = generateId(partial.echelon || "u", root);
  if (!partial.echelon) partial.echelon = childEchelonFor(parent.echelon);
  if (!partial.role && parent.role) partial.role = parent.role;
  if (!partial.mobility && parent.mobility) partial.mobility = parent.mobility;
  const child = createNode(partial, root);
  parent.children = parent.children || [];
  parent.children.push(child);
  return child;
}

// Поверхностное слияние объектов; id и children не меняются. Поля, которых нет в patch, сохраняются.
export function updateNode(root, nodeId, patch) {
  const node = findNode(root, nodeId);
  if (!node) throw new Error(`Узел не найден: ${nodeId}`);
  for (const [key, value] of Object.entries(patch || {})) {
    if (key === "id" || key === "children" || FORBIDDEN_KEYS.includes(key)) continue;
    if (value && typeof value === "object" && !Array.isArray(value) && node[key] && typeof node[key] === "object" && !Array.isArray(node[key])) {
      node[key] = { ...node[key], ...deepClone(value) };
    } else {
      node[key] = deepClone(value);
    }
  }
  return node;
}

export function removeNode(root, nodeId) {
  if (!root) return false;
  if (root.id === nodeId) throw new Error("Корневой узел удалить нельзя.");
  const parent = findParent(root, nodeId);
  if (!parent) return false;
  parent.children = (parent.children || []).filter((c) => c.id !== nodeId);
  return true;
}

export function duplicateNode(root, nodeId) {
  const target = findNode(root, nodeId);
  if (!target) throw new Error(`Узел не найден: ${nodeId}`);
  const parent = findParent(root, nodeId);
  if (!parent) throw new Error("Корневой узел нельзя дублировать внутри самого себя.");
  const copy = reseedSubtreeIds(target, root);
  copy.name = `${target.name} (копия)`;
  const idx = parent.children.findIndex((c) => c.id === nodeId);
  parent.children.splice(idx + 1, 0, copy);
  return copy;
}

export function reparentNode(root, nodeId, newParentId, insertIndex = null) {
  if (nodeId === newParentId) throw new Error("Нельзя переместить узел внутрь самого себя.");
  const target = findNode(root, nodeId);
  if (!target) throw new Error(`Узел не найден: ${nodeId}`);
  if (findNode(target, newParentId)) throw new Error("Нельзя переместить узел в одно из его подчинённых подразделений.");
  const oldParent = findParent(root, nodeId);
  if (!oldParent) throw new Error("Корневой узел переместить нельзя.");
  const newParent = findNode(root, newParentId);
  if (!newParent) throw new Error(`Новый родитель не найден: ${newParentId}`);
  oldParent.children = oldParent.children.filter((c) => c.id !== nodeId);
  newParent.children = newParent.children || [];
  if (insertIndex !== null && insertIndex >= 0 && insertIndex <= newParent.children.length) {
    newParent.children.splice(insertIndex, 0, target);
  } else {
    newParent.children.push(target);
  }
  return target;
}

// Сдвиг узла среди соседей: delta = -1 вверх, +1 вниз.
export function moveNodeAmongSiblings(root, nodeId, delta) {
  const parent = findParent(root, nodeId);
  if (!parent) return false;
  const idx = parent.children.findIndex((c) => c.id === nodeId);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= parent.children.length) return false;
  const [n] = parent.children.splice(idx, 1);
  parent.children.splice(next, 0, n);
  return true;
}

// --- Справочник ---

export function catalogWeapon(id, catalog = CATALOG) {
  return (catalog.weapons || []).find((w) => w.id === id) || null;
}

export function catalogEquipment(id, catalog = CATALOG) {
  return (catalog.equipment || []).find((e) => e.id === id) || null;
}

function applyMapping(item, entry) {
  if (!entry) return item;
  item.combatProfileId = entry.combatProfileId ?? null;
  item.profileExact = entry.profileExact === true;
  if (entry.profileNoteRu) item.profileNoteRu = entry.profileNoteRu;
  else delete item.profileNoteRu;
  return item;
}

// Новая запись вооружения узла по образцу из справочника (с combatProfileId).
export function makeWeaponEntry(id, count = 1, catalog = CATALOG) {
  const spec = catalogWeapon(id, catalog);
  if (!spec) throw new Error(`Образец вооружения отсутствует в справочнике: ${id}`);
  const roleByCategory = {
    small_arms: "primary", hmg: "support", agl: "support", at_unguided: "anti_armor", atgm: "anti_armor",
    manpads: "anti_air", mortar: "indirect", autocannon: "support", tank_gun: "primary", uav_strike: "uav",
    uav_recon: "uav", ugv: "ugv",
  };
  return applyMapping({ id, count, role: roleByCategory[spec.category] || "primary" }, spec);
}

// Новая запись техники узла по образцу из справочника (с combatProfileId).
export function makeEquipmentEntry(id, catalog = CATALOG) {
  const spec = catalogEquipment(id, catalog);
  if (!spec) throw new Error(`Образец техники отсутствует в справочнике: ${id}`);
  const entry = {
    id,
    name: spec.name,
    category: spec.category,
    authorized: 1,
    current: 1,
    crew: spec.crew ?? 0,
    maxPassengers: spec.maxPassengers ?? 0,
    fuelTankL: spec.fuelTankL ?? 0,
  };
  for (const k of ["fuelLPerKmRoad", "fuelLPerKmOffroad", "fuelLPerHourIdle"]) if (spec[k] !== undefined) entry[k] = spec[k];
  entry.maxCargoKg = spec.maxCargoKg ?? 0;
  return applyMapping(entry, spec);
}

// Проставляет combatProfileId образцам, у которых его нет, по справочнику. Возвращает число правок.
export function applyCatalogProfiles(structure, catalog = CATALOG) {
  let changed = 0;
  if (!structure || !structure.root) return changed;
  walkTree(structure.root, (node) => {
    for (const w of node.weapons || []) {
      if (!w || typeof w !== "object") continue;
      const spec = catalogWeapon(w.id, catalog);
      if (spec && !("combatProfileId" in w)) { applyMapping(w, spec); changed += 1; }
    }
    for (const e of node.equipment || []) {
      if (!e || typeof e !== "object") continue;
      const spec = catalogEquipment(e.id, catalog);
      if (spec && !("combatProfileId" in e)) { applyMapping(e, spec); changed += 1; }
    }
  });
  return changed;
}

// --- Сводка ---

export function isNodeDeployable(node) {
  if (typeof node.deployable === "boolean") return node.deployable;
  return !node.children || node.children.length === 0;
}

export function computeNodeOwnPoints(node, catalog = CATALOG) {
  if (typeof node.costPoints === "number" && Number.isFinite(node.costPoints)) return node.costPoints;
  let pts = Math.max(0, Number(node.personnel?.current || 0)) * 3;
  for (const w of node.weapons || []) {
    const spec = catalogWeapon(w.id, catalog) || {};
    pts += Math.max(0, Number(w.count || 0)) * Number(spec.points ?? 5);
  }
  for (const eq of node.equipment || []) {
    const spec = catalogEquipment(eq.id, catalog);
    pts += Math.max(0, Number(eq.current || 0)) * Number(spec?.points ?? 25);
  }
  return Math.round(pts);
}

export function computeRollup(node, catalog = CATALOG) {
  const totals = {
    nodeCount: 0,
    deployableCount: 0,
    personnelAuthorized: 0,
    personnelCurrent: 0,
    manningPct: 0,
    vehiclesAuthorized: 0,
    vehiclesCurrent: 0,
    equipmentById: {},
    weaponsById: {},
    costPoints: 0,
    byAttachmentStatus: {},
  };
  walkTree(node, (n) => {
    totals.nodeCount += 1;
    if (isNodeDeployable(n)) totals.deployableCount += 1;
    totals.personnelAuthorized += Math.max(0, Number(n.personnel?.authorized || 0));
    totals.personnelCurrent += Math.max(0, Number(n.personnel?.current || 0));
    totals.costPoints += computeNodeOwnPoints(n, catalog);
    const att = n.attachmentStatus || "organic";
    totals.byAttachmentStatus[att] = (totals.byAttachmentStatus[att] || 0) + 1;
    for (const eq of n.equipment || []) {
      const eAuth = Math.max(0, Number(eq.authorized || 0));
      const eCurr = Math.max(0, Number(eq.current || 0));
      totals.vehiclesAuthorized += eAuth;
      totals.vehiclesCurrent += eCurr;
      if (!totals.equipmentById[eq.id]) {
        totals.equipmentById[eq.id] = { id: eq.id, name: eq.name || eq.id, category: eq.category || "custom", authorized: 0, current: 0 };
      }
      totals.equipmentById[eq.id].authorized += eAuth;
      totals.equipmentById[eq.id].current += eCurr;
    }
    for (const w of n.weapons || []) {
      if (!totals.weaponsById[w.id]) {
        totals.weaponsById[w.id] = { id: w.id, name: w.name || catalogWeapon(w.id, catalog)?.name || w.id, count: 0 };
      }
      totals.weaponsById[w.id].count += Math.max(0, Number(w.count || 0));
    }
  });
  totals.manningPct = totals.personnelAuthorized > 0
    ? Number(((totals.personnelCurrent / totals.personnelAuthorized) * 100).toFixed(1))
    : 0;
  return totals;
}

// --- Проверка ---

function isObj(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

function findForbidden(value, path, out) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => findForbidden(v, `${path}[${i}]`, out));
  } else if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.includes(k)) out.push(`${path}.${k}`);
      findForbidden(v, `${path}.${k}`, out);
    }
  }
}

// Проверка формата штата. errors — нарушения формата, warnings — мягкие замечания.
// opts.requireProfiles: требовать combatProfileId у вооружения и техники.
export function validateStructure(structure, opts = {}) {
  const catalog = opts.catalog || CATALOG;
  const errors = [];
  const warnings = [];
  const err = (code, message, nodeId) => errors.push(nodeId === undefined ? { code, message } : { code, nodeId, message });
  const warn = (code, message, nodeId) => warnings.push(nodeId === undefined ? { code, message } : { code, nodeId, message });

  if (!isObj(structure)) {
    return { valid: false, errors: [{ code: "INVALID_STRUCTURE", message: "Штат не является объектом." }], warnings };
  }
  if (structure.id !== undefined && structure.id !== null && typeof structure.id !== "string") {
    err("INVALID_ID", "Поле id штата должно быть строкой.");
  }
  if (typeof structure.name !== "string" || !structure.name.trim()) err("MISSING_NAME", "У штата нет названия (name).");
  if (structure.faction !== undefined && structure.faction !== "zsu") err("INVALID_FACTION", "Поле faction должно быть \"zsu\".");
  if (!isObj(structure.root)) {
    err("MISSING_ROOT_NODE", "Отсутствует корневой узел root.");
    return { valid: false, errors, warnings };
  }

  const forbidden = [];
  findForbidden(structure, "structure", forbidden);
  for (const p of forbidden) err("FORBIDDEN_PERSONNEL", `В штате не допускаются бойцы и личности: ${p}.`);

  const seen = new Set();
  let deployableCount = 0;
  const checkNode = (node, path) => {
    if (!isObj(node)) { err("INVALID_NODE", `Узел ${path} не является объектом.`); return; }
    if (typeof node.id !== "string" || !node.id) err("MISSING_ID", `Узел "${node.name || path}" не имеет id.`, node.id);
    else if (seen.has(node.id)) err("DUPLICATE_ID", `Повторяющийся id узла: ${node.id}`, node.id);
    else seen.add(node.id);
    if (typeof node.name !== "string" || !node.name.trim()) warn("MISSING_NODE_NAME", `Узел ${node.id || path} без названия.`, node.id);

    if (node.personnel !== undefined && !isObj(node.personnel)) err("INVALID_PERSONNEL", `"${node.name}": personnel должен быть объектом.`, node.id);
    const p = isObj(node.personnel) ? node.personnel : {};
    for (const k of ["authorized", "current"]) {
      if (p[k] !== undefined && (typeof p[k] !== "number" || !Number.isFinite(p[k]))) err("INVALID_PERSONNEL", `"${node.name}": численность ${k} должна быть числом.`, node.id);
    }
    const pAuth = Number(p.authorized ?? 0);
    const pCurr = Number(p.current ?? 0);
    if (pAuth < 0 || pCurr < 0) err("NEGATIVE_PERSONNEL", `Отрицательная численность в "${node.name}".`, node.id);
    if (pCurr > pAuth && pAuth > 0) warn("OVERSTRENGTH", `"${node.name}": в наличии (${pCurr}) больше, чем по штату (${pAuth}).`, node.id);
    if (p.roles !== undefined) {
      if (!Array.isArray(p.roles)) err("INVALID_ROLES", `"${node.name}": personnel.roles должен быть массивом.`, node.id);
      else p.roles.forEach((r, i) => {
        if (!isObj(r)) { err("INVALID_ROLES", `"${node.name}": должность №${i + 1} должна быть объектом { title, count }.`, node.id); return; }
        if (typeof r.title !== "string" || !r.title.trim()) warn("EMPTY_ROLE_TITLE", `"${node.name}": должность №${i + 1} без названия.`, node.id);
        if (r.count !== undefined && (typeof r.count !== "number" || !Number.isFinite(r.count) || r.count < 0)) err("INVALID_ROLE_COUNT", `"${node.name}": неверное число мест у должности "${r.title || i + 1}".`, node.id);
      });
    }

    if (node.equipment !== undefined && !Array.isArray(node.equipment)) err("INVALID_EQUIPMENT", `"${node.name}": equipment должен быть массивом.`, node.id);
    for (const eq of Array.isArray(node.equipment) ? node.equipment : []) {
      if (!isObj(eq) || typeof eq.id !== "string" || !eq.id) { err("INVALID_EQUIPMENT", `"${node.name}": запись техники без id.`, node.id); continue; }
      if ((eq.authorized ?? 0) < 0 || (eq.current ?? 0) < 0) err("NEGATIVE_EQUIPMENT", `Отрицательное количество техники "${eq.name || eq.id}" в "${node.name}".`, node.id);
      if (!catalogEquipment(eq.id, catalog)) warn("UNMAPPED_EQUIPMENT", `"${node.name}": техника "${eq.id}" отсутствует в справочнике редактора.`, node.id);
      if (opts.requireProfiles && !("combatProfileId" in eq)) err("MISSING_PROFILE", `"${node.name}": у техники "${eq.id}" нет combatProfileId.`, node.id);
    }

    if (node.weapons !== undefined && !Array.isArray(node.weapons)) err("INVALID_WEAPONS", `"${node.name}": weapons должен быть массивом.`, node.id);
    for (const w of Array.isArray(node.weapons) ? node.weapons : []) {
      if (!isObj(w) || typeof w.id !== "string" || !w.id) { err("INVALID_WEAPONS", `"${node.name}": запись вооружения без id.`, node.id); continue; }
      if ((w.count ?? 0) < 0) err("NEGATIVE_WEAPON", `Отрицательное число вооружения "${w.id}" в "${node.name}".`, node.id);
      if (!catalogWeapon(w.id, catalog)) warn("UNMAPPED_WEAPON", `"${node.name}": вооружение "${w.id}" отсутствует в справочнике редактора.`, node.id);
      if (opts.requireProfiles && !("combatProfileId" in w)) err("MISSING_PROFILE", `"${node.name}": у вооружения "${w.id}" нет combatProfileId.`, node.id);
    }

    if (isNodeDeployable(node)) deployableCount += 1;
    if (node.children !== undefined && !Array.isArray(node.children)) { err("INVALID_CHILDREN", `"${node.name}": children должен быть массивом.`, node.id); return; }
    (node.children || []).forEach((c, i) => checkNode(c, `${path}.children[${i}]`));
  };
  checkNode(structure.root, "root");

  if (deployableCount === 0) warn("NO_DEPLOYABLE_UNITS", "В штате нет ни одного развёртываемого подразделения (deployable).");
  return { valid: errors.length === 0, errors, warnings };
}

// Совместимое имя проверки.
export const validateOrbat = validateStructure;

// --- Эшелоны ---

export function normalizeEchelonCode(code) {
  if (code === undefined || code === null) return "";
  const c = String(code).trim();
  return ECHELON_ALIASES[c] || c;
}

export function rankIndexOf(code) {
  const c = normalizeEchelonCode(code);
  return RANK_ECHELONS.findIndex((r) => r.id === c);
}

export function echelonLabelRu(code) {
  const c = normalizeEchelonCode(code);
  if (!c) return "Без эшелона";
  const r = RANK_ECHELONS.find((x) => x.id === c);
  return r ? r.labelRu : c;
}

// Эшелон по умолчанию для нового подчинённого: на ступень ниже родителя.
export function childEchelonFor(parentEchelon) {
  const i = rankIndexOf(parentEchelon === "task_force" ? "battalion" : parentEchelon);
  if (i < 0) return "squad";
  return RANK_ECHELONS[Math.max(0, i - 1)].id;
}

// Ставит эшелон узла и синхронизирует symbolSpec.echelon.
export function setNodeEchelon(node, code) {
  const c = normalizeEchelonCode(code);
  node.echelon = c;
  node.symbolSpec = { ...(node.symbolSpec || {}), echelon: c };
  return node;
}

// --- Знаки ---

const ICON_TO_CLASS = Object.freeze({
  mechanized: "mechanized", mech: "mechanized", infantry: "infantry", hq: "infantry", headquarters: "infantry",
  mortar: "mortar", grenade_launcher: "infantry", machine_gun: "infantry", antitank: "atgm", anti_tank: "atgm",
  atgm: "atgm", air_defense: "air_defense", air_defence: "air_defense", recon: "reconnaissance",
  reconnaissance: "reconnaissance", uav: "reconnaissance", engineer: "infantry", signal: "infantry",
  supply: "supply", logistics: "logistics", maintenance: "logistics", medical: "medical", ugv: "logistics",
  armor: "armor", armour: "armor", tank: "armor", artillery: "artillery",
});

const ROLE_TO_CLASS = Object.freeze({
  mechanized: "mechanized", hq: "infantry", staff: "infantry", mortar: "mortar", recon: "reconnaissance",
  fire_support: "artillery", antitank: "atgm", air_defense: "air_defense", engineer: "infantry", signal: "infantry",
  logistics: "logistics", maintenance: "logistics", medical: "medical", uav_strike: "reconnaissance",
  uav: "reconnaissance", uav_recon: "reconnaissance", ugv: "logistics", armor: "armor",
  ad_hoc_assault: "infantry", assault: "infantry",
});

const TYPE_TO_CLASS = Object.freeze({
  mech: "mechanized", hq: "infantry", mortar: "mortar", recon: "reconnaissance", atgm: "atgm",
  infantry: "infantry", manpads: "air_defense",
});

// Параметры для renderUnitSvg из src/nato_symbol_renderer.js. Хранимый symbolSpec не меняется.
export function symbolRequestForNode(node) {
  const spec = (node && node.symbolSpec) || {};
  const unitClass = ICON_TO_CLASS[spec.icon] || TYPE_TO_CLASS[node && node.unitTypeRef] || ROLE_TO_CLASS[node && node.role] || "infantry";
  let echelon = normalizeEchelonCode(spec.echelon || (node && node.echelon) || "");
  if (echelon === "fireteam") echelon = "team";
  if (echelon === "task_force") echelon = "battalion";
  const known = ["team", "crew", "squad", "section", "platoon", "company", "battalion", "regiment", "brigade"];
  if (!known.includes(echelon)) echelon = undefined;
  const isHq = spec.hq === true || spec.hqStaff === true;
  const affiliation = spec.affiliation === "hostile" ? "hostile" : "friendly";
  const structureRole = node && (node.structureRole || node.role);
  const compliance = node && node.symbolCompliance;
  const orderEntryId = [
    spec.orderEntryId, spec.orderCode, spec.nakaz140Code,
    node && node.orderEntryId, node && node.orderCode,
    compliance && compliance.orderEntryId,
    node && node.symbol && node.symbol.orderEntryId,
  ].find((v) => typeof v === "string" && v);
  return {
    unit: {
      unitClass, echelon, isHq,
      ...(typeof structureRole === "string" && structureRole ? { structureRole } : {}),
      ...(orderEntryId ? { orderEntryId } : {}),
    },
    opts: { affiliation },
  };
}

// ui/mgrs_menu_mdmp.js — Главное меню / Доктринальный режим (MDMP) / Кампания / Обучение
// нативно для непрерывной метрической карты MGRS (Dark Tactical Command UI, mobile-first).
// Самодостаточный модуль: строит DOM через createElement (без innerHTML), не трогает карту,
// пока закрыт (атрибут hidden). Логика планирования и кампании — из src/mdmp_campaign.js.

import {
  MDMP_POSTURES,
  MDMP_PREP_ACTIVITIES,
  DEFAULT_PREP_BUDGET_MIN,
  createMdmpPlan,
  allocateMdmpPrep,
  setMdmpPosture,
  createCampaignState,
  getCampaignSummary,
  computeTrustTier,
  BETWEEN_STAGE_MEDICAL_RULES_RU,
} from "../src/mdmp_campaign.js";
import { describePosition } from "../src/mgrs.js";
import "../src/sandbox_personnel_factory.js";
import { listSandboxStructures } from "../src/quick_battle.js";
import { openOrbatEditor } from "./orbat_editor.js";

export const MENU_MDMP_UI_VERSION = "1.0.0";
export const MENU_MDMP_VIEWS = Object.freeze(["main", "mdmp", "campaign", "tutorial"]);

const VIEW_TITLES = Object.freeze({
  main: "Главное меню",
  mdmp: "Доктринальный режим (MDMP)",
  campaign: "Кампания",
  tutorial: "Обучение",
});

/** Этапы планирования MDMP, отображаемые в доктринальном режиме. */
export const MDMP_UI_STEPS = Object.freeze([
  { id: "mission", labelRu: "Анализ задачи", textRu: "Уясните полученную задачу, замысел старшего начальника, ограничения и выделенное время. Сформулируйте уточнённую задачу батальона и определите, что должно быть достигнуто в районе операции (AO)." },
  { id: "situation", labelRu: "Оценка обстановки", textRu: "Оцените местность и грунт по метрической карте MGRS, условия наблюдения и прямой видимости, состав и вероятные действия противника, состояние своих сил, погоду и время суток." },
  { id: "coa", labelRu: "Выработка замысла (COA)", textRu: "Выберите профиль действий и разработайте варианты замысла (COA): направление главного усилия, распределение сил, рубежи и меры координации огневой поддержки (FSCM)." },
  { id: "sync", labelRu: "Синхронизация и приказ", textRu: "Согласуйте манёвр, огонь, разведку (ISTAR), инженерное обеспечение, связь и эвакуацию раненых (CASEVAC) по времени и рубежам. Оформите боевой приказ подчинённым." },
  { id: "prep", labelRu: "Бюджет времени подготовки", textRu: "Распределите бюджет времени подготовки между видами работ. Каждый эффект задан явно, скрытых бонусов нет. Правило 1/3–2/3: штаб тратит на планирование не более трети времени." },
]);

/** Этапы кампании по умолчанию (если состояние кампании не передаёт свой список). */
export const DEFAULT_CAMPAIGN_STAGES = Object.freeze([
  { id: "hostomel", nameRu: "Гостомель: высадка и оборона аэродрома", objectiveRu: "Удержать аэродром и подступы к посёлку, организовать оборону и эвакуацию раненых." },
  { id: "hostomel_counterattack", nameRu: "Гостомель: контратака и удержание рубежа", objectiveRu: "Отразить наступление противника, восстановить позиции и сохранить боеспособность батальона." },
  { id: "irpin_crossing", nameRu: "Переправа через р. Ирпень", objectiveRu: "Контролировать переправу, вести разведку и не допустить прорыва в глубину района операции (AO)." },
]);

/** Шаги интерактивного наставника. */
export const TUTORIAL_STEPS = Object.freeze([
  { id: "map", titleRu: "Непрерывная метрическая карта MGRS", textRu: "Карта непрерывная и метрическая: положение задаётся координатами MGRS с точностью до метра, расстояния считаются в метрах, направления — в градусах или тысячных. Коснитесь карты, чтобы увидеть координаты точки, масштаб и грунт." },
  { id: "radial", titleRu: "Радиальное меню приказов", textRu: "Выберите подразделение касанием — откроется радиальное меню приказов: движение, оборона, атака, разведка, инженерные работы, эвакуация. Приказы ставятся в очередь и исполняются по ходам." },
  { id: "coa", titleRu: "Замысел (COA) и меры координации огня (FSCM)", textRu: "Нарисуйте замысел (COA): маршруты, рубежи, районы сосредоточения. Задайте меры координации огневой поддержки (FSCM) — ограничительные линии и зоны, чтобы исключить огонь по своим." },
  { id: "istar", titleRu: "Разведка (ISTAR) и туман войны", textRu: "Противник виден только там, где есть наблюдение: оптика, тепловизоры, БпЛА, акустика, радиолокация. Контакты имеют уровень опознания и со временем устаревают — планируйте разведку заранее." },
  { id: "tccc", titleRu: "Помощь раненым (TCCC) и эвакуация (CASEVAC)", textRu: "Раненым бойцам оказывают помощь на месте (TCCC), затем эвакуируют (CASEVAC) к пункту стабилизации и медмашине старшего начальника. Положение этих пунктов задаётся при планировании в доктринальном режиме (MDMP)." },
  { id: "mdmp", titleRu: "Планирование (MDMP) и кампания", textRu: "В доктринальном режиме (MDMP) распределите бюджет времени подготовки, выберите профиль действий и запустите «Полигон». В кампании состояние батальона переносится между этапами." },
]);

const PREP_BUDGET_CHOICES_MIN = Object.freeze([60, 90, 120, 180, 240]);

// ---------------------------------------------------------------------------
// Утилиты DOM
// ---------------------------------------------------------------------------

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}
function attr(n, k, v) { n.setAttribute(k, String(v)); return n; }
function button(doc, cls, text, action, extra = {}) {
  const b = el(doc, "button", cls, text);
  b.setAttribute("type", "button");
  if (action) b.setAttribute("data-mmd", action);
  for (const [k, v] of Object.entries(extra)) b.setAttribute(k, String(v));
  return b;
}
function safeCall(fn, ...args) {
  if (typeof fn !== "function") return undefined;
  try { return fn(...args); } catch (e) { return undefined; }
}
function closestAction(node, root) {
  let n = node;
  while (n && n !== root) {
    if (n.getAttribute && n.getAttribute("data-mmd")) return n;
    n = n.parentNode;
  }
  return n === root && root.getAttribute && root.getAttribute("data-mmd") ? root : null;
}

function formatPointMgrs(p) {
  if (p === null || p === undefined) return null;
  if (typeof p === "string") return p.trim() || null;
  if (typeof p !== "object") return null;
  if (typeof p.mgrs === "string" && p.mgrs.trim()) return p.mgrs.trim();
  const pos = p.position ?? p.point ?? p.pos ?? p;
  if (typeof pos === "string") return pos.trim() || null;
  if (pos && typeof pos.mgrs === "string" && pos.mgrs.trim()) return pos.mgrs.trim();
  try { return describePosition(pos).mgrs; } catch (e) { return null; }
}

function readWorldStaging(world) {
  if (!world || typeof world !== "object") return undefined;
  const cands = [
    world.casevacStaging,
    world.casevac?.staging,
    world.casevacPlan?.staging,
    world.mdmp?.casevacStaging,
    world.planning?.casevacStaging,
  ];
  for (const c of cands) if (c !== undefined) return c;
  if (world.stabPoint !== undefined || world.medevac !== undefined) return { stabPoint: world.stabPoint, medevac: world.medevac };
  return undefined;
}

function readWorldCampaign(world) {
  if (!world || typeof world !== "object") return null;
  const c = world.campaign ?? world.campaignState ?? world.mdmp?.campaign ?? null;
  return c && typeof c === "object" ? c : null;
}

function normalizeStage(s, i) {
  if (typeof s === "string") return { id: s, nameRu: s, objectiveRu: "" };
  const o = s && typeof s === "object" ? s : {};
  return {
    id: String(o.id ?? o.stageId ?? ("stage_" + (i + 1))),
    nameRu: String(o.nameRu ?? o.titleRu ?? o.name ?? o.title ?? ("Этап " + (i + 1))),
    objectiveRu: String(o.objectiveRu ?? o.objective ?? o.taskRu ?? o.descriptionRu ?? ""),
    statusRu: o.statusRu ? String(o.statusRu) : null,
  };
}

// ---------------------------------------------------------------------------
// Контроллер
// ---------------------------------------------------------------------------

/**
 * mountMenuMdmpUI(opts) — монтирует оболочку меню в opts.rootEl.
 * opts: { rootEl, getWorld, onPlayMap, onOpenOvt, onOpenQuickBattle, onStartScenario,
 *         onSetCasevacStaging, onBeginPickCasevacPoint }
 * Возвращает { open(view), close(), isOpen(), setCasevacPreview(staging), destroy(), ... }.
 */
export function mountMenuMdmpUI(opts = {}) {
  const o = opts || {};
  const doc = o.document ?? (typeof document !== "undefined" ? document : null);
  const rootEl = o.rootEl ?? (doc && doc.body) ?? null;
  if (!doc || !rootEl) throw new Error("mountMenuMdmpUI: не задан rootEl или документ.");

  let orbatEditor = null;

  const state = {
    open: false,
    view: "main",
    destroyed: false,
    mdmpStep: 0,
    tutorialStep: 0,
    plan: null,
    planSide: "zsu",
    prepMessage: "",
    staging: undefined, // undefined — брать из мира; null — тыл по умолчанию
    stagingExplicit: false,
    selectedStageId: null,
  };

  function world() { return safeCall(o.getWorld) ?? null; }

  // --- каркас ---
  const overlay = el(doc, "div", "mmd-overlay");
  attr(overlay, "data-mmd-root", "1");
  attr(overlay, "role", "dialog");
  attr(overlay, "aria-modal", "true");
  attr(overlay, "aria-label", "Главное меню");
  overlay.hidden = true;
  attr(overlay, "hidden", "");

  const shell = el(doc, "div", "mmd-shell");
  const header = el(doc, "header", "mmd-header");
  const backBtn = button(doc, "mmd-btn mmd-back", "‹ Назад в меню", "back-menu");
  attr(backBtn, "aria-label", "Назад в меню");
  const titleEl = el(doc, "h2", "mmd-title", VIEW_TITLES.main);
  const closeBtn = button(doc, "mmd-btn mmd-close", "×", "close");
  attr(closeBtn, "aria-label", "Закрыть");
  header.appendChild(backBtn);
  header.appendChild(titleEl);
  header.appendChild(closeBtn);
  const body = el(doc, "div", "mmd-body");
  attr(body, "data-mmd-body", "1");
  shell.appendChild(header);
  shell.appendChild(body);
  overlay.appendChild(shell);
  rootEl.appendChild(overlay);

  const views = {};
  for (const v of MENU_MDMP_VIEWS) {
    const sec = el(doc, "section", "mmd-view mmd-view-" + v);
    attr(sec, "data-mmd-view", v);
    views[v] = sec;
    body.appendChild(sec);
  }

  function clear(node) { while (node.children && node.children.length) node.removeChild(node.children[0]); if (node.children === undefined) node.textContent = ""; }

  // --- Главное меню ---
  function renderMain() {
    const v = views.main;
    clear(v);
    v.appendChild(el(doc, "p", "mmd-lead", "FragO · тактический командир батальона на непрерывной метрической карте MGRS."));
    const list = el(doc, "div", "mmd-menu-list");
    const items = [
      ["historical", "Исторический режим", "Сценарий «Гостомель»: историческая обстановка и состав сил."],
      ["open-mdmp", "Доктринальный режим (MDMP)", "Планирование, бюджет подготовки, «Полигон» и CASEVAC."],
      ["open-campaign", "Кампания", "Последовательные этапы с переносом состояния батальона."],
      ["open-tutorial", "Обучение", "Пошаговый наставник по карте, приказам, COA, ISTAR и CASEVAC."],
      ["orbat-editor", "Редактор ОШС", "Штаты сторон для «Полигона»: состав, техника и вооружение."],
      ["ovt", "ОВТ", "Каталог образцов вооружения и военной техники."],
      ["play-map", "К карте / Продолжить", "Вернуться к текущей обстановке на карте."],
    ];
    for (const [action, label, hint] of items) {
      const b = button(doc, "mmd-btn mmd-menu-btn" + (action === "play-map" ? " mmd-menu-btn-secondary" : ""), null, action);
      b.appendChild(el(doc, "span", "mmd-menu-label", label));
      b.appendChild(el(doc, "span", "mmd-menu-hint", hint));
      list.appendChild(b);
    }
    v.appendChild(list);
  }

  // --- MDMP ---
  function ensurePlan() {
    if (state.plan) return state.plan;
    const w = world();
    const existing = w && (w.mdmpPlan ?? w.mdmp?.plan);
    if (existing && typeof existing === "object" && existing.allocations) {
      state.plan = JSON.parse(JSON.stringify(existing));
    } else {
      const side = w && (w.playerSide ?? w.side) === "rf" ? "rf" : "zsu";
      state.planSide = side;
      state.plan = createMdmpPlan({ side, prepBudgetMin: DEFAULT_PREP_BUDGET_MIN });
    }
    return state.plan;
  }

  function setBudget(min) {
    const plan = ensurePlan();
    const next = createMdmpPlan({ side: plan.side, posture: plan.posture, prepBudgetMin: min, ao: plan.ao });
    const res = allocateMdmpPrep(next, plan.allocations || {});
    if (!res.ok) state.prepMessage = "Бюджет " + min + " мин меньше уже распределённого времени — распределение сброшено.";
    else state.prepMessage = "";
    state.plan = next;
  }

  function renderMdmp() {
    const v = views.mdmp;
    clear(v);
    const plan = ensurePlan();

    const stepsNav = el(doc, "nav", "mmd-steps");
    attr(stepsNav, "aria-label", "Этапы MDMP");
    MDMP_UI_STEPS.forEach((s, i) => {
      const b = button(doc, "mmd-btn mmd-step-btn" + (i === state.mdmpStep ? " is-active" : ""), null, "mdmp-step", { "data-step": i });
      b.appendChild(el(doc, "span", "mmd-step-num", String(i + 1)));
      b.appendChild(el(doc, "span", "mmd-step-label", s.labelRu));
      if (i === state.mdmpStep) attr(b, "aria-current", "step");
      stepsNav.appendChild(b);
    });
    v.appendChild(stepsNav);

    const step = MDMP_UI_STEPS[state.mdmpStep];
    const card = el(doc, "div", "mmd-card");
    attr(card, "data-mdmp-step", step.id);
    card.appendChild(el(doc, "h3", "mmd-card-title", "Этап " + (state.mdmpStep + 1) + " из " + MDMP_UI_STEPS.length + ". " + step.labelRu));
    card.appendChild(el(doc, "p", "mmd-text", step.textRu));

    if (step.id === "mission") {
      const ao = plan.ao;
      const r = ao && Number.isFinite(ao.radiusM) ? Math.round(ao.radiusM) : null;
      card.appendChild(el(doc, "p", "mmd-kv", "Район операции (AO): " + (r ? "радиус " + r + " м" : "задан сценарием") + "."));
      card.appendChild(el(doc, "p", "mmd-kv", "Бюджет времени подготовки: " + plan.prepBudgetMin + " мин (" + (plan.prepBudgetMin / 60).toFixed(1).replace(".", ",") + " ч)."));
    }

    if (step.id === "situation") {
      const ul = el(doc, "ul", "mmd-list");
      for (const t of ["Местность и грунт: проходимость, укрытия, складки рельефа.", "Противник: состав, вероятные направления действий, средства разведки и огневой поддержки.", "Свои силы: численность, боекомплект, мораль, готовность техники.", "Условия: погода, время суток, видимость и связь."]) ul.appendChild(el(doc, "li", null, t));
      card.appendChild(ul);
    }

    if (step.id === "coa" || step.id === "sync") {
      card.appendChild(el(doc, "div", "mmd-subtitle", "Профиль действий"));
      const row = el(doc, "div", "mmd-chip-row");
      for (const [id, label] of Object.entries(MDMP_POSTURES)) {
        const b = button(doc, "mmd-btn mmd-chip" + (plan.posture === id ? " is-active" : ""), label, "posture", { "data-posture": id });
        attr(b, "aria-pressed", plan.posture === id ? "true" : "false");
        row.appendChild(b);
      }
      card.appendChild(row);
      card.appendChild(el(doc, "p", "mmd-kv", "Выбран профиль: «" + (plan.postureLabelRu ?? MDMP_POSTURES[plan.posture] ?? "") + "»."));
    }

    if (step.id === "prep") {
      const budgetRow = el(doc, "div", "mmd-chip-row");
      attr(budgetRow, "data-prep-budget-row", "1");
      for (const m of PREP_BUDGET_CHOICES_MIN) {
        const b = button(doc, "mmd-btn mmd-chip" + (plan.prepBudgetMin === m ? " is-active" : ""), (m / 60).toString().replace(".", ",") + " ч", "budget", { "data-budget-min": m });
        budgetRow.appendChild(b);
      }
      card.appendChild(el(doc, "div", "mmd-subtitle", "Бюджет подготовки"));
      card.appendChild(budgetRow);

      const summary = el(doc, "p", "mmd-kv mmd-prep-summary",
        "Бюджет: " + plan.prepBudgetMin + " мин · израсходовано " + plan.prepSpentMin + " мин · остаток " + plan.prepRemainingMin + " мин.");
      attr(summary, "data-prep-summary", "1");
      card.appendChild(summary);
      if (state.prepMessage) card.appendChild(el(doc, "p", "mmd-warn", state.prepMessage));

      const acts = el(doc, "div", "mmd-acts");
      for (const a of Object.values(MDMP_PREP_ACTIVITIES)) {
        const n = (plan.allocations && plan.allocations[a.id]) || 0;
        const row = el(doc, "div", "mmd-act");
        attr(row, "data-activity", a.id);
        const info = el(doc, "div", "mmd-act-info");
        info.appendChild(el(doc, "div", "mmd-act-name", a.labelRu));
        info.appendChild(el(doc, "div", "mmd-act-effect", a.costMin + " мин за ед. · " + a.effectRu + " · не более " + a.maxUnits));
        row.appendChild(info);
        const ctl = el(doc, "div", "mmd-act-ctl");
        const minus = button(doc, "mmd-btn mmd-stepper", "−", "prep-minus", { "data-activity": a.id, "aria-label": "Уменьшить: " + a.labelRu });
        if (n <= 0) minus.disabled = true;
        const cnt = el(doc, "span", "mmd-act-count", String(n));
        attr(cnt, "data-activity-count", a.id);
        const plus = button(doc, "mmd-btn mmd-stepper", "+", "prep-plus", { "data-activity": a.id, "aria-label": "Увеличить: " + a.labelRu });
        if (n >= a.maxUnits || plan.prepRemainingMin < a.costMin) plus.disabled = true;
        ctl.appendChild(minus);
        ctl.appendChild(cnt);
        ctl.appendChild(plus);
        row.appendChild(ctl);
        acts.appendChild(row);
      }
      card.appendChild(acts);

      const eff = plan.effects || {};
      card.appendChild(el(doc, "p", "mmd-kv",
        "Эффекты: разведанность " + (eff.reconLevel ?? 0) + "/3, инженерное оборудование " + (eff.fortificationLevel ?? 0) +
        "/3, минные участки " + (eff.minefieldSections ?? 0) + ", ретрансляторы " + (eff.commsRelays ?? 0) +
        ", слаженность " + (eff.rehearsalLevel ?? 0) + "/3, выкладка БК +" + (eff.ammoForwardPct ?? 0) +
        "%, пункты сбора раненых " + (eff.casevacPosts ?? 0) + "."));
    }
    v.appendChild(card);

    const nav = el(doc, "div", "mmd-nav-row");
    const prev = button(doc, "mmd-btn", "‹ Предыдущий этап", "mdmp-prev");
    if (state.mdmpStep === 0) prev.disabled = true;
    const next = button(doc, "mmd-btn", "Следующий этап ›", "mdmp-next");
    if (state.mdmpStep >= MDMP_UI_STEPS.length - 1) next.disabled = true;
    nav.appendChild(prev);
    nav.appendChild(next);
    v.appendChild(nav);

    // «Полигон» — именно в доктринальном режиме MDMP.
    const qb = el(doc, "div", "mmd-card mmd-card-accent");
    qb.appendChild(el(doc, "h3", "mmd-card-title", "Полигон"));
    qb.appendChild(el(doc, "p", "mmd-text", "Учебный бой батальона на батальон: место, состав сторон, задачи, управление, дистанция начала и условия победы."));
    qb.appendChild(button(doc, "mmd-btn mmd-primary", "Полигон", "quick-battle"));
    v.appendChild(qb);

    v.appendChild(renderCasevacBlock());
  }

  function currentStaging() {
    if (state.stagingExplicit) return state.staging;
    const fromWorld = readWorldStaging(world());
    return fromWorld === undefined ? null : fromWorld;
  }

  function renderCasevacBlock() {
    const block = el(doc, "div", "mmd-card mmd-casevac");
    attr(block, "data-casevac-block", "1");
    block.appendChild(el(doc, "h3", "mmd-card-title", "Планирование CASEVAC"));
    block.appendChild(el(doc, "p", "mmd-text", "Задайте пункт стабилизации (стабпункт) и позицию медмашины старшего начальника на карте. Если точки не указаны, используется тыл по умолчанию."));
    const st = currentStaging();
    const stab = st && typeof st === "object" ? formatPointMgrs(st.stabPoint) : (typeof st === "string" ? null : null);
    const med = st && typeof st === "object" ? formatPointMgrs(st.medevac ?? st.medevacVehicle ?? st.medevacPoint) : null;
    const grid = el(doc, "div", "mmd-casevac-grid");
    const a = el(doc, "div", "mmd-casevac-item");
    a.appendChild(el(doc, "div", "mmd-casevac-label", "Стабпункт"));
    const av = el(doc, "div", "mmd-casevac-value" + (stab ? "" : " is-default"), stab ? stab : "Тыл по умолчанию");
    attr(av, "data-casevac-stab", "1");
    a.appendChild(av);
    const b = el(doc, "div", "mmd-casevac-item");
    b.appendChild(el(doc, "div", "mmd-casevac-label", "Медмашина старшего начальника"));
    const bv = el(doc, "div", "mmd-casevac-value" + (med ? "" : " is-default"), med ? med : "Тыл по умолчанию");
    attr(bv, "data-casevac-medevac", "1");
    b.appendChild(bv);
    grid.appendChild(a);
    grid.appendChild(b);
    block.appendChild(grid);
    const btns = el(doc, "div", "mmd-casevac-btns");
    btns.appendChild(button(doc, "mmd-btn", "Указать стабпункт на карте", "pick-stab"));
    btns.appendChild(button(doc, "mmd-btn", "Указать позицию медмашины на карте", "pick-medevac"));
    btns.appendChild(button(doc, "mmd-btn mmd-danger", "Сбросить в тыл по умолчанию", "reset-casevac"));
    block.appendChild(btns);
    return block;
  }

  // --- Кампания ---
  function campaignData() {
    const c = readWorldCampaign(world());
    const base = c ?? createCampaignState({ mode: "historical" });
    let stages = [];
    if (c && Array.isArray(c.stagesPlanned) && c.stagesPlanned.length) stages = c.stagesPlanned;
    else if (c && Array.isArray(c.stages) && c.stages.length) stages = c.stages;
    else {
      const w = world();
      if (w && Array.isArray(w.campaignStages) && w.campaignStages.length) stages = w.campaignStages;
      else stages = DEFAULT_CAMPAIGN_STAGES;
    }
    return { campaign: base, hasState: !!c, stages: stages.map(normalizeStage) };
  }

  function renderCampaign() {
    const v = views.campaign;
    clear(v);
    const { campaign, hasState, stages } = campaignData();
    const summary = getCampaignSummary(campaign);
    const done = summary.stagesCompleted ?? 0;

    const sum = el(doc, "div", "mmd-card");
    attr(sum, "data-campaign-summary", "1");
    sum.appendChild(el(doc, "h3", "mmd-card-title", "Сводка командира батальона"));
    const tier = computeTrustTier(summary.trust ?? campaign.trust ?? 50);
    const rows = [
      ["Режим", summary.modeLabelRu ?? "—"],
      ["Завершено этапов", String(done) + " из " + stages.length],
      ["Рейтинг батальона", summary.cumulativeBattalionRating === null || summary.cumulativeBattalionRating === undefined ? "— (этапы ещё не пройдены)" : summary.cumulativeBattalionRating + "/100"],
      ["Доверие штаба", (summary.trust ?? "—") + " (" + tier.labelRu + ")"],
      ["Личный состав в строю", String(summary.personnelAvailable ?? 0)],
      ["На лечении", String(summary.hospitalized ?? 0)],
      ["Безвозвратные потери", String(summary.fallen ?? 0)],
      ["Очки победы (ОП)", "ЗСУ " + (summary.victoryPoints?.zsu ?? 0) + " · ВС РФ " + (summary.victoryPoints?.rf ?? 0)],
    ];
    const dl = el(doc, "dl", "mmd-dl");
    for (const [k, val] of rows) {
      dl.appendChild(el(doc, "dt", null, k));
      dl.appendChild(el(doc, "dd", null, val));
    }
    sum.appendChild(dl);
    if (!hasState) sum.appendChild(el(doc, "p", "mmd-muted", "Кампания ещё не начата — показаны исходные значения."));
    v.appendChild(sum);

    if (!state.selectedStageId || !stages.some((s) => s.id === state.selectedStageId)) {
      state.selectedStageId = (stages[Math.min(done, stages.length - 1)] || stages[0] || {}).id ?? null;
    }

    const listCard = el(doc, "div", "mmd-card");
    listCard.appendChild(el(doc, "h3", "mmd-card-title", "Этапы кампании"));
    const list = el(doc, "div", "mmd-stage-list");
    attr(list, "role", "listbox");
    stages.forEach((s, i) => {
      const status = s.statusRu ?? (i < done ? "Завершён" : i === done ? "Текущий" : "Впереди");
      const b = button(doc, "mmd-btn mmd-stage" + (s.id === state.selectedStageId ? " is-active" : ""), null, "select-stage", { "data-stage-id": s.id });
      attr(b, "role", "option");
      attr(b, "aria-selected", s.id === state.selectedStageId ? "true" : "false");
      const head = el(doc, "span", "mmd-stage-head");
      head.appendChild(el(doc, "span", "mmd-stage-name", (i + 1) + ". " + s.nameRu));
      head.appendChild(el(doc, "span", "mmd-stage-status", status));
      b.appendChild(head);
      if (s.objectiveRu) b.appendChild(el(doc, "span", "mmd-stage-objective", s.objectiveRu));
      list.appendChild(b);
    });
    listCard.appendChild(list);
    listCard.appendChild(button(doc, "mmd-btn mmd-primary", "Запустить выбранный этап", "launch-stage"));
    v.appendChild(listCard);

    const rules = el(doc, "details", "mmd-card mmd-rules");
    rules.appendChild(el(doc, "summary", "mmd-subtitle", "Перенос состояния между этапами"));
    const ul = el(doc, "ul", "mmd-list");
    for (const t of BETWEEN_STAGE_MEDICAL_RULES_RU) ul.appendChild(el(doc, "li", null, t));
    rules.appendChild(ul);
    v.appendChild(rules);
  }

  // --- Обучение ---
  function renderTutorial() {
    const v = views.tutorial;
    clear(v);
    const i = state.tutorialStep;
    const s = TUTORIAL_STEPS[i];
    const ind = el(doc, "div", "mmd-tutorial-indicator", "Шаг " + (i + 1) + " из " + TUTORIAL_STEPS.length);
    attr(ind, "data-tutorial-indicator", "1");
    v.appendChild(ind);
    const dots = el(doc, "div", "mmd-dots");
    TUTORIAL_STEPS.forEach((_, k) => dots.appendChild(el(doc, "span", "mmd-dot" + (k === i ? " is-active" : ""))));
    v.appendChild(dots);
    const card = el(doc, "div", "mmd-card");
    attr(card, "data-tutorial-step", s.id);
    card.appendChild(el(doc, "h3", "mmd-card-title", s.titleRu));
    card.appendChild(el(doc, "p", "mmd-text", s.textRu));
    v.appendChild(card);
    const nav = el(doc, "div", "mmd-nav-row");
    const prev = button(doc, "mmd-btn", "Назад", "tutorial-prev");
    if (i === 0) prev.disabled = true;
    const next = button(doc, "mmd-btn mmd-primary", "Далее", "tutorial-next");
    if (i >= TUTORIAL_STEPS.length - 1) next.disabled = true;
    nav.appendChild(prev);
    nav.appendChild(next);
    v.appendChild(nav);
    v.appendChild(button(doc, "mmd-btn mmd-practice", "Перейти к практике на карте", "tutorial-practice"));
  }

  function render() {
    if (state.destroyed) return;
    titleEl.textContent = VIEW_TITLES[state.view];
    attr(overlay, "data-view", state.view);
    if (state.view === "main") backBtn.setAttribute("hidden", "");
    else backBtn.removeAttribute("hidden");
    backBtn.hidden = state.view === "main";
    for (const v of MENU_MDMP_VIEWS) {
      const on = v === state.view;
      views[v].hidden = !on;
      if (on) views[v].removeAttribute("hidden");
      else views[v].setAttribute("hidden", "");
    }
    if (state.view === "main") renderMain();
    else if (state.view === "mdmp") renderMdmp();
    else if (state.view === "campaign") renderCampaign();
    else if (state.view === "tutorial") renderTutorial();
    if (body) body.scrollTop = 0;
  }

  function setOpen(flag) {
    state.open = !!flag;
    overlay.hidden = !state.open;
    if (state.open) overlay.removeAttribute("hidden");
    else overlay.setAttribute("hidden", "");
    attr(overlay, "aria-hidden", state.open ? "false" : "true");
  }

  function open(view) {
    if (state.destroyed) return;
    const v = MENU_MDMP_VIEWS.includes(view) ? view : "main";
    state.view = v;
    setOpen(true);
    render();
  }
  function close() {
    if (state.destroyed) return;
    setOpen(false);
  }

  // --- действия ---
  function changePrep(activityId, delta) {
    const plan = ensurePlan();
    const res = allocateMdmpPrep(plan, { [activityId]: delta });
    state.prepMessage = res.ok ? "" : (res.reason || "Распределение отклонено.");
  }

  function handle(action, node) {
    switch (action) {
      case "close": close(); break;
      case "back-menu": state.view = "main"; render(); break;
      case "historical":
        close();
        if (typeof o.onStartScenario === "function") safeCall(o.onStartScenario, "hostomel");
        else safeCall(o.onPlayMap);
        break;
      case "open-mdmp": state.view = "mdmp"; render(); break;
      case "open-campaign": state.view = "campaign"; render(); break;
      case "open-tutorial": state.view = "tutorial"; state.tutorialStep = 0; render(); break;
      case "orbat-editor": {
        close();
        if (orbatEditor && typeof orbatEditor.close === "function") { try { orbatEditor.close(); } catch (_) { /* уже закрыт */ } }
        orbatEditor = openOrbatEditor({
          doc,
          container: doc.body || rootEl,
          structures: listSandboxStructures(),
          onClose: () => { orbatEditor = null; open("main"); },
          onSaved: () => {},
        });
        break;
      }
      case "ovt": close(); safeCall(o.onOpenOvt); break;
      case "play-map": close(); safeCall(o.onPlayMap); break;
      case "mdmp-step": {
        const i = Number(node.getAttribute("data-step"));
        if (Number.isInteger(i) && i >= 0 && i < MDMP_UI_STEPS.length) state.mdmpStep = i;
        render();
        break;
      }
      case "mdmp-prev": state.mdmpStep = Math.max(0, state.mdmpStep - 1); render(); break;
      case "mdmp-next": state.mdmpStep = Math.min(MDMP_UI_STEPS.length - 1, state.mdmpStep + 1); render(); break;
      case "posture": setMdmpPosture(ensurePlan(), node.getAttribute("data-posture")); render(); break;
      case "budget": setBudget(Number(node.getAttribute("data-budget-min"))); render(); break;
      case "prep-plus": changePrep(node.getAttribute("data-activity"), 1); render(); break;
      case "prep-minus": changePrep(node.getAttribute("data-activity"), -1); render(); break;
      case "quick-battle": close(); safeCall(o.onOpenQuickBattle); break;
      case "pick-stab": close(); safeCall(o.onBeginPickCasevacPoint, "stabPoint"); break;
      case "pick-medevac": close(); safeCall(o.onBeginPickCasevacPoint, "medevac"); break;
      case "reset-casevac":
        state.stagingExplicit = true;
        state.staging = null;
        safeCall(o.onSetCasevacStaging, null);
        render();
        break;
      case "select-stage": state.selectedStageId = node.getAttribute("data-stage-id"); render(); break;
      case "launch-stage": {
        const id = state.selectedStageId;
        if (id) { close(); safeCall(o.onStartScenario, id); }
        break;
      }
      case "tutorial-prev": state.tutorialStep = Math.max(0, state.tutorialStep - 1); render(); break;
      case "tutorial-next": state.tutorialStep = Math.min(TUTORIAL_STEPS.length - 1, state.tutorialStep + 1); render(); break;
      case "tutorial-practice": close(); safeCall(o.onPlayMap); break;
      default: break;
    }
  }

  function onClick(ev) {
    if (state.destroyed || !state.open) return;
    const node = closestAction(ev && ev.target, overlay);
    if (!node) return;
    if (node.disabled) return;
    handle(node.getAttribute("data-mmd"), node);
  }
  overlay.addEventListener("click", onClick);

  render();
  setOpen(false);

  return {
    open,
    close,
    isOpen() { return !state.destroyed && state.open; },
    getView() { return state.view; },
    setCasevacPreview(staging) {
      if (state.destroyed) return;
      state.stagingExplicit = true;
      state.staging = staging === undefined ? null : staging;
      if (state.view === "mdmp") render();
    },
    getMdmpPlan() { return state.plan ? JSON.parse(JSON.stringify(state.plan)) : null; },
    getSelectedStageId() { return state.selectedStageId; },
    element: overlay,
    destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      state.open = false;
      overlay.removeEventListener("click", onClick);
      if (overlay.parentNode && overlay.parentNode.removeChild) overlay.parentNode.removeChild(overlay);
      else if (typeof overlay.remove === "function") overlay.remove();
    },
  };
}

export default mountMenuMdmpUI;

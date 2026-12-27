import { COMBAT_TYPES, TRANSITION_MODES, buildDoctrineBattleConfig } from "../engine/mission_doctrine.js";
// ui/menu_tablet.js — Dark Tactical Command UI «цифровой штабной планшет»:
// «Живой командный пункт» поверх существующего главного меню (#menu / #startMenu),
// экран «Выбор сценария», фикс памятки правил (#rulesModal) и компактные плашки секторов 2.5D ТВД.
// Модуль ничего не клонирует и не удаляет: исходные кнопки остаются в DOM со своими обработчиками,
// новые кнопки командного пункта проксируют нажатия на них.

export const VICTORY_MODES = [
  { id: "historical", label: "Исторический" },
  { id: "annihilation", label: "Уничтожение" },
  { id: "capture", label: "Захват" },
];

export const BUILTIN_SCENARIOS = [
  {
    id: "tutorial_full_mechanics",
    title: "Курс командира: все механики FragO",
    shortTitle: "Обучение (все механики)",
    category: "tutorial",
    difficulty: "easy",
    difficultyLabel: "Обучение / Лёгкая",
    scaleLabel: "Малый (5 vs 3, 18 ходов)",
    date: "Февраль 2022 (полигон Буча — Ворзель)",
    defaultMode: "zsu",
    brief: "Учебный полигон Буча — Ворзель: пошаговый курс по всем механикам игры — 2D/2.5D и слои, радиальное меню, разведка и туман войны, окапывание, мины, огонь, ОВгП и дым, логистика, MDMP/TLP и AAR.",
    objectives: [
      "Освоить перемещение, слои карты и радиальное меню приказов",
      "Провести разведку с учётом тумана войны",
      "Применить окапывание, мины и огневую поддержку",
      "Пройти цикл планирования MDMP/TLP и разбор AAR",
    ],
    mechanics: ["2D/2.5D + слои", "Радиальное меню", "Разведка / FOW", "Окопы (4 уровня)", "Управляемые мины", "ОВгП + дым", "Логистика / 5 шкал"],
  },
  {
    id: "hostomel_2022_02_24",
    title: "Гостомель, 24.02.2022 (Аэродром «Антонов»)",
    shortTitle: "Гостомель (24.02.2022)",
    category: "historical",
    difficulty: "medium",
    difficultyLabel: "Средняя сложность",
    scaleLabel: "Средний (6 vs 6, 33 хода)",
    date: "24.02.2022 · 11:00",
    defaultMode: "zsu",
    brief: "Первый день вторжения: вертолётный десант РФ высаживается на ВПП аэродрома «Антонов» в Гостомеле, рассчитывая принять транспортные самолёты. Силы обороны ЗСУ контратакуют, чтобы удержать аэродром и не допустить высадки основных сил.",
    objectives: [
      "ЗСУ: не дать противнику закрепиться на ВПП и удержать ключевые объекты аэродрома",
      "РФ: удержать зону высадки до подхода основных сил",
      "Учитывать погоду VWTF, туман войны, боекомплект и мораль",
    ],
    mechanics: ["Бой за ВПП", "Погода VWTF", "Туман войны", "Огонь и мораль"],
  },
  {
    id: "irpin_m07_bridge_2022",
    title: "Рубеж на р. Ирпень: мост М-07 (27.02.2022)",
    shortTitle: "Мост М-07 (27.02.2022)",
    category: "historical",
    difficulty: "medium",
    difficultyLabel: "Средняя сложность",
    scaleLabel: "Средний (9 vs 10, 24 хода)",
    date: "27.02.2022 · 08:30",
    defaultMode: "zsu",
    brief: "Оборона переправы через р. Ирпень на Варшавской трассе М-07: подготовленные позиции, засады ПТРК и управляемые противотанковые минные поля против наступающего авангарда колонны РФ.",
    objectives: [
      "ЗСУ: удержать переправу и не допустить прорыва авангарда через мост",
      "РФ: захватить мост и плацдарм на противоположном берегу",
      "Грамотно применять управляемые мины, засады ПТРК и заявки ОВгП",
    ],
    mechanics: ["Оборона переправы", "Управляемые ПТ-мины", "Засады ПТРК", "ОВгП (3 заявки)"],
  },
  {
    id: "moshchun_2022",
    title: "Битва за Мощун: форсирование р. Ирпень (11–14.03.2022)",
    shortTitle: "Битва за Мощун (03.2022)",
    category: "historical",
    difficulty: "hard",
    difficultyLabel: "Высокая сложность",
    scaleLabel: "Крупный (14 vs 16, 30 ходов)",
    date: "12.03.2022 · 07:00",
    defaultMode: "zsu",
    brief: "Крупное общевойсковое сражение батальонного уровня: оборона укреплённого Мощуна и прилегающего леса под плотным огнём 122/152 мм, разрушение укрытий, минные поля, разграждение и контратаки резервов.",
    objectives: [
      "ЗСУ: удержать Мощун, сохранить укрепления и контратаковать резервом",
      "РФ: форсировать р. Ирпень и овладеть селом",
      "Планировать бой по MDMP, беречь боекомплект и управлять разграждением",
    ],
    mechanics: ["Масштаб батальона", "Укрепления (4 ур.)", "Разрушение 122/152 мм", "Минная война", "ОВгП (4 заявки)", "MDMP"],
  },
];

const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

function isShown(el) {
  if (!el) return false;
  if (el.hidden) return false;
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
  if (el.style && el.style.display === "none") return false;
  if (cs && cs.display === "none") return false;
  return true;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function findMenuRoot(opt) {
  if (opt && typeof opt === "object" && opt.nodeType === 1) return opt;
  if (typeof opt === "string") return document.querySelector(opt);
  return $("startMenu") || $("menu");
}

function normalizeScenarios(list) {
  const src = Array.isArray(list) ? list : list && Array.isArray(list.missions) ? list.missions : null;
  if (!src || !src.length) return BUILTIN_SCENARIOS.map((s) => ({ ...s }));
  return src.map((m) => {
    const base = BUILTIN_SCENARIOS.find((b) => b.id === m.id) || {};
    return {
      ...base,
      ...m,
      brief: m.brief || m.historicalBrief || base.brief || m.summary || "",
      objectives: m.objectives || m.trainingObjectives || base.objectives || m.mechanics || [],
    };
  });
}

/* ------------------------------------------------------------------------- */
/* Компактные плашки секторов 2.5D ТВД                                         */
/* Плашки секторов рисуются в текстуры 360×104 (спрайты Three.js). Уменьшаем    */
/* содержимое текстуры перед загрузкой в GPU — без правок рендерера.            */
/* ------------------------------------------------------------------------- */

const BADGE_W = 360;
const BADGE_H = 104;

function compactBadgeSource(src, scale) {
  try {
    if (!src || typeof HTMLCanvasElement === "undefined" || !(src instanceof HTMLCanvasElement)) return;
    if (src.width !== BADGE_W || src.height !== BADGE_H) return;
    if (src.__mtBadgeCompact) return;
    const ctx = src.getContext("2d");
    if (!ctx) return;
    const tmp = document.createElement("canvas");
    tmp.width = BADGE_W;
    tmp.height = BADGE_H;
    tmp.getContext("2d").drawImage(src, 0, 0);
    src.__mtBadgeCompact = true;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, BADGE_W, BADGE_H);
    ctx.translate(BADGE_W / 2, BADGE_H / 2);
    ctx.scale(scale, scale);
    ctx.globalAlpha = 0.9;
    ctx.drawImage(tmp, -BADGE_W / 2, -BADGE_H / 2);
    ctx.restore();
  } catch (_) { /* плашки остаются исходными */ }
}

export function installCompactTvdBadges(options = {}) {
  if (typeof window === "undefined") return () => {};
  if (window.__mtCompactBadges) return window.__mtCompactBadges;
  const scale = typeof options.scale === "number" ? options.scale : 0.76;
  const restores = [];
  for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!C || !C.prototype) continue;
    for (const name of ["texImage2D", "texSubImage2D"]) {
      const orig = C.prototype[name];
      if (typeof orig !== "function") continue;
      C.prototype[name] = function (...args) {
        const last = args[args.length - 1];
        if (last && last instanceof HTMLCanvasElement) compactBadgeSource(last, scale);
        else if (args.length > 6 && args[6] instanceof HTMLCanvasElement) compactBadgeSource(args[6], scale);
        return orig.apply(this, args);
      };
      restores.push(() => { C.prototype[name] = orig; });
    }
  }
  const uninstall = () => { restores.forEach((f) => f()); window.__mtCompactBadges = null; };
  window.__mtCompactBadges = uninstall;
  return uninstall;
}

/* ------------------------------------------------------------------------- */
/* Памятка правил                                                             */
/* ------------------------------------------------------------------------- */

export function fixRulesModal(modal) {
  const m = modal || $("rulesModal");
  if (!m) return null;
  m.classList.add("mt-rules-fixed");
  const box = m.querySelector(".rules-box, .rules-card");
  if (box && !box.querySelector(".rules-foot, .mt-rules-foot")) {
    const close = box.querySelector("#rulesModalClose, [data-rules-close]");
    if (close) {
      const foot = document.createElement("div");
      foot.className = "rules-foot mt-rules-foot";
      close.parentNode.insertBefore(foot, close);
      foot.appendChild(close);
    }
  }
  return m;
}

/* ------------------------------------------------------------------------- */
/* Экран выбора сценария                                                      */
/* ------------------------------------------------------------------------- */

let activeSelector = null;

export function closeScenarioSelector() {
  if (activeSelector) activeSelector.close();
}

export function openScenarioSelector(options = {}) {
  if (typeof document === "undefined") return null;
  if (activeSelector) activeSelector.close();
  const opts = options || {};
  const scenarios = normalizeScenarios(opts.scenarios);
  const sel = {
    scenarioId: opts.scenarioId || (scenarios.find((s) => s.id === "hostomel_2022_02_24") || scenarios[0] || {}).id || null,
    victoryMode: opts.victoryMode || currentVictoryMode() || "historical",
    side: opts.side === "rf" ? "rf" : "zsu",
    opponent: opts.opponent === "hotseat" ? "hotseat" : "ai",
  };
  if (!scenarios.some((s) => s.id === sel.scenarioId) && scenarios[0]) sel.scenarioId = scenarios[0].id;

  const back = document.createElement("div");
  back.className = "mt-scenario-backdrop";
  back.setAttribute("role", "dialog");
  back.setAttribute("aria-modal", "true");
  back.setAttribute("aria-label", "Выбор сценария");
  back.innerHTML = `
    <div class="mt-scenario">
      <span class="mt-scenario-grip" aria-hidden="true"></span>
      <div class="mt-scenario-head">
        <h2><small>Быстрый бой</small>Выбор сценария</h2>
        <button type="button" class="mt-scenario-close" aria-label="Закрыть">×</button>
      </div>
      <div class="mt-scenario-body">
        <div class="mt-scenario-list" role="listbox" aria-label="Сценарии"></div>
        <div class="mt-dossier"></div>
      </div>
      <div class="mt-scenario-foot">
        <button type="button" class="mt-cancel">Отмена</button>
        <button type="button" class="mt-launch">Начать бой</button>
      </div>
    </div>`;
  document.body.appendChild(back);

  const listEl = back.querySelector(".mt-scenario-list");
  const dossier = back.querySelector(".mt-dossier");
  const launchBtn = back.querySelector(".mt-launch");
  let closed = false;
  let launching = false;

  const current = () => scenarios.find((s) => s.id === sel.scenarioId) || scenarios[0] || {};

  function renderList() {
    listEl.innerHTML = scenarios.map((s) => `
      <button type="button" class="mt-scn-item" role="option" data-scn="${esc(s.id)}" aria-selected="${s.id === sel.scenarioId ? "true" : "false"}">
        <strong>${esc(s.shortTitle || s.title || s.id)}</strong>
        <small>${esc(s.difficultyLabel || "")}</small>
      </button>`).join("");
  }

  function seg(name, items, value) {
    return `<div class="mt-seg" role="radiogroup" aria-label="${esc(name)}">` + items.map((it) => `
      <button type="button" role="radio" data-group="${esc(it.group)}" data-val="${esc(it.id)}" class="${esc(it.cls || "")}" aria-checked="${it.id === value ? "true" : "false"}"${it.disabled ? " disabled" : ""}>${esc(it.label)}</button>`).join("") + "</div>";
  }

  function renderDossier() {
    const s = current();
    const diff = s.difficulty || "medium";
    const objectives = Array.isArray(s.objectives) ? s.objectives : [];
    const tutorial = s.category === "tutorial";
    dossier.innerHTML = `
      <div class="mt-dossier-head">
        <h3 class="mt-dossier-title">${esc(s.title || s.shortTitle || s.id)}</h3>
        <div class="mt-dossier-meta">
          <span class="mt-badge diff-${esc(diff)}" data-mt="difficulty">Сложность: ${esc(s.difficultyLabel || diff)}</span>
          ${s.date ? `<span class="mt-badge">${esc(s.date)}</span>` : ""}
          ${s.scaleLabel ? `<span class="mt-badge">${esc(s.scaleLabel)}</span>` : ""}
        </div>
      </div>
      <div class="mt-dossier-brief">
        <section class="mt-block" data-mt="brief"><h3>Историческая справка</h3><p>${esc(s.brief || s.summary || "Справка не указана.")}</p></section>
        <section class="mt-block" data-mt="objectives"><h3>Учебные цели</h3>${objectives.length ? "<ul>" + objectives.map((o) => "<li>" + esc(o) + "</li>").join("") + "</ul>" : "<p>—</p>"}</section>
      </div>
      <div class="mt-dossier-opts">
        <div class="mt-opt"><span class="mt-opt-label">Режим победы</span>
          ${seg("Режим победы", VICTORY_MODES.map((v) => ({ ...v, group: "victory" })), sel.victoryMode)}
        </div>
        <div class="mt-opt"><span class="mt-opt-label">Сторона</span>
          ${seg("Сторона", [
            { id: "zsu", label: "ЗСУ", group: "side", cls: "side-zsu", disabled: sel.opponent === "hotseat" },
            { id: "rf", label: "РФ", group: "side", cls: "side-rf", disabled: sel.opponent === "hotseat" },
          ], sel.side)}
          ${tutorial ? '<span class="mt-opt-note">Учебный курс рассчитан на сторону ЗСУ.</span>' : ""}
        </div>
        <div class="mt-opt"><span class="mt-opt-label">Противник</span>
          ${seg("Противник", [
            { id: "ai", label: "ИИ", group: "opponent" },
            { id: "hotseat", label: "Hotseat (вдвоём)", group: "opponent" },
          ], sel.opponent)}
          <span class="mt-opt-note">${sel.opponent === "hotseat" ? "Оба игрока ходят на одном устройстве по очереди." : "Противник управляется ИИ."}</span>
        </div>
      </div>`;
  }

  function render() { renderList(); renderDossier(); }

  function getSelection() {
    const s = current();
    const mode = sel.opponent === "hotseat" ? "hotseat" : sel.side;
    return { scenarioId: sel.scenarioId, scenario: s, victoryMode: sel.victoryMode, side: sel.side, opponent: sel.opponent, mode };
  }

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    back.remove();
    if (activeSelector === api) activeSelector = null;
    if (typeof opts.onClose === "function") opts.onClose();
  }

  function onKey(e) {
    if (e.key === "Escape") { e.stopPropagation(); close(); }
  }

  async function launch() {
    if (launching) return;
    const selection = getSelection();
    if (typeof opts.onSelect === "function") opts.onSelect(selection);
    launching = true;
    launchBtn.disabled = true;
    try {
      const cb = opts.onLaunchScenario || opts.onLaunch;
      if (typeof cb === "function") {
        await cb(selection);
      } else {
        await launchViaGame(selection);
      }
      close();
    } catch (err) {
      launching = false;
      launchBtn.disabled = false;
      if (typeof opts.onError === "function") opts.onError(err);
      else console.warn("menu_tablet: не удалось запустить сценарий", err);
    }
  }

  back.addEventListener("click", (e) => {
    if (e.target === back) { close(); return; }
    const t = e.target.closest("button");
    if (!t || !back.contains(t)) return;
    if (t.classList.contains("mt-scenario-close") || t.classList.contains("mt-cancel")) { close(); return; }
    if (t.classList.contains("mt-launch")) { launch(); return; }
    if (t.dataset.scn) { sel.scenarioId = t.dataset.scn; render(); return; }
    if (t.dataset.group && !t.disabled) {
      const g = t.dataset.group;
      if (g === "victory") sel.victoryMode = t.dataset.val;
      if (g === "side") sel.side = t.dataset.val;
      if (g === "opponent") sel.opponent = t.dataset.val;
      renderDossier();
    }
  });
  document.addEventListener("keydown", onKey, true);

  const api = {
    el: back,
    close,
    getSelection,
    update(patch = {}) {
      if (patch.scenarioId) sel.scenarioId = patch.scenarioId;
      if (patch.victoryMode) sel.victoryMode = patch.victoryMode;
      if (patch.side) sel.side = patch.side;
      if (patch.opponent) sel.opponent = patch.opponent;
      render();
      return getSelection();
    },
  };
  activeSelector = api;
  render();
  return api;
}

function currentVictoryMode() {
  const b = typeof document !== "undefined" ? document.querySelector("[data-victory-mode].active") : null;
  return b ? b.getAttribute("data-victory-mode") : null;
}

// Запасной запуск через существующие элементы и публичный API игры.
async function launchViaGame(selection) {
  const vmBtn = document.querySelector(`[data-victory-mode="${selection.victoryMode}"]`);
  if (vmBtn) vmBtn.click();
  const host = window.HostomelUI;
  if (host && typeof host.startScenario === "function") {
    await host.startScenario(selection.scenarioId, selection.mode);
    return;
  }
  if (selection.scenarioId === "hostomel_2022_02_24" && $("victoryModeStart")) {
    $("victoryModeStart").click();
    return;
  }
  throw new Error("Нет обработчика запуска сценария");
}

/* ------------------------------------------------------------------------- */
/* Главное меню — «Живой командный пункт»                                     */
/* ------------------------------------------------------------------------- */

export function initMenuTabletUI(options = {}) {
  if (typeof document === "undefined") return null;
  const opts = options || {};
  const menu = findMenuRoot(opts.menu || opts.root);
  if (!menu) return null;
  if (menu.__mtController) return menu.__mtController;

  const resumeBtn = $("menuResume");
  const loadBtn = $("menuLoad");
  const campaignBtn = $("openCampaignBtn") || $("menuGoTvd");
  const lbsBtn = $("openLbsBtn");
  const editorBtn = $("openUnitEditor");
  const rulesBtn = $("openRulesModal");

  menu.classList.add("menu-tablet-active");
  // Командный пункт может уже стоять в статической разметке index.html (чтобы старое меню не мелькало при загрузке).
  const legacy = Array.from(menu.children).filter((ch) => !ch.classList.contains("mt-cp"));
  legacy.forEach((ch) => {
    ch.classList.add("mt-legacy-hidden");
    ch.setAttribute("hidden", "");
    ch.setAttribute("inert", "");
  });

  const mpBtn = $("openMultiplayerBtn");
  const staticCp = menu.querySelector(":scope > .mt-cp");
  const cp = staticCp || document.createElement("div");
  cp.className = "mt-cp";
  cp.setAttribute("aria-label", "Живой командный пункт");
  if (!staticCp) cp.innerHTML = `
    <div class="mt-cp-top">
      <div class="mt-brand">
        <div class="mt-brand-mark" aria-hidden="true"><svg viewBox="0 0 28 28" width="26" height="26" fill="none"><rect x="3" y="6" width="22" height="16" rx="2.5" stroke="#c7d3b5" stroke-width="2" fill="rgba(163,177,138,0.18)"/><path d="M3 6l22 16M25 6L3 22" stroke="#c7d3b5" stroke-width="1.6"/></svg></div>
        <div class="mt-brand-text">
          <h1>FragO</h1>
          <span class="mt-kicker">Тактический варгейм · Единая логика наступления и обороны</span>
        </div>
      </div>
      <button type="button" class="mt-rules-corner" data-mt-act="rules" aria-label="Памятка правил" title="Памятка правил"><span>?<small>Правила</small></span></button>
    </div>
    <div class="mt-status" aria-live="polite">
      <span class="mt-chip"><i></i>Штаб · готов</span>
      <span class="mt-chip live" data-mt-status hidden><i></i><span></span></span>
    </div>
    <div class="mt-actions" role="group" aria-label="Режимы игры">
      <button type="button" class="mt-action mt-continue" data-mt-act="continue" hidden>
        <span class="mt-action-ico" aria-hidden="true">▶</span>
        <span class="mt-action-body"><strong>Продолжить</strong><small>Продолжить текущую или сохранённую партию</small></span>
        <span class="mt-action-arrow" aria-hidden="true">→</span>
      </button>
      <button type="button" class="mt-action mt-primary" data-mt-act="campaign">
        <span class="mt-action-ico" aria-hidden="true">⬡</span>
        <span class="mt-action-body"><strong>Исторический режим</strong><small>Битва за Киев · 2D-карта региона, MDMP и бои в AO</small></span>
        <span class="mt-action-arrow" aria-hidden="true">→</span>
      </button>
      <button type="button" class="mt-action" data-mt-act="multiplayer">
        <span class="mt-action-ico" aria-hidden="true">⚔</span>
        <span class="mt-action-body"><strong>Доктринальный режим <span class="mp-dev-badge" style="margin-left:6px;vertical-align:middle">В разработке</span></strong><small>PvP 1v1 · наступление и оборона · Hotseat-превью</small></span>
        <span class="mt-action-arrow" aria-hidden="true">→</span>
      </button>
    </div>
    <div class="mt-foot">
      <button type="button" class="mt-lbs-link" data-mt-act="orbat">❖ Редактор ОШС</button>
    </div>`;
  if (!staticCp) menu.appendChild(cp);

  const contBtn = cp.querySelector('[data-mt-act="continue"]');
  const statusChip = cp.querySelector("[data-mt-status]");

  function continueTarget() {
    if (isShown(resumeBtn)) return { el: resumeBtn, label: "Вернуться в бой", sub: "Продолжить текущую тактическую партию" };
    if (isShown(loadBtn) && !loadBtn.disabled) return { el: loadBtn, label: "Продолжить", sub: "Загрузить последнее автосохранение" };
    return null;
  }

  function refresh() {
    const t = continueTarget();
    const strong = contBtn.querySelector("strong");
    const small = contBtn.querySelector("small");
    if (t) {
      contBtn.hidden = false;
      contBtn.disabled = false;
      contBtn.removeAttribute("aria-disabled");
      strong.textContent = t.label;
      small.textContent = t.sub;
      contBtn.dataset.target = t.el.id;
    } else {
      contBtn.hidden = true;
      contBtn.disabled = true;
      contBtn.setAttribute("aria-disabled", "true");
      strong.textContent = "Продолжить";
      small.textContent = "Нет текущей или сохранённой партии";
      delete contBtn.dataset.target;
    }
    if (statusChip) {
      const txt = statusChip.querySelector("span");
      if (isShown(resumeBtn)) { statusChip.hidden = false; txt.textContent = "Идёт бой"; }
      else if (isShown(loadBtn)) { statusChip.hidden = false; txt.textContent = "Есть автосохранение"; }
      else statusChip.hidden = true;
    }
    fixRulesModal();
  }

  function openSelector(extra = {}) {
    let scenarios = extra.scenarios || opts.scenarios;
    if (!scenarios && typeof opts.getScenarios === "function") scenarios = opts.getScenarios();
    if (!scenarios && window.HostomelUI && window.HostomelUI.ui && window.HostomelUI.ui.scenariosIndex) {
      scenarios = window.HostomelUI.ui.scenariosIndex;
    }
    return openScenarioSelector({
      scenarios,
      onLaunchScenario: extra.onLaunchScenario || opts.onLaunchScenario,
      onLaunch: extra.onLaunch || opts.onLaunch,
      onSelect: extra.onSelect || opts.onSelect,
      onClose: extra.onClose,
      scenarioId: extra.scenarioId,
      side: extra.side,
      opponent: extra.opponent,
      victoryMode: extra.victoryMode,
    });
  }


  function openMultiplayerStub() {
    if (typeof document === "undefined") return null;
    const prev = document.getElementById("mpStubBackdrop");
    if (prev) prev.remove();

    const st = {
      role: "defender", // "defender" | "attacker"
      playerSide: "zsu", // "zsu" | "rf"
      combatType: "breakthrough",
      transitionMode: "from_depth",
    };

    const back = document.createElement("div");
    back.id = "mpStubBackdrop";
    back.className = "mp-stub-backdrop";
    back.setAttribute("role", "dialog");
    back.setAttribute("aria-modal", "true");
    back.setAttribute("aria-label", "Доктринальный режим");

    function renderModal() {
      const attackerSide = st.role === "attacker" ? st.playerSide : (st.playerSide === "rf" ? "zsu" : "rf");
      const cfg = buildDoctrineBattleConfig({
        combatType: st.combatType,
        transitionMode: st.transitionMode,
        attackerSide,
        playerSide: st.playerSide,
      });
      const atkTask = cfg.tasks[cfg.attackerSide];
      const defTask = cfg.tasks[cfg.defenderSide];

      back.innerHTML = `
        <div class="mp-stub-card">
          <div class="mp-stub-head">
            <h2>Доктринальный режим <span class="mp-dev-badge">В разработке · Hotseat-превью</span></h2>
            <button type="button" class="mp-stub-close" id="mpStubClose" aria-label="Закрыть">×</button>
          </div>
          <div class="mp-stub-body">
            <p class="mp-stub-lead">
              Сетевой режим 1v1 (игрок против игрока) находится в разработке. Бои проходят по тем же правилам наступления и обороны, что и в Историческом режиме — без скриптов и скрытых бонусов. Уже сейчас можно протестировать расстановку MDMP и бой вдвоём (Hotseat).
            </p>

            <div class="mp-stub-group">
              <span class="mp-stub-label">Ваша роль и сторона</span>
              <div class="mp-stub-pills">
                <button type="button" class="mdep-pill ${st.role === "defender" ? "active" : ""}" data-mp-role="defender">Оборона</button>
                <button type="button" class="mdep-pill ${st.role === "attacker" ? "active" : ""}" data-mp-role="attacker">Наступление</button>
                <button type="button" class="mdep-pill ${st.playerSide === "zsu" ? "active" : ""}" data-mp-side="zsu">ЗСУ</button>
                <button type="button" class="mdep-pill ${st.playerSide === "rf" ? "active" : ""}" data-mp-side="rf">РФ</button>
              </div>
            </div>

            <div class="mp-stub-group">
              <span class="mp-stub-label">Тип боя (определяется обстановкой)</span>
              <div class="mp-stub-pills">
                ${Object.values(COMBAT_TYPES).map((ct) =>
                  `<button type="button" class="mdep-pill ${ct.id === st.combatType ? "active" : ""}" data-mp-ct="${ct.id}">${esc(ct.nameRu)}</button>`
                ).join("")}
              </div>
            </div>

            <div class="mp-stub-group">
              <span class="mp-stub-label">Переход к бою</span>
              <div class="mp-stub-pills">
                ${Object.values(TRANSITION_MODES).map((tm) =>
                  `<button type="button" class="mdep-pill ${tm.id === st.transitionMode ? "active" : ""}" data-mp-tm="${tm.id}">${esc(tm.nameRu)}</button>`
                ).join("")}
              </div>
            </div>

            <div class="mp-stub-summary">
              <p><b style="color:#fca5a5">Наступление (${cfg.attackerSide.toUpperCase()}):</b> ${esc(atkTask.summaryRu)}</p>
              <p><b style="color:#93c5fd">Оборона (${cfg.defenderSide.toUpperCase()}):</b> ${esc(defTask.summaryRu)}</p>
              <p style="font-size:11px;color:#8b949e">Срок: ${cfg.maxTurns} ходов · Масштаб: ${esc(cfg.aoLabel)}</p>
            </div>
          </div>
          <div class="mp-stub-foot">
            <button type="button" class="mdep-pill" id="mpStubCancel">Закрыть</button>
            <button type="button" class="mdmp-fs-btn primary" id="mpStubLaunch">Открыть расстановку MDMP (Hotseat-тест)</button>
          </div>
        </div>
      `;

      back.querySelector("#mpStubClose")?.addEventListener("click", closeModal);
      back.querySelector("#mpStubCancel")?.addEventListener("click", closeModal);
      back.querySelectorAll("[data-mp-role]").forEach((b) => {
        b.addEventListener("click", () => { st.role = b.getAttribute("data-mp-role"); renderModal(); });
      });
      back.querySelectorAll("[data-mp-side]").forEach((b) => {
        b.addEventListener("click", () => { st.playerSide = b.getAttribute("data-mp-side"); renderModal(); });
      });
      back.querySelectorAll("[data-mp-ct]").forEach((b) => {
        b.addEventListener("click", () => { st.combatType = b.getAttribute("data-mp-ct"); renderModal(); });
      });
      back.querySelectorAll("[data-mp-tm]").forEach((b) => {
        b.addEventListener("click", () => { st.transitionMode = b.getAttribute("data-mp-tm"); renderModal(); });
      });
      back.querySelector("#mpStubLaunch")?.addEventListener("click", () => {
        const launchCfg = {
          role: st.role,
          playerSide: st.playerSide,
          attackerSide,
          combatType: st.combatType,
          transitionMode: st.transitionMode,
          missionType: st.role === "attacker" ? "attack" : "defend",
        };
        closeModal();
        if (typeof opts.onLaunchMultiplayer === "function") opts.onLaunchMultiplayer(launchCfg);
        else if (mpBtn) mpBtn.click();
      });
    }

    function onKey(e) {
      if (e.key === "Escape") { e.stopPropagation(); closeModal(); }
    }
    function closeModal() {
      document.removeEventListener("keydown", onKey, true);
      back.remove();
    }
    back.addEventListener("click", (e) => { if (e.target === back) closeModal(); });
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(back);
    renderModal();
    return { el: back, close: closeModal };
  }

  function onClick(e) {
    const b = e.target.closest("[data-mt-act]");
    if (!b || !cp.contains(b)) return;
    const act = b.dataset.mtAct;
    if (act === "continue") {
      const t = continueTarget();
      if (t) t.el.click();
    } else if (act === "campaign") {
      if (typeof opts.onCampaign === "function") opts.onCampaign();
      else if (campaignBtn) campaignBtn.click();
    } else if (act === "multiplayer") {
      if (typeof opts.onMultiplayer === "function") opts.onMultiplayer(openMultiplayerStub);
      else openMultiplayerStub();
    } else if (act === "quick") {
      if (typeof opts.onQuickBattle === "function") opts.onQuickBattle(openSelector);
      else openSelector();
    } else if (act === "orbat") {
      if (typeof opts.onEditor === "function") opts.onEditor();
      else if (editorBtn) editorBtn.click();
    } else if (act === "rules") {
      fixRulesModal();
      if (rulesBtn) rulesBtn.click();
      else {
        const m = $("rulesModal");
        if (m) { m.classList.add("open"); m.setAttribute("aria-hidden", "false"); }
      }
    } else if (act === "lbs") {
      if (lbsBtn) lbsBtn.click();
    }
  }
  cp.addEventListener("click", onClick);

  const observers = [];
  if (typeof MutationObserver === "function") {
    const mo = new MutationObserver(() => refresh());
    [resumeBtn, loadBtn].forEach((el) => { if (el) mo.observe(el, { attributes: true, attributeFilter: ["style", "class", "hidden", "disabled"] }); });
    mo.observe(menu, { attributes: true, attributeFilter: ["style", "class"] });
    observers.push(mo);
    const rules = $("rulesModal");
    if (!rules) {
      const bo = new MutationObserver(() => { if ($("rulesModal")) { fixRulesModal(); bo.disconnect(); } });
      bo.observe(document.body, { childList: true, subtree: true });
      observers.push(bo);
    }
  }

  fixRulesModal();
  const campaignScreen = $("campaignScreen");
  if (campaignScreen) campaignScreen.classList.add("menu-tablet-tvd");
  const uninstallBadges = opts.compactTvdBadges === false ? null : installCompactTvdBadges(opts.badgeOptions || {});

  refresh();

  const controller = {
    el: cp,
    menu,
    openScenarioSelector: (extra) => openSelector(extra || {}),
    closeScenarioSelector,
    refresh,
    destroy() {
      observers.forEach((o) => o.disconnect());
      cp.removeEventListener("click", onClick);
      cp.remove();
      legacy.forEach((ch) => {
      ch.classList.remove("mt-legacy-hidden");
      ch.removeAttribute("hidden");
      ch.removeAttribute("inert");
    });
      menu.classList.remove("menu-tablet-active");
      if (campaignScreen) campaignScreen.classList.remove("menu-tablet-tvd");
      if (uninstallBadges) uninstallBadges();
      closeScenarioSelector();
      menu.__mtController = null;
    },
  };
  menu.__mtController = controller;
  return controller;
}

export default initMenuTabletUI;

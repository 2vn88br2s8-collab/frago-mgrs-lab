import { MORALE_STATE_RU } from "../src/morale.js";

const NAV = [
  ["overview", "OPS", "Обстановка"],
  ["force", "FORCE", "Подразделения"],
  ["intel", "INTEL", "Разведка"],
  ["command", "COMMAND", "Командование"],
  ["comms", "COMMS", "Связь"],
  ["logistics", "LOG", "Логистика"],
  ["analytics", "ANALYTICS", "Аналитика"],
  ["settings", "SYSTEM", "Система"],
];

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

const asArray = (v) => Array.isArray(v) ? v : [];
const finite = (v) => v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null;
const label = (v, fallback = "—") => v == null || v === "" || typeof v === "object" ? fallback : String(v);
const pct = (v) => finite(v) == null ? "—" : Math.round(Math.max(0, Math.min(100, Number(v)))) + "%";

export function mountHudNext(app) {
  if (!app || typeof document === "undefined" || document.getElementById("hudNextRoot")) return null;

  const root = document.createElement("div");
  root.id = "hudNextRoot";
  root.innerHTML = `
    <header class="hn-top">
      <button class="hn-brand" type="button" data-hn="overview" aria-label="FragO — оперативная картина">
        <span class="hn-mark" aria-hidden="true"><i></i></span><span class="hn-word">FRAG<span>O</span></span>
      </button>
      <div class="hn-status" aria-label="Состояние операции">
        <span><small>TURN</small><b data-hn="turn">—</b></span>
        <span><small>TIME</small><b data-hn="time">—</b></span>
        <span><small>OWN</small><b data-hn="own">—</b></span>
        <span class="hn-status-wide"><small>PHASE</small><b data-hn="phase">—</b></span>
      </div>
      <span class="hn-spacer"></span>
      <button class="hn-icon-btn" type="button" data-hn="toggle-panel" aria-expanded="false" aria-controls="hnWorkspace" title="Показать рабочую панель">PANEL</button>
      <button class="hn-mode" type="button" data-hn="legacy">LEGACY HUD</button>
    </header>
    <aside class="hn-workspace" id="hnWorkspace" aria-label="Рабочая область">
      <nav class="hn-tabs" aria-label="Рабочие области">
        ${NAV.map(([id, short, full], i) => `<button type="button" data-hn-tab="${id}" aria-pressed="${i === 0}" title="${full}"><span>${short}</span><small>${full}</small></button>`).join("")}
      </nav>
      <div class="hn-content" data-hn="content" aria-live="off"></div>
      <footer class="hn-panel-foot"><span data-hn="selection">NO ACTIVE SELECTION</span><button class="hn-panel-close" type="button" data-hn="close-panel" aria-label="Свернуть рабочую панель">Свернуть</button><span>FRAGO / HUD NEXT</span></footer>
    </aside>
    <nav class="hn-commandbar" aria-label="Картографические и командные инструменты">
      <button type="button" data-hn="map" aria-pressed="true"><b>MAP</b><small>Карта</small></button>
      <button type="button" data-hn="center"><b>CENTER</b><small>Центр</small></button>
      <button type="button" data-hn="layers"><b>LAYERS</b><small>Слои</small></button>
      <button type="button" data-hn="hq"><b>HQ</b><small>Штаб</small></button>
      <button type="button" data-hn="orders"><b>ORDERS</b><small>Приказ</small></button>
      <button type="button" data-hn="next-turn" aria-label="Подготовить следующий ход" title="Подготовить следующий ход"><b>ХОД</b><small>Далее</small></button>
    </nav>`;
  document.body.appendChild(root);
  const reopen = document.createElement("button");
  reopen.id = "hudNextReopen";
  reopen.type = "button";
  reopen.textContent = "HUD NEXT";
  reopen.setAttribute("aria-label", "Вернуться в FragO HUD Next");
  reopen.hidden = true;
  document.body.appendChild(reopen);
  reopen.addEventListener("click", () => {
    root.hidden = false;
    reopen.hidden = true;
    document.body.classList.add("hud-next-active");
    panelOpen = false;
    render();
  });

  let active = "overview";
  let commandMode = "orders";
  const commandFilters = new Set();
  let panelOpen = false;
  let filter = "";
  let destroyed = false;
  let lastRenderedContent = null;
  const pendingTimers = new Set();
  const mobileViewport = window.matchMedia("(max-width: 979px)");
  const onViewportChange = () => {
    if (mobileViewport.matches) {
      const workspace = root.querySelector("#hnWorkspace");
      const focusWasInWorkspace = workspace?.contains(document.activeElement);
      panelOpen = false;
      render();
      if (focusWasInWorkspace) root.querySelector('[data-hn="toggle-panel"]')?.focus();
      return;
    }
    render();
  };
  const schedule = (fn, delay) => {
    const id = window.setTimeout(() => {
      pendingTimers.delete(id);
      if (!destroyed) fn();
    }, delay);
    pendingTimers.add(id);
    return id;
  };
  const contentEl = root.querySelector('[data-hn="content"]');
  const state = () => app.state || {};
  const playerSide = () => state().activeSide || state().playerSide || "zsu";
  const friendly = () => asArray(state().units).filter((u) => app.isPlayerControllable?.(u));
  const selected = () => {
    const s = state();
    const unit = asArray(s.units).find((u) => u.id === s.selectedUnitId) || null;
    return unit && app.isPlayerControllable?.(unit) ? unit : null;
  };
  const knownIntel = () => {
    try {
      const view = app.getIntelView?.(playerSide());
      if (Array.isArray(view)) return view;
      return asArray(view?.enemyContacts || view?.contacts || view?.tracks || view?.knownContacts);
    } catch { return []; }
  };
  const countLabel = (n) => Number.isFinite(n) ? String(n) : "—";
  const unitName = (u) => u?.shortName || u?.name || u?.id || "Подразделение";
  const location = (u) => u?.mgrs || u?.position?.mgrs || "MGRS не задан";
  const statusOf = (u) => {
    const status = u?.combatStatus?.labelRu || u?.statusLabelRu || u?.status || u?.moraleState;
    return status == null || status === "" ? "Состояние не классифицировано" : MORALE_STATE_RU[status] || String(status);
  };
  const tag = (v) => `<span class="hn-tag">${esc(label(v))}</span>`;
  const row = (u) => {
    const soldiers = asArray(u.soldiers);
    const alive = soldiers.filter((s) => s && s.alive !== false && s.statuses?.casualtyStatus !== "dead").length;
    const personnel = Number.isFinite(u.personnelCount) ? String(u.personnelCount) : soldiers.length ? `${alive}/${soldiers.length}` : "—";
    const order = u.tacticalAction || u.order?.type || "Нет";
    const details = [`Л/с ${personnel}`, `БК ${pct(u.ammoPct)}`];
    if (finite(u.fuelPct) != null) details.push(`Топливо ${pct(u.fuelPct)}`);
    const selectionLabel = `${unitName(u)}. ${statusOf(u)}. MGRS ${location(u)}. Личный состав ${personnel}. Боекомплект ${pct(u.ammoPct)}. Приказ: ${label(order)}.`;
    return `
    <button class="hn-unit-row" type="button" data-hn-unit="${esc(u.id)}" aria-pressed="${String(state().selectedUnitId === u.id)}" aria-label="${esc(selectionLabel)}">
      <span class="hn-unit-symbol" aria-hidden="true">${u.side === playerSide() ? "F" : "·"}</span>
      <span class="hn-unit-copy"><strong>${esc(unitName(u))}</strong><small>${esc(statusOf(u))} · ${esc(location(u))}</small><small class="hn-unit-details">${esc(details.join(" · "))} · Приказ: ${esc(label(order))}</small></span>
      ${tag(u.maneuverMode || "—")}
    </button>`;
  };
  const metric = (name, value, hint = "") => `
    <div class="hn-metric"><small>${esc(name)}</small><b>${esc(value)}</b>${hint ? `<span>${esc(hint)}</span>` : ""}</div>`;
  const sectionHead = (kicker, heading, sub = "") => `
    <div class="hn-section-head"><div class="hn-kicker">${esc(kicker)}</div><h2>${esc(heading)}</h2>${sub ? `<p>${esc(sub)}</p>` : ""}</div>`;
  const empty = (message) => `<div class="hn-empty">${esc(message)}</div>`;
  const selectedSummary = (u) => {
    if (!u) return empty("Выберите подразделение на карте или в списке FORCE.");
    const soldiers = asArray(u.soldiers);
    const alive = soldiers.filter((s) => s && s.alive !== false && s.statuses?.casualtyStatus !== "dead").length;
    return `
      <section class="hn-context">
        <div class="hn-context-head"><div><div class="hn-kicker">SELECTED ELEMENT</div><h3>${esc(unitName(u))}</h3></div>${tag(u.side)}</div>
        <div class="hn-context-grid">
          ${metric("MGRS", location(u))}
          ${metric("PERSONNEL", soldiers.length ? `${alive}/${soldiers.length}` : "—")}
          ${metric("AMMUNITION", pct(u.ammoPct))}
          ${metric("SUPPRESSION", pct(u.suppression))}
        </div>
        <div class="hn-context-meta"><span>MANEUVER <b>${esc(label(u.maneuverMode))}</b></span><span>ORDER <b>${esc(label(u.tacticalAction || u.order?.type || "Нет"))}</b></span></div>
        <div class="hn-actions">
          <button type="button" data-hn="open-orders">Открыть команды <span>↗</span></button>
          <button type="button" data-hn="open-unit">Карточка подразделения <span>↗</span></button>
        </div>
      </section>`;
  };

  function renderOverview(s, units, u, intel) {
    const contacts = intel.length;
    const report = s.lastTurnReport || {};
    const log = asArray(s.log);
    return sectionHead("COMMON OPERATIONAL PICTURE", label(s.scenarioName, "Оперативная обстановка"), "Единая картина операции · MGRS / WEGO")
      + `<div class="hn-metrics">${metric("TURN", label(s.turn))}${metric("OWN ELEMENTS", countLabel(units.length))}${metric("KNOWN CONTACTS", countLabel(contacts))}${metric("EVENTS", countLabel(log.length))}</div>`
      + selectedSummary(u)
      + `<div class="hn-block"><div class="hn-block-title">CURRENT PHASE</div><p>${esc(label(s.phaseLabel, "Фаза не определена"))}</p><small>Симуляция использует общее состояние и существующий движок FragO.</small></div>`
      + `<div class="hn-block"><div class="hn-block-title">LATEST ACTIVITY</div>${log.length ? `<p>${esc(log[log.length - 1]?.text || log[log.length - 1]?.message || "Событие записано")}</p>` : empty("Нет новых событий.")}</div>`;
  }

  function renderForce(units, u) {
    const visible = units.filter((x) => !filter || [
      unitName(x), x.id, location(x), statusOf(x), x.status, x.moraleState, x.type, x.role,
      x.tacticalAction, x.order?.type, x.maneuverMode,
    ].map((value) => label(value, "")).join(" ").toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
    return sectionHead("FORCE MANAGEMENT", "Подразделения", "Состав сил · выбор синхронизирован с оперативной картой")
      + `<label class="hn-search"><span>⌕</span><input type="search" data-hn-filter value="${esc(filter)}" placeholder="Найти подразделение или MGRS" aria-label="Поиск подразделения"></label>`
      + `<div class="hn-list-meta"><span>PLAYER CONTROL</span><b>${visible.length} / ${units.length}</b></div>`
      + (visible.length ? visible.map(row).join("") : empty("Подразделения не найдены."))
      + selectedSummary(u);
  }

  function renderIntel(intel) {
    return sectionHead("INTELLIGENCE PICTURE", "Разведывательная картина", "Отображаются только контакты, доступные текущему представлению игрока.")
      + `<div class="hn-list-meta"><span>KNOWN / SIDE-SCOPED</span><b>${intel.length}</b></div>`
      + (intel.length ? intel.map((c) => `
        <div class="hn-contact"><div><strong>${esc(c.label || c.name || c.callsign || "Неопознанный контакт")}</strong><small>${esc(c.confidence || c.classification || c.level || "Степень подтверждения не указана")}</small></div>${tag(c.status || c.type || "TRACK")}</div>`).join("") : empty("Нет контактов в текущем разведывательном представлении."))
      + `<p class="hn-note">Неподтверждённые контакты не повышаются до идентифицированных. Фактическое состояние противника не используется для построения этой панели.</p>`;
  }

  function renderCommand(s, u, units) {
    const phasePlans = units.map((unit) => {
      try { return { unit, plan: app.getUnitPhasePlanView?.(unit.id) || null }; }
      catch { return { unit, plan: null }; }
    });
    const phaseRows = new Map([[0, new Map()], [1, new Map()], ["conditional", new Map()]]);
    const addPhaseEntry = (phase, unitId, entry) => {
      if (!phaseRows.has(phase)) phaseRows.set(phase, new Map());
      const row = phaseRows.get(phase);
      if (!row.has(unitId)) row.set(unitId, []);
      row.get(unitId).push(entry);
    };
    for (const { unit, plan } of phasePlans) {
      if (plan?.current) addPhaseEntry(0, unit.id, { ...plan.current, triggerRu: "Текущий план" });
      for (const item of asArray(plan?.queued)) {
        const phase = item.triggerType === "on_turn" && Number.isInteger(item.triggerTurn)
          ? Math.max(0, item.triggerTurn - (Number.isInteger(s.turn) ? s.turn : 0))
          : "conditional";
        addPhaseEntry(phase, unit.id, item);
      }
    }
    const orderedPhases = [...phaseRows.keys()].filter((phase) => phase !== "conditional").sort((a, b) => a - b);
    if (phaseRows.get("conditional")?.size) orderedPhases.push("conditional");
    const phaseLabel = (phase) => phase === "conditional" ? "УСЛОВИЕ" : phase === 0 ? "P0" : `P+${phase}`;
    const phaseCell = (entries) => {
      const visibleEntries = commandFilters.size
        ? (entries || []).filter((entry) => commandFilters.has(entry.category))
        : (entries || []);
      return visibleEntries.length ? visibleEntries.map((entry) => {
      const coordinate = entry.target?.mgrs
        ? `<code>${esc(entry.target.mgrs)}</code>${entry.target.source === "intel" ? `<small class="hn-phase-uncertainty">INTEL · ${Number.isFinite(entry.target.uncertaintyRadiusM) ? `±${Math.round(entry.target.uncertaintyRadiusM)} м` : "оценка"}</small>` : ""}`
        : `<small class="hn-phase-no-coordinate">${esc(entry.coordinateNote || "Координата не задана")}</small>`;
      const eta = Number.isFinite(entry.etaTurns) && entry.etaTurns > 0 ? `<small>ETA · ${entry.etaTurns} х.</small>` : "";
      return `<article class="hn-phase-order"><strong>${esc(entry.labelRu || "Приказ")}</strong><small>${esc(entry.triggerRu || "")}</small>${coordinate}${eta}</article>`;
      }).join("") : `<span class="hn-phase-empty">—</span>`;
    };
    const phaseTable = `<section class="hn-phase-section"><div class="hn-queue-head"><div><div class="hn-kicker">SYNCHRONIZATION MATRIX</div><h3>Синхронизация по фазам</h3><p>P0 — текущая фаза · P+1 — следующий ход</p></div></div>`
      + `<div class="hn-phase-scroll" role="region" aria-label="Таблица синхронизации по фазам" tabindex="0"><table class="hn-phase-table"><thead><tr><th scope="col">ФАЗА</th>${units.map((unit) => `<th scope="col"><button type="button" data-hn-open-unit="${esc(unit.id)}" aria-label="Открыть карточку подразделения ${esc(unitName(unit))}">${esc(unitName(unit))}</button></th>`).join("")}</tr></thead><tbody>${orderedPhases.map((phase) => `<tr><th scope="row">${phaseLabel(phase)}</th>${units.map((unit) => `<td>${phaseCell(phaseRows.get(phase)?.get(unit.id))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
      + `<p class="hn-phase-note">Координаты движения берутся из маршрута. Координаты огневых целей показываются только при наличии в подтверждённом INTEL; условные приказы не привязываются к вымышленному ходу.</p></section>`;
    const selectedPlan = phasePlans.find((entry) => entry.unit.id === u?.id)?.plan || null;
    const selectedEntries = selectedPlan ? [
      ...(selectedPlan.current ? [{ ...selectedPlan.current, phase: "P0", triggerRu: "Текущий приказ" }] : []),
      ...asArray(selectedPlan.queued).map((item) => ({
        ...item,
        phase: item.triggerType === "on_turn" && Number.isInteger(item.triggerTurn)
          ? phaseLabel(Math.max(0, item.triggerTurn - (Number.isInteger(s.turn) ? s.turn : 0)))
          : "УСЛОВИЕ",
      })),
    ] : [];
    const orderList = selectedEntries.length
      ? `<ol class="hn-command-orders">${selectedEntries.map((entry) => `<li><div><strong>${esc(entry.labelRu || "Приказ")}</strong><span>${esc(entry.phase)} · ${esc(entry.triggerRu || "")}</span></div>${entry.target?.mgrs ? `<code>${esc(entry.target.mgrs)}</code>${entry.target.source === "intel" ? `<small class="hn-phase-uncertainty">INTEL · ${Number.isFinite(entry.target.uncertaintyRadiusM) ? `±${Math.round(entry.target.uncertaintyRadiusM)} м` : "оценка"}</small>` : ""}` : `<small class="hn-phase-no-coordinate">${esc(entry.coordinateNote || "Координата не задана")}</small>`}</li>`).join("")}</ol>`
      : empty("У выбранного подразделения пока нет назначенных или отложенных приказов.");
    const controls = `<div class="hn-command-tabs" role="tablist" aria-label="Режим командования"><button type="button" role="tab" data-hn-command-tab="orders" aria-selected="${commandMode === "orders"}">Приказы</button><button type="button" role="tab" data-hn-command-tab="matrix" aria-selected="${commandMode === "matrix"}">Матрица синхронизации</button></div>`
      + `<div class="hn-command-actions" aria-label="Фильтры и команды">${[["fire", "Огонь"], ["maneuver", "Манёвр"], ["actions", "Действия"]].map(([category, text]) => {
        const isFilter = commandMode === "matrix";
        const pressed = isFilter && commandFilters.has(category);
        const labelText = isFilter ? `${pressed ? "Снять фильтр" : "Фильтр"}: ${text}` : !u ? `${text}: выберите подразделение` : `${text} для ${unitName(u)}`;
        return `<button type="button" data-hn-command-action="${category}" ${isFilter ? `aria-pressed="${pressed}"` : ""} ${!isFilter && !u ? "disabled" : ""} title="${esc(labelText)}">${text}</button>`;
      }).join("")}</div>`;
    const commandContent = commandMode === "matrix"
      ? phaseTable
      : `<section class="hn-orders-section"><div class="hn-queue-head"><div><div class="hn-kicker">SELECTED UNIT / ORDERS</div><h3>${u ? esc(unitName(u)) : "Приказы выбранного подразделения"}</h3></div><b>${selectedEntries.length}</b></div>${orderList}</section>`;
    return sectionHead("COMMAND INTERFACE", "Командование", "Команды выполняются штатными обработчиками симуляции.")
      + selectedSummary(u)
      + controls
      + commandContent;
  }

  function renderComms(s, units) {
    const network = s.commsNetwork || {};
    const counts = { ok: 0, degraded: 0, lost: 0 };
    for (const u of units) {
      const status = u.comms?.status;
      if (Object.prototype.hasOwnProperty.call(counts, status)) counts[status] += 1;
    }
    const jammed = units.filter((u) => u.comms?.jammed === true).length;
    const weather = label(network.weatherLabel, "Данные погоды отсутствуют");
    const statusLabel = (u) => ({
      ok: "Связь устойчивая",
      degraded: "Связь неустойчивая",
      lost: "Связь потеряна",
    }[u.comms?.status] || "Статус канала не рассчитан");
    const qualityLabel = (u) => {
      const quality = finite(u.comms?.quality);
      return quality == null ? "Качество —" : `Качество ${pct(quality * 100)}`;
    };
    return sectionHead("NETWORK STATUS", "Связь и управление", "Состояние каналов управляемых подразделений из текущего состояния симуляции.")
      + `<div class="hn-metrics">${metric("OWN ELEMENTS", countLabel(units.length))}${metric("LINKS", `${counts.ok} OK · ${counts.degraded} DEGRADED · ${counts.lost} LOST`)}${metric("EW IMPACT", jammed ? `${jammed} channels jammed` : "No reported jamming")}${metric("WEATHER", weather)}</div>`
      + (units.length ? units.map((u) => `<div class="hn-contact"><div><strong>${esc(unitName(u))}</strong><small>${esc(statusLabel(u))} · ${esc(qualityLabel(u))}</small></div>${tag(u.comms?.jammed ? "JAMMED" : u.comms?.status || "NO DATA")}</div>`).join("") : empty("Нет доступных подразделений."));
  }

  function renderLogistics(s, units) {
    let dashboard = null;
    try { dashboard = app.getLogisticsDashboard?.(playerSide()) || null; } catch { dashboard = null; }
    const projectionReady = dashboard?.ok === true;
    const networkStocks = dashboard?.stocks?.network || {};
    const supplyNodes = Object.values(networkStocks).reduce((n, entries) => n + asArray(entries).length, 0);
    const convoys = asArray(dashboard?.routes?.convoys);
    const activeConvoys = convoys.filter((c) => c.status && c.status !== "idle").length;
    const requests = asArray(dashboard?.needs?.requests);
    const evac = asArray(dashboard?.needs?.evacRequests);
    const openRequests = requests.filter((r) => ["pending", "assigned", "en_route", "executing"].includes(r.status)).length;
    const activeEvac = evac.filter((r) => r.status !== "completed" && r.status !== "cancelled").length;
    const needs = asArray(dashboard?.needs?.units);
    const shortages = needs.filter((n) => ["ammo", "fuel", "water", "rations"].some((k) => finite(n?.[k]?.shortfall) > 0)).length;
    return sectionHead("SUSTAINMENT", "Логистика", "Снабжение, транспорт и CASEVAC из штатной проекции приложения.")
      + `<div class="hn-metrics">${metric("OWN ELEMENTS", countLabel(units.length))}${metric("SUPPLY NODES", projectionReady ? countLabel(supplyNodes) : "—")}${metric("ACTIVE CONVOYS", projectionReady ? countLabel(activeConvoys) : "—")}${metric("UNIT SHORTFALLS", projectionReady ? countLabel(shortages) : "—")}${metric("OPEN REQUESTS", projectionReady ? countLabel(openRequests) : "—")}${metric("ACTIVE CASEVAC", projectionReady ? countLabel(activeEvac) : "—")}</div>`
      + `<div class="hn-command-list"><button type="button" data-hn="open-logistics"><b>Логистическая панель</b><small>Открыть существующий модуль снабжения</small><span>↗</span></button><button type="button" data-hn="open-casevac"><b>Медицинская эвакуация</b><small>Открыть штатные инструменты CASEVAC</small><span>↗</span></button></div>`
      + (projectionReady ? empty("Детальные заявки и запасы доступны в штатной логистической панели.") : empty("Проекция логистики сейчас недоступна."));
  }

  function renderAnalytics(s, units) {
    let report = null;
    try { report = app.getAarReport?.() || null; } catch { report = null; }
    const side = playerSide();
    const casualties = report?.casualties?.bySide?.[side];
    const missing = casualties == null;
    const kia = missing ? null : casualties.kia;
    const wia = missing ? null : casualties.wia ?? casualties.wounded
      ?? ((finite(casualties.light) ?? 0) + (finite(casualties.moderate) ?? 0) + (finite(casualties.severe) ?? 0));
    const evacuated = missing ? null : casualties.evacuated ?? casualties.casevac;
    const casualtyCount = (value) => {
      const count = finite(value);
      return count == null ? "—" : String(Math.max(0, Math.round(count)));
    };
    const events = asArray(s.log);
    return sectionHead("ASSESSMENT", "Аналитика", "Оценка хода · потери своих сил и журнал операции.")
      + `<div class="hn-metrics">${metric("TURN", label(s.turn))}${metric("OWN KIA", casualtyCount(kia))}${metric("OWN WIA", casualtyCount(wia))}${metric("OWN CASEVAC", casualtyCount(evacuated))}${metric("EVENTS", countLabel(events.length))}${metric("OWN ELEMENTS", countLabel(units.length))}</div>`
      + `<div class="hn-command-list"><button type="button" data-hn="open-aar"><b>After Action Review</b><small>Открыть штатный разбор боя</small><span>↗</span></button><button type="button" data-hn="open-log"><b>Журнал событий</b><small>Открыть журнал и историю ходов</small><span>↗</span></button></div>`;
  }

  function renderSettings(s) {
    return sectionHead("SYSTEM CONFIGURATION", "Система", "Настройки отображения не меняют механику симуляции.")
      + `<div class="hn-setting"><div><b>Туман войны</b><small>Отображение разведывательной информации стороны игрока</small></div><button type="button" data-hn="fow" aria-pressed="${s.fowEnabled !== false}">${s.fowEnabled === false ? "OFF" : "ON"}</button></div>`
      + `<div class="hn-setting"><div><b>Интерфейс</b><small>HUD Next и классический тактический HUD</small></div><button type="button" data-hn="legacy">LEGACY</button></div>`
      + `<div class="hn-note">HUD Next использует существующее состояние, карту и командные обработчики. Изменение интерфейса не отключает игровые механики.</div>`;
  }

  function render() {
    if (destroyed || !root.isConnected) return;
    const s = state();
    const units = friendly();
    const u = selected();
    const intel = knownIntel();
    root.querySelector('[data-hn="turn"]').textContent = label(s.turn);
    root.querySelector('[data-hn="time"]').textContent = label(s.clock);
    root.querySelector('[data-hn="own"]').textContent = String(units.length);
    root.querySelector('[data-hn="phase"]').textContent = label(s.phaseLabel, "PLANNING");
    const nextTurnButton = root.querySelector('[data-hn="next-turn"]');
    const nativeEndTurnButton = document.querySelector('[data-tt="endBtn"]');
    if (nextTurnButton) {
      nextTurnButton.disabled = nativeEndTurnButton?.disabled === true;
      const nextTurnLabel = nextTurnButton.disabled
        ? "Следующий ход недоступен: ожидается загрузка местности"
        : "Подготовить следующий ход";
      nextTurnButton.setAttribute("aria-label", nextTurnLabel);
      nextTurnButton.title = nextTurnButton.disabled ? "Ход недоступен: ждём местность" : nextTurnLabel;
    }
    root.querySelector('[data-hn="selection"]').textContent = u ? `SELECTED / ${unitName(u)}` : "NO ACTIVE SELECTION";
    root.querySelectorAll("[data-hn-tab]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.hnTab === active)));
    const renderers = {
      overview: () => renderOverview(s, units, u, intel),
      force: () => renderForce(units, u),
      intel: () => renderIntel(intel),
      command: () => renderCommand(s, u, units),
      comms: () => renderComms(s, units),
      logistics: () => renderLogistics(s, units),
      analytics: () => renderAnalytics(s, units),
      settings: () => renderSettings(s),
    };
    const nextContent = (renderers[active] || renderers.overview)();
    // Keep live panel elements stable when data has not changed.
    if (lastRenderedContent !== nextContent) {
      if (contentEl.innerHTML !== nextContent) {
        const scrollTop = contentEl.scrollTop;
        contentEl.innerHTML = nextContent;
        contentEl.scrollTop = scrollTop;
      }
      lastRenderedContent = nextContent;
    }
    const input = contentEl.querySelector("[data-hn-filter]");
    if (input) {
      const updateFilter = (ev) => {
        // Do not replace the input while an IME composition session is active.
        if (ev.isComposing) return;
        filter = input.value;
        const start = input.selectionStart;
        const end = input.selectionEnd;
        render();
        const next = contentEl.querySelector("[data-hn-filter]");
        if (next) { next.focus(); next.setSelectionRange(start, end); }
      };
      input.addEventListener("input", updateFilter);
      input.addEventListener("compositionend", updateFilter);
    }
    const mobilePanel = mobileViewport.matches;
    const workspace = root.querySelector("#hnWorkspace");
    workspace.inert = mobilePanel && !panelOpen;
    workspace.setAttribute("aria-hidden", String(mobilePanel && !panelOpen));
    const panelToggle = root.querySelector('[data-hn="toggle-panel"]');
    panelToggle.setAttribute("aria-expanded", String(panelOpen));
    panelToggle.setAttribute("aria-label", panelOpen ? "Свернуть рабочую панель" : "Показать рабочую панель");
    panelToggle.title = panelOpen ? "Свернуть рабочую панель" : "Показать рабочую панель";
    panelToggle.textContent = panelOpen ? "Свернуть" : "PANEL";
    root.classList.toggle("hn-panel-open", panelOpen);
  }

  function openExisting(selector) {
    const el = document.querySelector(selector);
    if (el && typeof el.click === "function") el.click();
  }
  function dismissPanelForMapAction() {
    if (!mobileViewport.matches) return;
    panelOpen = false;
    render();
  }
  function openOrders() {
    const u = selected();
    if (!u) return;
    try { app.openRadialForUnit?.(u.id); } catch { openExisting("#map"); }
    dismissPanelForMapAction();
  }
  function openUnitCard(unitId = selected()?.id) {
    const u = asArray(state().units).find((unit) => unit.id === unitId);
    if (!u || !app.isPlayerControllable?.(u)) return;
    app.selectUnit?.(u.id);
    app.toggleSheetExpanded?.();
    app.renderAll?.();
    dismissPanelForMapAction();
  }

  root.addEventListener("click", (ev) => {
    const target = ev.target?.closest ? ev.target : ev.target?.parentElement;
    if (!target?.closest) return;
    const tab = target.closest("[data-hn-tab]");
    if (tab) { active = tab.dataset.hnTab; panelOpen = true; render(); return; }
    const unit = target.closest("[data-hn-unit]");
    if (unit) {
      app.selectUnit?.(unit.dataset.hnUnit);
      app.renderAll?.();
      render();
      return;
    }
    const queuedUnit = target.closest("[data-hn-open-unit]");
    if (queuedUnit) { openUnitCard(queuedUnit.dataset.hnOpenUnit); return; }
    const commandTab = target.closest("[data-hn-command-tab]");
    if (commandTab) { commandMode = commandTab.dataset.hnCommandTab; render(); return; }
    const commandAction = target.closest("[data-hn-command-action]");
    if (commandAction) {
      const category = commandAction.dataset.hnCommandAction;
      if (commandMode === "matrix") {
        if (commandFilters.has(category)) commandFilters.delete(category);
        else commandFilters.add(category);
        render();
        return;
      }
      const u = selected();
      if (!u) return;
      if (category === "fire" || category === "maneuver") {
        app.openRadialForUnit?.(u.id, undefined, category === "fire" ? "fire" : "maneuver");
      } else if (category === "actions") {
        app.openUnitOrdersPage?.(u.id);
      }
      dismissPanelForMapAction();
      return;
    }
    const action = target.closest("[data-hn]");
    if (!action) return;
    switch (action.dataset.hn) {
      case "overview": active = "overview"; panelOpen = true; render(); break;
      case "toggle-panel": panelOpen = !panelOpen; render(); break;
      case "close-panel": panelOpen = false; render(); break;
      case "legacy":
        document.body.classList.remove("hud-next-active");
        root.hidden = true;
        reopen.hidden = false;
        break;
      case "map": active = "overview"; panelOpen = false; render(); break;
      case "center": openExisting("#tacBtnCenter"); dismissPanelForMapAction(); break;
      case "layers": openExisting("#tacLayersBtn"); dismissPanelForMapAction(); break;
      case "hq": openExisting("#ttHqEdgeTab"); dismissPanelForMapAction(); break;
      case "next-turn": {
        const nativeEndTurnButton = document.querySelector('[data-tt="endBtn"]');
        if (!nativeEndTurnButton?.disabled) app.openPreTurnSummary?.();
        dismissPanelForMapAction();
        break;
      }
      case "orders": openOrders(); break;
      case "open-orders": openOrders(); break;
      case "open-unit": openUnitCard(); break;
      case "open-route": openOrders(); break;
      case "open-fire": {
        const u = selected();
        if (u) {
          app.beginFireTargetSelection?.(u.id);
          dismissPanelForMapAction();
        }
        break;
      }
      case "open-logistics":
        openExisting("#ttHqEdgeTab");
        dismissPanelForMapAction();
        schedule(() => openExisting('[data-hq-tab="logistics"]'), 100);
        break;
      case "open-casevac": app.beginCasevacPick?.("stabPoint"); dismissPanelForMapAction(); break;
      case "open-aar": app.openAar?.(); dismissPanelForMapAction(); break;
      case "open-log": openExisting('[data-tt="logBtn"]'); dismissPanelForMapAction(); break;
      case "fow": app.setFowEnabled?.(state().fowEnabled === false); app.renderAll?.(); render(); break;
      default: break;
    }
  });

  root.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || !panelOpen || !mobileViewport.matches) return;
    panelOpen = false;
    render();
    root.querySelector('[data-hn="toggle-panel"]').focus();
  });

  mobileViewport.addEventListener?.("change", onViewportChange);
  document.body.classList.add("hud-next-active");
  render();
  const refresh = () => {
    if (root.hidden || document.activeElement?.matches?.("[data-hn-filter]")) return;
    const focused = document.activeElement;
    let focusDescriptor = null;
    if (contentEl.contains(focused)) {
      for (const attr of ["data-hn", "data-hn-tab", "data-hn-unit", "data-hn-command-tab", "data-hn-command-action"]) {
        if (!focused.hasAttribute(attr)) continue;
        const value = focused.getAttribute(attr);
        const peers = [...contentEl.querySelectorAll(`[${attr}]`)].filter((el) => el.getAttribute(attr) === value);
        focusDescriptor = { attr, value, index: Math.max(0, peers.indexOf(focused)) };
        break;
      }
    }
    render();
    if (focusDescriptor) {
      const peers = [...contentEl.querySelectorAll(`[${focusDescriptor.attr}]`)]
        .filter((el) => el.getAttribute(focusDescriptor.attr) === focusDescriptor.value);
      peers[focusDescriptor.index]?.focus({ preventScroll: true });
    }
  };
  const timer = window.setInterval(refresh, 1800);
  return {
    root,
    render,
    destroy() {
      destroyed = true;
      window.clearInterval(timer);
      mobileViewport.removeEventListener?.("change", onViewportChange);
      for (const id of pendingTimers) window.clearTimeout(id);
      pendingTimers.clear();
      root.remove();
      reopen.remove();
      document.body.classList.remove("hud-next-active");
    },
  };
}

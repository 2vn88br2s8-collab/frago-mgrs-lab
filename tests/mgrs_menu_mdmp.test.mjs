// tests/mgrs_menu_mdmp.test.mjs — тесты экранов «Главное меню / MDMP / Кампания / Обучение» (нативный MGRS).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  mountMenuMdmpUI,
  MENU_MDMP_VIEWS,
  MDMP_UI_STEPS,
  TUTORIAL_STEPS,
  DEFAULT_CAMPAIGN_STAGES,
} from "../ui/mgrs_menu_mdmp.js";
import { createCampaignState } from "../src/mdmp_campaign.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
import UI_DISPLAY_PARAMS from "../data/ui_display_params.json" with { type: "json" };
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || "не равно") + ": " + JSON.stringify(a) + " !== " + JSON.stringify(b)); }

// ------------------------------------------------------------ минимальный DOM-мок
class MockElement {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.className = "";
    this._text = "";
    this._listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.scrollTop = 0;
    this.style = {};
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === "hidden") this.hidden = true;
  }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  hasAttribute(k) { return k in this.attributes; }
  removeAttribute(k) {
    delete this.attributes[k];
    if (k === "hidden") this.hidden = false;
  }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  removeChild(c) {
    this.children = this.children.filter((x) => x !== c);
    c.parentNode = null;
    return c;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(x) { let n = x; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  set textContent(v) { this._text = v === null || v === undefined ? "" : String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this._listeners.get(type) || [];
    this._listeners.set(type, arr.filter((f) => f !== fn));
  }
  listenerCount() { let n = 0; for (const a of this._listeners.values()) n += a.length; return n; }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    let n = this;
    while (n) {
      for (const fn of [...(n._listeners.get(ev.type) || [])]) fn(ev);
      n = n.parentNode;
    }
    return true;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click", target: this, preventDefault() {}, stopPropagation() {} });
  }
  matches(sel) {
    return String(sel).split(",").map((s) => s.trim()).filter(Boolean).some((s) => {
      const parts = s.match(/^[a-zA-Z][\w-]*|\.[\w-]+|\[[^\]]+\]/g) || [];
      if (parts.join("") !== s) return false;
      return parts.every((p) => {
        if (p[0] === ".") return this.className.split(/\s+/).includes(p.slice(1));
        if (p[0] === "[") {
          const m = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(p);
          if (!m) return false;
          return m[1] in this.attributes && (m[2] === undefined || this.attributes[m[1]] === m[2]);
        }
        return this.tagName === p.toUpperCase();
      });
    });
  }
  descendants() {
    const out = [];
    const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelectorAll(sel) { return this.descendants().filter((n) => n.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function createDom() {
  const doc = {
    createElement: (tag) => new MockElement(doc, tag),
    body: null,
  };
  doc.body = new MockElement(doc, "body");
  const root = new MockElement(doc, "div");
  doc.body.appendChild(root);
  return { doc, root };
}

function mount(extra = {}) {
  const { doc, root } = createDom();
  const calls = [];
  const rec = (name) => (...args) => { calls.push({ name, args }); };
  const ctl = mountMenuMdmpUI({
    rootEl: root,
    document: doc,
    onPlayMap: rec("onPlayMap"),
    onOpenOvt: rec("onOpenOvt"),
    onOpenQuickBattle: rec("onOpenQuickBattle"),
    onStartScenario: rec("onStartScenario"),
    onSetCasevacStaging: rec("onSetCasevacStaging"),
    onBeginPickCasevacPoint: rec("onBeginPickCasevacPoint"),
    ...extra,
  });
  const overlay = root.querySelector("[data-mmd-root]");
  const q = (sel) => overlay.querySelector(sel);
  const view = (v) => overlay.querySelector('[data-mmd-view="' + v + '"]');
  return { doc, root, ctl, calls, overlay, q, view };
}
const isHidden = (n) => !!n && (n.hidden === true || n.hasAttribute("hidden"));

// ------------------------------------------------------------ тесты
test("1. Монтирование: изначально закрыто, корень скрыт, open()/close()/destroy()", () => {
  const m = mount();
  assert(m.overlay, "оверлей создан внутри rootEl");
  eq(m.ctl.isOpen(), false, "изначально закрыто");
  assert(isHidden(m.overlay), "оверлей имеет hidden");
  m.ctl.open();
  eq(m.ctl.isOpen(), true);
  assert(!isHidden(m.overlay), "после open() hidden снят");
  eq(m.ctl.getView(), "main", "open() без аргумента → main");
  m.ctl.close();
  eq(m.ctl.isOpen(), false);
  assert(isHidden(m.overlay), "после close() снова hidden");
  m.ctl.open("mdmp");
  m.q('[data-mmd="close"]').click();
  eq(m.ctl.isOpen(), false, "кнопка × закрывает");
  m.ctl.open("campaign");
  m.ctl.destroy();
  eq(m.ctl.isOpen(), false, "после destroy закрыто");
  eq(m.root.children.length, 0, "оверлей удалён из rootEl");
  eq(m.overlay.listenerCount(), 0, "обработчик снят");
  m.ctl.open("main");
  eq(m.ctl.isOpen(), false, "после destroy open() ничего не делает");
});

test("2. Навигация по всем 4 экранам (main, mdmp, campaign, tutorial)", () => {
  const m = mount();
  eq(MENU_MDMP_VIEWS.join(","), "main,mdmp,campaign,tutorial");
  m.ctl.open("main");
  const go = { mdmp: "open-mdmp", campaign: "open-campaign", tutorial: "open-tutorial" };
  for (const v of ["mdmp", "campaign", "tutorial"]) {
    m.q('[data-mmd="' + go[v] + '"]').click();
    eq(m.ctl.getView(), v, "переход на " + v);
    eq(m.ctl.isOpen(), true, "меню остаётся открытым");
    for (const other of MENU_MDMP_VIEWS) eq(isHidden(m.view(other)), other !== v, "видимость экрана " + other + " на " + v);
    const back = m.q('[data-mmd="back-menu"]');
    assert(!isHidden(back), "«Назад в меню» видна на " + v);
    back.click();
    eq(m.ctl.getView(), "main", "возврат в главное меню");
  }
  assert(isHidden(m.q('[data-mmd="back-menu"]')), "на главном экране «Назад в меню» скрыта");
  m.ctl.open("unknown-view");
  eq(m.ctl.getView(), "main", "неизвестный экран → main");
  // прямое открытие каждого экрана
  for (const v of MENU_MDMP_VIEWS) { m.ctl.open(v); eq(m.ctl.getView(), v); assert(!isHidden(m.view(v))); }
});

test("3. Главное меню: состав кнопок, «Исторический режим», «К карте / Продолжить»", () => {
  const m = mount();
  m.ctl.open("main");
  const labels = m.view("main").querySelectorAll(".mmd-menu-label").map((n) => n.textContent);
  for (const l of ["Исторический режим", "Доктринальный режим (MDMP)", "Кампания", "Обучение", "ОВТ", "К карте / Продолжить"]) {
    assert(labels.includes(l), "есть кнопка «" + l + "»");
  }
  assert(!m.view("main").querySelector('[data-mmd="quick-battle"]'), "«Быстрый бой» не в главном меню");
  m.q('[data-mmd="historical"]').click();
  eq(m.calls.length, 1);
  eq(m.calls[0].name, "onStartScenario");
  // requirement change 2027-01-01: universal code, place-bound defaults moved to data per user
  eq(m.calls[0].args[0], UI_DISPLAY_PARAMS.campaignStages[0].id);
  eq(m.ctl.isOpen(), false, "после запуска сценария меню закрыто");
  m.ctl.open("main");
  m.q('[data-mmd="play-map"]').click();
  eq(m.calls[1].name, "onPlayMap");
  eq(m.ctl.isOpen(), false, "«К карте» закрывает меню");

  // без onStartScenario исторический режим ведёт к карте
  const m2 = mount({ onStartScenario: undefined });
  m2.ctl.open("main");
  m2.q('[data-mmd="historical"]').click();
  eq(m2.calls.length, 1);
  eq(m2.calls[0].name, "onPlayMap");
});

test("4. Кнопка «ОВТ» в главном меню вызывает onOpenOvt()", () => {
  const m = mount();
  m.ctl.open("main");
  const b = m.view("main").querySelector('[data-mmd="ovt"]');
  assert(b, "кнопка ОВТ есть в main");
  eq(b.querySelector(".mmd-menu-label").textContent, "ОВТ");
  b.click();
  eq(m.calls.length, 1);
  eq(m.calls[0].name, "onOpenOvt");
});

test("5. «Полигон» находится в MDMP и вызывает onOpenQuickBattle()", () => {
  const m = mount();
  m.ctl.open("mdmp");
  const b = m.view("mdmp").querySelector('[data-mmd="quick-battle"]');
  assert(b, "кнопка в экране mdmp");
  eq(b.textContent, "Полигон");
  for (const v of ["main", "campaign", "tutorial"]) assert(!m.view(v).querySelector('[data-mmd="quick-battle"]'), "нет в " + v);
  b.click();
  eq(m.calls.length, 1);
  eq(m.calls[0].name, "onOpenQuickBattle");
});

test("6. MDMP: этапы планирования, профиль действий и бюджет подготовки", () => {
  const m = mount();
  m.ctl.open("mdmp");
  const steps = m.view("mdmp").querySelectorAll('[data-mmd="mdmp-step"]');
  eq(steps.length, MDMP_UI_STEPS.length);
  assert(MDMP_UI_STEPS.length >= 5, "не менее 5 этапов");
  const txt = m.view("mdmp").textContent;
  for (const s of ["Анализ задачи", "Оценка обстановки", "COA", "Синхронизация", "Бюджет времени подготовки"]) assert(txt.includes(s), "этап: " + s);
  m.q('[data-mmd="mdmp-step"][data-step="2"]').click();
  eq(m.q("[data-mdmp-step]").getAttribute("data-mdmp-step"), "coa");
  m.q('[data-mmd="posture"][data-posture="attack"]').click();
  eq(m.ctl.getMdmpPlan().posture, "attack", "профиль действий изменён");
  m.q('[data-mmd="mdmp-next"]').click();
  m.q('[data-mmd="mdmp-next"]').click();
  eq(m.q("[data-mdmp-step]").getAttribute("data-mdmp-step"), "prep");
  const before = m.ctl.getMdmpPlan();
  eq(before.prepBudgetMin, 120);
  m.q('[data-mmd="prep-plus"][data-activity="recon"]').click();
  let p = m.ctl.getMdmpPlan();
  eq(p.allocations.recon, 1);
  eq(p.prepSpentMin, 15);
  eq(p.prepRemainingMin, 105);
  assert(m.q("[data-prep-summary]").textContent.includes("остаток 105 мин"), "сводка бюджета обновлена");
  m.q('[data-mmd="prep-minus"][data-activity="recon"]').click();
  eq(m.ctl.getMdmpPlan().prepSpentMin, 0);
  m.q('[data-mmd="budget"][data-budget-min="180"]').click();
  p = m.ctl.getMdmpPlan();
  eq(p.prepBudgetMin, 180, "бюджет подготовки выбирается");
  eq(p.prepRemainingMin, 180);
  // превышение лимита отклоняется
  for (let i = 0; i < 6; i++) m.q('[data-mmd="prep-plus"][data-activity="recon"]').click();
  eq(m.ctl.getMdmpPlan().allocations.recon, 4, "не более maxUnits");
});

test("7. CASEVAC: предпросмотр MGRS, выбор на карте, сброс в тыл по умолчанию", () => {
  const m = mount({ getWorld: () => ({ casevacStaging: { stabPoint: { lat: 50.56, lon: 30.25 }, medevac: "36U UA 12345 67890" } }) });
  m.ctl.open("mdmp");
  assert(m.q("[data-casevac-block]"), "блок CASEVAC в mdmp");
  const stab0 = m.q("[data-casevac-stab]").textContent;
  assert(/^\d{2}[A-Z] ?[A-Z]{2} ?\d{5} ?\d{5}$/.test(stab0), "стабпункт из мира показан в MGRS: " + stab0);
  eq(m.q("[data-casevac-medevac]").textContent, "36U UA 12345 67890", "медмашина из мира");

  m.ctl.setCasevacPreview({ stabPoint: { mgrs: "36U UA 11111 22222" }, medevac: { lat: 50.57, lon: 30.26 } });
  eq(m.q("[data-casevac-stab]").textContent, "36U UA 11111 22222", "setCasevacPreview обновляет стабпункт");
  const med1 = m.q("[data-casevac-medevac]").textContent;
  assert(/^36U ?/.test(med1) && med1 !== "36U UA 12345 67890", "медмашина пересчитана в MGRS: " + med1);

  m.q('[data-mmd="pick-stab"]').click();
  eq(m.calls.at(-1).name, "onBeginPickCasevacPoint");
  eq(m.calls.at(-1).args[0], "stabPoint");
  eq(m.ctl.isOpen(), false, "меню закрыто, чтобы указать точку на карте");
  m.ctl.open("mdmp");
  m.q('[data-mmd="pick-medevac"]').click();
  eq(m.calls.at(-1).name, "onBeginPickCasevacPoint");
  eq(m.calls.at(-1).args[0], "medevac");

  m.ctl.open("mdmp");
  m.ctl.setCasevacPreview({ stabPoint: "36U UA 11111 22222", medevac: "36U UA 33333 44444" });
  m.q('[data-mmd="reset-casevac"]').click();
  eq(m.calls.at(-1).name, "onSetCasevacStaging");
  eq(m.calls.at(-1).args.length, 1);
  eq(m.calls.at(-1).args[0], null, "сброс передаёт null");
  // requirement change 2027-01-01: no non-TOE units per user
  eq(m.q("[data-casevac-stab]").textContent, "Не размещено");
  // requirement change 2027-01-01: no non-TOE units per user
  eq(m.q("[data-casevac-medevac]").textContent, "Не размещено");
  m.ctl.setCasevacPreview(null);
  // requirement change 2027-01-01: no non-TOE units per user
  eq(m.q("[data-casevac-stab]").textContent, "Не размещено", "null → тыл по умолчанию");

  // без мира и без предпросмотра — тыл по умолчанию
  const m2 = mount();
  m2.ctl.open("mdmp");
  // requirement change 2027-01-01: no non-TOE units per user
  eq(m2.q("[data-casevac-stab]").textContent, "Не размещено");
});

test("8. Кампания: этапы из src/mdmp_campaign.js, сводка комбата, запуск выбранного этапа", () => {
  const m = mount();
  m.ctl.open("campaign");
  let stages = m.view("campaign").querySelectorAll('[data-mmd="select-stage"]');
  eq(stages.length, DEFAULT_CAMPAIGN_STAGES.length, "этапы по умолчанию");
  const sum = m.q("[data-campaign-summary]").textContent;
  for (const s of ["Рейтинг батальона", "Доверие штаба", "Безвозвратные потери", "На лечении"]) assert(sum.includes(s), "сводка: " + s);
  m.q('[data-mmd="launch-stage"]').click();
  eq(m.calls.at(-1).name, "onStartScenario");
  eq(m.calls.at(-1).args[0], DEFAULT_CAMPAIGN_STAGES[0].id, "по умолчанию выбран текущий этап");

  const camp = createCampaignState({
    mode: "doctrinal",
    stages: [
      { id: "s1", nameRu: "Первый этап", objectiveRu: "Задача 1" },
      { id: "s2", nameRu: "Второй этап", objectiveRu: "Задача 2" },
      { id: "s3", nameRu: "Третий этап", objectiveRu: "Задача 3" },
    ],
  });
  camp.stageIndex = 1;
  camp.battalionRating.cumulative = 72;
  const m2 = mount({ getWorld: () => ({ campaign: camp }) });
  m2.ctl.open("campaign");
  stages = m2.view("campaign").querySelectorAll('[data-mmd="select-stage"]');
  eq(stages.length, 3, "этапы из состояния кампании");
  const t = m2.view("campaign").textContent;
  assert(t.includes("Второй этап") && t.includes("Задача 2"), "названия и задачи этапов");
  assert(t.includes("Завершён") && t.includes("Текущий") && t.includes("Впереди"), "статусы этапов");
  assert(m2.q("[data-campaign-summary]").textContent.includes("72/100"), "рейтинг батальона");
  eq(m2.ctl.getSelectedStageId(), "s2", "выбран текущий этап");
  m2.q('[data-stage-id="s3"]').click();
  eq(m2.ctl.getSelectedStageId(), "s3");
  eq(m2.q('[data-stage-id="s3"]').getAttribute("aria-selected"), "true");
  m2.q('[data-mmd="launch-stage"]').click();
  eq(m2.calls.at(-1).name, "onStartScenario");
  eq(m2.calls.at(-1).args[0], "s3", "запускается выбранный этап");
  eq(m2.ctl.isOpen(), false);
});

test("9. Обучение: «Далее»/«Назад» по шагам, «Перейти к практике на карте»", () => {
  const m = mount();
  m.ctl.open("tutorial");
  const n = TUTORIAL_STEPS.length;
  assert(n >= 5, "не менее 5 шагов");
  const ind = () => m.q("[data-tutorial-indicator]").textContent;
  eq(ind(), "Шаг 1 из " + n);
  const all = TUTORIAL_STEPS.map((s) => s.titleRu).join(" ");
  for (const k of ["MGRS", "Радиальное", "COA", "FSCM", "ISTAR", "туман войны", "TCCC", "CASEVAC"]) assert(all.includes(k), "тема обучения: " + k);
  assert(m.q('[data-mmd="tutorial-prev"]').disabled, "«Назад» на первом шаге недоступна");
  m.q('[data-mmd="tutorial-next"]').click();
  eq(ind(), "Шаг 2 из " + n);
  eq(m.q("[data-tutorial-step]").getAttribute("data-tutorial-step"), TUTORIAL_STEPS[1].id);
  m.q('[data-mmd="tutorial-prev"]').click();
  eq(ind(), "Шаг 1 из " + n);
  for (let i = 1; i < n; i++) m.q('[data-mmd="tutorial-next"]').click();
  eq(ind(), "Шаг " + n + " из " + n);
  assert(m.q('[data-mmd="tutorial-next"]').disabled, "«Далее» на последнем шаге недоступна");
  m.q('[data-mmd="tutorial-practice"]').click();
  eq(m.ctl.isOpen(), false, "практика закрывает меню");
  eq(m.calls.at(-1).name, "onPlayMap");
});

test("10. Необязательные колбэки и getWorld не приводят к исключениям", () => {
  const { doc, root } = createDom();
  const ctl = mountMenuMdmpUI({ rootEl: root, document: doc, getWorld: () => { throw new Error("мир недоступен"); } });
  for (const v of MENU_MDMP_VIEWS) ctl.open(v);
  const overlay = root.querySelector("[data-mmd-root]");
  for (const sel of ['[data-mmd="ovt"]', '[data-mmd="quick-battle"]', '[data-mmd="pick-stab"]', '[data-mmd="reset-casevac"]', '[data-mmd="launch-stage"]', '[data-mmd="tutorial-practice"]', '[data-mmd="historical"]', '[data-mmd="play-map"]']) {
    ctl.open("main"); ctl.open("mdmp"); ctl.open("campaign"); ctl.open("tutorial");
    const b = overlay.querySelector(sel);
    assert(b, "есть " + sel);
    b.click();
  }
  ctl.setCasevacPreview(null);
  ctl.destroy();
});

test("11. Статика: гигиена трёх новых файлов и обязательные правила CSS", () => {
  const files = ["ui/mgrs_menu_mdmp.js", "ui/mgrs_menu_mdmp.css", "tests/mgrs_menu_mdmp.test.mjs"];
  const rnd = "Math." + "random(";
  const badOvt = "О" + "ОВТ";
  const bad = String.fromCharCode(0x411, 0x420, 0x41e);
  const tvd = String.fromCharCode(0x422, 0x412, 0x414);
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!src.includes(rnd), f + ": недетерминированный вызов");
    assert(!src.includes(badOvt), f + ": лишняя буква в «ОВТ»");
    assert(!src.includes(bad), f + ": запрещённая аббревиатура");
    assert(!src.includes(tvd), f + ": вместо трёхбуквенной аббревиатуры используйте AO");
    const hx = "h" + "ex";
    assert(!src.toLowerCase().includes(hx), f + ": упоминание сетки старого типа");
    const hg = "ге" + "кс";
    assert(!src.toLowerCase().includes(hg), f + ": упоминание сетки старого типа (рус.)");
    const oq = "o" + "dd-" + "q";
    assert(!src.toLowerCase().includes(oq), f + ": " + oq);
    assert(!/document\.write|innerHTML\s*=/.test(src) || f.startsWith("tests/"), f + ": innerHTML");
  }
  const js = fs.readFileSync(path.join(ROOT, "ui/mgrs_menu_mdmp.js"), "utf8");
  assert(js.includes("export function mountMenuMdmpUI"), "экспорт mountMenuMdmpUI");
  assert(js.includes("mdmp_campaign.js"), "используется src/mdmp_campaign.js");
  const css = fs.readFileSync(path.join(ROOT, "ui/mgrs_menu_mdmp.css"), "utf8");
  for (const rule of ["[hidden]", "display: none !important", "-webkit-overflow-scrolling: touch", "touch-action: pan-y", "overscroll-behavior: contain", "min-height: 44px", "min-width: 44px", "-webkit-appearance: none", "appearance: none", "pointer-events: auto", "box-sizing: border-box", "overflow-x: hidden", "flex: 1 1 auto", "min-height: 0"]) {
    assert(css.includes(rule), "CSS: нет правила «" + rule + "»");
  }
  assert(/\[hidden\][^{]*\{[^}]*display:\s*none\s*!important/.test(css), "CSS: [hidden] { display: none !important; }");
  assert(/@media \(max-width: 420px\)/.test(css) && /@media \(min-width: 760px\)/.test(css), "адаптив 390×844 и 1280×800");
});

console.log("\nmgrs_menu_mdmp: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);

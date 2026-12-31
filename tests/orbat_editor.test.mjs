// tests/orbat_editor.test.mjs — редактор ОШС: модель дерева, хранилище пользовательских штатов,
// справочник и окно редактора. Чистая логика проверяется в Node на небольшой фикстуре того же формата,
// что data/sandbox_structures.json; окно — в headless Chrome на 390×844.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as model from "../src/orbat_model.js";
import * as store from "../src/orbat_store.js";
import catalog from "../data/orbat_catalog.json" with { type: "json" };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
const failures = [];
function check(cond, msg) {
  if (cond) { passed += 1; console.log("  PASS  " + msg); }
  else { failures.push(msg); console.log("  FAIL  " + msg); }
}

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    dump: () => Object.fromEntries(m),
  };
}

// Фикстура формата штата Полигона: { id, name, variantLabel, faction, root }.
function fixture() {
  return [
    {
      id: "fx_mech_bn",
      name: "Учебный механизированный батальон",
      variantLabel: "Фикстура",
      faction: "zsu",
      root: {
        id: "fx_root", name: "Батальон", shortName: "Б", role: "mechanized", echelon: "battalion",
        attachmentStatus: "organic", deployable: false, unitTypeRef: "mech", mobility: "wheeled",
        symbolSpec: { affiliation: "friendly", icon: "mechanized", echelon: "battalion", fallbackSymbol: "mech" },
        personnel: { authorized: 0, current: 0 }, equipment: [], weapons: [],
        children: [
          {
            id: "fx_hq", name: "Управление", shortName: "Упр", role: "hq", echelon: "section",
            attachmentStatus: "organic", deployable: true, unitTypeRef: "hq", mobility: "wheeled",
            symbolSpec: { affiliation: "friendly", icon: "mechanized", echelon: "battalion", hq: true, fallbackSymbol: "hq", label: "Упр" },
            personnel: { authorized: 4, current: 4, roles: [{ title: "Командир", count: 1, weaponId: "pm_pistol" }], tag: "confirmed" },
            equipment: [{ id: "btr80", name: "БТР-70/80", category: "apc", authorized: 1, current: 1, crew: 3, maxPassengers: 7, fuelTankL: 300, maxCargoKg: 500, combatProfileId: "btr80", profileExact: true }],
            weapons: [{ id: "ak74", count: 3, role: "primary", combatProfileId: "ak74", profileExact: true }],
            children: [],
          },
          {
            id: "fx_co", name: "Рота", shortName: "1р", role: "mechanized", echelon: "company",
            attachmentStatus: "attached", deployable: false, unitTypeRef: "mech", mobility: "wheeled",
            symbolSpec: { affiliation: "friendly", icon: "mechanized", echelon: "company", fallbackSymbol: "mech" },
            personnel: { authorized: 0, current: 0 }, equipment: [], weapons: [],
            children: [
              {
                id: "fx_pl", name: "Взвод", shortName: "1в", role: "mechanized", echelon: "platoon",
                attachmentStatus: "organic", deployable: true, unitTypeRef: "mech", mobility: "wheeled",
                symbolSpec: { affiliation: "friendly", icon: "mechanized", echelon: "platoon", fallbackSymbol: "mech" },
                personnel: { authorized: 20, current: 18 },
                equipment: [],
                weapons: [{ id: "uav_recon", count: 1, role: "uav", combatProfileId: null, profileExact: false }],
                children: [],
              },
            ],
          },
        ],
      },
    },
  ];
}

function allIds(root) {
  const ids = [];
  model.walkTree(root, (n) => ids.push(n.id));
  return ids;
}

console.log("[orbat model]");
{
  const [fx] = fixture();
  const v = model.validateStructure(fx, { requireProfiles: true });
  check(v.valid, "фикстура проходит проверку формата" + (v.valid ? "" : ": " + JSON.stringify(v.errors)));

  const a = model.generateId("n");
  const b = model.generateId("n");
  const idRoot = { id: "r", children: [{ id: "squad_2", children: [] }] };
  const idA = model.generateId("squad", idRoot);
  const idB = model.generateId("squad", idRoot);
  check(idA === idB && !model.collectNodeIds(idRoot).has(idA), "одно и то же состояние дерева даёт один и тот же следующий id, не занятый в дереве: " + idA + " / " + idB);
  void a; void b;
  const src = fs.readFileSync(path.join(ROOT, "src/orbat_model.js"), "utf8")
    + fs.readFileSync(path.join(ROOT, "src/orbat_store.js"), "utf8")
    + fs.readFileSync(path.join(ROOT, "ui/orbat_editor.js"), "utf8");
  check(!src.includes("Math." + "random("), "в коде редактора нет недетерминированного Math.random");
  check(typeof model.exportToFragoUnits === "undefined" && typeof model.splitExportedUnit === "undefined", "экспорт в гексовые юниты не перенесён");

  const edit = model.cloneStructureForEdit(fx);
  check(fx.id === "fx_mech_bn" && edit.id !== fx.id, "копия для правки не меняет встроенный штат");
  const child = model.addChildNode(edit.root, "fx_co", { name: "Второй взвод" });
  const ids = allIds(edit.root);
  check(new Set(ids).size === ids.length, "id нового узла уникален внутри дерева");
  check(child.echelon === "squad" || typeof child.echelon === "string", "у нового узла есть эшелон");
  const dup = model.duplicateNode(edit.root, "fx_co");
  const ids2 = allIds(edit.root);
  check(new Set(ids2).size === ids2.length && dup.id !== "fx_co", "дублирование поддерева даёт новые уникальные id");
  check(dup.symbolSpec && dup.symbolSpec.icon === "mechanized" && dup.unitTypeRef === "mech", "дубликат сохраняет symbolSpec и unitTypeRef");
  check((dup.children || []).length === 2 && dup.children[0] && typeof dup.children[0].id === "string", "дубликат сохраняет подчинённые подразделения");
  const again = model.deepClone(edit);
  const c1 = model.addChildNode(edit.root, "fx_pl", { name: "Расчёт" });
  const c2 = model.addChildNode(again.root, "fx_pl", { name: "Расчёт" });
  check(c1.id === c2.id, "одинаковое дерево даёт одинаковый id нового узла: " + c1.id + " / " + c2.id);

  const hqBefore = JSON.stringify(model.findNode(edit.root, "fx_hq").symbolSpec);
  model.updateNode(edit.root, "fx_hq", { name: "Управление батальона", personnel: { current: 3 } });
  const hq = model.findNode(edit.root, "fx_hq");
  check(hq.name === "Управление батальона" && hq.personnel.current === 3 && hq.personnel.authorized === 4, "правка имени и численности не стирает остальные поля численности");
  check(JSON.stringify(hq.symbolSpec) === hqBefore && hq.attachmentStatus === "organic" && hq.deployable === true, "правка сохраняет symbolSpec, attachmentStatus и deployable");
  check(Array.isArray(hq.personnel.roles) && hq.personnel.roles[0].title === "Командир", "должности personnel.roles сохраняются");

  let threw = false;
  try { model.reparentNode(edit.root, "fx_co", "fx_pl"); } catch { threw = true; }
  check(threw, "нельзя переместить узел в собственного потомка");

  const roll = model.computeRollup(fx.root);
  check(roll.personnelAuthorized === 24 && roll.personnelCurrent === 22 && roll.nodeCount === 4, "сводка считает численность и число узлов: " + JSON.stringify([roll.personnelAuthorized, roll.personnelCurrent, roll.nodeCount]));

  const dupIds = model.deepClone(fx);
  dupIds.root.children[1].id = "fx_hq";
  check(!model.validateStructure(dupIds).valid, "повторяющийся id узла — ошибка формата");
  const withSoldiers = model.deepClone(fx);
  withSoldiers.root.children[0].soldiers = [];
  check(!model.validateStructure(withSoldiers).valid, "поле soldiers — ошибка формата");
  const withList = model.deepClone(fx);
  withList.root.personnelList = [];
  check(!model.validateStructure(withList).valid, "поле personnelList — ошибка формата");
  const withEvents = model.deepClone(fx);
  withEvents.root.children[0].events = [];
  check(!model.validateStructure(withEvents).valid, "поле events — ошибка формата");
}

console.log("[orbat catalog]");
{
  check(Array.isArray(catalog.roles) && catalog.roles.length > 0, "справочник содержит роли: " + catalog.roles.length);
  check(Array.isArray(catalog.echelons) && catalog.echelons.length > 0, "справочник содержит эшелоны: " + catalog.echelons.length);
  check(Array.isArray(catalog.weapons) && catalog.weapons.length > 0, "справочник содержит вооружение: " + catalog.weapons.length);
  check(Array.isArray(catalog.equipment) && catalog.equipment.length > 0, "справочник содержит технику: " + catalog.equipment.length);
  const items = [...catalog.weapons, ...catalog.equipment];
  check(items.every((x) => "combatProfileId" in x), "у каждого образца есть поле combatProfileId");
  check(items.every((x) => typeof x.name === "string" && typeof x.category === "string"), "у каждого образца есть название и категория");
  check(catalog.weapons.every((x) => x.ammoLoad && typeof x.ammoLoad === "object"), "у вооружения есть боекомплект ammoLoad");
  check(items.every((x) => x.tag === "допущение"), "очки и масса образцов справочника помечены tag: допущение");
  const fresh = [model.makeWeaponEntry("ak74", 1), model.makeEquipmentEntry("btr80")];
  check(fresh.every((x) => !("tag" in x)), "новые записи вооружения и техники не переносят tag справочника");
  const text = JSON.stringify(catalog);
  check(!/"sources?"\s*:/.test(text) && !/https?:\/\//.test(text), "в справочнике нет source, sources и ссылок");
  const roleIds = new Set(catalog.roles.map((r) => r.id));
  const echIds = new Set(catalog.echelons.map((e) => e.id));
  const [fx] = fixture();
  let rolesOk = true, echOk = true;
  model.walkTree(fx.root, (n) => { if (!roleIds.has(n.role)) rolesOk = false; if (!echIds.has(n.echelon)) echOk = false; });
  check(rolesOk && echOk, "роли и эшелоны фикстуры есть в справочнике");
  const w = model.makeWeaponEntry("ak74", 2);
  check(w.combatProfileId === "ak74" && w.count === 2, "новая запись вооружения несёт combatProfileId");
  const e = model.makeEquipmentEntry("btr80");
  check(e.combatProfileId === "btr80" && e.id === "btr80", "новая запись техники несёт combatProfileId");
}

console.log("[orbat store]");
{
  const mem = memoryStorage();
  store.setOrbatStorage(mem);
  check(store.listCustomStructures().length === 0, "пустое хранилище даёт пустой список");
  const [fx] = fixture();
  const before = JSON.stringify(fx);
  const saved = store.saveCustomStructure(model.cloneStructureForEdit(fx));
  check(saved.ok === true && typeof saved.structure.id === "string" && saved.structure.id.startsWith("user_"), "сохранение копии встроенного штата даёт id user_*: " + saved.structure?.id);
  check(JSON.stringify(fx) === before, "встроенный штат не изменён сохранением");
  check(saved.structure.custom === true, "сохранённый штат помечен custom: true");
  const list = store.listCustomStructures();
  check(list.length === 1 && list[0].custom === true && list[0].id === saved.structure.id, "listCustomStructures возвращает пользовательский штат");
  check(store.getCustomStructure(saved.structure.id)?.root?.id === "fx_root", "getCustomStructure находит штат по id");
  check(store.getCustomStructure("нет") === null, "getCustomStructure для неизвестного id возвращает null");
  const ids = allIds(saved.structure.root);
  check(new Set(ids).size === ids.length, "сохранённый штат имеет уникальные id узлов");
  const v = model.validateStructure(saved.structure, { requireProfiles: true });
  check(v.valid, "сохранённый штат проходит проверку формата и несёт combatProfileId");
  check(!JSON.stringify(saved.structure).includes("допущение"), "tag справочника не попадает в сохранённый штат");
  check(saved.structure.root.children[0].symbolSpec.hq === true && saved.structure.root.children[1].attachmentStatus === "attached", "сохранение сохраняет symbolSpec и attachmentStatus");

  const again = store.saveCustomStructure(saved.structure);
  check(again.ok && again.structure.id === saved.structure.id && store.listCustomStructures().length === 1, "повторное сохранение пользовательского штата обновляет его, а не плодит копии");

  const bad = model.deepClone(fx);
  bad.root.children[0].soldiers = [{ id: "s1" }];
  const badRes = store.saveCustomStructure(bad);
  check(badRes.ok === false && badRes.errors.length > 0 && store.listCustomStructures().length === 1, "штат с бойцами не сохраняется");

  const dup = model.deepClone(fx);
  dup.root.children[1].id = "fx_hq";
  check(store.saveCustomStructure(dup).ok === false, "штат с повторяющимися id узлов не сохраняется");

  check(store.deleteCustomStructure(fx.id) === false, "встроенный штат через хранилище не удаляется");
  check(store.deleteCustomStructure(saved.structure.id) === true && store.listCustomStructures().length === 0, "deleteCustomStructure удаляет пользовательский штат");
  check(Object.keys(mem.dump()).every((k) => k === "frago.orbat.custom.v1"), "хранилище использует ключ frago.orbat.custom.v1");
  const storeSrc = fs.readFileSync(path.join(ROOT, "src/orbat_store.js"), "utf8");
  check(!storeSrc.includes("quick_battle"), "хранилище не импортирует quick_battle");
  store.setOrbatStorage(null);
}

// ---------------------------------------------------------------- headless Chrome
function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

const PAGE = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<script type="importmap">{ "imports": { "node:fs": "/src/browser_node_fs.js" } }</script>
<body><div id="host"></div>
<script type="module">
  import { openOrbatEditor } from "/ui/orbat_editor.js";
  const structures = ${JSON.stringify(fixture())};
  window.__fx = structures;
  window.__saved = [];
  window.__closed = 0;
  window.__open = () => {
    window.__ed = openOrbatEditor({ doc: document, container: document.body, structures, onClose: () => { window.__closed += 1; }, onSaved: (s) => { window.__saved.push(s); } });
    return Boolean(window.__ed && window.__ed.element);
  };
</script></body></html>`;

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  if (urlPath === "/" || urlPath === "/orbat-test.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
    return;
  }
  const file = path.normalize(path.join(ROOT, urlPath));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "content-type": contentType(file) });
    res.end(buf);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}/orbat-test.html`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withChrome(label, width, height, fn) {
  const cdpPort = 9900 + (process.pid % 90);
  const profile = `/tmp/chrome-orbat-editor-${process.pid}-${width}`;
  const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${cdpPort}`, `--window-size=${width},${height}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  let ws;
  try {
    let page = null;
    for (let i = 0; i < 60 && !page; i++) {
      try { page = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((t) => t.type === "page") || null; } catch {}
      if (!page) await sleep(150);
    }
    if (!page) throw new Error("Chrome CDP did not start for " + label);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0;
    const pending = new Map();
    const errors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    };
    const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) throw new Error("Eval error: " + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      return r.result?.result?.value;
    };
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 600 });
    await send("Page.navigate", { url: baseUrl });
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) { await sleep(150); ready = await evalJs("typeof window.__open === 'function'"); }
    if (!ready) { const info = await evalJs("document.documentElement.outerHTML.slice(0,300)"); throw new Error("страница редактора не готова на " + label + " " + info + " errors=" + errors.join(" | ")); }
    await fn(evalJs, send, label);
    check(errors.length === 0, label + ": нет исключений на странице" + (errors.length ? ": " + errors.join(" | ") : ""));
  } finally {
    if (ws) try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
}

console.log("[orbat editor chrome 390x844]");
try {
  await withChrome("390x844", 390, 844, async (evalJs, send, label) => {
    const opened = await evalJs("window.__open()");
    check(opened === true, label + ": openOrbatEditor возвращает окно");
    await sleep(400);
    const layout = await evalJs(`(() => {
      const el = document.querySelector(".obe-overlay");
      const r = el.getBoundingClientRect();
      const css = [...document.querySelectorAll('link[rel="stylesheet"]')].some((l) => l.href.includes("orbat_editor.css"));
      const pos = getComputedStyle(el).position;
      const close = el.querySelector('[data-act="close"]');
      const cr = close.getBoundingClientRect();
      const small = [...el.querySelectorAll("button")].filter((b) => { const q = b.getBoundingClientRect(); return q.width > 0 && q.height > 0 && (q.height < 44 || q.width < 44); }).map((b) => b.textContent.trim() || b.getAttribute("aria-label"));
      return { w: r.width, h: r.height, css, pos, closeVisible: cr.width >= 44 && cr.height >= 44, small, scrollW: document.documentElement.scrollWidth, cards: el.querySelectorAll(".obe-card").length };
    })()`);
    check(layout.css, label + ": стили редактора подключены при открытии");
    check(layout.pos === "fixed" && layout.w >= 389 && layout.h >= 843, label + ": окно на весь экран " + JSON.stringify([layout.pos, layout.w, layout.h]));
    check(layout.closeVisible, label + ": кнопка закрытия не меньше 44 px");
    check(layout.small.length === 0, label + ": все видимые кнопки списка не меньше 44 px " + JSON.stringify(layout.small));
    check(layout.scrollW <= 390, label + ": нет горизонтальной прокрутки (" + layout.scrollW + ")");
    check(layout.cards === 1, label + ": встроенный штат показан в списке");

    await evalJs(`document.querySelector('.obe-card-main[data-kind="builtin"]').click()`);
    await sleep(200);
    const tree = await evalJs(`(() => {
      const el = document.querySelector(".obe-overlay");
      const treePane = el.querySelector('[data-obe="tree-pane"]');
      const nodePane = el.querySelector('[data-obe="node-pane"]');
      const vis = (n) => n && getComputedStyle(n).display !== "none";
      const small = [...el.querySelectorAll("button")].filter((b) => { const q = b.getBoundingClientRect(); return q.width > 0 && q.height > 0 && (q.height < 44 || q.width < 44); }).map((b) => b.textContent.trim() || b.getAttribute("aria-label"));
      return { view: el.dataset.view, tree: vis(treePane), node: vis(nodePane), nodes: el.querySelectorAll(".obe-node").length, svg: el.querySelectorAll(".obe-node svg").length, small, scrollW: document.documentElement.scrollWidth };
    })()`);
    check(tree.view === "tree" && tree.tree && !tree.node, label + ": на узком экране сначала видно дерево, свойства скрыты " + JSON.stringify(tree));
    check(tree.nodes === 4 && tree.svg === 4, label + ": дерево из 4 узлов со знаками " + JSON.stringify([tree.nodes, tree.svg]));
    check(tree.small.length === 0, label + ": кнопки дерева не меньше 44 px " + JSON.stringify(tree.small));
    check(tree.scrollW <= 390, label + ": дерево без горизонтальной прокрутки");

    // Закреплённая шапка: всё над прокручиваемой областью (строка действий и вкладки).
    const headerHeights = {};
    for (const [view, act] of [["node", "view-node"], ["tree", "view-tree"]]) {
      await evalJs(`document.querySelector('[data-act="${act}"]').click()`);
      await sleep(150);
      headerHeights[view] = await evalJs(`(() => {
        const el = document.querySelector(".obe-overlay");
        const body = el.querySelector(".obe-body");
        return { view: el.dataset.view, h: Math.round(body.getBoundingClientRect().top - el.getBoundingClientRect().top) };
      })()`);
    }
    console.log("  INFO  высота шапки: " + JSON.stringify(headerHeights));
    check(headerHeights.tree.view === "tree" && headerHeights.tree.h <= 120, label + ": закреплённая шапка на вкладке дерева не выше 120 px: " + headerHeights.tree.h);
    check(headerHeights.node.view === "node" && headerHeights.node.h <= 120, label + ": закреплённая шапка на вкладке свойств не выше 120 px: " + headerHeights.node.h);

    // После прокрутки сверху остаются только панель действий и вкладки с непрозрачным фоном.
    for (const [view, act] of [["tree", "view-tree"], ["node", "view-node"]]) {
      await evalJs("document.querySelector('[data-act=\"" + act + "\"]').click()");
      await sleep(80);
      const pinned = await evalJs(JSON.parse("\"(() => {\\n  const el = document.querySelector(\\\".obe-overlay\\\");\\n  const body = el.querySelector(\\\".obe-body\\\");\\n  const er = el.getBoundingClientRect();\\n  const before = body.getBoundingClientRect().top;\\n  body.scrollTop = 80;\\n  const parts = [...el.children].filter(c => {\\n    const st = getComputedStyle(c);\\n    return c !== body && st.display !== \\\"none\\\" && st.position !== \\\"absolute\\\" && c.getBoundingClientRect().height > 0;\\n  });\\n  const bars = [el.querySelector(\\\".obe-structure-bar\\\"), el.querySelector(\\\".obe-tabs\\\")];\\n  const opaque = bars.map(b => {\\n    const r = b.getBoundingClientRect();\\n    const st = getComputedStyle(b);\\n    const m = st.backgroundColor.match(/^rgba?\\\\((.*)\\\\)$/);\\n    const vals = m ? m[1].split(\\\",\\\").map(Number) : [];\\n    return {\\n      alpha: vals.length === 3 ? 1 : (vals.length === 4 ? vals[3] : 0),\\n      full: Math.abs(r.left - er.left) <= 1 && Math.abs(r.right - er.right) <= 1,\\n      opacity: Number(st.opacity)\\n    };\\n  });\\n  const tabs = bars[1].getBoundingClientRect();\\n  const hit = document.elementFromPoint(er.left + 3, tabs.top + tabs.height / 2);\\n  const result = {\\n    view: el.dataset.view,\\n    h: body.getBoundingClientRect().top - er.top,\\n    stable: Math.abs(body.getBoundingClientRect().top - before) < 1,\\n    parts: parts.map(p => p.className),\\n    opaque,\\n    covered: Boolean(hit && hit.closest(\\\".obe-tabs\\\"))\\n  };\\n  body.scrollTop = 0;\\n  return result;\\n})()\""));
      check(pinned.view === view && pinned.h > 0 && pinned.h <= 120 && pinned.stable &&
        JSON.stringify(pinned.parts) === JSON.stringify(["obe-structure-bar", "obe-tabs"]),
        label + ": при прокрутке закреплены только действия и вкладки " + JSON.stringify(pinned));
      check(pinned.opaque.every((o) => o.alpha === 1 && o.opacity === 1 && o.full) && pinned.covered,
        label + ": закреплённая шапка и вкладки закрывают всю ширину непрозрачным фоном " + JSON.stringify(pinned.opaque));
    }
    const nameFit = await evalJs(`(() => {
      const ta = document.querySelector('[data-obe="structure-name"]');
      if (!ta) return null;
      return { value: ta.value, clipped: ta.scrollHeight > ta.clientHeight + 1 || ta.scrollWidth > ta.clientWidth + 1, variant: Boolean(document.querySelector('[data-field="structure.variantLabel"]')) };
    })()`);
    check(nameFit && !nameFit.clipped && nameFit.value.length > 0, label + ": название штата видно целиком " + JSON.stringify(nameFit));
    check(nameFit && nameFit.variant, label + ": подпись варианта штата редактируется");
    const metaPlace = await evalJs(`(() => { const m = document.querySelector('[data-obe="structure-meta"]'); const pane = document.querySelector('[data-obe="tree-pane"]'); const tree = document.querySelector(".obe-tree"); return { inPane: Boolean(m && pane && pane.contains(m)), aboveTree: Boolean(m && tree && (m.compareDocumentPosition(tree) & Node.DOCUMENT_POSITION_FOLLOWING)), pinned: Boolean(document.querySelector('.obe-structure-bar [data-obe="structure-meta"]')) }; })()`);
    check(metaPlace.inPane && metaPlace.aboveTree && !metaPlace.pinned, label + ": название и вариант штата лежат в прокручиваемой области дерева над деревом " + JSON.stringify(metaPlace));


    await evalJs(`document.querySelector('.obe-node[data-node-id="fx_hq"] .obe-node-main').click()`);
    await sleep(200);
    const props = await evalJs(`(() => {
      const el = document.querySelector(".obe-overlay");
      const vis = (n) => n && getComputedStyle(n).display !== "none";
      const small = [...el.querySelectorAll("button")].filter((b) => { const q = b.getBoundingClientRect(); return q.width > 0 && q.height > 0 && (q.height < 44 || q.width < 44); }).map((b) => b.textContent.trim() || b.getAttribute("aria-label"));
      return { view: el.dataset.view, tree: vis(el.querySelector('[data-obe="tree-pane"]')), node: vis(el.querySelector('[data-obe="node-pane"]')), roles: el.querySelectorAll("[data-role-index]").length, small, scrollW: document.documentElement.scrollWidth, name: el.querySelector('[data-field="name"]')?.value };
    })()`);
    check(props.view === "node" && props.node && !props.tree, label + ": выбор узла открывает свойства, дерево скрыто " + JSON.stringify([props.view, props.node, props.tree]));
    check(props.name === "Управление" && props.roles === 1, label + ": свойства показывают узел и его должности");
    check(props.small.length === 0, label + ": кнопки свойств не меньше 44 px " + JSON.stringify(props.small));
    check(props.scrollW <= 390, label + ": свойства без горизонтальной прокрутки (" + props.scrollW + ")");


    // Длинные названия не обрезаются: должность растёт при вводе, списки переносят текст.
    await evalJs("(() => {\n  const set = (selector, value) => {\n    const el = document.querySelector(selector);\n    el.value = value;\n    el.dispatchEvent(new Event(\"input\", { bubbles: true }));\n    el.dispatchEvent(new Event(\"change\", { bubbles: true }));\n  };\n  window.__restore = {\n    role: document.querySelector('[data-role=\"title\"][data-index=\"0\"]').value,\n    weapon: document.querySelector('[data-role=\"weaponId\"]').value,\n    equipment: document.querySelector('[data-equipment=\"name\"]').value,\n    parent: document.querySelector('[data-field=\"parent\"]').value,\n    parentName: document.querySelector('[data-field=\"parent\"]').selectedOptions[0].textContent.replace(/^(?:— )+/, \"\").trim()\n  };\n  const parentName = \"Батальон с очень длинным названием для проверки переноса строк в списке подчинения\";\n  const target = [...document.querySelectorAll(\".obe-node\")].find(n => n.dataset.nodeId === window.__restore.parent);\n  target.querySelector(\".obe-node-main\").click();\n  set('[data-field=\"name\"]', parentName);\n  document.querySelector('[data-act=\"view-tree\"]').click();\n  document.querySelector('.obe-node[data-node-id=\"fx_hq\"] .obe-node-main').click();\n\n  const role = document.querySelector('[data-role=\"title\"][data-index=\"0\"]');\n  role.value = \"Заступники КБ (озброєння, тил, артилерія та ін.)\";\n  role.dispatchEvent(new Event(\"input\", { bubbles: true }));\n  window.__inputRole = { clipped: role.scrollHeight > role.clientHeight + 1 || role.scrollWidth > role.clientWidth + 1, height: role.getBoundingClientRect().height };\n  role.dispatchEvent(new Event(\"change\", { bubbles: true }));\n\n  const weapons = [...document.querySelector('[data-role=\"weaponId\"]').options].filter(o => o.value);\n  weapons.sort((a, b) => b.textContent.length - a.textContent.length);\n  set('[data-role=\"weaponId\"]', weapons[0].value);\n  set('[data-equipment=\"name\"]', \"Бронетранспортёр с дополнительным оборудованием и средствами связи подразделения\");\n  return true;\n})()");
    await sleep(100);
    const longFit = await evalJs("(() => {\n  const p = document.querySelector('[data-obe=\"node-pane\"]');\n  const pr = p.getBoundingClientRect();\n  const clipped = [];\n  for (const e of p.querySelectorAll(\"textarea, input:not([type=checkbox]), button, .obe-select-text, .obe-item-name, .obe-node-head-text\")) {\n    const r = e.getBoundingClientRect();\n    if (!r.width || !r.height) continue;\n    let bad = r.left < pr.left - 1 || r.right > pr.right + 1;\n    if (e.tagName === \"INPUT\" && e.type !== \"number\") {\n      const st = getComputedStyle(e);\n      const ctx = document.createElement(\"canvas\").getContext(\"2d\");\n      ctx.font = st.font;\n      const avail = e.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight);\n      if (ctx.measureText(e.value).width > avail + 1) bad = true;\n    } else if (e.tagName !== \"INPUT\") {\n      if (e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1) bad = true;\n    }\n    if (bad) clipped.push((e.value || e.textContent || e.tagName).trim());\n  }\n  const selects = [...p.querySelectorAll(\"select\")];\n  const selectBad = [];\n  for (const sel of selects) {\n    const wrap = sel.closest(\".obe-select-wrap\");\n    let expected = sel.selectedOptions[0] ? sel.selectedOptions[0].textContent.trim() : \"\";\n    if (sel.dataset.field === \"parent\") expected = expected.replace(/^(?:— )+/, \"\");\n    const visible = wrap ? wrap.querySelector(\".obe-select-text\") : null;\n    if (!visible || visible.textContent.trim() !== expected) selectBad.push(expected);\n    else {\n      const r = visible.getBoundingClientRect();\n      if (r.height === 0 || r.right > pr.right + 1 || visible.scrollWidth > visible.clientWidth + 1 || visible.scrollHeight > visible.clientHeight + 1) selectBad.push(expected);\n    }\n  }\n  const role = p.querySelector('[data-role=\"title\"][data-index=\"0\"]');\n  const weapon = p.querySelector('[data-role=\"weaponId\"]');\n  const row = weapon.closest(\".obe-role\");\n  const wr = weapon.getBoundingClientRect();\n  const rr = row.getBoundingClientRect();\n  const rs = getComputedStyle(row);\n  const inner = rr.width - parseFloat(rs.paddingLeft) - parseFloat(rs.paddingRight) - parseFloat(rs.borderLeftWidth) - parseFloat(rs.borderRightWidth);\n  const count = row.querySelector('[data-role=\"count\"]').getBoundingClientRect();\n  return {\n    clipped, selectBad, selects: selects.length,\n    role: role.value, roleHeight: role.getBoundingClientRect().height,\n    roleClipped: role.scrollHeight > role.clientHeight + 1 || role.scrollWidth > role.clientWidth + 1,\n    weaponWidth: wr.width, inner, separate: wr.top >= Math.max(count.bottom, role.getBoundingClientRect().bottom) - 1,\n    parent: (p.querySelector('[data-field=\"parent\"]')?.selectedOptions[0]?.textContent || \"\").trim(),\n    scrollW: p.scrollWidth, clientW: p.clientWidth\n  };\n})()");
    const inputRole = await evalJs("window.__inputRole");
    check(longFit.role === "Заступники КБ (озброєння, тил, артилерія та ін.)" && !longFit.roleClipped && longFit.roleHeight > 44 && !inputRole.clipped && inputRole.height > 44,
      label + ": длинное название должности видно целиком при вводе и после смены вкладки " + JSON.stringify({ role: longFit.role, height: longFit.roleHeight, inputRole }));
    check(longFit.separate && longFit.weaponWidth >= longFit.inner - 2,
      label + ": вооружение должности занимает отдельную строку во всю ширину " + JSON.stringify({ width: longFit.weaponWidth, inner: longFit.inner, separate: longFit.separate }));
    check(longFit.parent === "Батальон с очень длинным названием для проверки переноса строк в списке подчинения" && longFit.selects > 0 && longFit.selectBad.length === 0,
      label + ": выбранные значения всех списков свойств показаны целиком " + JSON.stringify({ parent: longFit.parent, selects: longFit.selects, bad: longFit.selectBad }));
    check(longFit.clipped.length === 0 && longFit.scrollW <= longFit.clientW + 1,
      label + ": на вкладке свойств нет обрезанных названий и полей " + JSON.stringify(longFit.clipped));
    await evalJs("(() => {\n  const o = window.__restore;\n  const set = (selector, value) => {\n    const el = document.querySelector(selector);\n    el.value = value;\n    el.dispatchEvent(new Event(\"input\", { bubbles: true }));\n    el.dispatchEvent(new Event(\"change\", { bubbles: true }));\n  };\n  set('[data-role=\"title\"][data-index=\"0\"]', o.role);\n  set('[data-role=\"weaponId\"]', o.weapon);\n  set('[data-equipment=\"name\"]', o.equipment);\n  [...document.querySelectorAll(\".obe-node\")].find(n => n.dataset.nodeId === o.parent).querySelector(\".obe-node-main\").click();\n  set('[data-field=\"name\"]', o.parentName);\n  document.querySelector('[data-act=\"view-tree\"]').click();\n  document.querySelector('.obe-node[data-node-id=\"fx_hq\"] .obe-node-main').click();\n  return true;\n})()");
    await sleep(100);

    await evalJs(`(() => { const i = document.querySelector('[data-field="personnel.current"]'); i.value = "3"; i.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await evalJs(`document.querySelector('[data-act="add-weapon"]').click()`);
    await evalJs(`document.querySelector('[data-act="save"]').click()`);
    await sleep(200);
    const saved = await evalJs(`(() => {
      const s = window.__saved[window.__saved.length - 1];
      const hq = s && s.root.children.find((c) => c.id === "fx_hq");
      const raw = localStorage.getItem("frago.orbat.custom.v1");
      return { n: window.__saved.length, id: s && s.id, custom: s && s.custom, current: hq && hq.personnel.current, weapons: hq && hq.weapons.length, ak: hq && (hq.weapons.find((w) => w.id === "ak74") || {}).count, profiles: hq && hq.weapons.every((w) => "combatProfileId" in w), hqSpec: hq && hq.symbolSpec.hq, stored: raw ? JSON.parse(raw).length : 0, builtin: window.__fx[0].root.children[0].personnel.current, msg: document.querySelector('[data-obe="message"]')?.textContent || "" };
    })()`);
    check(saved.n === 1 && typeof saved.id === "string" && saved.id.startsWith("user_"), label + ": сохранение вызывает onSaved с пользовательским штатом " + saved.id);
    check(saved.current === 3 && saved.ak === 4 && saved.profiles, label + ": правка численности и добавленное вооружение сохранены с combatProfileId " + JSON.stringify(saved));
    check(saved.hqSpec === true && saved.builtin === 4, label + ": symbolSpec сохранён, встроенный штат не изменён");
    check(saved.stored === 1, label + ": штат записан в localStorage");

    // Несохранённые правки: «‹ Штаты», «×» и Escape спрашивают внутри окна.
    await evalJs(`document.querySelector('[data-act="view-tree"]').click()`);
    await sleep(100);
    await evalJs(`(() => { const i = document.querySelector('[data-field="structure.variantLabel"]'); i.value = "Вариант проверки"; i.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await evalJs(`document.querySelector('[data-act="back-list"]').click()`);
    await sleep(100);
    const prompt1 = await evalJs(`(() => {
      const el = document.querySelector(".obe-overlay");
      const pr = el.querySelector('[data-obe="prompt"]');
      const labels = pr ? [...pr.querySelectorAll("button")].map((b) => b.textContent.trim()) : [];
      const small = pr ? [...pr.querySelectorAll("button")].filter((b) => { const q = b.getBoundingClientRect(); return q.height < 44 || q.width < 44; }).length : -1;
      return { open: Boolean(pr), labels, small, view: el.dataset.view };
    })()`);
    check(prompt1.open && prompt1.view === "tree", label + ": «‹ Штаты» при несохранённых правках показывает вопрос в окне " + JSON.stringify(prompt1));
    check(["Сохранить", "Выйти без сохранения", "Остаться"].every((t) => prompt1.labels.includes(t)) && prompt1.small === 0, label + ": в вопросе есть «Сохранить», «Выйти без сохранения», «Остаться», кнопки не меньше 44 px " + JSON.stringify(prompt1.labels));

    await evalJs(`document.querySelector(".obe-overlay").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await sleep(100);
    const esc1 = await evalJs(`({ prompt: Boolean(document.querySelector('[data-obe="prompt"]')), view: document.querySelector(".obe-overlay")?.dataset.view, overlay: Boolean(document.querySelector(".obe-overlay")) })`);
    check(esc1.overlay && !esc1.prompt && esc1.view === "tree", label + ": Escape при открытом вопросе закрывает вопрос и оставляет в редакторе " + JSON.stringify(esc1));

    await evalJs(`document.querySelector('[data-act="back-list"]').click()`);
    await sleep(100);
    await evalJs(`document.querySelector('[data-act="prompt-stay"]').click()`);
    await sleep(100);
    const stay = await evalJs(`({ prompt: Boolean(document.querySelector('[data-obe="prompt"]')), view: document.querySelector(".obe-overlay")?.dataset.view, variant: window.__ed.getStructure()?.variantLabel })`);
    check(!stay.prompt && stay.view === "tree" && stay.variant === "Вариант проверки", label + ": «Остаться» закрывает вопрос и сохраняет правки " + JSON.stringify(stay));

    await evalJs(`document.querySelector('[data-act="close"]').click()`);
    await sleep(100);
    const closeAsk = await evalJs(`({ prompt: Boolean(document.querySelector('[data-obe="prompt"]')), overlay: Boolean(document.querySelector(".obe-overlay")), closed: window.__closed })`);
    check(closeAsk.prompt && closeAsk.overlay && closeAsk.closed === 0, label + ": «×» при несохранённых правках спрашивает, а не закрывает " + JSON.stringify(closeAsk));
    await evalJs(`document.querySelector('[data-act="prompt-discard"]').click()`);
    await sleep(100);
    const discarded = await evalJs(`({ overlay: Boolean(document.querySelector(".obe-overlay")), closed: window.__closed, stored: JSON.parse(localStorage.getItem("frago.orbat.custom.v1") || "[]").map((x) => x.variantLabel) })`);
    check(!discarded.overlay && discarded.closed === 1 && !discarded.stored.includes("Вариант проверки"), label + ": «Выйти без сохранения» закрывает редактор и не записывает правки " + JSON.stringify(discarded));

    // Сохранение из вопроса.
    await evalJs(`window.__open()`);
    await sleep(200);
    await evalJs(`document.querySelector('.obe-card-main[data-kind="builtin"]').click()`);
    await sleep(150);
    await evalJs(`(() => { const i = document.querySelector('[data-field="structure.variantLabel"]'); i.value = "Вариант сохранён"; i.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await evalJs(`document.querySelector('[data-act="back-list"]').click()`);
    await sleep(100);
    await evalJs(`document.querySelector('[data-act="prompt-save"]').click()`);
    await sleep(150);
    const savedFromPrompt = await evalJs(`({ view: document.querySelector(".obe-overlay")?.dataset.view, prompt: Boolean(document.querySelector('[data-obe="prompt"]')), stored: JSON.parse(localStorage.getItem("frago.orbat.custom.v1") || "[]").map((x) => x.variantLabel) })`);
    check(savedFromPrompt.view === "list" && !savedFromPrompt.prompt && savedFromPrompt.stored.includes("Вариант сохранён"), label + ": «Сохранить» в вопросе записывает штат с подписью варианта и уходит к списку " + JSON.stringify(savedFromPrompt));

    // Неудачное сохранение из вопроса оставляет в редакторе и показывает ошибку.
    await evalJs(`document.querySelector('.obe-card-main[data-kind="builtin"]').click()`);
    await sleep(150);
    await evalJs(`(() => { const i = document.querySelector('[data-field="structure.name"]'); i.value = ""; i.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await evalJs(`document.querySelector('[data-act="close"]').click()`);
    await sleep(100);
    await evalJs(`document.querySelector('[data-act="prompt-save"]').click()`);
    await sleep(150);
    const failedSave = await evalJs(`(() => { const m = document.querySelector('[data-obe="message"]'); return { overlay: Boolean(document.querySelector(".obe-overlay")), view: document.querySelector(".obe-overlay")?.dataset.view, prompt: Boolean(document.querySelector('[data-obe="prompt"]')), error: Boolean(m && m.classList.contains("obe-message-error")), closed: window.__closed }; })()`);
    check(failedSave.overlay && failedSave.view !== "list" && !failedSave.prompt && failedSave.error && failedSave.closed === 1, label + ": если сохранение из вопроса не удалось, редактор остаётся открыт и показывает ошибку " + JSON.stringify(failedSave));

    // Сообщение об успешном сохранении исчезает само.
    await evalJs(`(() => { const i = document.querySelector('[data-field="structure.name"]'); i.value = "Штат после ошибки"; i.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await evalJs(`document.querySelector('[data-act="save"]').click()`);
    await sleep(150);
    const msgShown = await evalJs(`document.querySelector('[data-obe="message"]')?.className || ""`);
    await sleep(3400);
    const msgGone = await evalJs(`!document.querySelector('[data-obe="message"]')`);
    check(msgShown.includes("obe-message-ok") && msgGone, label + ": сообщение об успешном сохранении показано и исчезло само " + JSON.stringify([msgShown, msgGone]));

    await evalJs(`(() => { const i = document.querySelector('[data-field="structure.name"]'); i.value = "Штат с несохранённой правкой"; i.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await evalJs(`document.querySelector('[data-act="close"]').click()`);
    await sleep(100);
    const userCloseAsk = await evalJs(`({ prompt: Boolean(document.querySelector('[data-obe="prompt"]')), overlay: Boolean(document.querySelector(".obe-overlay")) })`);
    check(userCloseAsk.prompt && userCloseAsk.overlay, label + ": «×» при несохранённых правках по-прежнему спрашивает " + JSON.stringify(userCloseAsk));
    await evalJs(`document.querySelector('[data-act="prompt-stay"]').click()`);
    await sleep(100);

    await evalJs('document.querySelector(".obe-overlay").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    await sleep(100);
    const escapeAsk = await evalJs("({ prompt: Boolean(document.querySelector('[data-obe=\"prompt\"]')), overlay: Boolean(document.querySelector(\".obe-overlay\")), closed: window.__closed })");
    check(escapeAsk.prompt && escapeAsk.overlay && escapeAsk.closed === 1, label + ": Escape при несохранённых правках спрашивает, а не закрывает " + JSON.stringify(escapeAsk));
    if (escapeAsk.prompt) await evalJs('document.querySelector(\'[data-act="prompt-stay"]\').click()');
    await sleep(100);

    await evalJs(`window.__ed.close()`);
    await sleep(100);
    const progClose = await evalJs(`({ prompt: Boolean(document.querySelector('[data-obe="prompt"]')), gone: !document.querySelector(".obe-overlay"), closed: window.__closed })`);
    check(progClose.gone && !progClose.prompt && progClose.closed === 2, label + ": программный close() закрывает редактор без вопроса даже при несохранённых правках " + JSON.stringify(progClose));
    const askAgain = await evalJs(`Boolean(document.querySelector('[data-obe="prompt"]'))`);
    if (askAgain) await evalJs(`document.querySelector('[data-act="prompt-discard"]').click()`);
    await sleep(100);
    const closed = await evalJs(`({ gone: !document.querySelector(".obe-overlay"), closed: window.__closed })`);
    check(closed.gone && closed.closed === 2, label + ": кнопка закрытия убирает окно и вызывает onClose " + JSON.stringify(closed));
  });
} catch (e) {
  failures.push(String(e && e.stack || e));
  console.log("  FAIL  " + (e && e.stack || e));
} finally {
  server.close();
}

console.log(`\n[orbat_editor] ${passed}/${passed + failures.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);

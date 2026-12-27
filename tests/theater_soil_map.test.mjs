// Театр: грунты, сезонная проходимость, MGRS и 2D-топоподложка.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, assertNear } from "./harness.mjs";
import * as M from "../src/mgrs.js";
import * as T from "../src/theater_soil_map.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CITIES = [
  ["Житомир", 50.2547, 28.6587, "35U", "zhytomyr"],
  ["Гостомель", 50.6035, 30.1919, "36U", "kyiv"],
  ["Киев", 50.4501, 30.5234, "36U", "kyiv"],
  ["Чернигов", 51.4982, 31.2893, "36U", "chernihiv"],
  ["Сумы", 50.9077, 34.7981, "36U", "sumy"],
  ["Харьков", 49.9935, 36.2304, "37U", "kharkiv"],
  ["Донецк", 48.0159, 37.8028, "37U", "donetsk"],
  ["Луганск", 48.5740, 39.3078, "37U", "luhansk"],
  ["Запорожье", 47.8388, 35.1396, "36T", "zaporizhzhia"],
  ["Херсон", 46.6354, 32.6169, "36T", "kherson"],
  ["Симферополь", 44.9521, 34.1024, "36T", "crimea"],
  ["Курск", 51.7304, 36.1926, "37U", "kursk"],
  ["Белгород", 50.5954, 36.5873, "37U", "belgorod"],
  ["Брянск", 53.2434, 34.3654, "36U", "bryansk"],
  ["Ростов-на-Дону", 47.2357, 39.7015, "37T", "rostov"],
];

suite("theater MGRS");

test("15 ключевых городов: MGRS, зона и регион", () => {
  const zones = new Set();
  for (const [name, lat, lon, zone, region] of CITIES) {
    const s = T.getSoilAtLatLon(lat, lon);
    assertEqual(s.mgrs, M.latLonToMgrs(lat, lon, 1), name + " mgrs");
    assertEqual(s.mgrsZone, zone, name + " zone " + s.mgrs);
    assert(s.inTheater, name + " внутри рамки театра");
    assertEqual(s.regionId, region, name + " region");
    assert(/^[0-9]{2}[CTU][A-Z]{2}\d{10}$/.test(s.mgrs), name + " формат MGRS " + s.mgrs);
    assertEqual(s.mgrs10.length, s.mgrs.length - 2, name + " 10 м");
    assertEqual(s.mgrs100.length, s.mgrs.length - 4, name + " 100 м");
    assertEqual(s.mgrs1000.length, s.mgrs.length - 6, name + " 1 км");
    zones.add(s.mgrsZone);
    const back = T.getSoilAtMgrs(s.mgrs);
    assertEqual(back.regionId, region, name + " через MGRS");
    assertNear(back.lat, lat, 0.00002, name + " lat roundtrip");
    assertNear(back.lon, lon, 0.00003, name + " lon roundtrip");
  }
  for (const z of ["35U", "36U", "36T", "37U", "37T"]) assert(zones.has(z), "покрыта зона " + z);
  assert(CITIES.length >= 13);
});

test("рамка театра и все 20 регионов заданы", () => {
  const b = T.THEATER_BOUNDS;
  assertEqual(b.latMin, 44.0);
  assertEqual(b.lonMin, 27.0);
  assertEqual(b.lonMax, 41.5);
  assert(b.latMax >= 53.24, "Брянск внутри северной границы");
  const ids = T.SOIL_DATA.regions.map((r) => r.id).sort();
  assertEqual(ids.length, 20, "20 регионов");
  for (const id of ["zhytomyr", "kyiv", "chernihiv", "sumy", "poltava", "cherkasy", "kirovohrad", "dnipro", "kharkiv", "luhansk", "donetsk", "zaporizhzhia", "kherson", "mykolaiv", "crimea", "kursk", "belgorod", "bryansk", "voronezh", "rostov"]) {
    assert(ids.includes(id), "регион " + id);
  }
});

suite("theater soil");

test("классы грунтов и проценты гранулометрии", () => {
  const samples = [
    [50.6035, 30.1919, "gray_forest_loam"],
    [51.20, 28.60, "polissia_sandy_peat"],
    [49.5883, 34.5514, "chernozem_clay_loam"],
    [48.0159, 37.8028, "chernozem_clay_loam"],
    [44.9521, 34.1024, "steppe_chestnut_loam"],
    [44.50, 34.16, "crimean_mountain_rocky"],
    [46.05, 34.40, "sivash_saline_marsh"],
    [46.45, 33.00, "oleshky_sand"],
    [53.2434, 34.3654, "polissia_sandy_peat"],
  ];
  for (const [lat, lon, cls] of samples) {
    const s = T.getSoilAtLatLon(lat, lon);
    assertEqual(s.soilClass, cls, lat + "," + lon);
    const sum = s.clayPct + s.sandPct + s.siltPct;
    assertNear(sum, 100, 0.4, "сумма фракций " + sum);
    assert(s.clayPct >= 0 && s.sandPct >= 0 && s.siltPct >= 0);
    assert(s.trafficability.dry && s.trafficability.wet_rasputitsa && s.trafficability.frozen);
  }
  const hostomel = T.getSoilAtLatLon(50.60, 30.19);
  assertNear(hostomel.clayPct, 17.7, 0.6, "Гостомель глина близка к живой выборке SoilGrids");
  assertNear(hostomel.sandPct, 41.0, 1.0, "Гостомель песок близок к живой выборке SoilGrids");
});

test("сезонная проходимость: чернозём, Полесье, мороз", () => {
  const ch = T.getSoilAtLatLon(49.5883, 34.5514);
  assertEqual(ch.soilClass, "chernozem_clay_loam");
  const wet = ch.trafficability.wet_rasputitsa;
  const dry = ch.trafficability.dry;
  const fr = ch.trafficability.frozen;
  assert(wet.wheeled < wet.tracked, "распутица: колёсные медленнее гусеничных");
  assert(wet.tracked < dry.tracked, "распутица медленнее сухого для гусениц");
  assert(wet.wheeled < dry.wheeled, "распутица медленнее сухого для колёс");
  assert(fr.wheeled > wet.wheeled, "мороз восстанавливает колёсную проходимость");
  assert(fr.tracked > wet.tracked, "мороз восстанавливает гусеничную проходимость");
  assert(wet.wheeled <= 0.35, "чернозём в распутицу сильно штрафует колёса");

  const pol = T.getSoilAtLatLon(51.20, 28.60);
  assertEqual(pol.soilClass, "polissia_sandy_peat");
  assert(pol.trafficability.wet_rasputitsa.tracked < pol.trafficability.dry.tracked, "болото Полесья хуже сухого");
  assert(pol.trafficability.wet_rasputitsa.tracked < ch.trafficability.dry.tracked, "болото хуже сухого чернозёма");
  assert(pol.trafficability.wet_rasputitsa.wheeled < pol.trafficability.dry.wheeled);
  assert(pol.trafficability.frozen.tracked > pol.trafficability.wet_rasputitsa.tracked, "промерзание болота");

  const siv = T.getSoilAtLatLon(46.05, 34.40);
  assert(siv.trafficability.wet_rasputitsa.wheeled < wet.wheeled, "Сиваш хуже чернозёма в распутицу");
});

test("детерминизм и lookup по MGRS", () => {
  const a = T.getSoilAtLatLon(48.02, 37.80);
  const b = T.getSoilAtLatLon(48.02, 37.80);
  assertEqual(JSON.stringify(a), JSON.stringify(b));
  const m = T.getSoilAtMgrs("36UUB0129709498");
  assertEqual(m.queryMgrs, "36UUB0129709498");
  assertEqual(m.regionId, "kyiv");
  assertEqual(m.soilClass, "gray_forest_loam");
});

test("живой SoilGrids откатывается на офлайн без сети", async () => {
  const offline = T.getSoilAtLatLon(50.60, 30.19);
  const failed = await T.fetchLiveSoilGrids(50.60, 30.19, { fetchImpl: async () => { throw new Error("offline"); } });
  assertEqual(failed.live.ok, false);
  assertEqual(failed.soilClass, offline.soilClass);
  assertEqual(failed.clayPct, offline.clayPct);
  const nodata = await T.fetchLiveSoilGrids(50.25, 28.66, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ properties: { layers: [
        { name: "clay", unit_measure: { d_factor: 10 }, depths: [{ values: { mean: null } }] },
        { name: "sand", unit_measure: { d_factor: 10 }, depths: [{ values: { mean: null } }] },
        { name: "silt", unit_measure: { d_factor: 10 }, depths: [{ values: { mean: null } }] },
      ] } }),
    }),
  });
  assertEqual(nodata.live.ok, false);
  assertEqual(nodata.live.reason, "nodata");
  const ok = await T.fetchLiveSoilGrids(50.60, 30.19, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ properties: { layers: [
        { name: "clay", unit_measure: { d_factor: 10 }, depths: [{ values: { mean: 177 } }] },
        { name: "sand", unit_measure: { d_factor: 10 }, depths: [{ values: { mean: 410 } }] },
        { name: "silt", unit_measure: { d_factor: 10 }, depths: [{ values: { mean: 413 } }] },
        { name: "bdod", unit_measure: { d_factor: 100 }, depths: [{ values: { mean: 115 } }] },
      ] } }),
    }),
  });
  assertEqual(ok.live.ok, true);
  assertNear(ok.live.clayPct, 17.7, 1e-9);
  assertNear(ok.live.sandPct, 41.0, 1e-9);
  assertNear(ok.live.bulkDensityKgDm3, 1.15, 1e-9);
});

suite("topo tiles");

test("координаты тайлов и URL 2D-подложек", () => {
  const t = T.latLonToTile(50.6035, 30.1919, 7);
  assertEqual(t.z, 7);
  assertEqual(t.x, 74);
  assertEqual(t.y, 43);
  const otm = T.getTopoTileUrl(7, 75, 43, "opentopomap");
  assert(/^https:\/\/[abc]\.tile\.opentopomap\.org\/7\/75\/43\.png$/.test(otm), otm);
  assertEqual(T.getTopoTileUrl(7, 75, 43, "osm"), "https://tile.openstreetmap.org/7/75/43.png");
  const ll = T.tileToLatLon(t.x, t.y, 7);
  const back = T.latLonToTile(ll.lat - 1e-6, ll.lon + 1e-6, 7);
  assertEqual(back.x, t.x);
  assertEqual(back.y, t.y);
});

suite("hygiene");

test("нет Math.random и запрещённой аббревиатуры", () => {
  const files = [
    "data/theater_regions_soil.json",
    "src/theater_soil_map.js",
    "theater_map.html",
    "tests/theater_soil_map.test.mjs",
  ];
  const banned = "БР" + "О";
  for (const f of files) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes("Math." + "random("), f + " содержит Math.random");
    assert(!txt.includes(banned), f + " содержит запрещённую аббревиатуру");
  }
  const html = fs.readFileSync(path.join(ROOT, "theater_map.html"), "utf8");
  assert(!/three\.js|cesium|webgl/i.test(html), "карта только 2D");
  assert(html.includes("OpenTopoMap") && html.includes("Распутица") && html.includes("Мороз"));
});

suite("theater map page");

test("theater_map.html открывается в headless Chrome без ошибок", () => {
  const driver = path.join("/tmp", "theater_chrome_driver_" + process.pid + ".mjs");
  fs.writeFileSync(driver, "import fs from \"node:fs\";\nimport http from \"node:http\";\nimport path from \"node:path\";\nimport { spawn } from \"node:child_process\";\nconst ROOT = process.argv[2];\nfunction contentType(file) {\n  if (file.endsWith(\".html\")) return \"text/html; charset=utf-8\";\n  if (file.endsWith(\".js\")) return \"text/javascript; charset=utf-8\";\n  if (file.endsWith(\".json\")) return \"application/json; charset=utf-8\";\n  return \"application/octet-stream\";\n}\nconst server = http.createServer((req, res) => {\n  const urlPath = decodeURIComponent((req.url || \"/\").split(\"?\")[0]);\n  const rel = urlPath === \"/\" ? \"/theater_map.html\" : urlPath;\n  const file = path.normalize(path.join(ROOT, rel));\n  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }\n  fs.readFile(file, (err, buf) => {\n    if (err) { res.writeHead(404); res.end(\"missing\"); return; }\n    res.writeHead(200, { \"content-type\": contentType(file) });\n    res.end(buf);\n  });\n});\nawait new Promise((r) => server.listen(0, \"127.0.0.1\", r));\nconst port = server.address().port;\nconst cdpPort = 9400 + (process.pid % 200);\nconst profile = \"/tmp/chrome-theater-soil-\" + process.pid;\nconst chrome = spawn(\"google-chrome\", [\"--headless=new\", \"--no-sandbox\", \"--disable-gpu\", \"--remote-debugging-port=\" + cdpPort, \"--window-size=1400,900\", \"--user-data-dir=\" + profile, \"about:blank\"], { stdio: \"ignore\" });\nconst sleep = (ms) => new Promise((r) => setTimeout(r, ms));\nlet page = null;\nfor (let i = 0; i < 60; i++) {\n  try {\n    const list = await (await fetch(\"http://127.0.0.1:\" + cdpPort + \"/json\")).json();\n    page = list.find((t) => t.type === \"page\");\n    if (page) break;\n  } catch {}\n  await sleep(200);\n}\nif (!page) { chrome.kill(); server.close(); console.log(JSON.stringify({ ok: false, error: \"Chrome CDP не поднялся\" })); process.exit(1); }\nconst ws = new WebSocket(page.webSocketDebuggerUrl);\nawait new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });\nlet id = 0;\nconst pending = new Map();\nconst logs = [];\nws.onmessage = (ev) => {\n  const m = JSON.parse(ev.data);\n  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }\n  if (m.method === \"Runtime.consoleAPICalled\" && (m.params.type === \"error\" || m.params.type === \"warning\")) {\n    logs.push(m.params.type + \": \" + m.params.args.map((a) => a.value ?? a.description).join(\" \"));\n  }\n  if (m.method === \"Runtime.exceptionThrown\") logs.push(\"EXC: \" + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));\n  if (m.method === \"Log.entryAdded\" && m.params.entry.level === \"error\") logs.push(\"LOG: \" + m.params.entry.text + \" \" + (m.params.entry.url || \"\"));\n};\nconst send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });\nawait send(\"Runtime.enable\");\nawait send(\"Page.enable\");\nawait send(\"Log.enable\");\nawait send(\"Page.navigate\", { url: \"http://127.0.0.1:\" + port + \"/theater_map.html\" });\nlet ready = false;\nfor (let i = 0; i < 40; i++) {\n  await sleep(250);\n  const r = await send(\"Runtime.evaluate\", { expression: \"window.__theaterReady === true\", returnByValue: true });\n  if (r.result?.result?.value === true) { ready = true; break; }\n}\nawait sleep(2500);\nconst info = await send(\"Runtime.evaluate\", { expression: \"({tiles: document.querySelectorAll('#tiles img').length, inspect: document.getElementById('inspect').innerText, mgrs: window.__theaterInspect && window.__theaterInspect.mgrs, loadedTiles: [...document.querySelectorAll('#tiles img')].filter(i => i.complete && i.naturalWidth > 0).length})\", returnByValue: true });\nconst shot1 = await send(\"Page.captureScreenshot\", { format: \"png\" });\nawait send(\"Runtime.evaluate\", { expression: \"document.querySelector('#seasons button[data-season=wet_rasputitsa]').click();\" });\nawait sleep(300);\nconst season = await send(\"Runtime.evaluate\", { expression: \"document.getElementById('inspect').innerText\", returnByValue: true });\nawait send(\"Runtime.evaluate\", { expression: \"document.querySelector('#providers button[data-provider=osm]').click();\" });\nawait sleep(2500);\nconst osm = await send(\"Runtime.evaluate\", { expression: \"({tiles: document.querySelectorAll('#tiles img').length, loaded: [...document.querySelectorAll('#tiles img')].filter(i => i.complete && i.naturalWidth > 0).length, src: document.querySelector('#tiles img') && document.querySelector('#tiles img').src})\", returnByValue: true });\n// клик по карте в районе Курска: центр экрана, затем проверка инспектора\nconst rect = await send(\"Runtime.evaluate\", { expression: \"JSON.stringify(document.getElementById('mapWrap').getBoundingClientRect())\", returnByValue: true });\nfs.mkdirSync(\"/tmp/theater-soil-shots\", { recursive: true });\nfs.writeFileSync(\"/tmp/theater-soil-shots/theater_map.png\", Buffer.from(shot1.result.data, \"base64\"));\nconst shot2 = await send(\"Page.captureScreenshot\", { format: \"png\" });\nfs.writeFileSync(\"/tmp/theater-soil-shots/theater_map_osm.png\", Buffer.from(shot2.result.data, \"base64\"));\nconst v = info.result.result.value;\nconsole.log(JSON.stringify({ ready, tiles: v.tiles, loadedTiles: v.loadedTiles, mgrs: v.mgrs, inspect: v.inspect, seasonText: season.result.result.value, osm: osm.result.result.value, rect: rect.result.result.value, logs }));\nws.close(); chrome.kill(); server.close();\nprocess.exit(0);\n");
  const run = spawnSync(process.execPath, [driver, ROOT], { encoding: "utf8", timeout: 90000 });
  assertEqual(run.status, 0, "драйвер Chrome: " + run.stderr + run.stdout);
  const line = run.stdout.trim().split("\n").filter(Boolean).pop();
  fs.rmSync(driver, { force: true });
  const out = JSON.parse(line);
  assert(out.ready, "страница не сообщила готовность " + JSON.stringify(out));
  assert(out.tiles > 0, "тайлы подложки добавлены");
  assert(out.loadedTiles > 0, "хотя бы один тайл OpenTopoMap загрузился");
  assertEqual(out.mgrs, "36UUB0129709498");
  assert(out.inspect.includes("Киевская"), "инспектор стартовой точки: " + out.inspect.slice(0, 200));
  assert(/Распутица ◀/.test(out.seasonText) && /Сезон: Распутица/.test(out.seasonText), "переключатель распутицы: " + out.seasonText);
  assert(out.osm.loaded > 0 && /openstreetmap/.test(out.osm.src || ""), "переключение на OSM: " + JSON.stringify(out.osm));
  const bad = out.logs.filter((l) => !/Failed to load resource|net::ERR/i.test(l));
  assertEqual(bad.length, 0, "ошибки консоли: " + out.logs.join(" | "));
  console.log("    chrome: tiles=" + out.tiles + " loaded=" + out.loadedTiles + " osmLoaded=" + out.osm.loaded + " logs=" + JSON.stringify(out.logs));
});

const { summarize } = await import("./harness.mjs");
const { results, passed, failed, total } = summarize();
let suiteName = "";
for (const r of results) {
  if (r.suite !== suiteName) { suiteName = r.suite; console.log("\n[" + suiteName + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(String(r.error).split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\nИтого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);

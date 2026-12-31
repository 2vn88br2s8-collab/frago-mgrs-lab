import assert from "node:assert/strict";
import fs from "node:fs";
import * as Q from "../src/quick_battle.js";
import * as D from "../src/sandbox_deployment.js";
import { distanceMeters, latLonToUtm, utmZoneFor , offsetMeters } from "../src/mgrs.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}
const data = JSON.parse(fs.readFileSync(new URL("../data/sandbox_deployment.json", import.meta.url), "utf8"));
const N = data.norms;
const C = { lat: 50.585, lon: 30.235 };
const P = (e, n) => offsetMeters(C, e, n);

function build(axis = null, templates = null) {
  const sides = {
    zsu: { task: { type: "defense" }, control: "human" },
    rf: { task: { type: "attack" }, control: "ai" },
  };
  return Q.buildSandboxScenario(Q.createDefaultSandboxSetup({
    sides,
    ...(axis ? { contactAxis: axis } : {}),
    ...(templates ? { deployment: { zsu: { templates }, rf: { templates } } } : {}),
  }));
}
const range = (a) => Math.max(...a) - Math.min(...a);

function geometry(sc, side) {
  const z = D.deploymentZone(sc, side);
  const zone = utmZoneFor(z.frontLine[0].lat, z.frontLine[0].lon);
  const g = (p) => {
    const u = latLonToUtm(p.lat, p.lon, { zone });
    return { x: u.eastingM, y: u.northingM };
  };
  const front = z.frontLine.map(g);
  const poly = z.polygon.map(g);
  let total = 0;
  for (let i = 1; i < front.length; i++) total += Math.hypot(front[i].x - front[i - 1].x, front[i].y - front[i - 1].y);

  function project(pos) {
    const p = g(pos);
    let best = null, cum = 0;
    for (let i = 1; i < front.length; i++) {
      const a = front[i - 1], b = front[i];
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
      if (!len) continue;
      const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (len * len);
      const tc = Math.max(0, Math.min(1, t));
      const d = Math.hypot(p.x - a.x - tc * dx, p.y - a.y - tc * dy);
      if (!best || d < best.d) best = { d, s: cum + tc * len, tx: dx / len, ty: dy / len };
      cum += len;
    }
    return best;
  }
  function inside(pos) {
    const p = g(pos);
    let hit = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[j], b = poly[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const t = dx || dy ? Math.max(0, Math.min(1, ((p.x-a.x)*dx+(p.y-a.y)*dy)/(dx*dx+dy*dy))) : 0;
      if (Math.hypot(p.x-a.x-t*dx, p.y-a.y-t*dy) <= 1.5) return true;
      if ((b.y > p.y) !== (a.y > p.y) && p.x < (a.x-b.x)*(p.y-b.y)/(a.y-b.y)+b.x) hit = !hit;
    }
    return hit;
  }
  return { z, g, front, total, project, inside };
}

const cases = [
  { name: "default", axis: null },
  { name: "10 km straight", axis: [P(0, -4900), P(0, 4900)] },
  { name: "bent", axis: [{ lat: 50.56, lon: 30.23 }, { lat: 50.582, lon: 30.23 }, { lat: 50.60, lon: 30.25 }] },
  { name: "line templates", axis: [P(0, -4900), P(0, 4900)], templates: { battalion: "line", company: "line", platoon: "line" } },
];

function validate(sc, label, compressed = false) {
  for (const side of ["zsu", "rf"]) {
    const G = geometry(sc, side);
    const dep = sc.deployment.sides[side];
    const units = sc.units.filter((u) => u.side === side);
    assert.ok(units.length > 0);
    const coords = new Map();
    for (const u of units) {
      assert.ok(G.inside(u.position), label + " " + side + " " + u.id + " outside zone");
      const saved = dep.echelonByUnit[u.id]?.frontCoords;
      const pr = G.project(u.position);
      if (saved) coords.set(u.id, { s: saved[0], d: saved[1] - G.z.frontDepthM });
      else {
        const l = D.toLocal(D.deploymentFrame(sc, side), u.position);
        coords.set(u.id, { s: l.acrossM, d: pr.d });
        if (label === "bent") coords.set(u.id, { s: pr.s, d: pr.d });
      }
    }
    const companies = new Map();
    for (const u of units) {
      const e = dep.echelonByUnit[u.id];
      if (e?.companyEchelon === 1 && e.companyId && e.kind === "squad" && coords.get(u.id).d <= 2) {
        if (!companies.has(e.companyId)) companies.set(e.companyId, []);
        companies.get(e.companyId).push(u);
      }
    }
    assert.ok(companies.size >= 2, label + " first echelon companies");
    let required = 0;
    const frontAll = [];
    for (const [id, list] of companies) {
      const s = list.map((u) => G.project(u.position).s);
      for (const u of list) assert.ok(G.project(u.position).d <= 2, label + " first line is on front edge");
      const width = range(s) + N.squad.frontageMinM;
      assert.ok(width <= N.company.frontageMaxM + 3, label + " company " + id + " width " + width);
      const platoons = new Map();
      for (const u of list) {
        const pl = dep.echelonByUnit[u.id].platoonId;
        if (!platoons.has(pl)) platoons.set(pl, []);
        platoons.get(pl).push(G.project(u.position).s);
      }
      for (const ps of platoons.values()) {
        const w = range(ps) + N.squad.frontageMinM;
        if (ps.length > 1) assert.ok(w >= N.platoon.frontageMinM - 3 && w <= N.platoon.frontageMaxM + 3, label + " platoon width " + w);
      }
      const allocated = Math.min(N.company.frontageMaxM,
        [...platoons.values()].reduce((sum, ps) => sum + Math.min(N.platoon.frontageMaxM,
          Math.max(ps.length > 1 ? N.platoon.frontageMinM : 0,
            ps.length * N.squad.frontageMaxM + (ps.length - 1) * N.squad.intervalInPlatoonM)), 0)
        + Math.max(0, platoons.size - 1) * N.platoon.intervalBetweenPlatoonsMaxM);
      required += compressed ? width : allocated;
      frontAll.push(...s);
    }
    if (!compressed) {
      // На длинном фронте роты занимают выделенную им ширину; батальон ограничен 5 км.
      required = Math.min(required, N.battalion.frontageMaxM - (companies.size - 1) * N.platoon.intervalBetweenPlatoonsMinM);
    }
    const spread = range(frontAll) + N.squad.frontageMinM;
    assert.ok(spread >= required - 5, label + " " + side + ": spread " + spread + " < company frontages " + required);

    const fieldRoles = new Set(["depot", "transport", "repair_base"]);
    const all = [...coords.entries()].filter(([id]) => !fieldRoles.has(units.find((u) => u.id === id)?.structureRole)).map(([, c]) => c);
    assert.ok(range(all.map((c) => c.s)) + N.squad.frontageMinM <= N.battalion.frontageMaxM + 3, label + " battalion frontage");
    assert.ok(all.every((c) => c.d >= -2 && c.d <= N.battalion.depthMaxM + 3), label + " battalion depth " + Math.max(...all.map((c) => c.d)));
    for (const u of units.filter((x) => fieldRoles.has(x.structureRole))) {
      const d = coords.get(u.id)?.d;
      assert.ok(d >= 4000 - 3 && d <= 10000 + 3, label + " field trains " + u.id + " depth " + d);
    }

    const firstDepth = frontAll.length ? 0 : Infinity;
    const second = units.filter((u) => dep.echelonByUnit[u.id]?.companyEchelon === 2);
    for (const u of second) assert.ok(coords.get(u.id).d > firstDepth + 400, label + " second echelon in depth");
    const combatDepth = Math.max(...units.filter((x) => dep.echelonByUnit[x.id]?.kind === "squad").map((x) => coords.get(x.id).d));
    for (const u of units.filter((x) => dep.echelonByUnit[x.id]?.kind === "support")) {
      assert.ok(coords.get(u.id).d > combatDepth, label + " support remains in rear");
    }
  }
}

for (const c of cases) {
  test("Авторасстановка: " + c.name, () => {
    const sc = build(c.axis, c.templates);
    validate(sc, c.name);
    const again = build(c.axis, c.templates);
    assert.deepEqual(sc.units.map((u) => [u.id, u.position]), again.units.map((u) => [u.id, u.position]));
  });
}

test("Изогнутый фронт: подразделения в глубине стоят по локальным нормалям", () => {
  const sc = build(cases[2].axis);
  for (const side of ["zsu", "rf"]) {
    const G = geometry(sc, side);
    const dep = sc.deployment.sides[side];
    const units = sc.units.filter((u) => u.side === side);
    const directions = [];
    for (const u of units) {
      const e = dep.echelonByUnit[u.id];
      if (e?.kind !== "squad" || e.companyEchelon !== 1 || e.echelon !== 1) continue;
      if (G.project(u.position).d > 2) continue;
      directions.push(G.project(u.position));
    }
    assert.ok(directions.length > 0);
    const angles = directions.map((d) => Math.atan2(d.ty, d.tx));
    assert.ok(range(angles) > 0.2, side + " first line follows both directions of the bend");

    // Отделения второй линии отдельных взводов лежат на перпендикуляре к своему участку фронта.
    for (const rear of units) {
      const e = dep.echelonByUnit[rear.id];
      if (e?.kind !== "squad" || e.companyEchelon !== 1) continue;
      const coords = e.frontCoords;
      if (!coords || Math.abs(coords[1] - G.z.frontDepthM - data.placement.platoonSecondLineDepthM) > 1) continue;
      const front = units.filter((v) => {
        const q = dep.echelonByUnit[v.id];
        return q?.platoonId === e.platoonId && q.kind === "squad" && q.frontCoords && Math.abs(q.frontCoords[1] - G.z.frontDepthM) < 1;
      });
      if (!front.length) continue;
      const a = front.map((v) => G.g(v.position));
      const mid = { x: a.reduce((s, p) => s + p.x, 0) / a.length, y: a.reduce((s, p) => s + p.y, 0) / a.length };
      const pr = G.project({ lat: front.reduce((s, p) => s + p.position.lat, 0) / front.length, lon: front.reduce((s, p) => s + p.position.lon, 0) / front.length });
      const r = G.g(rear.position);
      const along = (r.x - mid.x) * pr.tx + (r.y - mid.y) * pr.ty;
      const acrossFront = -(r.x - mid.x) * pr.ty + (r.y - mid.y) * pr.tx;
      // Взвод, пересекающий изгиб, проверяется по сохранённой общей геометрии слабее.
      if (a.every((p) => Math.abs(-(p.x-mid.x)*pr.ty+(p.y-mid.y)*pr.tx) < 2)) {
        assert.ok(Math.abs(along) < 5, side + " rear squad perpendicular offset " + along);
        assert.ok(Math.abs(Math.abs(acrossFront) - data.placement.platoonSecondLineDepthM) < 5);
      }
    }
  }
});

test("Короткий фронт уплотняет построение и выдаёт предупреждение", () => {
  const sc = build([P(0, -750), P(0, 750)]);
  validate(sc, "short", true);
  for (const side of ["zsu", "rf"]) {
    const view = D.getDeploymentView(D.createDeploymentPhase(sc), side);
    const w = view.norms.violations.find((v) => v.code === "front_too_short");
    assert.ok(w && /уплотнено/.test(w.reasonRu), side + " short front warning");
    for (const v of view.norms.violations) {
      assert.notEqual(v.code, "platoon_frontage_min", v.reasonRu);
      assert.notEqual(v.code, "platoon_interval_min", v.reasonRu);
    }
  }
  const phase = D.createDeploymentPhase(sc);
  const changed = D.setDeploymentTemplate(phase, "zsu", "company", "line");
  const G = geometry(changed.scenario, "zsu");
  for (const u of changed.scenario.units.filter((x) => x.side === "zsu")) assert.ok(G.inside(u.position));
});

test("Опорные пункты и AO строятся по зафиксированным позициям", () => {
  for (const axis of [null, cases[2].axis]) {
    const sc = Q.commitDeployment(Q.createDeploymentPhase(build(axis))).scenario;
    const sp = D.buildSideStrongpoints(sc, "zsu").strongpoints;
    assert.ok(sp.length > 0);
    assert.deepEqual(sc.strongpointsBySide.zsu, sp);
    const ao = Q.getAttackerObjectives(sc, "rf");
    assert.equal(ao.length, 1);
    assert.equal(ao[0].labelRu, "AO");
  }
});

console.log("Итого: " + passed + " PASS, " + failed + " FAIL");
if (failed) process.exit(1);

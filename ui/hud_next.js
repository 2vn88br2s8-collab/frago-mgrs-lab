const NAV = [["overview","OPS"],["force","FORCE"],["intel","INTEL"],["log","LOG"]];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
export function mountHudNext(app) {
  if (!app || document.getElementById("hudNextRoot")) return null;
  const root = document.createElement("div");
  root.id = "hudNextRoot";
  root.innerHTML = `
    <header class="hn-top">
      <div class="hn-brand">FRAG<span>O</span></div>
      <div class="hn-status"><span>OPS <b data-hn="turn">—</b></span><span>OWN <b data-hn="own">—</b></span><span class="hn-hide-mobile">CONTACTS <b data-hn="contacts">—</b></span></div>
      <div class="hn-spacer"></div>
      <button class="hn-mode" type="button" data-hn="legacy">LEGACY HUD</button>
    </header>
    <section class="hn-layout" aria-label="FragO operational interface">
      <nav class="hn-tabs" aria-label="Operational sections">${NAV.map(([id,label],i)=>`<button type="button" data-hn-tab="${id}" aria-pressed="${i===0}">${label}</button>`).join("")}</nav>
      <div class="hn-content" data-hn="content" aria-live="polite"></div>
    </section>
    <nav class="hn-bottom" aria-label="Map controls">
      <button type="button" data-hn="map">MAP</button><button type="button" data-hn="hq">HQ</button><button type="button" data-hn="layers">LAYERS</button>
    </nav>`;
  document.body.appendChild(root);
  let active = "overview";
  const contentEl = root.querySelector('[data-hn="content"]');
  const state = () => app.state || {};
  const friendly = () => (state().units || []).filter((u) => app.isPlayerControllable?.(u));
  const selected = () => {
    const s = state();
    return (s.units || []).find((u) => u.id === s.selectedUnitId || u.id === s.selectedId || u.id === s.selectedUnit?.id);
  };
  function row(u) {
    const name = u.shortName || u.name || u.id || "Unit";
    const status = u.status || u.combatStatus || (u.moraleState || "—");
    const loc = u.mgrs || u.position?.mgrs || "";
    return `<div class="hn-row"><button type="button" data-hn-unit="${esc(u.id)}"><strong>${esc(name)}</strong><small>${esc(status)} · ${esc(loc)}</small></button><span class="hn-tag">${esc(u.side || u.faction || "—")}</span></div>`;
  }
  function render() {
    const s = state(), units = friendly(), sel = selected();
    root.querySelector('[data-hn="turn"]').textContent = s.turnNumber ?? s.turn ?? "—";
    root.querySelector('[data-hn="own"]').textContent = units.length;
    const intel = typeof app.getIntelView === "function" ? app.getIntelView() : null;
    const contacts = Array.isArray(intel) ? intel.length : (intel?.contacts?.length ?? "—");
    root.querySelector('[data-hn="contacts"]').textContent = contacts;
    root.querySelectorAll("[data-hn-tab]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.hnTab === active)));
    if (active === "force") {
      contentEl.innerHTML = `<div class="hn-kicker">ORDER OF BATTLE</div><h2 class="hn-heading">Friendly force · ${units.length}</h2>${units.length ? units.map(row).join("") : '<div class="hn-empty">No controllable units in current view.</div>'}`;
    } else if (active === "intel") {
      const list = Array.isArray(intel) ? intel : (intel?.contacts || intel?.tracks || []);
      contentEl.innerHTML = `<div class="hn-kicker">INTELLIGENCE PICTURE</div><h2 class="hn-heading">Known contacts</h2>${list.length ? list.map(c=>`<div class="hn-row"><div><strong>${esc(c.label || c.name || c.callsign || "Unidentified contact")}</strong><small>${esc(c.confidence || c.classification || "Unconfirmed")}</small></div><span class="hn-tag">TRACK</span></div>`).join("") : '<div class="hn-empty">No contact data exposed by the current intel view.</div>'}<div class="hn-empty">Only contacts returned by the side-specific intelligence view are shown.</div>`;
    } else if (active === "log") {
      const entries = s.log || s.events || [];
      contentEl.innerHTML = `<div class="hn-kicker">EVENT RECORD</div><h2 class="hn-heading">Operational log</h2>${entries.length ? entries.slice(-30).reverse().map(e=>`<div class="hn-row"><div><strong>${esc(e.title || e.type || "Event")}</strong><small>${esc(e.text || e.message || e.description || "")}</small></div></div>`).join("") : '<div class="hn-empty">No recent events available.</div>'}`;
    } else {
      contentEl.innerHTML = `<div class="hn-kicker">COMMON OPERATIONAL PICTURE</div><h2 class="hn-heading">${esc(s.scenarioName || s.scenario?.name || "Operational overview")}</h2><div class="hn-row"><div><strong>Selected element</strong><small>${esc(sel?.shortName || sel?.name || "None — select a symbol on the map")}</small></div><span class="hn-tag">${sel ? "SELECTED" : "MAP"}</span></div><div class="hn-row"><div><strong>Friendly elements</strong><small>Player-controllable force</small></div><span class="hn-tag">${units.length}</span></div><div class="hn-row"><div><strong>Simulation</strong><small>Existing WEGO engine · shared live state</small></div><span class="hn-tag">LIVE</span></div><div class="hn-empty">Map remains the primary workspace. Select a unit on the map or open FORCE to inspect the order of battle.</div>`;
    }
  }
  root.addEventListener("click", (ev) => {
    const tab = ev.target.closest("[data-hn-tab]");
    if (tab) { active = tab.dataset.hnTab; render(); return; }
    const unit = ev.target.closest("[data-hn-unit]");
    if (unit) { app.selectUnit?.(unit.dataset.hnUnit); app.renderAll?.(); render(); return; }
    const action = ev.target.closest("[data-hn]");
    if (!action) return;
    if (action.dataset.hn === "legacy") {
      document.body.classList.remove("hud-next-active");
      root.hidden = true;
    } else if (action.dataset.hn === "hq") {
      app.setDrawer?.("reserves");
    } else if (action.dataset.hn === "layers") {
      app.setDrawer?.("layers");
    } else if (action.dataset.hn === "map") {
      active = "overview"; render();
    }
  });
  document.body.classList.add("hud-next-active");
  render();
  const timer = window.setInterval(() => { if (!root.hidden) render(); }, 1200);
  return { root, render, destroy() { window.clearInterval(timer); root.remove(); document.body.classList.remove("hud-next-active"); } };
}

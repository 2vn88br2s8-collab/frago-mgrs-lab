// ui/unit_split_ui.js — плавающее окно деления отряда.

import {
  soldiersOf,
  vehiclesOf,
  vehicleIdOf,
  splitCheck,
} from "./unit_split_adapter.js";

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function soldierLabel(s) {
  return s.shortName || s.name || s.callsign || s.roleRu || s.role || s.id;
}

function vehicleLabel(v) {
  if (typeof v !== "object") return String(v);
  return v.shortName || v.name || v.labelRu || v.type || v.id;
}

export function createUnitSplitModal(doc = document) {
  const root = doc.createElement("div");
  root.className = "us-modal";
  root.id = "ttUnitSplitModal";
  root.hidden = true;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Деление отряда");
  root.innerHTML = `
    <div class="us-card">
      <div class="us-head">
        <span class="us-title" data-us="title">Деление отряда</span>
        <button type="button" class="us-close" data-us="close" aria-label="Закрыть">✕</button>
      </div>
      <div class="us-body">
        <div class="us-section-title">Бойцы</div>
        <div class="us-list" data-us="soldiers"></div>
        <div class="us-section-title" data-us="vehicles-title">Техника</div>
        <div class="us-list" data-us="vehicles"></div>
        <label class="us-share">
          <span>Доля боекомплекта группе: <b data-us="share-label">50%</b></span>
          <input type="range" min="0" max="100" step="5" value="50" data-us="share">
        </label>
      </div>
      <div class="us-reason" data-us="reason" hidden></div>
      <div class="us-actions">
        <button type="button" class="us-btn" data-us="cancel">Отмена</button>
        <button type="button" class="us-btn us-primary" data-us="split">Отделить</button>
      </div>
    </div>`;
  doc.body.appendChild(root);

  let unit = null;
  let onSubmit = () => {};

  const q = (k) => root.querySelector('[data-us="' + k + '"]');

  function selected(kind) {
    return Array.from(root.querySelectorAll('[data-us-' + kind + ']:checked')).map((el) => el.value);
  }

  function sync() {
    const ids = selected("soldier");
    const check = splitCheck(unit, ids);
    const btn = q("split");
    btn.disabled = !check.ok;
    const reason = q("reason");
    reason.textContent = check.ok ? "" : check.reasonRu;
    reason.hidden = check.ok;
    const share = Number(q("share").value) / 100;
    q("share-label").textContent = Math.round(share * 100) + "%";
  }

  function close() {
    root.hidden = true;
    unit = null;
  }

  root.addEventListener("change", sync);
  root.addEventListener("input", sync);
  q("close").addEventListener("click", close);
  q("cancel").addEventListener("click", close);
  root.addEventListener("click", (ev) => { if (ev.target === root) close(); });
  q("split").addEventListener("click", () => {
    if (!unit || q("split").disabled) return;
    const payload = {
      unitId: unit.id,
      soldierIds: selected("soldier"),
      vehicleIds: selected("vehicle"),
      ammoShare: Number(q("share").value) / 100,
    };
    close();
    onSubmit(payload);
  });

  return {
    root,
    setOnSubmit(fn) { onSubmit = typeof fn === "function" ? fn : () => {}; },
    open(u) {
      unit = u;
      q("title").textContent = "Деление: " + (u.shortName || u.name || u.id);
      const soldiers = soldiersOf(u);
      q("soldiers").innerHTML = soldiers.map((s) =>
        '<label class="us-row"><input type="checkbox" data-us-soldier value="' + esc(s.id) + '"><span>' + esc(soldierLabel(s)) + "</span></label>"
      ).join("") || '<div class="us-empty">Нет бойцов</div>';
      const vehicles = vehiclesOf(u);
      q("vehicles").innerHTML = vehicles.map((v) =>
        '<label class="us-row"><input type="checkbox" data-us-vehicle value="' + esc(vehicleIdOf(v)) + '"><span>' + esc(vehicleLabel(v)) + "</span></label>"
      ).join("");
      q("vehicles-title").hidden = vehicles.length === 0;
      q("vehicles").hidden = vehicles.length === 0;
      q("share").value = "50";
      root.hidden = false;
      sync();
    },
    close,
    isOpen: () => !root.hidden,
  };
}

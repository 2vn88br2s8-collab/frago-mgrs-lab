// ui/danger_close_modal.js — предупреждающее модальное окно «Опасно близко» (близость своих не запрещает огонь).
import DANGER_CLOSE_PARAMS from "../data/danger_close_params.json" with { type: "json" };

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const PROTECTION_RU = Object.freeze({
  personnel_open: "пехота открыто",
  personnel_covered: "пехота в укрытии",
  soft_vehicle: "неброн. техника",
  armored_vehicle: "бронетехника",
});

export function munitionSourceFor(assetId, ammoType) {
  const map = DANGER_CLOSE_PARAMS.assetClassMap || {};
  const clsKey = ammoType === "smoke" ? "smoke"
    : ammoType === "illum" ? "illum"
    : (map[assetId] || "mortar_120");
  const entry = (DANGER_CLOSE_PARAMS.munitionClasses || {})[clsKey] || null;
  return {
    clsKey,
    source: entry?.source || "",
    tag: entry?.tag || DANGER_CLOSE_PARAMS.tag || "допущение",
    note: DANGER_CLOSE_PARAMS.note || "",
  };
}

export function createDangerCloseModal(doc = document) {
  const root = doc.createElement("div");
  root.className = "dc-modal";
  root.id = "ttDangerCloseModal";
  root.hidden = true;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Опасно близко");
  root.innerHTML = `
    <div class="dc-card" data-dc="card">
      <div class="dc-head">
        <span class="dc-title" data-dc="title">⚠ Опасно близко</span>
        <button type="button" class="dc-close" data-dc="close" aria-label="Закрыть">✕</button>
      </div>
      <div class="dc-body" data-dc="body"></div>
      <div class="dc-actions">
        <button type="button" class="dc-btn" data-dc="cancel">Отмена</button>
        <button type="button" class="dc-btn dc-confirm" data-dc="confirm">Всё равно открыть огонь</button>
      </div>
    </div>`;
  doc.body.appendChild(root);

  let onConfirmCb = null;
  let onCancelCb = null;

  function close(cancelled = true) {
    if (root.hidden) return;
    root.hidden = true;
    const cb = cancelled ? onCancelCb : null;
    onConfirmCb = null;
    onCancelCb = null;
    if (typeof cb === "function") cb();
  }

  root.querySelector('[data-dc="close"]').addEventListener("click", () => close(true));
  root.querySelector('[data-dc="cancel"]').addEventListener("click", () => close(true));
  root.addEventListener("click", (ev) => { if (ev.target === root) close(true); });
  doc.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !root.hidden) close(true); });
  root.querySelector('[data-dc="confirm"]').addEventListener("click", () => {
    const cb = onConfirmCb;
    close(false);
    if (typeof cb === "function") cb();
  });

  function open({ preview, state, batteryAssetId, ammoType, onConfirm, onCancel } = {}) {
    onConfirmCb = onConfirm || null;
    onCancelCb = onCancel || null;
    const units = Array.isArray(state?.units) ? state.units : [];
    const nameOf = (id, fallback) => {
      if (fallback) return fallback;
      const u = units.find((x) => x && x.id === id);
      return u ? (u.shortName || u.name || u.id) : String(id || "отряд");
    };
    const fp = Array.isArray(preview?.friendlyProximity) && preview.friendlyProximity.length
      ? preview.friendlyProximity
      : (Array.isArray(preview?.safety?.units) ? preview.safety.units.map((u) => ({
          unitId: u.id,
          unitName: nameOf(u.id),
          protectionClass: u.protected ? "personnel_covered" : "personnel_open",
          distanceM: u.distanceM,
          warningDistanceM: u.requiredM ?? preview?.safety?.safeDistOpenM ?? 500,
          highRiskDistanceM: preview?.safety?.safeDistProtectedM ?? 300,
          level: "warning",
        })) : []);
    const hasHighRisk = fp.some((u) => u.level === "high_risk")
      || (Array.isArray(preview?.proximityWarnings) && preview.proximityWarnings.some((w) => w.level === "high_risk"));
    const minDist = fp.length ? Math.min(...fp.map((u) => Number(u.distanceM) || Infinity)) : null;

    const card = root.querySelector('[data-dc="card"]');
    card.dataset.dcLevel = hasHighRisk ? "high_risk" : "warning";
    root.querySelector('[data-dc="title"]').textContent = hasHighRisk ? "⚠ Опасно близко · высокий риск" : "⚠ Опасно близко";

    const lines = [];
    if (Number.isFinite(minDist)) {
      lines.push('<p class="dc-lead">До своих подразделений <b>' + Math.round(minDist) + ' м</b>.</p>');
    } else if (preview?.doctrine?.reasonRu) {
      lines.push('<p class="dc-lead">' + esc(preview.doctrine.reasonRu) + "</p>");
    }
    if (fp.length) {
      lines.push('<div class="dc-sub">Под угрозой:</div><ul class="dc-list">');
      for (const u of fp) {
        const lvl = u.level === "high_risk" ? "high_risk" : "warning";
        const badge = lvl === "high_risk" ? "высокий риск" : "предупреждение";
        const prot = PROTECTION_RU[u.protectionClass] || u.protectionClass || "открыто";
        lines.push('<li class="dc-item is-' + lvl + '" data-dc-item-level="' + lvl + '">'
          + '<span class="dc-item-name">' + esc(nameOf(u.unitId, u.unitName)) + "</span>"
          + ' — <b>' + Math.round(Number(u.distanceM) || 0) + ' м</b> · ' + esc(prot)
          + ' <span class="dc-badge is-' + lvl + '">' + badge + "</span>"
          + '<div class="dc-item-thresh">порог: ' + Math.round(Number(u.warningDistanceM) || 0)
          + ' м · выс. риск: ' + Math.round(Number(u.highRiskDistanceM) || 0) + " м</div>"
          + "</li>");
      }
      lines.push("</ul>");
    }
    const zoneNote = preview?.doctrine?.zoneStatus === "friendly_in_zone"
      ? "Свои подразделения находятся в зоне поражения."
      : "Близость своих не запрещает огонь. Разрывы могут поразить своих.";
    lines.push('<p class="dc-note">' + esc(zoneNote) + "</p>");

    const src = munitionSourceFor(batteryAssetId, ammoType || preview?.ammoType);
    lines.push('<details class="dc-source" data-dc="source"><summary>Источник и допущения (' + esc(src.tag) + ')</summary>'
      + '<div class="dc-source-text">'
      + (src.source ? '<div><b>Источник:</b> ' + esc(src.source) + "</div>" : "")
      + (src.note ? '<div><b>Допущение:</b> ' + esc(src.note) + "</div>" : "")
      + "</div></details>");

    root.querySelector('[data-dc="body"]').innerHTML = lines.join("");
    root.hidden = false;
  }

  return {
    root,
    open,
    close,
    isOpen: () => !root.hidden,
  };
}

// ui/mgrs_symbols_layer.js — Точка подключения Волны 2 (@MAPSIGNS):
// Векторные знаки APP-6D техники и отдельных бойцов на 2D-карте с разведением по зуму.

export const SYMBOLS_LAYER_CONTRACT_VERSION = "1.0.0";

const SIDE_STYLE = {
  zsu: { fill: "rgba(59, 130, 246, 0.28)", stroke: "#93c5fd", text: "#e0f2fe", dot: "#38bdf8" },
  rf: { fill: "rgba(239, 68, 68, 0.28)", stroke: "#fca5a5", text: "#fee2e2", dot: "#f87171" },
};

function drawFriendlyFrame(ctx, x, y, w, h, st, selected) {
  ctx.save();
  ctx.fillStyle = st.fill;
  ctx.strokeStyle = selected ? "#f5b942" : st.stroke;
  ctx.lineWidth = selected ? 2.6 : 1.7;
  ctx.beginPath();
  ctx.rect(x - w / 2, y - h / 2, w, h);
  ctx.fill();
  ctx.stroke();
  // APP-6D infantry cross
  ctx.strokeStyle = st.stroke;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(x - w / 2 + 2, y - h / 2 + 2);
  ctx.lineTo(x + w / 2 - 2, y + h / 2 - 2);
  ctx.moveTo(x + w / 2 - 2, y - h / 2 + 2);
  ctx.lineTo(x - w / 2 + 2, y + h / 2 - 2);
  ctx.stroke();
  ctx.restore();
}

function drawHostileFrame(ctx, x, y, r, st, selected) {
  ctx.save();
  ctx.fillStyle = st.fill;
  ctx.strokeStyle = selected ? "#f5b942" : st.stroke;
  ctx.lineWidth = selected ? 2.6 : 1.7;
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = st.stroke;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.moveTo(x - r * 0.55, y - r * 0.55);
  ctx.lineTo(x + r * 0.55, y + r * 0.55);
  ctx.moveTo(x + r * 0.55, y - r * 0.55);
  ctx.lineTo(x - r * 0.55, y + r * 0.55);
  ctx.stroke();
  ctx.restore();
}

/**
 * Отрисовка APP-6D знаков подразделений и (на крупном зуме) отдельных бойцов.
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array<object>} units
 * @param {object} viewport { zoom, worldToScreen(lat, lon), width, height }
 * @param {object} [options] { selectedUnitId, showLabels, showIndividualSoldiers }
 */
export function renderSymbols(ctx, units, viewport, options = {}) {
  if (!ctx || !viewport || typeof viewport.worldToScreen !== "function") return;
  const selectedId = options.selectedUnitId || null;
  const showLabels = options.showLabels !== false;
  const zoom = viewport.zoom || 14;
  const showSoldiers = options.showIndividualSoldiers !== false && zoom >= 16;

  for (const unit of units || []) {
    if (!unit || !unit.position) continue;
    const pt = viewport.worldToScreen(unit.position.lat, unit.position.lon);
    if (pt.x < -60 || pt.y < -60 || pt.x > viewport.width + 60 || pt.y > viewport.height + 60) continue;

    const st = SIDE_STYLE[unit.side] || SIDE_STYLE.zsu;
    const selected = unit.id === selectedId;

    if (selected) {
      ctx.save();
      ctx.strokeStyle = "rgba(245, 185, 66, 0.72)";
      ctx.lineWidth = 1.6;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 24, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    if (unit.side === "rf") {
      drawHostileFrame(ctx, pt.x, pt.y, 16, st, selected);
    } else {
      drawFriendlyFrame(ctx, pt.x, pt.y, 32, 20, st, selected);
    }

    // На крупном масштабе (z >= 16) показываем рассыпку бойцов подразделения вокруг знака
    if (showSoldiers && Array.isArray(unit.soldiers) && unit.soldiers.length > 0) {
      const n = Math.min(unit.soldiers.length, 10);
      const ringR = 26;
      for (let i = 0; i < n; i++) {
        const s = unit.soldiers[i];
        const ang = (Math.PI * 2 * i) / n - Math.PI / 2;
        const sx = pt.x + Math.cos(ang) * ringR;
        const sy = pt.y + Math.sin(ang) * ringR;
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, 3.2, 0, Math.PI * 2);
        const wound = s.medical?.worstWound;
        ctx.fillStyle = s.alive === false ? "#64748b" : (wound && wound !== "none" ? "#f59e0b" : st.dot);
        ctx.fill();
        ctx.strokeStyle = "#0b111a";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
      }
    }

    // Компактная подпись знака
    if (showLabels) {
      const alive = (unit.soldiers || []).filter((s) => s && s.alive !== false).length;
      const total = (unit.soldiers || []).length;
      const label = total > 0 ? `${unit.shortName || unit.name} (${alive}/${total})` : (unit.shortName || unit.name);
      ctx.save();
      ctx.font = "600 11px system-ui, -apple-system, sans-serif";
      const tw = ctx.measureText(label).width;
      const bx = pt.x - tw / 2 - 5;
      const by = pt.y + 15;
      ctx.fillStyle = "rgba(11, 17, 26, 0.84)";
      ctx.strokeStyle = selected ? "#f5b942" : "rgba(148, 163, 184, 0.35)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(bx, by, tw + 10, 16, 4) : ctx.rect(bx, by, tw + 10, 16);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = st.text;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, pt.x, by + 8.5);
      ctx.restore();
    }
  }
}

/**
 * Экранный хит-тест знаков подразделений в радиусе radiusPx (по умолчанию 24 px для мобильных тапов).
 */
export function hitTestSymbols(screenX, screenY, units, viewport, radiusPx = 24) {
  if (!viewport || typeof viewport.worldToScreen !== "function") return [];
  const hits = [];
  const r2 = radiusPx * radiusPx;
  for (const unit of units || []) {
    if (!unit || !unit.position) continue;
    const pt = viewport.worldToScreen(unit.position.lat, unit.position.lon);
    const dx = pt.x - screenX;
    const dy = pt.y - screenY;
    const d2 = dx * dx + dy * dy;
    if (d2 <= r2) {
      hits.push({ unit, distPx: Math.sqrt(d2), screenX: pt.x, screenY: pt.y });
    }
  }
  hits.sort((a, b) => {
    if (Math.abs(a.distPx - b.distPx) < 4 && a.unit.side !== b.unit.side) {
      return a.unit.side === "zsu" ? -1 : 1;
    }
    return a.distPx - b.distPx;
  });
  return hits;
}

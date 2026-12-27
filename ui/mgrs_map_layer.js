// ui/mgrs_map_layer.js — Точка подключения Волны 2 (@MGRSPHYS):
// 2D-карта OpenTopoMap/OSM без 3D, непрерывные координаты MGRS без гексов, маршруты, LOS и грунты.

import { latLonToMgrs, latLonToUtm, distanceMeters } from "../src/mgrs.js";
import { HOSTOMEL_AO_REFERENCE_POINTS } from "../src/physical_los.js";
import { getSoilAtLatLon, getTopoTileUrl, latLonToTileFraction, tileToLatLon } from "../src/theater_soil_map.js";
import * as defaultSymbolsLayer from "./mgrs_symbols_layer.js";

export const MAP_LAYER_CONTRACT_VERSION = "1.0.0";

const TILE_SIZE = 256;
const MIN_ZOOM = 11;
const MAX_ZOOM = 18;

const DEFAULT_CENTER = { lat: 50.6035, lon: 30.1919 };

function scaleLabelForZoom(z) {
  if (z >= 17) return "1:5 000";
  if (z >= 15) return "1:10 000";
  if (z >= 14) return "1:25 000";
  if (z >= 12) return "1:50 000";
  return "1:100 000";
}

/**
 * Создаёт контроллер 2D-карты MGRS.
 * @param {HTMLCanvasElement} canvas
 * @param {object} [options]
 */
export function createMgrsMapLayer(canvas, options = {}) {
  const ctx = canvas.getContext("2d");
  const symbolsLayer = options.symbolsLayer || defaultSymbolsLayer;
  const onMapTap = typeof options.onMapTap === "function" ? options.onMapTap : () => {};
  const onLongPress = typeof options.onLongPress === "function" ? options.onLongPress : () => {};
  const onViewportChange = typeof options.onViewportChange === "function" ? options.onViewportChange : () => {};

  let centerLat = options.centerLat ?? DEFAULT_CENTER.lat;
  let centerLon = options.centerLon ?? DEFAULT_CENTER.lon;
  let zoom = options.zoom ?? 14;
  let width = 0;
  let height = 0;
  let dpr = 1;
  let lastState = { units: [], selectedUnitId: null };
  let activeRoute = null;
  let losRay = null;

  const layerFlags = {
    topo: true,
    mgrsGrid: true,
    soil: false,
    units: true,
    routes: true,
    los: true,
    ...(options.layerFlags || {}),
  };

  const tileCache = new Map();

  function resize() {
    dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    width = Math.max(1, canvas.clientWidth || window.innerWidth);
    height = Math.max(1, canvas.clientHeight || window.innerHeight);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }

  function worldToScreen(lat, lon) {
    const c = latLonToTileFraction(centerLat, centerLon, zoom);
    const p = latLonToTileFraction(lat, lon, zoom);
    return {
      x: width / 2 + (p.x - c.x) * TILE_SIZE,
      y: height / 2 + (p.y - c.y) * TILE_SIZE,
    };
  }

  function screenToWorld(sx, sy) {
    const c = latLonToTileFraction(centerLat, centerLon, zoom);
    const tx = c.x + (sx - width / 2) / TILE_SIZE;
    const ty = c.y + (sy - height / 2) / TILE_SIZE;
    const ll = tileToLatLon(tx, ty, zoom);
    const lat = ll.lat;
    const lon = ll.lon;
    const utm = latLonToUtm(lat, lon);
    const mgrs = latLonToMgrs(lat, lon, 1);
    const soil = getSoilAtLatLon(lat, lon);
    return { lat, lon, utm, mgrs, soil };
  }

  function getViewport() {
    const metersPerPixel = (156543.03392 * Math.cos((centerLat * Math.PI) / 180)) / Math.pow(2, zoom);
    return {
      centerLat,
      centerLon,
      zoom,
      width,
      height,
      metersPerPixel,
      scaleLabel: scaleLabelForZoom(zoom),
      worldToScreen,
      screenToWorld,
    };
  }

  function requestTile(z, tx, ty) {
    const key = `${z}/${tx}/${ty}`;
    let entry = tileCache.get(key);
    if (entry) return entry;
    const img = new Image();
    img.crossOrigin = "anonymous";
    entry = { img, loaded: false, failed: false };
    tileCache.set(key, entry);
    img.onload = () => { entry.loaded = true; render(lastState); };
    img.onerror = () => { entry.failed = true; };
    img.src = getTopoTileUrl(z, tx, ty, "opentopomap");
    return entry;
  }

  function drawTiles() {
    const zInt = Math.max(MIN_ZOOM, Math.min(17, Math.round(zoom)));
    const c = latLonToTileFraction(centerLat, centerLon, zInt);
    const scale = Math.pow(2, zoom - zInt);
    const ts = TILE_SIZE * scale;
    const minTx = Math.floor(c.x - width / (2 * ts)) - 1;
    const maxTx = Math.ceil(c.x + width / (2 * ts)) + 1;
    const minTy = Math.floor(c.y - height / (2 * ts)) - 1;
    const maxTy = Math.ceil(c.y + height / (2 * ts)) + 1;
    const maxIdx = Math.pow(2, zInt);

    let drewAny = false;
    for (let tx = minTx; tx <= maxTx; tx++) {
      if (tx < 0 || tx >= maxIdx) continue;
      for (let ty = minTy; ty <= maxTy; ty++) {
        if (ty < 0 || ty >= maxIdx) continue;
        const entry = requestTile(zInt, tx, ty);
        if (entry.loaded && !entry.failed) {
          const sx = width / 2 + (tx - c.x) * ts;
          const sy = height / 2 + (ty - c.y) * ts;
          ctx.drawImage(entry.img, sx, sy, ts + 0.5, ts + 0.5);
          drewAny = true;
        }
      }
    }
    return drewAny;
  }

  function drawOfflineBackdrop() {
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, "#101720");
    grad.addColorStop(1, "#16202a");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    // Опорные ориентиры Района операции (Гостомель)
    ctx.save();
    for (const ref of HOSTOMEL_AO_REFERENCE_POINTS) {
      const pt = worldToScreen(ref.lat, ref.lon);
      if (pt.x < -80 || pt.y < -80 || pt.x > width + 80 || pt.y > height + 80) continue;
      ctx.fillStyle = "rgba(148, 163, 184, 0.55)";
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = "500 10.5px system-ui, sans-serif";
      ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
      ctx.fillText(ref.nameRu || ref.id, pt.x + 6, pt.y + 3);
    }
    ctx.restore();
  }

  function drawMgrsGrid() {
    const vp = getViewport();
    const stepM = zoom >= 16 ? 100 : (zoom >= 14 ? 500 : 1000);
    const pxStep = stepM / vp.metersPerPixel;
    if (pxStep < 26) return;

    ctx.save();
    ctx.strokeStyle = "rgba(56, 189, 248, 0.16)";
    ctx.lineWidth = 1;
    const ox = (width / 2) % pxStep;
    const oy = (height / 2) % pxStep;
    for (let x = ox; x < width; x += pxStep) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = oy; y < height; y += pxStep) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawRoute() {
    if (!layerFlags.routes || !Array.isArray(activeRoute) || activeRoute.length < 2) return;
    ctx.save();
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 2.6;
    ctx.setLineDash([8, 5]);
    ctx.beginPath();
    activeRoute.forEach((pt, idx) => {
      const s = worldToScreen(pt.lat, pt.lon);
      if (idx === 0) ctx.moveTo(s.x, s.y);
      else ctx.lineTo(s.x, s.y);
    });
    ctx.stroke();
    ctx.setLineDash([]);
    const last = activeRoute[activeRoute.length - 1];
    const sLast = worldToScreen(last.lat, last.lon);
    ctx.fillStyle = "#38bdf8";
    ctx.beginPath();
    ctx.arc(sLast.x, sLast.y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawLosRay() {
    if (!layerFlags.los || !losRay || !losRay.from || !losRay.to) return;
    const a = worldToScreen(losRay.from.lat, losRay.from.lon);
    const b = worldToScreen(losRay.to.lat, losRay.to.lon);
    ctx.save();
    ctx.strokeStyle = losRay.clear ? "#3ecf8e" : "#f0524f";
    ctx.lineWidth = 2.2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();
  }

  function render(state = lastState) {
    lastState = state || lastState;
    if (width === 0 || height === 0) resize();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    drawOfflineBackdrop();
    if (layerFlags.topo) {
      drawTiles();
    }
    if (layerFlags.soil) {
      ctx.fillStyle = "rgba(245, 185, 66, 0.08)";
      ctx.fillRect(0, 0, width, height);
    }
    if (layerFlags.mgrsGrid) {
      drawMgrsGrid();
    }
    drawRoute();
    drawLosRay();

    if (layerFlags.units && symbolsLayer && typeof symbolsLayer.renderSymbols === "function") {
      symbolsLayer.renderSymbols(ctx, lastState.units || [], getViewport(), {
        selectedUnitId: lastState.selectedUnitId || null,
        showLabels: true,
        showIndividualSoldiers: zoom >= 16,
      });
    }
    ctx.restore();
  }

  // Pointer pan / tap / long-press
  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let startCenter = null;
  let longPressTimer = null;

  function clearLongPress() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
  }

  function onPointerDown(ev) {
    if (ev.button !== undefined && ev.button !== 0) return;
    dragging = true;
    moved = false;
    startX = ev.clientX;
    startY = ev.clientY;
    startCenter = latLonToTileFraction(centerLat, centerLon, zoom);
    canvas.classList.add("drag");

    clearLongPress();
    longPressTimer = setTimeout(() => {
      if (!dragging || moved) return;
      const rect = canvas.getBoundingClientRect();
      const sx = startX - rect.left;
      const sy = startY - rect.top;
      const vp = getViewport();
      const hitUnits = symbolsLayer.hitTestSymbols(sx, sy, lastState.units || [], vp, 24);
      onLongPress({ worldPos: screenToWorld(sx, sy), screenPos: { x: startX, y: startY }, hitUnits });
      dragging = false;
      canvas.classList.remove("drag");
    }, 450);
  }

  function onPointerMove(ev) {
    if (!dragging || !startCenter) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (Math.hypot(dx, dy) > 6) {
      moved = true;
      clearLongPress();
    }
    if (!moved) return;
    const ll = tileToLatLon(startCenter.x - dx / TILE_SIZE, startCenter.y - dy / TILE_SIZE, zoom);
    centerLat = Math.max(-80, Math.min(80, ll.lat));
    centerLon = Math.max(-179, Math.min(179, ll.lon));
    render(lastState);
    onViewportChange(getViewport());
  }

  function onPointerUp(ev) {
    clearLongPress();
    if (!dragging) return;
    dragging = false;
    canvas.classList.remove("drag");
    if (!moved) {
      const rect = canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      const vp = getViewport();
      const hitUnits = symbolsLayer.hitTestSymbols(sx, sy, lastState.units || [], vp, 24);
      onMapTap({ worldPos: screenToWorld(sx, sy), screenPos: { x: ev.clientX, y: ev.clientY }, hitUnits });
    }
  }

  function onWheel(ev) {
    ev.preventDefault();
    const delta = ev.deltaY < 0 ? 1 : -1;
    setZoom(zoom + delta);
  }

  function setZoom(nextZ) {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(nextZ)));
    if (clamped === zoom) return;
    zoom = clamped;
    render(lastState);
    onViewportChange(getViewport());
  }

  function zoomIn() { setZoom(zoom + 1); }
  function zoomOut() { setZoom(zoom - 1); }
  function centerOn(lat, lon) {
    centerLat = lat;
    centerLon = lon;
    render(lastState);
    onViewportChange(getViewport());
  }
  function resetView() {
    centerLat = DEFAULT_CENTER.lat;
    centerLon = DEFAULT_CENTER.lon;
    zoom = 14;
    render(lastState);
    onViewportChange(getViewport());
  }

  const onResize = () => { resize(); render(lastState); onViewportChange(getViewport()); };
  canvas.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("resize", onResize);

  resize();

  return {
    render,
    screenToWorld,
    worldToScreen,
    zoomIn,
    zoomOut,
    setZoom,
    centerOn,
    resetView,
    setLayerFlags(patch) { Object.assign(layerFlags, patch || {}); render(lastState); },
    getLayerFlags() { return { ...layerFlags }; },
    setActiveRoute(points) { activeRoute = points; render(lastState); },
    setLosRay(ray) { losRay = ray; render(lastState); },
    getViewport,
    distanceBetween(a, b) { return distanceMeters(a, b); },
    destroy() {
      clearLongPress();
      canvas.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
      window.removeEventListener("resize", onResize);
    },
  };
}

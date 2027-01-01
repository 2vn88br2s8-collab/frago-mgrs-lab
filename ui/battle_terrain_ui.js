// ui/battle_terrain_ui.js — компактный статус предзагрузки рельефа и дорог района боя «Полигона».

export const TERRAIN_STATE_RU = Object.freeze({
  loading: "загрузка",
  loaded: "загружено",
  cache: "из кэша",
  fallback: "запасной вариант",
});

export const TERRAIN_OFFLINE_NOTE_RU = "Офлайн: используется встроенный рельеф";

export function terrainLayerState(layer, loading) {
  if (loading || !layer) return "loading";
  if (layer.source === "online_network") return "loaded";
  if (layer.source === "online_cache") return "cache";
  return "fallback";
}

export function formatBytesRu(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return Math.round(bytes) + " Б";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10240 ? 1 : 0).replace(".", ",") + " КБ";
  return (bytes / (1024 * 1024)).toFixed(1).replace(".", ",") + " МБ";
}

function pluralRu(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

export function terrainLayerSizeRu(kind, layer) {
  if (!layer) return "";
  const parts = [];
  const bytes = formatBytesRu(Number(layer.bytesFetched));
  if (bytes) parts.push(bytes);
  if (kind === "relief") {
    const g = layer.grid;
    if (g && Number.isFinite(g.cols) && Number.isFinite(g.rows)) {
      const n = g.cols * g.rows;
      parts.push(n + " " + pluralRu(n, "точка", "точки", "точек"));
    }
  } else {
    const segs = Array.isArray(layer.roadSegments) ? layer.roadSegments.length : 0;
    parts.push(segs + " " + pluralRu(segs, "сегмент", "сегмента", "сегментов"));
  }
  return parts.join(" · ");
}

const REASON_RU = Object.freeze({
  offline: "нет сети",
  aborted: "отменено",
  network_error: "ошибка загрузки",
  byte_cap_exceeded: "превышен объём",
  no_cors_keyless_dem_crop_endpoint: "источник рельефа не подключён",
});


const MISMATCH_SINGLE_RU = Object.freeze({
  relief: { note: "Рельеф изменился с момента сохранения", summary: "Внимание: рельеф изменился" },
  roads: { note: "Дороги изменились с момента сохранения", summary: "Внимание: дороги изменились" },
  areas: { note: "Зоны местности изменились с момента сохранения", summary: "Внимание: зоны местности изменились" },
  soil: { note: "Почвы изменились с момента сохранения", summary: "Внимание: почвы изменились" },
  surfaces: { note: "Покрытия дорог изменились с момента сохранения", summary: "Внимание: покрытия изменились" },
  weather: { note: "Погода изменилась с момента сохранения", summary: "Внимание: погода изменилась" },
});
const MISMATCH_NOUN_RU = Object.freeze({
  relief: "рельеф",
  roads: "дороги",
  areas: "зоны местности",
  soil: "почвы",
  surfaces: "покрытия дорог",
  weather: "погода",
});
const TERRAIN_KEYS = ["relief", "roads", "areas", "soil", "surfaces"];

export function formatRestoreMismatchRu(terrainRestore, weatherRestore) {
  const tm = terrainRestore && typeof terrainRestore.mismatch === "object" && terrainRestore.mismatch ? terrainRestore.mismatch : {};
  const changedMap = {
    relief: Boolean(tm.relief),
    roads: Boolean(tm.roads),
    areas: Boolean(tm.areas),
    soil: Boolean(tm.soil),
    surfaces: Boolean(tm.surfaces),
    weather: Boolean(
      weatherRestore && (
        weatherRestore.mismatch === true
        || (typeof weatherRestore.mismatch === "object" && weatherRestore.mismatch && Object.values(weatherRestore.mismatch).some(Boolean))
      )
    ),
  };
  const changedKeys = Object.keys(changedMap).filter((k) => changedMap[k]);
  if (!changedKeys.length) return { noteRu: "", summaryRu: "", changedKeys: [], changedMap };
  if (changedKeys.length === 1) {
    const entry = MISMATCH_SINGLE_RU[changedKeys[0]];
    return { noteRu: entry.note, summaryRu: entry.summary, changedKeys, changedMap };
  }
  const allTerrain = TERRAIN_KEYS.every((k) => changedMap[k]);
  if (allTerrain && !changedMap.weather) {
    return {
      noteRu: "Данные местности изменились с момента сохранения",
      summaryRu: "Внимание: местность изменилась",
      changedKeys,
      changedMap,
    };
  }
  const nouns = changedKeys.map((k) => MISMATCH_NOUN_RU[k]);
  return {
    noteRu: "Изменились с момента сохранения: " + nouns.join(", "),
    summaryRu: "Внимание: изменились " + nouns.join(", "),
    changedKeys,
    changedMap,
  };
}

export function createBattleTerrainStatusUI(doc = document) {
  const root = doc.createElement("section");
  root.className = "bt-status";
  root.id = "ttBattleTerrainStatus";
  root.hidden = true;
  root.setAttribute("role", "status");
  root.setAttribute("aria-live", "polite");
  root.setAttribute("aria-label", "Загрузка рельефа и дорог района боя");
  root.innerHTML = `
    <button type="button" class="bt-status-icon" data-bt="icon" aria-expanded="false" aria-label="Местность и погода: подробности" title="Местность и погода">⛰</button>
    <button type="button" class="bt-status-toggle" data-bt="toggle" hidden>
      <span class="bt-status-toggle-text" data-bt="summary"></span>
      <span class="bt-status-toggle-icon" aria-hidden="true"></span>
    </button>
    <div class="bt-status-head">
      <span class="bt-status-title">Рельеф района боя</span>
      <button type="button" class="bt-status-cancel" data-bt="cancel">Отмена</button>
    </div>
    <div class="bt-status-row" data-bt-row="relief">
      <span class="bt-status-name">Рельеф</span>
      <span class="bt-status-state" data-bt="relief-state"></span>
      <span class="bt-status-size" data-bt="relief-size"></span>
      <span class="bt-status-label" data-bt="relief-label"></span>
    </div>
    <div class="bt-status-row" data-bt-row="roads">
      <span class="bt-status-name">Дороги</span>
      <span class="bt-status-state" data-bt="roads-state"></span>
      <span class="bt-status-size" data-bt="roads-size"></span>
      <span class="bt-status-label" data-bt="roads-label"></span>
    </div>
    <div class="bt-status-row" data-bt-row="areas">
      <span class="bt-status-name">Леса и застройка</span>
      <span class="bt-status-state" data-bt="areas-state"></span>
      <span class="bt-status-size" data-bt="areas-size"></span>
      <span class="bt-status-label" data-bt="areas-label"></span>
    </div>
    <div class="bt-status-row" data-bt-row="soil">
      <span class="bt-status-name">Грунт</span>
      <span class="bt-status-state" data-bt="soil-state"></span>
      <span class="bt-status-size" data-bt="soil-size"></span>
      <span class="bt-status-label" data-bt="soil-label"></span>
    </div>
    <div class="bt-status-row" data-bt-row="surfaces">
      <span class="bt-status-name">Покрытия</span>
      <span class="bt-status-state" data-bt="surfaces-state"></span>
      <span class="bt-status-size" data-bt="surfaces-size"></span>
      <span class="bt-status-label" data-bt="surfaces-label"></span>
    </div>
    <div class="bt-status-row" data-bt-row="weather">
      <span class="bt-status-name">Погода</span>
      <span class="bt-status-state" data-bt="weather-state"></span>
      <span class="bt-status-size" data-bt="weather-size"></span>
      <span class="bt-status-label" data-bt="weather-label"></span>
    </div>
    <div class="bt-status-note" data-bt="note" hidden></div>`;
  doc.body.appendChild(root);
  let onCancel = () => {};
  root.querySelector('[data-bt="cancel"]').addEventListener("click", () => onCancel());

  const toggle = root.querySelector('[data-bt="toggle"]');
  const summary = root.querySelector('[data-bt="summary"]');
  let expanded = false;
  let finished = false;

  function renderCollapse() {
    const collapsed = finished && !expanded;
    toggle.hidden = !finished;
    toggle.setAttribute("aria-expanded", String(finished && expanded));
    toggle.setAttribute("data-bt-expanded", String(finished && expanded));
    root.classList.toggle("bt-status-collapsed", collapsed);
    root.classList.toggle("bt-status-expanded", finished && expanded);
  }
  const iconBtn = root.querySelector('[data-bt="icon"]');
  let iconOpen = false;
  iconBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    iconOpen = !iconOpen;
    root.classList.toggle("bt-status-icon-open", iconOpen);
    iconBtn.setAttribute("aria-expanded", String(iconOpen));
  });

  toggle.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!finished) return;
    expanded = !expanded;
    renderCollapse();
  });

  function updateCollapse(model, active) {
    if (!active) {
      expanded = false;
      finished = false;
      renderCollapse();
      return;
    }
    const busy = model.phase === "loading" || Boolean(model.weather && model.weather.phase === "loading");
    if (busy) {
      expanded = false;
      finished = false;
    } else {
      finished = true;
      const rows = Array.from(root.querySelectorAll(".bt-status-row")).filter((r) => !r.hidden);
      const fallback = rows.some((r) => r.getAttribute("data-bt-state") === "fallback");
      const loadingRows = rows.some((r) => r.getAttribute("data-bt-state") === "loading");
      const noteText = model.noteRu || "";
      const changed = noteText.includes("с момента сохранения");
      const subject = model.weather ? "Местность и погода" : "Местность";
      let text;
      if (model.summaryRu) text = model.summaryRu;
      else if (changed) text = "Внимание: данные изменились";
      else if (fallback) text = subject + ": запасной вариант";
      else if (loadingRows || noteText) text = subject + ": подробности";
      else text = subject + ": загружено";
      if (summary.textContent !== text) summary.textContent = text;
      toggle.setAttribute("data-bt-warning", String(Boolean(changed || noteText || fallback)));
      toggle.title = [noteText, ...(Array.isArray(model.restoreWarnings) ? model.restoreWarnings : [])].filter(Boolean).join(" · ") || text;
    }
    renderCollapse();
  }

  function setRow(kind, layer, loading) {
    const st = terrainLayerState(layer, loading);
    const row = root.querySelector('[data-bt-row="' + kind + '"]');
    row.setAttribute("data-bt-state", st);
    root.querySelector('[data-bt="' + kind + '-state"]').textContent = TERRAIN_STATE_RU[st];
    root.querySelector('[data-bt="' + kind + '-size"]').textContent = loading ? "" : terrainLayerSizeRu(kind, layer);
    const label = !loading && layer && typeof layer.labelRu === "string" ? layer.labelRu : "";
    const reason = !loading && layer && layer.fallbackReason ? REASON_RU[layer.fallbackReason] || "" : "";
    root.querySelector('[data-bt="' + kind + '-label"]').textContent = [label, reason && !label.includes(reason) ? reason : ""].filter(Boolean).join(" · ");
  }

  return {
    root,
    setOnCancel(fn) { onCancel = typeof fn === "function" ? fn : () => {}; },
    update(model) {
      if (!model || !model.visible) {
        root.hidden = true;
        updateCollapse(model, false);
        return;
      }
      root.hidden = false;
      const loading = model.phase === "loading";
      root.setAttribute("data-bt-phase", loading ? "loading" : "done");
      setRow("relief", model.loaded && model.loaded.relief, loading);
      setRow("roads", model.loaded && model.loaded.roads, loading);
      const ld = model.loaded || null;
      const extra = (kind, layer, label, ok) => {
        const row = root.querySelector('[data-bt-row="' + kind + '"]');
        row.hidden = !ld && !loading;
        const st = loading ? "loading" : (ok ? "loaded" : "fallback");
        row.setAttribute("data-bt-state", st);
        root.querySelector('[data-bt="' + kind + '-state"]').textContent = TERRAIN_STATE_RU[st];
        root.querySelector('[data-bt="' + kind + '-size"]').textContent = "";
        root.querySelector('[data-bt="' + kind + '-label"]').textContent = loading ? "" : (label || "");
      };
      const labels = (ld && ld.labelsRu) || {};
      extra("areas", ld && ld.areas, labels.areas || (ld && ld.areas && ld.areas.labelRu), !!(ld && ld.areas && ld.areas.source === "online_network"));
      extra("soil", ld && ld.soil, labels.soil || (ld && ld.soil && ld.soil.labelRu), !!(ld && ld.soil && ld.soil.source === "online_network"));
      extra("surfaces", ld && ld.roads, labels.surfaces, !!(ld && ld.roads && ld.roads.source === "online_network"));
      const w = model.weather || null;
      const wRow = root.querySelector('[data-bt-row="weather"]');
      wRow.hidden = !w;
      if (w) {
        const wLoading = w.phase === "loading";
        const loadedWeather = w.loaded || null;
        const st = wLoading ? "loading" : (loadedWeather && loadedWeather.source === "online" && !loadedWeather.fallback ? "loaded" : "fallback");
        wRow.setAttribute("data-bt-state", st);
        root.querySelector('[data-bt="weather-state"]').textContent = TERRAIN_STATE_RU[st];
        const n = loadedWeather && Array.isArray(loadedWeather.hours) ? loadedWeather.hours.length : 0;
        root.querySelector('[data-bt="weather-size"]').textContent = !wLoading && n ? n + " ч" : "";
        root.querySelector('[data-bt="weather-label"]').textContent = !wLoading && loadedWeather && typeof loadedWeather.labelRu === "string" ? loadedWeather.labelRu : (!wLoading && !loadedWeather ? "Погода: встроенная" : "");
      }
      root.querySelector('[data-bt="cancel"]').hidden = !(loading || (model.weather && model.weather.phase === "loading"));
      const rm = model.restoreMismatch && typeof model.restoreMismatch === "object" ? model.restoreMismatch : null;
      for (const rk of ["relief", "roads", "areas", "soil", "surfaces", "weather"]) {
        const rowEl = root.querySelector('[data-bt-row="' + rk + '"]');
        if (!rowEl) continue;
        let chEl = rowEl.querySelector('[data-bt-changed]');
        const isChanged = Boolean(rm && rm[rk]);
        if (isChanged) {
          if (!chEl) {
            chEl = doc.createElement("span");
            chEl.className = "bt-status-changed";
            chEl.setAttribute("data-bt-changed", "true");
            chEl.textContent = "изменилось с момента сохранения";
            rowEl.appendChild(chEl);
          }
          chEl.hidden = false;
        } else if (chEl) {
          chEl.hidden = true;
        }
      }
      const note = root.querySelector('[data-bt="note"]');
      note.textContent = model.noteRu || "";
      const restoreWarnings = Array.isArray(model.restoreWarnings) ? model.restoreWarnings.filter(Boolean) : [];
      if (restoreWarnings.length) {
        note.textContent = "";
        if (model.noteRu) {
          const main = doc.createElement("div");
          main.textContent = model.noteRu;
          note.appendChild(main);
        }
        for (const w of restoreWarnings) {
          const detail = doc.createElement("div");
          detail.className = "bt-status-note-detail";
          detail.setAttribute("data-bt-restore-detail", "true");
          detail.textContent = w;
          note.appendChild(detail);
        }
      }
      note.hidden = !model.noteRu && !restoreWarnings.length;
      updateCollapse(model, true);
    },
    hide() {
      root.hidden = true;
      updateCollapse(null, false);
    },
  };
}

// ui/poligon_ui.js — вспомогательная логика подключения «Полигона» к интерфейсу.
// Подписи сторон, цвета, радиостанции КП и показ итога боя Полигона.

import { resolveSymbolTone } from "../src/nato_symbol_renderer.js";
import { getVictoryStatusForSide } from "../src/victory.js";

export const POLIGON_MODE = "poligon";
/** Светло-голубой своих сил (как FRIENDLY_COLOR). */
export const POLIGON_BLUE_COLOR = "#93c5fd";
/** Более тёмный синий второй стороны ЗСУ (оттенок dark_blue). */
export const POLIGON_DARK_BLUE_COLOR = "#60a5fa";
/** Украинские радиостанции КП и линейных подразделений (как в данных штатов Полигона). */
export const POLIGON_HQ_RADIO_ID = "l3harris_falcon3";
export const POLIGON_LINE_RADIO_ID = "lybid_k2";

/** Партия идёт в режиме «Полигон». */
export function isPoligonState(state) {
  if (!state || typeof state !== "object") return false;
  if (state.mode === POLIGON_MODE) return true;
  const p = state.sideProfiles;
  return !!(p && typeof p === "object" && p.rf && p.rf.faction === "zsu");
}

/** Сторона с идентификатором side — ЗСУ по фракции (в Полигоне обе стороны ЗСУ). */
export function isZsuFactionSide(state, side) {
  if (!isPoligonState(state)) return side === "zsu";
  const p = state.sideProfiles && state.sideProfiles[side];
  if (p && p.faction) return p.faction === "zsu";
  return true;
}

/** Подпись стороны: в Полигоне из state.sideProfiles, иначе обычные «ЗСУ» / «РФ» (или переданная запасная). */
export function sideLabelRu(state, side, fallback) {
  if (isPoligonState(state)) {
    const p = state.sideProfiles && state.sideProfiles[side];
    if (p && typeof p.labelRu === "string" && p.labelRu) return p.labelRu;
    if (isZsuFactionSide(state, side)) return side === "rf" ? "ЗСУ (тёмно-синие)" : "ЗСУ (синие)";
  }
  if (fallback !== undefined) return fallback;
  return side === "rf" ? "РФ" : "ЗСУ";
}

/**
 * Подписи сторон в готовом тексте интерфейса: в «Полигоне» «ВС РФ» / «РФ» заменяются
 * подписью второй стороны из state.sideProfiles. Вне «Полигона» текст не меняется.
 */
export function relabelSideText(text, state) {
  if (text === null || text === undefined) return text;
  const str = String(text);
  if (!isPoligonState(state) || !isZsuFactionSide(state, "rf")) return str;
  const rf = sideLabelRu(state, "rf");
  return str
    .replace(/ВС РФ/g, rf)
    .replace(/(^|[^А-Яа-яЁёІіЇїЄєҐґA-Za-z])РФ(?![А-Яа-яЁёІіЇїЄєҐґA-Za-z])/g, (m, pre) => pre + rf)
    ;
}

/** Цвет отряда: вторая сторона ЗСУ не получает цвет противника. */
export function unitSideColor(unit, state, friendlyColor = POLIGON_BLUE_COLOR, hostileColor = "#fca5a5") {
  const side = unit && unit.side;
  if (side !== "rf") return friendlyColor;
  const profile = state && state.sideProfiles && state.sideProfiles.rf;
  const faction = (unit && unit.faction) || (profile && profile.faction);
  if (faction === "zsu" || isPoligonState(state)) {
    const tone = (unit && unit.symbolTone) || (profile && profile.symbolTone);
    return tone === "dark_blue" || tone === undefined ? POLIGON_DARK_BLUE_COLOR : POLIGON_BLUE_COLOR;
  }
  return hostileColor;
}

/** Радиостанция КП стороны для Полигона: украинская для обеих сторон ЗСУ. */
export function poligonHqRadioId(state, side, fallback) {
  if (isZsuFactionSide(state, side) && isPoligonState(state)) return POLIGON_HQ_RADIO_ID;
  return fallback;
}

/**
 * Итог боя Полигона для показа.
 * Читается только из state.sandboxVictoryResult: { status, winnerSide, result, reasonRu, turn }.
 * Сами условия победы (state.sandboxVictory) и доктринальный state.victoryStatus итогом не считаются.
 * Возвращает null, если итога нет или бой не завершён.
 */
export function readSandboxVictoryResult(state) {
  if (!state || typeof state !== "object") return null;
  const v = state.sandboxVictoryResult;
  if (!v || typeof v !== "object" || v.status !== "finished") return null;
  return v;
}

function sandboxWinnerSide(v) {
  if (v.winnerSide !== undefined && v.winnerSide !== null) return v.winnerSide;
  if (typeof v.result === "string") return v.result;
  if (v.result && typeof v.result === "object") return v.result.winner;
  return null;
}

/** Текст баннера итога Полигона или null. Только финальный результат стороны игрока. */
export function sandboxVictoryBannerText(state) {
  if (!state || typeof state !== "object") return null;
  const side = state.playerSide === "rf" ? "rf" : "zsu";
  let vs = null;
  try { vs = getVictoryStatusForSide(state, side); } catch (_) { vs = null; }
  if (!vs || vs.status !== "finished" || !vs.result) return null;
  const result = vs.result;
  const winner = result.winner ?? null;
  let head;
  if (winner === "zsu" || winner === "rf") head = "Победа: " + sideLabelRu(state, winner);
  else if (winner === "draw" || winner === null && result.code === "draw") head = "Ничья";
  else head = "Бой завершён";
  const reason = result.reasonRu || "";
  return head + (reason ? " · " + reason : "");
}

/** HTML-блок итога Полигона для разбора боя; пустая строка, если итога нет. */
export function sandboxVictoryAarHtml(state, esc = (s) => String(s)) {
  const text = sandboxVictoryBannerText(state);
  if (!text) return "";
  return '<div class="tt-aar-section" data-aar-section="poligon-result"><h4>Итог «Полигона»</h4>'
    + '<div class="tt-aar-kv"><span>Результат</span><b>' + esc(text) + "</b></div></div>";
}

/**
 * Оттенки сторон для инженерных знаков карты.
 * В «Полигоне», когда вторая сторона — ЗСУ: { sideTones: { rf: "dark_blue" } }.
 * Вне «Полигона» дополнительных параметров нет.
 */
export function engineeringSideToneOptions(state) {
  if (!isPoligonState(state) || !state.sideProfiles || !state.sideProfiles.rf) return {};
  const profile = state.sideProfiles.rf;
  if (profile.faction !== "zsu") return {};
  const tone = resolveSymbolTone(profile, {});
  return tone ? { sideTones: { rf: tone } } : {};
}

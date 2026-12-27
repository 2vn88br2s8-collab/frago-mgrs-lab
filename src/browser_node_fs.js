// Браузерный шим node:fs для запуска модулей лаборатории без сборки.
// Асинхронно предзагружает JSON-данные через fetch() в кеш памяти (top-level await),
// после чего readFileSync отдаёт их синхронно из кеша без синхронного XHR.

export const DEFAULT_PRELOAD_FILES = Object.freeze([
  "../data/ranks_roles.json",
  "../data/names_ua_rf.json",
  "../data/medical_gear.json",
  "../data/nato_weapon_symbols.json",
  "../data/physical_profiles.json",
]);

const textCache = new Map();

function resolveTargetUrl(target) {
  if (target instanceof URL) return target;
  const raw = String(target);
  try {
    return new URL(raw, import.meta.url);
  } catch {
    return new URL(raw.replace(/^\/+/, "../"), import.meta.url);
  }
}

export async function preloadFsFiles(targets = DEFAULT_PRELOAD_FILES, options = {}) {
  const { force = false } = options;
  const list = Array.isArray(targets) ? targets : [targets];
  const pending = [];

  for (const target of list) {
    const url = resolveTargetUrl(target);
    if (!force && textCache.has(url.href)) continue;
    pending.push(
      fetch(url.href).then(async (res) => {
        if (!res.ok) {
          throw new Error(`preloadFsFiles: HTTP ${res.status} for ${url.href}`);
        }
        const text = await res.text();
        textCache.set(url.href, text);
        textCache.set(url.pathname, text);
        return url.href;
      }),
    );
  }

  return Promise.all(pending);
}

export function preloadDefaultData(options) {
  return preloadFsFiles(DEFAULT_PRELOAD_FILES, options);
}

export function getPreloadedFiles() {
  return Array.from(textCache.keys()).filter((k) => k.includes("://"));
}

export function readFileSync(target, options) {
  const url = resolveTargetUrl(target);
  if (textCache.has(url.href)) return textCache.get(url.href);
  if (textCache.has(url.pathname)) return textCache.get(url.pathname);
  throw new Error(
    `readFileSync: file not preloaded in browser_node_fs cache: ${url.href} (call preloadFsFiles first)`,
  );
}

const isHttpContext =
  typeof import.meta.url === "string" &&
  (import.meta.url.startsWith("http:") || import.meta.url.startsWith("https:"));

if (typeof fetch === "function" && isHttpContext) {
  await preloadDefaultData();
}

export default {
  readFileSync,
  preloadFsFiles,
  preloadDefaultData,
  getPreloadedFiles,
  DEFAULT_PRELOAD_FILES,
};

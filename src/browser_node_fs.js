// Браузерный шим node:fs для запуска модулей лаборатории без сборки.
// Синхронно читает JSON/текст по тому же URL, который модуль передаёт в readFileSync.
export function readFileSync(target, options) {
  const url = target instanceof URL ? target.href : String(target);
  const xhr = new XMLHttpRequest();
  xhr.open("GET", url, false);
  xhr.send(null);
  if (!(xhr.status >= 200 && xhr.status < 300) && xhr.status !== 0) {
    throw new Error("readFileSync: HTTP " + xhr.status + " for " + url);
  }
  return xhr.responseText;
}
export default { readFileSync };

// Детерминированный ГПСЧ (mulberry32) — тот же алгоритм, что в /workspace/wargamer-lab/engine/rng.js
// и DeterministicRng в engine/unit_entity.js, чтобы потоки случайности были совместимы по смыслу.
// Никаких недетерминированных источников случайности в репозитории нет.

export function hashSeed(seed) {
  if (typeof seed === "number" && Number.isFinite(seed)) return seed >>> 0;
  const str = String(seed ?? 1);
  // FNV-1a 32-bit
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export class DeterministicRng {
  constructor(seed = 1, state = undefined, calls = 0) {
    this._seed = hashSeed(seed);
    this._state = state === undefined ? this._seed : state >>> 0;
    this._calls = Math.max(0, Math.floor(calls || 0));
  }

  /** Число в [0, 1). */
  next() {
    this._state = (this._state + 0x6d2b79f5) >>> 0;
    this._calls += 1;
    let t = this._state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Целое в [min, max] включительно. */
  nextInt(min, max) {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    if (lo >= hi) return lo;
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  nextFloat(min = 0, max = 1) {
    return Math.min(min, max) + this.next() * Math.abs(max - min);
  }

  /** Бросок с вероятностью p. */
  chance(p) {
    if (!(p > 0)) return false;
    if (p >= 1) return true;
    return this.next() < p;
  }

  pick(arr) {
    if (!Array.isArray(arr) || arr.length === 0) throw new RangeError("pick: empty array");
    return arr[Math.floor(this.next() * arr.length)];
  }

  /** Независимый дочерний поток (для разделения потоков генерации и медицины). */
  fork(label) {
    return new DeterministicRng((Math.imul(this._state ^ hashSeed(label), 0x9e3779b1) ^ this._calls) >>> 0);
  }

  getState() {
    return { seed: this._seed, state: this._state >>> 0, calls: this._calls };
  }

  setState(snap) {
    if (typeof snap === "number") {
      this._state = snap >>> 0;
      return;
    }
    if (!snap || typeof snap !== "object") throw new TypeError("setState expects state object or uint32");
    if (typeof snap.seed === "number") this._seed = snap.seed >>> 0;
    if (typeof snap.state === "number") this._state = snap.state >>> 0;
    if (typeof snap.calls === "number") this._calls = Math.max(0, Math.floor(snap.calls));
  }
}

export function createRng(seed = 1, state = undefined, calls = 0) {
  return new DeterministicRng(seed, state, calls);
}

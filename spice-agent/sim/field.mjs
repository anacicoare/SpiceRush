// Unknown-field model: "20+ bots whose strategy we don't know". Opponents are sampled from the archetype pool and
// each archetype's DEFAULTS (read from the instance's `.p`) are jittered ±30% (numbers only), seeded.

import { mulberry32 } from '../src/world.mjs';
import { createStrategy } from '../src/strategies/index.mjs';

export const FIELD_POOL = Object.freeze([
  'whale', 'early-jumper', 'sniper', 'raider', 'sloppy', 'hoarder', 'copycat', 'baseline',
  'economist', 'economist-v2', 'economist-v3', 'raider-pro', 'ultimate',
]);

/**
 * Named opponent fields: [share, pool] groups. Seat counts are round(share·n) (last group takes the rest), each
 * seat draws uniformly from its group's pool, then seats are shuffled. All params jittered like randomField.
 */
export const FIELD_PRESETS = Object.freeze({
  field: [[1, FIELD_POOL]],
  smart: [[0.6, ['ultimate', 'economist-v3', 'economist-v2']], [0.4, FIELD_POOL]],
  mirror: [[1, ['ultimate']]],
  aggressive: [[0.6, ['whale', 'early-jumper', 'hoarder']], [0.4, FIELD_POOL]],
  weak: [[0.6, ['baseline', 'sloppy', 'sniper']], [0.4, FIELD_POOL]],
  // Stress: rivals that ALSO value stores by exact zone share and bid near all-in on the top ones.
  targeters: [[0.3, ['economist-v5', 'saboteur']], [0.7, FIELD_POOL]],
  mirror5: [[1, ['economist-v5']]],
  // "Rivals value shops exactly like us": all-champion fields. mirror7x = exact copies (no jitter, see
  // PRESET_JITTER) → identical caps (e.g. 50,000) ⇒ stress test for round-number bid ties (first arrival wins).
  mirror7: [[1, ['economist-v7']]],
  targeters7: [[0.3, ['economist-v7', 'economist-v5', 'saboteur']], [0.7, FIELD_POOL]],
  mirror7x: [[1, ['economist-v7']]],
  // Self-play stress: every rival runs our latest candidate (x = exact copies, no jitter).
  mirror9: [[1, ['economist-v9']]],
  mirror9x: [[1, ['economist-v9']]],
});

/** Per-preset param jitter override (default: the presetField `jitter` option, 0.3). */
export const PRESET_JITTER = Object.freeze({ mirror7x: 0, mirror9x: 0 });

export const isFieldPreset = (name) => Object.hasOwn(FIELD_PRESETS, name);

const defaultsCache = new Map();
function defaultsOf(name) {
  if (!defaultsCache.has(name)) {
    const p = createStrategy(name, {}).p;
    defaultsCache.set(name, p && typeof p === 'object' ? { ...p } : null);
  }
  return defaultsCache.get(name);
}

/** v · (1 ± jitter): integers stay integers, values in (0,1) stay in [0,1], non-numbers untouched. */
function jitterValue(v, rng, jitter) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v === 0) return v;
  const x = v * (1 + (rng() * 2 - 1) * jitter);
  if (Number.isInteger(v)) return Math.round(x);
  if (v > 0 && v < 1) return Math.min(1, Math.max(0, x));
  return x;
}

/**
 * @returns [{ strategy, params, label }] of length n (label = archetype, for aggregation).
 * opts: { pool = FIELD_POOL, jitter = 0.3 }
 */
export function randomField(n, seed, { pool = FIELD_POOL, jitter = 0.3 } = {}) {
  const rng = mulberry32(((seed >>> 0) * 0x85ebca6b) ^ 0xf1e1d);
  const out = [];
  for (let i = 0; i < n; i++) out.push(jittered(pool[Math.floor(rng() * pool.length)], rng, jitter));
  return out;
}

function jittered(strategy, rng, jitter) {
  const defaults = defaultsOf(strategy);
  const params = {};
  if (defaults) for (const [k, v] of Object.entries(defaults)) {
    const j = jitterValue(v, rng, jitter);
    if (j !== v) params[k] = j;
  }
  return { strategy, params, label: strategy };
}

/** n opponents from a named preset (see FIELD_PRESETS). 'field' is identical to randomField. */
export function presetField(preset, n, seed, { jitter: jitterOpt = 0.3 } = {}) {
  if (!isFieldPreset(preset)) throw new Error(`unknown field preset '${preset}'; known: ${Object.keys(FIELD_PRESETS).join(', ')}`);
  const jitter = PRESET_JITTER[preset] ?? jitterOpt;
  if (preset === 'field') return randomField(n, seed, { jitter });
  let h = seed >>> 0;
  for (const c of preset) h = Math.imul(h ^ c.charCodeAt(0), 0x9e3779b1) >>> 0;
  const rng = mulberry32(h ^ 0x5eed);
  const groups = FIELD_PRESETS[preset];
  const pools = [];
  let left = n;
  groups.forEach(([share, pool], gi) => {
    const k = gi === groups.length - 1 ? left : Math.min(left, Math.round(share * n));
    for (let i = 0; i < k; i++) pools.push(pool);
    left -= k;
  });
  for (let i = pools.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [pools[i], pools[j]] = [pools[j], pools[i]];
  }
  return pools.map((pool) => jittered(pool[Math.floor(rng() * pool.length)], rng, jitter));
}

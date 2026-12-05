// Copycat — opponent archetype: a rival running our champion (economist) with jittered params:
// bidValueFraction ± 0.1, snipeMs ± 100, priceAlpha ± 0.05 (drawn once, lazily, from view.rng()).
// Spec: .github/skills/spice-economics/references/formulas.md ("Opponent archetypes to simulate").
//
// Pure decision logic: no IO, no Date.now(), no Math.random() (use view.rng()). Runs unchanged live and in sim/.

import Economist from './economist.mjs';

const DEFAULTS = {
  jitterValueFrac: 0.1,
  jitterSnipeMs: 100,
  jitterAlpha: 0.05,
};

export default class Copycat extends Economist {
  static id = 'copycat';

  constructor(params = {}) {
    super({ ...DEFAULTS, ...params });
    this.jittered = false;
  }

  jitter(view) {
    if (this.jittered) return;
    this.jittered = true;
    const u = () => 2 * view.rng() - 1; // U(-1, 1)
    this.p.bidValueFraction = Math.max(0.05, this.p.bidValueFraction + this.p.jitterValueFrac * u());
    this.p.snipeMs = Math.max(50, Math.round(this.p.snipeMs + this.p.jitterSnipeMs * u()));
    this.p.priceAlpha = Math.min(0.95, Math.max(0.05, this.p.priceAlpha + this.p.jitterAlpha * u()));
  }

  onAuction(view) {
    this.jitter(view);
    return super.onAuction(view);
  }

  onTick(view) {
    this.jitter(view);
    return super.onTick(view);
  }
}

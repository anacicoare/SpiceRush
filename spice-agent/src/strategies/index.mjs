// Strategy registry. `champion` always points at the current best strategy (promoted by the lead).
import Baseline from './baseline.mjs';
import Economist from './economist.mjs';
import Whale from './whale.mjs';
import EarlyJumper from './early-jumper.mjs';
import Sniper from './sniper.mjs';
import Raider from './raider.mjs';
import Sloppy from './sloppy.mjs';
import Hoarder from './hoarder.mjs';
import Copycat from './copycat.mjs';
import EconomistV2 from './economist-v2.mjs';
import RaiderPro from './raider-pro.mjs';
import EconomistV3 from './economist-v3.mjs';
import Ultimate from './ultimate.mjs';
import UltimateV2 from './ultimate-v2.mjs';
import EconomistV4 from './economist-v4.mjs';
import EconomistV5 from './economist-v5.mjs';
import Saboteur from './saboteur.mjs';
import EconomistV6 from './economist-v6.mjs';
import EconomistV7 from './economist-v7.mjs';
import EconomistV8 from './economist-v8.mjs';
import EconomistV9 from './economist-v9.mjs';

export const STRATEGIES = {
  'economist-v9': EconomistV9,
  'economist-v8': EconomistV8,
  'economist-v7': EconomistV7,
  'economist-v6': EconomistV6,
  'saboteur': Saboteur,
  'economist-v5': EconomistV5,
  'economist-v4': EconomistV4,
  'ultimate-v2': UltimateV2,
  'ultimate': Ultimate,
  'economist-v3': EconomistV3,
  'raider-pro': RaiderPro,
  'economist-v2': EconomistV2,
  'copycat': Copycat,
  'hoarder': Hoarder,
  'sloppy': Sloppy,
  'raider': Raider,
  'sniper': Sniper,
  'early-jumper': EarlyJumper,
  'whale': Whale,
  baseline: Baseline,
  economist: Economist,
};

export const CHAMPION = 'economist-v9';

export function createStrategy(name, params = {}) {
  const key = name === 'champion' ? CHAMPION : name;
  const Cls = STRATEGIES[key];
  if (!Cls) throw new Error(`unknown strategy "${name}". Known: ${Object.keys(STRATEGIES).join(', ')}, champion`);
  return new Cls(params);
}

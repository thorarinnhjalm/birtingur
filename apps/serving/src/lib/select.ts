import { BANDIT_COLD_START_IMPRESSIONS, BANDIT_MIN_CLICKS } from '@ada/shared';
import type { CachedCreative, SlotCacheEntry } from '@ada/shared';

export interface SelectionContext {
  country: string;
  consent: 'full' | 'none';
  /**
   * Impressions this visitor has already been shown today, keyed by CAMPAIGN id.
   *
   * Keyed by campaign rather than by creative because a campaign may now place
   * several variants in one slot. Counting per creative would multiply an
   * advertiser's daily exposure by its variant count — three variants against a
   * competitor's one would mean 9 impressions a day to the same visitor instead
   * of 3, at the same flat CPM, and would take a growing share of that visitor's
   * later impressions as single-variant competitors hit their cap first. While a
   * campaign could only ever contribute one creative the two keyings were
   * equivalent, which is why this used to be per creative.
   */
  visitorImpressionsToday: Record<string, number>;
  regions?: string[];
  /**
   * Randomness source. Defaults to Math.random; tests inject a seeded generator
   * so a thousand-draw distribution can be asserted instead of hoped for.
   * Production never passes this.
   */
  rng?: () => number;
}

function isEligible(c: CachedCreative, ctx: SelectionContext, now: number): boolean {
  if (c.budgetExhausted) return false;
  if (now < c.validFrom || now > c.validTo) return false;
  if (ctx.consent === 'full') {
    if (c.geoCountries && c.geoCountries.length > 0 && !c.geoCountries.includes(ctx.country))
      return false;
    const seen = ctx.visitorImpressionsToday[c.campaignId] ?? 0;
    if (seen >= c.frequencyCapPerDay) return false;
  }
  // Region targeting (fail-open): only filter when the creative restricts regions, the visitor
  // regions are known, and 'all' is not present.
  const regions = c.geoRegions ?? [];
  const visitorRegions = ctx.regions ?? ['unknown'];
  if (regions.length > 0 && !regions.includes('all') && !visitorRegions.includes('unknown')) {
    if (!regions.some((r) => visitorRegions.includes(r))) return false;
  }
  return true;
}

function weightedRandom<T>(items: T[], weightOf: (item: T) => number, rng: () => number): T {
  // Short-circuit before touching rng so a single candidate does not consume a
  // draw — that keeps the random stream identical whether or not a slot happens
  // to carry competition, which matters for reproducible tests.
  if (items.length === 1) return items[0]!;
  const total = items.reduce((acc, i) => acc + Math.max(weightOf(i), 0), 0);
  if (total <= 0) return items[0]!;
  let r = rng() * total;
  for (const i of items) {
    r -= Math.max(weightOf(i), 0);
    if (r <= 0) return i;
  }
  return items[items.length - 1]!;
}

interface CampaignGroup {
  weight: number;
  creatives: CachedCreative[];
}

function groupByCampaign(creatives: CachedCreative[]): CampaignGroup[] {
  const byCampaign = new Map<string, CampaignGroup>();
  for (const c of creatives) {
    const group = byCampaign.get(c.campaignId);
    if (group) {
      group.creatives.push(c);
      // MAX, deliberately not SUM. Every advertiser pays the same flat CPM, so a
      // campaign must not be able to buy a larger share of a slot by uploading
      // more image variants. Summing would hand a three-variant campaign three
      // times the delivery of a one-variant campaign at the same price.
      group.weight = Math.max(group.weight, c.weight);
    } else {
      byCampaign.set(c.campaignId, { weight: c.weight, creatives: [c] });
    }
  }
  return Array.from(byCampaign.values());
}

function sampleStandardNormal(rng: () => number): number {
  // Box-Muller transform; clamp u1 away from 0 so Math.log is finite.
  const u1 = Math.max(rng(), Number.MIN_VALUE);
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Marsaglia–Tsang sampler for Gamma(shape, 1) with shape >= 1 (here shape =
 * 1 + clicks or 1 + non-clicks, so shape is always >= 1). Uses the injected
 * `rng` so simulations remain deterministic.
 */
function sampleGamma(shape: number, rng: () => number): number {
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  // Bounded rejection loop: with a valid [0, 1) RNG, acceptance per step is
  // >95%, so 100 iterations fails with probability < 10^-130, while still
  // preventing an infinite loop if a degenerate test mock returns e.g. 1 or NaN.
  for (let i = 0; i < 100; i++) {
    let x = 0;
    let v = 0;
    let valid = false;
    for (let j = 0; j < 20; j++) {
      x = sampleStandardNormal(rng);
      v = 1 + c * x;
      if (v > 0) {
        valid = true;
        break;
      }
    }
    if (!valid) continue;
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(u, Number.MIN_VALUE)) < 0.5 * x * x + d * (1 - v + Math.log(v))) {
      return d * v;
    }
  }
  return shape;
}

function sampleBetaPosterior(c: CachedCreative, rng: () => number): number {
  const rawImp = c.ctr?.imp;
  const rawClk = c.ctr?.clk;
  const imp = typeof rawImp === 'number' && Number.isFinite(rawImp) && rawImp > 0 ? rawImp : 0;
  // Clicks can legitimately outrun impressions slightly (clicks are not
  // viewability-gated), so clamp to [0, imp] to keep beta >= 1.
  const clk =
    typeof rawClk === 'number' && Number.isFinite(rawClk) && rawClk > 0 ? Math.min(imp, rawClk) : 0;
  const alpha = 1 + clk;
  const beta = 1 + (imp - clk);
  const x = sampleGamma(alpha, rng);
  const y = sampleGamma(beta, rng);
  const sum = x + y;
  const sample = sum > 0 ? x / sum : 0.5;
  return Number.isFinite(sample) ? sample : 0.5;
}

function isCold(c: CachedCreative): boolean {
  return (c.ctr?.imp ?? 0) < BANDIT_COLD_START_IMPRESSIONS;
}

/**
 * Beta-posterior Thompson sampling between the creative variants OF ONE CAMPAIGN.
 *
 * Scoped to a single campaign on purpose. Running it across the whole eligible
 * pool would let the prettiest advertiser's ad starve everyone else's at an
 * identical flat CPM, breaking both pacing and the delivery promise — that is an
 * allocation decision, not a creative-rotation one.
 *
 * Replaces epsilon-greedy (which locked into whichever variant led early):
 * each arm draws a plausible CTR from Beta(1 + clicks, 1 + non-clicks) so
 * uncertain arms naturally keep exploring while clear winners take the bulk
 * of traffic without getting stuck on a bad opening.
 */
function selectVariant(creatives: CachedCreative[], rng: () => number): CachedCreative {
  if (creatives.length === 1) return creatives[0]!;

  // Cold start: rotate evenly until EVERY variant has enough evidence. Exploiting
  // earlier buries a variant that merely got unlucky in its first few draws.
  if (creatives.some(isCold)) return weightedRandom(creatives, (c) => c.weight, rng);

  // Evidence gate. A measured CTR difference built on a handful of clicks is
  // noise; stay on even rotation until the campaign has real click evidence.
  const totalClicks = creatives.reduce((acc, c) => acc + Math.max(c.ctr?.clk ?? 0, 0), 0);
  if (totalClicks < BANDIT_MIN_CLICKS) return weightedRandom(creatives, (c) => c.weight, rng);

  const scored = creatives.map((c) => ({ creative: c, draw: sampleBetaPosterior(c, rng) }));
  const bestDraw = Math.max(...scored.map((s) => s.draw));
  // Ties are resolved at random, NEVER by position.
  return weightedRandom(
    scored.filter((s) => s.draw === bestDraw).map((s) => s.creative),
    () => 1,
    rng,
  );
}

export function selectCreative(slot: SlotCacheEntry, ctx: SelectionContext): CachedCreative | null {
  const rng = ctx.rng ?? Math.random;
  const now = Date.now();
  const eligible = slot.activeCreatives.filter((c) => isEligible(c, ctx, now));
  if (eligible.length === 0) return null;

  const slotPurchased = eligible.filter((c) => c.priority === 'slot_purchased');
  const pool = slotPurchased.length > 0 ? slotPurchased : eligible;

  // Two stages: which campaign gets the impression (unchanged economics — one
  // draw per campaign, not per creative), then which of that campaign's variants
  // renders (the bandit).
  const group = weightedRandom(groupByCampaign(pool), (g) => g.weight, rng);
  return selectVariant(group.creatives, rng);
}

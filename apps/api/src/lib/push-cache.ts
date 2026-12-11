import { db } from './firebase.js';
import { getRedis } from './redis.js';
import {
  COLLECTIONS,
  slotConverter,
  publisherConverter,
  campaignConverter,
  creativeConverter,
  advertiserConverter,
} from '@ada/shared/firestore';
import {
  FREQUENCY_CAP_DEFAULT_PER_DAY,
  SLOT_CACHE_TTL_SECONDS,
  BUDGET_COUNTER_TTL_SECONDS,
  FLAT_CPM_ISK,
  SENSITIVE_AD_CATEGORY_SLUGS,
  ctrCounterKey,
  MAX_CACHED_VARIANTS_PER_CAMPAIGN,
} from '@ada/shared';
import { isDomainVerified } from '@ada/shared';
import type { SlotCacheEntry, CachedCreative, Creative, Publisher, Campaign } from '@ada/shared';

const key = (slotId: string) => `slot:${slotId}`;

/** Stale slugs (from the pre-taxonomy UI) must not block and must not trigger fail-closed. */
function blockedSensitiveCategories(publisher: Publisher): string[] {
  return (publisher.contentPolicy.blockedCategories ?? []).filter((c) =>
    SENSITIVE_AD_CATEGORY_SLUGS.includes(c),
  );
}

/** Days remaining in the campaign's actual flight window (pre-flight days excluded). */
function flightDaysLeft(campaign: Campaign): number {
  const flightStartMs = Math.max(Date.now(), campaign.schedule.startsAt.getTime());
  return Math.max(1, Math.ceil((campaign.schedule.endsAt.getTime() - flightStartMs) / 86_400_000));
}

/** Redis hash fields come back as strings; anything unparseable counts as no evidence. */
function toCount(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Bake each creative's CTR counters into the cache entry so the ad hot path can
 * run its epsilon-greedy variant pick without a Redis read of its own.
 *
 * ONE pipelined round trip for the whole slot, never one call per creative: this
 * runs over every slot in the network every 10 minutes, and per-item sequential
 * requests against Upstash's REST API is exactly the shape that made
 * cron-aggregate blow its time limit every hour.
 *
 * Fail-safe: on any error the creatives keep `ctr` undefined and the entry is
 * written anyway. A hiccup reading an optimisation input must never cost a
 * publisher their ads — selection reads a missing `ctr` as "no evidence" and
 * falls back to an even rotation.
 */
async function attachCtrCounters(
  redis: ReturnType<typeof getRedis>,
  creatives: CachedCreative[],
): Promise<void> {
  if (creatives.length === 0) return;
  try {
    const p = redis.pipeline();
    for (const c of creatives) p.hgetall(ctrCounterKey(c.campaignId, c.creativeId));
    const results = (await p.exec()) as Array<Record<string, unknown> | null> | null;
    creatives.forEach((c, i) => {
      const hash = results?.[i];
      c.ctr = { imp: toCount(hash?.imp), clk: toCount(hash?.clk) };
    });
  } catch (err) {
    console.error('CTR counter read failed; caching slot without bandit evidence:', err);
  }
}

export async function pushSlotCache(slotId: string): Promise<void> {
  const redis = getRedis();

  // 1. Fetch slot
  const slotDoc = await db
    .collection(COLLECTIONS.slots)
    .doc(slotId)
    .withConverter(slotConverter)
    .get();

  if (!slotDoc.exists) {
    // Delete from Redis if deleted from Firestore
    await redis.del(key(slotId));
    return;
  }

  const slot = slotDoc.data()!;

  // 2. Fetch publisher
  const publisherDoc = await db
    .collection(COLLECTIONS.publishers)
    .doc(slot.publisherId)
    .withConverter(publisherConverter)
    .get();

  if (!publisherDoc.exists) {
    // Delete from Redis if publisher is missing
    await redis.del(key(slotId));
    return;
  }

  const publisher = publisherDoc.data()!;

  // 3. If slot is paused, publisher is suspended, or the publisher has not
  // proven control of its domain, cache with empty activeCreatives
  if (slot.status !== 'active' || publisher.status !== 'active' || !isDomainVerified(publisher)) {
    const entry: SlotCacheEntry = {
      slotId: slot.id,
      publisherId: slot.publisherId,
      sizes: slot.sizes,
      pricing: slot.pricing,
      activeCreatives: [],
      blockedCategories: blockedSensitiveCategories(publisher),
      refreshedAt: Date.now(),
      fallbackType: slot.fallbackType,
    };
    await redis.set(key(slotId), entry, { ex: SLOT_CACHE_TTL_SECONDS });
    return;
  }

  // 4. Fetch active campaigns whose categories intersect this publisher's categories
  const campaignsSnapshot = await db
    .collection(COLLECTIONS.campaigns)
    .where('status', '==', 'active')
    .where('targeting.categories', 'array-contains-any', publisher.categories)
    .withConverter(campaignConverter)
    .get();

  const campaigns = campaignsSnapshot.docs.map((doc) => doc.data());

  // Batch fetch advertiser statuses to filter out suspended ones
  const advertiserIds = Array.from(new Set(campaigns.map((c) => c.advertiserId)));
  const advertiserStatusMap = new Map<string, string>();

  if (advertiserIds.length > 0) {
    const advRefs = advertiserIds.map((id) =>
      db.collection(COLLECTIONS.advertisers).doc(id).withConverter(advertiserConverter),
    );
    const advDocs = await db.getAll(...advRefs);
    for (const doc of advDocs) {
      const data = doc.data();
      if (doc.exists && data) {
        advertiserStatusMap.set(doc.id, data.status);
      }
    }
  }

  // Filter campaigns in memory for budget and advertiser status
  const eligibleCampaigns = campaigns.filter((campaign) => {
    // Check if advertiser is active
    if (advertiserStatusMap.get(campaign.advertiserId) !== 'active') return false;

    // Check remaining budget
    if (campaign.budget.remainingIsk <= 0) return false;

    // Dates schedule check (validTo must be in the future, serving path checks validFrom/validTo)
    if (campaign.schedule.endsAt.getTime() <= Date.now()) return false;

    return true;
  });

  for (const campaign of eligibleCampaigns) {
    await redis.set(`budget:${campaign.id}`, campaign.budget.remainingIsk, {
      ex: BUDGET_COUNTER_TTL_SECONDS,
    });
    if (campaign.budget.mode === 'cpm_capped') {
      const daysLeft = flightDaysLeft(campaign);
      // Exact, matching what serving now charges per impression
      // (apps/serving/src/routes/impression.ts). Rounded to 1 this floor let a
      // nearly-exhausted campaign serve two impressions a day instead of one —
      // harmless, but it is the same expression serving got wrong and the two
      // must not disagree.
      const perImpression = FLAT_CPM_ISK / 1000;
      const paceLimit = Math.max(
        perImpression,
        Math.round(campaign.budget.remainingIsk / daysLeft),
      );
      await redis.set(`pace_limit:${campaign.id}`, paceLimit, { ex: BUDGET_COUNTER_TTL_SECONDS });
    }
  }

  // 5. Gather unique creative IDs from the campaigns
  const creativeIds = Array.from(new Set(eligibleCampaigns.flatMap((c) => c.creativeIds)));

  const creativeMap = new Map<string, Creative>();

  if (creativeIds.length > 0) {
    // Batch fetch creative documents
    const refs = creativeIds.map((id) =>
      db.collection(COLLECTIONS.creatives).doc(id).withConverter(creativeConverter),
    );
    const docs = await db.getAll(...refs);
    for (const doc of docs) {
      const data = doc.data() as Creative | undefined;
      if (doc.exists && data) {
        creativeMap.set(doc.id, data);
      }
    }
  }

  // Sort eligible campaigns by priority (slot_purchased first) and remaining budget (descending)
  const sortedCampaigns = [...eligibleCampaigns].sort((a, b) => {
    const aPrio = a.budget.mode === 'slot_purchased' ? 1 : 0;
    const bPrio = b.budget.mode === 'slot_purchased' ? 1 : 0;
    if (aPrio !== bPrio) return bPrio - aPrio;
    return b.budget.remainingIsk - a.budget.remainingIsk;
  });

  const activeCreatives: CachedCreative[] = [];
  const blockedCategories = blockedSensitiveCategories(publisher);
  const seenAdvertisers = new Set<string>();

  // 6. Map to CachedCreative
  for (const campaign of sortedCampaigns) {
    // One CAMPAIGN per advertiser per slot. This is the rule that keeps one
    // advertiser from crowding a slot, and it stays. What used to sit inside the
    // inner loop as well — one CREATIVE per campaign — is gone: a campaign now
    // contributes every usable variant so apps/serving can rotate between them
    // on measured CTR (selectCreative's epsilon-greedy stage). That costs the
    // campaign no extra delivery, because selection draws a CAMPAIGN first and
    // only then a variant within it.
    if (seenAdvertisers.has(campaign.advertiserId)) continue;

    let contributed = 0;
    const seenCreatives = new Set<string>();

    for (const cId of campaign.creativeIds) {
      if (contributed >= MAX_CACHED_VARIANTS_PER_CAMPAIGN) {
        // Logged, never silent: a quiet truncation reads as "everything usable
        // was cached" to anyone comparing this against slot-delivery's counts.
        console.warn(
          `Slot ${slot.id}: campaign ${campaign.id} has more usable creatives than ` +
            `MAX_CACHED_VARIANTS_PER_CAMPAIGN (${MAX_CACHED_VARIANTS_PER_CAMPAIGN}); ` +
            `the rest are not cached for this slot.`,
        );
        break;
      }
      // A duplicated id in creativeIds would otherwise cache the same variant
      // twice and hand it double the rotation share.
      if (seenCreatives.has(cId)) continue;
      seenCreatives.add(cId);

      const creative = creativeMap.get(cId);
      if (!creative) continue;

      // Must be approved, honoring requireManualApproval policy
      const needsManual = publisher.contentPolicy.requireManualApproval === true;
      if (needsManual) {
        if (creative.reviewStatus !== 'manual_approved') {
          continue;
        }
      } else {
        if (
          creative.reviewStatus !== 'auto_approved' &&
          creative.reviewStatus !== 'manual_approved'
        ) {
          continue;
        }
      }

      // Check size compatibility with the slot
      const matchesSize = slot.sizes.some(
        (size) => size.width === creative.width && size.height === creative.height,
      );
      if (!matchesSize) continue;

      // Brand safety: skip creatives whose sensitive flags intersect the publisher's blocks.
      // Fail-closed: a blocking publisher never shows creatives that lack sensitive-flag data.
      if (blockedCategories.length > 0) {
        const flags = creative.autoScanResult?.sensitiveCategories;
        if (!flags || flags.some((f) => blockedCategories.includes(f))) {
          continue;
        }
      }

      activeCreatives.push({
        creativeId: creative.id,
        campaignId: campaign.id,
        imageUrl: creative.imageUrl,
        clickUrl: creative.clickUrl,
        width: creative.width,
        height: creative.height,
        weight: 1, // Default weight is 1
        geoCountries: [],
        geoRegions: campaign.targeting.geoRegions ?? [],
        frequencyCapPerDay: FREQUENCY_CAP_DEFAULT_PER_DAY,
        budgetExhausted: campaign.budget.remainingIsk <= 0,
        validFrom: campaign.schedule.startsAt.getTime(),
        validTo: campaign.schedule.endsAt.getTime(),
        priority: campaign.budget.mode === 'slot_purchased' ? 'slot_purchased' : 'cpm',
      });

      contributed++;
    }

    // Claim the advertiser's one place only if this campaign actually put a
    // creative in. A campaign whose variants were all filtered out (size, review
    // status, brand safety) must not block the advertiser's other campaigns —
    // that was the behaviour before, and it is preserved.
    if (contributed > 0) seenAdvertisers.add(campaign.advertiserId);
  }

  await attachCtrCounters(redis, activeCreatives);

  const entry: SlotCacheEntry = {
    slotId: slot.id,
    publisherId: slot.publisherId,
    sizes: slot.sizes,
    pricing: slot.pricing,
    activeCreatives,
    blockedCategories,
    refreshedAt: Date.now(),
    fallbackType: slot.fallbackType,
  };

  await redis.set(key(slotId), entry, { ex: SLOT_CACHE_TTL_SECONDS });
}

export async function pushCacheForCampaign(campaignId: string): Promise<void> {
  const snap = await db
    .collection(COLLECTIONS.campaigns)
    .doc(campaignId)
    .withConverter(campaignConverter)
    .get();
  if (!snap.exists) return;
  const cmp = snap.data()!;

  const redis = getRedis();
  await redis.set(`budget:${cmp.id}`, cmp.budget.remainingIsk, { ex: BUDGET_COUNTER_TTL_SECONDS });
  if (cmp.budget.mode === 'cpm_capped') {
    const daysLeft = flightDaysLeft(cmp);
    const perImpression = FLAT_CPM_ISK / 1000; // exact, see the same floor above
    const paceLimit = Math.max(perImpression, Math.round(cmp.budget.remainingIsk / daysLeft));
    await redis.set(`pace_limit:${cmp.id}`, paceLimit, {
      ex: BUDGET_COUNTER_TTL_SECONDS,
    });
  }

  // Find publishers in any of the campaign's categories
  const pubSnap = await db
    .collection(COLLECTIONS.publishers)
    .where('categories', 'array-contains-any', cmp.targeting.categories)
    .withConverter(publisherConverter)
    .get();
  const publisherIds = pubSnap.docs.map((d) => d.id);
  if (publisherIds.length === 0) return;

  // Refresh every active slot owned by those publishers
  for (const publisherId of publisherIds) {
    const slotSnap = await db
      .collection(COLLECTIONS.slots)
      .where('publisherId', '==', publisherId)
      .withConverter(slotConverter)
      .get();
    for (const slotDoc of slotSnap.docs) {
      await pushSlotCache(slotDoc.id);
    }
  }
}

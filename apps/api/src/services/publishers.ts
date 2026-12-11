import { db } from '../lib/firebase.js';
import { COLLECTIONS, publisherConverter } from '@ada/shared/firestore';
import { z } from 'zod';
import { PublisherSchema } from '@ada/shared/schemas';
import type { Publisher } from '@ada/shared/types';
import { SENSITIVE_AD_CATEGORY_SLUGS } from '@ada/shared';
import { randomBytes } from 'node:crypto';
import { generateId } from '../lib/id.js';
import { AppError } from '../lib/errors.js';
import { sendWelcomePublisherEmail } from './mail.js';
import { createNotification } from './notifications.js';

/** A fresh, unproven claim on a domain. See `services/domain-verification.ts`. */
export function newPendingDomainVerification(): NonNullable<Publisher['domainVerification']> {
  return { status: 'pending', token: `birtingur-${randomBytes(16).toString('hex')}` };
}

export async function refreshPublisherSlotCaches(publisherId: string): Promise<void> {
  const slotsSnap = await db
    .collection(COLLECTIONS.slots)
    .where('publisherId', '==', publisherId)
    .get();
  const { pushSlotCache } = await import('../lib/push-cache.js');
  for (const slotDoc of slotsSnap.docs) {
    await pushSlotCache(slotDoc.id);
  }
}

function assertValidBlockedCategories(contentPolicy?: { blockedCategories?: string[] }): void {
  const blocked = contentPolicy?.blockedCategories;
  if (!blocked) return;
  const invalid = blocked.filter((c) => !SENSITIVE_AD_CATEGORY_SLUGS.includes(c));
  if (invalid.length > 0) {
    throw new AppError(400, `Invalid blocked categories: ${invalid.join(', ')}`, 'BAD_REQUEST');
  }
}

export async function createPublisher(input: {
  ownerEmail: string;
  domain: string;
  displayName: string;
  payoutMethod: any;
  contentPolicy: any;
  integrationPreference?: 'widget' | 'mcp' | 'both';
  estimatedSlotsCount?: number;
  categories: string[];
}): Promise<Publisher> {
  assertValidBlockedCategories(input.contentPolicy);
  const id = generateId('pub');
  const publisherData = {
    id,
    ownerEmail: input.ownerEmail,
    // Lower-cased so getPublisherByDomain (which lower-cases its query) finds it.
    domain: typeof input.domain === 'string' ? input.domain.toLowerCase() : input.domain,
    displayName: input.displayName,
    payoutMethod: input.payoutMethod,
    contentPolicy: input.contentPolicy,
    status: 'active' as const,
    createdAt: new Date(),
    integrationPreference: input.integrationPreference ?? 'widget',
    estimatedSlotsCount: input.estimatedSlotsCount,
    categories: input.categories,
    // Registering a domain proves nothing about who controls it, so a new
    // publisher starts unverified and earns nothing until the site itself
    // carries the token (push-cache gives its slots no campaigns).
    domainVerification: newPendingDomainVerification(),
  };

  // Validate using Zod schema
  const validated = PublisherSchema.parse(publisherData);

  // Save to Firestore
  await db
    .collection(COLLECTIONS.publishers)
    .doc(id)
    .withConverter(publisherConverter)
    .set(validated);

  // Send welcome email asynchronously so it doesn't block API response
  sendWelcomePublisherEmail(validated.ownerEmail, validated.displayName, validated.domain).catch(
    (err) => console.error('Error sending welcome email to publisher:', err),
  );

  try {
    await createNotification({
      userEmail: validated.ownerEmail,
      role: 'publisher',
      type: 'success',
      title: 'Velkomin/n í Birting!',
      message:
        'Útgefendaaðgangurinn þinn hefur verið stofnaður. Búðu til þitt fyrsta auglýsingapláss.',
      link: '/publisher/slots/new',
    });
  } catch (err) {
    console.error('Error creating welcome publisher notification:', err);
  }

  return validated;
}

export async function getPublisherById(id: string): Promise<Publisher | null> {
  const doc = await db
    .collection(COLLECTIONS.publishers)
    .doc(id)
    .withConverter(publisherConverter)
    .get();

  if (!doc.exists) {
    return null;
  }

  return doc.data() || null;
}

export async function getPublisherByOwnerEmail(email: string): Promise<Publisher | null> {
  const snapshot = await db
    .collection(COLLECTIONS.publishers)
    .where('ownerEmail', '==', email)
    .limit(1)
    .withConverter(publisherConverter)
    .get();

  const firstDoc = snapshot.docs[0];
  if (!firstDoc) {
    return null;
  }

  return firstDoc.data();
}

export async function getPublishersByOwnerEmail(email: string): Promise<Publisher[]> {
  const snapshot = await db
    .collection(COLLECTIONS.publishers)
    .where('ownerEmail', '==', email)
    .withConverter(publisherConverter)
    .get();

  return snapshot.docs.map((doc) => doc.data());
}

export async function getPublisherByDomain(domain: string): Promise<Publisher | null> {
  const snapshot = await db
    .collection(COLLECTIONS.publishers)
    .where('domain', '==', domain.toLowerCase())
    .limit(1)
    .withConverter(publisherConverter)
    .get();

  const firstDoc = snapshot.docs[0];
  if (!firstDoc) {
    return null;
  }

  return firstDoc.data();
}

/**
 * The ONLY fields a publisher may change on their own profile. `PATCH
 * /v1/publishers/me` hands the raw request body to updatePublisher, which
 * used to spread it over the stored document — so a caller could send
 * `status` (un-suspend themselves), `ownerEmail`, `createdAt`, or `id`.
 * `id` was the worst: every ownership check downstream trusts the `id` field
 * read back from the caller's own document, so writing another publisher's id
 * there handed over that publisher's slots, stats and payout listing.
 *
 * Zod strips unknown keys, so anything not listed here is dropped rather than
 * rejected — the dashboard and MCP send only these. Suspension is admin-only
 * (updatePublisherStatus). The value types are validated by PublisherSchema
 * on the merged document below, so they stay loose here.
 */
const UpdatePublisherInputSchema = z.object({
  displayName: z.unknown().optional(),
  domain: z.unknown().optional(),
  vatNumber: z.unknown().optional(),
  categories: z.unknown().optional(),
  integrationPreference: z.unknown().optional(),
  estimatedSlotsCount: z.unknown().optional(),
  payoutMethod: z.record(z.unknown()).nullish(),
  contentPolicy: z.record(z.unknown()).nullish(),
});

export type UpdatePublisherInput = Partial<
  Pick<
    Publisher,
    | 'displayName'
    | 'domain'
    | 'vatNumber'
    | 'categories'
    | 'integrationPreference'
    | 'estimatedSlotsCount'
    | 'contentPolicy'
  >
> & { payoutMethod?: Partial<NonNullable<Publisher['payoutMethod']>> };

export async function updatePublisher(
  id: string,
  rawUpdates: UpdatePublisherInput,
): Promise<Publisher> {
  const parsedUpdates = UpdatePublisherInputSchema.parse(rawUpdates ?? {});
  // Drop keys that were absent (or explicitly undefined) so they cannot
  // overwrite stored values in the merge below.
  const updates = Object.fromEntries(
    Object.entries(parsedUpdates).filter(([, v]) => v !== undefined && v !== null),
  ) as UpdatePublisherInput;
  assertValidBlockedCategories(updates.contentPolicy);
  const pubRef = db.collection(COLLECTIONS.publishers).doc(id).withConverter(publisherConverter);

  const doc = await pubRef.get();
  if (!doc.exists) {
    throw new AppError(404, `Publisher with ID ${id} not found`, 'NOT_FOUND');
  }

  const current = doc.data()!;

  // A domain is what earnings and brand-safety review attach to, and
  // createPublisher's route refuses a domain that is already registered —
  // an edit must not be a way around that.
  if (typeof updates.domain === 'string') {
    updates.domain = updates.domain.toLowerCase();
    if (updates.domain !== current.domain.toLowerCase()) {
      // Compared without a leading `www.`, so `www.x.is` cannot sit beside
      // `x.is`. Domains stored before 2026-12 may be mixed-case and are not
      // found by this lookup until they are backfilled.
      const bare = updates.domain.replace(/^www\./, '');
      for (const candidate of [bare, `www.${bare}`]) {
        const taken = await getPublisherByDomain(candidate);
        if (taken && taken.id !== id) {
          throw new AppError(409, 'Publisher profile already exists for this domain', 'CONFLICT');
        }
      }
    }
  }

  // Proof of control belongs to one domain. Moving to another (a leading
  // `www.` aside) starts over with a new token — also for a publisher that
  // predates verification, or an edit would be the way around it.
  const bareOf = (d: string) => d.toLowerCase().replace(/^www\./, '');
  const domainChanged =
    typeof updates.domain === 'string' && bareOf(updates.domain) !== bareOf(current.domain);
  const domainVerification = domainChanged
    ? newPendingDomainVerification()
    : current.domainVerification;

  // Merge current and updates. `id`, `ownerEmail`, `status`, `createdAt` and
  // `domainVerification` always come from the server, never from the caller
  // (see UpdatePublisherInputSchema).
  const merged = {
    ...current,
    ...updates,
    id: current.id,
    ownerEmail: current.ownerEmail,
    status: current.status,
    createdAt: current.createdAt,
    ...(domainVerification ? { domainVerification } : {}),
    payoutMethod: updates.payoutMethod
      ? { ...current.payoutMethod, ...updates.payoutMethod }
      : current.payoutMethod,
    contentPolicy: updates.contentPolicy
      ? { ...current.contentPolicy, ...updates.contentPolicy }
      : current.contentPolicy,
  };

  // Validate merged schema
  const validated = PublisherSchema.parse(merged);

  await pubRef.set(validated);

  if (domainChanged) {
    // Stop serving campaigns on the unproven domain now, not at the next
    // 10-minute cache refresh.
    const { isRedisConfigured } = await import('../lib/redis.js');
    if (isRedisConfigured()) await refreshPublisherSlotCaches(id);
  }

  return validated;
}

export async function updatePublisherStatus(
  publisherId: string,
  status: 'active' | 'suspended',
): Promise<Publisher> {
  const pubRef = db
    .collection(COLLECTIONS.publishers)
    .doc(publisherId)
    .withConverter(publisherConverter);
  const doc = await pubRef.get();
  if (!doc.exists) {
    throw new AppError(404, `Publisher with ID ${publisherId} not found`, 'NOT_FOUND');
  }

  const current = doc.data()!;
  const updated = PublisherSchema.parse({ ...current, status });
  await pubRef.set(updated);

  // Invalidate slot cache for all slots owned by this publisher
  await refreshPublisherSlotCaches(publisherId);

  return updated;
}

export async function deletePublisher(publisherId: string): Promise<void> {
  const pubRef = db
    .collection(COLLECTIONS.publishers)
    .doc(publisherId)
    .withConverter(publisherConverter);
  const doc = await pubRef.get();
  if (!doc.exists) {
    throw new AppError(404, `Publisher with ID ${publisherId} not found`, 'NOT_FOUND');
  }

  // 1. Delete all slots for this publisher and clear their caches
  const slotsSnap = await db
    .collection(COLLECTIONS.slots)
    .where('publisherId', '==', publisherId)
    .get();

  const { pushSlotCache } = await import('../lib/push-cache.js');
  const { isRedisConfigured } = await import('../lib/redis.js');

  for (const slotDoc of slotsSnap.docs) {
    await db.collection(COLLECTIONS.slots).doc(slotDoc.id).delete();
    if (isRedisConfigured()) {
      await pushSlotCache(slotDoc.id);
    }
  }

  // 2. Delete all payouts for this publisher
  const payoutsSnap = await db
    .collection(COLLECTIONS.payouts)
    .where('publisherId', '==', publisherId)
    .get();
  for (const payoutDoc of payoutsSnap.docs) {
    await db.collection(COLLECTIONS.payouts).doc(payoutDoc.id).delete();
  }

  // 3. Delete the publisher itself
  await pubRef.delete();
}

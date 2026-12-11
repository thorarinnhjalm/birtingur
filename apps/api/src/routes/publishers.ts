import { Hono } from 'hono';
import { requireAuth, requireScope, type Env } from '../lib/auth.js';
import {
  createPublisher,
  getPublisherByOwnerEmail,
  getPublishersByOwnerEmail,
  isDomainUnavailable,
  updatePublisher,
} from '../services/publishers.js';
import { getPublisherStats, getAggregatedPublisherStats } from '../services/publisher-stats.js';
import { AppError } from '../lib/errors.js';
import { normalizeDomainInput, scrapeAndClassifyDomain } from '../services/domain-classifier.js';
import {
  getOrCreateWidgetKey,
  getWidgetKeyByTargetId,
  issueWidgetKey,
  revokeWidgetKey,
} from '../services/widget-keys.js';
import { listPublisherPayouts, getUnpaidBasisIsk } from '../services/payouts.js';
import { MIN_PAYOUT_ISK, isDomainVerified } from '@ada/shared';
import { createHash } from 'node:crypto';
import { checkGenerationRateLimit } from '../lib/rate-limit.js';
import { verifyPublisherDomain } from '../services/domain-verification.js';

export const publishersRouter = new Hono<Env>();

// Apply authentication middleware to all publisher routes
publishersRouter.use('*', requireAuth);
publishersRouter.use('*', requireScope('publisher'));

publishersRouter.get('/all', async (c) => {
  const user = c.get('user');
  const publishers = await getPublishersByOwnerEmail(user.email);
  return c.json(publishers);
});

publishersRouter.get('/stats', async (c) => {
  const user = c.get('user');
  const publishers = await getPublishersByOwnerEmail(user.email);

  const queryTimeframe = c.req.query('timeframe');
  const timeframe = queryTimeframe === '30' ? 30 : 7;

  const publisherId = c.req.query('publisherId');
  if (publisherId) {
    if (!publishers.some((p) => p.id === publisherId)) {
      throw new AppError(403, 'Publisher does not belong to caller', 'FORBIDDEN');
    }
    return c.json(await getPublisherStats(publisherId, timeframe));
  }

  const stats = await getAggregatedPublisherStats(
    publishers.map((p) => ({ id: p.id, displayName: p.displayName, domain: p.domain })),
    timeframe,
  );
  return c.json(stats);
});

publishersRouter.post('/', async (c) => {
  const user = c.get('user');
  const body = (await c.req.json().catch(() => null)) ?? {};

  if (!body.domain || typeof body.domain !== 'string') {
    throw new AppError(400, 'Domain is required', 'BAD_REQUEST');
  }

  // A domain someone has proven control of cannot be registered again; an
  // unproven claim by another account does not block (see isDomainUnavailable).
  if (await isDomainUnavailable(body.domain, { ownerEmail: user.email })) {
    throw new AppError(409, 'Publisher profile already exists for this domain', 'CONFLICT');
  }

  // Handle mapping from payoutDetails format to payoutMethod format
  let payoutMethod = body.payoutMethod;
  if (!payoutMethod && body.payoutDetails) {
    const { iban, kennitala, accountHolder } = body.payoutDetails;
    if (iban && kennitala && accountHolder) {
      payoutMethod = {
        type: 'bank',
        iban,
        kennitala,
        accountName: accountHolder,
      };
    }
  }

  // Ensure contentPolicy is defined
  const contentPolicy = body.contentPolicy || {
    blockedCategories: [],
    requireManualApproval: false,
  };

  const publisher = await createPublisher({
    ownerEmail: user.email,
    domain: body.domain,
    displayName: body.displayName,
    payoutMethod,
    contentPolicy,
    integrationPreference: body.integrationPreference,
    estimatedSlotsCount: body.estimatedSlotsCount,
    categories: body.categories,
  });

  // Automatically provision the default widget key
  await getOrCreateWidgetKey(user.email, 'publisher', publisher.id);

  return c.json(publisher, 201);
});

publishersRouter.post('/analyze-domain', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const domain = body.domain;

  if (!domain || typeof domain !== 'string') {
    throw new AppError(400, 'Domain is required', 'BAD_REQUEST');
  }

  // Shape check first (no I/O), so a typo does not spend the daily allowance.
  if (!normalizeDomainInput(domain)) {
    throw new AppError(400, 'Ógilt lén', 'BAD_REQUEST');
  }

  // Reachable by any signed-in account (both onboarding flows call it before
  // a profile exists), and every call is a server-side fetch plus a Gemini
  // call — so it is capped per caller per day, checked before any network I/O.
  // Keyed on uid: always present, and keeps email addresses out of Redis keys.
  const { allowed } = await checkGenerationRateLimit('analyze-domain', user.uid);
  if (!allowed) {
    throw new AppError(
      429,
      'Hámarksfjöldi lénagreininga á dag er náður. Reyndu aftur á morgun.',
      'RATE_LIMITED',
    );
  }

  const result = await scrapeAndClassifyDomain(domain);
  return c.json(result);
});

publishersRouter.get('/me', async (c) => {
  const user = c.get('user');
  const publisher = await getPublisherByOwnerEmail(user.email);

  if (!publisher) {
    throw new AppError(404, 'Publisher profile not found', 'NOT_FOUND');
  }

  return c.json(publisher);
});

publishersRouter.patch('/me', async (c) => {
  const user = c.get('user');
  const publisher = await getPublisherByOwnerEmail(user.email);

  if (!publisher) {
    throw new AppError(404, 'Publisher profile not found', 'NOT_FOUND');
  }

  const body = (await c.req.json().catch(() => null)) ?? {};
  const updated = await updatePublisher(publisher.id, body);

  return c.json(updated);
});

// Checks the publisher's own site for proof of control (see
// services/domain-verification.ts). Each call is up to two server-side
// fetches of the registered host, so it is capped per day before any network
// I/O, per site and per account (see the two buckets below). `publisherId` picks one of the caller's sites; without it
// the first one is used, like the other /me routes.
publishersRouter.post('/me/verify-domain', async (c) => {
  const user = c.get('user');
  const publishers = await getPublishersByOwnerEmail(user.email);
  if (publishers.length === 0) {
    throw new AppError(404, 'Publisher profile not found', 'NOT_FOUND');
  }

  const body = (await c.req.json().catch(() => ({}))) as { publisherId?: unknown };
  let target = publishers[0]!;
  if (body && body.publisherId !== undefined) {
    const match = publishers.find((p) => p.id === body.publisherId);
    if (!match) {
      throw new AppError(403, 'Publisher does not belong to caller', 'FORBIDDEN');
    }
    target = match;
  }

  // Nothing to fetch for a site that is already verified: answer without
  // spending allowance.
  if (isDomainVerified(target)) {
    return c.json({
      verified: true,
      unreachable: false,
      publisher: target,
      ...(target.domainVerification?.method ? { method: target.domainVerification.method } : {}),
    });
  }

  // Two buckets. Per site, so no credential of the account gets a fresh
  // allowance for it; and per account, because an account can register any
  // number of sites and each would otherwise bring 30 more fetches of a host
  // of its choosing. The account key is a hash: no email addresses in Redis.
  const ownerKey = `owner:${createHash('sha256').update(user.email.toLowerCase()).digest('hex').slice(0, 32)}`;
  const perSite = await checkGenerationRateLimit('verify-domain', target.id);
  const perOwner = perSite.allowed
    ? await checkGenerationRateLimit('verify-domain-owner', ownerKey)
    : perSite;
  if (!perSite.allowed || !perOwner.allowed) {
    throw new AppError(
      429,
      'Hámarksfjöldi staðfestingartilrauna á dag er náður. Reyndu aftur á morgun.',
      'RATE_LIMITED',
    );
  }

  const result = await verifyPublisherDomain(target.id);
  return c.json(result);
});

publishersRouter.get('/me/stats', async (c) => {
  const user = c.get('user');
  const publisher = await getPublisherByOwnerEmail(user.email);

  if (!publisher) {
    throw new AppError(404, 'Publisher profile not found', 'NOT_FOUND');
  }

  const queryTimeframe = c.req.query('timeframe');
  const timeframe = queryTimeframe === '30' ? 30 : 7;

  const stats = await getPublisherStats(publisher.id, timeframe);
  return c.json(stats);
});

publishersRouter.get('/me/widget-key', async (c) => {
  const user = c.get('user');
  const publisher = await getPublisherByOwnerEmail(user.email);

  if (!publisher) {
    throw new AppError(404, 'Publisher profile not found', 'NOT_FOUND');
  }

  const keyRecord = await getOrCreateWidgetKey(user.email, 'publisher', publisher.id);
  return c.json({ key: keyRecord.key });
});

publishersRouter.post('/me/widget-key/rotate', async (c) => {
  const user = c.get('user');
  const publisher = await getPublisherByOwnerEmail(user.email);

  if (!publisher) {
    throw new AppError(404, 'Publisher profile not found', 'NOT_FOUND');
  }

  const existing = await getWidgetKeyByTargetId(publisher.id, 'publisher');
  if (existing) {
    await revokeWidgetKey(existing.id);
  }

  const newKey = await issueWidgetKey(user.email, 'publisher', publisher.id);
  return c.json({ key: newKey.key });
});

publishersRouter.get('/me/payouts', async (c) => {
  const user = c.get('user');
  const publisher = await getPublisherByOwnerEmail(user.email);

  if (!publisher) {
    throw new AppError(404, 'Publisher profile not found', 'NOT_FOUND');
  }

  const payouts = await listPublisherPayouts(publisher.id);
  return c.json(payouts);
});

// IMPORTANT-5 (adversarial review): the real unpaid basis, computed the same
// way generateMonthlyPayouts computes it — Earnings.tsx's "Beðið eftir
// útgreiðslu" figure used to be derived from a trailing-30-day spend stat
// instead, which contradicted this minimum-threshold copy for any publisher
// whose monthly earnings sit below MIN_PAYOUT_ISK. Sums across every
// publisher doc the caller owns (getPublishersByOwnerEmail, not the
// single-publisher getPublisherByOwnerEmail /me/* routes use), consistent
// with how Earnings already aggregates its other stats.
publishersRouter.get('/me/balance', async (c) => {
  const user = c.get('user');
  const publishers = await getPublishersByOwnerEmail(user.email);

  if (publishers.length === 0) {
    throw new AppError(404, 'Publisher profile not found', 'NOT_FOUND');
  }

  const unpaidBasisIsk = await getUnpaidBasisIsk(publishers.map((p) => p.id));
  return c.json({ unpaidBasisIsk, minPayoutIsk: MIN_PAYOUT_ISK });
});

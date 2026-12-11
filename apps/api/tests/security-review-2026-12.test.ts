import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { app } from '../src/index';
import { auth, db } from '../src/lib/firebase';
import { clearFirestoreEmulator } from './helpers/emulator';
import { COLLECTIONS } from '@ada/shared/firestore';
import { createPublisher, getPublisherById } from '../src/services/publishers';
import { createSlot, getSlot } from '../src/services/slots';
import { createAdvertiser } from '../src/services/advertisers';
import { createNotification, listNotifications } from '../src/services/notifications';
import { isCronAuthorized } from '../src/lib/cron-auth';
import { __resetHourlyRateLimitMemory } from '../src/lib/rate-limit';
import { normalizeDomainInput, scrapeAndClassifyDomain } from '../src/services/domain-classifier';

import type * as firebaseModule from '../src/lib/firebase';

// Pre-launch security review, 2026-12. Each block pins one hole that was open
// on main: the request that used to succeed, and the legitimate request next
// to it that must keep working.

// Every hostname "resolves" to whatever the test sets here, so the SSRF guard
// can be exercised without real DNS.
const dnsState = { address: '10.0.0.5' };
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: dnsState.address, family: 4 }],
}));

vi.mock('../src/lib/firebase', async (importOriginal) => {
  const original = await importOriginal<typeof firebaseModule>();
  return {
    ...original,
    auth: { ...original.auth, verifyIdToken: vi.fn() },
  };
});

// In-memory Redis counter, off by default (the emulator suite runs without
// Redis). Tests that exercise a daily cap switch it on.
const redisState = { configured: false, counters: new Map<string, number>() };
vi.mock('../src/lib/redis', () => ({
  isRedisConfigured: () => redisState.configured,
  getRedis: () => ({
    incr: async (key: string) => {
      const next = (redisState.counters.get(key) ?? 0) + 1;
      redisState.counters.set(key, next);
      return next;
    },
    expire: async () => 1,
    ttl: async () => 3600,
    get: async () => null,
    set: async () => 'OK',
    del: async () => 1,
  }),
  setRedis: () => {},
}));

const payout = {
  type: 'bank' as const,
  iban: 'IS260123456789012345678901',
  kennitala: '1234567890',
  accountName: 'Útgefandi ehf.',
};
const policy = { blockedCategories: [], requireManualApproval: false };

const mallory = { uid: 'u-mallory', email: 'mallory@example.is', email_verified: true };
const victim = { uid: 'u-victim', email: 'victim@example.is', email_verified: true };

function as(user: { uid: string; email: string; email_verified: boolean; admin?: boolean }) {
  vi.mocked(auth.verifyIdToken).mockResolvedValue(user as any);
  return { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' };
}

async function makePublisher(ownerEmail: string, domain: string) {
  return createPublisher({
    ownerEmail,
    domain,
    displayName: `Vefur ${domain}`,
    payoutMethod: payout,
    contentPolicy: policy,
    categories: ['matur'],
  });
}

beforeEach(async () => {
  await clearFirestoreEmulator();
  vi.resetAllMocks();
  redisState.configured = false;
  redisState.counters.clear();
  dnsState.address = '10.0.0.5';
  __resetHourlyRateLimitMemory();
});

describe('PATCH /v1/publishers/me only changes fields the publisher owns', () => {
  it('ignores id, ownerEmail, status and createdAt in the body', async () => {
    const mine = await makePublisher(mallory.email, 'mallory.is');
    const theirs = await makePublisher(victim.email, 'victim.is');

    const res = await app.request('/v1/publishers/me', {
      method: 'PATCH',
      headers: as(mallory),
      body: JSON.stringify({
        id: theirs.id,
        ownerEmail: victim.email,
        status: 'suspended',
        createdAt: '2000-01-01T00:00:00.000Z',
        displayName: 'Nýtt nafn',
      }),
    });
    expect(res.status).toBe(200);

    const stored = await getPublisherById(mine.id);
    expect(stored?.id).toBe(mine.id);
    expect(stored?.ownerEmail).toBe(mallory.email);
    expect(stored?.status).toBe('active');
    expect(stored?.createdAt.getTime()).toBe(mine.createdAt.getTime());
    expect(stored?.displayName).toBe('Nýtt nafn');

    // The victim's document is untouched and still theirs alone.
    const victimDoc = await getPublisherById(theirs.id);
    expect(victimDoc?.ownerEmail).toBe(victim.email);
  });

  it('cannot lift a suspension', async () => {
    const mine = await makePublisher(mallory.email, 'mallory.is');
    await db.collection(COLLECTIONS.publishers).doc(mine.id).update({ status: 'suspended' });

    const res = await app.request('/v1/publishers/me', {
      method: 'PATCH',
      headers: as(mallory),
      body: JSON.stringify({ status: 'active' }),
    });
    expect(res.status).toBe(200);
    expect((await getPublisherById(mine.id))?.status).toBe('suspended');
  });

  it("cannot reach another publisher's slots by claiming their id", async () => {
    await makePublisher(mallory.email, 'mallory.is');
    const theirs = await makePublisher(victim.email, 'victim.is');
    const theirSlot = await createSlot({
      publisherId: theirs.id,
      name: 'Pláss fórnarlambs',
      sizes: [{ width: 300, height: 250 }],
      pricing: { mode: 'cpm', cpmIsk: 1 },
      placement: { pageMatcher: '*', position: 'sidebar' },
    });

    await app.request('/v1/publishers/me', {
      method: 'PATCH',
      headers: as(mallory),
      body: JSON.stringify({ id: theirs.id }),
    });

    const res = await app.request(`/v1/publishers/me/slots/${theirSlot.id}`, {
      headers: as(mallory),
    });
    expect(res.status).toBe(404);
  });

  it('refuses a domain that another publisher has registered', async () => {
    const mine = await makePublisher(mallory.email, 'mallory.is');
    // Held = proven: since domain verification, only a verified publisher
    // blocks others from its domain (tests/domain-verification.test.ts).
    const theirs = await makePublisher(victim.email, 'victim.is');
    await db
      .collection(COLLECTIONS.publishers)
      .doc(theirs.id)
      .update({ 'domainVerification.status': 'verified' });

    const res = await app.request('/v1/publishers/me', {
      method: 'PATCH',
      headers: as(mallory),
      body: JSON.stringify({ domain: 'Victim.is' }),
    });
    expect(res.status).toBe(409);

    const www = await app.request('/v1/publishers/me', {
      method: 'PATCH',
      headers: as(mallory),
      body: JSON.stringify({ domain: 'www.victim.is' }),
    });
    expect(www.status).toBe(409);
    expect((await getPublisherById(mine.id))?.domain).toBe('mallory.is');
  });

  it('still saves everything the settings page sends', async () => {
    const mine = await makePublisher(mallory.email, 'mallory.is');

    const res = await app.request('/v1/publishers/me', {
      method: 'PATCH',
      headers: as(mallory),
      body: JSON.stringify({
        displayName: 'Matarbloggið',
        domain: 'mallory.is',
        vatNumber: '12345',
        categories: ['matur', 'ferdalog'],
        contentPolicy: { blockedCategories: ['vedmal'] },
        payoutMethod: { ...payout, accountName: 'Nýr eigandi ehf.' },
      }),
    });
    expect(res.status).toBe(200);

    const stored = await getPublisherById(mine.id);
    expect(stored?.displayName).toBe('Matarbloggið');
    expect(stored?.vatNumber).toBe('12345');
    expect(stored?.categories).toEqual(['matur', 'ferdalog']);
    expect(stored?.contentPolicy.blockedCategories).toEqual(['vedmal']);
    expect(stored?.contentPolicy.requireManualApproval).toBe(false);
    expect(stored?.payoutMethod?.accountName).toBe('Nýr eigandi ehf.');
  });
});

describe('PATCH /v1/publishers/me/slots/:id only changes fields the owner owns', () => {
  it('ignores id and publisherId, applies name and status', async () => {
    const mine = await makePublisher(mallory.email, 'mallory.is');
    const theirs = await makePublisher(victim.email, 'victim.is');
    const slot = await createSlot({
      publisherId: mine.id,
      name: 'Hliðarstika',
      sizes: [{ width: 300, height: 250 }],
      pricing: { mode: 'cpm', cpmIsk: 1 },
      placement: { pageMatcher: '*', position: 'sidebar' },
    });

    const res = await app.request(`/v1/publishers/me/slots/${slot.id}`, {
      method: 'PATCH',
      headers: as(mallory),
      body: JSON.stringify({
        id: 'slot_forged',
        publisherId: theirs.id,
        name: 'Nýtt heiti',
        status: 'paused',
      }),
    });
    expect(res.status).toBe(200);

    const stored = await getSlot(slot.id);
    expect(stored?.id).toBe(slot.id);
    expect(stored?.publisherId).toBe(mine.id);
    expect(stored?.name).toBe('Nýtt heiti');
    expect(stored?.status).toBe('paused');
  });
});

describe('PATCH /v1/notifications/:id/read is limited to the recipient', () => {
  async function notify(userEmail: string, role: 'publisher' | 'admin') {
    await createNotification({
      userEmail,
      role,
      type: 'info',
      title: 'Tilkynning',
      message: 'Skilaboð',
    });
    const [n] = await listNotifications(userEmail, role);
    return n!;
  }

  it("404s on someone else's notification and leaves it unread", async () => {
    const n = await notify(victim.email, 'publisher');

    const res = await app.request(`/v1/notifications/${n.id}/read`, {
      method: 'PATCH',
      headers: as(mallory),
    });
    expect(res.status).toBe(404);

    const [after] = await listNotifications(victim.email, 'publisher');
    expect(after!.read).toBe(false);
  });

  it('marks your own notification read', async () => {
    const n = await notify(victim.email, 'publisher');

    const res = await app.request(`/v1/notifications/${n.id}/read`, {
      method: 'PATCH',
      headers: as(victim),
    });
    expect(res.status).toBe(200);

    const [after] = await listNotifications(victim.email, 'publisher');
    expect(after!.read).toBe(true);
  });

  it('lets only an admin mark a shared admin notification read', async () => {
    const n = await notify('admin', 'admin');

    const denied = await app.request(`/v1/notifications/${n.id}/read`, {
      method: 'PATCH',
      headers: as(mallory),
    });
    expect(denied.status).toBe(404);

    const ok = await app.request(`/v1/notifications/${n.id}/read`, {
      method: 'PATCH',
      headers: as({ uid: 'u-admin', email: 'boss@example.is', email_verified: true, admin: true }),
    });
    expect(ok.status).toBe(200);
  });
});

describe('POST /v1/support/public-messages is rate-limited per IP', () => {
  const send = (ip: string) =>
    app.request('/v1/support/public-messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ senderEmail: 'gestur@example.is', subject: 'Hæ', body: 'Spurning' }),
    });

  it('accepts five messages an hour, refuses the sixth, and does not store it', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await send('203.0.113.7')).status).toBe(201);
    }
    expect((await send('203.0.113.7')).status).toBe(429);

    const stored = await db.collection('supportMessages').get();
    expect(stored.size).toBe(5);

    // A different visitor is unaffected.
    expect((await send('203.0.113.8')).status).toBe(201);
  });
});

describe('POST /v1/advertisers/me/wallet/topup validates the amount', () => {
  beforeEach(() => {
    process.env.TEYA_STUB = 'true';
  });
  afterEach(() => {
    delete process.env.TEYA_STUB;
  });

  it.each([
    ['a negative amount', -5000],
    ['zero', 0],
    ['a fraction of a króna', 5000.5],
    ['below the minimum', 1999],
    ['above the maximum', 10_000_001],
    ['a string', '5000'],
    ['nothing', undefined],
  ])('rejects %s and credits nothing', async (_label, amountIsk) => {
    const adv = await createAdvertiser({
      ownerEmail: mallory.email,
      companyName: 'Auglýsandi ehf.',
      kennitala: '1234567890',
      vatNumber: '12345',
    });

    const res = await app.request('/v1/advertisers/me/wallet/topup', {
      method: 'POST',
      headers: as(mallory),
      body: JSON.stringify({ amountIsk }),
    });
    expect(res.status).toBe(400);

    const ledger = await db.collection(COLLECTIONS.ledger).where('party.id', '==', adv.id).get();
    expect(ledger.size).toBe(0);
  });

  it('accepts a whole amount inside the bounds', async () => {
    await createAdvertiser({
      ownerEmail: mallory.email,
      companyName: 'Auglýsandi ehf.',
      kennitala: '1234567890',
      vatNumber: '12345',
    });

    const res = await app.request('/v1/advertisers/me/wallet/topup', {
      method: 'POST',
      headers: as(mallory),
      body: JSON.stringify({ amountIsk: 2000 }),
    });
    expect(res.status).toBe(201);
  });
});

describe('POST /v1/publishers/analyze-domain', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    '127.0.0.1',
    '169.254.169.254',
    'localhost',
    'localhost:6379',
    'example.is:8080',
    'user:pass@example.is',
    'https://user@example.is/',
    '[::1]',
    'ekki lén',
    '',
  ])('rejects %s without fetching anything', async (domain) => {
    const res = await app.request('/v1/publishers/analyze-domain', {
      method: 'POST',
      headers: as(mallory),
      body: JSON.stringify({ domain }),
    });
    expect(res.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('caps calls per account per day and stops before any fetch', async () => {
    redisState.configured = true;
    const call = () =>
      app.request('/v1/publishers/analyze-domain', {
        method: 'POST',
        headers: as(mallory),
        body: JSON.stringify({ domain: 'uppskriftir.is' }),
      });

    for (let i = 0; i < 20; i++) {
      expect((await call()).status).toBe(200);
    }
    expect((await call()).status).toBe(429);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a malformed domain does not spend the daily allowance', async () => {
    redisState.configured = true;
    for (let i = 0; i < 25; i++) {
      const res = await app.request('/v1/publishers/analyze-domain', {
        method: 'POST',
        headers: as(mallory),
        body: JSON.stringify({ domain: 'localhost:6379' }),
      });
      expect(res.status).toBe(400);
    }
    expect(redisState.counters.size).toBe(0);
  });

  it('never fetches a public-looking hostname that resolves to a private address', async () => {
    dnsState.address = '169.254.169.254';
    const res = await app.request('/v1/publishers/analyze-domain', {
      method: 'POST',
      headers: as(mallory),
      body: JSON.stringify({ domain: 'rebind.example.is' }),
    });
    // Classified from the name alone; the server made no request.
    expect(res.status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a redirect from a public host into a private one', async () => {
    dnsState.address = '93.184.216.34';
    vi.mocked(fetch).mockResolvedValueOnce({
      status: 302,
      ok: false,
      headers: new Headers({ location: 'https://127.0.0.1/admin' }),
    } as any);
    const res = await app.request('/v1/publishers/analyze-domain', {
      method: 'POST',
      headers: as(mallory),
      body: JSON.stringify({ domain: 'redirector.example.is' }),
    });
    expect(res.status).toBe(200);
    // Exactly the first, public request; the redirect target was never requested.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toBe('https://redirector.example.is/');
  });

  it('reduces what the onboarding forms send to the bare host', () => {
    expect(normalizeDomainInput('https://www.Example.is/vorur/sumar?utm=x')).toBe('example.is');
    expect(normalizeDomainInput('example.is?utm=x')).toBe('example.is');
    expect(normalizeDomainInput('þjóðleikhúsið.is')).toMatch(/^xn--.+\.is$/);
    expect(normalizeDomainInput('example.is:8080')).toBeNull();
    expect(normalizeDomainInput('10.0.0.1')).toBeNull();
  });

  it('classifies through the injected fetcher over https only', async () => {
    const urls: string[] = [];
    const result = await scrapeAndClassifyDomain('https://www.Uppskriftir.is/', async (url) => {
      urls.push(url);
      return '<html><head><title>Uppskriftir og matur</title></head></html>';
    });
    expect(urls).toEqual(['https://uppskriftir.is']);
    expect(result.categories).toContain('matur');
  });

  it('falls back to classifying the name when the site cannot be fetched', async () => {
    const result = await scrapeAndClassifyDomain('uppskriftir.is', async () => {
      throw new Error('blocked');
    });
    expect(result.categories.length).toBeGreaterThan(0);
  });
});

describe('GET /v1/advertisers/me/ai-tips has a daily cap', () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = 'test-key-not-real';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ tips: ['AI-ráð'] }) }] } }],
        }),
      })),
    );
  });
  afterEach(() => {
    delete process.env.GEMINI_API_KEY;
    vi.unstubAllGlobals();
  });

  it('stops calling the model after 20 requests and serves rule-based tips instead', async () => {
    redisState.configured = true;
    await createAdvertiser({
      ownerEmail: mallory.email,
      companyName: 'Auglýsandi ehf.',
      kennitala: '1234567890',
      vatNumber: '12345',
    });

    for (let i = 0; i < 20; i++) {
      const res = await app.request('/v1/advertisers/me/ai-tips', { headers: as(mallory) });
      expect(res.status).toBe(200);
    }
    expect(fetch).toHaveBeenCalledTimes(20);

    const res = await app.request('/v1/advertisers/me/ai-tips', { headers: as(mallory) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tips: string[] };
    expect(body.tips.length).toBeGreaterThan(0);
    expect(body.tips).not.toContain('AI-ráð');
    expect(fetch).toHaveBeenCalledTimes(20);
  });
});

describe('isCronAuthorized', () => {
  const original = process.env.CRON_SECRET;
  afterEach(() => {
    if (original === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = original;
  });

  it('refuses everything when CRON_SECRET is unset, including "Bearer undefined"', () => {
    delete process.env.CRON_SECRET;
    expect(isCronAuthorized('Bearer undefined')).toBe(false);
    expect(isCronAuthorized('Bearer ')).toBe(false);
    expect(isCronAuthorized(null)).toBe(false);
  });

  it('refuses everything when CRON_SECRET is empty or blank', () => {
    process.env.CRON_SECRET = '';
    expect(isCronAuthorized('Bearer ')).toBe(false);
    process.env.CRON_SECRET = '   ';
    expect(isCronAuthorized('Bearer    ')).toBe(false);
  });

  it('accepts only the exact bearer value', () => {
    process.env.CRON_SECRET = 'rett-leyndarmal';
    expect(isCronAuthorized('Bearer rett-leyndarmal')).toBe(true);
    expect(isCronAuthorized('Bearer rangt')).toBe(false);
    expect(isCronAuthorized('rett-leyndarmal')).toBe(false);
    expect(isCronAuthorized('Bearer rett-leyndarmal ')).toBe(false);
    expect(isCronAuthorized(undefined)).toBe(false);
  });
});

describe('cron entrypoints (api/cron-*.js)', () => {
  // The entrypoints are committed, untypechecked JS, so the only way to pin
  // that each one goes through the fail-closed gate is to read its source.
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../api');
  const files = readdirSync(dir).filter((f) => f.startsWith('cron-') && f.endsWith('.js'));

  it('finds the six cron entrypoints', () => {
    expect(files.length).toBe(6);
  });

  it.each(files)('%s is gated by isCronAuthorized before doing anything', (file) => {
    const src = readFileSync(resolve(dir, file), 'utf8')
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(src).toMatch(
      /if \(!isCronAuthorized\(req\.headers\.get\('Authorization'\)\)\) \{\s*return new Response\('forbidden', \{ status: 403 \}\);/,
    );
    expect(src).not.toContain('process.env.CRON_SECRET');
    const gate = src.indexOf('isCronAuthorized(req');
    const firstAwait = src.indexOf('await ');
    expect(gate).toBeGreaterThan(-1);
    expect(firstAwait === -1 || gate < firstAwait).toBe(true);
  });
});

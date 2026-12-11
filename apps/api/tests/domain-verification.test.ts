import { vi, describe, it, expect, beforeEach } from 'vitest';
import { app } from '../src/index';
import { auth, db } from '../src/lib/firebase';
import { clearFirestoreEmulator } from './helpers/emulator';
import { COLLECTIONS, publisherConverter } from '@ada/shared/firestore';
import { isDomainVerified } from '@ada/shared';
import { createPublisher, getPublisherById, updatePublisher } from '../src/services/publishers';
import { createSlot } from '../src/services/slots';
import {
  verifyPublisherDomain,
  htmlHasVerificationMeta,
  htmlHasSlotEmbed,
  VERIFICATION_FILE_PATH,
} from '../src/services/domain-verification';
import { __resetHourlyRateLimitMemory } from '../src/lib/rate-limit';

import type * as firebaseModule from '../src/lib/firebase';

// Domain verification (2026-12): registering a domain is a claim, not proof.
// These pin that a new publisher starts unproven, that only something served
// BY the domain proves it, and that the proof cannot be carried to another
// domain or set from a request body.

// Every hostname "resolves" to whatever the test sets here, so the route's
// real (SSRF-guarded) fetch can be exercised without DNS or network.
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

const redisState = {
  configured: false,
  counters: new Map<string, number>(),
  sets: [] as Array<[string, any]>,
};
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
    set: async (key: string, value: unknown) => {
      redisState.sets.push([key, value]);
      return 'OK';
    },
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
const owner = { uid: 'u-owner', email: 'eigandi@example.is', email_verified: true };
const other = { uid: 'u-other', email: 'annar@example.is', email_verified: true };

function as(user: { uid: string; email: string; email_verified: boolean }) {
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

/** A site: URL → body. Anything not listed is unreachable. */
function site(pages: Record<string, string>) {
  const calls: string[] = [];
  const fetcher = async (url: string) => {
    calls.push(url);
    if (url in pages) return pages[url]!;
    throw new Error('unreachable');
  };
  return { fetcher, calls };
}

beforeEach(async () => {
  await clearFirestoreEmulator();
  vi.resetAllMocks();
  redisState.configured = false;
  redisState.counters.clear();
  redisState.sets = [];
  dnsState.address = '10.0.0.5';
  __resetHourlyRateLimitMemory();
});

describe('a new publisher starts unverified', () => {
  it('is created pending, with its own random token', async () => {
    const a = await makePublisher(owner.email, 'a-vefur.is');
    const b = await makePublisher(other.email, 'b-vefur.is');

    expect(a.domainVerification?.status).toBe('pending');
    expect(a.domainVerification?.token).toMatch(/^birtingur-[0-9a-f]{32}$/);
    expect(a.domainVerification?.token).not.toBe(b.domainVerification?.token);
    expect(isDomainVerified(a)).toBe(false);

    const stored = await getPublisherById(a.id);
    expect(stored?.domainVerification).toEqual(a.domainVerification);
  });

  it('a publisher stored before verification existed counts as verified', async () => {
    const created = await makePublisher(owner.email, 'gamall-vefur.is');
    const { domainVerification: _dropped, ...legacy } = created;
    await db
      .collection(COLLECTIONS.publishers)
      .doc(created.id)
      .withConverter(publisherConverter)
      .set(legacy as typeof created);

    const stored = await getPublisherById(created.id);
    expect(stored?.domainVerification).toBeUndefined();
    expect(isDomainVerified(stored!)).toBe(true);

    // And asking to verify it fetches nothing and changes nothing.
    const { fetcher, calls } = site({});
    const result = await verifyPublisherDomain(created.id, fetcher);
    expect(result.verified).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('verifyPublisherDomain accepts only proof served by the domain', () => {
  it('fails when the site carries nothing, and says when it was unreachable', async () => {
    const pub = await makePublisher(owner.email, 'tomur-vefur.is');

    const blank = site({ 'https://tomur-vefur.is': '<html><head></head><body>Hæ</body></html>' });
    const r1 = await verifyPublisherDomain(pub.id, blank.fetcher);
    expect(r1.verified).toBe(false);
    expect(r1.unreachable).toBe(false);

    const down = site({});
    const r2 = await verifyPublisherDomain(pub.id, down.fetcher);
    expect(r2.verified).toBe(false);
    expect(r2.unreachable).toBe(true);

    expect((await getPublisherById(pub.id))?.domainVerification?.status).toBe('pending');
  });

  it('only ever requests the registered host over https', async () => {
    const pub = await makePublisher(owner.email, 'einn-vefur.is');
    const { fetcher, calls } = site({});
    await verifyPublisherDomain(pub.id, fetcher);
    expect(calls).toEqual([
      `https://einn-vefur.is${VERIFICATION_FILE_PATH}`,
      'https://einn-vefur.is',
    ]);
  });

  it('verifies by the well-known file when its whole body is the token', async () => {
    const pub = await makePublisher(owner.email, 'skra-vefur.is');
    const token = pub.domainVerification!.token;

    // A page that merely CONTAINS the token (a soft-404 echoing the URL, a
    // search page) is not the file.
    const echo = site({
      [`https://skra-vefur.is${VERIFICATION_FILE_PATH}`]: `<html>Fann ekki ${token}</html>`,
    });
    expect((await verifyPublisherDomain(pub.id, echo.fetcher)).verified).toBe(false);

    const real = site({ [`https://skra-vefur.is${VERIFICATION_FILE_PATH}`]: `${token}\n` });
    const result = await verifyPublisherDomain(pub.id, real.fetcher);
    expect(result.verified).toBe(true);
    expect(result.method).toBe('file');

    const stored = await getPublisherById(pub.id);
    expect(stored?.domainVerification).toMatchObject({ status: 'verified', method: 'file', token });
    expect(stored?.domainVerification?.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(isDomainVerified(stored!)).toBe(true);
  });

  it('verifies by the meta tag on the front page', async () => {
    const pub = await makePublisher(owner.email, 'meta-vefur.is');
    const token = pub.domainVerification!.token;
    const { fetcher } = site({
      'https://meta-vefur.is': `<html><head><meta content="${token}" name="birtingur-site-verification" /></head></html>`,
    });
    const result = await verifyPublisherDomain(pub.id, fetcher);
    expect(result.verified).toBe(true);
    expect(result.method).toBe('meta');
  });

  it('does not accept another publisher’s token', async () => {
    const mine = await makePublisher(owner.email, 'minn-vefur.is');
    const theirs = await makePublisher(other.email, 'theirra-vefur.is');
    const { fetcher } = site({
      'https://minn-vefur.is': `<meta name="birtingur-site-verification" content="${theirs.domainVerification!.token}">`,
      [`https://minn-vefur.is${VERIFICATION_FILE_PATH}`]: theirs.domainVerification!.token,
    });
    expect((await verifyPublisherDomain(mine.id, fetcher)).verified).toBe(false);
  });

  it('verifies when one of the publisher’s OWN slots is embedded on the front page', async () => {
    const mine = await makePublisher(owner.email, 'plass-vefur.is');
    const theirs = await makePublisher(other.email, 'annar-vefur.is');
    const mySlot = await createSlot({
      publisherId: mine.id,
      name: 'Hliðarstika',
      sizes: [{ width: 300, height: 250 }],
      placement: { pageMatcher: '/*', position: 'sidebar' },
    });
    const theirSlot = await createSlot({
      publisherId: theirs.id,
      name: 'Hliðarstika',
      sizes: [{ width: 300, height: 250 }],
      placement: { pageMatcher: '/*', position: 'sidebar' },
    });

    // Someone else's slot on my front page proves nothing about me…
    const foreign = site({
      'https://plass-vefur.is': `<div data-adplatform-slot="${theirSlot.id}"></div>`,
    });
    expect((await verifyPublisherDomain(mine.id, foreign.fetcher)).verified).toBe(false);

    // …and a slot id that is only mentioned in text is not an embed.
    const mention = site({ 'https://plass-vefur.is': `<p>Plássið mitt er ${mySlot.id}</p>` });
    expect((await verifyPublisherDomain(mine.id, mention.fetcher)).verified).toBe(false);

    const embedded = site({
      'https://plass-vefur.is': `<div data-adplatform-slot="${mySlot.id}" data-width="300"></div>`,
    });
    const result = await verifyPublisherDomain(mine.id, embedded.fetcher);
    expect(result.verified).toBe(true);
    expect(result.method).toBe('embed');
  });

  it('refreshes the slot caches on success so serving starts at once', async () => {
    redisState.configured = true;
    const pub = await makePublisher(owner.email, 'skyndi-vefur.is');
    const slot = await createSlot({
      publisherId: pub.id,
      name: 'Borði',
      sizes: [{ width: 300, height: 250 }],
      placement: { pageMatcher: '/*', position: 'sidebar' },
    });
    redisState.sets = [];
    const { fetcher } = site({
      'https://skyndi-vefur.is': `<div data-adplatform-slot="${slot.id}"></div>`,
    });
    await verifyPublisherDomain(pub.id, fetcher);
    expect(redisState.sets.some(([key]) => key === `slot:${slot.id}`)).toBe(true);
  });
});

describe('the verification cannot be set or carried by the publisher', () => {
  it('PATCH /me ignores domainVerification in the body', async () => {
    const pub = await makePublisher(owner.email, 'svindl-vefur.is');
    const res = await app.request('/v1/publishers/me', {
      method: 'PATCH',
      headers: as(owner),
      body: JSON.stringify({
        displayName: 'Nýtt nafn',
        domainVerification: { status: 'verified', token: pub.domainVerification!.token },
      }),
    });
    expect(res.status).toBe(200);
    const stored = await getPublisherById(pub.id);
    expect(stored?.displayName).toBe('Nýtt nafn');
    expect(stored?.domainVerification).toEqual(pub.domainVerification);
  });

  it('changing the domain starts over with a new token', async () => {
    const pub = await makePublisher(owner.email, 'fyrri-vefur.is');
    const token = pub.domainVerification!.token;
    const { fetcher } = site({ [`https://fyrri-vefur.is${VERIFICATION_FILE_PATH}`]: token });
    await verifyPublisherDomain(pub.id, fetcher);

    // Same site with a leading www: still the same proof.
    const www = await updatePublisher(pub.id, { domain: 'www.fyrri-vefur.is' });
    expect(www.domainVerification?.status).toBe('verified');

    const moved = await updatePublisher(pub.id, { domain: 'storvefur.is' });
    expect(moved.domainVerification?.status).toBe('pending');
    expect(moved.domainVerification?.token).not.toBe(token);
    expect(moved.domainVerification?.verifiedAt).toBeUndefined();
    expect(isDomainVerified(moved)).toBe(false);
  });

  it('changing the domain also un-verifies a publisher that predates verification', async () => {
    const created = await makePublisher(owner.email, 'eldri-vefur.is');
    const { domainVerification: _dropped, ...legacy } = created;
    await db
      .collection(COLLECTIONS.publishers)
      .doc(created.id)
      .withConverter(publisherConverter)
      .set(legacy as typeof created);

    const same = await updatePublisher(created.id, { displayName: 'Sama lén' });
    expect(same.domainVerification).toBeUndefined();

    const moved = await updatePublisher(created.id, { domain: 'annad-len.is' });
    expect(moved.domainVerification?.status).toBe('pending');
  });
});

describe('POST /v1/publishers/me/verify-domain', () => {
  it('requires sign-in and a publisher profile', async () => {
    const anon = await app.request('/v1/publishers/me/verify-domain', { method: 'POST' });
    expect(anon.status).toBe(401);

    const none = await app.request('/v1/publishers/me/verify-domain', {
      method: 'POST',
      headers: as(owner),
      body: '{}',
    });
    expect(none.status).toBe(404);
  });

  it('refuses a publisherId the caller does not own', async () => {
    await makePublisher(owner.email, 'minn-eigin.is');
    const theirs = await makePublisher(other.email, 'theirra-eigin.is');
    const res = await app.request('/v1/publishers/me/verify-domain', {
      method: 'POST',
      headers: as(owner),
      body: JSON.stringify({ publisherId: theirs.id }),
    });
    expect(res.status).toBe(403);
  });

  it('goes through the SSRF guard: a domain resolving to a private address is not fetched', async () => {
    const pub = await makePublisher(owner.email, 'innra-net.is');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    dnsState.address = '169.254.169.254';

    const res = await app.request('/v1/publishers/me/verify-domain', {
      method: 'POST',
      headers: as(owner),
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { verified: boolean; unreachable: boolean };
    expect(body.verified).toBe(false);
    expect(body.unreachable).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await getPublisherById(pub.id))?.domainVerification?.status).toBe('pending');
    fetchSpy.mockRestore();
  });

  it('is capped per caller per day, before any fetch', async () => {
    redisState.configured = true;
    await makePublisher(owner.email, 'thak-vefur.is');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    dnsState.address = '10.0.0.5';

    let last = 0;
    for (let i = 0; i < 31; i++) {
      const res = await app.request('/v1/publishers/me/verify-domain', {
        method: 'POST',
        headers: as(owner),
        body: '{}',
      });
      last = res.status;
      if (i < 30) expect(res.status).toBe(200);
    }
    expect(last).toBe(429);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('markup matchers', () => {
  const token = 'birtingur-0123456789abcdef0123456789abcdef';

  it('finds the meta tag in either attribute order and quoting', () => {
    expect(
      htmlHasVerificationMeta(
        `<meta name="birtingur-site-verification" content="${token}">`,
        token,
      ),
    ).toBe(true);
    expect(
      htmlHasVerificationMeta(
        `<META content='${token}' NAME='birtingur-site-verification'/>`,
        token,
      ),
    ).toBe(true);
  });

  it('rejects a different token, a different meta name, and escaped markup', () => {
    expect(
      htmlHasVerificationMeta(
        `<meta name="birtingur-site-verification" content="${token}x">`,
        token,
      ),
    ).toBe(false);
    expect(
      htmlHasVerificationMeta(
        `<meta name="birtingur-site-verification-old" content="${token}">`,
        token,
      ),
    ).toBe(false);
    expect(htmlHasVerificationMeta(`<meta name="description" content="${token}">`, token)).toBe(
      false,
    );
    expect(
      htmlHasVerificationMeta(
        `&lt;meta name="birtingur-site-verification" content="${token}"&gt;`,
        token,
      ),
    ).toBe(false);
  });

  it('matches a slot embed only on the exact id', () => {
    expect(htmlHasSlotEmbed('<div data-adplatform-slot="slot_abc"></div>', ['slot_abc'])).toBe(
      true,
    );
    expect(htmlHasSlotEmbed('<div data-adplatform-slot="slot_abcd"></div>', ['slot_abc'])).toBe(
      false,
    );
    expect(htmlHasSlotEmbed('<div data-adplatform-slot="slot_abc"></div>', [])).toBe(false);
  });
});

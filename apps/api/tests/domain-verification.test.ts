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

/** Rewrites the doc the way pre-verification code would: without the field. */
async function storeWithoutVerification(
  created: Awaited<ReturnType<typeof makePublisher>>,
  createdAt: Date,
) {
  const { domainVerification: _dropped, ...rest } = created;
  await db
    .collection(COLLECTIONS.publishers)
    .doc(created.id)
    .withConverter(publisherConverter)
    .set({ ...rest, createdAt } as typeof created);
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
    await storeWithoutVerification(created, new Date('2026-06-01T00:00:00Z'));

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

describe('losing the field does not verify a publisher', () => {
  // Code that predates the field (an old deployment, a script) rewrites the
  // document without it. For a publisher created after the cutoff that must
  // read as unverified, never as grandfathered.
  it('a post-cutoff publisher without the field is unverified and is issued a new token', async () => {
    const created = await makePublisher(owner.email, 'tyndur-koda.is');
    await storeWithoutVerification(created, new Date('2027-01-15T00:00:00Z'));

    const stored = await getPublisherById(created.id);
    expect(isDomainVerified(stored!)).toBe(false);

    const { fetcher, calls } = site({
      [`https://tyndur-koda.is${VERIFICATION_FILE_PATH}`]: created.domainVerification!.token,
    });
    const first = await verifyPublisherDomain(created.id, fetcher);
    expect(first.verified).toBe(false);
    expect(calls).toEqual([]);
    const issued = first.publisher.domainVerification;
    expect(issued?.status).toBe('pending');
    expect(issued?.token).not.toBe(created.domainVerification!.token);

    // The old token on the site no longer proves anything.
    expect((await verifyPublisherDomain(created.id, fetcher)).verified).toBe(false);
  });

  it('a profile save also issues the token', async () => {
    const created = await makePublisher(owner.email, 'vistun-koda.is');
    await storeWithoutVerification(created, new Date('2027-01-15T00:00:00Z'));
    const saved = await updatePublisher(created.id, { displayName: 'Nýtt' });
    expect(saved.domainVerification?.status).toBe('pending');
  });
});

describe('an unproven claim does not lock the domain', () => {
  it('lets another account register a domain that is only claimed, not one that is verified', async () => {
    const squatter = await makePublisher(other.email, 'eftirsott.is');

    const claimed = await app.request('/v1/publishers', {
      method: 'POST',
      headers: as(owner),
      body: JSON.stringify({
        domain: 'eftirsott.is',
        displayName: 'Rétti eigandinn',
        categories: ['matur'],
      }),
    });
    expect(claimed.status).toBe(201);
    const mine = (await claimed.json()) as { id: string; domainVerification: { token: string } };

    // The real owner proves it; the squatter cannot.
    const { fetcher } = site({
      [`https://eftirsott.is${VERIFICATION_FILE_PATH}`]: mine.domainVerification.token,
    });
    expect((await verifyPublisherDomain(mine.id, fetcher)).verified).toBe(true);
    expect((await verifyPublisherDomain(squatter.id, fetcher)).verified).toBe(false);

    // Now the domain is held: a third claim, with or without www, is refused.
    for (const domain of ['eftirsott.is', 'www.eftirsott.is']) {
      const third = await app.request('/v1/publishers', {
        method: 'POST',
        headers: as({ uid: 'u-third', email: 'thridji@example.is', email_verified: true }),
        body: JSON.stringify({ domain, displayName: 'Þriðji', categories: ['matur'] }),
      });
      expect(third.status).toBe(409);
    }
  });

  it('does not make a second holder when the site carries a second proof', async () => {
    const first = await makePublisher(owner.email, 'tveir-um-len.is');
    const second = await makePublisher(other.email, 'tveir-um-len.is');
    const { fetcher } = site({
      [`https://tveir-um-len.is${VERIFICATION_FILE_PATH}`]: first.domainVerification!.token,
      'https://tveir-um-len.is': `<head><meta name="birtingur-site-verification" content="${second.domainVerification!.token}"></head>`,
    });
    expect((await verifyPublisherDomain(first.id, fetcher)).verified).toBe(true);
    await expect(verifyPublisherDomain(second.id, fetcher)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect((await getPublisherById(second.id))?.domainVerification?.status).toBe('pending');
  });

  it('refuses the same account registering one domain twice', async () => {
    await makePublisher(owner.email, 'tvisvar.is');
    const again = await app.request('/v1/publishers', {
      method: 'POST',
      headers: as(owner),
      body: JSON.stringify({
        domain: 'www.tvisvar.is',
        displayName: 'Aftur',
        categories: ['matur'],
      }),
    });
    expect(again.status).toBe(409);
  });

  it('refuses moving onto a verified domain by editing the profile', async () => {
    const holder = await makePublisher(other.email, 'haldid.is');
    const { fetcher } = site({
      [`https://haldid.is${VERIFICATION_FILE_PATH}`]: holder.domainVerification!.token,
    });
    await verifyPublisherDomain(holder.id, fetcher);

    const mine = await makePublisher(owner.email, 'mitt-eigid.is');
    await expect(updatePublisher(mine.id, { domain: 'www.haldid.is' })).rejects.toMatchObject({
      statusCode: 409,
    });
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

  it('only ever requests the registered host, and its www twin when it does not answer', async () => {
    const pub = await makePublisher(owner.email, 'einn-vefur.is');
    const down = site({});
    await verifyPublisherDomain(pub.id, down.fetcher);
    expect(down.calls.sort()).toEqual(
      [
        `https://einn-vefur.is${VERIFICATION_FILE_PATH}`,
        'https://einn-vefur.is',
        `https://www.einn-vefur.is${VERIFICATION_FILE_PATH}`,
        'https://www.einn-vefur.is',
      ].sort(),
    );

    const up = site({ 'https://einn-vefur.is': '<html></html>' });
    await verifyPublisherDomain(pub.id, up.fetcher);
    expect(up.calls.every((url) => url.startsWith('https://einn-vefur.is'))).toBe(true);
  });

  it('finds the proof on the www twin when the bare domain does not answer', async () => {
    const pub = await makePublisher(owner.email, 'tvibura-vefur.is');
    const { fetcher } = site({
      [`https://www.tvibura-vefur.is${VERIFICATION_FILE_PATH}`]: pub.domainVerification!.token,
    });
    const result = await verifyPublisherDomain(pub.id, fetcher);
    expect(result.verified).toBe(true);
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
    await storeWithoutVerification(created, new Date('2026-06-01T00:00:00Z'));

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

  it('is capped per publisher per day, and a capped call fetches nothing', async () => {
    redisState.configured = true;
    await makePublisher(owner.email, 'thak-vefur.is');
    // A public address, so the SSRF guard lets the fetch through and the
    // only thing that can stop it is the cap.
    dnsState.address = '93.184.216.34';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('<html></html>', { status: 200 }));

    for (let i = 0; i < 30; i++) {
      const res = await app.request('/v1/publishers/me/verify-domain', {
        method: 'POST',
        headers: as(owner),
        body: '{}',
      });
      expect(res.status).toBe(200);
    }
    expect(fetchSpy).toHaveBeenCalled();
    fetchSpy.mockClear();

    const capped = await app.request('/v1/publishers/me/verify-domain', {
      method: 'POST',
      // A different credential for the same account does not get a new allowance.
      headers: as({ ...owner, uid: 'u-owner-second-device' }),
      body: '{}',
    });
    expect(capped.status).toBe(429);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('verifies the site named by publisherId, not the first one', async () => {
    const first = await makePublisher(owner.email, 'fyrsti-vefur.is');
    const second = await makePublisher(owner.email, 'annar-vefur-minn.is');
    dnsState.address = '93.184.216.34';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      return url === `https://annar-vefur-minn.is${VERIFICATION_FILE_PATH}`
        ? new Response(second.domainVerification!.token, { status: 200 })
        : new Response('not found', { status: 404 });
    });

    const res = await app.request('/v1/publishers/me/verify-domain', {
      method: 'POST',
      headers: as(owner),
      body: JSON.stringify({ publisherId: second.id }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { verified: boolean }).verified).toBe(true);
    expect((await getPublisherById(second.id))?.domainVerification?.status).toBe('verified');
    expect((await getPublisherById(first.id))?.domainVerification?.status).toBe('pending');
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

  it('accepts unquoted attribute values, as minifiers emit them', () => {
    expect(
      htmlHasVerificationMeta(`<meta name=birtingur-site-verification content=${token}>`, token),
    ).toBe(true);
    expect(htmlHasSlotEmbed('<div data-adplatform-slot=slot_abc></div>', ['slot_abc'])).toBe(true);
  });

  it('ignores text that only looks like markup', () => {
    const meta = `<meta name="birtingur-site-verification" content="${token}">`;
    const embed = `<div data-adplatform-slot='slot_abc'></div>`;
    const disguises = (inner: string) => [
      `<p>hi ${inner.replace(/^<\w+ /, '').replace(/>.*$/, '')}</p>`, // bare attribute text
      `<!-- ${inner} -->`,
      `<script type="application/json">{"q":"${inner.replace(/"/g, "'")}"}</script>`,
      `<script>var s = '${inner.replace(/'/g, '"')}';</script>`,
      `<textarea>${inner}</textarea>`,
      `<noscript>${inner}</noscript>`,
      `<a title="${inner.replace(/"/g, "'")}">x</a>`,
      `<a title='${inner.replace(/'/g, '"')}'>x</a>`,
    ];
    for (const html of disguises(meta)) {
      expect(htmlHasVerificationMeta(html, token), html).toBe(false);
    }
    for (const html of disguises(embed)) {
      expect(htmlHasSlotEmbed(html, ['slot_abc']), html).toBe(false);
    }
  });

  it('does not accept a meta tag in the body', () => {
    const meta = `<meta name="birtingur-site-verification" content="${token}">`;
    expect(htmlHasVerificationMeta(`<html><head>${meta}</head><body></body></html>`, token)).toBe(
      true,
    );
    expect(htmlHasVerificationMeta(`<html><head></head><body>${meta}</body></html>`, token)).toBe(
      false,
    );
  });

  it('is not fooled by markup-looking text inside an attribute value', () => {
    // Each of these is ONE inert element in a browser. A scanner that strips
    // comments or raw-text elements before tokenizing loses its place inside
    // the quoted value and reads the rest as a tag.
    const slot = 'slot_abc';
    const embeds = [
      `<input name="q" value="<div data-adplatform-slot=${slot}><xmp>"><p>x</p>`,
      `<img alt="<div data-adplatform-slot=${slot}><!--"><p>x</p>`,
      `<a title="<div data-adplatform-slot=${slot}><title>" href="/">x</a>`,
      `<svg:image title="<b data-adplatform-slot=${slot}>"></svg:image>`,
      `<my_el title="<b data-adplatform-slot=${slot}>"></my_el>`,
      `<a href=/s?q==data-adplatform-slot=${slot}>x</a>`,
      `<a title=foo\u00a0data-adplatform-slot=${slot}>x</a>`,
      `<noembed><div data-adplatform-slot="${slot}"></div></noembed>`,
      `<div data-adplatform-slot="${slot}"`, // tag never closed
    ];
    for (const html of embeds) expect(htmlHasSlotEmbed(html, [slot]), html).toBe(false);

    expect(
      htmlHasVerificationMeta(
        `<head><meta property="og:description" content="<meta name=birtingur-site-verification content=${token}><xmp>"></head>`,
        token,
      ),
    ).toBe(false);
  });

  it('still finds a real embed after awkward but legitimate markup', () => {
    const embed = '<div data-adplatform-slot="slot_abc"></div>';
    const pages = [
      `<script>var s="<!--";</script>${embed}`,
      `<title-bar>x</title-bar>${embed}`,
      `<svg><title/></svg>${embed}`,
      `<style>a > b { color: red }</style>${embed}`,
      `<p>1 < 2 and 3 > 2</p>${embed}`,
      `<DIV\n  class="a"\n  DATA-ADPLATFORM-SLOT='slot_abc'\n/>`,
      `<a title="a > b">x</a>${embed}`,
    ];
    for (const html of pages) expect(htmlHasSlotEmbed(html, ['slot_abc']), html).toBe(true);
  });

  it('reads a hostile half-megabyte page in linear time', () => {
    const hostile = [
      '<a ' + ' '.repeat(500_000),
      ('<a' + ' '.repeat(30_000)).repeat(17),
      '<a\n'.repeat(170_000),
      '<!--'.repeat(125_000),
      '<script'.repeat(70_000),
      '<a "'.repeat(125_000),
      '<'.repeat(500_000),
      `<a x="'" y='"' `.repeat(35_000),
    ];
    const started = Date.now();
    for (const html of hostile) {
      htmlHasSlotEmbed(html, ['slot_abc']);
      htmlHasVerificationMeta(html, token);
    }
    // The regex version needed minutes for the first of these alone.
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('is not thrown off by characters whose lower-case form is longer', () => {
    // 'İ'.toLowerCase() is two code units. Folding the whole page with it
    // shifted every later index: `<script>` stopped being recognised and its
    // content was read as markup (first page), and real proof after an 'İ'
    // was missed (second page).
    const hostile =
      '<!doctype html><html><head><title>Spjall</title></head><body><li>Nýjast frá: İ</li>' +
      '<script>window.__STATE__={"latest":"' +
      'İ'.repeat(23) +
      'data-adplatform-slot <a xxxxxxxxxxxxxxxxxxxx=slot_abc>"};</script></body></html>';
    expect(htmlHasSlotEmbed(hostile, ['slot_abc'])).toBe(false);

    const honest =
      `<html><head><title>İstanbul matarblogg</title><meta name="birtingur-site-verification" content="${token}"></head>` +
      '<body><p>İ</p><div data-adplatform-slot="slot_abc"></div></body></html>';
    expect(htmlHasVerificationMeta(honest, token)).toBe(true);
    expect(htmlHasSlotEmbed(honest, ['slot_abc'])).toBe(true);
  });

  it('ends script content only at a real end tag', () => {
    expect(
      htmlHasSlotEmbed(
        '<body><script>var q="</scripty><div data-adplatform-slot=slot_abc>";</script></body>',
        ['slot_abc'],
      ),
    ).toBe(false);
    expect(
      htmlHasSlotEmbed('<script>var a=1;</SCRIPT ><div data-adplatform-slot="slot_abc"></div>', [
        'slot_abc',
      ]),
    ).toBe(true);
  });

  it('parses <template> content as markup, like a browser', () => {
    for (const html of [
      '<body><template><a title="</template><div data-adplatform-slot=slot_abc>"></a></template>',
      '<body><template><script>var s={"q":"</template><div data-adplatform-slot=slot_abc>"}</script></template>',
    ]) {
      expect(htmlHasSlotEmbed(html, ['slot_abc']), html).toBe(false);
    }
  });

  it('treats <!--> as a complete comment', () => {
    expect(
      htmlHasVerificationMeta(
        `<head><!--><meta name="birtingur-site-verification" content="${token}"></head><body>`,
        token,
      ),
    ).toBe(true);
    expect(
      htmlHasVerificationMeta(
        `<head><!-- <meta name="birtingur-site-verification" content="${token}"> --></head>`,
        token,
      ),
    ).toBe(false);
  });
});

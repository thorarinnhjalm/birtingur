import { db } from '../lib/firebase.js';
import { COLLECTIONS, publisherConverter } from '@ada/shared/firestore';
import { PublisherSchema, isDomainVerified } from '@ada/shared';
import type { Publisher } from '@ada/shared';
import { AppError } from '../lib/errors.js';
import { isRedisConfigured } from '../lib/redis.js';
import { ssrfGuardedFetch } from './ai-creative/ssrf.js';
import { newPendingDomainVerification, refreshPublisherSlotCaches } from './publishers.js';

/**
 * Domain verification: proof that the account which registered a domain
 * controls the site on it.
 *
 * Registration alone proves nothing — anyone can type any domain — and the
 * domain is what advertisers are shown and what a publisher's categories and
 * brand-safety review attach to. So a new publisher starts `pending` and its
 * slots are cached with no campaigns (`lib/push-cache.ts`) until the token
 * issued at registration is found ON the domain, in one of three places:
 *
 *  - `file`:  https://{domain}/.well-known/birtingur-verification.txt whose
 *             whole body is the token
 *  - `meta`:  <meta name="birtingur-site-verification" content="{token}"> on
 *             the front page
 *  - `embed`: one of the publisher's own slots embedded on the front page
 *             (`data-adplatform-slot="{slotId}"`). Slot ids are random and
 *             belong to one publisher, so a site that carries one was edited
 *             by whoever holds this account — no extra step for a publisher
 *             who has already installed a slot.
 *
 * The token is not a secret: it proves something only when served by the
 * domain itself. Publishers created before this existed have no
 * `domainVerification` field and count as verified (`isDomainVerified`).
 *
 * `embed` and `meta` need the element in the HTML the server sends. A slot
 * that a client-side framework renders after load is not in that HTML, which
 * is why the instructions always offer the file as well.
 *
 * Every fetch goes through the SSRF guard (https only, port 443, no private
 * targets, each redirect hop re-validated, size and time capped). A redirect
 * to another host is accepted as proof: only the domain's operator can make
 * its front page or its /.well-known/ path redirect.
 */

export const VERIFICATION_FILE_PATH = '/.well-known/birtingur-verification.txt';
export const VERIFICATION_META_NAME = 'birtingur-site-verification';

/** Fetches a URL's body as text. Injectable so tests need no network. */
export type VerificationFetcher = (url: string) => Promise<string>;

const guardedFetch: VerificationFetcher = async (url) => (await ssrfGuardedFetch(url)).body;

export type DomainVerificationMethod = 'file' | 'meta' | 'embed';

export interface DomainVerificationResult {
  verified: boolean;
  method?: DomainVerificationMethod;
  /** True when neither the front page nor the file could be fetched at all. */
  unreachable: boolean;
  publisher: Publisher;
}

interface StartTag {
  name: string;
  attrs: Map<string, string>;
}

/**
 * The start tags of the page's own markup, with their attributes parsed.
 *
 * Proof has to be an element the site's operator put there, so text that only
 * LOOKS like markup must not count: comments and the raw-text elements
 * (script, style, textarea, …) are dropped first, and attributes are read
 * one by one so a quoted value such as `title="… data-adplatform-slot='x'"`
 * is consumed as that attribute's value rather than matched inside it. A
 * visitor-supplied string shown on a front page (a comment, a search term
 * echoed into inline JSON) therefore proves nothing.
 */
function startTags(html: string): StartTag[] {
  const markup = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(
      /<(script|style|textarea|noscript|template|title|xmp|iframe)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
      ' ',
    );
  const tags: StartTag[] = [];
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+(?:"[^"]*"|'[^']*'|[^<>"'])*)?)>/g;
  const attrRe = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let tag: RegExpExecArray | null;
  while ((tag = tagRe.exec(markup)) !== null) {
    const attrs = new Map<string, string>();
    let attr: RegExpExecArray | null;
    attrRe.lastIndex = 0;
    const source = tag[2] ?? '';
    while ((attr = attrRe.exec(source)) !== null) {
      const name = attr[1]!.toLowerCase();
      // First occurrence wins, as in browsers.
      if (!attrs.has(name)) attrs.set(name, attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    tags.push({ name: tag[1]!.toLowerCase(), attrs });
  }
  return tags;
}

/** Finds the verification <meta> element in the document head. */
export function htmlHasVerificationMeta(html: string, token: string): boolean {
  for (const tag of startTags(html)) {
    // <meta> belongs in <head>; nothing after the body opens is considered.
    if (tag.name === 'body') return false;
    if (
      tag.name === 'meta' &&
      tag.attrs.get('name')?.toLowerCase() === VERIFICATION_META_NAME &&
      tag.attrs.get('content') === token
    ) {
      return true;
    }
  }
  return false;
}

/** Finds an embed container element for one of `slotIds`. */
export function htmlHasSlotEmbed(html: string, slotIds: string[]): boolean {
  if (slotIds.length === 0) return false;
  const wanted = new Set(slotIds);
  return startTags(html).some((tag) => {
    const value = tag.attrs.get('data-adplatform-slot');
    return value !== undefined && wanted.has(value);
  });
}

async function tryFetch(fetcher: VerificationFetcher, url: string): Promise<string | null> {
  try {
    return await fetcher(url);
  } catch {
    // Unreachable, blocked by the SSRF guard, not https, timed out: all the
    // same answer for verification — the proof was not found there.
    return null;
  }
}

/** `x.is` for `www.x.is` and the reverse: the same site in practice. */
function alternateHost(domain: string): string {
  return domain.startsWith('www.') ? domain.slice(4) : `www.${domain}`;
}

async function findProof(
  fetcher: VerificationFetcher,
  host: string,
  token: string,
  loadSlotIds: () => Promise<string[]>,
): Promise<{ method?: DomainVerificationMethod; reachable: boolean }> {
  const origin = `https://${host}`;
  // In parallel: each fetch can take several seconds and this runs inside a
  // request.
  const [fileBody, frontPage] = await Promise.all([
    tryFetch(fetcher, `${origin}${VERIFICATION_FILE_PATH}`),
    tryFetch(fetcher, origin),
  ]);
  const reachable = fileBody !== null || frontPage !== null;
  if (fileBody !== null && fileBody.trim() === token) return { method: 'file', reachable };
  if (frontPage !== null) {
    if (htmlHasVerificationMeta(frontPage, token)) return { method: 'meta', reachable };
    if (htmlHasSlotEmbed(frontPage, await loadSlotIds())) return { method: 'embed', reachable };
  }
  return { reachable };
}

export async function verifyPublisherDomain(
  publisherId: string,
  fetcher: VerificationFetcher = guardedFetch,
): Promise<DomainVerificationResult> {
  const pubRef = db
    .collection(COLLECTIONS.publishers)
    .doc(publisherId)
    .withConverter(publisherConverter);
  const doc = await pubRef.get();
  if (!doc.exists) {
    throw new AppError(404, `Publisher with ID ${publisherId} not found`, 'NOT_FOUND');
  }
  let publisher = doc.data()!;

  if (isDomainVerified(publisher)) {
    return {
      verified: true,
      unreachable: false,
      publisher,
      ...(publisher.domainVerification?.method
        ? { method: publisher.domainVerification.method }
        : {}),
    };
  }

  // Unverified with no token: the field was lost (see isDomainVerified). There
  // is nothing on the site to find yet, so hand out a token and stop here.
  if (!publisher.domainVerification) {
    publisher = await db.runTransaction(async (tx) => {
      const fresh = (await tx.get(pubRef)).data();
      if (!fresh) {
        throw new AppError(404, `Publisher with ID ${publisherId} not found`, 'NOT_FOUND');
      }
      if (fresh.domainVerification) return fresh;
      const updated = PublisherSchema.parse({
        ...fresh,
        domainVerification: newPendingDomainVerification(),
      });
      tx.set(pubRef, updated);
      return updated;
    });
    return { verified: false, unreachable: false, publisher };
  }

  const { token } = publisher.domainVerification;
  const domain = publisher.domain.toLowerCase();

  let slotIds: string[] | null = null;
  const loadSlotIds = async () => {
    if (slotIds === null) {
      const slotsSnap = await db
        .collection(COLLECTIONS.slots)
        .where('publisherId', '==', publisherId)
        .get();
      slotIds = slotsSnap.docs.map((d) => d.id);
    }
    return slotIds;
  };

  let found = await findProof(fetcher, domain, token, loadSlotIds);
  if (!found.method && !found.reachable) {
    // Many sites answer on only one of `x.is` / `www.x.is`. Both belong to
    // whoever controls the registered domain, so either may carry the proof.
    found = await findProof(fetcher, alternateHost(domain), token, loadSlotIds);
  }

  if (!found.method) {
    return { verified: false, unreachable: !found.reachable, publisher };
  }

  // Re-read inside a transaction: the domain may have been changed (new
  // token) while the site was being fetched, and that proof would then be for
  // the wrong domain.
  const verifiedMethod = found.method;
  publisher = await db.runTransaction(async (tx) => {
    const fresh = (await tx.get(pubRef)).data();
    if (!fresh) {
      throw new AppError(404, `Publisher with ID ${publisherId} not found`, 'NOT_FOUND');
    }
    if (fresh.domain.toLowerCase() !== domain || fresh.domainVerification?.token !== token) {
      throw new AppError(409, 'Léninu var breytt á meðan. Reyndu aftur.', 'CONFLICT');
    }
    const updated = PublisherSchema.parse({
      ...fresh,
      domainVerification: {
        status: 'verified',
        token,
        verifiedAt: new Date().toISOString(),
        method: verifiedMethod,
      },
    });
    tx.set(pubRef, updated);
    return updated;
  });

  // Start serving campaigns now rather than at the next cache refresh.
  if (isRedisConfigured()) {
    try {
      await refreshPublisherSlotCaches(publisherId);
    } catch (err) {
      console.error('Slot cache refresh after domain verification failed:', err);
    }
  }

  return { verified: true, method: verifiedMethod, unreachable: false, publisher };
}

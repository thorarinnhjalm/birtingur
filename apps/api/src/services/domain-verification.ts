import { db } from '../lib/firebase.js';
import { COLLECTIONS, publisherConverter } from '@ada/shared/firestore';
import { PublisherSchema, isDomainVerified } from '@ada/shared';
import type { Publisher } from '@ada/shared';
import { AppError } from '../lib/errors.js';
import { isRedisConfigured } from '../lib/redis.js';
import { ssrfGuardedFetch } from './ai-creative/ssrf.js';
import { refreshPublisherSlotCaches } from './publishers.js';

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
 * domain itself. Publishers stored before this existed have no
 * `domainVerification` field and count as verified (`isDomainVerified`).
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Finds the verification <meta> tag, with its attributes in either order. */
export function htmlHasVerificationMeta(html: string, token: string): boolean {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  const nameRe = new RegExp(`\\bname\\s*=\\s*["']?${VERIFICATION_META_NAME}["']?(?=[\\s/>])`, 'i');
  const contentRe = new RegExp(`\\bcontent\\s*=\\s*["']${escapeRegExp(token)}["']`);
  return tags.some((tag) => nameRe.test(tag) && contentRe.test(tag));
}

/** Finds an embed container for one of `slotIds` in the page's own markup. */
export function htmlHasSlotEmbed(html: string, slotIds: string[]): boolean {
  if (slotIds.length === 0) return false;
  const found = new Set<string>();
  const re = /\bdata-adplatform-slot\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) found.add(match[1]!);
  return slotIds.some((id) => found.has(id));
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

  // Not verified means the field is present and pending (absent = verified).
  const { token } = publisher.domainVerification!;
  const origin = `https://${publisher.domain.toLowerCase()}`;

  let method: DomainVerificationMethod | undefined;

  const fileBody = await tryFetch(fetcher, `${origin}${VERIFICATION_FILE_PATH}`);
  if (fileBody !== null && fileBody.trim() === token) {
    method = 'file';
  }

  let frontPage: string | null = null;
  if (!method) {
    frontPage = await tryFetch(fetcher, origin);
    if (frontPage !== null) {
      if (htmlHasVerificationMeta(frontPage, token)) {
        method = 'meta';
      } else {
        const slotsSnap = await db
          .collection(COLLECTIONS.slots)
          .where('publisherId', '==', publisherId)
          .get();
        if (
          htmlHasSlotEmbed(
            frontPage,
            slotsSnap.docs.map((d) => d.id),
          )
        ) {
          method = 'embed';
        }
      }
    }
  }

  if (!method) {
    return {
      verified: false,
      unreachable: fileBody === null && frontPage === null,
      publisher,
    };
  }

  // Re-read inside a transaction: the domain may have been changed (new
  // token) while the site was being fetched, and that proof would then be for
  // the wrong domain.
  const verifiedMethod = method;
  publisher = await db.runTransaction(async (tx) => {
    const fresh = (await tx.get(pubRef)).data();
    if (!fresh) {
      throw new AppError(404, `Publisher with ID ${publisherId} not found`, 'NOT_FOUND');
    }
    if (
      fresh.domain.toLowerCase() !== publisher.domain.toLowerCase() ||
      fresh.domainVerification?.token !== token
    ) {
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

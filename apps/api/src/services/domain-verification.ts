import { db } from '../lib/firebase.js';
import { COLLECTIONS, publisherConverter } from '@ada/shared/firestore';
import { PublisherSchema, isDomainVerified } from '@ada/shared';
import type { Publisher } from '@ada/shared';
import { AppError } from '../lib/errors.js';
import { isRedisConfigured } from '../lib/redis.js';
import { ssrfGuardedFetch } from './ai-creative/ssrf.js';
import {
  findVerifiedHolder,
  newPendingDomainVerification,
  refreshPublisherSlotCaches,
} from './publishers.js';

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
 * domain itself. Publishers CREATED before this existed have no
 * `domainVerification` field and are grandfathered; a missing field on a
 * newer publisher means unverified (`isDomainVerified`).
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
 * Elements whose content is text, not markup, until their end tag. `template`
 * is deliberately NOT here: browsers parse its content as ordinary markup, so
 * skipping to the first literal `</template` would jump out of an attribute
 * value or script string inside it and resume in the middle of visitor text.
 */
const RAW_TEXT_ELEMENTS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'plaintext',
]);

const isHtmlSpace = (ch: string | undefined) =>
  ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';

const isAsciiLetter = (ch: string | undefined) =>
  ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'));

/**
 * The start tags of the page's own markup, with their attributes.
 *
 * Proof has to be an element the site's operator put there, so text that only
 * LOOKS like markup must not count: a visitor-supplied string shown on a
 * front page (a comment, a search term echoed into an attribute or into
 * inline JSON) proves nothing. This is therefore a small tokenizer that walks
 * the document once, in order, the way a browser does — a comment, a quoted
 * attribute value and the content of script/style/textarea/… are each
 * consumed whole, so nothing inside them is ever read as a tag. An earlier
 * version stripped comments and raw-text elements with regexes BEFORE looking
 * for tags; `<input value="<div data-adplatform-slot=x><xmp>">` then lost the
 * rest of the document from inside the attribute value and the scan resumed
 * in the middle of it. The regexes were also quadratic on `<a` followed by a
 * long run of spaces, on a page the caller chooses.
 *
 * One pass, no backtracking: every step moves forward with indexOf or a
 * character loop. A tag or quote left open at the end of the input is dropped.
 */
function startTags(html: string): StartTag[] {
  const tags: StartTag[] = [];
  // ASCII-only fold, so `lower` has exactly the indices of `html`.
  // String.prototype.toLowerCase does not: 'İ' (U+0130) becomes TWO code
  // units, and every one earlier in the page would shift names and end-tag
  // positions by one — enough to read `<script>` as something else and walk
  // into its content.
  const lower = html.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  const n = html.length;
  let i = 0;

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;

    if (html.startsWith('<!--', lt)) {
      // From lt + 2: `<!-->` and `<!--->` are complete, empty comments.
      const end = html.indexOf('-->', lt + 2);
      if (end === -1) break;
      i = end + 3;
      continue;
    }

    const next = html[lt + 1];
    if (!isAsciiLetter(next)) {
      // End tag, doctype, CDATA, processing instruction: skip it whole.
      if (next === '/' || next === '!' || next === '?') {
        const gt = html.indexOf('>', lt + 1);
        if (gt === -1) break;
        i = gt + 1;
      } else {
        i = lt + 1; // a bare `<` in text
      }
      continue;
    }

    let j = lt + 1;
    while (j < n && !isHtmlSpace(html[j]) && html[j] !== '/' && html[j] !== '>') j++;
    const name = lower.slice(lt + 1, j);
    const attrs = new Map<string, string>();
    let selfClosing: boolean;

    for (;;) {
      selfClosing = false;
      while (j < n && (isHtmlSpace(html[j]) || html[j] === '/')) {
        selfClosing = html[j] === '/';
        j++;
      }
      if (j >= n) return tags; // tag never closed
      if (html[j] === '>') {
        j++;
        break;
      }

      // Attribute name. A leading `=` is part of the name, as in browsers.
      let k = j + 1;
      while (
        k < n &&
        !isHtmlSpace(html[k]) &&
        html[k] !== '/' &&
        html[k] !== '>' &&
        html[k] !== '='
      ) {
        k++;
      }
      const attrName = lower.slice(j, k);
      j = k;
      while (j < n && isHtmlSpace(html[j])) j++;

      let value = '';
      if (html[j] === '=') {
        j++;
        while (j < n && isHtmlSpace(html[j])) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, j + 1);
          if (end === -1) return tags; // quote never closed
          value = html.slice(j + 1, end);
          j = end + 1;
        } else {
          // Unquoted: everything up to whitespace or `>`.
          let e = j;
          while (e < n && !isHtmlSpace(html[e]) && html[e] !== '>') e++;
          value = html.slice(j, e);
          j = e;
        }
      }
      // First occurrence wins, as in browsers.
      if (!attrs.has(attrName)) attrs.set(attrName, value);
    }

    tags.push({ name, attrs });
    i = j;

    // `<title/>` is how SVG writes an empty title; it has no content to skip.
    if (RAW_TEXT_ELEMENTS.has(name) && !(selfClosing && name === 'title')) {
      // The end tag is `</name` followed by whitespace, `/` or `>` — not a
      // longer name such as `</scripty>`, which is still script content.
      const closer = `</${name}`;
      let end = lower.indexOf(closer, i);
      while (end !== -1) {
        const after = html[end + closer.length];
        if (after === undefined || isHtmlSpace(after) || after === '/' || after === '>') break;
        end = lower.indexOf(closer, end + closer.length);
      }
      if (end === -1) break;
      i = end;
    }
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
      tag.attrs.get('content')?.trim() === token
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

  // One holder per domain. Several accounts may CLAIM a domain while none has
  // proven it, but once one has, a second proof (the site could carry both a
  // token and the other account's slot) does not make a second holder. Checked
  // just before the commit rather than inside it: two accounts racing here
  // both need control of the site, so this is tidiness, not a security gate.
  if (await findVerifiedHolder(domain, publisherId)) {
    throw new AppError(409, 'Lénið er þegar staðfest á öðrum aðgangi.', 'CONFLICT');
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

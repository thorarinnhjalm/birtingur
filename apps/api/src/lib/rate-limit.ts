import { getRedis, isRedisConfigured } from './redis.js';

/**
 * AI-creative generation is split into two steps (creative-wizard, 2026-07-27
 * plan), each with its own daily bucket per advertiser:
 *  - `gen-copy`: SSRF-guarded extract + Gemini copy variants only (text,
 *    no rendering/uploads) — cheap enough per call to allow a generous
 *    20/day so the wizard's "Texti" step feels like a fast iteration loop.
 *  - `gen-render`: background-image generation (optional) + per-size SVG
 *    rendering + rasterization + Storage uploads — the expensive step, so
 *    it keeps the historical single `/generate` route's 10/day cap.
 *  - `gen-logo`: advertiser-supplied logo upload-override for the wizard's
 *    "Útlit" step (creative-logo-embed, 2026-08-08 design) — no Gemini call
 *    at all (just normalization + a Storage upload), but still worth a daily
 *    cap to bound Storage churn; 20/day matches `gen-copy`'s generous limit
 *    since retrying a bad upload should feel cheap.
 */
export type RateLimitBucket =
  | 'gen-copy'
  | 'gen-render'
  | 'gen-logo'
  | 'analyze-domain'
  | 'ai-tips'
  | 'verify-domain'
  | 'verify-domain-owner';

// `analyze-domain` (keyed by caller uid — the onboarding flows call it
// before any publisher/advertiser profile exists) and `ai-tips` (keyed by
// advertiser id) were added in the 2026-12 security review: both reach Gemini
// and until then had no cap at all, so any signed-in account could run up the
// bill in a loop.
const BUCKET_LIMITS: Record<RateLimitBucket, number> = {
  'gen-copy': 20,
  'gen-render': 10,
  'gen-logo': 20,
  'analyze-domain': 20,
  'ai-tips': 20,
  'verify-domain': 30,
  'verify-domain-owner': 60,
};

/**
 * Redis INCR+EXPIRE counter keyed `ratelimit:{bucket}:{advertiserId}:{YYYYMMDD}`,
 * modeled on `apps/serving/src/lib/fraud.ts`'s hourly rate limiter but with the
 * opposite failure mode: serving fails OPEN (never block ad delivery over a
 * Redis blip), while this control-plane endpoint calls a paid external API, so
 * it fails CLOSED — a Redis error refuses the request rather than risking an
 * unbounded number of Gemini calls.
 *
 * When Redis isn't configured at all (e.g. the API emulator test suite, which
 * only starts Firestore per CLAUDE.md), skip limiting entirely rather than
 * failing closed on every call — same reasoning `cron-accrue` uses for
 * Redis-optional paths: this is an auth-gated control-plane endpoint (not the
 * public serving hot path), so an unconfigured Redis is a known local/test
 * condition, not a security gap to fail closed over.
 *
 * Buckets are independent counters (separate Redis keys) — exhausting
 * `gen-copy` never blocks `gen-render` and vice versa, since the two steps
 * have very different per-call costs and are used at different points in
 * the wizard flow.
 */
export async function checkGenerationRateLimit(
  bucket: RateLimitBucket,
  subjectId: string,
): Promise<{ allowed: boolean; remaining: number }> {
  const limit = BUCKET_LIMITS[bucket];

  if (!isRedisConfigured()) {
    return { allowed: true, remaining: limit };
  }

  const day = new Date().toISOString().slice(0, 10).replace(/-/g, ''); // YYYYMMDD (UTC)
  const key = `ratelimit:${bucket}:${subjectId}:${day}`;

  try {
    const redis = getRedis();
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, 25 * 60 * 60); // outlives a UTC day comfortably
    }
    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
    };
  } catch (err) {
    console.error(`checkGenerationRateLimit(${bucket}) error (failing closed):`, err);
    return { allowed: false, remaining: 0 };
  }
}

// In-memory fallback for the hourly limiter below. Per-instance only, so it
// is a weak bound on serverless — it exists so a Redis outage degrades to
// "some limiting" instead of none.
const memoryRateMap = new Map<string, { count: number; expiresAt: number }>();
const HOUR_SECONDS = 60 * 60;

/** Test hook: the fallback map is module state and would leak across cases. */
export function __resetHourlyRateLimitMemory(): void {
  memoryRateMap.clear();
}

/**
 * Hourly limiter for PUBLIC (unauthenticated) endpoints, keyed by a caller
 * dimension such as `ip:1.2.3.4`. Returns true when the caller is over
 * `limit` for the current window. Redis-backed when configured, with an
 * in-memory fallback on a Redis error or when Redis is absent.
 *
 * Extracted from routes/waitlist.ts (which keeps its `ratelimit:waitlist:*`
 * keys via `namespace`) so the public support form can share it.
 */
export async function isHourlyRateLimited(
  namespace: string,
  key: string,
  limit: number,
): Promise<boolean> {
  const windowMs = HOUR_SECONDS * 1000;
  const fullKey = `ratelimit:${namespace}:${key}`;

  if (isRedisConfigured()) {
    try {
      const redis = getRedis();
      const count = await redis.incr(fullKey);
      // Self-healing TTL: INCR+EXPIRE aren't atomic here (two HTTP calls on
      // Upstash), so a failed EXPIRE after a successful INCR would leave a
      // counter that never expires and 429s this key forever. Re-arm a
      // missing TTL only on the deny path so the happy path stays at one
      // round-trip.
      if (count === 1) {
        await redis.expire(fullKey, HOUR_SECONDS);
      } else if (count > limit && (await redis.ttl(fullKey)) < 0) {
        await redis.expire(fullKey, HOUR_SECONDS);
      }
      return count > limit;
    } catch {
      // Fallback to in-memory on Redis error
    }
  }

  const now = Date.now();
  // Bounded fallback map: evict expired entries first, then — if an
  // attacker rotating fresh keys keeps it over the cap — drop oldest
  // insertion-order entries so the map (and the sweep cost) stays bounded.
  if (memoryRateMap.size > 10_000) {
    for (const [k, v] of memoryRateMap) {
      if (v.expiresAt < now) memoryRateMap.delete(k);
    }
    for (const k of memoryRateMap.keys()) {
      if (memoryRateMap.size <= 10_000) break;
      memoryRateMap.delete(k);
    }
  }
  const entry = memoryRateMap.get(fullKey);
  if (!entry || entry.expiresAt < now) {
    memoryRateMap.set(fullKey, { count: 1, expiresAt: now + windowMs });
    return false;
  }

  entry.count += 1;
  return entry.count > limit;
}

/**
 * Best-effort client IP. On Vercel `x-forwarded-for` is set by the platform
 * (client-supplied values are overwritten), and the first entry is the client.
 */
export function clientIp(header: (name: string) => string | undefined): string {
  const forwarded = header('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || header('cf-connecting-ip') || 'unknown-ip';
}

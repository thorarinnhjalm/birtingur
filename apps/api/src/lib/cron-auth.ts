import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Gate for the `api/cron-*.js` entrypoints: true only when `authorization` is
 * exactly `Bearer <CRON_SECRET>`.
 *
 * Fail-closed on a missing secret. The entrypoints used to compare against the
 * template string `Bearer ${process.env.CRON_SECRET}` inline, which with the
 * variable unset evaluates to the literal `Bearer undefined` — so a deploy
 * that lost its CRON_SECRET (a new environment, a botched rotation) would
 * have accepted that header from anyone and run accrual and payouts on
 * demand. An empty or whitespace-only secret is treated as missing for the
 * same reason.
 *
 * Both sides are hashed before the comparison so it is constant-time without
 * leaking the secret's length.
 */
export function isCronAuthorized(authorization: string | null | undefined): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  if (!authorization) return false;
  const expected = createHash('sha256').update(`Bearer ${secret}`).digest();
  const actual = createHash('sha256').update(authorization).digest();
  return timingSafeEqual(expected, actual);
}

import { Hono } from 'hono';
import { requireAuth, type Env } from '../lib/auth.js';

/**
 * `GET /v1/me` — what the caller is, as the server sees it. The dashboard
 * asks this instead of comparing the signed-in address against a list baked
 * into the browser bundle (`VITE_ADMIN_EMAILS`), which published the admin
 * addresses to every visitor and could drift from `ADMIN_EMAILS`. It returns
 * nothing but the caller's own flags; it is not a gate — every admin route
 * still checks `requireAdmin` itself.
 */
export const meRouter = new Hono<Env>();
meRouter.use('*', requireAuth);

meRouter.get('/', (c) => {
  const user = c.get('user');
  c.header('Cache-Control', 'no-store');
  return c.json({ admin: user.admin === true });
});

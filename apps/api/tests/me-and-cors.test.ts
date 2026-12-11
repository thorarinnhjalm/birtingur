import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { app } from '../src/index';
import { auth } from '../src/lib/firebase';

import type * as firebaseModule from '../src/lib/firebase';

vi.mock('../src/lib/firebase', async (importOriginal) => {
  const original = await importOriginal<typeof firebaseModule>();
  return { ...original, auth: { ...original.auth, verifyIdToken: vi.fn() } };
});

describe('GET /v1/me', () => {
  const originalAdminEmails = process.env.ADMIN_EMAILS;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env.ADMIN_EMAILS = 'stjori@example.is';
  });

  afterEach(() => {
    if (originalAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = originalAdminEmails;
  });

  const get = () => app.request('/v1/me', { headers: { Authorization: 'Bearer token' } });

  it('refuses a caller without a token', async () => {
    expect((await app.request('/v1/me')).status).toBe(401);
  });

  it('tells a listed admin they are an admin, and nothing else', async () => {
    vi.mocked(auth.verifyIdToken).mockResolvedValue({
      uid: 'u1',
      email: 'Stjori@Example.is',
      email_verified: true,
    } as never);

    const res = await get();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ admin: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('tells everyone else they are not, without revealing who is', async () => {
    vi.mocked(auth.verifyIdToken).mockResolvedValue({
      uid: 'u2',
      email: 'utgefandi@example.is',
      email_verified: true,
    } as never);

    const res = await get();

    expect(await res.json()).toEqual({ admin: false });
    expect(await (await get()).text()).not.toContain('stjori@example.is');
  });

  it('honours a server-set admin claim', async () => {
    vi.mocked(auth.verifyIdToken).mockResolvedValue({
      uid: 'u3',
      email: 'annar@example.is',
      email_verified: true,
      admin: true,
    } as never);

    expect(await (await get()).json()).toEqual({ admin: true });
  });
});

describe('CORS', () => {
  it('never allows credentialed cross-origin requests', async () => {
    const preflight = await app.request('/v1/me', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://annar-vefur.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();

    const simple = await app.request('/healthz', {
      headers: { Origin: 'https://annar-vefur.example' },
    });
    expect(simple.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('still lets a widget on a publisher site call with a Bearer header', async () => {
    const preflight = await app.request('/v1/widgets/publisher/pending-approvals', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://utgefandi.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://utgefandi.example');
    expect(preflight.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(
      'authorization',
    );
  });
});

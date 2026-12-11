import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { lookup } from 'node:dns/promises';
import { ssrfGuardedFetch, SsrfBlockedError, __testing__ } from '../src/services/ai-creative/ssrf';

const { guardedLookup, createGuardedDispatcher } = __testing__;

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
const PRIVATE = [{ address: '127.0.0.1', family: 4 }];

function lookupAsPromise(hostname: string, options: { all?: boolean }) {
  return new Promise<unknown>((resolve, reject) => {
    guardedLookup(hostname, options, (err, address, family) => {
      if (err) reject(err);
      else resolve(Array.isArray(address) ? address : { address, family });
    });
  });
}

// The guard used to validate a hostname and then let `fetch` resolve it a
// second time. These tests pin the property that closed that window: the
// lookup the CONNECTION uses is itself the guard.
describe('guardedLookup (the lookup the socket uses)', () => {
  beforeEach(() => {
    vi.mocked(lookup).mockReset();
  });

  it('hands back a public address, in both callback shapes', async () => {
    vi.mocked(lookup).mockResolvedValue(PUBLIC as never);

    expect(await lookupAsPromise('example.com', { all: true })).toEqual(PUBLIC);
    expect(await lookupAsPromise('example.com', {})).toEqual(PUBLIC[0]);
  });

  it('honours a family hint in the single-address shape', async () => {
    const v6 = { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 };
    vi.mocked(lookup).mockResolvedValue([v6, ...PUBLIC] as never);

    expect(await lookupAsPromise('example.com', { family: 4 } as never)).toEqual(PUBLIC[0]);
    expect(await lookupAsPromise('example.com', { family: 6 } as never)).toEqual(v6);
  });

  it('refuses a name that resolves to a private address', async () => {
    vi.mocked(lookup).mockResolvedValue(PRIVATE as never);

    await expect(lookupAsPromise('rebind.example', { all: true })).rejects.toThrow(
      SsrfBlockedError,
    );
  });

  it('refuses a name whose records mix public and private addresses', async () => {
    vi.mocked(lookup).mockResolvedValue([...PUBLIC, { address: '10.0.0.5', family: 4 }] as never);

    await expect(lookupAsPromise('mixed.example', { all: true })).rejects.toThrow(
      /disallowed address: 10\.0\.0\.5/,
    );
  });

  it('refuses a name with no records, and passes a resolver failure on', async () => {
    vi.mocked(lookup).mockResolvedValue([] as never);
    await expect(lookupAsPromise('empty.example', {})).rejects.toThrow(SsrfBlockedError);

    vi.mocked(lookup).mockRejectedValue(new Error('ENOTFOUND'));
    await expect(lookupAsPromise('gone.example', {})).rejects.toThrow('ENOTFOUND');
  });
});

describe('the guarded fetch dials only what the guard resolved', () => {
  let server: Server;
  let port: number;
  let hits = 0;
  let certDir: string;

  beforeAll(async () => {
    // A throwaway self-signed certificate, made fresh for the run so no
    // private key — not even a test one — lives in the repository.
    certDir = mkdtempSync(join(tmpdir(), 'ssrf-test-'));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=pinned.test',
        '-keyout',
        join(certDir, 'key.pem'),
        '-out',
        join(certDir, 'cert.pem'),
      ],
      { stdio: 'ignore' },
    );
    server = createServer(
      {
        key: readFileSync(join(certDir, 'key.pem')),
        cert: readFileSync(join(certDir, 'cert.pem')),
      },
      (_req, res) => {
        hits++;
        res.end('innri þjónusta');
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(certDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    hits = 0;
    vi.mocked(lookup).mockReset();
  });

  it("this runtime's fetch really resolves through the dispatcher's lookup", async () => {
    // `pinned.test` exists nowhere; the request can only arrive if fetch used
    // the lookup the dispatcher was built with. If a Node or undici upgrade
    // ever stops honouring it, the guard below is decorative and this fails.
    const dispatcher = createGuardedDispatcher({
      rejectUnauthorized: false,
      lookup: (_host: string, _opts: unknown, cb: (...args: unknown[]) => void) =>
        cb(null, [{ address: '127.0.0.1', family: 4 }]),
    });

    const res = await fetch(`https://pinned.test:${port}/`, { dispatcher } as RequestInit);

    expect(await res.text()).toBe('innri þjónusta');
    expect(hits).toBe(1);
  });

  it('refuses when DNS answers "public" to the check and "private" to the connect', async () => {
    // The rebinding sequence itself: first lookup (the pre-flight check)
    // sees a public address, every later one (the socket) sees loopback.
    vi.mocked(lookup)
      .mockResolvedValueOnce(PUBLIC as never)
      .mockResolvedValue(PRIVATE as never);

    await expect(ssrfGuardedFetch('https://rebind.test/')).rejects.toThrow(
      /disallowed address: 127\.0\.0\.1/,
    );
    expect(vi.mocked(lookup).mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(hits).toBe(0);
  });
});

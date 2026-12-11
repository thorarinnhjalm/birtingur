import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider, useAuth } from './auth-context';

type FakeUser = { email: string; getIdTokenResult: () => Promise<{ claims: object }> };
const authState = vi.hoisted(() => ({
  user: null as null | FakeUser,
  emit: null as null | ((u: FakeUser | null) => void),
}));
const apiFetch = vi.hoisted(() => vi.fn());

vi.mock('./firebase', () => ({ auth: {} }));
vi.mock('./api', () => ({ apiFetch }));
vi.mock('firebase/auth', () => ({
  onAuthStateChanged: (_auth: unknown, cb: (u: unknown) => void) => {
    authState.emit = cb;
    cb(authState.user);
    return () => {};
  },
  signOut: vi.fn(),
}));

function Probe() {
  const { admin, loading, refreshAdmin } = useAuth();
  return (
    <>
      <p>{loading ? 'hleð' : admin ? 'stjórnandi' : 'ekki stjórnandi'}</p>
      <button onClick={() => void refreshAdmin()}>athuga aftur</button>
    </>
  );
}

const renderProbe = () =>
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );

// The admin flag comes from the server (GET /v1/me) or a token claim — never
// from a list of addresses compiled into the bundle.
describe('AuthProvider admin flag', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    authState.user = {
      email: 'einhver@example.is',
      getIdTokenResult: async () => ({ claims: {} }),
    };
  });

  it('offers the admin UI when the API says the caller is an admin', async () => {
    apiFetch.mockResolvedValue({ admin: true });
    renderProbe();
    await waitFor(() => expect(screen.getByText('stjórnandi')).toBeTruthy());
    expect(apiFetch).toHaveBeenCalledWith('/v1/me');
  });

  it('does not when the API says no', async () => {
    apiFetch.mockResolvedValue({ admin: false });
    renderProbe();
    await waitFor(() => expect(screen.getByText('ekki stjórnandi')).toBeTruthy());
  });

  it('does not when the lookup fails', async () => {
    apiFetch.mockRejectedValue(new Error('offline'));
    renderProbe();
    await waitFor(() => expect(screen.getByText('ekki stjórnandi')).toBeTruthy());
  });

  it('trusts a server-set claim without asking the API', async () => {
    authState.user!.getIdTokenResult = async () => ({ claims: { admin: true } });
    renderProbe();
    await waitFor(() => expect(screen.getByText('stjórnandi')).toBeTruthy());
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('ignores a list of addresses in the build environment', async () => {
    vi.stubEnv('VITE_ADMIN_EMAILS', 'einhver@example.is');
    apiFetch.mockResolvedValue({ admin: false });
    renderProbe();
    await waitFor(() => expect(screen.getByText('ekki stjórnandi')).toBeTruthy());
    vi.unstubAllEnvs();
  });

  it('stops waiting for a hung lookup and renders as not admin', async () => {
    vi.useFakeTimers();
    try {
      apiFetch.mockReturnValue(new Promise(() => {}));
      renderProbe();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(screen.getByText('hleð')).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(screen.getByText('ekki stjórnandi')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an admin's late answer once they have signed out", async () => {
    let answer: (v: { admin: boolean }) => void = () => {};
    apiFetch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    renderProbe();
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));

    await act(async () => authState.emit?.(null));
    expect(screen.getByText('ekki stjórnandi')).toBeTruthy();

    await act(async () => answer({ admin: true }));
    expect(screen.getByText('ekki stjórnandi')).toBeTruthy();
  });

  it('asks again on refreshAdmin, e.g. after the email was verified', async () => {
    apiFetch.mockRejectedValueOnce(new Error('401'));
    renderProbe();
    await waitFor(() => expect(screen.getByText('ekki stjórnandi')).toBeTruthy());

    apiFetch.mockResolvedValue({ admin: true });
    fireEvent.click(screen.getByText('athuga aftur'));
    await waitFor(() => expect(screen.getByText('stjórnandi')).toBeTruthy());
  });
});

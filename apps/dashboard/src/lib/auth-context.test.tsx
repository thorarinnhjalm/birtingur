import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { AuthProvider, useAuth } from './auth-context';

const authState = vi.hoisted(() => ({
  user: null as null | { email: string; getIdTokenResult: () => Promise<{ claims: object }> },
}));
const apiFetch = vi.hoisted(() => vi.fn());

vi.mock('./firebase', () => ({ auth: {} }));
vi.mock('./api', () => ({ apiFetch }));
vi.mock('firebase/auth', () => ({
  onAuthStateChanged: (_auth: unknown, cb: (u: unknown) => void) => {
    cb(authState.user);
    return () => {};
  },
  signOut: vi.fn(),
}));

function Probe() {
  const { admin, loading } = useAuth();
  return <p>{loading ? 'hleð' : admin ? 'stjórnandi' : 'ekki stjórnandi'}</p>;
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
});

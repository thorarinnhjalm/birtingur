import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

// The real route gate from App.tsx together with the real sign-in page: the
// two only work as a pair. Firebase's reload() updates the SAME user object
// in place and fires no auth event, so the gate must read the address status
// at render time. A refactor that copies the user into fresh state would send
// a just-verified user straight back to the sign-in page, forever.
const fb = vi.hoisted(() => ({ auth: { currentUser: null as any }, user: null as any }));

vi.mock('firebase/auth', () => ({
  signInWithEmailAndPassword: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  sendEmailVerification: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  signInWithPopup: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock('@/lib/firebase', () => ({ auth: fb.auth, googleProvider: {} }));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({ user: fb.user, admin: false, loading: false }),
}));

import SignIn from './SignIn';
import { Protected } from '@/App';

function renderApp(at: string) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/sign-in" element={<SignIn />} />
        <Route
          path="/role"
          element={
            <Protected>
              <p>hlutverkasíða</p>
            </Protected>
          }
        />
        <Route
          path="/advertiser"
          element={
            <Protected>
              <p>stjórnborð auglýsanda</p>
            </Protected>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  const user: any = { email: 'ny@example.is', emailVerified: false };
  user.getIdToken = vi.fn().mockResolvedValue('t');
  user.reload = vi.fn(async () => {
    // What Firebase does: mutate in place, notify nobody.
    user.emailVerified = user.verifiedOnServer === true;
  });
  fb.user = user;
  fb.auth.currentUser = user;
});
afterEach(cleanup);

describe('route gate + sign-in page', () => {
  it('an unverified user who opens a protected page lands on the verify step', () => {
    renderApp('/advertiser');
    expect(screen.queryByText('stjórnborð auglýsanda')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Staðfestu netfangið' })).toBeTruthy();
  });

  it('stays out while unverified, and gets through the gate once verified', async () => {
    renderApp('/advertiser');
    const check = screen.getByRole('button', { name: 'Ég hef staðfest netfangið' });

    await act(async () => {
      fireEvent.click(check);
    });
    expect(screen.queryByText('hlutverkasíða')).toBeNull();

    fb.user.verifiedOnServer = true;
    await act(async () => {
      fireEvent.click(check);
    });
    expect(screen.getByText('hlutverkasíða')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Staðfestu netfangið' })).toBeNull();
  });

  it('a user without a session is sent to plain sign-in', () => {
    fb.user = null;
    fb.auth.currentUser = null;
    renderApp('/advertiser');
    expect(screen.getByRole('heading', { name: 'Skráðu þig inn' })).toBeTruthy();
  });
});

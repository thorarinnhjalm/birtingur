import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

// No network and no real Firebase project: every auth call is a spy, so these
// tests can never create an account or send an email to anyone.
const fb = vi.hoisted(() => ({
  auth: { currentUser: null as any },
  signInWithEmailAndPassword: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  sendEmailVerification: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  signInWithPopup: vi.fn(),
  signOut: vi.fn(),
  contextUser: null as any,
}));

vi.mock('firebase/auth', () => ({
  signInWithEmailAndPassword: fb.signInWithEmailAndPassword,
  createUserWithEmailAndPassword: fb.createUserWithEmailAndPassword,
  sendEmailVerification: fb.sendEmailVerification,
  sendPasswordResetEmail: fb.sendPasswordResetEmail,
  signInWithPopup: fb.signInWithPopup,
  signOut: fb.signOut,
}));
vi.mock('@/lib/firebase', () => ({ auth: fb.auth, googleProvider: {} }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: fb.contextUser }) }));

import SignIn from './SignIn';

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/sign-in']}>
      <Routes>
        <Route path="/sign-in" element={<SignIn />} />
        <Route path="/role" element={<p>hlutverkasíða</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  fb.auth.currentUser = null;
  fb.contextUser = null;
  localStorage.clear();
  fb.signOut.mockResolvedValue(undefined);
  fb.sendEmailVerification.mockResolvedValue(undefined);
  fb.sendPasswordResetEmail.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('SignIn: existing behaviour', () => {
  it('signs a verified user in and sends them on', async () => {
    fb.signInWithEmailAndPassword.mockResolvedValue({ user: { emailVerified: true } });
    renderPage();
    type('Netfang', 'a@example.is');
    type('Lykilorð', 'rétt-lykilorð');
    await press('Skrá inn');
    expect(fb.signInWithEmailAndPassword).toHaveBeenCalledWith(
      fb.auth,
      'a@example.is',
      'rétt-lykilorð',
    );
    expect(screen.getByText('hlutverkasíða')).toBeTruthy();
  });

  it('gives the same answer for a wrong password and an unknown address', async () => {
    renderPage();
    const messages: string[] = [];
    for (const code of ['auth/wrong-password', 'auth/user-not-found', 'auth/invalid-credential']) {
      fb.signInWithEmailAndPassword.mockRejectedValueOnce({ code });
      type('Netfang', 'a@example.is');
      type('Lykilorð', 'eitthvað');
      await press('Skrá inn');
      messages.push(screen.getByRole('alert').textContent ?? '');
    }
    expect(new Set(messages).size).toBe(1);
  });

  it('tells password managers which password is which', async () => {
    renderPage();
    expect(screen.getByLabelText('Netfang').getAttribute('autocomplete')).toBe('username');
    expect(screen.getByLabelText('Lykilorð').getAttribute('autocomplete')).toBe('current-password');
    await press('Stofna aðgang');
    expect(screen.getByLabelText('Lykilorð').getAttribute('autocomplete')).toBe('new-password');
  });
});

describe('SignIn: unverified address', () => {
  it('holds an unverified user on the verify step instead of entering the app', async () => {
    fb.signInWithEmailAndPassword.mockResolvedValue({ user: { emailVerified: false } });
    renderPage();
    type('Netfang', 'a@example.is');
    type('Lykilorð', 'rétt-lykilorð');
    await press('Skrá inn');
    expect(screen.getByRole('heading', { name: 'Staðfestu netfangið' })).toBeTruthy();
    expect(screen.queryByText('hlutverkasíða')).toBeNull();
    // Signing in does not send mail on its own; the user asks for it.
    expect(fb.sendEmailVerification).not.toHaveBeenCalled();
  });

  it('picks up on the verify step when an unverified session is restored', () => {
    fb.contextUser = { email: 'a@example.is', emailVerified: false };
    renderPage();
    expect(screen.getByRole('heading', { name: 'Staðfestu netfangið' })).toBeTruthy();
    expect(screen.getByText('a@example.is')).toBeTruthy();
  });

  it('lets the user in only after the address is really verified, with a fresh token', async () => {
    const user = {
      email: 'a@example.is',
      emailVerified: false,
      reload: vi.fn().mockResolvedValue(undefined),
      getIdToken: vi.fn().mockResolvedValue('t'),
    };
    fb.auth.currentUser = user;
    fb.contextUser = user;
    renderPage();

    await press('Ég hef staðfest netfangið');
    expect(screen.getByRole('alert').textContent).toContain('ekki staðfest enn');
    expect(user.getIdToken).not.toHaveBeenCalled();
    expect(screen.queryByText('hlutverkasíða')).toBeNull();

    user.emailVerified = true;
    await press('Ég hef staðfest netfangið');
    // The API reads the token, and the cached one still says "unverified".
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(screen.getByText('hlutverkasíða')).toBeTruthy();
  });

  it('"Senda aftur" sends exactly one mail to the signed-in user', async () => {
    const user = { email: 'a@example.is', emailVerified: false };
    fb.auth.currentUser = user;
    fb.contextUser = user;
    renderPage();
    await press('Senda aftur');
    expect(fb.sendEmailVerification).toHaveBeenCalledTimes(1);
    expect(fb.sendEmailVerification).toHaveBeenCalledWith(user);
    expect(screen.getByRole('status').textContent).toContain('Nýr póstur');
  });
});

describe('SignIn: creating an account', () => {
  it('creates the account, sends one verification mail to that address and waits', async () => {
    const user = { email: 'ny@example.is', emailVerified: false };
    fb.createUserWithEmailAndPassword.mockResolvedValue({ user });
    renderPage();
    await press('Stofna aðgang');
    type('Netfang', 'ny@example.is');
    type('Lykilorð', 'nógu-langt-lykilorð');
    await press('Stofna aðgang');
    expect(fb.createUserWithEmailAndPassword).toHaveBeenCalledWith(
      fb.auth,
      'ny@example.is',
      'nógu-langt-lykilorð',
    );
    expect(fb.sendEmailVerification).toHaveBeenCalledTimes(1);
    expect(fb.sendEmailVerification).toHaveBeenCalledWith(user);
    expect(screen.getByRole('heading', { name: 'Staðfestu netfangið' })).toBeTruthy();
    expect(screen.queryByText('hlutverkasíða')).toBeNull();
  });

  it('refuses a short password without calling Firebase', async () => {
    renderPage();
    await press('Stofna aðgang');
    type('Netfang', 'ny@example.is');
    type('Lykilorð', 'stutt');
    await act(async () => {
      fireEvent.submit(screen.getByLabelText('Netfang').closest('form')!);
    });
    expect(fb.createUserWithEmailAndPassword).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('að minnsta kosti 8');
  });

  it('points a taken address to sign-in or reset without a bare "already registered"', async () => {
    fb.createUserWithEmailAndPassword.mockRejectedValue({ code: 'auth/email-already-in-use' });
    renderPage();
    await press('Stofna aðgang');
    type('Netfang', 'til@example.is');
    type('Lykilorð', 'nógu-langt-lykilorð');
    await press('Stofna aðgang');
    const text = screen.getByRole('alert').textContent ?? '';
    expect(text).toContain('Ekki tókst að stofna aðgang');
    expect(text).not.toMatch(/er þegar (til|skráð)/);
    expect(fb.sendEmailVerification).not.toHaveBeenCalled();
  });
});

describe('SignIn: errors that are not about the account', () => {
  it('does not blame the password or hint at an existing account when the network is down', async () => {
    fb.signInWithEmailAndPassword.mockRejectedValue({ code: 'auth/network-request-failed' });
    fb.createUserWithEmailAndPassword.mockRejectedValue({ code: 'auth/network-request-failed' });
    renderPage();
    type('Netfang', 'a@example.is');
    type('Lykilorð', 'nógu-langt-lykilorð');
    await press('Skrá inn');
    expect(screen.getByRole('alert').textContent).toContain('Ekki náðist samband');
    await press('Stofna aðgang');
    type('Netfang', 'a@example.is');
    type('Lykilorð', 'nógu-langt-lykilorð');
    await press('Stofna aðgang');
    expect(screen.getByRole('alert').textContent).toContain('Ekki náðist samband');
  });

  it('does not guess at an existing account when sign-up is switched off', async () => {
    fb.createUserWithEmailAndPassword.mockRejectedValue({ code: 'auth/operation-not-allowed' });
    renderPage();
    await press('Stofna aðgang');
    type('Netfang', 'a@example.is');
    type('Lykilorð', 'nógu-langt-lykilorð');
    await press('Stofna aðgang');
    expect(screen.getByRole('alert').textContent).not.toContain('átt þegar aðgang');
  });

  it('keeps the user on the verify step with a working resend when the first mail fails', async () => {
    fb.createUserWithEmailAndPassword.mockResolvedValue({ user: { email: 'ny@example.is' } });
    fb.sendEmailVerification.mockRejectedValueOnce({ code: 'auth/network-request-failed' });
    renderPage();
    await press('Stofna aðgang');
    type('Netfang', 'ny@example.is');
    type('Lykilorð', 'nógu-langt-lykilorð');
    await press('Stofna aðgang');
    expect(screen.getByRole('heading', { name: 'Staðfestu netfangið' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('pósturinn fór ekki af stað');
    expect(screen.getByRole('button', { name: 'Senda aftur' })).toBeTruthy();
  });
});

describe('SignIn: forgotten password', () => {
  it('sends one reset mail and answers the same for known and unknown addresses', async () => {
    const answers: string[] = [];
    for (const outcome of ['known', 'unknown']) {
      cleanup();
      if (outcome === 'unknown') {
        fb.sendPasswordResetEmail.mockRejectedValueOnce({ code: 'auth/user-not-found' });
      }
      renderPage();
      await press('Gleymt lykilorð?');
      type('Netfang', 'a@example.is');
      await press('Senda hlekk');
      answers.push(screen.getByRole('status').textContent ?? '');
    }
    expect(fb.sendPasswordResetEmail).toHaveBeenCalledTimes(2);
    expect(fb.sendPasswordResetEmail).toHaveBeenCalledWith(fb.auth, 'a@example.is');
    expect(answers[0]).toContain('Ef aðgangur er til');
    expect(answers[1]).toBe(answers[0]);
  });

  it('says so when the mail could not be sent', async () => {
    fb.sendPasswordResetEmail.mockRejectedValue({ code: 'auth/network-request-failed' });
    renderPage();
    await press('Gleymt lykilorð?');
    type('Netfang', 'a@example.is');
    await press('Senda hlekk');
    expect(screen.getByRole('alert').textContent).toContain('Ekki tókst að senda póstinn');
    expect(screen.queryByRole('heading', { name: 'Athugaðu pósthólfið' })).toBeNull();
  });
});

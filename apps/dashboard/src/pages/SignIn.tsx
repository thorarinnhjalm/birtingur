import { useEffect, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import { useNavigate } from 'react-router-dom';
import { auth, googleProvider } from '@/lib/firebase';
import { useAuth } from '@/lib/auth-context';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { InlineAlert } from '@/components/ui/InlineAlert';
import Logo from '@/components/ui/Logo';

type Mode = 'signin' | 'signup' | 'reset' | 'reset-sent' | 'verify';

const MIN_PASSWORD_LENGTH = 8;

const HEADINGS: Record<Mode, string> = {
  signin: 'Skráðu þig inn',
  signup: 'Stofna aðgang',
  reset: 'Gleymt lykilorð',
  'reset-sent': 'Athugaðu pósthólfið',
  verify: 'Staðfestu netfangið',
};

function signUpErrorMessage(code: string): string {
  switch (code) {
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements':
      return 'Lykilorðið er of veikt. Veldu lengra lykilorð.';
    case 'auth/invalid-email':
      return 'Netfangið er ekki gilt.';
    case 'auth/too-many-requests':
      return 'Of margar tilraunir. Bíddu í nokkrar mínútur.';
    case 'auth/network-request-failed':
      return NETWORK_ERROR;
    case 'auth/email-already-in-use':
      return 'Ekki tókst að stofna aðgang. Ef þú átt þegar aðgang skaltu skrá þig inn eða endurstilla lykilorðið.';
    case 'auth/account-exists-with-different-credential':
      return 'Þetta netfang er þegar með aðgang. Endurstilltu lykilorðið til að komast inn.';
    default:
      // Includes sign-up being switched off in Firebase: say nothing about
      // existing accounts, which would be a guess.
      return 'Ekki tókst að stofna aðgang núna. Reyndu aftur eftir smástund.';
  }
}

const NETWORK_ERROR = 'Ekki náðist samband. Athugaðu nettenginguna og reyndu aftur.';

function errorCode(e: unknown): string {
  return typeof e === 'object' && e !== null && 'code' in e ? String((e as any).code) : '';
}

// Presentation reskinned to docs/superpowers/specs/2026-07-03-redesign-templates/auth.dc.html.
//
// Password accounts are a full path here, not a dead end: create the account,
// confirm the address, reset a forgotten password. The API rejects every
// token whose email is not verified (apps/api/src/lib/auth.ts), so an
// unverified user is held on the "Staðfestu netfangið" step instead of being
// sent into screens where every request would fail with 401.
//
// Creating an account only creates the sign-in. What the account may do is
// still decided at /role (advertiser self-signup stays closed there, see
// RoleSelect.tsx's REGISTRATION_CLOSED), exactly as for a new Google user.
//
// Sign-in and reset answer the same way for known and unknown addresses.
// Sign-up cannot: Firebase's own endpoint says when an address is taken, so
// the page only avoids stating it more plainly than that.
export default function SignIn() {
  const [mode, setMode] = useState<Mode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const navigate = useNavigate();

  // Someone who signed up, closed the tab and came back is still signed in
  // but unverified; App.tsx sends them here. Pick up where they left off.
  // Firebase restores the session asynchronously, hence the auth context.
  const { user: restoredUser, refreshAdmin } = useAuth();
  useEffect(() => {
    if (restoredUser?.email && !restoredUser.emailVerified) {
      setEmail(restoredUser.email);
      setMode((current) => (current === 'signin' ? 'verify' : current));
    }
  }, [restoredUser]);

  function go(next: Mode) {
    setError(null);
    setNotice(null);
    setPassword('');
    setShowPassword(false);
    setMode(next);
  }

  function handleSuccessRedirect() {
    const lastRole = localStorage.getItem('ada_last_role');
    if (lastRole === 'advertiser') {
      navigate('/advertiser');
    } else if (lastRole === 'publisher') {
      navigate('/publisher');
    } else {
      navigate('/role');
    }
  }

  async function handleGoogle() {
    setError(null);
    setLoading(true);
    try {
      await signInWithPopup(auth, googleProvider);
      handleSuccessRedirect();
    } catch (e: unknown) {
      const code = errorCode(e);
      // Closing the popup is a choice, not an error worth a red box.
      if (code === 'auth/account-exists-with-different-credential') {
        setError(signUpErrorMessage(code));
      } else if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
        setError('Innskráning með Google mistókst. Reyndu aftur.');
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const cred = await signInWithEmailAndPassword(auth, email, password);
      if (!cred.user.emailVerified) {
        setPassword('');
        setMode('verify');
        return;
      }
      handleSuccessRedirect();
    } catch (e: unknown) {
      const code = errorCode(e);
      setError(
        code === 'auth/too-many-requests'
          ? 'Of margar tilraunir. Bíddu í nokkrar mínútur eða endurstilltu lykilorðið.'
          : code === 'auth/network-request-failed'
            ? NETWORK_ERROR
            : 'Innskráning mistókst. Athugaðu netfang og lykilorð.',
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleSignUp(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Lykilorðið þarf að vera að minnsta kosti ${MIN_PASSWORD_LENGTH} stafir að lengd.`);
      return;
    }
    setLoading(true);
    try {
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      setPassword('');
      setMode('verify');
      try {
        await sendEmailVerification(cred.user);
      } catch {
        setError('Aðgangurinn var stofnaður en pósturinn fór ekki af stað. Reyndu „Senda aftur“.');
      }
    } catch (e: unknown) {
      setError(signUpErrorMessage(errorCode(e)));
    } finally {
      setLoading(false);
    }
  }

  async function handleReset(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await sendPasswordResetEmail(auth, email);
      setMode('reset-sent');
    } catch (e: unknown) {
      const code = errorCode(e);
      if (code === 'auth/invalid-email') {
        setError('Netfangið er ekki gilt.');
      } else if (code === 'auth/too-many-requests') {
        setError('Of margar beiðnir. Bíddu í nokkrar mínútur.');
      } else if (code === 'auth/user-not-found') {
        // Same answer as for a known address.
        setMode('reset-sent');
      } else {
        setError('Ekki tókst að senda póstinn. Reyndu aftur eftir smástund.');
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleResendVerification() {
    const current = auth.currentUser;
    if (!current) return go('signin');
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      await sendEmailVerification(current);
      setNotice('Nýr póstur er á leiðinni.');
    } catch (e: unknown) {
      setError(
        errorCode(e) === 'auth/too-many-requests'
          ? 'Við sendum póst rétt áðan. Bíddu í nokkrar mínútur áður en þú biður um annan.'
          : 'Ekki tókst að senda póstinn. Reyndu aftur eftir smástund.',
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleCheckVerified() {
    const current = auth.currentUser;
    if (!current) return go('signin');
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      await current.reload();
      if (auth.currentUser?.emailVerified) {
        // The cached ID token still says "unverified"; the API reads the token.
        await auth.currentUser.getIdToken(true);
        // Verifying fires no auth-state event, so the admin flag (401 from
        // the API until now) has to be asked for again.
        await refreshAdmin?.();
        handleSuccessRedirect();
      } else {
        setError('Netfangið er ekki staðfest enn. Smelltu á hlekkinn í póstinum og reyndu aftur.');
      }
    } catch {
      setError('Ekki tókst að athuga stöðuna. Reyndu aftur eftir smástund.');
    } finally {
      setLoading(false);
    }
  }

  async function handleUseAnotherAccount() {
    try {
      await signOut(auth);
    } catch {
      setError('Ekki tókst að skrá út. Reyndu aftur.');
      return;
    }
    setEmail('');
    go('signin');
  }

  const emailField = (
    <Input
      label="Netfang"
      type="email"
      id="email"
      name="email"
      autoComplete="username"
      spellCheck={false}
      placeholder="netfang@fyrirtaeki.is"
      value={email}
      onChange={(e) => setEmail(e.target.value)}
      required
      disabled={loading}
    />
  );

  const passwordField = (isNew: boolean) => (
    <div>
      <Input
        label="Lykilorð"
        type={showPassword ? 'text' : 'password'}
        id={isNew ? 'new-password' : 'current-password'}
        name={isNew ? 'new-password' : 'current-password'}
        autoComplete={isNew ? 'new-password' : 'current-password'}
        minLength={isNew ? MIN_PASSWORD_LENGTH : undefined}
        aria-describedby={isNew ? 'password-hint' : undefined}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        required
        disabled={loading}
      />
      <div className="mt-1.5 flex items-start justify-between gap-3">
        <span id="password-hint" className="text-[13px] text-slate-500">
          {isNew ? `Að minnsta kosti ${MIN_PASSWORD_LENGTH} stafir.` : ''}
        </span>
        <button
          type="button"
          onClick={() => setShowPassword((v) => !v)}
          className="shrink-0 cursor-pointer border-none bg-transparent p-0 text-[13px] font-semibold text-primary hover:underline"
        >
          {showPassword ? 'Fela lykilorð' : 'Sýna lykilorð'}
        </button>
      </div>
    </div>
  );

  const messages = (
    <>
      {error && <InlineAlert>{error}</InlineAlert>}
      {notice && (
        <p role="status" className="m-0 text-sm font-medium text-slate-700">
          {notice}
        </p>
      )}
    </>
  );

  const linkButton =
    'cursor-pointer border-none bg-transparent p-0 text-sm font-semibold text-primary hover:underline';

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-6 py-10">
      <div className="w-full max-w-[400px]">
        <div className="mb-10 flex items-center justify-center gap-3">
          <Logo size={36} />
          <span className="text-[19px] font-extrabold tracking-[-0.01em] text-slate-900">
            Birtingur
          </span>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-8">
          <h1 className="m-0 mb-[22px] text-[22px] font-extrabold tracking-[-0.02em] text-slate-900">
            {HEADINGS[mode]}
          </h1>

          {(mode === 'signin' || mode === 'signup') && (
            <>
              <Button
                type="button"
                variant="secondary"
                className="flex w-full items-center justify-center gap-3 border-slate-300 py-3 text-slate-700 shadow-[0_1px_2px_rgba(0,0,0,0.05)] hover:border-slate-400 hover:bg-slate-50"
                onClick={handleGoogle}
                disabled={loading}
              >
                <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24">
                  <path
                    fill="#EA4335"
                    d="M12 5.04c1.66 0 3.2.57 4.38 1.69l3.27-3.27C17.67 1.54 14.98 1 12 1 7.35 1 3.37 3.68 1.39 7.56l3.85 2.99c.96-2.87 3.65-4.51 6.76-4.51z"
                  />
                  <path
                    fill="#4285F4"
                    d="M23.49 12.27c0-.81-.07-1.59-.2-2.34H12v4.51h6.46c-.29 1.48-1.14 2.73-2.43 3.58l3.77 2.92c2.2-2.03 3.69-5.02 3.69-8.67z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.24 10.55c-.25-.76-.39-1.57-.39-2.41s.14-1.65.39-2.41L1.39 4.74C.5 6.52 0 8.52 0 10.64s.5 4.12 1.39 5.9l3.85-2.99c-.25-.76-.39-1.57-.39-2.41z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 23c3.24 0 5.97-1.07 7.96-2.92l-3.77-2.92c-1.1.74-2.52 1.18-4.19 1.18-3.11 0-5.8-1.64-6.76-4.51L1.39 16.82C3.37 20.7 7.35 23 12 23z"
                  />
                </svg>
                <span className="text-sm font-semibold">Halda áfram með Google</span>
              </Button>

              <div className="my-6 flex items-center">
                <div className="flex-1 border-t border-slate-200" />
                <span className="px-3 text-xs font-semibold tracking-wider text-slate-400 uppercase">
                  eða
                </span>
                <div className="flex-1 border-t border-slate-200" />
              </div>

              <form
                onSubmit={mode === 'signin' ? handleSignIn : handleSignUp}
                className="flex flex-col gap-4"
              >
                {emailField}
                {passwordField(mode === 'signup')}
                {messages}
                <Button
                  type="submit"
                  className="mt-1 w-full justify-center text-sm font-semibold"
                  loading={loading}
                >
                  {mode === 'signin' ? 'Skrá inn' : 'Stofna aðgang'}
                </Button>
              </form>

              <div className="mt-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                {mode === 'signin' ? (
                  <>
                    <button type="button" className={linkButton} onClick={() => go('signup')}>
                      Stofna aðgang
                    </button>
                    <button type="button" className={linkButton} onClick={() => go('reset')}>
                      Gleymt lykilorð?
                    </button>
                  </>
                ) : (
                  <button type="button" className={linkButton} onClick={() => go('signin')}>
                    Ég á þegar aðgang
                  </button>
                )}
              </div>
            </>
          )}

          {mode === 'reset' && (
            <form onSubmit={handleReset} className="flex flex-col gap-4">
              <p className="m-0 text-sm leading-relaxed text-slate-600">
                Sláðu inn netfangið þitt og við sendum þér hlekk til að velja nýtt lykilorð.
              </p>
              {emailField}
              {messages}
              <Button
                type="submit"
                className="mt-1 w-full justify-center text-sm font-semibold"
                loading={loading}
              >
                Senda hlekk
              </Button>
              <button
                type="button"
                className={`${linkButton} self-start`}
                onClick={() => go('signin')}
              >
                Til baka í innskráningu
              </button>
            </form>
          )}

          {mode === 'reset-sent' && (
            <div className="flex flex-col gap-4">
              <p role="status" className="m-0 text-sm leading-relaxed text-slate-600">
                Ef aðgangur er til á <strong className="text-slate-900">{email}</strong> höfum við
                sent þangað hlekk til að velja nýtt lykilorð. Athugaðu líka ruslpóstinn.
              </p>
              <Button
                type="button"
                className="w-full justify-center text-sm font-semibold"
                onClick={() => go('signin')}
              >
                Til baka í innskráningu
              </Button>
            </div>
          )}

          {mode === 'verify' && (
            <div className="flex flex-col gap-4">
              <p className="m-0 text-sm leading-relaxed text-slate-600">
                Netfangið <strong className="text-slate-900">{email}</strong> er óstaðfest. Smelltu
                á hlekkinn í póstinum frá okkur og komdu svo aftur hingað. Finnirðu engan póst
                skaltu athuga ruslpóstinn eða velja „Senda aftur“.
              </p>
              {messages}
              <Button
                type="button"
                className="w-full justify-center text-sm font-semibold"
                loading={loading}
                onClick={handleCheckVerified}
              >
                Ég hef staðfest netfangið
              </Button>
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <button
                  type="button"
                  className={`${linkButton} disabled:cursor-not-allowed disabled:text-slate-400 disabled:no-underline`}
                  onClick={handleResendVerification}
                  disabled={loading}
                >
                  Senda aftur
                </button>
                <button type="button" className={linkButton} onClick={handleUseAnotherAccount}>
                  Nota annan aðgang
                </button>
              </div>
            </div>
          )}
        </div>

        <p className="mt-[22px] text-center text-[13px] leading-normal text-slate-400">
          Með því að halda áfram samþykkir þú skilmála og persónuverndarstefnu Birtings.
        </p>
      </div>
    </div>
  );
}

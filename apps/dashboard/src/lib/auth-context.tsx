import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { onAuthStateChanged, signOut as fbSignOut, type User } from 'firebase/auth';
import { auth } from './firebase';
import { apiFetch } from './api';

interface AuthState {
  user: User | null;
  admin: boolean;
  loading: boolean;
  signOut: () => Promise<void>;
  refreshAdmin: () => Promise<void>;
}

const AuthCtx = createContext<AuthState | null>(null);

// How long the first paint may wait for the admin lookup. Past this the
// dashboard renders as "not admin" rather than sit on the loader behind a
// slow or hung API; the lookup's own answer is then dropped.
const ADMIN_LOOKUP_TIMEOUT_MS = 4000;

/**
 * The server decides who is an admin (apps/api/src/lib/auth.ts). This flag
 * only decides whether the admin UI is offered — the API is the real gate —
 * so the dashboard asks the API rather than keeping its own copy of the list.
 * Until 2026-12 the list was baked into the bundle as VITE_ADMIN_EMAILS,
 * which published the admin addresses to every visitor and could drift from
 * the server's ADMIN_EMAILS. A failed or slow lookup (offline, unverified
 * email, timeout) means "not admin".
 */
async function resolveAdmin(u: User): Promise<boolean> {
  try {
    const tokenResult = await u.getIdTokenResult(true); // force refresh to get latest claims
    if (tokenResult.claims.admin) return true;
    const timeout = new Promise<{ admin?: boolean }>((resolve) =>
      setTimeout(() => resolve({ admin: false }), ADMIN_LOOKUP_TIMEOUT_MS),
    );
    const me = await Promise.race([apiFetch<{ admin?: boolean }>('/v1/me'), timeout]);
    return me.admin === true;
  } catch {
    return false;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [admin, setAdmin] = useState<boolean>(false);
  const [loading, setLoading] = useState(true);
  // Every auth change and every manual refresh takes a new number; a lookup
  // only applies its answer if it is still the latest. Without this, admin
  // A's in-flight lookup could resolve after A signed out and hand the admin
  // UI to whoever signs in next on the same tab.
  const lookupSeq = useRef(0);
  const currentUser = useRef<User | null>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      const seq = ++lookupSeq.current;
      currentUser.current = u;
      setUser(u);
      if (!u) {
        setAdmin(false);
        setLoading(false);
        return;
      }
      const isAdmin = await resolveAdmin(u);
      if (seq !== lookupSeq.current) return;
      setAdmin(isAdmin);
      setLoading(false);
    });
    return () => unsub();
  }, []);

  // For the moments the answer can change without an auth-state event — an
  // admin verifying their email in this session is "unverified" (401 from the
  // API) one second and an admin the next.
  const refreshAdmin = useCallback(async () => {
    const u = currentUser.current;
    if (!u) return;
    const seq = ++lookupSeq.current;
    const isAdmin = await resolveAdmin(u);
    if (seq !== lookupSeq.current) return;
    setAdmin(isAdmin);
    setLoading(false);
  }, []);

  const signOut = async () => {
    localStorage.removeItem('ada_last_role');
    lookupSeq.current++;
    currentUser.current = null;
    setUser(null);
    setAdmin(false);
    await fbSignOut(auth);
  };

  return (
    <AuthCtx.Provider value={{ user, admin, loading, signOut, refreshAdmin }}>
      {children}
    </AuthCtx.Provider>
  );
}

export function useAuth(): AuthState {
  const v = useContext(AuthCtx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { onAuthStateChanged, signOut as fbSignOut, type User } from 'firebase/auth';
import { auth } from './firebase';
import { apiFetch } from './api';

interface AuthState {
  user: User | null;
  admin: boolean;
  loading: boolean;
  signOut: () => Promise<void>;
}

const AuthCtx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [admin, setAdmin] = useState<boolean>(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      setUser(u);
      if (u) {
        try {
          const tokenResult = await u.getIdTokenResult(true); // force refresh to get latest claims

          // The server decides who is an admin (apps/api/src/lib/auth.ts). This
          // flag only decides whether the admin UI is offered — the API is the
          // real gate — so the dashboard asks the API rather than keeping its
          // own copy of the list. Until 2026-12 the list was baked into the
          // bundle as VITE_ADMIN_EMAILS, which published the admin addresses
          // to every visitor and could drift from the server's ADMIN_EMAILS.
          // A failed lookup (offline, unverified email) means "not admin".
          let isAdmin = !!tokenResult.claims.admin;
          if (!isAdmin) {
            try {
              const me = await apiFetch<{ admin?: boolean }>('/v1/me');
              isAdmin = me.admin === true;
            } catch {
              isAdmin = false;
            }
          }

          setAdmin(isAdmin);
        } catch {
          setAdmin(false);
        }
      } else {
        setAdmin(false);
      }
      setLoading(false);
    });
    return () => unsub();
  }, []);

  const signOut = async () => {
    localStorage.removeItem('ada_last_role');
    setUser(null);
    setAdmin(false);
    await fbSignOut(auth);
  };

  return <AuthCtx.Provider value={{ user, admin, loading, signOut }}>{children}</AuthCtx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(AuthCtx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}

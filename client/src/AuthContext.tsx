import { createContext, ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { api, onSignedOut } from './api/client';

export interface User {
  id: string;
  name: string;
  email: string;
}

interface AuthContextValue {
  user: User | null;
  /** True while the first load asks the API who is signed in. */
  checking: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string, organizationName: string) => Promise<void>;
  logout: () => Promise<void>;
  /** The dashboard is showing sample data and no account is involved. */
  sample?: boolean;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * The session is an HttpOnly cookie, which this code cannot see. This flag only remembers that a
 * sign-in happened, so visitors to the website do not trigger a request that is bound to fail.
 */
const HINT = 'relay:signed-in';
const hint = {
  get: () => { try { return localStorage.getItem(HINT) === '1'; } catch { return false; } },
  set: (on: boolean) => { try { if (on) localStorage.setItem(HINT, '1'); else localStorage.removeItem(HINT); } catch { /* storage is off */ } },
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(hint.get);

  useEffect(() => {
    // Before cookie sessions, the token itself was kept here.
    try { localStorage.removeItem('token'); localStorage.removeItem('user'); } catch { /* storage is off */ }
    onSignedOut(() => { hint.set(false); setUser(null); });
    if (!hint.get()) return;
    api.get('/api/auth/me')
      .then((res) => setUser(res?.user ?? null))
      .catch(() => undefined)
      .finally(() => setChecking(false));
  }, []);

  const value = useMemo<AuthContextValue>(() => {
    const enter = (res: { user: User }) => { hint.set(true); setUser(res.user); };
    return {
      user,
      checking,
      login: async (email, password) => enter(await api.post('/api/auth/login', { email, password })),
      register: async (name, email, password, organization_name) =>
        enter(await api.post('/api/auth/register', { name, email, password, organization_name })),
      logout: async () => {
        // Even if the API cannot be reached, this browser should stop acting signed in.
        await api.post('/api/auth/logout').catch(() => undefined);
        hint.set(false);
        setUser(null);
      },
    };
  }, [user, checking]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

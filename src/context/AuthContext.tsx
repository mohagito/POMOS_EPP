import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { Auth, User } from 'firebase/auth';
import { AccountRole } from '../types/index.ts';
import type { WorkspaceSnapshotResponse } from '../services/stockService.ts';

interface FirebaseRuntime {
  auth: Auth;
  signOut: (auth: Auth) => Promise<void>;
}

export interface VerifiedAccountProfile {
  id: number;
  uid: string;
  email: string;
  role: AccountRole;
}

interface AuthContextValue {
  user: User | null;
  profile: VerifiedAccountProfile | null;
  accountRole: AccountRole | null;
  loading: boolean;
  authError: string | null;
  getToken: () => Promise<string | null>;
  consumeInitialSnapshot: () => WorkspaceSnapshotResponse | null;
  refreshProfile: () => Promise<VerifiedAccountProfile | null>;
  signInWithPin: (pin: string) => Promise<boolean>;
  signInWithUsername: (username: string, password: string) => Promise<void>;
  signOutOperator: () => Promise<void>;
  clearAuthError: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<VerifiedAccountProfile | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // In-memory signed bearer token (never stored in localStorage)
  const memoryTokenRef = useRef<string | null>(null);
  const initialSnapshotRef = useRef<WorkspaceSnapshotResponse | null>(null);
  const firebaseRuntimeRef = useRef<FirebaseRuntime | null>(null);

  // Purge any legacy client-side role key from localStorage so it is never used
  useEffect(() => {
    try {
      window.localStorage.removeItem('pomos_active_account_role');
    } catch {
      // ignore storage access errors
    }
  }, []);

  const verifyTokenWithBackend = useCallback(
    async (bearerToken: string): Promise<VerifiedAccountProfile | null> => {
      try {
        const res = await fetch('/api/auth/me', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${bearerToken}`,
          },
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          memoryTokenRef.current = null;
          if (firebaseRuntimeRef.current) {
            await firebaseRuntimeRef.current
              .signOut(firebaseRuntimeRef.current.auth)
              .catch(() => {});
          }
          setUser(null);
          setProfile(null);
          throw new Error(
            errData.error || 'Account is not authorized for POMOS access.'
          );
        }

        const data = await res.json();
        const verifiedRole: AccountRole =
          data.role === 'MANAGER' ? 'MANAGER' : 'OPERATOR';

        const verifiedProfile: VerifiedAccountProfile = {
          id: Number(data.id),
          uid: String(data.uid),
          email: String(data.email || ''),
          role: verifiedRole,
        };

        setProfile(verifiedProfile);
        setAuthError(null);
        return verifiedProfile;
      } catch (err: any) {
        console.error('Backend profile verification failed:', err);
        setProfile(null);
        setAuthError(
          err?.message || 'Unable to verify account role from server.'
        );
        return null;
      }
    },
    []
  );

  // Lazily load Firebase Auth SDK in the background so initial Login UI paints immediately
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    Promise.all([import('firebase/auth'), import('../lib/firebase.ts')])
      .then(([firebaseAuthMod, firebaseConfigMod]) => {
        if (cancelled) return;
        const { onAuthStateChanged, signOut } = firebaseAuthMod;
        const { auth } = firebaseConfigMod;
        firebaseRuntimeRef.current = { auth, signOut };

        unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
          if (cancelled) return;
          setUser(currentUser);
          if (!currentUser) {
            if (!memoryTokenRef.current) {
              setProfile(null);
            }
            setLoading(false);
            return;
          }

          setLoading(true);
          try {
            const token = await currentUser.getIdToken();
            await verifyTokenWithBackend(token);
          } catch {
            setProfile(null);
          } finally {
            setLoading(false);
          }
        });
      })
      .catch(() => {
        // Primary POMOS username/password auth works independently of Firebase Auth SDK
      });

    return () => {
      cancelled = true;
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, [verifyTokenWithBackend]);

  const getToken = useCallback(async (): Promise<string | null> => {
    if (memoryTokenRef.current) {
      return memoryTokenRef.current;
    }
    const currentUser = firebaseRuntimeRef.current?.auth.currentUser;
    if (!currentUser) return null;
    try {
      return await currentUser.getIdToken();
    } catch {
      return null;
    }
  }, []);

  const consumeInitialSnapshot =
    useCallback((): WorkspaceSnapshotResponse | null => {
      const snapshot = initialSnapshotRef.current;
      initialSnapshotRef.current = null;
      return snapshot;
    }, []);

  const refreshProfile =
    useCallback(async (): Promise<VerifiedAccountProfile | null> => {
      const token = await getToken();
      if (!token) {
        setProfile(null);
        return null;
      }
      return await verifyTokenWithBackend(token);
    }, [getToken, verifyTokenWithBackend]);

  const signInWithPin = async (pin: string): Promise<boolean> => {
    setAuthError(null);
    const cleanPin = pin.trim();
    if (!cleanPin) {
      setAuthError('Please enter your PIN.');
      return false;
    }

    try {
      const loginRes = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          pin: cleanPin,
          includeSnapshot: true,
        }),
      });

      const loginData = await loginRes.json().catch(() => ({}));
      if (!loginRes.ok || !loginData.token) {
        if (typeof loginData.error === 'string' && loginData.error.trim()) {
          setAuthError(loginData.error.trim());
        } else if (loginRes.status === 401) {
          setAuthError('Invalid PIN. Please try again.');
        } else if (loginRes.status === 404) {
          setAuthError(
            'Authentication service is unavailable (404). Verify that the POMOS API backend is deployed.'
          );
        } else if (loginRes.status === 429) {
          setAuthError(
            'Too many PIN attempts. Please wait a minute and try again.'
          );
        } else if (loginRes.status >= 500) {
          setAuthError(
            'Server error while signing in. Check database and environment variable configuration.'
          );
        } else {
          setAuthError('Unable to sign in right now. Please try again.');
        }
        return false;
      }

      memoryTokenRef.current = String(loginData.token);
      initialSnapshotRef.current =
        loginData.snapshot && typeof loginData.snapshot === 'object'
          ? (loginData.snapshot as WorkspaceSnapshotResponse)
          : null;

      if (loginData.user && loginData.user.uid && loginData.user.email) {
        const verifiedRole: AccountRole =
          loginData.user.role === 'MANAGER' ? 'MANAGER' : 'OPERATOR';
        setProfile({
          id: Number(loginData.user.id),
          uid: String(loginData.user.uid),
          email: String(loginData.user.email),
          role: verifiedRole,
        });
        setAuthError(null);
        return true;
      }

      const verified = await verifyTokenWithBackend(memoryTokenRef.current);
      return Boolean(verified);
    } catch {
      setAuthError(
        'Unable to reach the authentication server. Please check your connection and try again.'
      );
      return false;
    }
  };

  const signInWithUsername = async (username: string, password: string) => {
    setAuthError(null);
    const cleanUsername = username.trim();
    if (!cleanUsername || !password) {
      setAuthError('Please enter both your username and password.');
      return;
    }

    try {
      const loginRes = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: cleanUsername,
          password,
          includeSnapshot: true,
        }),
      });

      const loginData = await loginRes.json().catch(() => ({}));
      if (!loginRes.ok || !loginData.token) {
        if (typeof loginData.error === 'string' && loginData.error.trim()) {
          setAuthError(loginData.error.trim());
        } else if (loginRes.status === 401) {
          setAuthError('Invalid username or password.');
        } else if (loginRes.status === 404) {
          setAuthError(
            'Authentication service is unavailable (404). Verify that the POMOS API backend is deployed.'
          );
        } else if (loginRes.status === 429) {
          setAuthError(
            'Too many sign-in attempts. Please wait a moment and try again.'
          );
        } else if (loginRes.status >= 500) {
          setAuthError(
            'Server error while signing in. Check database and environment variable configuration.'
          );
        } else {
          setAuthError('Unable to sign in right now. Please try again.');
        }
        return;
      }

      memoryTokenRef.current = String(loginData.token);
      initialSnapshotRef.current =
        loginData.snapshot && typeof loginData.snapshot === 'object'
          ? (loginData.snapshot as WorkspaceSnapshotResponse)
          : null;

      // Use authoritative PostgreSQL profile + bundled snapshot returned directly by POST /api/auth/login
      // to transition to a fully hydrated dashboard in 1 HTTP round-trip
      if (loginData.user && loginData.user.uid && loginData.user.email) {
        const verifiedRole: AccountRole =
          loginData.user.role === 'MANAGER' ? 'MANAGER' : 'OPERATOR';
        setProfile({
          id: Number(loginData.user.id),
          uid: String(loginData.user.uid),
          email: String(loginData.user.email),
          role: verifiedRole,
        });
        setAuthError(null);
        return;
      }

      await verifyTokenWithBackend(memoryTokenRef.current);
    } catch {
      setAuthError(
        'Unable to reach the authentication server. Please check your connection and try again.'
      );
    }
  };

  const signOutOperator = async () => {
    setAuthError(null);
    const tokenToRevoke = memoryTokenRef.current;
    memoryTokenRef.current = null;
    initialSnapshotRef.current = null;
    setProfile(null);
    setUser(null);

    if (tokenToRevoke) {
      void fetch('/api/auth/logout', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenToRevoke}`,
        },
        keepalive: true,
      }).catch(() => {});
    }

    try {
      if (firebaseRuntimeRef.current) {
        await firebaseRuntimeRef.current.signOut(
          firebaseRuntimeRef.current.auth
        );
      }
    } catch (err: any) {
      setAuthError(err?.message || 'Sign-out failed.');
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        accountRole: profile?.role ?? null,
        loading,
        authError,
        getToken,
        consumeInitialSnapshot,
        refreshProfile,
        signInWithPin,
        signInWithUsername,
        signOutOperator,
        clearAuthError: () => setAuthError(null),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}

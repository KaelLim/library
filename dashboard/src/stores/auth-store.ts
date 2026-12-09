import { supabase } from '../services/supabase.js';
import type { User, Session } from '@supabase/supabase-js';

type AuthCallback = (isAuthenticated: boolean) => void;

const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || '';
const WORKER_URL = import.meta.env.VITE_WORKER_URL || '/worker';

class AuthStore {
  private _user: User | null = null;
  private _session: Session | null = null;
  private _isAllowed = false;
  private _initialized = false;
  private _listeners: AuthCallback[] = [];

  get user(): User | null {
    return this._user;
  }

  get session(): Session | null {
    return this._session;
  }

  get isAuthenticated(): boolean {
    return this._user !== null && this._isAllowed;
  }

  get isInitialized(): boolean {
    return this._initialized;
  }

  get userEmail(): string | null {
    return this._user?.email ?? null;
  }

  async initialize(): Promise<void> {
    if (this._initialized) return;

    const {
      data: { session },
    } = await supabase.auth.getSession();

    if (session) {
      const validSession = await this.validateSession(session);

      if (!validSession) {
        console.warn('[Auth] Session expired, clearing');
        this.clearState();
        this._initialized = true;
        return;
      }

      this._session = validSession;
      this._user = validSession.user;
      try {
        this._isAllowed = await this.checkAllowedUser(validSession);
      } catch (error) {
        // worker 不可用（503/網路）：維持未授權狀態，不中斷初始化
        console.error('[Auth] allowed-user check failed:', error);
      }
    }

    // Listen for auth changes
    supabase.auth.onAuthStateChange(async (event, session) => {
      this._session = session;
      this._user = session?.user ?? null;

      // TOKEN_REFRESHED 只是 JWT 刷新，不需要重新查詢 allowed_users
      if (event === 'TOKEN_REFRESHED') {
        return;
      }

      try {
        if (session?.user?.email) {
          this._isAllowed = await this.checkAllowedUser(session);
        } else {
          this._isAllowed = false;
        }
      } catch (error) {
        console.error('Auth state change error:', error);
        return;
      }

      this.notifyListeners();
    });

    this._initialized = true;
  }

  /**
   * 用 raw fetch 驗證 session（繞過 Supabase client 避免 lock）
   * 返回有效的 session 或 null
   */
  private async validateSession(session: Session): Promise<Session | null> {
    try {
      const resp = await fetch('/auth/v1/user', {
        headers: {
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

      if (resp.ok) return session;

      // Access token 無效，嘗試 refresh
      if (resp.status === 401 && session.refresh_token) {
        const refreshResp = await fetch('/auth/v1/token?grant_type=refresh_token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'apikey': SUPABASE_ANON_KEY,
          },
          body: JSON.stringify({ refresh_token: session.refresh_token }),
        });

        if (refreshResp.ok) {
          const tokens = await refreshResp.json();
          await supabase.auth.setSession({
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
          });
          const { data } = await supabase.auth.getSession();
          return data.session;
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * 經 worker `GET /worker/me` 確認是否為 allowed_users（is_active）。
   * 200 → true；401/403 → false；其他（503、網路錯）→ throw（呼叫端保持原狀態）
   */
  private async checkAllowedUser(session: Session): Promise<boolean> {
    if (!session.user?.email) return false;

    const resp = await fetch(`${WORKER_URL}/me`, {
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${session.access_token}`,
      },
    });

    if (resp.ok) return true;
    if (resp.status === 401 || resp.status === 403) return false;
    throw new Error(`Allowed-user check failed with status ${resp.status}`);
  }

  private clearState(): void {
    // 清除 sessionStorage 中的 Supabase session
    Object.keys(sessionStorage)
      .filter((k) => k.startsWith('sb-'))
      .forEach((k) => sessionStorage.removeItem(k));
    this._session = null;
    this._user = null;
    this._isAllowed = false;
  }

  async signInWithGoogle(): Promise<{ error?: string }> {
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: window.location.origin,
      },
    });

    if (error) {
      return { error: error.message };
    }

    return {};
  }

  async signOut(): Promise<void> {
    await supabase.auth.signOut();
    this.clearState();
    this.notifyListeners();
  }

  subscribe(callback: AuthCallback): () => void {
    this._listeners.push(callback);
    return () => {
      this._listeners = this._listeners.filter((l) => l !== callback);
    };
  }

  private notifyListeners(): void {
    for (const listener of this._listeners) {
      listener(this.isAuthenticated);
    }
  }
}

export const authStore = new AuthStore();

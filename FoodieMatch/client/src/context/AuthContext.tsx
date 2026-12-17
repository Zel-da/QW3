import { createContext, useContext, useState, useEffect, ReactNode, useCallback, useMemo } from 'react';
import { apiRequest } from '@/lib/queryClient';

interface AuthUser {
  id: string;
  username: string;
  name?: string | null;
  role: string;
  teamId?: number | null;
  site?: string | null;
  sites?: string[]; // 다중 사이트 접근 가능 목록
  // impersonation 상태 (ADMIN이 다른 사용자로 로그인 중일 때 세팅됨)
  impersonating?: {
    asUser: { id: string; name?: string | null; username: string; role: string };
    originalAdmin: { id: string; username: string; role: string; name?: string | null };
  } | null;
}

interface AuthContextType {
  user: AuthUser | null;
  isLoading: boolean;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const refreshUser = useCallback(async () => {
    setIsLoading(true);
    try {
      const response = await fetch('/api/auth/me', { credentials: 'include' });
      if (response.ok) {
        const userData = await response.json();
        setUser(userData);
        localStorage.setItem('currentUserId', userData.id);
      } else {
        setUser(null);
        localStorage.removeItem('currentUserId');
      }
    } catch (error) {
      setUser(null);
      localStorage.removeItem('currentUserId');
      console.error('Failed to fetch user status', error);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshUser();
  }, [refreshUser]);

  const logout = useCallback(async () => {
    try {
      await apiRequest('POST', '/api/auth/logout');
      setUser(null);
      localStorage.removeItem('currentUserId');
      // Redirect to homepage after logout
      window.location.href = '/';
    } catch (error) {
      console.error('Logout failed', error);
    }
  }, []);

  // Provider value는 useMemo로 안정화 — 이전엔 매 렌더마다 새 객체가 생겨
  // 거의 모든 페이지가 재렌더 트리거됨
  const value = useMemo(
    () => ({ user, isLoading, logout, refreshUser }),
    [user, isLoading, logout, refreshUser]
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

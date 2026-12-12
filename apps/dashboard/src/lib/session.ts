import { useQuery } from '@tanstack/react-query';

import { ApiError, get, setCsrfToken } from './api.ts';
import type { Session } from './types.ts';

export const SESSION_KEY = ['session'] as const;

/** The signed-in user (ADR-024); null when signed out. Keeps the CSRF token current. */
export async function fetchSession(): Promise<Session | null> {
  try {
    const session = await get<Session>('/v1/auth/session');
    setCsrfToken(session.csrf_token);
    return session;
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      setCsrfToken(null);
      return null;
    }
    throw error;
  }
}

export function useSession() {
  return useQuery({ queryKey: SESSION_KEY, queryFn: fetchSession, staleTime: 60_000 });
}

/**
 * Dashboard sessions (LLD 6 §1, LLD 1 §3.1, ADR-024): a random 256-bit token in an HttpOnly
 * cookie, stored only as its SHA-256; a CSRF token the dashboard sends back on every write. The
 * session ends 30 minutes after the last request and 12 hours after sign-in, whichever is first.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { deleteSession, extendSession } from '@meterline/db';
import type { Db } from '@meterline/db';
import type { Clock } from '@meterline/domain';

import { ApiProblem } from '../http/problem.ts';

export const SESSION_COOKIE = 'ml_session';
export const IDLE_MS = 30 * 60_000;
export const ABSOLUTE_MS = 12 * 3_600_000;
/** Activity moves the idle expiry at most once a minute: one write per minute, not per request. */
const EXTEND_AFTER_MS = 60_000;

export interface NewSession {
  token: string;
  id: Buffer;
  csrfToken: string;
  expiresAt: Date;
}

export function sessionId(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

export function newSession(nowMs: number): NewSession {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    id: sessionId(token),
    csrfToken: randomBytes(24).toString('base64url'),
    expiresAt: new Date(nowMs + IDLE_MS),
  };
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${String(ABSOLUTE_MS / 1000)}`;
}

export const CLEARED_COOKIE = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export function cookieToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === SESSION_COOKIE) {
      const value = rest.join('=');
      return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
    }
  }
  return null;
}

export interface SessionPrincipal {
  tenantId: string;
  userId: string;
  sessionId: Buffer;
  csrfToken: string;
  expiresAt: Date;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function sameToken(sent: string, expected: string): boolean {
  const a = Buffer.from(sent);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SessionAuthenticator {
  /** The session of this request, or an ApiProblem: unauthorized, or csrf_failed on a write. */
  authenticate(req: IncomingMessage): Promise<SessionPrincipal>;
}

export function createSessionAuthenticator(deps: { db: Db; clock: Clock }): SessionAuthenticator {
  return {
    async authenticate(req) {
      const token = cookieToken(req.headers.cookie);
      if (token === null) throw new ApiProblem('unauthorized', 'sign in to the dashboard');
      const id = sessionId(token);
      const session = await deps.db.resolveSession(id);
      const now = deps.clock.nowMs();
      if (session === null) throw new ApiProblem('unauthorized', 'the session has ended');
      const absoluteEnd = session.createdAt.getTime() + ABSOLUTE_MS;
      if (session.expiresAt.getTime() <= now || absoluteEnd <= now) {
        await deps.db.withTenantTx(session.tenantId, (tx) =>
          deleteSession(tx, session.tenantId, id),
        );
        throw new ApiProblem('unauthorized', 'the session has ended');
      }
      if (!SAFE_METHODS.has(req.method ?? 'GET')) {
        const header = req.headers['x-csrf-token'];
        const sent = Array.isArray(header) ? header[0] : header;
        if (sent === undefined || !sameToken(sent, session.csrfToken)) {
          throw new ApiProblem('csrf_failed');
        }
      }
      let expiresAt = session.expiresAt;
      const next = new Date(Math.min(now + IDLE_MS, absoluteEnd));
      if (next.getTime() - expiresAt.getTime() >= EXTEND_AFTER_MS) {
        await deps.db.withTenantTx(session.tenantId, (tx) =>
          extendSession(tx, session.tenantId, id, next),
        );
        expiresAt = next;
      }
      return {
        tenantId: session.tenantId,
        userId: session.userId,
        sessionId: id,
        csrfToken: session.csrfToken,
        expiresAt,
      };
    },
  };
}

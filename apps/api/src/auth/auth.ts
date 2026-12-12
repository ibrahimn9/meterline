/**
 * Dashboard sign-up, sign-in and sign-out (FR-TEN-01/02, LLD 6 §2, ADR-024). Brute force is held
 * back three ways (NFR-SEC-08): a rate limit per client address, a 15-minute failure window per
 * email that locks the account at 10 failures, and the same Argon2id cost for unknown emails.
 */
import { randomInt } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import { loginSchema, signupSchema } from '@meterline/contracts';
import {
  adminUser,
  clearLoginFailures,
  createTenantWithAdmin,
  deleteSession,
  insertSession,
  recordAudit,
  recordLoginFailure,
  tenantProfile,
  uuidv7,
} from '@meterline/db';
import type { Tx } from '@meterline/db';
import { LOGIN_MAX_FAILURES, LOGIN_WINDOW_SECONDS } from '@meterline/redis';

import { parseBody, readEmptyBody, readJsonBody } from '../http/body.ts';
import { contextOf, principalOf, requestIdOf } from '../http/context.ts';
import { SessionGuard, WIRED } from '../http/guard.ts';
import { ApiProblem } from '../http/problem.ts';
import { sendJson } from '../http/write.ts';
import { AUTH_RATE_LIMIT } from '../wire.ts';
import type { WiredApi } from '../wire.ts';
import { DUMMY_HASH, hashPassword, verifyPassword } from './passwords.ts';
import { CLEARED_COOKIE, newSession, sessionCookie } from './sessions.ts';
import type { NewSession } from './sessions.ts';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Behind the local nginx (tech spec §8) the peer is loopback and the client is in X-Forwarded-For. */
export function clientAddress(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? 'unknown';
  const forwarded = req.headers['x-forwarded-for'];
  if (LOOPBACK.has(peer) && typeof forwarded === 'string') {
    const first = forwarded.split(',')[0]?.trim();
    if (first !== undefined && first !== '') return first;
  }
  return peer;
}

/** LLD 4 §5: 2–8 capitals or digits, from the company name when the tenant names none. */
export function derivePrefix(companyName: string, attempt: number): string {
  const letters = companyName.toUpperCase().replaceAll(/[^A-Z0-9]/g, '');
  const base = (letters.length >= 2 ? letters : `ML${letters}`).slice(0, attempt === 0 ? 8 : 5);
  return attempt === 0 ? base : `${base}${String(randomInt(100, 1000))}`;
}

const isUnique = (error: unknown, constraint: string) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === '23505' &&
  (error as { constraint?: unknown }).constraint === constraint;

@Controller('v1/auth')
export class AuthController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  private async limitAddress(req: IncomingMessage): Promise<void> {
    const taken = await this.wired.authLimiter.take(clientAddress(req), 1, AUTH_RATE_LIMIT);
    if (!taken.allowed) {
      const problem = new ApiProblem('rate_limited', 'too many sign-in attempts from this address');
      problem.retryAfterSeconds = taken.retryAfterSeconds;
      throw problem;
    }
  }

  private async render(
    tx: Tx,
    tenantId: string,
    userId: string,
    session: { csrfToken: string; expiresAt: Date },
  ): Promise<string> {
    const [user, tenant] = await Promise.all([
      adminUser(tx, tenantId, userId),
      tenantProfile(tx, tenantId),
    ]);
    if (user === null || tenant === null) throw new ApiProblem('unauthorized');
    return JSON.stringify({
      user: { id: user.id, email: user.email },
      tenant: {
        id: tenant.id,
        name: tenant.name,
        invoice_prefix: tenant.invoicePrefix,
        grace_hours: tenant.graceHours,
        created_at: tenant.createdAt.toISOString(),
      },
      csrf_token: session.csrfToken,
      expires_at: session.expiresAt.toISOString(),
      test_mode: !this.wired.liveMode,
    });
  }

  private startSession(tx: Tx, tenantId: string, userId: string): Promise<NewSession> {
    const session = newSession(this.wired.clock.nowMs());
    return insertSession(tx, tenantId, {
      id: session.id,
      userId,
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt,
    }).then(() => session);
  }

  /** FR-TEN-01: the tenant, its first admin and a session, in one transaction. */
  @Post('signup')
  async signup(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    contextOf(req, res, this.wired.logger);
    await this.limitAddress(req);
    const body = await readJsonBody(req);
    const input = parseBody(signupSchema, body.value);
    const passwordHash = await hashPassword(input.password);
    for (let attempt = 0; ; attempt += 1) {
      const tenantId = uuidv7(this.wired.clock.nowMs());
      const invoicePrefix = input.invoice_prefix ?? derivePrefix(input.company_name, attempt);
      try {
        const { token, body: rendered } = await this.wired.db.withTenantTx(tenantId, async (tx) => {
          const { userId } = await createTenantWithAdmin(tx, {
            tenantId,
            name: input.company_name,
            invoicePrefix,
            email: input.email,
            passwordHash,
          });
          const session = await this.startSession(tx, tenantId, userId);
          await recordAudit(tx, tenantId, {
            actorType: 'user',
            actorId: userId,
            action: 'tenant.created',
            targetType: 'tenant',
            targetId: tenantId,
            before: null,
            after: { name: input.company_name, invoice_prefix: invoicePrefix },
            requestId: requestIdOf(req),
          });
          return { token: session.token, body: await this.render(tx, tenantId, userId, session) };
        });
        res.setHeader('Set-Cookie', sessionCookie(token));
        sendJson(res, { status: 201, body: rendered });
        return;
      } catch (error) {
        if (isUnique(error, 'admin_users_email_key')) {
          throw new ApiProblem('email_taken', 'sign in instead, or use another email');
        }
        if (isUnique(error, 'tenants_invoice_prefix_key')) {
          // A prefix the tenant chose is theirs to change; a derived one gets digits appended.
          if (input.invoice_prefix !== undefined || attempt >= 4) {
            throw new ApiProblem('invoice_prefix_taken', 'choose another invoice_prefix');
          }
          continue;
        }
        throw error;
      }
    }
  }

  /** FR-TEN-02, NFR-SEC-08. Every failure answers the same 401, whether the email exists or not. */
  @Post('login')
  async login(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    contextOf(req, res, this.wired.logger);
    await this.limitAddress(req);
    const body = await readJsonBody(req);
    const { email, password } = parseBody(loginSchema, body.value);
    const now = this.wired.clock.nowMs();
    const locked = () => {
      const problem = new ApiProblem('login_locked', 'try again in 15 minutes');
      problem.retryAfterSeconds = LOGIN_WINDOW_SECONDS;
      return problem;
    };
    if ((await this.wired.loginThrottle.failures(email)) >= LOGIN_MAX_FAILURES) throw locked();
    const login = await this.wired.db.resolveLogin(email);
    if (login !== null && login.lockedUntil !== null && login.lockedUntil.getTime() > now) {
      throw locked();
    }
    const valid = await verifyPassword(password, login?.passwordHash ?? DUMMY_HASH);
    if (login === null || !valid) {
      const failures = await this.wired.loginThrottle.recordFailure(email);
      if (login !== null) {
        const lockedUntil =
          failures >= LOGIN_MAX_FAILURES ? new Date(now + LOGIN_WINDOW_SECONDS * 1000) : null;
        await this.wired.db.withTenantTx(login.tenantId, async (tx) => {
          await recordLoginFailure(tx, login.tenantId, login.userId, { failures, lockedUntil });
          if (lockedUntil !== null) {
            await recordAudit(tx, login.tenantId, {
              actorType: 'system',
              actorId: 'api',
              action: 'admin_user.locked',
              targetType: 'admin_user',
              targetId: login.userId,
              before: null,
              after: { locked_until: lockedUntil.toISOString(), failures },
              requestId: requestIdOf(req),
            });
          }
        });
      }
      throw new ApiProblem('invalid_credentials');
    }
    await this.wired.loginThrottle.clear(email);
    const { token, rendered } = await this.wired.db.withTenantTx(login.tenantId, async (tx) => {
      await clearLoginFailures(tx, login.tenantId, login.userId);
      const session = await this.startSession(tx, login.tenantId, login.userId);
      await recordAudit(tx, login.tenantId, {
        actorType: 'user',
        actorId: login.userId,
        action: 'admin_user.signed_in',
        targetType: 'admin_user',
        targetId: login.userId,
        before: null,
        after: null,
        requestId: requestIdOf(req),
      });
      return {
        token: session.token,
        rendered: await this.render(tx, login.tenantId, login.userId, session),
      };
    });
    res.setHeader('Set-Cookie', sessionCookie(token));
    sendJson(res, { status: 200, body: rendered });
  }

  @Post('logout')
  @UseGuards(SessionGuard)
  async logout(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    await readEmptyBody(req);
    const { tenantId, session } = principalOf(req);
    if (session !== null) {
      await this.wired.db.withTenantTx(tenantId, (tx) =>
        deleteSession(tx, tenantId, session.sessionId),
      );
    }
    res.setHeader('Set-Cookie', CLEARED_COOKIE);
    sendJson(res, { status: 200, body: JSON.stringify({ status: 'logged_out' }) });
  }

  @Get('session')
  @UseGuards(SessionGuard)
  async current(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId, actorId, session } = principalOf(req);
    if (session === null) throw new ApiProblem('session_required');
    const body = await this.wired.db.withTenantTx(tenantId, (tx) =>
      this.render(tx, tenantId, actorId, session),
    );
    sendJson(res, { status: 200, body });
  }
}

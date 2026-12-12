import type { IncomingMessage, ServerResponse } from 'node:http';

import { Inject, Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';

import { MANAGEMENT_RATE_LIMIT } from '../wire.ts';
import type { WiredApi } from '../wire.ts';
import { contextOf } from './context.ts';
import type { Principal } from './context.ts';
import { ApiProblem } from './problem.ts';

/** Injection token of the wired api (see wire.ts). */
export const WIRED = Symbol('WiredApi');

// Constructor parameters carry explicit @Inject tokens, so dependency injection never relies on
// emitDecoratorMetadata (which the test transform does not produce).

async function authenticate(wired: WiredApi, req: IncomingMessage): Promise<Principal> {
  if (req.headers.authorization !== undefined) {
    const outcome = await wired.authenticator.authenticate(req.headers.authorization);
    if (!outcome.ok) throw new ApiProblem(outcome.code);
    return {
      tenantId: outcome.key.tenantId,
      actorType: 'api_key',
      actorId: outcome.key.keyId,
      session: null,
    };
  }
  const session = await wired.sessions.authenticate(req);
  return { tenantId: session.tenantId, actorType: 'user', actorId: session.userId, session };
}

async function admit(wired: WiredApi, context: ExecutionContext, sessionOnly: boolean) {
  const http = context.switchToHttp();
  const req = http.getRequest<IncomingMessage>();
  const ctx = contextOf(req, http.getResponse<ServerResponse>(), wired.logger);
  const principal = await authenticate(wired, req);
  if (sessionOnly && principal.session === null) {
    // LLD 6 §2: a leaked admin key must not be able to mint keys.
    throw new ApiProblem('session_required', 'manage API keys from the dashboard');
  }
  ctx.principal = principal;
  // LLD 6 §1: 50 requests/s per tenant on the management API, keys and sessions together.
  const taken = await wired.limiter.take(principal.tenantId, 1, MANAGEMENT_RATE_LIMIT);
  if (!taken.allowed) {
    const problem = new ApiProblem('rate_limited', 'the management API allows 50 requests/s');
    problem.retryAfterSeconds = taken.retryAfterSeconds;
    throw problem;
  }
  return true;
}

/**
 * An admin key (Bearer) or a dashboard session (cookie, plus X-CSRF-Token on writes), LLD 6 §1.
 * An ingest key gets 403, anything else 401.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  canActivate(context: ExecutionContext): Promise<boolean> {
    return admit(this.wired, context, false);
  }
}

/** A dashboard session only (API keys, sign-out): a Bearer key gets 403 session_required. */
@Injectable()
export class SessionGuard implements CanActivate {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  canActivate(context: ExecutionContext): Promise<boolean> {
    return admit(this.wired, context, true);
  }
}

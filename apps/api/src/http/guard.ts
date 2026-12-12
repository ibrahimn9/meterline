import type { IncomingMessage, ServerResponse } from 'node:http';

import { Inject, Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';

import { MANAGEMENT_RATE_LIMIT } from '../wire.ts';
import type { WiredApi } from '../wire.ts';
import { contextOf } from './context.ts';
import { ApiProblem } from './problem.ts';

/** Injection token of the wired api (see wire.ts). */
export const WIRED = Symbol('WiredApi');

// Constructor parameters carry explicit @Inject tokens, so dependency injection never relies on
// emitDecoratorMetadata (which the test transform does not produce).

/** Admin keys only (LLD 6 §1): an ingest key gets 403, anything else 401. */
@Injectable()
export class AdminKeyGuard implements CanActivate {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<IncomingMessage>();
    const ctx = contextOf(req, http.getResponse<ServerResponse>(), this.wired.logger);
    const outcome = await this.wired.authenticator.authenticate(req.headers.authorization);
    if (!outcome.ok) throw new ApiProblem(outcome.code);
    ctx.key = outcome.key;
    // LLD 6 §1: 50 requests/s per tenant on the management API.
    const taken = await this.wired.limiter.take(outcome.key.tenantId, 1, MANAGEMENT_RATE_LIMIT);
    if (!taken.allowed) {
      const problem = new ApiProblem('rate_limited', 'the management API allows 50 requests/s');
      problem.retryAfterSeconds = taken.retryAfterSeconds;
      throw problem;
    }
    return true;
  }
}

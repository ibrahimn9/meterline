import 'reflect-metadata';

import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Injectable, Param, Req, Res, UseGuards } from '@nestjs/common';
import type {
  CanActivate,
  ExecutionContext,
  INestApplication,
  LoggerService,
} from '@nestjs/common';
import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import { NestFactory } from '@nestjs/core';
import { NodeAdapter } from '@nestjs/platform-node';
import { transactionIdSchema } from '@meterline/contracts';
import type { Logger } from '@meterline/observability';

import { renderLookup } from './events/event-lookup.ts';
import { contextOf, keyOf } from './http/context.ts';
import { ApiProblem, ProblemFilter } from './http/problem.ts';
import { MANAGEMENT_RATE_LIMIT } from './wire.ts';
import type { WiredApi } from './wire.ts';

const WIRED = Symbol('WiredApi');

// Constructor parameters carry explicit @Inject tokens, so dependency injection never relies on
// emitDecoratorMetadata (which the test transform does not produce).

/** Admin keys only (LLD 6 §1): an ingest key gets 403, anything else 401. */
@Injectable()
class AdminKeyGuard implements CanActivate {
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

@Controller('v1/events')
@UseGuards(AdminKeyGuard)
class EventsController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** FR-ING-10, ADR-019. */
  @Get(':transactionId')
  async lookup(
    @Param('transactionId') transactionId: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    if (!transactionIdSchema.safeParse(transactionId).success) {
      throw new ApiProblem(
        'invalid_request',
        'transaction_id must be 1 to 128 printable ASCII characters',
      );
    }
    const result = await this.wired.events.lookup(keyOf(req).tenantId, transactionId);
    if (result.status === 'not_found') {
      throw new ApiProblem(
        'not_found',
        'No event with this transaction_id was stored or rejected, and the sink has caught up.',
      );
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(renderLookup(transactionId, result));
  }
}

@Controller('health')
class HealthController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** Tech spec §5: ready = PostgreSQL + ClickHouse + Redis (+ Redpanda for the lookup, ADR-019). */
  @Get('ready')
  async ready(@Res() res: ServerResponse): Promise<void> {
    try {
      await this.wired.ready();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ready"}');
    } catch (error) {
      this.wired.logger.warn({ err: error }, 'not ready');
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end('{"status":"unavailable"}');
    }
  }
}

/** Nest's own lines (startup, routing) go to pino like everything else. */
function nestLogger(logger: Logger): LoggerService {
  const child = logger.child({ component: 'nest' });
  return {
    log: (message: unknown) => {
      child.debug({ message }, 'nest');
    },
    warn: (message: unknown) => {
      child.warn({ message }, 'nest');
    },
    error: (message: unknown) => {
      child.error({ message }, 'nest');
    },
  };
}

export async function createApiApp(wired: WiredApi): Promise<INestApplication> {
  // Nest 12 declares its options as a class; build a real instance rather than a look-alike.
  const options = Object.assign(new NestApplicationContextOptions(), {
    // Bodies are read raw by the endpoints that take one, so decimal text is never parsed as a
    // float (ADR-004); none of the endpoints so far takes a body.
    bodyParser: false,
    logger: nestLogger(wired.logger),
  });
  const app = await NestFactory.create(
    {
      controllers: [EventsController, HealthController],
      providers: [{ provide: WIRED, useValue: wired }],
    },
    // The router's default refuses parameters over 100 characters before any guard runs; ids go
    // up to 128 (transaction_id) or `ext:` + 255 code points (LLD 6 §1). Handlers check lengths.
    new NodeAdapter({ maxParamLength: 1024 }),
    options,
  );
  app.useGlobalFilters(new ProblemFilter(wired.logger));
  await app.init();
  return app;
}

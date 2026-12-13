import 'reflect-metadata';

import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Req, Res, UseGuards } from '@nestjs/common';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import { NestFactory } from '@nestjs/core';
import { NodeAdapter } from '@nestjs/platform-node';
import { transactionIdSchema } from '@meterline/contracts';
import type { Logger } from '@meterline/observability';

import { AuthController } from './auth/auth.ts';
import { ApiKeysController } from './keys/api-keys.ts';
import { AuditLogController } from './audit/audit-log.ts';
import { IngestionController } from './ingestion/ingestion.ts';
import { renderLookup } from './events/event-lookup.ts';
import { MetricsController } from './catalog/metrics.ts';
import { PlansController } from './catalog/plans.ts';
import { PricingController } from './catalog/pricing.ts';
import { CustomersController } from './customers/customers.ts';
import { InvoicesController } from './invoices/invoices.ts';
import { StripeWebhookController } from './stripe/webhook.ts';
import { SubscriptionsController } from './subscriptions/subscriptions.ts';
import { UsageController } from './usage/usage.ts';
import { PeriodUsageController } from './usage/period-usage-controller.ts';
import { UsageThresholdsController } from './usage/usage-thresholds.ts';
import { WalletsController } from './wallets/wallets.ts';
import { WebhookDeliveriesController } from './webhooks/deliveries.ts';
import { WebhookEndpointsController } from './webhooks/endpoints.ts';
import { principalOf } from './http/context.ts';
import { AdminGuard, WIRED } from './http/guard.ts';
import { ApiProblem, ProblemFilter } from './http/problem.ts';
import { routeOf } from './http/request-metrics.ts';
import type { WiredApi } from './wire.ts';

// Constructor parameters carry explicit @Inject tokens, so dependency injection never relies on
// emitDecoratorMetadata (which the test transform does not produce).

@Controller('v1/events')
@UseGuards(AdminGuard)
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
    const result = await this.wired.events.lookup(principalOf(req).tenantId, transactionId);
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

/** Every controller the api serves; the route test checks each route against the OpenAPI registry. */
export const API_CONTROLLERS = [
  EventsController,
  MetricsController,
  PlansController,
  PricingController,
  CustomersController,
  SubscriptionsController,
  UsageController,
  PeriodUsageController,
  UsageThresholdsController,
  WalletsController,
  InvoicesController,
  WebhookEndpointsController,
  WebhookDeliveriesController,
  StripeWebhookController,
  AuthController,
  ApiKeysController,
  AuditLogController,
  IngestionController,
  HealthController,
];

export async function createApiApp(wired: WiredApi): Promise<INestApplication> {
  // Nest 12 declares its options as a class; build a real instance rather than a look-alike.
  const options = Object.assign(new NestApplicationContextOptions(), {
    // Bodies are read raw by the endpoints that take one (http/body.ts), so decimal text is never
    // parsed as a float (ADR-004).
    bodyParser: false,
    logger: nestLogger(wired.logger),
  });
  const app = await NestFactory.create(
    {
      controllers: API_CONTROLLERS,
      providers: [{ provide: WIRED, useValue: wired }],
    },
    // The router's default refuses parameters over 100 characters before any guard runs; ids go
    // up to 128 (transaction_id) or `ext:` + 255 code points (LLD 6 §1). Handlers check lengths.
    new NodeAdapter({ maxParamLength: 1024 }),
    options,
  );
  app.useGlobalFilters(new ProblemFilter(wired.logger));
  // Every request, matched or not; the route template is known once the router has run.
  app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const started = performance.now();
    res.once('finish', () => {
      wired.metrics.request(
        req.method ?? 'UNKNOWN',
        routeOf(req),
        res.statusCode,
        (performance.now() - started) / 1000,
      );
    });
    next();
  });
  await app.init();
  return app;
}

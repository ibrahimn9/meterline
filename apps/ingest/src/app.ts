import 'reflect-metadata';

import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Post, Req, Res } from '@nestjs/common';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import { NestFactory } from '@nestjs/core';
import { NodeAdapter } from '@nestjs/platform-node';
import type { Logger } from '@meterline/observability';

import type { WiredIngest } from './wire.ts';

const WIRED = Symbol('WiredIngest');

// Constructor parameters carry explicit @Inject tokens, so dependency injection never relies on
// emitDecoratorMetadata (which the test transform does not produce).
@Controller('v1')
class EventsController {
  private readonly wired: WiredIngest;
  constructor(@Inject(WIRED) wired: WiredIngest) {
    this.wired = wired;
  }

  @Post('events')
  async single(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    await this.wired.http.handle(req, res, 'single');
  }

  @Post('events/batch')
  async batch(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    await this.wired.http.handle(req, res, 'batch');
  }
}

@Controller('health')
class HealthController {
  private readonly wired: WiredIngest;
  constructor(@Inject(WIRED) wired: WiredIngest) {
    this.wired = wired;
  }

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(@Res() res: ServerResponse): Promise<void> {
    try {
      await this.wired.ready();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ready"}');
    } catch {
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

export async function createIngestApp(
  wired: WiredIngest,
  logger: Logger,
): Promise<INestApplication> {
  // Nest 12 declares its options as a class; build a real instance rather than a look-alike.
  const options = Object.assign(new NestApplicationContextOptions(), {
    // The raw body is read by http.ts: JSON.parse would round numbers before they are billed.
    bodyParser: false,
    logger: nestLogger(logger),
  });
  const app = await NestFactory.create(
    {
      controllers: [EventsController, HealthController],
      providers: [{ provide: WIRED, useValue: wired }],
    },
    new NodeAdapter(),
    options,
  );
  await app.init();
  return app;
}

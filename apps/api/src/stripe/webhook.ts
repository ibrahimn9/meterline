/**
 * Stripe's webhooks (LLD 5 §A.3, ADR-010, ADR-023): verify the signature over the raw bytes, store
 * the event in the inbox (which queues its processing in the same transaction) and answer 200 at
 * once. Nothing here trusts the event's content: the worker fetches the object from Stripe. A
 * duplicate is stored once; a database failure answers 500 and Stripe sends the event again.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Inject, Post, Req, Res } from '@nestjs/common';
import { InvalidStripeSignatureError, verifyStripeEvent } from '@meterline/stripe';

import { readRawBody } from '../http/body.ts';
import { WIRED } from '../http/guard.ts';
import { ApiProblem } from '../http/problem.ts';
import { sendJson } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';

/** LLD 5 §A.3: Stripe's events are far smaller; the cap keeps a flood cheap. */
export const STRIPE_WEBHOOK_MAX_BYTES = 1024 * 1024;

@Controller('v1/stripe')
export class StripeWebhookController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  @Post('webhook')
  async receive(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const raw = await readRawBody(req, STRIPE_WEBHOOK_MAX_BYTES);
    const header = req.headers['stripe-signature'];
    let event;
    try {
      event = verifyStripeEvent(
        raw,
        Array.isArray(header) ? header[0] : header,
        this.wired.stripeWebhookSecret,
      );
    } catch (error) {
      if (error instanceof InvalidStripeSignatureError) {
        // NFR-SEC-05. The reason goes to the log, not to whoever sent it.
        this.wired.logger.warn({ reason: error.message }, 'stripe webhook signature refused');
        throw new ApiProblem('invalid_signature');
      }
      throw error;
    }
    const recorded = await this.wired.db.recordStripeEvent(event);
    this.wired.logger.info(
      { stripeEventId: event.id, type: event.type, duplicate: !recorded },
      'stripe event received',
    );
    sendJson(res, { status: 200, body: JSON.stringify({ received: true }) });
  }
}

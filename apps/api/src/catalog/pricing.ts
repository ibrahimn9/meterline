/**
 * POST /v1/pricing/preview (LLD 6 §2 Catalog, FR-PLN-07, blueprint S5): prices a draft plan's
 * charges with the same domain function invoicing uses, so the preview is the invoice maths.
 * Nothing is stored; the Idempotency-Key header is accepted and has nothing to protect.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Post, Req, Res, UseGuards } from '@nestjs/common';
import { pricingPreviewSchema } from '@meterline/contracts';
import { Decimal, fromMinorUnits, price, roundToCents } from '@meterline/domain';
import type { BreakdownRow, Cents, ChargeConfig, PricedLine } from '@meterline/domain';

import { parseBody, readJsonBody } from '../http/body.ts';
import { AdminKeyGuard } from '../http/guard.ts';
import { stringifyExact } from '../http/json.ts';
import { sendJson } from '../http/write.ts';
import { checkCharges } from './plans.ts';

/** Curve quantities keep the 12 decimals a quantity may have (FR-PLN-05). */
const CURVE_DECIMALS = 12;

function euros(cents: Cents): string {
  return fromMinorUnits(cents, 'EUR').amount.toFixed(2);
}

function renderRow(row: BreakdownRow) {
  return {
    from: row.from.toFixed(),
    to: row.to === null ? null : row.to.toFixed(),
    units: row.units.toFixed(),
    unit_price: row.unitPrice.toFixed(),
    flat_fee: row.flatFee.toFixed(),
    subtotal: row.subtotal.toFixed(),
  };
}

function renderLine(line: PricedLine) {
  return {
    quantity: line.rawQuantity.toFixed(),
    free_units: line.freeUnits.toFixed(),
    billable_quantity: line.billableQuantity.toFixed(),
    amount_exact: line.amountExact.toFixed(),
    amount_cents: line.amountCents,
    amount: euros(line.amountCents),
    breakdown: line.breakdown.map(renderRow),
  };
}

/** `points` quantities from 0 to max, evenly spaced, the last exactly max. */
export function curveQuantities(max: Decimal, points: number): Decimal[] {
  const steps = new Decimal(points - 1);
  return Array.from({ length: points }, (_, i) =>
    i === points - 1
      ? max
      : max.times(i).dividedBy(steps).toDecimalPlaces(CURVE_DECIMALS, Decimal.ROUND_DOWN),
  );
}

@Controller('v1/pricing')
@UseGuards(AdminKeyGuard)
export class PricingController {
  @Post('preview')
  async preview(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const input = parseBody(pricingPreviewSchema, body.value);
    const configs: ChargeConfig[] = checkCharges(input.charges);
    const lines = input.charges.map((charge, index) => {
      const config = configs[index];
      if (config === undefined) throw new Error('one config per charge');
      return price(config, new Decimal(charge.quantity), new Decimal(charge.freeUnits));
    });
    const baseFeeCents = roundToCents(new Decimal(input.baseFee));
    const totalCents = lines.reduce((sum, line) => sum + line.amountCents, baseFeeCents);

    let curve = null;
    if (input.curve !== null) {
      const { charge: index, max, points } = input.curve;
      const config = configs[index];
      const charge = input.charges[index];
      if (config === undefined || charge === undefined) throw new Error('curve charge checked');
      const free = new Decimal(charge.freeUnits);
      curve = {
        charge: index,
        points: curveQuantities(new Decimal(max), points).map((quantity) => {
          const cents = price(config, quantity, free).amountCents;
          return { quantity: quantity.toFixed(), amount_cents: cents, amount: euros(cents) };
        }),
      };
    }

    sendJson(res, {
      status: 200,
      body: stringifyExact({
        charges: lines.map((line, index) => ({
          position: index,
          metric_code: input.charges[index]?.metricCode ?? null,
          model: input.charges[index]?.model,
          ...renderLine(line),
        })),
        base_fee_cents: baseFeeCents,
        base_fee: euros(baseFeeCents),
        total_cents: totalCents,
        total: euros(totalCents),
        curve,
      }),
    });
  }
}

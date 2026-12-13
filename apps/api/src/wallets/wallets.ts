/**
 * Prepaid credit wallets (ADR-028, FR-WAL-01/02, v1.1): the tenant grants credits, reads the
 * balance and lots, and reads the ledger. Credits are spent by the period close and returned by a
 * void; nothing here changes an entry once written (BR-60).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { createTopUpSchema } from '@meterline/contracts';
import {
  getCustomer,
  insertTopUp,
  listWalletTransactions,
  lockWallet,
  recordAudit,
  walletLots,
} from '@meterline/db';
import type { CustomerRecord, Tx, WalletLotRecord, WalletTransactionRecord } from '@meterline/db';
import { usableAt, usableBalance } from '@meterline/domain';
import type { WalletLot } from '@meterline/domain';

import { parseBody, readJsonBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { stringifyExact } from '../http/json.ts';
import { euros } from '../http/money.ts';
import { encodeCursor, pageOf } from '../http/page.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import { parseCustomerRef } from '../usage/usage.ts';
import type { WiredApi } from '../wire.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function domainLot(lot: WalletLotRecord): WalletLot {
  return {
    id: lot.id,
    remainingCents: lot.remainingCents,
    createdAt: lot.createdAt.getTime(),
    expiresAt: lot.expiresAt?.getTime() ?? null,
  };
}

function renderLot(lot: WalletLotRecord) {
  return {
    id: lot.id,
    granted_cents: lot.grantedCents,
    remaining_cents: lot.remainingCents,
    remaining: euros(lot.remainingCents),
    expires_at: lot.expiresAt?.toISOString() ?? null,
    created_at: lot.createdAt.toISOString(),
  };
}

function customerRef(customer: CustomerRecord) {
  return { id: customer.id, external_id: customer.externalId };
}

export function renderWallet(customer: CustomerRecord, lots: WalletLotRecord[], nowMs: number) {
  const balance = usableBalance(lots.map(domainLot), nowMs);
  return {
    object: 'wallet' as const,
    customer: customerRef(customer),
    currency: 'EUR' as const,
    balance_cents: balance,
    balance: euros(balance),
    lots: lots.filter((lot) => usableAt(domainLot(lot), nowMs)).map(renderLot),
  };
}

export function renderWalletTransaction(t: WalletTransactionRecord) {
  return {
    id: t.id,
    object: 'wallet_transaction' as const,
    kind: t.kind,
    amount_cents: t.walletCents,
    amount: euros(t.walletCents),
    invoice_id: t.invoiceId,
    reason: t.reason,
    entries: t.entries.map((e) => ({
      lot_id: e.lotId,
      account: e.account,
      amount_cents: e.amountCents,
    })),
    created_at: t.createdAt.toISOString(),
  };
}

async function customerOf(
  tx: Tx,
  tenantId: string,
  segment: string,
  options: { forUpdate?: boolean } = {},
): Promise<CustomerRecord> {
  const ref = parseCustomerRef(segment);
  const customer = ref === null ? null : await getCustomer(tx, tenantId, ref, options);
  if (customer === null) {
    throw new ApiProblem('not_found', `no customer ${JSON.stringify(segment)}`);
  }
  return customer;
}

@Controller('v1/customers/:customer/wallet')
@UseGuards(AdminGuard)
export class WalletsController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** FR-WAL-01: a grant from the tenant, optionally expiring; audited. */
  @Post('top-ups')
  async topUp(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId, actorType, actorId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createTopUpSchema, body.value);
    const now = new Date(this.wired.clock.nowMs());
    if (input.expiresAt !== null && input.expiresAt.getTime() <= now.getTime()) {
      throw new ApiProblem('invalid_request', 'expires_at must be in the future', [
        { pointer: '/expires_at', message: 'must be in the future' },
      ]);
    }
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const customer = await customerOf(tx, tenantId, segment);
      if (customer.status === 'archived') {
        throw new ApiProblem('customer_archived', 'an archived customer cannot receive credits');
      }
      await lockWallet(tx, customer.id);
      const { transactionId, lot } = await insertTopUp(tx, tenantId, {
        customerId: customer.id,
        amountCents: input.amountCents,
        expiresAt: input.expiresAt,
        reason: input.reason,
        at: now,
      });
      const lots = await walletLots(tx, tenantId, customer.id);
      const balance = usableBalance(lots.map(domainLot), now.getTime());
      await recordAudit(tx, tenantId, {
        actorType,
        actorId,
        action: 'wallet.topped_up',
        targetType: 'customer',
        targetId: customer.id,
        before: null,
        after: {
          transaction_id: transactionId,
          amount_cents: input.amountCents.toString(),
          expires_at: input.expiresAt?.toISOString() ?? null,
          reason: input.reason,
        },
        requestId: requestIdOf(req),
      });
      return {
        status: 201,
        body: stringifyExact({
          id: transactionId,
          object: 'wallet_transaction',
          kind: 'top_up',
          customer: customerRef(customer),
          amount_cents: input.amountCents,
          amount: euros(input.amountCents),
          reason: input.reason,
          lot: renderLot(lot),
          balance_cents: balance,
          created_at: now.toISOString(),
        }),
      };
    });
    sendJson(res, response);
  }

  @Get()
  async read(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const nowMs = this.wired.clock.nowMs();
    const wallet = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const customer = await customerOf(tx, tenantId, segment);
      return renderWallet(customer, await walletLots(tx, tenantId, customer.id), nowMs);
    });
    sendJson(res, { status: 200, body: stringifyExact(wallet) });
  }

  /** The ledger, newest first (BR-60): every transaction with its balanced entries. */
  @Get('transactions')
  async transactions(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const page = pageOf(req);
    if (page.after !== null && !UUID.test(page.after)) {
      throw new ApiProblem('invalid_request', 'cursor is not one this API returned');
    }
    const rows = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const customer = await customerOf(tx, tenantId, segment);
      return listWalletTransactions(tx, tenantId, customer.id, {
        limit: page.limit + 1,
        before: page.after,
      });
    });
    const data = rows.slice(0, page.limit);
    const last = data.at(-1);
    const next = rows.length > page.limit && last !== undefined ? encodeCursor(last.id) : null;
    sendJson(res, {
      status: 200,
      body: stringifyExact({ data: data.map(renderWalletTransaction), next_cursor: next }),
    });
  }
}

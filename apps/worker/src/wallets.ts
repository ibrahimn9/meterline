/**
 * BR-62, ADR-028: the hourly cron that removes what expired lots still hold, with an explicit
 * expiry transaction per lot. The list comes from `due_wallet_expiries` (system transaction); each
 * lot is expired in its tenant's transaction under the wallet lock, so a close spending the same
 * wallet waits, then sees the lot empty.
 */
import { dueWalletExpiries, expireLot } from '@meterline/db';
import type { Db } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import type { Logger } from '@meterline/observability';

export interface ExpiryDeps {
  db: Db;
  clock: Clock;
  logger: Logger;
}

export interface ExpiryReport {
  expiredLots: number;
  expiredCents: bigint;
  failed: number;
}

export async function expireWalletCredits(deps: ExpiryDeps): Promise<ExpiryReport> {
  const now = new Date(deps.clock.nowMs());
  const due = await deps.db.withSystemTx((tx) => dueWalletExpiries(tx, now));
  const report: ExpiryReport = { expiredLots: 0, expiredCents: 0n, failed: 0 };
  for (const item of due) {
    try {
      const cents = await deps.db.withTenantTx(item.tenantId, (tx) =>
        expireLot(tx, item.tenantId, item.customerId, item.lotId, now),
      );
      if (cents > 0n) {
        report.expiredLots += 1;
        report.expiredCents += cents;
      }
    } catch (error) {
      // The next run lists the lot again: nothing was written.
      report.failed += 1;
      deps.logger.error({ err: error, ...item }, 'wallet lot expiry failed');
    }
  }
  return report;
}

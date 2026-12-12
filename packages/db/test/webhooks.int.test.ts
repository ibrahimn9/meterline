import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  deleteEndpoint,
  disableFailingEndpoints,
  emitWebhook,
  expireEndpointSecrets,
  getEndpoint,
  insertEndpoint,
  insertEndpointSecret,
  listEndpoints,
  updateEndpoint,
  validEndpointSecrets,
} from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase, expectPgError } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await t.drop();
});

async function deliveryJobs(tenantId: string): Promise<string[]> {
  const { rows } = await t.admin.query<{ key: string }>(
    `SELECT j.key FROM graphile_worker._private_jobs j
       JOIN graphile_worker._private_tasks k ON k.id = j.task_id
      WHERE k.identifier = 'deliver_webhook' AND j.key LIKE $1 || ':%' ORDER BY j.id`,
    [tenantId],
  );
  return rows.map((row) => row.key);
}

const BIG =
  '{"type":"invoice.paid","timestamp":"2026-12-12T00:00:00.000Z","data":{"total_cents":12345678901234567891}}';

describe('emitWebhook: the outbox of LLD 5 §B.1 (ADR-022)', () => {
  it('writes the message, a delivery per subscribed endpoint and its job', async () => {
    const [hookA, hookB] = await t.db.withTenantTx(a.tenantId, async (tx) => [
      await insertEndpoint(tx, a.tenantId, {
        url: 'https://a.example/hook',
        eventTypes: ['invoice.paid', 'invoice.voided'],
      }),
      await insertEndpoint(tx, a.tenantId, {
        url: 'https://b.example/hook',
        eventTypes: ['invoice.paid'],
      }),
      await insertEndpoint(tx, a.tenantId, {
        url: 'https://c.example/hook',
        eventTypes: ['invoice.voided'],
      }),
    ]);
    const emitted = await t.db.withTenantTx(a.tenantId, (tx) =>
      emitWebhook(tx, a.tenantId, 'invoice.paid', BIG),
    );
    expect(emitted.deliveryIds).toHaveLength(2);
    const { rows } = await t.admin.query<{ endpoint_id: string; status: string; payload: string }>(
      `SELECT d.endpoint_id, d.status, m.payload::text AS payload
         FROM webhook_deliveries d JOIN webhook_messages m ON m.id = d.message_id
        WHERE m.id = $1 ORDER BY d.endpoint_id`,
      [emitted.messageId],
    );
    expect(rows.map((r) => [r.endpoint_id, r.status])).toEqual([
      [hookA.id, 'pending'],
      [hookB.id, 'pending'],
    ]);
    // jsonb keeps every digit; the deliverer sends this text.
    expect(rows[0]?.payload).toContain('"total_cents": 12345678901234567891');
    expect(await deliveryJobs(a.tenantId)).toEqual(
      emitted.deliveryIds.map((id) => `${a.tenantId}:wh:${id}`),
    );
  });

  it('skips disabled and deleted endpoints, and reaches no other tenant', async () => {
    const [off, gone] = await t.db.withTenantTx(a.tenantId, async (tx) => {
      const x = await insertEndpoint(tx, a.tenantId, {
        url: 'https://d.example/',
        eventTypes: ['credit_note.created'],
      });
      const y = await insertEndpoint(tx, a.tenantId, {
        url: 'https://e.example/',
        eventTypes: ['credit_note.created'],
      });
      await updateEndpoint(tx, a.tenantId, x.id, { status: 'disabled' });
      await deleteEndpoint(tx, a.tenantId, y.id);
      return [x, y];
    });
    await t.db.withTenantTx(b.tenantId, (tx) =>
      insertEndpoint(tx, b.tenantId, {
        url: 'https://b.example/',
        eventTypes: ['credit_note.created'],
      }),
    );
    const emitted = await t.db.withTenantTx(a.tenantId, (tx) =>
      emitWebhook(tx, a.tenantId, 'credit_note.created', '{}'),
    );
    expect(emitted.deliveryIds).toEqual([]);
    const endpoints = await t.db.withTenantTx(a.tenantId, (tx) => listEndpoints(tx, a.tenantId));
    expect(endpoints.map((e) => e.id)).toContain(off.id);
    expect(endpoints.map((e) => e.id)).not.toContain(gone.id);
    expect(endpoints.find((e) => e.id === off.id)).toMatchObject({
      status: 'disabled',
      disabledReason: 'disabled by an admin',
    });
    const enabled = await t.db.withTenantTx(a.tenantId, (tx) =>
      updateEndpoint(tx, a.tenantId, off.id, { status: 'enabled' }),
    );
    expect(enabled).toMatchObject({ status: 'enabled', disabledReason: null });
  });

  it('sends a ping to the one endpoint named, whatever it subscribes to', async () => {
    const hook = await t.db.withTenantTx(a.tenantId, (tx) =>
      insertEndpoint(tx, a.tenantId, { url: 'https://f.example/', eventTypes: ['invoice.voided'] }),
    );
    const emitted = await t.db.withTenantTx(a.tenantId, (tx) =>
      emitWebhook(tx, a.tenantId, 'ping', '{"type":"ping"}', { endpointId: hook.id }),
    );
    const { rows } = await t.admin.query<{ endpoint_id: string }>(
      'SELECT endpoint_id FROM webhook_deliveries WHERE id = ANY ($1)',
      [emitted.deliveryIds],
    );
    expect(rows).toEqual([{ endpoint_id: hook.id }]);
  });

  it('leaves nothing behind when the transaction rolls back (FR-WHK-07)', async () => {
    const count = async () =>
      (await t.admin.query<{ n: string }>('SELECT count(*) AS n FROM webhook_messages')).rows[0]?.n;
    const jobs = (await deliveryJobs(a.tenantId)).length;
    const before = await count();
    await expect(
      t.db.withTenantTx(a.tenantId, async (tx) => {
        await emitWebhook(tx, a.tenantId, 'invoice.paid', BIG);
        throw new Error('the change failed');
      }),
    ).rejects.toThrow('the change failed');
    expect(await count()).toBe(before);
    expect(await deliveryJobs(a.tenantId)).toHaveLength(jobs);
  });

  it('no longer accepts emit_webhook jobs', async () => {
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) =>
        tx.query("SELECT enqueue_job('emit_webhook', $1::jsonb)", [
          JSON.stringify({ tenantId: a.tenantId }),
        ]),
      ),
      '42501',
      /cannot be enqueued/,
    );
  });
});

describe('endpoints and secrets (ADR-008)', () => {
  it('reads only live endpoints of the tenant', async () => {
    const hook = await t.db.withTenantTx(b.tenantId, (tx) =>
      insertEndpoint(tx, b.tenantId, { url: 'https://g.example/', eventTypes: ['invoice.paid'] }),
    );
    expect(
      await t.db.withTenantTx(a.tenantId, (tx) => getEndpoint(tx, a.tenantId, hook.id)),
    ).toBeNull();
    expect(
      await t.db.withTenantTx(b.tenantId, (tx) => getEndpoint(tx, b.tenantId, hook.id)),
    ).toMatchObject({
      id: hook.id,
      url: 'https://g.example/',
    });
    await expectPgError(
      t.db.withTenantTx(b.tenantId, (tx) =>
        insertEndpoint(tx, b.tenantId, {
          url: 'http://plain.example/',
          eventTypes: ['invoice.paid'],
        }),
      ),
      '23514',
      /webhook_endpoints_url_check/,
    );
  });

  it('keeps the old secret valid until the end of a rotation overlap', async () => {
    const at = new Date('2026-12-12T00:00:00Z');
    const expires = new Date(at.getTime() + 24 * 3_600_000);
    const id = await t.db.withTenantTx(a.tenantId, async (tx) => {
      const hook = await insertEndpoint(tx, a.tenantId, {
        url: 'https://h.example/',
        eventTypes: ['invoice.paid'],
      });
      await insertEndpointSecret(tx, a.tenantId, hook.id, Buffer.from('old'));
      await expireEndpointSecrets(tx, a.tenantId, hook.id, expires);
      await insertEndpointSecret(tx, a.tenantId, hook.id, Buffer.from('new'));
      return hook.id;
    });
    const secrets = (now: Date) =>
      t.db.withTenantTx(a.tenantId, (tx) => validEndpointSecrets(tx, a.tenantId, id, now));
    expect((await secrets(at)).map(String)).toEqual(['new', 'old']);
    expect((await secrets(expires)).map(String)).toEqual(['new']);
  });
});

describe('disable_failing_endpoints (LLD 5 §B.6)', () => {
  it('disables an endpoint failing since 5 days, not one that recovered or failed briefly', async () => {
    const now = new Date('2027-01-20T00:00:00Z');
    const days = (n: number) => new Date(now.getTime() - n * 86_400_000);
    const make = async (url: string, attempts: [Date, number][]) =>
      t.db.withTenantTx(b.tenantId, async (tx) => {
        const hook = await insertEndpoint(tx, b.tenantId, { url, eventTypes: ['invoice.paid'] });
        const { messageId } = await emitWebhook(tx, b.tenantId, 'ping', '{}', {
          endpointId: hook.id,
        });
        const { rows } = await tx.query<{ id: string }>(
          'SELECT id FROM webhook_deliveries WHERE message_id = $1',
          [messageId],
        );
        for (const [attemptedAt, status] of attempts) {
          await tx.query(
            `INSERT INTO webhook_attempts (tenant_id, delivery_id, attempted_at, status_code)
             VALUES ($1, $2, $3, $4)`,
            [b.tenantId, rows[0]?.id, attemptedAt, status],
          );
        }
        return hook.id;
      });
    const failing = await make('https://failing.example/', [
      [days(6), 200],
      [days(5.5), 500],
      [days(1), 500],
    ]);
    const recovered = await make('https://recovered.example/', [
      [days(6), 500],
      [days(1), 204],
    ]);
    const brief = await make('https://brief.example/', [
      [days(30), 200],
      [days(1), 500],
    ]);

    const disabled = await t.db.withSystemTx((tx) => disableFailingEndpoints(tx, now));
    expect(disabled).toEqual([{ tenantId: b.tenantId, endpointId: failing }]);
    const status = async (id: string) =>
      (await t.db.withTenantTx(b.tenantId, (tx) => getEndpoint(tx, b.tenantId, id)))?.status;
    expect(await status(failing)).toBe('disabled');
    expect(await status(recovered)).toBe('enabled');
    expect(await status(brief)).toBe('enabled');
    expect(await t.db.withSystemTx((tx) => disableFailingEndpoints(tx, now))).toEqual([]);
  });
});

/**
 * API keys (FR-TEN-03/04/05, LLD 6 §2): dashboard sessions only, so a leaked admin key cannot mint
 * keys. A key is `ml_{scope}_` + 43 base62 characters (256 bits); only its SHA-256 is stored, and
 * the full key exists once, in the creating response, which an Idempotency-Key replay keeps
 * sealed. Revocation reaches every instance's cache within seconds (LLD 3 §2.1).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { createApiKeySchema, rotateApiKeySchema } from '@meterline/contracts';
import {
  expireApiKey,
  getApiKey,
  insertApiKey,
  listApiKeys,
  recordAudit,
  revokeApiKey,
} from '@meterline/db';
import type { ApiKeyRow, ApiKeyScopeName, Tx } from '@meterline/db';

import { parseBody, readEmptyBody, readJsonBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { SessionGuard, WIRED } from '../http/guard.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import type { StoredBodyCodec } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** LLD 3 §2.1: a reader that saw the key just before the revocation committed may re-cache it. */
const SECOND_EVICTION_MS = 3_000;

/** 43 base62 characters by rejection sampling: uniform, ≥ 256 bits. */
export function generateApiKey(scope: ApiKeyScopeName): string {
  let out = '';
  while (out.length < 43) {
    for (const byte of randomBytes(64)) {
      if (byte < 248 && out.length < 43) out += BASE62.charAt(byte % 62);
    }
  }
  return `ml_${scope}_${out}`;
}

export function statusOf(key: ApiKeyRow, nowMs: number) {
  if (key.revokedAt !== null) return 'revoked';
  if (key.expiresAt === null) return 'active';
  return key.expiresAt.getTime() <= nowMs ? 'expired' : 'expiring';
}

function render(key: ApiKeyRow, nowMs: number) {
  return {
    id: key.id,
    object: 'api_key',
    name: key.name,
    scope: key.scope,
    display_prefix: key.displayPrefix,
    status: statusOf(key, nowMs),
    expires_at: key.expiresAt?.toISOString() ?? null,
    revoked_at: key.revokedAt?.toISOString() ?? null,
    last_used_at: key.lastUsedAt?.toISOString() ?? null,
    created_at: key.createdAt.toISOString(),
  };
}

const notFound = (id: string) => new ApiProblem('not_found', `no API key ${JSON.stringify(id)}`);

@Controller('v1/api-keys')
@UseGuards(SessionGuard)
export class ApiKeysController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** The full key must not sit in idempotency_keys in clear text (as for webhook secrets). */
  private sealedReplay(tenantId: string): StoredBodyCodec {
    const context = `idempotent-response:${tenantId}`;
    return {
      seal: (body) => this.wired.secretBox.seal(body, context).toString('base64'),
      open: (stored) => this.wired.secretBox.open(Buffer.from(stored, 'base64'), context),
    };
  }

  private async issue(
    tx: Tx,
    req: IncomingMessage,
    name: string,
    scope: ApiKeyScopeName,
  ): Promise<{ row: ApiKeyRow; key: string }> {
    const { tenantId, actorId } = principalOf(req);
    const key = generateApiKey(scope);
    const row = await insertApiKey(tx, tenantId, {
      name,
      scope,
      displayPrefix: key.slice(0, `ml_${scope}_`.length + 4),
      keyHash: createHash('sha256').update(key).digest(),
      createdBy: actorId,
    });
    await this.audit(tx, req, 'api_key.created', row.id, null, { name, scope });
    return { row, key };
  }

  private audit(
    tx: Tx,
    req: IncomingMessage,
    action: string,
    targetId: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
  ) {
    const { tenantId, actorType, actorId } = principalOf(req);
    return recordAudit(tx, tenantId, {
      actorType,
      actorId,
      action,
      targetType: 'api_key',
      targetId,
      before,
      after,
      requestId: requestIdOf(req),
    });
  }

  private async locked(tx: Tx, tenantId: string, id: string): Promise<ApiKeyRow> {
    const key = UUID.test(id) ? await getApiKey(tx, tenantId, id, { forUpdate: true }) : null;
    if (key === null) throw notFound(id);
    return key;
  }

  /** After commit, and once more a few seconds later (LLD 3 §2.1, FR-TEN-03: < 10 s). */
  private evict(keyHash: Buffer): void {
    const hex = keyHash.toString('hex');
    const evictOnce = () =>
      this.wired.apiKeyCache.revoke(hex).catch((error: unknown) => {
        this.wired.logger.warn({ err: error }, 'api key cache eviction failed; TTL applies');
      });
    void evictOnce();
    setTimeout(() => void evictOnce(), SECOND_EVICTION_MS).unref();
  }

  @Post()
  async create(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createApiKeySchema, body.value);
    const now = this.wired.clock.nowMs();
    const response = await runWrite(
      this.wired.db,
      req,
      tenantId,
      body.bytes,
      async (tx) => {
        const { row, key } = await this.issue(tx, req, input.name, input.scope);
        return { status: 201, body: JSON.stringify({ ...render(row, now), key }) };
      },
      this.sealedReplay(tenantId),
    );
    sendJson(res, response);
  }

  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const keys = await this.wired.db.withTenantTx(tenantId, (tx) => listApiKeys(tx, tenantId));
    const now = this.wired.clock.nowMs();
    sendJson(res, {
      status: 200,
      body: JSON.stringify({ data: keys.map((key) => render(key, now)), next_cursor: null }),
    });
  }

  @Post(':id/revoke')
  async revoke(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const bytes = await readEmptyBody(req);
    const now = this.wired.clock.nowMs();
    const evict: { hash: Buffer | null } = { hash: null };
    const response = await runWrite(this.wired.db, req, tenantId, bytes, async (tx) => {
      const before = await this.locked(tx, tenantId, id);
      if (before.revokedAt === null) {
        await revokeApiKey(tx, tenantId, before.id, new Date(now));
        await this.audit(
          tx,
          req,
          'api_key.revoked',
          before.id,
          { status: 'active' },
          {
            status: 'revoked',
          },
        );
        evict.hash = before.keyHash;
      }
      const after = await getApiKey(tx, tenantId, before.id);
      if (after === null) throw notFound(id);
      return { status: 200, body: JSON.stringify(render(after, now)) };
    });
    if (evict.hash !== null) this.evict(evict.hash);
    sendJson(res, response);
  }

  @Post(':id/rotate')
  async rotate(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const { overlap_hours: overlapHours } = parseBody(rotateApiKeySchema, body.value);
    const now = this.wired.clock.nowMs();
    const evict: { hash: Buffer | null } = { hash: null };
    const response = await runWrite(
      this.wired.db,
      req,
      tenantId,
      body.bytes,
      async (tx) => {
        const old = await this.locked(tx, tenantId, id);
        if (statusOf(old, now) === 'revoked' || statusOf(old, now) === 'expired') {
          throw new ApiProblem('api_key_revoked', 'create a new key instead');
        }
        const expiresAt = new Date(now + overlapHours * 3_600_000);
        await expireApiKey(tx, tenantId, old.id, expiresAt);
        const { row, key } = await this.issue(tx, req, old.name, old.scope);
        await this.audit(tx, req, 'api_key.rotated', old.id, null, {
          replaced_by: row.id,
          expires_at: expiresAt.toISOString(),
        });
        const previous = await getApiKey(tx, tenantId, old.id);
        if (previous === null) throw notFound(id);
        evict.hash = old.keyHash;
        return {
          status: 201,
          body: JSON.stringify({
            key: { ...render(row, now), key },
            previous: render(previous, now),
          }),
        };
      },
      this.sealedReplay(tenantId),
    );
    // Cached entries carry the old expiry (none); drop them so the new one is read.
    if (evict.hash !== null) this.evict(evict.hash);
    sendJson(res, response);
  }
}

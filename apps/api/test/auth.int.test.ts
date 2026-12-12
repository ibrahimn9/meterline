import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let keyed: Tenant;

beforeAll(async () => {
  api = await startApi();
  keyed = await api.tenant('KEYED');
});
afterAll(async () => {
  await api.close();
});

const PASSWORD = 'correct horse battery staple';
let addresses = 0;
/** A fresh client address per call: the per-address limit is tested on its own. */
const from = () => ({ 'x-forwarded-for': `198.51.100.${String((addresses += 1) % 250)}` });

interface SessionBody {
  user: { id: string; email: string };
  tenant: { id: string; name: string; invoice_prefix: string; grace_hours: number };
  csrf_token: string;
  expires_at: string;
  test_mode: boolean;
}

function cookieOf(setCookie: string | string[] | undefined): string {
  const value = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const pair = value?.split(';')[0] ?? '';
  return pair;
}

async function signup(company = 'Acme Robotics', email = `${randomUUID()}@acme.example`) {
  const res = await api.request('POST', '/v1/auth/signup', {
    body: { company_name: company, email, password: PASSWORD },
    headers: from(),
  });
  expect(res.statusCode, res.body).toBe(201);
  return { email, cookie: cookieOf(res.headers['set-cookie']), session: res.json<SessionBody>() };
}

const asUser = (cookie: string, csrf?: string) => ({
  cookie,
  ...(csrf === undefined ? {} : { 'x-csrf-token': csrf }),
});

describe('POST /v1/auth/signup (FR-TEN-01, NFR-SEC-03)', () => {
  it('creates the tenant and admin, sets a secure session cookie and stores an Argon2id hash', async () => {
    const res = await api.request('POST', '/v1/auth/signup', {
      body: { company_name: 'Nova Labs', email: 'Founder@Nova.example', password: PASSWORD },
      headers: from(),
    });
    expect(res.statusCode).toBe(201);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(
      /^ml_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200$/,
    );
    const body = res.json<SessionBody>();
    expect(body).toMatchObject({
      user: { email: 'founder@nova.example' },
      tenant: { name: 'Nova Labs', invoice_prefix: 'NOVALABS', grace_hours: 24 },
      test_mode: true,
    });
    const { rows } = await api.t.admin.query<{ password_hash: string }>(
      'SELECT password_hash FROM admin_users WHERE id = $1',
      [body.user.id],
    );
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(rows[0]?.password_hash).not.toContain(PASSWORD);
  });

  it('answers 409 for a taken email; a derived prefix that is taken gets digits', async () => {
    const first = await signup('Initech', 'peter@initech.example');
    const again = await api.request('POST', '/v1/auth/signup', {
      body: { company_name: 'Initech', email: 'PETER@initech.example', password: PASSWORD },
      headers: from(),
    });
    expect(again.statusCode).toBe(409);
    expect(again.json<{ code: string }>().code).toBe('email_taken');
    const second = await signup('Initech', 'milton@initech.example');
    expect(first.session.tenant.invoice_prefix).toBe('INITECH');
    expect(second.session.tenant.invoice_prefix).toMatch(/^INITE\d{3}$/);
    const chosen = await api.request('POST', '/v1/auth/signup', {
      body: {
        company_name: 'Other',
        email: `${randomUUID()}@other.example`,
        password: PASSWORD,
        invoice_prefix: 'INITECH',
      },
      headers: from(),
    });
    expect(chosen.json<{ code: string }>().code).toBe('invoice_prefix_taken');
  });

  it('refuses a short password and a bad email with 400', async () => {
    for (const body of [
      { company_name: 'X', email: 'x@x.example', password: 'short' },
      { company_name: 'X', email: 'not-an-email', password: PASSWORD },
    ]) {
      const res = await api.request('POST', '/v1/auth/signup', { body, headers: from() });
      expect(res.statusCode).toBe(400);
    }
  });
});

describe('sessions on the management API (LLD 6 §1, ADR-024)', () => {
  it('lets a session read, and write only with its CSRF token', async () => {
    const { cookie, session } = await signup();
    const list = await api.request('GET', '/v1/customers', { headers: asUser(cookie) });
    expect(list.statusCode).toBe(200);
    const body = { external_id: 'first', name: 'First' };
    const noToken = await api.request('POST', '/v1/customers', { body, headers: asUser(cookie) });
    expect(noToken.statusCode).toBe(403);
    expect(noToken.json<{ code: string }>().code).toBe('csrf_failed');
    const wrong = await api.request('POST', '/v1/customers', {
      body,
      headers: asUser(cookie, `${session.csrf_token}x`),
    });
    expect(wrong.statusCode).toBe(403);
    const ok = await api.request('POST', '/v1/customers', {
      body,
      headers: asUser(cookie, session.csrf_token),
    });
    expect(ok.statusCode).toBe(201);
  });

  it('records the signed-in user as the actor of audited changes', async () => {
    const { cookie, session } = await signup();
    const created = await api.request('POST', '/v1/customers', {
      body: { external_id: 'audited' },
      headers: asUser(cookie, session.csrf_token),
    });
    const id = created.json<{ id: string }>().id;
    await api.request('POST', `/v1/customers/${id}/archive`, {
      headers: asUser(cookie, session.csrf_token),
    });
    const { rows } = await api.t.admin.query<{ actor_type: string; actor_id: string }>(
      `SELECT actor_type, actor_id FROM audit_log WHERE action = 'customer.archived' AND target_id = $1`,
      [id],
    );
    expect(rows).toEqual([{ actor_type: 'user', actor_id: session.user.id }]);
  });

  it('keeps tenants apart: a session never reaches another tenant', async () => {
    const { cookie } = await signup();
    const res = await api.request('GET', `/v1/customers/${keyed.customerId}`, {
      headers: asUser(cookie),
    });
    expect(res.statusCode).toBe(404);
  });

  it('GET /v1/auth/session needs a session; an admin key gets 403 session_required', async () => {
    const { cookie, session } = await signup();
    const mine = await api.request('GET', '/v1/auth/session', { headers: asUser(cookie) });
    expect(mine.statusCode).toBe(200);
    expect(mine.json<SessionBody>().csrf_token).toBe(session.csrf_token);
    const key = await api.request('GET', '/v1/auth/session', { token: keyed.adminKey });
    expect(key.statusCode).toBe(403);
    expect(key.json<{ code: string }>().code).toBe('session_required');
    expect((await api.request('GET', '/v1/auth/session')).statusCode).toBe(401);
  });

  it('ends at sign-out, and when the idle or absolute limit has passed', async () => {
    const { cookie, session } = await signup();
    const out = await api.request('POST', '/v1/auth/logout', {
      headers: asUser(cookie, session.csrf_token),
    });
    expect(out.statusCode).toBe(200);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    expect(
      (await api.request('GET', '/v1/auth/session', { headers: asUser(cookie) })).statusCode,
    ).toBe(401);

    const idle = await signup();
    await api.t.admin.query(
      `UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1`,
      [idle.session.user.id],
    );
    expect(
      (await api.request('GET', '/v1/customers', { headers: asUser(idle.cookie) })).statusCode,
    ).toBe(401);
    const { rows } = await api.t.admin.query('SELECT 1 FROM sessions WHERE user_id = $1', [
      idle.session.user.id,
    ]);
    expect(rows).toHaveLength(0);

    const old = await signup();
    await api.t.admin.query(
      `UPDATE sessions SET created_at = now() - interval '12 hours 1 second' WHERE user_id = $1`,
      [old.session.user.id],
    );
    expect(
      (await api.request('GET', '/v1/customers', { headers: asUser(old.cookie) })).statusCode,
    ).toBe(401);
  });

  it('moves the idle expiry forward on activity', async () => {
    const { cookie, session } = await signup();
    await api.t.admin.query(
      `UPDATE sessions SET expires_at = now() + interval '5 minutes' WHERE user_id = $1`,
      [session.user.id],
    );
    await api.request('GET', '/v1/customers', { headers: asUser(cookie) });
    const { rows } = await api.t.admin.query<{ left: number }>(
      `SELECT extract(epoch FROM expires_at - now())::int AS left FROM sessions WHERE user_id = $1`,
      [session.user.id],
    );
    expect(rows[0]?.left).toBeGreaterThan(29 * 60);
  });
});

describe('POST /v1/auth/login (FR-TEN-02, NFR-SEC-08)', () => {
  const login = (email: string, password: string, headers = from()) =>
    api.request('POST', '/v1/auth/login', { body: { email, password }, headers });

  it('signs in with the right password in any email case; wrong ones get the same 401', async () => {
    const { email } = await signup();
    const ok = await login(email.toUpperCase(), PASSWORD);
    expect(ok.statusCode).toBe(200);
    expect(cookieOf(ok.headers['set-cookie'])).toMatch(/^ml_session=/);
    const wrong = await login(email, `${PASSWORD}!`);
    const unknown = await login(`${randomUUID()}@nobody.example`, PASSWORD);
    for (const res of [wrong, unknown]) {
      expect(res.statusCode).toBe(401);
      expect(res.json<{ code: string; detail?: string }>()).toMatchObject({
        code: 'invalid_credentials',
      });
    }
  });

  it('locks an account after 10 failures in 15 minutes, even from many addresses', async () => {
    const { email, session } = await signup();
    for (let i = 0; i < 10; i += 1) {
      expect((await login(email, 'wrong password')).statusCode).toBe(401);
    }
    const locked = await login(email, PASSWORD);
    expect(locked.statusCode).toBe(429);
    expect(locked.json<{ code: string }>().code).toBe('login_locked');
    expect(locked.headers['retry-after']).toBe('900');
    const { rows } = await api.t.admin.query<{ failed_logins: number; locked: boolean }>(
      `SELECT failed_logins, locked_until > now() AS locked FROM admin_users WHERE id = $1`,
      [session.user.id],
    );
    expect(rows[0]).toEqual({ failed_logins: 10, locked: true });
    const audit = await api.t.admin.query(
      `SELECT 1 FROM audit_log WHERE action = 'admin_user.locked' AND target_id = $1`,
      [session.user.id],
    );
    expect(audit.rows).toHaveLength(1);
  });

  it('limits attempts per client address', async () => {
    const address = { 'x-forwarded-for': '203.0.113.77' };
    const email = `${randomUUID()}@nobody.example`;
    const codes: number[] = [];
    for (let i = 0; i < 11; i += 1) codes.push((await login(email, 'x', address)).statusCode);
    expect(codes.slice(0, 10).every((code) => code === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });
});

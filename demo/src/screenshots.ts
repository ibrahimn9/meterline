/**
 * Captures every dashboard screen of the demo workspace (demo/README.md):
 *
 *   node --env-file=infra/compose/.env demo/src/screenshots.ts
 *
 * Needs the demo stack, the API on 3002 and the dashboard on 5173. Writes PNG files at twice the
 * CSS size to demo/data/screens/, light and dark.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';
import type { Page } from '@playwright/test';

import { API_URL, DASHBOARD_URL, loadState, log } from './env.ts';

const state = await loadState();
const OUT = fileURLToPath(new URL('../data/screens/', import.meta.url));
await mkdir(OUT, { recursive: true });

const auth = { Authorization: `Bearer ${state.adminKey}` };
async function api<T>(path: string): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, { headers: auth });
  if (!response.ok) throw new Error(`${path}: ${String(response.status)}`);
  return (await response.json()) as T;
}

interface InvoiceRow {
  id: string;
  number: string;
  status: string;
  customer: { external_id: string };
}
/** Newest first. */
const invoices = (await api<{ data: InvoiceRow[] }>('/v1/invoices?limit=100')).data;
const invoiceOf = (externalId: string, fromNewest = 0): string => {
  const row = invoices.filter((i) => i.customer.external_id === externalId)[fromNewest];
  if (row === undefined) throw new Error(`no invoice ${String(fromNewest)} for ${externalId}`);
  return row.id;
};
const endpoints = (await api<{ data: { id: string; url: string }[] }>('/v1/webhook-endpoints'))
  .data;
const crm = endpoints.find((e) => e.url.endsWith('crm-sync'))?.id ?? '';
const customerId = (externalId: string) => state.customers[externalId] ?? '';

const kestrel = customerId('cus_kestrel_notes');
const explained = invoiceOf('cus_kestrel_notes');
/** Its late usage was billed by the invoice after it. */
const settled = invoiceOf('cus_kestrel_notes', 1);
const wallet = invoiceOf('cus_mercato_vivo', 2);
const recovered = invoiceOf('cus_tidepool_labs', 2);
const creditedInvoice = invoiceOf('cus_fjordline');
const failed = invoiceOf('cus_brightloom', 1);

interface Shot {
  name: string;
  path: string;
  /** Clicks and waits before the capture. */
  act?: (page: Page) => Promise<void>;
  /** The whole page instead of the window. */
  full?: boolean;
}

const showCalculation = async (page: Page) => {
  await page
    .getByRole('row', { name: /LLM tokens/ })
    .first()
    .getByRole('button', { name: 'Show calculation' })
    .click();
};

const SHOTS: readonly Shot[] = [
  { name: 'overview', path: '/' },
  { name: 'customers', path: '/customers' },
  { name: 'customer', path: `/customers/${kestrel}`, full: true },
  { name: 'customer-api-panel', path: `/customers/${kestrel}?api=true` },
  { name: 'customer-invoices', path: `/customers/${kestrel}?tab=invoices` },
  { name: 'invoices', path: '/invoices' },
  { name: 'invoices-failed', path: '/invoices?status=payment_failed' },
  { name: 'invoice', path: `/invoices/${explained}`, full: true },
  { name: 'invoice-calculation', path: `/invoices/${explained}`, act: showCalculation, full: true },
  {
    name: 'invoice-events',
    path: `/invoices/${explained}`,
    act: async (page) => {
      await showCalculation(page);
      await page
        .getByRole('button', { name: /View events/ })
        .first()
        .click();
    },
  },
  { name: 'invoice-verification', path: `/invoices/${settled}?tab=verification` },
  { name: 'invoice-timeline', path: `/invoices/${creditedInvoice}?tab=timeline` },
  { name: 'invoice-credited', path: `/invoices/${creditedInvoice}`, full: true },
  { name: 'invoice-wallet-credit', path: `/invoices/${wallet}`, full: true },
  { name: 'invoice-payment-recovered', path: `/invoices/${recovered}?tab=payments` },
  { name: 'invoice-payment-failed', path: `/invoices/${failed}?tab=payments` },
  { name: 'plans', path: '/plans' },
  { name: 'plan', path: '/plans/scale' },
  {
    name: 'plan-editor',
    path: '/plans/new?from=growth',
    act: async (page) => {
      const quantities = page.getByLabel('Preview quantity');
      for (const [i, value] of ['250000000', '120000', '900000', '18'].entries()) {
        await quantities.nth(i).fill(value);
      }
      await page.waitForTimeout(900);
    },
    full: true,
  },
  { name: 'metrics', path: '/metrics' },
  { name: 'metric', path: '/metrics/llm_tokens' },
  { name: 'metric-editor', path: '/metrics/new?from=llm_tokens', full: true },
  { name: 'events', path: '/events', full: true },
  { name: 'events-7d', path: '/events?range=7d', full: true },
  { name: 'webhooks', path: '/developers/webhooks' },
  { name: 'webhook-dead-letters', path: `/developers/webhooks/${crm}?tab=dead` },
  {
    name: 'webhook-attempts',
    path: `/developers/webhooks/${crm}?tab=dead`,
    act: async (page) => {
      await page.getByRole('button', { name: 'Show details' }).first().click();
    },
    full: true,
  },
  { name: 'api-keys', path: '/developers/api-keys' },
  { name: 'audit-log', path: '/audit-log' },
  { name: 'settings', path: '/settings' },
  { name: 'get-started', path: '/get-started' },
  {
    name: 'search',
    path: '/',
    act: async (page) => {
      await page.keyboard.press('Control+k');
      await page
        .getByRole('combobox', { name: 'Search' })
        .or(page.getByPlaceholder(/Customers, transaction/))
        .first()
        .fill('or');
      await page.waitForTimeout(600);
    },
  },
];

const browser = await chromium.launch();
const problems: string[] = [];
try {
  for (const theme of ['light', 'dark'] as const) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      colorScheme: theme,
      reducedMotion: 'reduce',
      locale: 'en-GB',
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => problems.push(`${theme} ${page.url()}: ${error.message}`));
    await page.goto(`${DASHBOARD_URL}/login`);
    if (theme === 'light') {
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${OUT}sign-in-light.png` });
    }
    await page.getByLabel(/email/i).fill(state.email);
    await page.getByLabel('Password').fill(state.password);
    await page.getByRole('button', { name: /sign in|log in/i }).click();
    await page.getByRole('heading', { name: 'Overview' }).waitFor();
    for (const shot of SHOTS) {
      try {
        await page.goto(`${DASHBOARD_URL}${shot.path}`);
        await page.waitForLoadState('networkidle');
        await shot.act?.(page);
        await page.waitForLoadState('networkidle');
        await page.waitForTimeout(250);
        // A taller window, not a stitched page, so the sidebar runs the whole height.
        if (shot.full === true) {
          const height = await page.evaluate(() => document.documentElement.scrollHeight);
          await page.setViewportSize({ width: 1440, height: Math.max(900, height) });
          await page.waitForTimeout(250);
        }
        await page.screenshot({ path: `${OUT}${shot.name}-${theme}.png` });
        await page.setViewportSize({ width: 1440, height: 900 });
      } catch (error) {
        problems.push(`${theme} ${shot.name}: ${(error as Error).message.split('\n')[0] ?? ''}`);
      }
    }
    await context.close();
    log(`${theme}: ${String(SHOTS.length)} screens`);
  }
} finally {
  await browser.close();
}

const pdf = await fetch(`${API_URL}/v1/invoices/${explained}/pdf`, { headers: auth });
if (pdf.ok) await writeFile(`${OUT}invoice.pdf`, Buffer.from(await pdf.arrayBuffer()));
else problems.push(`pdf: ${String(pdf.status)}`);

for (const problem of problems) log(`PROBLEM ${problem}`);
process.exitCode = problems.length === 0 ? 0 : 1;

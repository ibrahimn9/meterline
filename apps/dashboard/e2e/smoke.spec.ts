/**
 * The dashboard smoke of tech spec §6.1: sign up → API key → customer → metric → plan →
 * subscribe → send events → see usage → close the period (test mode) → the invoice. Every step
 * goes through the UI except sending events, which is the ingest API's job.
 */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { PORTS } from '../playwright.config.ts';

/** Full-page captures for a human look at each screen (test-results/, not committed). */
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/screens/${name}.png`, fullPage: true });

test('a new workspace bills its first usage', async ({ page, request }) => {
  const run = Date.now().toString(36);

  // Sign up lands on the get-started checklist.
  await page.goto('/signup');
  await page.getByLabel('Company name').fill(`E2E ${run}`);
  await page.getByLabel('Work email').fill(`e2e-${run}@example.test`);
  await page.getByLabel('Password').fill('correct horse battery staple');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Get started' })).toBeVisible();
  await shot(page, '01-get-started');

  // 1. An ingest key, shown once; "I've stored it" waits for Copy.
  await page.goto('/developers/api-keys');
  await page.getByRole('button', { name: 'Create key' }).first().click();
  await page.getByLabel('Name').fill('E2E ingest');
  await page.getByRole('dialog').getByRole('button', { name: 'Create key' }).click();
  const stored = page.getByRole('button', { name: "I've stored it" });
  await expect(stored).toBeDisabled();
  await shot(page, '02-one-time-key');
  const secret = page.locator('.secret code');
  await expect(secret).toHaveText(/^ml_ingest_[A-Za-z0-9]{43}$/);
  const key = (await secret.textContent()) ?? '';
  await page.getByRole('dialog').getByRole('button', { name: 'Copy' }).click();
  await stored.click();
  await expect(page.getByRole('cell', { name: 'E2E ingest' })).toBeVisible();

  // 2. A customer.
  await page.goto('/customers');
  await page.getByRole('button', { name: 'Create customer' }).first().click();
  await page.getByLabel('External ID').fill('test-customer');
  await page.getByLabel('Name').fill('Test customer');
  await page.getByRole('dialog').getByRole('button', { name: 'Create customer' }).click();
  await expect(page.getByRole('heading', { name: /Test customer/ })).toBeVisible();
  const customerUrl = page.url();

  // 3. A metric counting api_calls.
  await page.goto('/metrics/new?code=api_calls');
  await page.getByLabel('Name').fill('API calls');
  await page.getByRole('button', { name: 'Create metric' }).click();
  await expect(page).toHaveURL(/\/metrics\/api_calls$/);

  // 4. A plan: €10 a month plus €0.50 per call.
  await page.goto('/plans/new');
  await page.getByLabel('Name').fill('Starter');
  await page.getByLabel('Code').fill('starter');
  await page.getByLabel('Base fee (€ per month)').fill('10');
  await page.getByRole('button', { name: 'Add charge' }).click();
  await page.getByRole('radio', { name: /per unit/i }).check();
  await page.getByLabel('Unit price (€)').fill('0.50');
  await page.getByRole('button', { name: 'Create plan' }).click();
  await expect(page).toHaveURL(/\/plans\/starter$/);
  await shot(page, '03-plan');

  // 5. Subscribe the customer.
  await page.goto(customerUrl);
  await page.getByRole('button', { name: 'Subscribe to plan' }).click();
  await page.getByRole('dialog').getByLabel('Plan').selectOption('starter');
  await page.getByRole('dialog').getByRole('button', { name: 'Subscribe' }).click();
  await expect(page.getByRole('heading', { name: /Current period/ })).toBeVisible();

  // 6. Three events through the ingest API, one of them sent twice: it counts once.
  const send = (transaction: string) =>
    request.post(`http://localhost:${String(PORTS.ingest)}/v1/events`, {
      headers: { Authorization: `Bearer ${key}` },
      data: {
        transaction_id: transaction,
        customer_external_id: 'test-customer',
        code: 'api_calls',
        properties: {},
      },
    });
  for (const transaction of [`${run}-1`, `${run}-2`, `${run}-3`, `${run}-3`]) {
    expect((await send(transaction)).status()).toBe(202);
  }

  // 7. The usage meter shows them once the sink has stored them.
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole('img', { name: 'API calls: 3 used' })).toBeVisible({
      timeout: 2000,
    });
  }).toPass({ timeout: 60_000 });
  // The estimate prices the same usage (FR-USG-02): 3 × €0.50, once its 30 s cache (LLD 4 §7)
  // from the subscribe step has expired.
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole('row', { name: /^API calls/ })).toContainText('€1.50', {
      timeout: 2000,
    });
  }).toPass({ timeout: 60_000, intervals: [5000] });
  await shot(page, '04-customer-usage');

  // 8. Close the period now (test mode only) and open the invoice it produces.
  await page.getByRole('button', { name: 'Close period now' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close period now' }).click();
  await expect(async () => {
    await page.goto('/invoices');
    // A finalized invoice has its number (BR-54); a draft would show "Draft".
    await page
      .getByRole('row', { name: /Test customer/ })
      .getByRole('link', { name: /-\d{4}-\d{6}$/ })
      .first()
      .click({ timeout: 2000 });
  }).toPass({ timeout: 90_000 });

  await expect(page.getByRole('row', { name: /API calls/ })).toContainText('€1.50');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(/-\d{4}-\d{6}/);
  await shot(page, '05-invoice');
  const invoiceUrl = page.url();
  await page.goto('/');
  await expect(page.locator('.hero-figure')).toContainText('€');
  await expect(page.locator('.tile-value').first()).toHaveText('3');
  await shot(page, '06-overview');
  await page.goto('/events');
  await expect(page.getByText('Accepted 3 · Duplicates 1 · Rejected 0')).toBeVisible();
  await shot(page, '07-events');

  // 9. Rotate the key (FR-TEN-05): a new key is shown once, the old one expires after the overlap.
  await page.goto('/developers/api-keys');
  await page.getByRole('button', { name: 'Rotate' }).click();
  await page.getByLabel('Overlap (hours)').fill('24');
  await page.getByRole('dialog').getByRole('button', { name: 'Rotate key' }).click();
  await expect(secret).toHaveText(/^ml_ingest_[A-Za-z0-9]{43}$/);
  await expect(secret).not.toHaveText(key);
  await page.getByRole('dialog').getByRole('button', { name: 'Copy' }).click();
  await page.getByRole('button', { name: "I've stored it" }).click();
  await expect(page.getByText(/Expiring · expires in 2[34] h/)).toBeVisible();
  await shot(page, '08-api-keys');

  await page.goto('/developers/webhooks');
  await expect(page.getByText('No endpoints yet.')).toBeVisible();
  await page.getByRole('button', { name: 'Add endpoint' }).click();
  await shot(page, '09-add-endpoint');

  // 10. An endpoint on a documentation domain, disabled at once so nothing is ever delivered.
  await page.getByLabel('URL').fill('https://example.com/meterline-e2e');
  await page.getByRole('dialog').getByRole('button', { name: 'Add endpoint' }).click();
  await expect(secret).toHaveText(/^whsec_/);
  await page.getByRole('dialog').getByRole('button', { name: 'Copy' }).click();
  await page.getByRole('button', { name: "I've stored it" }).click();
  await expect(page).toHaveURL(/\/developers\/webhooks\/[0-9a-f-]{36}$/);
  await page.getByRole('button', { name: 'Disable' }).click();
  await expect(page.getByRole('button', { name: 'Enable' })).toBeVisible();
  await expect(page.getByText('No deliveries yet.')).toBeVisible();
  await shot(page, '10-endpoint');

  // A look at the remaining screens with real data.
  await page.goto('/customers');
  await expect(page.getByRole('cell', { name: 'Starter v1' })).toBeVisible();
  await shot(page, '11-customers');
  await page.goto(invoiceUrl);
  await page.getByRole('button', { name: 'Show calculation' }).click();
  await shot(page, '12-invoice-breakdown');
  await page.getByRole('button', { name: /^Verification/ }).click();
  await expect(page.getByText(/Matches|Explained/).first()).toBeVisible();
  await shot(page, '13-verification');
  await page.goto('/audit-log');
  await expect(page.getByRole('cell', { name: /invoice/ }).first()).toBeVisible();
  await shot(page, '14-audit-log');
  await page.goto('/settings');
  await expect(page.getByText(`E2E ${run}`)).toBeVisible();
  await shot(page, '15-settings');
  await page.getByRole('button', { name: 'Use dark theme' }).click();
  await page.goto(customerUrl);
  await expect(page.getByRole('img', { name: 'API calls: 0 used' })).toBeVisible();
  await shot(page, '16-customer-dark');
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto(invoiceUrl);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await shot(page, '17-invoice-1000px-dark');
});

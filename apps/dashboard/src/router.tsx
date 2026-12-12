/**
 * Routes of UI/UX 3 §1. Every filter, tab and open line lives in the URL (§3), validated here so a
 * hand-edited URL cannot put a page in an impossible state.
 */
import { createRootRoute, createRoute, createRouter } from '@tanstack/react-router';

import { AppLayout, NotFound, RootLayout } from './layout.tsx';
import { AuditLogPage } from './pages/audit-log.tsx';
import { LoginPage, SignupPage } from './pages/auth.tsx';
import { CustomerPage } from './pages/customer.tsx';
import { CustomersPage } from './pages/customers.tsx';
import { ApiKeysPage } from './pages/api-keys.tsx';
import { EventsPage } from './pages/events.tsx';
import { GetStartedPage } from './pages/get-started.tsx';
import { InvoicePage } from './pages/invoice.tsx';
import { InvoicesPage } from './pages/invoices.tsx';
import { MetricEditorPage, MetricPage, MetricsPage } from './pages/metrics.tsx';
import { OverviewPage } from './pages/overview.tsx';
import { PlanEditorPage, PlanPage, PlansPage } from './pages/plans.tsx';
import { SettingsPage } from './pages/settings.tsx';
import { WebhookEndpointPage, WebhooksPage } from './pages/webhooks.tsx';

type Search = Record<string, unknown>;

/** A non-empty string search value, or undefined. */
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;
/** One of the allowed values, or undefined. */
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  allowed.find((a) => a === value);

/**
 * Search params are all optional: a link may leave any of them out, and an undefined value is
 * dropped so it never appears in the URL as `?q=`.
 */
type Optional<T> = { [K in keyof T]?: T[K] };
const optional = <T extends Record<string, unknown>>(values: T): Optional<T> =>
  Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as Optional<T>;

export const INVOICE_STATUSES = ['draft', 'finalized', 'payment_failed', 'paid', 'voided'] as const;

export function createAppRouter() {
  const rootRoute = createRootRoute({ component: RootLayout, notFoundComponent: NotFound });

  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/login',
    validateSearch: (s: Search) => optional({ next: text(s.next) }),
    component: LoginPage,
  });
  const signupRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/signup',
    component: SignupPage,
  });

  // The session check lives in AppLayout, which sends a signed-out visitor to /login.
  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: 'app',
    component: AppLayout,
  });

  const child = <P extends string>(path: P) => ({ getParentRoute: () => appRoute, path });

  const overview = createRoute({ ...child('/'), component: OverviewPage });
  const customers = createRoute({
    ...child('/customers'),
    validateSearch: (s: Search) =>
      optional({
        q: text(s.q),
        status: oneOf(s.status, ['active', 'archived'] as const),
        cursor: text(s.cursor),
      }),
    component: CustomersPage,
  });
  const customer = createRoute({
    ...child('/customers/$customerId'),
    validateSearch: (s: Search) =>
      optional({
        tab: oneOf(s.tab, ['overview', 'invoices', 'activity'] as const),
        api: s.api === true || s.api === 'true' ? true : undefined,
      }),
    component: CustomerPage,
  });
  const invoices = createRoute({
    ...child('/invoices'),
    validateSearch: (s: Search) =>
      optional({
        status: oneOf(s.status, INVOICE_STATUSES),
        customer: text(s.customer),
        cursor: text(s.cursor),
      }),
    component: InvoicesPage,
  });
  const invoice = createRoute({
    ...child('/invoices/$invoiceId'),
    validateSearch: (s: Search) =>
      optional({
        tab: oneOf(s.tab, ['lines', 'payments', 'timeline', 'verification'] as const),
        open: text(s.open),
        events: text(s.events),
      }),
    component: InvoicePage,
  });
  const plans = createRoute({ ...child('/plans'), component: PlansPage });
  const planNew = createRoute({
    ...child('/plans/new'),
    validateSearch: (s: Search) => optional({ from: text(s.from) }),
    component: PlanEditorPage,
  });
  const plan = createRoute({ ...child('/plans/$code'), component: PlanPage });
  const metrics = createRoute({ ...child('/metrics'), component: MetricsPage });
  const metricNew = createRoute({
    ...child('/metrics/new'),
    validateSearch: (s: Search) => optional({ code: text(s.code), from: text(s.from) }),
    component: MetricEditorPage,
  });
  const metric = createRoute({ ...child('/metrics/$code'), component: MetricPage });
  const events = createRoute({
    ...child('/events'),
    validateSearch: (s: Search) =>
      optional({
        range: oneOf(s.range, ['24h', '7d'] as const),
        txn: text(s.txn),
      }),
    component: EventsPage,
  });
  const apiKeys = createRoute({ ...child('/developers/api-keys'), component: ApiKeysPage });
  const webhooks = createRoute({ ...child('/developers/webhooks'), component: WebhooksPage });
  const webhook = createRoute({
    ...child('/developers/webhooks/$endpointId'),
    validateSearch: (s: Search) =>
      optional({
        tab: oneOf(s.tab, ['deliveries', 'dead'] as const),
        cursor: text(s.cursor),
      }),
    component: WebhookEndpointPage,
  });
  const auditLog = createRoute({
    ...child('/audit-log'),
    validateSearch: (s: Search) =>
      optional({
        target_type: text(s.target_type),
        target_id: text(s.target_id),
        cursor: text(s.cursor),
      }),
    component: AuditLogPage,
  });
  const settings = createRoute({ ...child('/settings'), component: SettingsPage });
  const getStarted = createRoute({ ...child('/get-started'), component: GetStartedPage });

  const routeTree = rootRoute.addChildren([
    loginRoute,
    signupRoute,
    appRoute.addChildren([
      overview,
      customers,
      customer,
      invoices,
      invoice,
      plans,
      planNew,
      plan,
      metrics,
      metricNew,
      metric,
      events,
      apiKeys,
      webhooks,
      webhook,
      auditLog,
      settings,
      getStarted,
    ]),
  ]);

  return createRouter({ routeTree, defaultPreload: 'intent', scrollRestoration: true });
}

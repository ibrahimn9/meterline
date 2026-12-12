import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useState } from 'react';

import { TimeChart } from '../components/chart.tsx';
import { Icon } from '../components/icon.tsx';
import { Confirm, Dialog, SidePanel, useToast } from '../components/overlay.tsx';
import {
  Button,
  CodeBlock,
  CopyId,
  ErrorBanner,
  Field,
  PageHeader,
  Qty,
  SkeletonRows,
  Status,
} from '../components/ui.tsx';
import { ApiError, get, post, qs } from '../lib/api.ts';
import { PUBLIC_API_URL } from '../lib/config.ts';
import { date, dateTime, interval, money, period, quantity, time } from '../lib/format.ts';
import { useNow } from '../lib/now.ts';
import { useSession } from '../lib/session.ts';
import type {
  Customer,
  CustomerUsage,
  InvoicePage,
  PaymentMethodSetup,
  PlanPage,
  Subscription,
  UpcomingInvoice,
  UsageDaily,
} from '../lib/types.ts';
import { AuditTimeline } from './audit-log.tsx';

type Tab = 'overview' | 'invoices' | 'activity';

export function CustomerPage() {
  const { customerId } = useParams({ from: '/app/customers/$customerId' });
  const search = useSearch({ from: '/app/customers/$customerId' });
  const navigate = useNavigate({ from: '/customers/$customerId' });
  const tab: Tab = search.tab ?? 'overview';
  const customer = useQuery({
    queryKey: ['customer', customerId],
    queryFn: ({ signal }) => get<Customer>(`/v1/customers/${customerId}`, signal),
  });

  if (customer.isPending) return <PageHeader title="Customer" lede="Loading…" />;
  if (customer.isError) {
    return (
      <>
        <PageHeader
          title="Customer"
          back={
            <Link to="/customers" search={{}}>
              ← Customers
            </Link>
          }
        />
        <ErrorBanner error={customer.error} onRetry={() => void customer.refetch()} />
      </>
    );
  }
  const c = customer.data;
  const setTab = (next: Tab) =>
    void navigate({ search: (s) => ({ ...s, tab: next === 'overview' ? undefined : next }) });

  return (
    <>
      <PageHeader
        back={
          <Link to="/customers" search={{}}>
            ← Customers
          </Link>
        }
        title={
          <>
            {c.name ?? (c.pii_erased_at === null ? c.external_id : 'Erased customer')}{' '}
            <CopyId value={c.external_id} full /> <Status entity="customer" status={c.status} />
          </>
        }
        lede={[
          c.email,
          c.has_payment_method ? 'Card saved' : 'No card saved',
          `customer since ${date(c.created_at)}`,
        ]
          .filter(Boolean)
          .join(' · ')}
        actions={<CustomerActions customer={c} />}
      />
      <nav className="tabs" aria-label="Customer sections">
        {(['overview', 'invoices', 'activity'] as const).map((t) => (
          <button
            key={t}
            type="button"
            className={tab === t ? 'on' : undefined}
            aria-current={tab === t ? 'page' : undefined}
            onClick={() => {
              setTab(t);
            }}
          >
            {t === 'overview' ? 'Overview' : t === 'invoices' ? 'Invoices' : 'Activity'}
          </button>
        ))}
        <button
          type="button"
          className="api"
          onClick={() => void navigate({ search: (s) => ({ ...s, api: true }) })}
        >
          API ⟨/⟩
        </button>
      </nav>
      {tab === 'overview' ? <CustomerOverview customer={c} /> : null}
      {tab === 'invoices' ? <CustomerInvoices customerId={c.id} limit={50} /> : null}
      {tab === 'activity' ? <AuditTimeline targetType="customer" targetId={c.id} /> : null}
      {search.api === true ? (
        <ApiPanel
          title="Fetch this customer"
          path={`/v1/customers/ext:${c.external_id}`}
          onClose={() => void navigate({ search: (s) => ({ ...s, api: undefined }) })}
        />
      ) : null}
    </>
  );
}

/** The curl that fetches the object, with the signed-in tenant's API base (UI/UX 1 §5). */
export function ApiPanel({
  title,
  path,
  onClose,
}: {
  title: string;
  path: string;
  onClose: () => void;
}) {
  return (
    <SidePanel title={title} onClose={onClose}>
      <p className="meta">Use an admin key from Developers → API keys.</p>
      <CodeBlock
        code={`curl ${PUBLIC_API_URL}${path} \\\n  -H "Authorization: Bearer $METERLINE_ADMIN_KEY"`}
      />
    </SidePanel>
  );
}

function CustomerActions({ customer: c }: { customer: Customer }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [confirm, setConfirm] = useState<'archive' | 'erase' | null>(null);
  const [typed, setTyped] = useState('');
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['customer', c.id] });
  const setup = useMutation({
    mutationFn: () => post<PaymentMethodSetup>(`/v1/customers/${c.id}/payment-method-setup`),
    onSuccess: (s) => {
      void navigator.clipboard.writeText(s.url);
      toast(`Card setup link copied; it expires ${dateTime(s.expires_at)}.`);
    },
  });
  const archive = useMutation({
    mutationFn: () => post<Customer>(`/v1/customers/${c.id}/archive`),
    onSuccess: () => {
      setConfirm(null);
      refresh();
      toast('Customer archived.');
    },
  });
  const erase = useMutation({
    mutationFn: () => post<Customer>(`/v1/customers/${c.id}/erase`),
    onSuccess: () => {
      setConfirm(null);
      refresh();
      toast('Personal data erased.');
    },
  });
  const erased = c.pii_erased_at !== null;
  return (
    <>
      <Button
        icon="credit-card"
        busy={setup.isPending}
        disabledReason={
          erased
            ? 'Erased customers cannot be charged'
            : c.status === 'archived'
              ? 'Archived customers cannot save a card'
              : null
        }
        onClick={() => {
          setup.mutate();
        }}
      >
        Card setup link
      </Button>
      <Button
        variant="ghost"
        disabledReason={c.status === 'archived' ? 'Already archived' : null}
        onClick={() => {
          setConfirm('archive');
        }}
      >
        Archive
      </Button>
      <Button
        variant="ghost"
        disabledReason={erased ? 'Already erased' : null}
        onClick={() => {
          setTyped('');
          setConfirm('erase');
        }}
      >
        Erase
      </Button>
      {setup.isError ? <ErrorBanner error={setup.error} /> : null}
      <Confirm
        open={confirm === 'archive'}
        title={`Archive ${c.name ?? c.external_id}?`}
        action="Archive customer"
        busy={archive.isPending}
        onClose={() => {
          setConfirm(null);
        }}
        onConfirm={() => {
          archive.mutate();
        }}
      >
        <p>
          Archived customers keep their invoices. Customers with a live subscription or an unpaid
          invoice cannot be archived.
        </p>
        {archive.isError ? <ErrorBanner error={archive.error} /> : null}
      </Confirm>
      <Dialog
        open={confirm === 'erase'}
        title={`Erase ${c.external_id}?`}
        onClose={() => {
          setConfirm(null);
        }}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setConfirm(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              busy={erase.isPending}
              disabledReason={typed === c.external_id ? null : 'Type the external ID to confirm'}
              onClick={() => {
                erase.mutate();
              }}
            >
              Erase personal data
            </Button>
          </>
        }
      >
        <p>
          Name, email and billing address are removed for good. Invoices stay in your records with
          the customer pseudonymized. This cannot be undone.
        </p>
        <Field label={`Type ${c.external_id} to confirm`} id="erase-confirm">
          <input
            id="erase-confirm"
            className="mono-input"
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
            }}
          />
        </Field>
        {erase.isError ? <ErrorBanner error={erase.error} /> : null}
      </Dialog>
    </>
  );
}

function CustomerOverview({ customer: c }: { customer: Customer }) {
  const sub = c.subscription;
  return (
    <div className="stack-lg">
      {sub === null ? <NotSubscribed customer={c} /> : <CurrentPeriod customer={c} />}
      {sub === null || sub.status === 'pending' ? null : (
        <div className="two-col">
          <Estimate customerId={c.id} periodStart={sub.current_period_start} />
          <DailyUsage customerId={c.id} />
        </div>
      )}
      <section>
        <div className="section-head">
          <h2 className="section-title">Recent invoices</h2>
          <Link to="/invoices" search={{ customer: c.id }}>
            View all →
          </Link>
        </div>
        <CustomerInvoices customerId={c.id} limit={5} />
      </section>
    </div>
  );
}

function NotSubscribed({ customer: c }: { customer: Customer }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="card pad">
      <h2 className="section-title">Not subscribed</h2>
      <p className="sub">Usage is recorded but not billed.</p>
      <Button
        variant="primary"
        disabledReason={c.status === 'archived' ? 'Archived customers cannot subscribe' : null}
        onClick={() => {
          setOpen(true);
        }}
      >
        Subscribe to plan
      </Button>
      <Subscribe
        customer={c}
        open={open}
        onClose={() => {
          setOpen(false);
        }}
      />
    </section>
  );
}

function Subscribe({
  customer: c,
  open,
  onClose,
}: {
  customer: Customer;
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const plans = useQuery({
    queryKey: ['plans'],
    queryFn: ({ signal }) => get<PlanPage>('/v1/plans?limit=200', signal),
    enabled: open,
  });
  const [code, setCode] = useState('');
  const subscribe = useMutation({
    mutationFn: () => post<Subscription>('/v1/subscriptions', { customer: c.id, plan_code: code }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['customer', c.id] });
      onClose();
    },
  });
  const options = (plans.data?.data ?? []).filter((p) => p.current_version !== null);
  return (
    <Dialog
      open={open}
      title={`Subscribe ${c.name ?? c.external_id}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={subscribe.isPending}
            disabledReason={code === '' ? 'Choose a plan' : null}
            onClick={() => {
              subscribe.mutate();
            }}
          >
            Subscribe
          </Button>
        </>
      }
    >
      {options.length === 0 && plans.isSuccess ? (
        <p>
          No plans yet.{' '}
          <Link to="/plans/new" search={{ from: undefined }}>
            Create a plan
          </Link>{' '}
          first.
        </p>
      ) : (
        <Field label="Plan" id="plan" help="The period starts now and renews monthly on this day.">
          <select
            id="plan"
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
            }}
          >
            <option value="">Choose…</option>
            {options.map((p) => (
              <option key={p.code} value={p.code}>
                {p.name} (v{String(p.current_version?.version ?? 1)})
              </option>
            ))}
          </select>
        </Field>
      )}
      {subscribe.isError ? <ErrorBanner error={subscribe.error} /> : null}
    </Dialog>
  );
}

function CurrentPeriod({ customer: c }: { customer: Customer }) {
  const sub = c.subscription;
  const session = useSession();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [terminating, setTerminating] = useState(false);
  const [closing, setClosing] = useState(false);
  const usage = useQuery({
    queryKey: ['customer-usage', c.id],
    queryFn: ({ signal }) => get<CustomerUsage>(`/v1/customers/${c.id}/usage`, signal),
    enabled: sub !== null && sub.status !== 'pending',
    refetchInterval: 30_000,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['customer', c.id] });
    void queryClient.invalidateQueries({ queryKey: ['customer-usage', c.id] });
    void queryClient.invalidateQueries({ queryKey: ['estimate', c.id] });
    void queryClient.invalidateQueries({ queryKey: ['invoices'] });
  };
  const terminate = useMutation({
    mutationFn: (when: 'now' | 'period_end') =>
      post<Subscription>(`/v1/subscriptions/${sub?.id ?? ''}/terminate`, { when }),
    onSuccess: () => {
      setTerminating(false);
      refresh();
    },
  });
  const closeNow = useMutation({
    mutationFn: () => post<unknown>(`/v1/subscriptions/${sub?.id ?? ''}/close-period-now`),
    onSuccess: () => {
      setClosing(false);
      refresh();
      toast('Period closed; the invoice appears when the close job finishes.');
    },
  });
  const now = useNow();
  if (sub === null) return null;
  const daysLeft = Math.max(0, Math.ceil((Date.parse(sub.current_period_end) - now) / 86_400_000));
  return (
    <section className="card">
      <div className="card-head">
        <h3 title={interval(sub.current_period_start, sub.current_period_end)}>
          Current period · {period(sub.current_period_start, sub.current_period_end)} · {daysLeft}{' '}
          day{daysLeft === 1 ? '' : 's'} left
        </h3>
        <Status entity="subscription" status={sub.status} />
      </div>
      <div className="pad stack">
        <div className="row-gap">
          <span>
            Plan{' '}
            <b>
              {sub.plan.name} v{sub.plan.version}
            </b>
          </span>
          <Link to="/plans/$code" params={{ code: sub.plan.code }}>
            View plan
          </Link>
          <span className="grow" />
          {session.data?.test_mode === true ? (
            <Button
              icon="rotate-ccw"
              disabledReason={sub.status === 'pending' ? 'The subscription has not started' : null}
              onClick={() => {
                setClosing(true);
              }}
            >
              Close period now
            </Button>
          ) : null}
          <Button
            variant="ghost"
            disabledReason={sub.status === 'terminating' ? 'Already ends at period end' : null}
            onClick={() => {
              setTerminating(true);
            }}
          >
            Terminate
          </Button>
        </div>
        {usage.isError ? <ErrorBanner error={usage.error} /> : null}
        {usage.data?.charges.map((charge) => (
          <Meter key={charge.charge_id} charge={charge} />
        ))}
        {usage.data?.charges.length === 0 ? (
          <p className="meta">This plan has no usage charges; only its base fee is billed.</p>
        ) : null}
      </div>
      <Dialog
        open={terminating}
        title={`Terminate ${c.name ?? c.external_id}'s subscription?`}
        onClose={() => {
          setTerminating(false);
        }}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setTerminating(false);
              }}
            >
              Cancel
            </Button>
            <Button
              busy={terminate.isPending && terminate.variables === 'period_end'}
              onClick={() => {
                terminate.mutate('period_end');
              }}
            >
              At period end
            </Button>
            <Button
              variant="danger"
              busy={terminate.isPending && terminate.variables === 'now'}
              onClick={() => {
                terminate.mutate('now');
              }}
            >
              Now
            </Button>
          </>
        }
      >
        <p>
          At period end: the customer is billed for this whole period, then the subscription stops.
          Now: the period closes today and a final invoice is issued for the usage so far.
        </p>
        {terminate.isError ? <ErrorBanner error={terminate.error} /> : null}
      </Dialog>
      <Confirm
        open={closing}
        title="Close the current period now?"
        action="Close period now"
        busy={closeNow.isPending}
        onClose={() => {
          setClosing(false);
        }}
        onConfirm={() => {
          closeNow.mutate();
        }}
      >
        <p>
          Test mode only: the period ends now, with no grace window, and a real invoice is issued
          and charged with Stripe test cards.
        </p>
        {closeNow.isError ? <ErrorBanner error={closeNow.error} /> : null}
      </Confirm>
    </section>
  );
}

/** Usage against tiers: one hue, tier bounds as ticks, the free allowance hatched (UI/UX 5, meter). */
function Meter({ charge }: { charge: CustomerUsage['charges'][number] }) {
  const n = (s: string) => Number(s);
  const used = n(charge.quantity);
  const bounds = charge.breakdown
    .map((b) => b.to)
    .filter((t): t is string => t !== null)
    .map(n);
  const free = n(charge.free_units);
  const scale = Math.max(used, free, ...bounds.map((b) => b + free)) * 1.1 || 1;
  const pct = (v: number) => `${String(Math.min(100, (v / scale) * 100))}%`;
  const tier = charge.breakdown.filter((b) => n(b.units) > 0).length;
  return (
    <div className="meter">
      <div className="meter-head">
        <span>{charge.metric.name}</span>
        <span className="num">
          <Qty value={charge.quantity} />
        </span>
        <span className="meta grow-right">
          {used <= free && free > 0
            ? `within free allowance (${quantity(charge.free_units).text})`
            : charge.breakdown.length > 1
              ? `tier ${String(tier)} of ${String(charge.breakdown.length)}`
              : charge.model.replace('_', ' ')}
          {' · '}
          {money(charge.amount)} so far
        </span>
      </div>
      <div
        className="meter-track"
        role="img"
        aria-label={`${charge.metric.name}: ${quantity(charge.quantity).text} used`}
      >
        {free > 0 ? <span className="meter-free" style={{ width: pct(free) }} /> : null}
        <span className="meter-fill" style={{ width: pct(used) }} />
        {bounds.map((b) => (
          <span
            key={b}
            className="meter-tick"
            style={{ left: pct(b + free) }}
            title={`tier bound ${quantity(String(b)).text}`}
          />
        ))}
      </div>
    </div>
  );
}

function Estimate({ customerId, periodStart }: { customerId: string; periodStart: string }) {
  const estimate = useQuery({
    queryKey: ['estimate', customerId],
    queryFn: ({ signal }) =>
      get<UpcomingInvoice>(`/v1/customers/${customerId}/upcoming-invoice`, signal),
    retry: false,
  });
  const toast = useToast();
  const e = estimate.data;
  // LLD 4 §7: the API caches an estimate for 30 s per customer, so a refresh inside that window
  // returns the same computation; say so instead of looking like nothing happened.
  const refresh = async () => {
    const before = e?.computed_at;
    const result = await estimate.refetch();
    const after = result.data?.computed_at;
    if (before !== undefined && after === before) {
      toast(
        `Estimates are cached for 30 s; a new one is computed after ${time(new Date(Date.parse(after) + 30_000).toISOString())} UTC.`,
      );
    }
  };
  return (
    <section className="card">
      <div className="card-head">
        <h3>Estimated invoice{e === undefined ? '' : ` · computed ${time(e.computed_at)} UTC`}</h3>
        <button
          type="button"
          className="link-btn"
          title="Recompute (results are cached up to 30 s)"
          onClick={() => void refresh()}
        >
          <Icon name="refresh-cw" size={14} /> Refresh
        </button>
      </div>
      {estimate.isError ? (
        estimate.error instanceof ApiError && estimate.error.code === 'subscription_not_active' ? (
          <p className="meta pad">No running period to estimate.</p>
        ) : (
          <ErrorBanner error={estimate.error} />
        )
      ) : null}
      {e !== undefined && Date.parse(e.period_start) !== Date.parse(periodStart) ? (
        // The cached estimate (LLD 4 §7) belongs to the period that just closed.
        <p className="meta pad">
          A new period has started. Its first estimate is computed after{' '}
          {time(new Date(Date.parse(e.computed_at) + 30_000).toISOString())} UTC.
        </p>
      ) : e === undefined ? null : (
        <table className="lines">
          <tbody>
            {e.lines.map((line) => (
              <tr key={line.position}>
                <td>{line.description}</td>
                <td className="num">{money(line.amount)}</td>
              </tr>
            ))}
            <tr className="grand">
              <td>Estimated total</td>
              <td className="num">{money(e.total)}</td>
            </tr>
          </tbody>
        </table>
      )}
    </section>
  );
}

function DailyUsage({ customerId }: { customerId: string }) {
  const usage = useQuery({
    queryKey: ['customer-usage', customerId],
    queryFn: ({ signal }) => get<CustomerUsage>(`/v1/customers/${customerId}/usage`, signal),
  });
  const metrics = [
    ...new Map((usage.data?.charges ?? []).map((c) => [c.metric.code, c.metric.name])).entries(),
  ];
  const [chosen, setChosen] = useState<string | null>(null);
  const metric = chosen ?? metrics[0]?.[0] ?? null;
  const daily = useQuery({
    queryKey: ['usage-daily', customerId, metric],
    queryFn: ({ signal }) =>
      get<UsageDaily>(`/v1/customers/${customerId}/usage/daily${qs({ metric })}`, signal),
    enabled: metric !== null,
  });
  if (metric === null)
    return (
      <section className="card pad">
        <p className="meta">No metered charges to chart.</p>
      </section>
    );
  return (
    <div>
      {metrics.length > 1 ? (
        <label className="inline-select">
          Metric
          <select
            value={metric}
            onChange={(e) => {
              setChosen(e.target.value);
            }}
          >
            {metrics.map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {daily.isError ? <ErrorBanner error={daily.error} /> : null}
      <TimeChart
        kind="columns"
        title={`Daily usage · ${metrics.find(([code]) => code === metric)?.[1] ?? metric}, last 30 days`}
        unit="units"
        points={(daily.data?.data ?? []).map((d) => ({
          label: date(`${d.day}T00:00:00.000Z`).replace(/ \d{4}$/, ''),
          value: Number(d.quantity),
          display: quantity(d.quantity).text,
        }))}
      />
    </div>
  );
}

export function CustomerInvoices({ customerId, limit }: { customerId: string; limit: number }) {
  const invoices = useQuery({
    queryKey: ['invoices', { customer: customerId, limit }],
    queryFn: ({ signal }) =>
      get<InvoicePage>(`/v1/invoices${qs({ customer: customerId, limit })}`, signal),
  });
  return (
    <div className="card">
      {invoices.isError ? <ErrorBanner error={invoices.error} /> : null}
      <table className="lines">
        <thead>
          <tr>
            <th>Number</th>
            <th>Period</th>
            <th>Status</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {invoices.isPending ? (
            <SkeletonRows columns={4} rows={3} />
          ) : (
            invoices.data?.data.map((inv) => (
              <tr key={inv.id} className="row-link">
                <td>
                  <Link to="/invoices/$invoiceId" params={{ invoiceId: inv.id }} search={{}}>
                    {inv.number ?? 'Draft'}
                  </Link>
                </td>
                <td>{period(inv.period_start, inv.period_end)}</td>
                <td>
                  <Status entity="invoice" status={inv.status} />
                </td>
                <td className="num">{money(inv.total)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {invoices.data?.data.length === 0 ? (
        <p className="meta pad">
          No invoices yet. The first one is issued when the current period closes.
        </p>
      ) : null}
    </div>
  );
}

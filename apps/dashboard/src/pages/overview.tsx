import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { RankedBars, TimeChart } from '../components/chart.tsx';
import type { Point } from '../components/chart.tsx';
import { Icon } from '../components/icon.tsx';
import { ErrorBanner, PageHeader, Status } from '../components/ui.tsx';
import { get } from '../lib/api.ts';
import { count, date, money, period } from '../lib/format.ts';
import type {
  IngestionStats,
  InvoicePage,
  InvoiceSummary,
  WebhookDeliveryPage,
} from '../lib/types.ts';

/** Accepted events per UTC day, from the hourly series. */
export function dailyAccepted(stats: IngestionStats): Point[] {
  const days = new Map<string, number>();
  for (const h of stats.hourly) {
    const day = h.hour.slice(0, 10);
    days.set(day, (days.get(day) ?? 0) + h.accepted);
  }
  return [...days].map(([day, value]) => ({
    label: date(`${day}T00:00:00.000Z`).replace(/ \d{4}$/, ''),
    value,
  }));
}

/** "▲ 12%" against the previous window; null when there is nothing to compare with. */
export function change(current: number, previous: number): string | null {
  if (previous === 0) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  return `${pct >= 0 ? '▲' : '▼'} ${String(Math.abs(pct))}% vs previous period`;
}

/** The final layout's shape while a figure loads (no spinners for loads, UI/UX 5). */
const LOADING = <span className="skeleton" aria-hidden="true" />;

export function OverviewPage() {
  const summary = useQuery({
    queryKey: ['invoice-summary'],
    queryFn: ({ signal }) => get<InvoiceSummary>('/v1/invoices/summary', signal),
  });
  const day = useQuery({
    queryKey: ['ingestion-stats', '24h'],
    queryFn: ({ signal }) => get<IngestionStats>('/v1/ingestion/stats?range=24h', signal),
    refetchInterval: 30_000,
  });
  const week = useQuery({
    queryKey: ['ingestion-stats', '7d'],
    queryFn: ({ signal }) => get<IngestionStats>('/v1/ingestion/stats?range=7d', signal),
  });
  const dead = useQuery({
    queryKey: ['deliveries', 'dead_lettered'],
    queryFn: ({ signal }) =>
      get<WebhookDeliveryPage>('/v1/webhook-deliveries?status=dead_lettered&limit=200', signal),
  });
  const failed = useQuery({
    queryKey: ['invoices', 'payment_failed', 'overview'],
    queryFn: ({ signal }) => get<InvoicePage>('/v1/invoices?status=payment_failed&limit=5', signal),
  });

  const error = summary.error ?? day.error ?? week.error ?? dead.error ?? failed.error;
  const s = summary.data;
  const d = day.data;
  const handled = d === undefined ? 0 : d.totals.accepted + d.totals.rejected;
  const noData =
    s !== undefined &&
    d !== undefined &&
    s.invoice_count === 0 &&
    handled === 0 &&
    s.previous.invoice_count === 0;

  return (
    <>
      <PageHeader
        title="Overview"
        lede={
          s === undefined
            ? 'Money and data at a glance.'
            : `${period(s.from, s.to)} (this month so far, UTC)`
        }
      />
      {error === null ? null : <ErrorBanner error={error} />}
      {noData ? (
        <section className="card pad">
          <h2 className="section-title">No billing data yet</h2>
          <p className="sub">
            Send your first event and close a test period to see money flow here.{' '}
            <Link to="/get-started">Open the get started checklist</Link>.
          </p>
        </section>
      ) : (
        <section className="hero" aria-busy={s === undefined}>
          <div className="meta">Billed this period</div>
          <div className="hero-figure">{s === undefined ? LOADING : money(s.billed)}</div>
          <div className="meta">
            {s === undefined
              ? ' '
              : `across ${count(s.invoice_count)} invoice${s.invoice_count === 1 ? '' : 's'}`}
            {s === undefined
              ? null
              : (() => {
                  const c = change(s.billed_cents, s.previous.billed_cents);
                  return c === null ? null : ` · ${c}`;
                })()}
          </div>
        </section>
      )}

      <div className="tiles">
        <Link to="/events" className="tile">
          <span className="tile-label">Events, last 24 h</span>
          <span className="tile-value">{d === undefined ? LOADING : count(d.totals.accepted)}</span>
          <span className="tile-context">
            {d === undefined
              ? LOADING
              : handled === 0
                ? 'No events received'
                : `${((d.totals.accepted / handled) * 100).toFixed(1)}% accepted`}
          </span>
        </Link>
        <Link
          to="/invoices"
          search={{ status: 'payment_failed', customer: undefined, cursor: undefined }}
          className={`tile${(s?.payment_failed.invoice_count ?? 0) > 0 ? ' danger' : ''}`}
        >
          <span className="tile-label">Payments failed</span>
          <span className="tile-value">
            {s === undefined ? LOADING : count(s.payment_failed.invoice_count)}
          </span>
          <span className="tile-context">
            {s === undefined
              ? LOADING
              : s.payment_failed.invoice_count === 0
                ? 'Nothing at risk'
                : `${money(s.payment_failed.at_risk)} at risk →`}
          </span>
        </Link>
        <Link
          to="/developers/webhooks"
          className={`tile${(dead.data?.data.length ?? 0) > 0 ? ' danger' : ''}`}
        >
          <span className="tile-label">Webhook dead letters</span>
          <span className="tile-value">
            {dead.data === undefined
              ? LOADING
              : `${count(dead.data.data.length)}${dead.data.next_cursor === null ? '' : '+'}`}
          </span>
          <span className="tile-context">
            {dead.data === undefined
              ? LOADING
              : dead.data.data.length === 0
                ? 'All deliveries arrived'
                : 'Redeliver from the endpoint page'}
          </span>
        </Link>
        <Link
          to="/events"
          className={`tile${d !== undefined && !d.sink.caught_up && (d.sink.lag_seconds ?? 61) > 60 ? ' danger' : ''}`}
        >
          <span className="tile-label">Sink lag</span>
          <span className="tile-value">
            {d === undefined
              ? LOADING
              : d.sink.caught_up
                ? '0 s'
                : d.sink.lag_seconds === null
                  ? 'Starting'
                  : `${d.sink.lag_seconds.toFixed(1)} s`}
          </span>
          <span className="tile-context">
            {d === undefined ? LOADING : d.sink.caught_up ? 'All events stored' : 'Storing events'}
          </span>
        </Link>
      </div>

      {week.data === undefined ? null : (
        <TimeChart
          title="Accepted events per day, all customers"
          unit="events"
          points={dailyAccepted(week.data)}
        />
      )}

      <div className="two-col">
        <RankedBars
          title="Billed by plan, this period"
          empty="No invoices issued this period yet."
          loading={s === undefined}
          rows={(s?.by_plan ?? []).map((p) => ({
            label: p.plan.name,
            value: p.billed_cents,
            display: money(p.billed),
          }))}
        />
        <section className="card">
          <div className="card-head">
            <h3>Needs attention</h3>
          </div>
          {failed.data === undefined ? null : failed.data.data.length === 0 ? (
            <p className="meta pad">No failed payments.</p>
          ) : (
            <ul className="attention">
              {failed.data.data.map((invoice) => (
                <li key={invoice.id}>
                  <Status entity="invoice" status={invoice.status} />
                  <Link
                    to="/invoices/$invoiceId"
                    params={{ invoiceId: invoice.id }}
                    search={{ tab: 'payments', open: undefined, events: undefined }}
                  >
                    {invoice.number ?? 'Draft'}
                  </Link>
                  <span className="num">{money(invoice.total)}</span>
                  <Icon name="chevron-right" />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

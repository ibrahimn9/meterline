import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';

import { RankedBars, TimeChart } from '../components/chart.tsx';
import { Button, CodeBlock, CopyId, ErrorBanner, PageHeader, Status } from '../components/ui.tsx';
import { ApiError, get } from '../lib/api.ts';
import { PUBLIC_API_URL } from '../lib/config.ts';
import { count, dateTime, time } from '../lib/format.ts';
import type { EventLookup, IngestionStats, Rejections } from '../lib/types.ts';

export function EventsPage() {
  const search = useSearch({ from: '/app/events' });
  const navigate = useNavigate({ from: '/events' });
  const range = search.range ?? '24h';
  const [txn, setTxn] = useState(search.txn ?? '');
  const stats = useQuery({
    queryKey: ['ingestion-stats', range],
    queryFn: ({ signal }) => get<IngestionStats>(`/v1/ingestion/stats?range=${range}`, signal),
    refetchInterval: 15_000,
  });
  const rejections = useQuery({
    queryKey: ['rejections'],
    queryFn: ({ signal }) => get<Rejections>('/v1/ingestion/rejections?limit=20', signal),
    refetchInterval: 15_000,
  });
  const s = stats.data;
  const handled = s === undefined ? 0 : s.totals.accepted + s.totals.rejected;
  const hourLabel = (iso: string) =>
    range === '24h'
      ? time(iso).slice(0, 5)
      : dateTime(iso)
          .replace(/ \d{4},/, ',')
          .replace(' UTC', '');

  return (
    <>
      <PageHeader
        title="Events"
        lede="Is data arriving, and why was something rejected?"
        actions={
          <label className="inline-select">
            Range
            <select
              value={range}
              onChange={(e) =>
                void navigate({
                  search: (p) => ({ ...p, range: e.target.value === '7d' ? '7d' : undefined }),
                })
              }
            >
              <option value="24h">Last 24 hours</option>
              <option value="7d">Last 7 days</option>
            </select>
          </label>
        }
      />
      <form
        className="toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          void navigate({ search: (p) => ({ ...p, txn: txn.trim() || undefined }) });
        }}
      >
        <input
          className="input grow mono-input"
          placeholder="Look up a transaction ID…"
          aria-label="Transaction ID"
          value={txn}
          onChange={(e) => {
            setTxn(e.target.value);
          }}
        />
        <Button type="submit" icon="search">
          Look up
        </Button>
      </form>
      {search.txn === undefined ? null : <LookupCard txn={search.txn} />}
      {stats.isError ? (
        <ErrorBanner error={stats.error} onRetry={() => void stats.refetch()} />
      ) : null}
      {s === undefined ? null : (
        <p className="stat-line">
          Accepted <b>{count(s.totals.accepted)}</b> · Duplicates{' '}
          <b>{count(s.totals.duplicates)}</b> · Rejected <b>{count(s.totals.rejected)}</b>
          {handled === 0 ? '' : ` (${((s.totals.rejected / handled) * 100).toFixed(1)}%)`} · Sink{' '}
          {s.sink.caught_up
            ? 'caught up'
            : s.sink.lag_seconds === null
              ? 'starting'
              : `lag ${s.sink.lag_seconds.toFixed(1)} s`}
        </p>
      )}
      {s === undefined ? null : handled === 0 ? (
        <section className="card pad">
          <p>No events in this range. Send one with an ingest key:</p>
          <CodeBlock
            code={`curl ${PUBLIC_API_URL}/v1/events \\\n  -H "Authorization: Bearer $METERLINE_INGEST_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"transaction_id":"first-1","customer_external_id":"test-customer","code":"api_calls","properties":{}}'`}
          />
        </section>
      ) : (
        <TimeChart
          title="Accepted events per hour"
          unit="events"
          points={s.hourly.map((h) => ({ label: hourLabel(h.hour), value: h.accepted }))}
        />
      )}
      <div className="two-col">
        <RankedBars
          title="Rejections by reason"
          empty="No rejections in this range."
          rows={(s?.rejections_by_reason ?? []).map((r) => ({
            label: r.reason,
            value: r.count,
            display: count(r.count),
          }))}
        />
        <section className="card">
          <div className="card-head">
            <h3>Recent rejections</h3>
          </div>
          {rejections.isError ? <ErrorBanner error={rejections.error} /> : null}
          <ul className="rejections">
            {(rejections.data?.data ?? []).map((r, i) => (
              <li key={`${r.transaction_id}-${String(i)}`}>
                <span className="meta">{time(r.rejected_at)}</span> <b>{r.reason}</b>{' '}
                <span className="meta">({r.stage})</span>
                <div className="mono small sample" title={r.sample}>
                  {r.sample}
                </div>
              </li>
            ))}
          </ul>
          {rejections.data?.data.length === 0 ? (
            <p className="meta pad">No rejections in the last 30 days.</p>
          ) : null}
        </section>
      </div>
    </>
  );
}

function LookupCard({ txn }: { txn: string }) {
  const lookup = useQuery({
    queryKey: ['event', txn],
    queryFn: ({ signal }) => get<EventLookup>(`/v1/events/${encodeURIComponent(txn)}`, signal),
    retry: false,
    refetchInterval: (query) => (query.state.data?.status === 'pending' ? 2000 : false),
  });
  if (lookup.isPending) return <section className="card pad">Looking up {txn}…</section>;
  if (lookup.isError) {
    const notFound = lookup.error instanceof ApiError && lookup.error.status === 404;
    return notFound ? (
      <section className="card pad lookup">
        <Status entity="event" status="not_found" /> <CopyId value={txn} full />
        <p className="meta">
          No event with this transaction ID was received, and nothing is still in transit.
        </p>
      </section>
    ) : (
      <ErrorBanner error={lookup.error} />
    );
  }
  const e = lookup.data;
  return (
    <section className="card pad lookup">
      {e.status === 'counted' ? (
        <>
          <Status entity="event" status={e.duplicate_count > 0 ? 'duplicate' : 'counted'} />{' '}
          <CopyId value={txn} full />
          <dl className="facts">
            <dt>Customer</dt>
            <dd>
              <Link to="/customers/$customerId" params={{ customerId: e.customer.id }} search={{}}>
                {e.customer.external_id}
              </Link>
            </dd>
            <dt>Event time</dt>
            <dd>{dateTime(e.timestamp)}</dd>
            <dt>First seen</dt>
            <dd>{dateTime(e.first_seen_at)}</dd>
            {e.duplicate_count > 0 ? (
              <>
                <dt>Repeats</dt>
                <dd>
                  {count(e.duplicate_count)} deduplicated, last{' '}
                  {e.last_duplicate_at === null ? '' : dateTime(e.last_duplicate_at)}
                </dd>
              </>
            ) : null}
            {e.event === null ? null : (
              <>
                <dt>Code</dt>
                <dd className="mono">{e.event.code}</dd>
                <dt>Properties</dt>
                <dd className="mono small">{JSON.stringify(e.event.properties)}</dd>
              </>
            )}
          </dl>
        </>
      ) : e.status === 'rejected' ? (
        <>
          <Status entity="event" status="rejected" /> <CopyId value={txn} full />
          <ul>
            {e.rejections.map((r) => (
              <li key={r.rejected_at}>
                <b>{r.reason}</b>{' '}
                <span className="meta">
                  at {r.stage}, {dateTime(r.rejected_at)}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <Status entity="event" status="pending" /> <CopyId value={txn} full />
          <p className="meta">Accepted and still being stored; this card updates every 2 s.</p>
        </>
      )}
    </section>
  );
}

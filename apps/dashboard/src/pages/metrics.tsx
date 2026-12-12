import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import {
  Button,
  CopyId,
  Empty,
  ErrorBanner,
  Field,
  PageHeader,
  Qty,
  SkeletonRows,
} from '../components/ui.tsx';
import { get, post } from '../lib/api.ts';
import { count, date } from '../lib/format.ts';
import type { Metric, MetricPage, MetricPreview } from '../lib/types.ts';

type Aggregation = 'count' | 'sum' | 'max' | 'unique_count';
const AGGREGATIONS: readonly { value: Aggregation; label: string }[] = [
  { value: 'count', label: 'Count' },
  { value: 'sum', label: 'Sum' },
  { value: 'max', label: 'Max' },
  { value: 'unique_count', label: 'Unique count' },
];
type Version = NonNullable<Metric['current_version']>;

function definition(v: Version): string {
  const base =
    v.aggregation === 'count'
      ? 'count of events'
      : `${v.aggregation.replace('_', ' ')} of ${v.property ?? ''}`;
  const filters = v.filters.map(
    (f) => `${f.property} ${f.op === 'eq' ? 'is' : 'is any of'} ${f.values.join(', ')}`,
  );
  return filters.length === 0 ? base : `${base}, where ${filters.join(' and ')}`;
}

export function MetricsPage() {
  const metrics = useQuery({
    queryKey: ['metrics'],
    queryFn: ({ signal }) => get<MetricPage>('/v1/metrics?limit=200', signal),
  });
  const rows = metrics.data?.data ?? [];
  return (
    <>
      <PageHeader
        title="Metrics"
        lede="How events become billable quantities. Each metric's code is the event code it reads."
        actions={
          <Link className="btn primary" to="/metrics/new" search={{}}>
            Create metric
          </Link>
        }
      />
      {metrics.isError ? (
        <ErrorBanner error={metrics.error} onRetry={() => void metrics.refetch()} />
      ) : null}
      <div className="card">
        <table className="lines">
          <thead>
            <tr>
              <th>Metric</th>
              <th>Code</th>
              <th>Definition</th>
              <th className="num">Version</th>
              <th className="num">Created</th>
            </tr>
          </thead>
          <tbody>
            {metrics.isPending ? (
              <SkeletonRows columns={5} />
            ) : (
              rows.map((m) => (
                <tr key={m.id} className="row-link">
                  <td>
                    <Link to="/metrics/$code" params={{ code: m.code }}>
                      {m.name}
                    </Link>
                  </td>
                  <td className="mono">{m.code}</td>
                  <td>{m.current_version === null ? '' : definition(m.current_version)}</td>
                  <td className="num">
                    {m.current_version === null ? '' : `v${String(m.current_version.version)}`}
                  </td>
                  <td className="num">{date(m.created_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {metrics.isSuccess && rows.length === 0 ? (
          <Empty>No metrics yet. Send an event, then create a metric from its code.</Empty>
        ) : null}
      </div>
    </>
  );
}

export function MetricPage() {
  const { code } = useParams({ from: '/app/metrics/$code' });
  const metric = useQuery({
    queryKey: ['metric', code],
    queryFn: ({ signal }) => get<Metric>(`/v1/metrics/${code}`, signal),
  });
  const back = <Link to="/metrics">← Metrics</Link>;
  if (metric.isPending) return <PageHeader back={back} title="Metric" lede="Loading…" />;
  if (metric.isError)
    return (
      <>
        <PageHeader back={back} title="Metric" />
        <ErrorBanner error={metric.error} />
      </>
    );
  const m = metric.data;
  return (
    <>
      <PageHeader
        back={back}
        title={
          <>
            {m.name} <CopyId value={m.code} full />
          </>
        }
        lede={m.current_version === null ? '' : definition(m.current_version)}
        actions={
          <Link className="btn primary" to="/metrics/new" search={{ from: m.code }}>
            New version
          </Link>
        }
      />
      <div className="card">
        <table className="lines">
          <thead>
            <tr>
              <th className="num">Version</th>
              <th>Definition</th>
              <th className="num">Created</th>
            </tr>
          </thead>
          <tbody>
            {[...m.versions].reverse().map((v) => (
              <tr key={v.id}>
                <td className="num">
                  v{v.version}
                  {v.id === m.current_version?.id ? ' · current' : ''}
                </td>
                <td>{definition(v)}</td>
                <td className="num">{date(v.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="meta">
        Invoices keep the version they were priced with; a new version applies to the plan versions
        created after it.
      </p>
    </>
  );
}

interface FilterDraft {
  property: string;
  values: string;
}

export function MetricEditorPage() {
  const search = useSearch({ from: '/app/metrics/new' });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const from = search.from;
  const existing = useQuery({
    queryKey: ['metric', from],
    queryFn: ({ signal }) => get<Metric>(`/v1/metrics/${from ?? ''}`, signal),
    enabled: from !== undefined,
  });
  const [name, setName] = useState('');
  const [code, setCode] = useState(search.code ?? '');
  const [aggregation, setAggregation] = useState<Aggregation>('count');
  const [property, setProperty] = useState('');
  const [filters, setFilters] = useState<FilterDraft[]>([]);
  const [loadedFrom, setLoadedFrom] = useState<string | null>(null);

  const loaded = existing.data;
  if (loaded !== undefined && loadedFrom !== loaded.code) {
    setLoadedFrom(loaded.code);
    setName(loaded.name);
    setCode(loaded.code);
    const v = loaded.current_version;
    if (v !== null) {
      setAggregation(v.aggregation);
      setProperty(v.property ?? '');
      setFilters(v.filters.map((f) => ({ property: f.property, values: f.values.join(', ') })));
    }
  }

  const def = {
    aggregation,
    property: aggregation === 'count' ? null : property.trim(),
    filters: filters
      .filter((f) => f.property.trim() !== '')
      .map((f) => {
        const values = f.values
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean);
        return values.length === 1
          ? { property: f.property.trim(), op: 'eq' as const, values }
          : { property: f.property.trim(), op: 'in' as const, values };
      }),
  };
  const ready =
    /^[a-z0-9_-]{1,64}$/.test(code.trim()) && (aggregation === 'count' || property.trim() !== '');
  const key = ready ? JSON.stringify({ code: code.trim(), def }) : null;
  const [debounced, setDebounced] = useState(key);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(key);
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [key]);
  const preview = useQuery({
    queryKey: ['metric-preview', debounced],
    queryFn: () => {
      const parsed = JSON.parse(debounced ?? '{}') as { code: string; def: unknown };
      return post<MetricPreview>(`/v1/metrics/${parsed.code}/preview`, parsed.def);
    },
    enabled: debounced !== null,
    retry: false,
    placeholderData: (previous) => previous,
  });
  const save = useMutation({
    mutationFn: () =>
      from === undefined
        ? post<Metric>('/v1/metrics', { code: code.trim(), name: name.trim(), ...def })
        : post<Metric>(`/v1/metrics/${from}/versions`, def),
    onSuccess: (m) => {
      void queryClient.invalidateQueries({ queryKey: ['metrics'] });
      void queryClient.invalidateQueries({ queryKey: ['metric', m.code] });
      void navigate({ to: '/metrics/$code', params: { code: m.code } });
    },
  });
  const p = preview.data;
  return (
    <>
      <PageHeader
        back={<Link to="/metrics">← Metrics</Link>}
        title={from === undefined ? 'New metric' : `New version of ${existing.data?.name ?? from}`}
        actions={
          <Button
            variant="primary"
            busy={save.isPending}
            disabledReason={ready ? null : 'Fill in the code and, unless counting, the property'}
            onClick={() => {
              save.mutate();
            }}
          >
            {from === undefined ? 'Create metric' : 'Save version'}
          </Button>
        }
      />
      {save.isError ? <ErrorBanner error={save.error} /> : null}
      <section className="card pad stack">
        <div className="form-row">
          <Field label="Name" id="metric-name">
            <input
              id="metric-name"
              value={name}
              disabled={from !== undefined}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </Field>
          <Field label="Code" id="metric-code" help="The event code it reads.">
            <input
              id="metric-code"
              className="mono-input"
              value={code}
              disabled={from !== undefined}
              onChange={(e) => {
                setCode(e.target.value);
              }}
            />
          </Field>
        </div>
        <div className="form-row">
          <div className="radios" role="radiogroup" aria-label="Aggregation">
            {AGGREGATIONS.map((a) => (
              <label key={a.value}>
                <input
                  type="radio"
                  name="aggregation"
                  checked={aggregation === a.value}
                  onChange={() => {
                    setAggregation(a.value);
                  }}
                />{' '}
                {a.label}
              </label>
            ))}
          </div>
          {aggregation === 'count' ? null : (
            <Field
              label="Property"
              id="metric-property"
              help="A numeric property for sum and max; any value for unique count."
            >
              <input
                id="metric-property"
                className="mono-input"
                value={property}
                onChange={(e) => {
                  setProperty(e.target.value);
                }}
              />
            </Field>
          )}
        </div>
        <div className="stack">
          <span className="label">Filters</span>
          {filters.map((f, i) => (
            <div key={i} className="form-row">
              <input
                aria-label="Filter property"
                className="mono-input"
                placeholder="property"
                value={f.property}
                onChange={(e) => {
                  setFilters(
                    filters.map((g, j) => (j === i ? { ...g, property: e.target.value } : g)),
                  );
                }}
              />
              <span className="meta">is any of</span>
              <input
                aria-label="Filter values, comma separated"
                placeholder="large, xl"
                value={f.values}
                onChange={(e) => {
                  setFilters(
                    filters.map((g, j) => (j === i ? { ...g, values: e.target.value } : g)),
                  );
                }}
              />
              <Button
                variant="ghost"
                onClick={() => {
                  setFilters(filters.filter((_, j) => j !== i));
                }}
              >
                Remove
              </Button>
            </div>
          ))}
          <div>
            <Button
              variant="ghost"
              icon="plus"
              onClick={() => {
                setFilters([...filters, { property: '', values: '' }]);
              }}
            >
              Add filter
            </Button>
          </div>
        </div>
      </section>
      <section className="card">
        <div className="card-head">
          <h3>
            Preview on the last 7 days of <code>{code || '…'}</code> events
          </h3>
        </div>
        {preview.isError ? <ErrorBanner error={preview.error} /> : null}
        {p === undefined ? (
          <p className="meta pad">{ready ? 'Running…' : 'Fill in the definition to preview it.'}</p>
        ) : (
          <>
            <p className="pad">
              Matched {count(p.matched_events)} events · {aggregation.replace('_', ' ')}{' '}
              <b>
                <Qty value={p.quantity} />
              </b>
              {p.ignored_events > 0
                ? ` · Ignored ${count(p.ignored_events)} (property missing or not a number)`
                : ''}
            </p>
            <table className="lines">
              <thead>
                <tr>
                  <th>Transaction ID</th>
                  <th>Properties</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {p.sample.map((s) => (
                  <tr key={s.transaction_id}>
                    <td>
                      <CopyId value={s.transaction_id} />
                    </td>
                    <td className="mono small">{JSON.stringify(s.properties)}</td>
                    <td>
                      {s.status === 'counted'
                        ? 'Counted'
                        : s.status === 'filtered_out'
                          ? 'Filtered out'
                          : 'Ignored: missing or not a number'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {p.sample.length === 0 ? (
              <p className="meta pad">No events with this code in the last 7 days.</p>
            ) : null}
          </>
        )}
      </section>
    </>
  );
}

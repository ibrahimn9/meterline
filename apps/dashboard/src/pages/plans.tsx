import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { TimeChart } from '../components/chart.tsx';
import {
  Button,
  Empty,
  ErrorBanner,
  Field,
  PageHeader,
  Qty,
  SkeletonRows,
} from '../components/ui.tsx';
import { get, post } from '../lib/api.ts';
import { date, money, quantity, unitPrice } from '../lib/format.ts';
import type { MetricPage, Plan, PlanPage, PricingPreview } from '../lib/types.ts';

type Model = 'flat' | 'per_unit' | 'graduated' | 'volume' | 'package';
type PlanCharge = NonNullable<Plan['current_version']>['charges'][number];

const MODELS: readonly { value: Model; label: string }[] = [
  { value: 'graduated', label: 'Graduated' },
  { value: 'volume', label: 'Volume' },
  { value: 'package', label: 'Package' },
  { value: 'per_unit', label: 'Per unit' },
  { value: 'flat', label: 'Flat' },
];

/** A charge's pricing in words, for lists. */
function describe(charge: PlanCharge): string {
  const c = charge.config;
  if ('amount' in c) return `${unitPrice(c.amount)} flat`;
  if ('unit_price' in c) return `${unitPrice(c.unit_price)} per unit`;
  if ('package_size' in c)
    return `${unitPrice(c.package_price)} per ${quantity(c.package_size).text}`;
  return `${charge.model}, ${String(c.tiers.length)} tier${c.tiers.length === 1 ? '' : 's'}`;
}

export function PlansPage() {
  const plans = useQuery({
    queryKey: ['plans'],
    queryFn: ({ signal }) => get<PlanPage>('/v1/plans?limit=200', signal),
  });
  const rows = plans.data?.data ?? [];
  return (
    <>
      <PageHeader
        title="Plans"
        lede="Prices customers subscribe to. Changing a plan creates a new version; subscribers stay on theirs."
        actions={
          <Link className="btn primary" to="/plans/new" search={{ from: undefined }}>
            Create plan
          </Link>
        }
      />
      {plans.isError ? (
        <ErrorBanner error={plans.error} onRetry={() => void plans.refetch()} />
      ) : null}
      <div className="card">
        <table className="lines">
          <thead>
            <tr>
              <th>Plan</th>
              <th>Code</th>
              <th className="num">Version</th>
              <th className="num">Base fee</th>
              <th className="num">Charges</th>
              <th className="num">Created</th>
            </tr>
          </thead>
          <tbody>
            {plans.isPending ? (
              <SkeletonRows columns={6} />
            ) : (
              rows.map((p) => (
                <tr key={p.id} className="row-link">
                  <td>
                    <Link to="/plans/$code" params={{ code: p.code }}>
                      {p.name}
                    </Link>
                  </td>
                  <td className="mono">{p.code}</td>
                  <td className="num">
                    {p.current_version === null ? '' : `v${String(p.current_version.version)}`}
                  </td>
                  <td className="num">
                    {p.current_version === null ? '' : unitPrice(p.current_version.base_fee)}
                  </td>
                  <td className="num">{p.current_version?.charges.length ?? 0}</td>
                  <td className="num">{date(p.created_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {plans.isSuccess && rows.length === 0 ? (
          <Empty>No plans yet. Create one to price your metrics.</Empty>
        ) : null}
      </div>
    </>
  );
}

export function PlanPage() {
  const { code } = useParams({ from: '/app/plans/$code' });
  const plan = useQuery({
    queryKey: ['plan', code],
    queryFn: ({ signal }) => get<Plan>(`/v1/plans/${code}`, signal),
  });
  const back = <Link to="/plans">← Plans</Link>;
  if (plan.isPending) return <PageHeader back={back} title="Plan" lede="Loading…" />;
  if (plan.isError)
    return (
      <>
        <PageHeader back={back} title="Plan" />
        <ErrorBanner error={plan.error} />
      </>
    );
  const p = plan.data;
  return (
    <>
      <PageHeader
        back={back}
        title={
          <>
            {p.name} <span className="mono meta">{p.code}</span>
          </>
        }
        lede={`EUR · monthly · ${String(p.versions.length)} version${p.versions.length === 1 ? '' : 's'}`}
        actions={
          <Link className="btn primary" to="/plans/new" search={{ from: p.code }}>
            New version
          </Link>
        }
      />
      {[...p.versions].reverse().map((v) => (
        <section key={v.id} className="card version">
          <div className="card-head">
            <h3>
              Version {v.version}
              {v.id === p.current_version?.id ? ' · current' : ''}
            </h3>
            <span className="meta">
              created {date(v.created_at)} · base fee {unitPrice(v.base_fee)}
            </span>
          </div>
          <table className="lines">
            <thead>
              <tr>
                <th>Metric</th>
                <th>Model</th>
                <th className="num">Free units</th>
                <th>Price</th>
              </tr>
            </thead>
            <tbody>
              {v.charges.map((c) => (
                <tr key={c.id}>
                  <td>
                    <Link to="/metrics/$code" params={{ code: c.metric_code }}>
                      {c.metric_code}
                    </Link>{' '}
                    <span className="meta">v{c.metric_version}</span>
                  </td>
                  <td>{c.model.replace('_', ' ')}</td>
                  <td className="num">
                    <Qty value={c.free_units} />
                  </td>
                  <td>{describe(c)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {v.charges.length === 0 ? <p className="meta pad">Base fee only.</p> : null}
        </section>
      ))}
    </>
  );
}

interface TierDraft {
  up_to: string;
  unit_price: string;
  flat_fee: string;
}
interface ChargeDraft {
  metric_code: string;
  model: Model;
  free_units: string;
  amount: string;
  unit_price: string;
  package_size: string;
  package_price: string;
  tiers: TierDraft[];
  /** The quantity the preview prices this charge at. */
  preview: string;
}

const blankCharge = (metric: string): ChargeDraft => ({
  metric_code: metric,
  model: 'graduated',
  free_units: '0',
  amount: '0',
  unit_price: '0.01',
  package_size: '1000',
  package_price: '1',
  tiers: [
    { up_to: '1000000', unit_price: '0.000004', flat_fee: '' },
    { up_to: '', unit_price: '0.000002', flat_fee: '' },
  ],
  preview: '1000000',
});

function fromPlan(charge: PlanCharge): ChargeDraft {
  const draft = {
    ...blankCharge(charge.metric_code),
    model: charge.model,
    free_units: charge.free_units,
  };
  const c = charge.config;
  if ('amount' in c) return { ...draft, amount: c.amount };
  if ('unit_price' in c) return { ...draft, unit_price: c.unit_price };
  if ('package_size' in c)
    return { ...draft, package_size: c.package_size, package_price: c.package_price };
  return {
    ...draft,
    tiers: c.tiers.map((t) => ({
      up_to: t.up_to ?? '',
      unit_price: t.unit_price,
      flat_fee: t.flat_fee ?? '',
    })),
  };
}

/** Decimal inputs accept "," as the separator; the API takes "." (UI/UX 5, form fields). */
const dec = (text: string) => text.trim().replace(',', '.');

function config(c: ChargeDraft) {
  switch (c.model) {
    case 'flat':
      return { amount: dec(c.amount) };
    case 'per_unit':
      return { unit_price: dec(c.unit_price) };
    case 'package':
      return { package_size: dec(c.package_size), package_price: dec(c.package_price) };
    case 'graduated':
    case 'volume':
      return {
        tiers: c.tiers.map((t, i) => ({
          up_to: i === c.tiers.length - 1 || t.up_to.trim() === '' ? null : dec(t.up_to),
          unit_price: dec(t.unit_price),
          ...(t.flat_fee.trim() === '' ? {} : { flat_fee: dec(t.flat_fee) }),
        })),
      };
  }
}

export function PlanEditorPage() {
  const { from } = useSearch({ from: '/app/plans/new' });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const metrics = useQuery({
    queryKey: ['metrics'],
    queryFn: ({ signal }) => get<MetricPage>('/v1/metrics?limit=200', signal),
  });
  const existing = useQuery({
    queryKey: ['plan', from],
    queryFn: ({ signal }) => get<Plan>(`/v1/plans/${from ?? ''}`, signal),
    enabled: from !== undefined,
  });
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [baseFee, setBaseFee] = useState('0');
  const [charges, setCharges] = useState<ChargeDraft[]>([]);
  const [loadedFrom, setLoadedFrom] = useState<string | null>(null);

  // Start a new version from the current one, once it has loaded.
  const loaded = existing.data;
  if (loaded !== undefined && loadedFrom !== loaded.code) {
    setLoadedFrom(loaded.code);
    setName(loaded.name);
    setCode(loaded.code);
    setBaseFee(loaded.current_version?.base_fee ?? '0');
    setCharges((loaded.current_version?.charges ?? []).map(fromPlan));
  }

  const body = {
    base_fee: dec(baseFee) || '0',
    charges: charges.map((c) => ({
      metric_code: c.metric_code,
      model: c.model,
      free_units: dec(c.free_units) || '0',
      config: config(c),
    })),
  };
  const previewBody =
    charges.length === 0
      ? null
      : {
          base_fee: body.base_fee,
          charges: charges.map((c, i) => ({
            metric_code: c.metric_code,
            model: c.model,
            free_units: body.charges[i]?.free_units ?? '0',
            config: config(c),
            quantity: dec(c.preview) || '0',
          })),
          curve: {
            charge: 0,
            max: Math.max(1, Number(dec(charges[0]?.preview ?? '1')) * 2 || 1).toFixed(0),
            points: 40,
          },
        };
  const previewKey = JSON.stringify(previewBody);
  const [debounced, setDebounced] = useState(previewKey);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(previewKey);
    }, 250);
    return () => {
      clearTimeout(timer);
    };
  }, [previewKey]);
  const preview = useQuery({
    queryKey: ['pricing-preview', debounced],
    queryFn: () => post<PricingPreview>('/v1/pricing/preview', JSON.parse(debounced)),
    enabled: debounced !== 'null',
    retry: false,
    placeholderData: (previous) => previous,
  });

  const save = useMutation({
    mutationFn: () =>
      from === undefined
        ? post<Plan>('/v1/plans', { code: code.trim(), name: name.trim(), ...body })
        : post<Plan>(`/v1/plans/${from}/versions`, body),
    onSuccess: (plan) => {
      void queryClient.invalidateQueries({ queryKey: ['plans'] });
      void queryClient.invalidateQueries({ queryKey: ['plan', plan.code] });
      void navigate({ to: '/plans/$code', params: { code: plan.code } });
    },
  });

  const metricCodes = (metrics.data?.data ?? []).map((m) => m.code);
  const unused = metricCodes.filter((m) => !charges.some((c) => c.metric_code === m));
  const update = (i: number, patch: Partial<ChargeDraft>) => {
    setCharges(charges.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  };
  const nextVersion = (existing.data?.versions.length ?? 0) + 1;

  return (
    <>
      <PageHeader
        back={<Link to="/plans">← Plans</Link>}
        title={from === undefined ? 'New plan' : `New version of ${existing.data?.name ?? from}`}
        actions={
          <Button
            variant="primary"
            busy={save.isPending}
            onClick={() => {
              save.mutate();
            }}
          >
            {from === undefined ? 'Create plan' : `Save version ${String(nextVersion)}`}
          </Button>
        }
      />
      {from === undefined ? null : (
        <p className="banner warning">
          <span>
            Saving creates <b>version {nextVersion}</b>. Existing subscriptions stay on their
            version.
          </span>
        </p>
      )}
      {save.isError ? <ErrorBanner error={save.error} /> : null}
      <div className="form-row card pad">
        <Field label="Name" id="plan-name">
          <input
            id="plan-name"
            value={name}
            disabled={from !== undefined}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        <Field label="Code" id="plan-code" help="Lowercase letters, digits, _ and -.">
          <input
            id="plan-code"
            className="mono-input"
            value={code}
            disabled={from !== undefined}
            onChange={(e) => {
              setCode(e.target.value);
            }}
          />
        </Field>
        <Field label="Currency" id="plan-currency">
          <input id="plan-currency" value="EUR" disabled />
        </Field>
        <Field label="Base fee (€ per month)" id="plan-fee">
          <input
            id="plan-fee"
            inputMode="decimal"
            value={baseFee}
            onChange={(e) => {
              setBaseFee(e.target.value);
            }}
          />
        </Field>
      </div>
      <div className="editor">
        <div className="stack">
          <h2 className="section-title">Charges</h2>
          {charges.map((c, i) => (
            <ChargeEditor
              key={i}
              index={i}
              charge={c}
              metrics={metricCodes}
              onChange={(patch) => {
                update(i, patch);
              }}
              onRemove={() => {
                setCharges(charges.filter((_, j) => j !== i));
              }}
            />
          ))}
          {metrics.isSuccess && metricCodes.length === 0 ? (
            <p className="meta">
              No metrics yet.{' '}
              <Link to="/metrics/new" search={{}}>
                Create a metric
              </Link>{' '}
              to charge for usage.
            </p>
          ) : (
            <Button
              icon="plus"
              disabledReason={unused.length === 0 ? 'Every metric already has a charge' : null}
              onClick={() => {
                setCharges([...charges, blankCharge(unused[0] ?? '')]);
              }}
            >
              Add charge
            </Button>
          )}
        </div>
        <PreviewPanel query={preview} charges={charges} />
      </div>
    </>
  );
}

function ChargeEditor({
  index,
  charge: c,
  metrics,
  onChange,
  onRemove,
}: {
  index: number;
  charge: ChargeDraft;
  metrics: string[];
  onChange: (patch: Partial<ChargeDraft>) => void;
  onRemove: () => void;
}) {
  const id = `charge-${String(index)}`;
  const setTier = (j: number, patch: Partial<TierDraft>) => {
    onChange({ tiers: c.tiers.map((t, k) => (k === j ? { ...t, ...patch } : t)) });
  };
  return (
    <fieldset className="card pad charge">
      <legend>
        {index + 1} · {c.metric_code || 'choose a metric'}
      </legend>
      <div className="form-row">
        <Field label="Metric" id={`${id}-metric`}>
          <select
            id={`${id}-metric`}
            value={c.metric_code}
            onChange={(e) => {
              onChange({ metric_code: e.target.value });
            }}
          >
            {metrics.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Free units" id={`${id}-free`}>
          <input
            id={`${id}-free`}
            inputMode="decimal"
            value={c.free_units}
            onChange={(e) => {
              onChange({ free_units: e.target.value });
            }}
          />
        </Field>
        <Button variant="ghost" onClick={onRemove}>
          Remove
        </Button>
      </div>
      <div className="radios" role="radiogroup" aria-label="Pricing model">
        {MODELS.map((m) => (
          <label key={m.value}>
            <input
              type="radio"
              name={`${id}-model`}
              checked={c.model === m.value}
              onChange={() => {
                onChange({ model: m.value });
              }}
            />{' '}
            {m.label}
          </label>
        ))}
      </div>
      {c.model === 'flat' ? (
        <Field label="Amount (€ per period)" id={`${id}-amount`}>
          <input
            id={`${id}-amount`}
            inputMode="decimal"
            value={c.amount}
            onChange={(e) => {
              onChange({ amount: e.target.value });
            }}
          />
        </Field>
      ) : null}
      {c.model === 'per_unit' ? (
        <Field label="Unit price (€)" id={`${id}-unit`}>
          <input
            id={`${id}-unit`}
            inputMode="decimal"
            value={c.unit_price}
            onChange={(e) => {
              onChange({ unit_price: e.target.value });
            }}
          />
        </Field>
      ) : null}
      {c.model === 'package' ? (
        <div className="form-row">
          <Field label="Package size (units)" id={`${id}-size`}>
            <input
              id={`${id}-size`}
              inputMode="decimal"
              value={c.package_size}
              onChange={(e) => {
                onChange({ package_size: e.target.value });
              }}
            />
          </Field>
          <Field label="Package price (€)" id={`${id}-pprice`}>
            <input
              id={`${id}-pprice`}
              inputMode="decimal"
              value={c.package_price}
              onChange={(e) => {
                onChange({ package_price: e.target.value });
              }}
            />
          </Field>
        </div>
      ) : null}
      {c.model === 'graduated' || c.model === 'volume' ? (
        <table className="tiers">
          <thead>
            <tr>
              <th>Up to (units)</th>
              <th>Unit price (€)</th>
              <th>Flat fee (€)</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {c.tiers.map((t, j) => (
              <tr key={j}>
                <td>
                  {j === c.tiers.length - 1 ? (
                    <span className="meta">∞</span>
                  ) : (
                    <input
                      aria-label={`Tier ${String(j + 1)} upper bound`}
                      inputMode="decimal"
                      value={t.up_to}
                      onChange={(e) => {
                        setTier(j, { up_to: e.target.value });
                      }}
                    />
                  )}
                </td>
                <td>
                  <input
                    aria-label={`Tier ${String(j + 1)} unit price`}
                    inputMode="decimal"
                    value={t.unit_price}
                    onChange={(e) => {
                      setTier(j, { unit_price: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <input
                    aria-label={`Tier ${String(j + 1)} flat fee`}
                    inputMode="decimal"
                    value={t.flat_fee}
                    placeholder="none"
                    onChange={(e) => {
                      setTier(j, { flat_fee: e.target.value });
                    }}
                  />
                </td>
                <td>
                  {c.tiers.length > 1 ? (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        onChange({ tiers: c.tiers.filter((_, k) => k !== j) });
                      }}
                    >
                      Remove
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {c.model === 'graduated' || c.model === 'volume' ? (
        <Button
          variant="ghost"
          icon="plus"
          onClick={() => {
            const tiers = [...c.tiers];
            tiers.splice(tiers.length - 1, 0, {
              up_to: '',
              unit_price: tiers.at(-1)?.unit_price ?? '0',
              flat_fee: '',
            });
            onChange({ tiers });
          }}
        >
          Add tier
        </Button>
      ) : null}
      <Field
        label="Preview quantity"
        id={`${id}-preview`}
        help="Priced on the right; nothing is saved."
      >
        <input
          id={`${id}-preview`}
          inputMode="decimal"
          value={c.preview}
          onChange={(e) => {
            onChange({ preview: e.target.value });
          }}
        />
      </Field>
    </fieldset>
  );
}

function PreviewPanel({
  query,
  charges,
}: {
  query: ReturnType<typeof useQuery<PricingPreview>>;
  charges: ChargeDraft[];
}) {
  const p = query.data;
  return (
    <aside className="card pad preview" aria-live="polite">
      <h2 className="section-title">Price preview</h2>
      <p className="meta">The same pricing code that issues invoices (FR-PLN-07).</p>
      {charges.length === 0 ? <p className="meta">Add a charge to preview a price.</p> : null}
      {query.isError ? <ErrorBanner error={query.error} /> : null}
      {p === undefined ? null : (
        <>
          <table className="lines">
            <tbody>
              {p.charges.map((c) => (
                <tr key={c.position}>
                  <td>
                    {c.metric_code ?? `Charge ${String(c.position + 1)}`}{' '}
                    <span className="meta">
                      × <Qty value={c.billable_quantity} />
                    </span>
                  </td>
                  <td className="num">{money(c.amount)}</td>
                </tr>
              ))}
              <tr>
                <td>Base fee</td>
                <td className="num">{money(p.base_fee)}</td>
              </tr>
              <tr className="grand">
                <td>Invoice</td>
                <td className="num">{money(p.total)}</td>
              </tr>
            </tbody>
          </table>
          {p.curve === null ? null : (
            <TimeChart
              title={`Price curve, ${charges[p.curve.charge]?.metric_code ?? ''}`}
              unit="€"
              points={p.curve.points.map((pt) => ({
                // The curve's steps divide the range evenly, so they are rarely whole units.
                label: quantity(pt.quantity.split('.')[0] ?? pt.quantity).text,
                value: pt.amount_cents / 100,
                display: money(pt.amount),
              }))}
            />
          )}
        </>
      )}
    </aside>
  );
}

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Fragment, useState } from 'react';

import { Icon } from '../components/icon.tsx';
import { Confirm, Dialog, SidePanel, useToast } from '../components/overlay.tsx';
import {
  Button,
  CopyId,
  ErrorBanner,
  Field,
  PageHeader,
  Qty,
  SkeletonRows,
  Status,
} from '../components/ui.tsx';
import { get, post, qs } from '../lib/api.ts';
import {
  amountOfCents,
  centsOf,
  dateTime,
  interval,
  money,
  period,
  unitPrice,
} from '../lib/format.ts';
import type {
  CreditNote,
  Invoice,
  InvoiceLine,
  LineEvents,
  PaymentAttempts,
  Verification,
} from '../lib/types.ts';
import { AuditTimeline } from './audit-log.tsx';

type Tab = 'lines' | 'payments' | 'timeline' | 'verification';
const TAB_LABELS: Record<Tab, string> = {
  lines: 'Lines',
  payments: 'Payments',
  timeline: 'Timeline',
  verification: 'Verification',
};

export function InvoicePage() {
  const { invoiceId } = useParams({ from: '/app/invoices/$invoiceId' });
  const search = useSearch({ from: '/app/invoices/$invoiceId' });
  const navigate = useNavigate({ from: '/invoices/$invoiceId' });
  const tab: Tab = search.tab ?? 'lines';
  const invoice = useQuery({
    queryKey: ['invoice', invoiceId],
    queryFn: ({ signal }) => get<Invoice>(`/v1/invoices/${invoiceId}?expand=lines`, signal),
  });
  const verification = useQuery({
    queryKey: ['verification', invoiceId],
    queryFn: ({ signal }) => get<Verification>(`/v1/invoices/${invoiceId}/verification`, signal),
    enabled: invoice.data !== undefined && invoice.data.status !== 'draft',
  });

  const back = (
    <Link to="/invoices" search={{}}>
      ← Invoices
    </Link>
  );
  if (invoice.isPending) return <PageHeader back={back} title="Invoice" lede="Loading…" />;
  if (invoice.isError)
    return (
      <>
        <PageHeader back={back} title="Invoice" />
        <ErrorBanner error={invoice.error} onRetry={() => void invoice.refetch()} />
      </>
    );
  const inv = invoice.data;
  const when = inv.paid_at ?? inv.voided_at ?? inv.finalized_at;
  const setTab = (next: Tab) =>
    void navigate({ search: (s) => ({ ...s, tab: next === 'lines' ? undefined : next }) });
  const verified = verification.data?.matches;

  return (
    <>
      <div className="testbar">
        <Icon name="triangle-alert" size={14} /> Test mode: payments use Stripe test cards. No real
        money moves.
      </div>
      <PageHeader
        back={back}
        title={
          <>
            {inv.number ?? 'Draft invoice'}{' '}
            {inv.number === null ? null : <CopyId value={inv.number} iconOnly />}{' '}
            <Status
              entity="invoice"
              status={inv.status}
              suffix={when === null ? undefined : dateTime(when)}
            />
          </>
        }
        lede={
          <>
            <Link to="/customers/$customerId" params={{ customerId: inv.customer.id }} search={{}}>
              {inv.customer.name ?? inv.customer.external_id}
            </Link>
            {' · '}
            <span title={interval(inv.period_start, inv.period_end)}>
              {period(inv.period_start, inv.period_end)}
            </span>
            {inv.void_reason === null ? null : <> · Voided: {inv.void_reason}</>}
          </>
        }
        actions={<InvoiceActions invoice={inv} />}
      />
      <nav className="tabs" aria-label="Invoice sections">
        {(['lines', 'payments', 'timeline', 'verification'] as const).map((t) => (
          <button
            key={t}
            type="button"
            className={tab === t ? 'on' : undefined}
            aria-current={tab === t ? 'page' : undefined}
            onClick={() => {
              setTab(t);
            }}
          >
            {t === 'verification' ? (
              <>
                Verification{' '}
                {verified === true ? (
                  <Icon name="circle-check" size={14} />
                ) : verified === false ? (
                  <Icon name="circle-x" size={14} />
                ) : null}
              </>
            ) : (
              TAB_LABELS[t]
            )}
          </button>
        ))}
      </nav>
      {tab === 'lines' ? <Lines invoice={inv} /> : null}
      {tab === 'payments' ? <Payments invoiceId={inv.id} /> : null}
      {tab === 'timeline' ? <AuditTimeline targetType="invoice" targetId={inv.id} /> : null}
      {tab === 'verification' ? <VerificationView query={verification} /> : null}
      {search.events === undefined ? null : (
        <LineEventsPanel
          invoiceId={inv.id}
          lineId={search.events}
          line={inv.lines?.find((l) => l.id === search.events)}
          onClose={() => void navigate({ search: (s) => ({ ...s, events: undefined }) })}
        />
      )}
    </>
  );
}

function InvoiceActions({ invoice: inv }: { invoice: Invoice }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<'credit' | 'paid' | 'void' | null>(null);
  const [text, setText] = useState('');
  const [amount, setAmount] = useState('');
  const refresh = () => {
    setOpen(null);
    setText('');
    setAmount('');
    void queryClient.invalidateQueries({ queryKey: ['invoice', inv.id] });
    void queryClient.invalidateQueries({ queryKey: ['invoices'] });
    void queryClient.invalidateQueries({ queryKey: ['payments', inv.id] });
  };
  const credit = useMutation({
    mutationFn: (cents: number) =>
      post<CreditNote>(`/v1/invoices/${inv.id}/credit-notes`, {
        amount_cents: cents,
        reason: text.trim(),
      }),
    onSuccess: (note) => {
      refresh();
      toast(`Credit note ${note.number} for ${money(note.amount)} issued.`);
    },
  });
  const markPaid = useMutation({
    mutationFn: () => post<Invoice>(`/v1/invoices/${inv.id}/mark-paid`, { note: text.trim() }),
    onSuccess: () => {
      refresh();
      toast('Marked as paid.');
    },
  });
  const voidIt = useMutation({
    mutationFn: () => post<Invoice>(`/v1/invoices/${inv.id}/void`, { reason: text.trim() }),
    onSuccess: () => {
      refresh();
      toast('Invoice voided.');
    },
  });
  const unpaid = inv.status === 'finalized' || inv.status === 'payment_failed';
  const creditable = unpaid || inv.status === 'paid';
  const cents = centsOf(amount);
  const remaining = inv.total_cents - inv.credited_cents;
  return (
    <>
      {inv.number === null ? null : (
        <a className="btn secondary" href={`/v1/invoices/${inv.id}/pdf`} download>
          <Icon name="download" /> PDF
        </a>
      )}
      <Button
        variant="ghost"
        disabledReason={creditable ? null : 'Only an issued invoice can be credited'}
        onClick={() => {
          setOpen('credit');
        }}
      >
        Credit note
      </Button>
      <Button
        variant="ghost"
        disabledReason={unpaid ? null : 'Only an unpaid issued invoice can be marked paid'}
        onClick={() => {
          setOpen('paid');
        }}
      >
        Mark as paid
      </Button>
      <Button
        variant="ghost"
        disabledReason={unpaid ? null : 'Only an unpaid issued invoice can be voided'}
        onClick={() => {
          setOpen('void');
        }}
      >
        Void
      </Button>

      <Dialog
        open={open === 'credit'}
        title={`Credit note for ${inv.number ?? 'this invoice'}`}
        onClose={() => {
          setOpen(null);
        }}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setOpen(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              busy={credit.isPending}
              disabledReason={
                cents === null || cents < 1
                  ? 'Enter an amount with at most two decimals'
                  : cents > remaining
                    ? 'More than the invoice still has to credit'
                    : text.trim() === ''
                      ? 'Give a reason'
                      : null
              }
              onClick={() => {
                if (cents !== null) credit.mutate(cents);
              }}
            >
              Issue credit note
            </Button>
          </>
        }
      >
        <Field
          label="Amount (€)"
          id="credit-amount"
          help={`At most ${money(amountOfCents(remaining))} can still be credited.`}
        >
          <input
            id="credit-amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
            }}
          />
        </Field>
        <Field label="Reason" id="credit-reason">
          <input
            id="credit-reason"
            maxLength={500}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
            }}
          />
        </Field>
        {credit.isError ? <ErrorBanner error={credit.error} /> : null}
      </Dialog>
      <Dialog
        open={open === 'paid'}
        title={`Mark ${inv.number ?? 'this invoice'} as paid?`}
        onClose={() => {
          setOpen(null);
        }}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setOpen(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              busy={markPaid.isPending}
              disabledReason={text.trim() === '' ? 'A note is required' : null}
              onClick={() => {
                markPaid.mutate();
              }}
            >
              Mark as paid
            </Button>
          </>
        }
      >
        <p>
          Use this when the customer paid outside Stripe. Pending charge retries are cancelled. The
          note is kept in the audit log.
        </p>
        <Field label="Note" id="paid-note">
          <input
            id="paid-note"
            maxLength={500}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
            }}
          />
        </Field>
        {markPaid.isError ? <ErrorBanner error={markPaid.error} /> : null}
      </Dialog>
      <Confirm
        open={open === 'void'}
        title={`Void ${inv.number ?? 'this invoice'}?`}
        action="Void invoice"
        busy={voidIt.isPending}
        onClose={() => {
          setOpen(null);
        }}
        onConfirm={() => {
          if (text.trim() !== '') voidIt.mutate();
        }}
      >
        <p>It stays in your records as voided and can't be charged.</p>
        <Field label="Reason (required)" id="void-reason">
          <input
            id="void-reason"
            maxLength={500}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
            }}
          />
        </Field>
        {voidIt.isError ? <ErrorBanner error={voidIt.error} /> : null}
      </Confirm>
    </>
  );
}

type BreakdownRow = InvoiceLine['breakdown'][number];
type TierRow = Extract<BreakdownRow, { units: string }>;
type SideRow = Exclude<BreakdownRow, TierRow>;

function isTier(row: BreakdownRow): row is TierRow {
  return 'units' in row;
}
function isSide(row: BreakdownRow): row is SideRow {
  return !isTier(row);
}

function Lines({ invoice: inv }: { invoice: Invoice }) {
  const search = useSearch({ from: '/app/invoices/$invoiceId' });
  const navigate = useNavigate({ from: '/invoices/$invoiceId' });
  const open = new Set((search.open ?? '').split(',').filter(Boolean));
  const toggle = (id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    void navigate({
      search: (s) => ({ ...s, open: [...next].join(',') || undefined }),
      replace: true,
    });
  };
  const lines = inv.lines ?? [];
  return (
    <div className="card">
      <table className="lines">
        <thead>
          <tr>
            <th>Description</th>
            <th className="num">Quantity</th>
            <th className="num">Unit price</th>
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => {
            const expandable =
              line.kind !== 'base_fee' && (line.breakdown.length > 0 || line.free_units !== null);
            const isOpen = open.has(line.id);
            return (
              <Fragment key={line.id}>
                <tr>
                  <td>
                    {expandable ? (
                      <button
                        type="button"
                        className="disclosure"
                        aria-expanded={isOpen}
                        aria-label={`${isOpen ? 'Hide' : 'Show'} calculation`}
                        onClick={() => {
                          toggle(line.id);
                        }}
                      >
                        <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} />
                      </button>
                    ) : (
                      <span className="disclosure-space" />
                    )}
                    {line.description}
                    {line.metric_version === null ? null : (
                      <span className="meta"> (metric v{line.metric_version})</span>
                    )}
                    {line.adjusts_invoice_id === null ? null : (
                      <>
                        {' '}
                        ·{' '}
                        <Link
                          to="/invoices/$invoiceId"
                          params={{ invoiceId: line.adjusts_invoice_id }}
                          search={{}}
                          className="linkish"
                        >
                          adjusts an earlier invoice →
                        </Link>
                      </>
                    )}
                  </td>
                  <td className="num">
                    {/* The metered quantity: the calculation below takes the free units off it (S2). */}
                    <Qty value={line.quantity} />
                  </td>
                  <td className="num" />
                  <td className="num">{money(line.amount)}</td>
                </tr>
                {expandable && isOpen ? <Breakdown line={line} /> : null}
              </Fragment>
            );
          })}
          <tr className="totals">
            <td colSpan={3} className="lbl">
              Subtotal
            </td>
            <td className="num">{money(inv.subtotal)}</td>
          </tr>
          <tr className="totals">
            <td colSpan={3} className="lbl">
              Credits
            </td>
            <td className="num">
              {inv.credited_cents === 0 ? money('0.00') : money(`-${inv.credited}`)}
            </td>
          </tr>
          <tr className="totals grand">
            <td colSpan={3} className="lbl">
              Total
            </td>
            <td className="num">{money(inv.total)}</td>
          </tr>
        </tbody>
      </table>
      {inv.subtotal_cents < 0 ? (
        <p className="meta pad">The negative balance is carried to the next invoice.</p>
      ) : null}
    </div>
  );
}

function Breakdown({ line }: { line: InvoiceLine }) {
  const navigate = useNavigate({ from: '/invoices/$invoiceId' });
  const tiers = line.breakdown.filter(isTier);
  const sides = line.breakdown.filter(isSide);
  const rows = [
    ...(line.free_units !== null && line.free_units !== '0'
      ? [
          {
            key: 'free',
            cells: [
              'Free units',
              <>
                <span>−</span>
                <Qty value={line.free_units} />
              </>,
              null,
              null,
            ],
          },
        ]
      : []),
    ...tiers.map((t, i) => ({
      key: `t${String(i)}`,
      cells: [
        <>
          Tier {i + 1}{' '}
          <span className="meta tier-range">
            <Qty value={t.from} /> – {t.to === null ? '∞' : <Qty value={t.to} />}
          </span>
        </>,
        <Qty value={t.units} />,
        <>
          {unitPrice(t.unit_price)}
          {t.flat_fee !== '0' ? <span className="meta"> + {unitPrice(t.flat_fee)}</span> : null}
        </>,
        unitPrice(t.subtotal),
      ],
    })),
    ...sides.map((r) => ({
      key: r.basis,
      cells: [
        r.basis === 'billed' ? 'Already billed' : 'Recomputed now',
        <Qty value={r.quantity} />,
        null,
        unitPrice(r.amount_exact),
      ],
    })),
  ];
  return (
    <>
      {rows.map((r) => (
        <tr key={r.key} className="sub-row">
          {r.cells.map((cell, i) => (
            <td key={i} className={i === 0 ? undefined : 'num'}>
              {cell}
            </td>
          ))}
        </tr>
      ))}
      <tr className="sub-row last">
        <td colSpan={3}>
          Exact {unitPrice(line.amount_exact)} → rounded half-even → {money(line.amount)}
        </td>
        <td className="num">
          {line.charge_id === null ? null : (
            <button
              type="button"
              className="link-btn"
              onClick={() => void navigate({ search: (s) => ({ ...s, events: line.id }) })}
            >
              View events →
            </button>
          )}
        </td>
      </tr>
    </>
  );
}

function LineEventsPanel({
  invoiceId,
  lineId,
  line,
  onClose,
}: {
  invoiceId: string;
  lineId: string;
  line: InvoiceLine | undefined;
  onClose: () => void;
}) {
  const events = useInfiniteQuery({
    queryKey: ['line-events', invoiceId, lineId],
    queryFn: ({ pageParam, signal }) =>
      get<LineEvents>(
        `/v1/invoices/${invoiceId}/lines/${lineId}/events${qs({ cursor: pageParam, limit: 100 })}`,
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const first = events.data?.pages[0];
  const rows = events.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <SidePanel title={`Events behind: ${line?.description ?? 'line'}`} onClose={onClose}>
      {first === undefined ? null : (
        <p className="meta">
          {first.metric.code} · {first.metric.aggregation} ·{' '}
          {interval(first.period_start, first.period_end)}
        </p>
      )}
      {events.isError ? <ErrorBanner error={events.error} /> : null}
      <table className="ev">
        <thead>
          <tr>
            <th>Time (UTC)</th>
            <th>Transaction ID</th>
            <th>Properties</th>
          </tr>
        </thead>
        <tbody>
          {events.isPending ? (
            <SkeletonRows columns={3} />
          ) : (
            rows.map((e) => (
              <tr key={e.transaction_id} className={e.counted ? undefined : 'muted'}>
                <td
                  className="when"
                  title={e.counted ? undefined : 'Not counted: filtered out or ignored'}
                >
                  {dateTime(e.timestamp).replace(' UTC', '')}
                </td>
                <td>
                  <CopyId value={e.transaction_id} />
                </td>
                <td className="mono small">{JSON.stringify(e.properties)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {events.hasNextPage ? (
        <Button busy={events.isFetchingNextPage} onClick={() => void events.fetchNextPage()}>
          Load more
        </Button>
      ) : null}
      {events.isSuccess && rows.length === 0 ? (
        <p className="meta">No events in this period.</p>
      ) : null}
    </SidePanel>
  );
}

function Payments({ invoiceId }: { invoiceId: string }) {
  const payments = useQuery({
    queryKey: ['payments', invoiceId],
    queryFn: ({ signal }) => get<PaymentAttempts>(`/v1/invoices/${invoiceId}/payments`, signal),
  });
  const rows = payments.data?.data ?? [];
  return (
    <div className="card">
      {payments.isError ? <ErrorBanner error={payments.error} /> : null}
      <table className="lines">
        <thead>
          <tr>
            <th>Attempt</th>
            <th>Status</th>
            <th>Detail</th>
            <th>PaymentIntent</th>
            <th className="num">Updated</th>
          </tr>
        </thead>
        <tbody>
          {payments.isPending ? (
            <SkeletonRows columns={5} rows={2} />
          ) : (
            rows.map((p) => (
              <tr key={p.id}>
                <td>{p.manual ? 'Manual' : `#${String(p.attempt)}`}</td>
                <td>
                  <Status entity="payment" status={p.status} />
                </td>
                <td>{p.failure_code ?? p.note ?? ''}</td>
                <td>
                  {p.stripe_payment_intent_id === null ? (
                    ''
                  ) : (
                    <CopyId value={p.stripe_payment_intent_id} />
                  )}
                </td>
                <td className="num">{dateTime(p.updated_at)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {payments.isSuccess && rows.length === 0 ? (
        <p className="meta pad">No payment attempts yet.</p>
      ) : null}
      <p className="meta pad">
        Failed charges are retried 1, 3 and 7 days after the first failure.
      </p>
    </div>
  );
}

function VerificationView({ query }: { query: ReturnType<typeof useQuery<Verification>> }) {
  if (query.isPending) return <p className="meta">Recomputing from raw events…</p>;
  if (query.isError)
    return <ErrorBanner error={query.error} onRetry={() => void query.refetch()} />;
  const v = query.data;
  return (
    <div className="card">
      <div className="verified">
        {v.matches ? (
          <Status entity="verification" status="match" />
        ) : (
          <Status entity="verification" status="mismatch" />
        )}
        {v.matches
          ? 'Every line matches a recomputation from the raw events.'
          : 'Some lines differ from a recomputation; see below.'}
        <span className="meta grow-right">checked {dateTime(v.checked_at)}</span>
      </div>
      <table className="lines">
        <thead>
          <tr>
            <th>Line</th>
            <th>Result</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {v.lines.map((l) => (
            <tr key={l.line_id}>
              <td>#{l.position}</td>
              <td>
                <Status entity="verification" status={l.status} />
              </td>
              <td className="wrap">{l.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

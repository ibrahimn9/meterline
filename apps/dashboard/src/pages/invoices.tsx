import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';

import { Empty, ErrorBanner, PageHeader, Pager, SkeletonRows, Status } from '../components/ui.tsx';
import { get, qs } from '../lib/api.ts';
import { date, money, period } from '../lib/format.ts';
import { statusView } from '../lib/status.ts';
import type { InvoicePage } from '../lib/types.ts';
import { INVOICE_STATUSES } from '../router.tsx';

export function InvoicesPage() {
  const search = useSearch({ from: '/app/invoices' });
  const navigate = useNavigate({ from: '/invoices' });
  const list = useQuery({
    queryKey: ['invoices', search],
    queryFn: ({ signal }) =>
      get<InvoicePage>(
        `/v1/invoices${qs({ status: search.status, customer: search.customer, cursor: search.cursor })}`,
        signal,
      ),
  });
  const rows = list.data?.data ?? [];
  return (
    <>
      <PageHeader
        title="Invoices"
        lede="Every invoice issued, newest first. Amounts include credit notes."
      />
      <div className="toolbar">
        <label className="inline-select">
          Status
          <select
            value={search.status ?? ''}
            onChange={(e) =>
              void navigate({
                search: (s) => ({
                  ...s,
                  status: INVOICE_STATUSES.find((v) => v === e.target.value),
                  cursor: undefined,
                }),
              })
            }
          >
            <option value="">All</option>
            {INVOICE_STATUSES.map((s) => (
              <option key={s} value={s}>
                {statusView('invoice', s).label}
              </option>
            ))}
          </select>
        </label>
        {search.customer === undefined ? null : (
          <span className="chip">
            One customer
            <button
              type="button"
              className="link-btn"
              onClick={() =>
                void navigate({ search: (s) => ({ ...s, customer: undefined, cursor: undefined }) })
              }
            >
              Clear
            </button>
          </span>
        )}
      </div>
      {list.isError ? <ErrorBanner error={list.error} onRetry={() => void list.refetch()} /> : null}
      <div className="card">
        <table className="lines">
          <thead>
            <tr>
              <th>Number</th>
              <th>Customer</th>
              <th>Period</th>
              <th>Status</th>
              <th className="num">Issued</th>
              <th className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {list.isPending ? (
              <SkeletonRows columns={6} />
            ) : (
              rows.map((inv) => (
                <tr key={inv.id} className="row-link">
                  <td>
                    <Link to="/invoices/$invoiceId" params={{ invoiceId: inv.id }} search={{}}>
                      {inv.number ?? 'Draft'}
                    </Link>
                  </td>
                  <td>{inv.customer.name ?? inv.customer.external_id}</td>
                  <td>{period(inv.period_start, inv.period_end)}</td>
                  <td>
                    <Status entity="invoice" status={inv.status} />
                  </td>
                  <td className="num">{inv.finalized_at === null ? '' : date(inv.finalized_at)}</td>
                  <td className="num">{money(inv.total)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {list.isSuccess && rows.length === 0 ? (
          <Empty>
            No invoices
            {search.status === undefined
              ? ' yet. Invoices are issued when a subscription period closes.'
              : ' with this status.'}
          </Empty>
        ) : null}
        <Pager
          cursor={search.cursor ?? null}
          next={list.data?.next_cursor ?? null}
          shown={rows.length}
          onChange={(cursor) =>
            void navigate({ search: (s) => ({ ...s, cursor: cursor ?? undefined }) })
          }
        />
      </div>
    </>
  );
}

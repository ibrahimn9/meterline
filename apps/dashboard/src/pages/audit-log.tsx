import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';

import { CopyId, Empty, ErrorBanner, PageHeader, Pager, SkeletonRows } from '../components/ui.tsx';
import { get, qs } from '../lib/api.ts';
import { dateTime, localTitle } from '../lib/format.ts';
import type { AuditEntry, AuditPage } from '../lib/types.ts';

function actor(entry: AuditEntry): string {
  return entry.actor.type === 'user'
    ? 'Dashboard user'
    : entry.actor.type === 'api_key'
      ? 'API key'
      : 'Meterline';
}

/** "api_key" → "API key": words from an identifier, with the acronym kept. */
function words(identifier: string): string {
  return identifier.replace(/[._]/g, ' ').replace(/\bapi\b/g, 'API');
}

/** "invoice.voided" → "Invoice voided". */
function action(entry: AuditEntry): string {
  const text = words(entry.action);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function Change({ entry }: { entry: AuditEntry }) {
  const [open, setOpen] = useState(false);
  if (entry.before === null && entry.after === null) return null;
  return (
    <>
      <button
        type="button"
        className="link-btn"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {open ? 'Hide change' : 'Show change'}
      </button>
      {open ? (
        <div className="diff">
          <div>
            <span className="meta">Before</span>
            <pre>{JSON.stringify(entry.before, null, 2)}</pre>
          </div>
          <div>
            <span className="meta">After</span>
            <pre>{JSON.stringify(entry.after, null, 2)}</pre>
          </div>
        </div>
      ) : null}
    </>
  );
}

/** The audit entries of one object, newest first: the invoice and customer timelines. */
export function AuditTimeline({ targetType, targetId }: { targetType: string; targetId: string }) {
  const entries = useQuery({
    queryKey: ['audit', targetType, targetId],
    queryFn: ({ signal }) =>
      get<AuditPage>(
        `/v1/audit-log${qs({ target_type: targetType, target_id: targetId, limit: 100 })}`,
        signal,
      ),
  });
  if (entries.isError)
    return <ErrorBanner error={entries.error} onRetry={() => void entries.refetch()} />;
  const rows = entries.data?.data ?? [];
  return (
    <ol className="timeline card">
      {entries.isPending ? <li className="meta">Loading…</li> : null}
      {rows.map((e) => (
        <li key={e.id}>
          <span className="timeline-when" title={localTitle(e.created_at)}>
            {dateTime(e.created_at)}
          </span>
          <span>
            <b>{action(e)}</b> <span className="meta">by {actor(e)}</span>
          </span>
          <Change entry={e} />
        </li>
      ))}
      {entries.isSuccess && rows.length === 0 ? (
        <li className="meta">No recorded changes yet.</li>
      ) : null}
    </ol>
  );
}

export function AuditLogPage() {
  const search = useSearch({ from: '/app/audit-log' });
  const navigate = useNavigate({ from: '/audit-log' });
  const entries = useQuery({
    queryKey: ['audit', search],
    queryFn: ({ signal }) =>
      get<AuditPage>(
        `/v1/audit-log${qs({ target_type: search.target_type, target_id: search.target_id, cursor: search.cursor })}`,
        signal,
      ),
  });
  const rows = entries.data?.data ?? [];
  return (
    <>
      <PageHeader
        title="Audit log"
        lede="Every change to keys, plans, subscriptions, invoices, credit notes and payments. Append-only."
      />
      <div className="toolbar">
        <label className="inline-select">
          Object
          <select
            value={search.target_type ?? ''}
            onChange={(e) =>
              void navigate({
                search: {
                  target_type: e.target.value || undefined,
                  target_id: undefined,
                  cursor: undefined,
                },
              })
            }
          >
            <option value="">All</option>
            {[
              'api_key',
              'customer',
              'invoice',
              'plan',
              'metric',
              'subscription',
              'webhook_endpoint',
            ].map((t) => (
              <option key={t} value={t}>
                {t.replace('_', ' ')}
              </option>
            ))}
          </select>
        </label>
        {search.target_id === undefined ? null : (
          <span className="chip">
            One object <CopyId value={search.target_id} />
            <button
              type="button"
              className="link-btn"
              onClick={() =>
                void navigate({
                  search: (s) => ({ ...s, target_id: undefined, cursor: undefined }),
                })
              }
            >
              Clear
            </button>
          </span>
        )}
      </div>
      {entries.isError ? (
        <ErrorBanner error={entries.error} onRetry={() => void entries.refetch()} />
      ) : null}
      <div className="card">
        <table className="lines">
          <thead>
            <tr>
              <th>Time (UTC)</th>
              <th>Action</th>
              <th>Object</th>
              <th>Actor</th>
              <th>Change</th>
            </tr>
          </thead>
          <tbody>
            {entries.isPending ? (
              <SkeletonRows columns={5} />
            ) : (
              rows.map((e) => (
                <tr key={e.id}>
                  <td className="nowrap" title={localTitle(e.created_at)}>
                    {dateTime(e.created_at)}
                  </td>
                  <td>{action(e)}</td>
                  <td>
                    <button
                      type="button"
                      className="link-btn"
                      title="Only this object"
                      onClick={() =>
                        void navigate({
                          search: {
                            target_type: e.target.type,
                            target_id: e.target.id,
                            cursor: undefined,
                          },
                        })
                      }
                    >
                      {words(e.target.type)}
                    </button>{' '}
                    <CopyId value={e.target.id} />
                  </td>
                  <td>
                    {actor(e)}
                    {e.actor.type === 'system' ? null : (
                      <>
                        {' '}
                        <CopyId value={e.actor.id} />
                      </>
                    )}
                  </td>
                  <td className="wrap">
                    <Change entry={e} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {entries.isSuccess && rows.length === 0 ? (
          <Empty>No entries{search.target_type === undefined ? ' yet' : ' for this filter'}.</Empty>
        ) : null}
        <Pager
          cursor={search.cursor ?? null}
          next={entries.data?.next_cursor ?? null}
          shown={rows.length}
          onChange={(cursor) =>
            void navigate({ search: (s) => ({ ...s, cursor: cursor ?? undefined }) })
          }
        />
      </div>
    </>
  );
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Fragment, useState } from 'react';

import type { WebhookEventType } from '@meterline/contracts';

import { Icon } from '../components/icon.tsx';
import { Confirm, Dialog, useToast } from '../components/overlay.tsx';
import { OneTimeSecret } from '../components/secret.tsx';
import {
  Button,
  CopyId,
  Empty,
  ErrorBanner,
  Field,
  PageHeader,
  Pager,
  SkeletonRows,
  Status,
  fieldError,
} from '../components/ui.tsx';
import { del, get, patch, post, qs } from '../lib/api.ts';
import { date, dateTime } from '../lib/format.ts';
import type {
  CreatedWebhookEndpoint,
  RotatedSecret,
  WebhookDelivery,
  WebhookDeliveryPage,
  WebhookEndpoint,
  WebhookEndpointPage,
} from '../lib/types.ts';

/** FR-WHK-02, every subscribable type: a Record so a new type in the contract fails the typecheck. */
const EVENT_TYPES: Record<WebhookEventType, string> = {
  'invoice.created': 'A draft invoice exists for a closed period',
  'invoice.finalized': 'An invoice is final and numbered',
  'invoice.paid': 'A payment succeeded or the invoice was marked paid',
  'invoice.payment_failed': 'A payment attempt failed',
  'invoice.voided': 'An invoice was voided',
  'credit_note.created': 'A credit note was issued',
  'subscription.started': 'A subscription began',
  'subscription.terminated': 'A subscription ended',
  'usage.threshold_reached': 'A customer crossed a usage threshold (once per period)',
};
const ALL_TYPES = Object.keys(EVENT_TYPES) as WebhookEventType[];
const ENDPOINTS = ['webhook-endpoints'] as const;

export function WebhooksPage() {
  const list = useQuery({
    queryKey: ENDPOINTS,
    queryFn: ({ signal }) => get<WebhookEndpointPage>('/v1/webhook-endpoints', signal),
  });
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ secret: string; id: string } | null>(null);
  const navigate = useNavigate();
  const rows = list.data?.data ?? [];
  return (
    <>
      <PageHeader
        title="Webhooks"
        lede="Signed HTTPS messages when invoices and subscriptions change (Standard Webhooks v1)."
        actions={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => {
              setCreating(true);
            }}
          >
            Add endpoint
          </Button>
        }
      />
      {list.isError ? <ErrorBanner error={list.error} onRetry={() => void list.refetch()} /> : null}
      <div className="card">
        <table className="lines">
          <thead>
            <tr>
              <th>URL</th>
              <th>Events</th>
              <th>Status</th>
              <th className="num">Created</th>
            </tr>
          </thead>
          <tbody>
            {list.isPending ? (
              <SkeletonRows columns={4} />
            ) : (
              rows.map((e) => (
                <tr key={e.id} className="row-link">
                  <td className="mono">
                    <Link
                      to="/developers/webhooks/$endpointId"
                      params={{ endpointId: e.id }}
                      search={{}}
                    >
                      {e.url}
                    </Link>
                  </td>
                  <td>
                    {e.event_types.length === ALL_TYPES.length
                      ? 'All events'
                      : e.event_types.join(', ')}
                  </td>
                  <td>
                    <Status entity="endpoint" status={e.status} />
                  </td>
                  <td className="num">{date(e.created_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {list.isSuccess && rows.length === 0 ? (
          <Empty>
            No endpoints yet. Add an HTTPS URL to receive invoice and subscription events.
          </Empty>
        ) : null}
      </div>
      <EndpointForm
        endpoint={null}
        open={creating}
        onClose={() => {
          setCreating(false);
        }}
        onCreated={(created) => {
          setCreating(false);
          setSecret({ secret: created.secret, id: created.id });
        }}
      />
      <OneTimeSecret
        title="Copy your signing secret now"
        secret={secret?.secret ?? null}
        onDone={() => {
          const id = secret?.id;
          setSecret(null);
          if (id !== undefined)
            void navigate({
              to: '/developers/webhooks/$endpointId',
              params: { endpointId: id },
              search: {},
            });
        }}
      >
        Verify every delivery with it (the <code>webhook-signature</code> header). It is not shown
        again; rotate it if it is lost.
      </OneTimeSecret>
    </>
  );
}

/** Create (endpoint null) or edit the URL and event types. */
function EndpointForm({
  endpoint,
  open,
  onClose,
  onCreated,
}: {
  endpoint: WebhookEndpoint | null;
  open: boolean;
  onClose: () => void;
  onCreated?: (created: CreatedWebhookEndpoint) => void;
}) {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState(endpoint?.url ?? 'https://');
  const [types, setTypes] = useState<ReadonlySet<string>>(
    new Set(endpoint?.event_types ?? ALL_TYPES),
  );
  const save = useMutation({
    mutationFn: async (): Promise<CreatedWebhookEndpoint | null> => {
      const body = { url: url.trim(), event_types: ALL_TYPES.filter((t) => types.has(t)) };
      if (endpoint === null) return post<CreatedWebhookEndpoint>('/v1/webhook-endpoints', body);
      await patch<WebhookEndpoint>(`/v1/webhook-endpoints/${endpoint.id}`, body);
      return null;
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ENDPOINTS });
      save.reset();
      if (created === null) onClose();
      else onCreated?.(created);
    },
  });
  const urlError = fieldError(save.error, '/url');
  const typesError =
    types.size === 0 ? 'Choose at least one event type' : fieldError(save.error, '/event_types');
  return (
    <Dialog
      open={open}
      title={endpoint === null ? 'Add endpoint' : 'Edit endpoint'}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="endpoint-form"
            busy={save.isPending}
            disabledReason={types.size === 0 ? 'Choose at least one event type' : null}
          >
            {endpoint === null ? 'Add endpoint' : 'Save'}
          </Button>
        </>
      }
    >
      <form
        id="endpoint-form"
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field
          label="URL"
          id="endpoint-url"
          help="HTTPS only. Private and internal addresses are refused."
          error={urlError}
        >
          <input
            id="endpoint-url"
            className="mono-input"
            type="url"
            required
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
            }}
          />
        </Field>
        <fieldset className="choices">
          <legend>Events</legend>
          {ALL_TYPES.map((t) => (
            <label key={t}>
              <input
                type="checkbox"
                checked={types.has(t)}
                onChange={(e) => {
                  const next = new Set(types);
                  if (e.target.checked) next.add(t);
                  else next.delete(t);
                  setTypes(next);
                }}
              />
              <code>{t}</code> <span className="meta">{EVENT_TYPES[t]}</span>
            </label>
          ))}
          {typesError === null ? null : (
            <span className="err">
              <Icon name="circle-x" size={14} />
              {typesError}
            </span>
          )}
        </fieldset>
        {save.isError && urlError === null && fieldError(save.error, '/event_types') === null ? (
          <ErrorBanner error={save.error} />
        ) : null}
      </form>
    </Dialog>
  );
}

/** S8: one endpoint, its delivery log and its dead letters. */
export function WebhookEndpointPage() {
  const { endpointId } = useParams({ from: '/app/developers/webhooks/$endpointId' });
  const search = useSearch({ from: '/app/developers/webhooks/$endpointId' });
  const navigate = useNavigate({ from: '/developers/webhooks/$endpointId' });
  const list = useQuery({
    queryKey: ENDPOINTS,
    queryFn: ({ signal }) => get<WebhookEndpointPage>('/v1/webhook-endpoints', signal),
  });
  const dead = useQuery({
    queryKey: ['webhook-deliveries', endpointId, 'dead-count'],
    queryFn: ({ signal }) =>
      get<WebhookDeliveryPage>(
        `/v1/webhook-deliveries${qs({ endpoint: endpointId, status: 'dead_lettered', limit: 100 })}`,
        signal,
      ),
  });
  const tab = search.tab ?? 'deliveries';
  const back = <Link to="/developers/webhooks">← Webhooks</Link>;
  if (list.isPending) return <PageHeader back={back} title="Endpoint" lede="Loading…" />;
  if (list.isError)
    return (
      <>
        <PageHeader back={back} title="Endpoint" />
        <ErrorBanner error={list.error} onRetry={() => void list.refetch()} />
      </>
    );
  const endpoint = list.data.data.find((e) => e.id === endpointId);
  if (endpoint === undefined)
    return (
      <>
        <PageHeader back={back} title="Endpoint not found" />
        <Empty>This endpoint does not exist or was deleted. Its delivery log is kept.</Empty>
      </>
    );
  const deadCount =
    dead.data === undefined
      ? null
      : `${String(dead.data.data.length)}${dead.data.next_cursor === null ? '' : '+'}`;
  return (
    <>
      <PageHeader
        back={back}
        title={<span className="mono">{endpoint.url}</span>}
        lede={
          <>
            <Status
              entity="endpoint"
              status={endpoint.status}
              {...(endpoint.disabled_reason === null ? {} : { suffix: endpoint.disabled_reason })}
            />{' '}
            Events: {endpoint.event_types.join(', ')}
          </>
        }
        actions={<EndpointActions endpoint={endpoint} />}
      />
      <section className="card pad">
        <h2 className="h3">Signing secret</h2>
        <p className="sub">
          Shown once, when the endpoint is created or the secret is rotated; only its use is visible
          here. Deliveries carry the <code>webhook-id</code>, <code>webhook-timestamp</code> and{' '}
          <code>webhook-signature</code> headers (Standard Webhooks v1).
        </p>
      </section>
      <nav className="tabs" aria-label="Endpoint sections">
        <button
          type="button"
          className={tab === 'deliveries' ? 'on' : undefined}
          aria-current={tab === 'deliveries' ? 'page' : undefined}
          onClick={() => void navigate({ search: { tab: undefined, cursor: undefined } })}
        >
          Deliveries
        </button>
        <button
          type="button"
          className={tab === 'dead' ? 'on' : undefined}
          aria-current={tab === 'dead' ? 'page' : undefined}
          onClick={() => void navigate({ search: { tab: 'dead', cursor: undefined } })}
        >
          Dead letters{deadCount === null ? '' : ` (${deadCount})`}
        </button>
      </nav>
      <Deliveries
        key={tab}
        endpointId={endpointId}
        dead={tab === 'dead'}
        cursor={search.cursor ?? null}
        onCursor={(cursor) =>
          void navigate({ search: (s) => ({ ...s, cursor: cursor ?? undefined }) })
        }
      />
    </>
  );
}

function EndpointActions({ endpoint }: { endpoint: WebhookEndpoint }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ENDPOINTS }),
      queryClient.invalidateQueries({ queryKey: ['webhook-deliveries', endpoint.id] }),
    ]);
  const test = useMutation({
    mutationFn: () => post<unknown>(`/v1/webhook-endpoints/${endpoint.id}/test`),
    onSuccess: () => {
      toast('Ping queued. Follow it in the delivery log.');
      void refresh();
    },
    onError: (error) => {
      toast(error.message);
    },
  });
  const toggle = useMutation({
    mutationFn: () =>
      patch<WebhookEndpoint>(`/v1/webhook-endpoints/${endpoint.id}`, {
        enabled: endpoint.status !== 'enabled',
      }),
    onSuccess: (saved) => {
      toast(saved.status === 'enabled' ? 'Endpoint enabled' : 'Endpoint disabled');
      void refresh();
    },
    onError: (error) => {
      toast(error.message);
    },
  });
  const rotate = useMutation({
    mutationFn: () => post<RotatedSecret>(`/v1/webhook-endpoints/${endpoint.id}/rotate-secret`),
    onSuccess: (rotated) => {
      setRotateOpen(false);
      rotate.reset();
      setSecret(rotated.secret);
    },
  });
  const remove = useMutation({
    mutationFn: () => del<unknown>(`/v1/webhook-endpoints/${endpoint.id}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ENDPOINTS });
      void navigate({ to: '/developers/webhooks' });
    },
  });
  const enabled = endpoint.status === 'enabled';
  return (
    <>
      <Button
        icon="webhook"
        busy={test.isPending}
        disabledReason={enabled ? null : 'Enable the endpoint to send a test'}
        onClick={() => {
          test.mutate();
        }}
      >
        Send test
      </Button>
      <Button
        icon="key-round"
        onClick={() => {
          setRotateOpen(true);
        }}
      >
        Rotate secret
      </Button>
      <Button
        onClick={() => {
          setEditing(true);
        }}
      >
        Edit
      </Button>
      <Button
        busy={toggle.isPending}
        onClick={() => {
          toggle.mutate();
        }}
      >
        {enabled ? 'Disable' : 'Enable'}
      </Button>
      <Button
        variant="danger"
        onClick={() => {
          setDeleting(true);
        }}
      >
        Delete
      </Button>
      {editing ? (
        <EndpointForm
          endpoint={endpoint}
          open
          onClose={() => {
            setEditing(false);
          }}
        />
      ) : null}
      <Dialog
        open={rotateOpen}
        title="Rotate signing secret"
        onClose={() => {
          setRotateOpen(false);
        }}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setRotateOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              busy={rotate.isPending}
              onClick={() => {
                rotate.mutate();
              }}
            >
              Rotate secret
            </Button>
          </>
        }
      >
        <p>
          A new secret starts signing now. For the next 24 hours every delivery carries two
          signatures, one with each secret, so you can deploy the new secret before the old one
          stops.
        </p>
        {rotate.isError ? <ErrorBanner error={rotate.error} /> : null}
      </Dialog>
      <Confirm
        open={deleting}
        title="Delete this endpoint?"
        action="Delete endpoint"
        busy={remove.isPending}
        onClose={() => {
          setDeleting(false);
        }}
        onConfirm={() => {
          remove.mutate();
        }}
      >
        <p>
          <code>{endpoint.url}</code> stops receiving messages, and its pending deliveries stop. The
          delivery log is kept.
        </p>
        {remove.isError ? <ErrorBanner error={remove.error} /> : null}
      </Confirm>
      <OneTimeSecret
        title="Copy your new signing secret"
        secret={secret}
        onDone={() => {
          setSecret(null);
        }}
      >
        It is not shown again. The previous secret keeps signing for 24 hours.
      </OneTimeSecret>
    </>
  );
}

function Deliveries({
  endpointId,
  dead,
  cursor,
  onCursor,
}: {
  endpointId: string;
  dead: boolean;
  cursor: string | null;
  onCursor: (cursor: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const list = useQuery({
    queryKey: ['webhook-deliveries', endpointId, dead ? 'dead' : 'all', cursor],
    queryFn: ({ signal }) =>
      get<WebhookDeliveryPage>(
        `/v1/webhook-deliveries${qs({ endpoint: endpointId, status: dead ? 'dead_lettered' : undefined, cursor })}`,
        signal,
      ),
    refetchInterval: 10_000,
  });
  const redeliver = useMutation({
    mutationFn: async (ids: readonly string[]) => {
      // One at a time: each is its own idempotent POST, and a failure stops the rest visibly.
      for (const id of ids) await post<WebhookDelivery>(`/v1/webhook-deliveries/${id}/redeliver`);
      return ids.length;
    },
    onSuccess: (n) => {
      setSelected(new Set());
      toast(n === 1 ? 'Delivery queued again' : `${String(n)} deliveries queued again`);
      void queryClient.invalidateQueries({ queryKey: ['webhook-deliveries', endpointId] });
    },
  });
  const rows = list.data?.data ?? [];
  const columns = dead ? 7 : 6;
  return (
    <div className="card">
      {dead && rows.length > 0 ? (
        <div className="toolbar pad">
          <Button
            variant="primary"
            icon="refresh-cw"
            busy={redeliver.isPending}
            disabledReason={selected.size === 0 ? 'Select dead letters first' : null}
            onClick={() => {
              redeliver.mutate([...selected]);
            }}
          >
            Redeliver selected
          </Button>
          <span className="meta">
            {selected.size === 0 ? '' : `${String(selected.size)} selected`}
          </span>
        </div>
      ) : null}
      {list.isError ? <ErrorBanner error={list.error} onRetry={() => void list.refetch()} /> : null}
      {redeliver.isError ? <ErrorBanner error={redeliver.error} /> : null}
      <table className="lines">
        <thead>
          <tr>
            {dead ? (
              <th>
                <span className="sr-only">Select</span>
              </th>
            ) : null}
            <th>Time (UTC)</th>
            <th>Event</th>
            <th className="num">Attempts</th>
            <th>Status</th>
            <th className="num">Duration</th>
            <th>
              <span className="sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {list.isPending ? (
            <SkeletonRows columns={columns} />
          ) : (
            rows.map((d) => {
              const last = d.attempts.at(-1);
              const expanded = open === d.id;
              return (
                <Fragment key={d.id}>
                  <tr>
                    {dead ? (
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Select delivery ${d.id}`}
                          checked={selected.has(d.id)}
                          onChange={(e) => {
                            const next = new Set(selected);
                            if (e.target.checked) next.add(d.id);
                            else next.delete(d.id);
                            setSelected(next);
                          }}
                        />
                      </td>
                    ) : null}
                    <td>{dateTime(d.created_at)}</td>
                    <td>
                      <code>{d.type}</code>
                    </td>
                    <td className="num">{d.attempt_count}</td>
                    <td>
                      <Status
                        entity="delivery"
                        status={d.status}
                        {...(d.last_status_code === null
                          ? {}
                          : { suffix: String(d.last_status_code) })}
                      />
                    </td>
                    <td className="num">
                      {last?.duration_ms === null || last === undefined
                        ? '—'
                        : duration(last.duration_ms)}
                    </td>
                    <td>
                      <Button
                        variant="ghost"
                        aria-label={expanded ? 'Hide details' : 'Show details'}
                        onClick={() => {
                          setOpen(expanded ? null : d.id);
                        }}
                      >
                        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
                      </Button>
                    </td>
                  </tr>
                  {expanded ? (
                    <tr className="detail">
                      <td colSpan={columns}>
                        <DeliveryDetail
                          delivery={d}
                          onRedeliver={() => {
                            redeliver.mutate([d.id]);
                          }}
                          busy={redeliver.isPending}
                        />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })
          )}
        </tbody>
      </table>
      {list.isSuccess && rows.length === 0 ? (
        <Empty>
          {dead
            ? 'No dead letters. Every message reached this endpoint or is still being retried.'
            : 'No deliveries yet. Send a test to see one here.'}
        </Empty>
      ) : null}
      <Pager
        cursor={cursor}
        next={list.data?.next_cursor ?? null}
        shown={rows.length}
        onChange={onCursor}
      />
    </div>
  );
}

function DeliveryDetail({
  delivery: d,
  onRedeliver,
  busy,
}: {
  delivery: WebhookDelivery;
  onRedeliver: () => void;
  busy: boolean;
}) {
  return (
    <div className="stack">
      <p className="meta">
        Message <CopyId value={d.webhook_id} /> ·{' '}
        {d.next_attempt_at === null
          ? 'No further attempt scheduled'
          : `Next attempt ${dateTime(d.next_attempt_at)}`}
      </p>
      <table className="lines compact">
        <thead>
          <tr>
            <th>Attempt</th>
            <th>Time (UTC)</th>
            <th className="num">Status</th>
            <th className="num">Duration</th>
            <th>Error or response</th>
          </tr>
        </thead>
        <tbody>
          {d.attempts.map((a, i) => (
            <tr key={a.attempted_at}>
              <td>{i + 1}</td>
              <td>{dateTime(a.attempted_at)}</td>
              <td className="num">{a.status_code ?? '—'}</td>
              <td className="num">{a.duration_ms === null ? '—' : duration(a.duration_ms)}</td>
              <td className="mono clip">{a.error ?? a.response_snippet ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {/* The exact bytes that were signed: re-parsing would round large cent amounts. */}
      <pre className="code-view">{d.request.body}</pre>
      {d.status === 'delivered' ? null : (
        <div>
          <Button icon="refresh-cw" busy={busy} onClick={onRedeliver}>
            Redeliver now
          </Button>
        </div>
      )}
    </div>
  );
}

function duration(ms: number): string {
  return ms < 1000 ? `${String(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

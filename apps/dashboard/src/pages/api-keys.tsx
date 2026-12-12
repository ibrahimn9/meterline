import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { Confirm, Dialog } from '../components/overlay.tsx';
import { OneTimeSecret } from '../components/secret.tsx';
import {
  Button,
  Empty,
  ErrorBanner,
  Field,
  PageHeader,
  SkeletonRows,
  Status,
  fieldError,
} from '../components/ui.tsx';
import { get, post } from '../lib/api.ts';
import { ago, date, until } from '../lib/format.ts';
import { useNow } from '../lib/now.ts';
import type { ApiKey, ApiKeyPage, CreatedApiKey, RotatedApiKey } from '../lib/types.ts';

const KEYS = ['api-keys'] as const;

/** S9: keys of the tenant, newest first; the full key is shown once, after create or rotate. */
export function ApiKeysPage() {
  const list = useQuery({
    queryKey: KEYS,
    queryFn: ({ signal }) => get<ApiKeyPage>('/v1/api-keys', signal),
  });
  const [creating, setCreating] = useState(false);
  const [rotating, setRotating] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const rows = list.data?.data ?? [];
  return (
    <>
      <PageHeader
        title="API keys"
        lede="Ingest keys send events; admin keys manage customers, plans and invoices."
        actions={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => {
              setCreating(true);
            }}
          >
            Create key
          </Button>
        }
      />
      {list.isError ? <ErrorBanner error={list.error} onRetry={() => void list.refetch()} /> : null}
      <div className="card">
        <table className="lines">
          <thead>
            <tr>
              <th>Name</th>
              <th>Scope</th>
              <th>Key</th>
              <th>Status</th>
              <th>Last used</th>
              <th className="num">Created</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.isPending ? (
              <SkeletonRows columns={7} />
            ) : (
              rows.map((k) => (
                <KeyRow
                  key={k.id}
                  apiKey={k}
                  onRotate={() => {
                    setRotating(k);
                  }}
                  onRevoke={() => {
                    setRevoking(k);
                  }}
                />
              ))
            )}
          </tbody>
        </table>
        {list.isSuccess && rows.length === 0 ? (
          <Empty>No API keys yet. Create an ingest key to send your first event.</Empty>
        ) : null}
      </div>
      <CreateKey
        open={creating}
        onClose={() => {
          setCreating(false);
        }}
        onCreated={(key) => {
          setCreating(false);
          setShown(key);
        }}
      />
      <RotateKey
        apiKey={rotating}
        onClose={() => {
          setRotating(null);
        }}
        onRotated={(key) => {
          setRotating(null);
          setShown(key);
        }}
      />
      <RevokeKey
        apiKey={revoking}
        onClose={() => {
          setRevoking(null);
        }}
      />
      <OneTimeSecret
        title="Copy your key now"
        secret={shown}
        onDone={() => {
          setShown(null);
        }}
      >
        You won't be able to see it again. Store it in your secret manager.
      </OneTimeSecret>
    </>
  );
}

function KeyRow({
  apiKey: k,
  onRotate,
  onRevoke,
}: {
  apiKey: ApiKey;
  onRotate: () => void;
  onRevoke: () => void;
}) {
  const now = useNow();
  const live = k.status === 'active' || k.status === 'expiring';
  return (
    <tr>
      <td>{k.name}</td>
      <td>{k.scope}</td>
      <td className="mono">{k.display_prefix}…</td>
      <td>
        <Status
          entity="apiKey"
          status={k.status}
          {...(k.status === 'expiring' && k.expires_at !== null
            ? { suffix: `expires ${until(k.expires_at, now)}` }
            : {})}
        />
      </td>
      <td>
        {k.last_used_at === null ? <span className="meta">Never</span> : ago(k.last_used_at, now)}
      </td>
      <td className="num">{date(k.created_at)}</td>
      <td className="row-actions">
        {live ? (
          <>
            <Button
              variant="ghost"
              icon="refresh-cw"
              disabledReason={
                k.status === 'expiring' ? 'Already rotated: this key is expiring' : null
              }
              onClick={onRotate}
            >
              Rotate
            </Button>
            <Button variant="ghost" onClick={onRevoke}>
              Revoke
            </Button>
          </>
        ) : null}
      </td>
    </tr>
  );
}

function CreateKey({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (key: string) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'ingest' | 'admin'>('ingest');
  const create = useMutation({
    mutationFn: () => post<CreatedApiKey>('/v1/api-keys', { name: name.trim(), scope }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: KEYS });
      setName('');
      create.reset();
      onCreated(created.key);
    },
  });
  return (
    <Dialog
      open={open}
      title="Create API key"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="create-key" busy={create.isPending}>
            Create key
          </Button>
        </>
      }
    >
      <form
        id="create-key"
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field
          label="Name"
          id="key-name"
          help="Where the key is used, such as “Production ingest”."
          error={fieldError(create.error, '/name')}
        >
          <input
            id="key-name"
            required
            maxLength={100}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        <fieldset className="choices">
          <legend>Scope</legend>
          <label>
            <input
              type="radio"
              name="scope"
              checked={scope === 'ingest'}
              onChange={() => {
                setScope('ingest');
              }}
            />{' '}
            Ingest: send usage events only
          </label>
          <label>
            <input
              type="radio"
              name="scope"
              checked={scope === 'admin'}
              onChange={() => {
                setScope('admin');
              }}
            />{' '}
            Admin: the whole management API
          </label>
        </fieldset>
        {create.isError && fieldError(create.error, '/name') === null ? (
          <ErrorBanner error={create.error} />
        ) : null}
      </form>
    </Dialog>
  );
}

/** FR-TEN-05: the old key keeps working for the chosen overlap, 1 hour to 7 days. */
function RotateKey({
  apiKey,
  onClose,
  onRotated,
}: {
  apiKey: ApiKey | null;
  onClose: () => void;
  onRotated: (key: string) => void;
}) {
  const queryClient = useQueryClient();
  const [hours, setHours] = useState('24');
  const overlap = Number(hours);
  const valid = Number.isInteger(overlap) && overlap >= 1 && overlap <= 168;
  const rotate = useMutation({
    mutationFn: (id: string) =>
      post<RotatedApiKey>(`/v1/api-keys/${id}/rotate`, { overlap_hours: overlap }),
    onSuccess: (rotated) => {
      void queryClient.invalidateQueries({ queryKey: KEYS });
      rotate.reset();
      onRotated(rotated.key.key);
    },
  });
  return (
    <Dialog
      open={apiKey !== null}
      title={`Rotate “${apiKey?.name ?? ''}”`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="rotate-key"
            busy={rotate.isPending}
            disabledReason={valid ? null : 'Choose 1 to 168 hours'}
          >
            Rotate key
          </Button>
        </>
      }
    >
      <form
        id="rotate-key"
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (apiKey !== null && valid) rotate.mutate(apiKey.id);
        }}
      >
        <p>
          A new key replaces this one. Both work during the overlap, so you can deploy the new key
          before the old one stops.
        </p>
        <Field
          label="Overlap (hours)"
          id="overlap"
          help="1 hour to 7 days (168 hours)."
          error={valid ? fieldError(rotate.error, '/overlap_hours') : 'Choose 1 to 168 hours'}
        >
          <input
            id="overlap"
            type="number"
            min={1}
            max={168}
            step={1}
            inputMode="numeric"
            value={hours}
            onChange={(e) => {
              setHours(e.target.value);
            }}
          />
        </Field>
        {rotate.isError && fieldError(rotate.error, '/overlap_hours') === null ? (
          <ErrorBanner error={rotate.error} />
        ) : null}
      </form>
    </Dialog>
  );
}

function RevokeKey({ apiKey, onClose }: { apiKey: ApiKey | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const revoke = useMutation({
    mutationFn: (id: string) => post<ApiKey>(`/v1/api-keys/${id}/revoke`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: KEYS });
      revoke.reset();
      onClose();
    },
  });
  return (
    <Confirm
      open={apiKey !== null}
      title={`Revoke “${apiKey?.name ?? ''}”?`}
      action="Revoke key"
      busy={revoke.isPending}
      onClose={onClose}
      onConfirm={() => {
        if (apiKey !== null) revoke.mutate(apiKey.id);
      }}
    >
      <p>
        Requests with <code>{apiKey?.display_prefix}…</code> are refused everywhere within 10
        seconds. This cannot be undone.
      </p>
      {revoke.isError ? <ErrorBanner error={revoke.error} /> : null}
    </Confirm>
  );
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';

import { Dialog } from '../components/overlay.tsx';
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
import { get, post, qs } from '../lib/api.ts';
import { PUBLIC_API_URL } from '../lib/config.ts';
import { date } from '../lib/format.ts';
import type { Customer, CustomerPage } from '../lib/types.ts';

export function CustomersPage() {
  const search = useSearch({ from: '/app/customers' });
  const navigate = useNavigate({ from: '/customers' });
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState(search.q ?? '');
  const searchBox = useRef<HTMLInputElement>(null);
  const list = useQuery({
    queryKey: ['customers', search],
    queryFn: ({ signal }) =>
      get<CustomerPage>(
        `/v1/customers${qs({ q: search.q, status: search.status ?? 'active', cursor: search.cursor })}`,
        signal,
      ),
  });

  // Debounced search into the URL, so the filtered view can be shared (UI/UX 3 §3).
  useEffect(() => {
    const timer = setTimeout(() => {
      if ((search.q ?? '') !== draft.trim()) {
        void navigate({
          search: (s) => ({ ...s, q: draft.trim() || undefined, cursor: undefined }),
        });
      }
    }, 250);
    return () => {
      clearTimeout(timer);
    };
  }, [draft, search.q, navigate]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.target instanceof HTMLElement &&
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)
      )
        return;
      if (event.key === '/') {
        event.preventDefault();
        searchBox.current?.focus();
      }
      if (event.key === 'c') setCreating(true);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const rows = list.data?.data ?? [];
  return (
    <>
      <PageHeader
        title="Customers"
        lede="Who you bill, and the plan each one is on."
        actions={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => {
              setCreating(true);
            }}
          >
            Create customer
          </Button>
        }
      />
      <div className="toolbar">
        <input
          ref={searchBox}
          className="input grow"
          type="search"
          placeholder="Search name, email or external ID…  /"
          aria-label="Search customers"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
        />
        <label className="inline-select">
          Status
          <select
            value={search.status ?? 'active'}
            onChange={(e) =>
              void navigate({
                search: (s) => ({
                  ...s,
                  status: e.target.value === 'archived' ? 'archived' : undefined,
                  cursor: undefined,
                }),
              })
            }
          >
            <option value="active">Active</option>
            <option value="archived">Archived</option>
          </select>
        </label>
      </div>
      {list.isError ? <ErrorBanner error={list.error} onRetry={() => void list.refetch()} /> : null}
      <div className="card">
        <table className="lines">
          <thead>
            <tr>
              <th>Customer</th>
              <th>External ID</th>
              <th>Plan</th>
              <th>Status</th>
              <th>Card</th>
              <th className="num">Created</th>
            </tr>
          </thead>
          <tbody>
            {list.isPending ? (
              <SkeletonRows columns={6} />
            ) : (
              rows.map((c) => <CustomerRow key={c.id} customer={c} />)
            )}
          </tbody>
        </table>
        {list.isSuccess && rows.length === 0 ? (
          search.q === undefined ? (
            <Empty
              command={`curl -X POST ${PUBLIC_API_URL}/v1/customers \\\n  -H "Authorization: Bearer $METERLINE_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"external_id":"test-customer","name":"Test customer"}'`}
            >
              No customers yet. Create one here or with <code>POST /v1/customers</code>.
            </Empty>
          ) : (
            <Empty>No customer matches “{search.q}”.</Empty>
          )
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
      <CreateCustomer
        open={creating}
        onClose={() => {
          setCreating(false);
        }}
      />
    </>
  );
}

function CustomerRow({ customer: c }: { customer: Customer }) {
  return (
    <tr className="row-link">
      <td>
        <Link
          to="/customers/$customerId"
          params={{ customerId: c.id }}
          search={{ tab: undefined, api: undefined }}
        >
          {c.name ?? (c.pii_erased_at === null ? c.external_id : 'Erased customer')}
        </Link>
      </td>
      <td>
        <CopyId value={c.external_id} full />
      </td>
      <td>
        {c.subscription === null ? (
          <span className="meta">Not subscribed</span>
        ) : (
          `${c.subscription.plan.name} v${String(c.subscription.plan.version)}`
        )}
      </td>
      <td>
        <Status entity="customer" status={c.status} />
      </td>
      <td>{c.has_payment_method ? 'Saved' : <span className="meta">None</span>}</td>
      <td className="num">{date(c.created_at)}</td>
    </tr>
  );
}

function CreateCustomer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [externalId, setExternalId] = useState('test-customer');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const create = useMutation({
    mutationFn: () =>
      post<Customer>('/v1/customers', {
        external_id: externalId.trim(),
        ...(name.trim() === '' ? {} : { name: name.trim() }),
        ...(email.trim() === '' ? {} : { email: email.trim() }),
      }),
    onSuccess: (customer) => {
      void queryClient.invalidateQueries({ queryKey: ['customers'] });
      onClose();
      void navigate({
        to: '/customers/$customerId',
        params: { customerId: customer.id },
        search: { tab: undefined, api: undefined },
      });
    },
  });
  return (
    <Dialog
      open={open}
      title="Create customer"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="create-customer" busy={create.isPending}>
            Create customer
          </Button>
        </>
      }
    >
      <form
        id="create-customer"
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field
          label="External ID"
          id="external-id"
          help="Your own id for this customer; events name it as customer_external_id."
          error={fieldError(create.error, '/external_id')}
        >
          <input
            id="external-id"
            className="mono-input"
            required
            value={externalId}
            onChange={(e) => {
              setExternalId(e.target.value);
            }}
          />
        </Field>
        <Field label="Name" id="customer-name" error={fieldError(create.error, '/name')}>
          <input
            id="customer-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        <Field label="Billing email" id="customer-email" error={fieldError(create.error, '/email')}>
          <input
            id="customer-email"
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
        </Field>
        {create.isError &&
        create.error instanceof Error &&
        fieldError(create.error, '/external_id') === null ? (
          <ErrorBanner error={create.error} />
        ) : null}
      </form>
    </Dialog>
  );
}

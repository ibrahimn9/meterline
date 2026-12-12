import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { Icon } from '../components/icon.tsx';
import { useToast } from '../components/overlay.tsx';
import { Button, CodeBlock, ErrorBanner, PageHeader } from '../components/ui.tsx';
import { get, post } from '../lib/api.ts';
import { PUBLIC_API_URL } from '../lib/config.ts';
import { useSession } from '../lib/session.ts';
import type {
  ApiKeyPage,
  CustomerPage,
  IngestionStats,
  InvoicePage,
  MetricPage,
  PlanPage,
} from '../lib/types.ts';

type State = 'done' | 'current' | 'todo';

/**
 * S10: seven steps from sign-up to a real invoice (NFR-DX-01). Each step is done when the data
 * says so, not when a box is ticked, so the page is right however the work was done (UI, API).
 */
export function GetStartedPage() {
  const session = useSession();
  const keys = useQuery({
    queryKey: ['api-keys'],
    queryFn: ({ signal }) => get<ApiKeyPage>('/v1/api-keys', signal),
  });
  const customers = useQuery({
    queryKey: ['customers', 'get-started'],
    queryFn: ({ signal }) => get<CustomerPage>('/v1/customers?limit=100', signal),
  });
  const metrics = useQuery({
    queryKey: ['metrics'],
    queryFn: ({ signal }) => get<MetricPage>('/v1/metrics?limit=200', signal),
  });
  const plans = useQuery({
    queryKey: ['plans'],
    queryFn: ({ signal }) => get<PlanPage>('/v1/plans?limit=200', signal),
  });
  const invoices = useQuery({
    queryKey: ['invoices', 'get-started'],
    queryFn: ({ signal }) => get<InvoicePage>('/v1/invoices?limit=1', signal),
  });

  const ingestKey = keys.data?.data.find(
    (k) => k.scope === 'ingest' && (k.status === 'active' || k.status === 'expiring'),
  );
  const customer = customers.data?.data[0];
  const subscribed = customers.data?.data.find((c) => c.subscription !== null);
  const ready = ingestKey !== undefined && customer !== undefined;
  const stats = useQuery({
    queryKey: ['ingestion-stats', '7d'],
    queryFn: ({ signal }) => get<IngestionStats>('/v1/ingestion/stats?range=7d', signal),
    // "Waiting for the event… (checks every 2 s)" once there is a key and a customer to send with.
    refetchInterval: (query) =>
      ready && (query.state.data?.totals.accepted ?? 0) === 0 ? 2000 : false,
  });
  const queries = [keys, customers, metrics, plans, invoices, stats];
  const failed = queries.find((q) => q.isError);

  const done = [
    ingestKey !== undefined,
    customer !== undefined,
    (stats.data?.totals.accepted ?? 0) > 0,
    (metrics.data?.data.length ?? 0) > 0,
    (plans.data?.data.length ?? 0) > 0,
    subscribed !== undefined,
    (invoices.data?.data.length ?? 0) > 0,
  ];
  const current = done.indexOf(false);
  const state = (i: number): State =>
    done[i] === true ? 'done' : i === current ? 'current' : 'todo';
  const externalId = customer?.external_id ?? 'test-customer';

  return (
    <>
      <PageHeader
        title="Get started"
        lede="About 10 minutes from an empty workspace to a real invoice."
      />
      {failed?.error ? (
        <ErrorBanner
          error={failed.error}
          onRetry={() => {
            for (const q of queries) void q.refetch();
          }}
        />
      ) : null}
      <ol className="steps card pad">
        <Step
          n={1}
          state={state(0)}
          title="Create an API key"
          result={
            ingestKey === undefined ? null : (
              <span className="mono">{ingestKey.display_prefix}…</span>
            )
          }
        >
          <p>
            An ingest key sends usage events. <Link to="/developers/api-keys">Create one</Link> and
            store it; it is shown once.
          </p>
        </Step>
        <Step
          n={2}
          state={state(1)}
          title="Create a test customer"
          result={
            customer === undefined ? null : <span className="mono">{customer.external_id}</span>
          }
        >
          <p>
            <Link to="/customers" search={{}}>
              Create a customer
            </Link>{' '}
            with the external ID <code>test-customer</code>.
          </p>
        </Step>
        <Step n={3} state={state(2)} title="Send your first event">
          <CodeBlock
            code={`curl ${PUBLIC_API_URL}/v1/events \\\n  -H "Authorization: Bearer $METERLINE_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"transaction_id":"first-1","customer_external_id":"${externalId}","code":"api_calls","properties":{}}'`}
          />
          <p className="meta">
            {ready ? (
              <>
                <span className="spinner" aria-hidden="true" /> Waiting for the event… (checks every
                2 s)
              </>
            ) : (
              'Needs a key and a customer first.'
            )}
          </p>
        </Step>
        <Step n={4} state={state(3)} title="Create a metric from it">
          <p>
            <Link to="/metrics/new" search={{ code: 'api_calls', from: undefined }}>
              Create a metric
            </Link>{' '}
            that counts <code>api_calls</code> events; the preview runs it over the events you sent.
          </p>
        </Step>
        <Step n={5} state={state(4)} title="Create a plan">
          <p>
            <Link to="/plans/new" search={{ from: undefined }}>
              Create a plan
            </Link>{' '}
            that prices the metric; the preview shows what a quantity would cost.
          </p>
        </Step>
        <Step n={6} state={state(5)} title="Subscribe the customer">
          <p>
            {customer === undefined ? (
              'Open the customer'
            ) : (
              <Link
                to="/customers/$customerId"
                params={{ customerId: customer.id }}
                search={{ tab: undefined, api: undefined }}
              >
                Open {customer.external_id}
              </Link>
            )}{' '}
            and subscribe it to the plan.
          </p>
        </Step>
        <Step
          n={7}
          state={state(6)}
          title="Close the period now (test mode) and see a real invoice"
        >
          {subscribed?.subscription && session.data?.test_mode === true ? (
            <CloseNow subscriptionId={subscribed.subscription.id} />
          ) : (
            <p className="meta">
              {session.data?.test_mode === false
                ? 'Only in test mode.'
                : 'Needs a subscribed customer first.'}
            </p>
          )}
          {invoices.data?.data[0] === undefined ? null : (
            <p>
              <Link
                to="/invoices/$invoiceId"
                params={{ invoiceId: invoices.data.data[0].id }}
                search={{}}
              >
                Open the invoice
              </Link>
            </p>
          )}
        </Step>
      </ol>
    </>
  );
}

function Step({
  n,
  state,
  title,
  result,
  children,
}: {
  n: number;
  state: State;
  title: string;
  result?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className={`step ${state}`} aria-current={state === 'current' ? 'step' : undefined}>
      <span className="step-mark" aria-hidden="true">
        {state === 'done' ? (
          <Icon name="circle-check" />
        ) : state === 'current' ? (
          <Icon name="circle-dashed" />
        ) : (
          String(n)
        )}
      </span>
      <div className="step-body">
        <div className="step-title">
          <h2 className="h3">
            {n}. {title}
            <span className="sr-only">
              {state === 'done' ? ' (done)' : state === 'current' ? ' (next)' : ''}
            </span>
          </h2>
          {result}
        </div>
        {state === 'current' ? children : null}
      </div>
    </li>
  );
}

function CloseNow({ subscriptionId }: { subscriptionId: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const close = useMutation({
    mutationFn: () => post<unknown>(`/v1/subscriptions/${subscriptionId}/close-period-now`),
    onSuccess: () => {
      toast('Period closed; the invoice appears when the close job finishes.');
      // The close job runs in the worker; look again shortly rather than poll forever.
      setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['invoices'] });
      }, 3000);
      void queryClient.invalidateQueries({ queryKey: ['invoices'] });
    },
  });
  return (
    <div className="stack">
      <p>
        Ends the current period now and runs the close: usage is priced and a real invoice is
        issued, charged with a Stripe test card if the customer has one.
      </p>
      <div>
        <Button
          variant="primary"
          icon="rotate-ccw"
          busy={close.isPending}
          onClick={() => {
            close.mutate();
          }}
        >
          Close period now
        </Button>
      </div>
      {close.isError ? <ErrorBanner error={close.error} /> : null}
    </div>
  );
}

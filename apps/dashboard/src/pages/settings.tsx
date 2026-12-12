import { PageHeader, CopyId, ErrorBanner, TestBadge } from '../components/ui.tsx';
import { dateTime } from '../lib/format.ts';
import { useSession } from '../lib/session.ts';

/**
 * Workspace settings, read-only in v1: the values come from GET /v1/auth/session. Changing them
 * and inviting teammates (FR-TEN-06) are deferred; the theme toggle sits in the sidebar.
 */
export function SettingsPage() {
  const session = useSession();
  if (session.isError)
    return (
      <>
        <PageHeader title="Settings" />
        <ErrorBanner error={session.error} onRetry={() => void session.refetch()} />
      </>
    );
  const s = session.data;
  if (s === undefined || s === null) return <PageHeader title="Settings" lede="Loading…" />;
  return (
    <>
      <PageHeader title="Settings" lede="Your workspace and how it bills." />
      <section className="card pad">
        <dl className="facts">
          <dt>Workspace</dt>
          <dd>{s.tenant.name}</dd>
          <dt>Workspace ID</dt>
          <dd>
            <CopyId value={s.tenant.id} full />
          </dd>
          <dt>Invoice numbers</dt>
          <dd>
            <span className="mono">
              {s.tenant.invoice_prefix}-{s.tenant.created_at.slice(0, 4)}-000001
            </span>{' '}
            <span className="meta">gapless, per year</span>
          </dd>
          <dt>Grace period</dt>
          <dd>
            {s.tenant.grace_hours} h after a period ends, late events still count; later ones become
            adjustments
          </dd>
          <dt>Created</dt>
          <dd>{dateTime(s.tenant.created_at)}</dd>
          <dt>Payments</dt>
          <dd>
            {s.test_mode ? (
              <>
                <TestBadge /> Stripe test mode: no real money moves
              </>
            ) : (
              'Stripe'
            )}
          </dd>
        </dl>
      </section>
      <section className="card pad">
        <h2 className="h3">You</h2>
        <dl className="facts">
          <dt>Email</dt>
          <dd>{s.user.email}</dd>
          <dt>Session ends</dt>
          <dd>{dateTime(s.expires_at)}</dd>
        </dl>
      </section>
    </>
  );
}

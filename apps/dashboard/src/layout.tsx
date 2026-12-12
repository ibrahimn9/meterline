import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';

import { Icon } from './components/icon.tsx';
import type { IconName } from './components/icon.tsx';
import { Button, ErrorBanner, TestBadge } from './components/ui.tsx';
import { get, post, qs, setCsrfToken } from './lib/api.ts';
import { SESSION_KEY, useSession } from './lib/session.ts';
import { saveTheme, storedTheme } from './lib/theme.ts';
import type { Theme } from './lib/theme.ts';
import type { CustomerPage } from './lib/types.ts';

import markUrl from '@ui-assets/logo/meterline-mark.svg';
import markInverseUrl from '@ui-assets/logo/meterline-mark-inverse.svg';

export function RootLayout() {
  return <Outlet />;
}

export function NotFound() {
  return (
    <main className="page narrow">
      <h1>Page not found</h1>
      <p className="sub">
        This address does not match any page. <Link to="/">Go to the overview</Link>.
      </p>
    </main>
  );
}

interface NavItem {
  to:
    | '/'
    | '/get-started'
    | '/customers'
    | '/invoices'
    | '/plans'
    | '/metrics'
    | '/events'
    | '/developers/api-keys'
    | '/developers/webhooks'
    | '/audit-log'
    | '/settings';
  label: string;
  icon: IconName;
}

/** Grouped by job: money, catalog, data, developers (UI/UX 3 §2). Labels are nouns. */
const NAV: readonly { group: string | null; items: readonly NavItem[] }[] = [
  {
    group: null,
    items: [
      { to: '/', label: 'Overview', icon: 'layout-dashboard' },
      { to: '/get-started', label: 'Get started', icon: 'circle-check' },
      { to: '/customers', label: 'Customers', icon: 'users' },
      { to: '/invoices', label: 'Invoices', icon: 'receipt' },
    ],
  },
  {
    group: 'Catalog',
    items: [
      { to: '/plans', label: 'Plans', icon: 'layers' },
      { to: '/metrics', label: 'Metrics', icon: 'gauge' },
    ],
  },
  { group: 'Data', items: [{ to: '/events', label: 'Events', icon: 'activity' }] },
  {
    group: 'Developers',
    items: [
      { to: '/developers/api-keys', label: 'API keys', icon: 'key-round' },
      { to: '/developers/webhooks', label: 'Webhooks', icon: 'webhook' },
    ],
  },
  {
    group: '',
    items: [
      { to: '/audit-log', label: 'Audit log', icon: 'scroll-text' },
      { to: '/settings', label: 'Settings', icon: 'settings' },
    ],
  },
];

/** `g` then a letter jumps to a section (UI/UX 4: `g o` overview). */
const JUMPS: Readonly<Record<string, NavItem['to']>> = {
  o: '/',
  c: '/customers',
  i: '/invoices',
  p: '/plans',
  m: '/metrics',
  e: '/events',
  k: '/developers/api-keys',
  w: '/developers/webhooks',
  a: '/audit-log',
  s: '/settings',
};

function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  );
}

export function AppLayout() {
  const session = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [theme, setTheme] = useState<Theme>(storedTheme);
  const [palette, setPalette] = useState(false);

  useEffect(() => {
    let pendingG = false;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPalette(true);
        return;
      }
      if (isTyping(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
      if (pendingG) {
        pendingG = false;
        const to = JUMPS[event.key];
        if (to !== undefined) void navigate({ to });
        return;
      }
      if (event.key === 'g') pendingG = true;
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [navigate]);

  if (session.isPending) return <div className="boot" aria-busy="true" />;
  if (session.isError) {
    return (
      <main className="page narrow">
        <ErrorBanner error={session.error} onRetry={() => void session.refetch()} />
      </main>
    );
  }
  if (session.data === null) return <Navigate to="/login" search={{ next: location.href }} />;
  const me = session.data;

  return (
    <div className="app">
      <nav className="side" aria-label="Main">
        <div className="brand">
          <img className="mark light-only" src={markUrl} alt="" />
          <img className="mark dark-only" src={markInverseUrl} alt="" />
          <b>meterline</b>
          {me.test_mode ? <TestBadge /> : null}
        </div>
        <button
          type="button"
          className="search"
          onClick={() => {
            setPalette(true);
          }}
        >
          <Icon name="search" />
          Search…
          <kbd>⌘K</kbd>
        </button>
        {NAV.map((section, index) => (
          <div key={section.group ?? index} className="nav-group">
            {section.group === null ? null : section.group === '' ? (
              <hr className="nav-rule" />
            ) : (
              <div className="group">{section.group}</div>
            )}
            {section.items.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                className="nav"
                title={item.label}
                activeProps={{ className: 'nav on', 'aria-current': 'page' }}
                activeOptions={{ exact: item.to === '/' }}
              >
                <Icon name={item.icon} />
                {item.label}
              </Link>
            ))}
          </div>
        ))}
        <div className="account">
          <span className="account-email" title={me.user.email}>
            {me.user.email}
          </span>
          <button
            type="button"
            className="icon-btn"
            aria-label={theme === 'dark' ? 'Use light theme' : 'Use dark theme'}
            title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
            onClick={() => {
              const next = theme === 'dark' ? 'light' : 'dark';
              saveTheme(next);
              setTheme(next);
            }}
          >
            <Icon name="eye" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Sign out"
            title="Sign out"
            onClick={() => {
              void post('/v1/auth/logout').finally(() => {
                setCsrfToken(null);
                queryClient.clear();
                queryClient.setQueryData(SESSION_KEY, null);
                void navigate({ to: '/login', search: { next: undefined } });
              });
            }}
          >
            <Icon name="log-out" />
          </button>
        </div>
      </nav>
      <main className="page" id="main">
        <Outlet />
      </main>
      {palette ? (
        <CommandPalette
          onClose={() => {
            setPalette(false);
          }}
        />
      ) : null}
    </div>
  );
}

/** A transaction id as clients send them: no spaces, no `ext:`; routed to the event lookup. */
const TXN = /^[A-Za-z0-9][A-Za-z0-9_\-:.]{5,}$/;

interface PaletteItem {
  key: string;
  group: 'Customers' | 'Events' | 'Actions';
  label: string;
  go: () => void;
}

/**
 * ⌘K (UI/UX 5): customers by name, email or external id; a transaction id goes to the event
 * lookup; and actions. Invoices are reached from the customer or the invoice list: the API has
 * no search by invoice number (as built, UI/UX deviation noted in planning/progress.md).
 */
function CommandPalette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const term = q.trim();
  const customers = useQuery({
    queryKey: ['palette', term],
    queryFn: ({ signal }) => get<CustomerPage>(`/v1/customers${qs({ q: term, limit: 6 })}`, signal),
    enabled: term.length >= 2,
  });

  useEffect(() => {
    input.current?.focus();
  }, []);

  const close = (go?: () => void) => {
    onClose();
    go?.();
  };
  const items: PaletteItem[] = [
    ...(customers.data?.data ?? []).map((c) => ({
      key: `c-${c.id}`,
      group: 'Customers' as const,
      label: `${c.name ?? c.external_id} · ${c.external_id}`,
      go: () => void navigate({ to: '/customers/$customerId', params: { customerId: c.id } }),
    })),
    ...(TXN.test(term) && !term.includes(' ')
      ? [
          {
            key: 'txn',
            group: 'Events' as const,
            label: `Look up event ${term}`,
            go: () => void navigate({ to: '/events', search: { txn: term } }),
          },
        ]
      : []),
    ...[
      { label: 'Create plan', go: () => void navigate({ to: '/plans/new' }) },
      { label: 'Create metric', go: () => void navigate({ to: '/metrics/new' }) },
      { label: 'Create API key', go: () => void navigate({ to: '/developers/api-keys' }) },
      { label: 'Get started checklist', go: () => void navigate({ to: '/get-started' }) },
    ]
      .filter((a) => term === '' || a.label.toLowerCase().includes(term.toLowerCase()))
      .map((a) => ({ key: a.label, group: 'Actions' as const, ...a })),
  ];
  const current = Math.min(active, Math.max(items.length - 1, 0));

  return (
    <div
      className="palette-backdrop"
      onMouseDown={() => {
        close();
      }}
    >
      <div
        className="palette"
        role="dialog"
        aria-label="Search"
        onMouseDown={(event) => {
          event.stopPropagation();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') close();
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActive((current + 1) % Math.max(items.length, 1));
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActive((current - 1 + items.length) % Math.max(items.length, 1));
          }
          if (event.key === 'Enter') {
            const item = items[current];
            if (item !== undefined) close(item.go);
          }
        }}
      >
        <div className="palette-input">
          <Icon name="search" />
          <input
            ref={input}
            value={q}
            placeholder="Customers, transaction ids, actions…"
            aria-label="Search"
            onChange={(event) => {
              setQ(event.target.value);
              setActive(0);
            }}
          />
        </div>
        <ul className="palette-list" role="listbox" aria-label="Results">
          {items.map((item, index) => (
            <li
              key={item.key}
              role="option"
              aria-selected={index === current}
              className={index === current ? 'on' : undefined}
              onMouseEnter={() => {
                setActive(index);
              }}
              onClick={() => {
                close(item.go);
              }}
            >
              <span className="meta">{item.group}</span>
              {item.label}
            </li>
          ))}
          {items.length === 0 ? <li className="meta">No matches.</li> : null}
        </ul>
        <div className="palette-foot meta">
          ↑↓ to move · Enter to open · Esc to close
          <Button
            variant="ghost"
            onClick={() => {
              close();
            }}
          >
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}

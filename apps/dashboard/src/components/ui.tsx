import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { ApiError } from '../lib/api.ts';
import { quantity, shortId } from '../lib/format.ts';
import { statusView } from '../lib/status.ts';
import type { Entity } from '../lib/status.ts';
import { Icon } from './icon.tsx';
import type { IconName } from './icon.tsx';

/** Status badge: icon + label + tint, from the one mapping in lib/status.ts. */
export function Status<E extends Entity>({
  entity,
  status,
  suffix,
}: {
  entity: E;
  status: Parameters<typeof statusView<E>>[1];
  suffix?: string | undefined;
}) {
  const view = statusView(entity, status);
  return (
    <span className={`badge ${view.tone}`}>
      <Icon name={view.icon} size={14} />
      {view.label}
      {suffix === undefined ? null : <span className="badge-suffix"> · {suffix}</span>}
    </span>
  );
}

export function TestBadge() {
  return (
    <span className="badge warning" title="Stripe runs in test mode: no real money moves.">
      TEST
    </span>
  );
}

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export function Button({
  variant = 'secondary',
  icon,
  busy = false,
  disabledReason,
  children,
  type = 'button',
  onClick,
  ...rest
}: {
  variant?: ButtonVariant;
  icon?: IconName;
  busy?: boolean;
  /** Disabled buttons explain why (UI/UX 5, buttons). */
  disabledReason?: string | null;
  children: ReactNode;
  type?: 'button' | 'submit';
  onClick?: () => void;
  'aria-label'?: string;
  form?: string;
}) {
  const disabled = busy || (disabledReason !== undefined && disabledReason !== null);
  return (
    <button
      type={type}
      className={`btn ${variant}`}
      disabled={disabled}
      aria-busy={busy}
      title={disabledReason ?? undefined}
      onClick={onClick}
      {...rest}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : null}
      {!busy && icon !== undefined ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}

/** Mono, middle-truncated; a click copies the full value (UI/UX 5, copyable identifier). */
export function CopyId({
  value,
  full = false,
  iconOnly = false,
}: {
  value: string;
  full?: boolean;
  /** Next to a heading that already shows the value: only the copy icon. */
  iconOnly?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => {
      setCopied(false);
    }, 1500);
    return () => {
      clearTimeout(timer);
    };
  }, [copied]);
  return (
    <button
      type="button"
      className={iconOnly ? 'copy-id icon-only' : 'copy-id'}
      title={`Copy ${value}`}
      aria-label={iconOnly ? `Copy ${value}` : undefined}
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
        });
      }}
    >
      {iconOnly ? null : full ? value : shortId(value)}
      <Icon name="copy" size={14} />
      <span aria-live="polite" className="copied">
        {copied ? 'Copied' : ''}
      </span>
    </button>
  );
}

/** A quantity with grouped digits; the full value on hover. */
export function Qty({ value }: { value: string | null }) {
  if (value === null) return null;
  const q = quantity(value);
  return <span title={q.full}>{q.text}</span>;
}

/** Skeleton rows with the final layout's heights (no spinners for loads). */
export function SkeletonRows({ columns, rows = 5 }: { columns: number; rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, r) => (
        <tr key={r} aria-hidden="true">
          {Array.from({ length: columns }, (_, c) => (
            <td key={c}>
              <span className="skeleton" />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

/** Inline error with the request id and a retry (UI/UX 5, data table: error). */
export function ErrorBanner({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message = error instanceof Error ? error.message : 'Something went wrong.';
  const requestId = error instanceof ApiError ? error.requestId : null;
  const fields = error instanceof ApiError ? error.fields : [];
  return (
    <div className="banner danger" role="alert">
      <Icon name="circle-x" />
      <span>
        {message}
        {requestId === null ? null : <span className="meta"> · request {requestId}</span>}
        {fields.length === 0 ? null : (
          <ul className="field-errors">
            {fields.map((f) => (
              <li key={f.pointer}>
                <code>{f.pointer}</code> {f.message}
              </li>
            ))}
          </ul>
        )}
      </span>
      {onRetry === undefined ? null : (
        <Button variant="ghost" icon="refresh-cw" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** One sentence and the command or action that fills the view; never an illustration. */
export function Empty({ children, command }: { children: ReactNode; command?: string }) {
  return (
    <div className="empty">
      <p>{children}</p>
      {command === undefined ? null : <CodeBlock code={command} />}
    </div>
  );
}

export function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="code">
      <pre>{code}</pre>
      <Button
        variant="ghost"
        icon="copy"
        onClick={() => {
          void navigator.clipboard.writeText(code).then(() => {
            setCopied(true);
          });
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

export function PageHeader({
  title,
  lede,
  actions,
  back,
}: {
  title: ReactNode;
  lede?: ReactNode;
  actions?: ReactNode;
  back?: ReactNode;
}) {
  return (
    <header className="page-head">
      {back === undefined ? null : <div className="crumb">{back}</div>}
      <div className="page-title">
        <h1>{title}</h1>
        {actions === undefined ? null : <div className="actions">{actions}</div>}
      </div>
      {lede === undefined ? null : <p className="sub">{lede}</p>}
    </header>
  );
}

/** Label above, help or error below, linked by aria-describedby (UI/UX 5, form fields). */
export function Field({
  label,
  id,
  help,
  error,
  children,
}: {
  label: string;
  id: string;
  help?: string;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {error !== undefined && error !== null ? (
        <span className="err" id={`${id}-err`}>
          <Icon name="circle-x" size={14} />
          {error}
        </span>
      ) : help === undefined ? null : (
        <span className="help" id={`${id}-help`}>
          {help}
        </span>
      )}
    </div>
  );
}

/** The message of a field's error from Problem Details, by JSON pointer. */
export function fieldError(error: unknown, pointer: string): string | null {
  if (!(error instanceof ApiError)) return null;
  return error.fields.find((f) => f.pointer === pointer)?.message ?? null;
}

/** Previous / Next over cursor pages; the cursors seen so far make Previous possible. */
export function Pager({
  cursor,
  next,
  onChange,
  shown,
}: {
  cursor: string | null;
  next: string | null;
  onChange: (cursor: string | null) => void;
  shown: number;
}) {
  // The cursors before this page; a page reached by a shared link starts with no history.
  const [history, setHistory] = useState<readonly (string | null)[]>([]);
  return (
    <div className="pager">
      <span className="meta">{shown === 0 ? 'No rows' : `${String(shown)} shown`}</span>
      <Button
        variant="ghost"
        disabledReason={history.length === 0 ? 'This is the first page' : null}
        onClick={() => {
          onChange(history.at(-1) ?? null);
          setHistory(history.slice(0, -1));
        }}
      >
        ‹ Previous
      </Button>
      <Button
        variant="ghost"
        disabledReason={next === null ? 'This is the last page' : null}
        onClick={() => {
          setHistory([...history, cursor]);
          onChange(next);
        }}
      >
        Next ›
      </Button>
    </div>
  );
}

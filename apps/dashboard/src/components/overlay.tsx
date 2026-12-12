import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { Button } from './ui.tsx';

/**
 * Dialog on the native <dialog> element: it traps focus, restores it on close and handles Esc
 * (UI/UX 5, dialog). Used only for destructive confirmations, one-time secrets and short forms.
 * `dismissible: false` blocks Esc, for the one-time secret that must be stored first.
 */
export function Dialog({
  open,
  title,
  onClose,
  children,
  footer,
  dismissible = true,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  dismissible?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        if (dismissible) onClose();
      }}
    >
      <h2 id="dialog-title">{title}</h2>
      <div className="dialog-body">{children}</div>
      {footer === undefined ? null : <div className="dialog-foot">{footer}</div>}
    </dialog>
  );
}

/** A confirmation naming the object and the consequence (UI/UX 3 §5, destructive confirms). */
export function Confirm({
  open,
  title,
  action,
  onConfirm,
  onClose,
  busy,
  children,
}: {
  open: boolean;
  title: string;
  action: string;
  onConfirm: () => void;
  onClose: () => void;
  busy: boolean;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" busy={busy} onClick={onConfirm}>
            {action}
          </Button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}

/**
 * Side panel, 480 px from the right; Esc closes; focus moves to its title and back to the
 * trigger on close (UI/UX 5, side panel).
 */
export function SidePanel({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    heading.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      trigger?.focus();
    };
  }, [onClose]);
  return (
    <aside className="side-panel" role="dialog" aria-modal="false" aria-labelledby="panel-title">
      <div className="panel-head">
        <h2 id="panel-title" tabIndex={-1} ref={heading}>
          {title}
        </h2>
        <Button variant="ghost" onClick={onClose} aria-label="Close panel">
          Close
        </Button>
      </div>
      <div className="panel-body">{children}</div>
    </aside>
  );
}

const ToastContext = createContext<(message: string) => void>(() => undefined);

/** Bottom-left, inverse surface, 4 s, one at a time; never the only place an error shows. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    if (message === null) return;
    const timer = setTimeout(() => {
      setMessage(null);
    }, 4000);
    return () => {
      clearTimeout(timer);
    };
  }, [message]);
  const show = useCallback((text: string) => {
    setMessage(text);
  }, []);
  return (
    <ToastContext value={show}>
      {children}
      <div className="toast-region" aria-live="polite">
        {message === null ? null : <div className="toast">{message}</div>}
      </div>
    </ToastContext>
  );
}

export function useToast(): (message: string) => void {
  return useContext(ToastContext);
}

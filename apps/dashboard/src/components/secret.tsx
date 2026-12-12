import { useState } from 'react';
import type { ReactNode } from 'react';

import { Dialog } from './overlay.tsx';
import { Button } from './ui.tsx';

/**
 * The only time a key or signing secret exists in the UI (S9, FR-TEN-03, FR-WHK-03): Esc does
 * not close it, and "I've stored it" is enabled only after Copy.
 */
export function OneTimeSecret({
  title,
  secret,
  onDone,
  children,
}: {
  title: string;
  /** null while closed. */
  secret: string | null;
  onDone: () => void;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog
      open={secret !== null}
      title={title}
      dismissible={false}
      onClose={onDone}
      footer={
        <Button
          variant="primary"
          disabledReason={copied ? null : 'Copy the value first'}
          onClick={() => {
            setCopied(false);
            onDone();
          }}
        >
          I've stored it
        </Button>
      }
    >
      <div className="secret">
        <code>{secret}</code>
        <Button
          icon="copy"
          onClick={() => {
            if (secret === null) return;
            void navigator.clipboard.writeText(secret).then(() => {
              setCopied(true);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p>{children}</p>
    </Dialog>
  );
}

import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Modal } from './Modal';
import { Button } from './Button';

export interface ConfirmOptions {
  title: string;
  /** What happens if the user confirms, in plain words. */
  body: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /** Styles the confirm button as destructive. */
  destructive?: boolean;
}

/**
 * Replacement for window.confirm(). Focus starts on the safe choice (cancel),
 * so a stray Enter never confirms something irreversible.
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel = 'Hætta við',
  destructive,
  onConfirm,
  onCancel,
}: ConfirmOptions & { open: boolean; onConfirm: () => void; onCancel: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      initialFocusRef={cancelRef}
      showCloseButton={false}
      className="max-w-md"
    >
      <div className="text-sm leading-relaxed text-slate-600">{body}</div>
      <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button ref={cancelRef} type="button" variant="secondary" onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button type="button" variant={destructive ? 'danger' : 'primary'} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}

/**
 * Promise-based confirm so a call site reads like the window.confirm() it
 * replaces:
 *
 *   const { confirm, confirmDialog } = useConfirm();
 *   if (!(await confirm({ title, body, confirmLabel }))) return;
 *   ...
 *   return <>{...}{confirmDialog}</>;
 */
export function useConfirm() {
  const [pending, setPending] = useState<
    (ConfirmOptions & { resolve: (ok: boolean) => void }) | null
  >(null);
  // Keep the last options while the dialog is closed so it never flashes empty.
  const last = useRef<ConfirmOptions>({ title: '', body: '', confirmLabel: '' });
  if (pending) last.current = pending;

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setPending((current) => {
          // A second request while one is open cancels the first.
          current?.resolve(false);
          return { ...options, resolve };
        });
      }),
    [],
  );

  const settle = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };

  const confirmDialog = (
    <ConfirmDialog
      {...last.current}
      open={pending !== null}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  );

  return { confirm, confirmDialog };
}

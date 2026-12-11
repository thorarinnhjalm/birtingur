import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import clsx from 'clsx';

/**
 * Modal built on the native <dialog>. The browser supplies what the older
 * hand-rolled overlays in this app lacked: the page behind is inert, focus
 * stays inside, Esc and the mobile back gesture close it, and focus returns
 * to whatever opened it. Don't add role="dialog", aria-modal, a focus trap or
 * an Esc handler on top of this.
 */
export function Modal({
  open,
  onClose,
  title,
  children,
  initialFocusRef,
  showCloseButton = true,
  className,
}: {
  open: boolean;
  /** Called for every way of closing: Esc, back gesture, click outside, close button. */
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  /** Element to focus on open. Defaults to the browser's choice (first focusable). */
  initialFocusRef?: RefObject<HTMLElement | null>;
  showCloseButton?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Where the pointer went down, for the click-outside fallback below.
  const pressedOutside = useRef(false);
  // Browsers fire `close` as a queued task, after dialog.close() returns. When
  // the parent closes us and reopens in the same tick (two confirms in a row),
  // that late event would otherwise look like the user dismissing the new one.
  const ignoreNextClose = useRef(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      initialFocusRef?.current?.focus();
    } else if (!open && dialog.open) {
      ignoreNextClose.current = true;
      dialog.close();
    }
  }, [open, initialFocusRef]);

  // `closedby="any"` (click outside closes) is not in every browser yet. Where
  // it is missing, Esc still works natively and these two handlers add the
  // click-outside part. Both the press and the release must land outside, so a
  // text selection that ends on the backdrop does not dismiss the dialog.
  const needsLightDismissFallback =
    typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype);
  const isOutside = (e: React.PointerEvent<HTMLDialogElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={() => {
        if (ignoreNextClose.current) {
          ignoreNextClose.current = false;
          return;
        }
        if (open) onClose();
      }}
      onPointerDown={
        needsLightDismissFallback
          ? (e) => {
              pressedOutside.current = e.button === 0 && isOutside(e);
            }
          : undefined
      }
      onPointerUp={
        needsLightDismissFallback
          ? (e) => {
              if (pressedOutside.current && isOutside(e)) e.currentTarget.close();
              pressedOutside.current = false;
            }
          : undefined
      }
      className={clsx(
        'app-modal m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-slate-100 bg-white p-6 text-slate-800 shadow-2xl backdrop:bg-slate-900/60 backdrop:backdrop-blur-md',
        className,
      )}
    >
      {open && (
        <>
          <div className="mb-4 flex items-start justify-between gap-4">
            <h1 id={titleId} className="m-0 text-lg font-bold leading-tight text-slate-900">
              {title}
            </h1>
            {showCloseButton && (
              <button
                type="button"
                onClick={() => ref.current?.close()}
                aria-label="Loka glugga"
                className="-mr-1.5 -mt-1.5 flex min-h-8 min-w-8 cursor-pointer items-center justify-center rounded-lg border-none bg-transparent text-slate-400 transition-colors hover:bg-slate-50 hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <span className="material-symbols-outlined" aria-hidden="true">
                  close
                </span>
              </button>
            )}
          </div>
          {children}
        </>
      )}
    </dialog>
  );
}

import type { ReactNode } from 'react';
import clsx from 'clsx';

/**
 * Message shown in the page next to the thing it is about, instead of a
 * browser alert(). role="alert" makes screen readers announce it when it
 * appears; it stays on screen until dismissed, so nobody has to read it in a
 * hurry.
 */
export function InlineAlert({
  children,
  onDismiss,
  className,
}: {
  children: ReactNode;
  onDismiss?: () => void;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={clsx(
        'flex items-start gap-3 rounded-lg border border-error/25 bg-error-container/50 px-4 py-3 text-sm text-on-error-container',
        className,
      )}
    >
      <span className="material-symbols-outlined shrink-0 text-[20px]" aria-hidden="true">
        error
      </span>
      <div className="min-w-0 flex-1 leading-relaxed">{children}</div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Loka skilaboðum"
          className="-mr-1 flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center rounded border-none bg-transparent text-on-error-container/70 hover:text-on-error-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error"
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            close
          </span>
        </button>
      )}
    </div>
  );
}

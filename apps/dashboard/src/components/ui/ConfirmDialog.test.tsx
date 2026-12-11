import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useConfirm } from './ConfirmDialog';
import { InlineAlert } from './InlineAlert';
import { installDialogPolyfill } from '@/test/dialog';

beforeAll(installDialogPolyfill);
afterEach(cleanup);

function Harness({ onResult }: { onResult: (ok: boolean) => void }) {
  const { confirm, confirmDialog } = useConfirm();
  return (
    <>
      <button
        type="button"
        onClick={async () =>
          onResult(
            await confirm({
              title: 'Afturkalla API lykil?',
              body: 'Þetta er óafturkræft.',
              confirmLabel: 'Afturkalla lykil',
              destructive: true,
            }),
          )
        }
      >
        opna
      </button>
      {confirmDialog}
    </>
  );
}

describe('useConfirm', () => {
  it('shows nothing until asked, then a named dialog with focus on the safe choice', async () => {
    render(<Harness onResult={() => {}} />);
    const dialog = document.querySelector('dialog')!;
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(screen.queryByText('Afturkalla lykil')).toBeNull();

    fireEvent.click(screen.getByText('opna'));

    expect(dialog.hasAttribute('open')).toBe(true);
    // Named by its visible title, so a screen reader announces what is being asked.
    const titleId = dialog.getAttribute('aria-labelledby')!;
    expect(document.getElementById(titleId)?.textContent).toBe('Afturkalla API lykil?');
    // A stray Enter must cancel, never confirm, an irreversible action.
    expect(document.activeElement?.textContent).toBe('Hætta við');
  });

  it('resolves true only when the confirm button is pressed', async () => {
    const onResult = vi.fn();
    render(<Harness onResult={onResult} />);
    fireEvent.click(screen.getByText('opna'));
    await act(async () => {
      fireEvent.click(screen.getByText('Afturkalla lykil'));
    });
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(true);
    expect(document.querySelector('dialog')!.hasAttribute('open')).toBe(false);
  });

  it('resolves false on the cancel button', async () => {
    const onResult = vi.fn();
    render(<Harness onResult={onResult} />);
    fireEvent.click(screen.getByText('opna'));
    await act(async () => {
      fireEvent.click(screen.getByText('Hætta við'));
    });
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(false);
  });

  it('resolves false when the browser closes the dialog (Esc, back gesture, click outside)', async () => {
    const onResult = vi.fn();
    render(<Harness onResult={onResult} />);
    fireEvent.click(screen.getByText('opna'));
    await act(async () => {
      // What the browser does for Esc: closes the dialog and fires `close`.
      document.querySelector('dialog')!.close();
    });
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(false);
  });

  it('can be asked again after an answer', async () => {
    const onResult = vi.fn();
    render(<Harness onResult={onResult} />);
    fireEvent.click(screen.getByText('opna'));
    await act(async () => {
      fireEvent.click(screen.getByText('Hætta við'));
    });
    fireEvent.click(screen.getByText('opna'));
    await act(async () => {
      fireEvent.click(screen.getByText('Afturkalla lykil'));
    });
    expect(onResult.mock.calls).toEqual([[false], [true]]);
  });
});

describe('InlineAlert', () => {
  it('is announced as an alert and can be dismissed', () => {
    const onDismiss = vi.fn();
    render(<InlineAlert onDismiss={onDismiss}>Ekki tókst að búa til API lykil.</InlineAlert>);
    expect(screen.getByRole('alert').textContent).toContain('Ekki tókst að búa til API lykil.');
    fireEvent.click(screen.getByRole('button', { name: 'Loka skilaboðum' }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

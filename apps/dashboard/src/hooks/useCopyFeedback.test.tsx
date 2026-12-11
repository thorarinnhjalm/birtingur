import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useCopyFeedback } from './useCopyFeedback';

const MESSAGES = { copied: 'Tengill afritaður', failed: 'Ekki tókst að afrita tengilinn' };

function ShareButton() {
  const { message, copy } = useCopyFeedback(MESSAGES, 1000);
  return (
    <>
      <button type="button" onClick={() => void copy('https://birtingur.app/handbaekur/x')}>
        Deila
      </button>
      <span role="status">{message}</span>
    </>
  );
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useCopyFeedback', () => {
  it('copies and reports it in the status region, then clears the message', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    render(<ShareButton />);
    expect(screen.getByRole('status').textContent).toBe('');

    await act(async () => {
      fireEvent.click(screen.getByText('Deila'));
    });
    expect(writeText).toHaveBeenCalledWith('https://birtingur.app/handbaekur/x');
    expect(screen.getByRole('status').textContent?.trim()).toBe('Tengill afritaður');

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('says so when the browser refuses the copy instead of staying silent', async () => {
    stubClipboard(vi.fn().mockRejectedValue(new Error('denied')));
    render(<ShareButton />);
    await act(async () => {
      fireEvent.click(screen.getByText('Deila'));
    });
    expect(screen.getByRole('status').textContent?.trim()).toBe('Ekki tókst að afrita tengilinn');
  });

  it('makes a repeated message differ so screen readers announce it again', async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    render(<ShareButton />);
    await act(async () => {
      fireEvent.click(screen.getByText('Deila'));
    });
    const first = screen.getByRole('status').textContent;
    await act(async () => {
      fireEvent.click(screen.getByText('Deila'));
    });
    const second = screen.getByRole('status').textContent;
    expect(second).not.toBe(first);
    expect(second?.trim()).toBe(first?.trim());
  });
});

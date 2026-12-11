import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';

let shouldThrow: Error | null = null;
function Page({ name }: { name: string }) {
  if (shouldThrow) throw shouldThrow;
  return <p>síða {name}</p>;
}

beforeEach(() => {
  shouldThrow = null;
  // React logs caught render errors; keep the test output readable.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ErrorBoundary', () => {
  it('renders children untouched when nothing throws', () => {
    render(
      <ErrorBoundary resetKey="/a">
        <Page name="a" />
      </ErrorBoundary>,
    );
    expect(screen.getByText('síða a')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a message with a way forward instead of a blank page', () => {
    shouldThrow = new Error('boom');
    render(
      <ErrorBoundary resetKey="/a">
        <Page name="a" />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').textContent).toContain('Eitthvað fór úrskeiðis');
    expect(screen.getByRole('button', { name: 'Reyna aftur' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Endurhlaða síðu' })).toBeTruthy();
    // The raw error text is for the console, not the user.
    expect(screen.queryByText(/boom/)).toBeNull();
  });

  it('"Reyna aftur" renders the page again once the cause is gone', () => {
    shouldThrow = new Error('boom');
    render(
      <ErrorBoundary resetKey="/a">
        <Page name="a" />
      </ErrorBoundary>,
    );
    shouldThrow = null;
    fireEvent.click(screen.getByRole('button', { name: 'Reyna aftur' }));
    expect(screen.getByText('síða a')).toBeTruthy();
  });

  it('clears the error when the user navigates to another page', () => {
    shouldThrow = new Error('boom');
    const { rerender } = render(
      <ErrorBoundary resetKey="/a">
        <Page name="a" />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    shouldThrow = null;
    rerender(
      <ErrorBoundary resetKey="/b">
        <Page name="b" />
      </ErrorBoundary>,
    );
    expect(screen.getByText('síða b')).toBeTruthy();
  });

  it('shows the error for the new page when the page navigated to is broken too', () => {
    shouldThrow = new Error('boom');
    const { rerender } = render(
      <ErrorBoundary resetKey="/a">
        <Page name="a" />
      </ErrorBoundary>,
    );
    rerender(
      <ErrorBoundary resetKey="/b">
        <Page name="b" />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').textContent).toContain('Eitthvað fór úrskeiðis');
  });

  it('inside the app shell it leaves out the link away from the app', () => {
    shouldThrow = new Error('boom');
    render(
      <ErrorBoundary inline resetKey="/a">
        <Page name="a" />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('button', { name: 'Reyna aftur' })).toBeTruthy();
    expect(screen.queryByText('Fara á forsíðu')).toBeNull();
  });

  it('asks for a reload, not a retry, when a page chunk from an old deploy is gone', () => {
    shouldThrow = new TypeError('Failed to fetch dynamically imported module: /assets/Dash-abc.js');
    render(
      <ErrorBoundary resetKey="/a">
        <Page name="a" />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').textContent).toContain('Birtingur var uppfærður');
    expect(screen.queryByRole('button', { name: 'Reyna aftur' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Endurhlaða síðu' })).toBeTruthy();
  });
});

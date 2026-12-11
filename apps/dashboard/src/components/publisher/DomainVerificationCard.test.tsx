import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Publisher } from '@ada/shared';
import { DomainVerificationCard } from './DomainVerificationCard';
import type * as apiModule from '@/lib/api';

const apiFetch = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const original = await importOriginal<typeof apiModule>();
  return { ...original, apiFetch: (...args: unknown[]) => apiFetch(...args) };
});

const TOKEN = 'birtingur-0123456789abcdef0123456789abcdef';

function publisher(overrides: Partial<Publisher> = {}): Publisher {
  return {
    id: 'pub_1',
    ownerEmail: 'eigandi@example.is',
    domain: 'matarbloggid.is',
    displayName: 'Matarbloggið',
    contentPolicy: { blockedCategories: [], requireManualApproval: false },
    status: 'active',
    categories: ['matur'],
    createdAt: new Date(),
    domainVerification: { status: 'pending', token: TOKEN },
    ...overrides,
  } as Publisher;
}

function renderCard(p: Publisher) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(
    <QueryClientProvider client={client}>
      <DomainVerificationCard publisher={p} />
    </QueryClientProvider>,
  );
  return { invalidate };
}

beforeEach(() => {
  cleanup();
  apiFetch.mockReset();
});

describe('DomainVerificationCard', () => {
  it('renders nothing for a verified publisher or one that predates verification', () => {
    const { unmount } = render(
      <QueryClientProvider client={new QueryClient()}>
        <DomainVerificationCard
          publisher={publisher({ domainVerification: { status: 'verified', token: TOKEN } })}
        />
        <DomainVerificationCard publisher={publisher({ domainVerification: undefined })} />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole('heading')).toBeNull();
    unmount();
  });

  it('shows the token in both forms and says what is at stake', () => {
    renderCard(publisher());
    expect(screen.getByRole('heading', { name: 'Staðfestu lénið matarbloggid.is' })).toBeTruthy();
    expect(screen.getByText(/skilar engum tekjum/)).toBeTruthy();
    expect(
      screen.getByText(`<meta name="birtingur-site-verification" content="${TOKEN}">`),
    ).toBeTruthy();
    expect(screen.getByText(TOKEN)).toBeTruthy();
    expect(
      screen.getByText(/matarbloggid\.is\/\.well-known\/birtingur-verification\.txt/),
    ).toBeTruthy();
  });

  it('asks the API about THIS publisher and refreshes the profile on success', async () => {
    apiFetch.mockResolvedValue({ verified: true, unreachable: false, publisher: publisher() });
    const { invalidate } = renderCard(publisher());

    fireEvent.click(screen.getByRole('button', { name: 'Staðfesta lén' }));

    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
    expect(apiFetch).toHaveBeenCalledWith('/v1/publishers/me/verify-domain', {
      method: 'POST',
      body: JSON.stringify({ publisherId: 'pub_1' }),
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('explains a miss, and tells an unreachable site apart from missing proof', async () => {
    apiFetch.mockResolvedValueOnce({ verified: false, unreachable: false, publisher: publisher() });
    const { invalidate } = renderCard(publisher());

    fireEvent.click(screen.getByRole('button', { name: 'Staðfesta lén' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/fundum hvorki pláss/);
    expect(invalidate).not.toHaveBeenCalled();

    apiFetch.mockResolvedValueOnce({ verified: false, unreachable: true, publisher: publisher() });
    fireEvent.click(screen.getByRole('button', { name: 'Staðfesta lén' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toMatch(/náðum ekki sambandi/),
    );
  });

  it('shows the server message for a 429 and a generic one for a crash', async () => {
    const { ApiError } = await import('@/lib/api');
    apiFetch.mockRejectedValueOnce(new ApiError(429, 'RATE_LIMITED', 'Reyndu aftur á morgun.'));
    renderCard(publisher());

    fireEvent.click(screen.getByRole('button', { name: 'Staðfesta lén' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Reyndu aftur á morgun.');

    apiFetch.mockRejectedValueOnce(new Error('TypeError: failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: 'Staðfesta lén' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toMatch(/Ekki tókst að athuga lénið/),
    );
  });
});

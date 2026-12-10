import { describe, it, expect, vi, afterEach } from 'vitest';
import { GeminiAutoScanner } from '../src/services/auto-scan/gemini.js';
import { getAiTips } from '../src/services/ai-advisor.js';

describe('GeminiAutoScanner hardening', () => {
  const originalKey = process.env.GEMINI_API_KEY;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
    vi.restoreAllMocks();
  });

  it('blocks SSRF targets (private/link-local IPs) and fails closed without calling Gemini', async () => {
    process.env.GEMINI_API_KEY = 'test-key-scan';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const scanner = new GeminiAutoScanner();
    const res = await scanner.scan({
      imageUrl: 'http://169.254.169.254/latest/meta-data/',
      clickUrl: 'https://example.is',
    });

    expect(res.outcome).toBe('flagged_for_manual');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('blocks loopback HTTPS URLs and fails closed without calling Gemini', async () => {
    process.env.GEMINI_API_KEY = 'test-key-scan';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const scanner = new GeminiAutoScanner();
    const res = await scanner.scan({
      imageUrl: 'https://127.0.0.1/secret.png',
      clickUrl: 'https://example.is',
    });

    expect(res.outcome).toBe('flagged_for_manual');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('getAiTips hardening', () => {
  const originalKey = process.env.GEMINI_API_KEY;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
    vi.restoreAllMocks();
  });

  it('attaches an AbortSignal timeout to the Gemini fetch and falls back to rule-based tips on error', async () => {
    process.env.GEMINI_API_KEY = 'test-key-advisor';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('The operation was aborted due to timeout'));

    const tips = await getAiTips({
      impressions: 1000,
      clicks: 2,
      ctr: 0.2,
      spendIsk: 550,
      balanceIsk: 3000,
      activeCampaigns: 1,
      totalCampaigns: 1,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(init?.signal).toBeInstanceOf(globalThis.AbortSignal);
    // Fallback rule-based tips still returned cleanly (low CTR + low balance).
    expect(tips.length).toBeGreaterThanOrEqual(2);
  });
});

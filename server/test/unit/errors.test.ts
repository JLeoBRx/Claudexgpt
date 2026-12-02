import { describe, expect, it } from 'vitest';
import { classifyHttp, classifyText, parseHeaderDuration, parseResetHint } from '../../src/providers/errors.js';

describe('classifyHttp', () => {
  it('separates temporary rate limits from quota/billing exhaustion', () => {
    const rl = classifyHttp({ status: 429, code: 'rate_limit_exceeded', message: 'Rate limit reached for requests', retryAfterMs: 7000 });
    expect(rl).toMatchObject({ category: 'rate_limit', retryable: true, fallback: true, retryAfterMs: 7000 });
    for (const code of ['insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded']) {
      expect(classifyHttp({ status: 429, code, message: 'x' })).toMatchObject({ category: 'quota_exhausted', retryable: false, needsHuman: true });
    }
  });
  it('never treats auth failures as retryable', () => {
    expect(classifyHttp({ status: 401, code: 'invalid_api_key', message: 'Incorrect API key provided' })).toMatchObject({ category: 'auth', retryable: false, needsHuman: true, providerState: 'auth_error' });
    expect(classifyHttp({ status: 403, message: 'forbidden' }).category).toBe('auth');
  });
  it('classifies overload and server errors as retryable', () => {
    expect(classifyHttp({ status: 503, code: 'server_is_overloaded', message: 'Model temporarily overloaded' }).category).toBe('overloaded');
    expect(classifyHttp({ status: 529, message: 'overloaded_error' }).category).toBe('overloaded');
    expect(classifyHttp({ status: 500, message: 'The server had an error' })).toMatchObject({ category: 'server_error', retryable: true });
  });
  it('classifies request errors as non-retryable', () => {
    expect(classifyHttp({ status: 400, code: 'context_length_exceeded', message: 'too long' })).toMatchObject({ category: 'invalid_request', retryable: false });
  });
});

describe('classifyText', () => {
  it('recognizes Claude plan limits but not the server throttle notice', () => {
    expect(classifyText("You've hit your weekly limit · resets Mon 12:00am")?.category).toBe('usage_limit');
    expect(classifyText('API Error: Server is temporarily limiting requests (not your usage limit)')?.category).toBe('rate_limit');
  });
  it('recognizes the real Codex 401 message', () => {
    expect(classifyText('unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses')?.category).toBe('auth');
  });
  it('recognizes network failures and does not confuse them with auth', () => {
    expect(classifyText('fetch failed: ECONNRESET')?.category).toBe('network');
    expect(classifyText('stream disconnected before completion')?.category).toBe('network');
  });
  it('returns null for ordinary text', () => {
    expect(classifyText('Implementei a função e os testes passaram.')).toBeNull();
  });
});

describe('reset hints', () => {
  const now = new Date('2026-12-02T10:00:00');
  it('parses relative durations', () => {
    expect(parseResetHint('Please try again in 2h 10m', now).retryAfterMs).toBe((2 * 60 + 10) * 60_000);
    expect(parseResetHint('retry after 30 seconds', now).retryAfterMs).toBe(30_000);
  });
  it('parses clock times (next occurrence)', () => {
    const r = parseResetHint('resets 3:45pm', now);
    expect(r.resetsAt?.getHours()).toBe(15);
    expect(r.resetsAt?.getMinutes()).toBe(45);
    expect(r.resetsAt!.getTime()).toBeGreaterThan(now.getTime());
  });
  it('parses OpenAI header durations', () => {
    expect(parseHeaderDuration('1s')).toBe(1000);
    expect(parseHeaderDuration('6m0s')).toBe(360_000);
    expect(parseHeaderDuration('20ms')).toBe(20);
    expect(parseHeaderDuration('56')).toBe(56_000);
  });
});

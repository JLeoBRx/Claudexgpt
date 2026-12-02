import { describe, expect, it } from 'vitest';
import { computeBackoffMs, normalizeQuestion, slugify, ManualClock } from '../../src/lib/util.js';
import { inferTaskType } from '../../src/orchestrator/task-service.js';

describe('computeBackoffMs', () => {
  it('grows exponentially within jitter bounds and caps', () => {
    for (let a = 0; a < 6; a++) {
      const lo = computeBackoffMs(a, { baseMs: 1000, maxMs: 60_000, random: () => 0 });
      const hi = computeBackoffMs(a, { baseMs: 1000, maxMs: 60_000, random: () => 1 });
      const exp = Math.min(60_000, 1000 * 2 ** a);
      expect(lo).toBe(Math.round(exp * 0.5));
      expect(hi).toBe(exp);
    }
    expect(computeBackoffMs(20, { baseMs: 1000, maxMs: 60_000, random: () => 1 })).toBe(60_000);
  });

  it('never waits less than the provider-requested minimum', () => {
    expect(computeBackoffMs(0, { baseMs: 1000, minMs: 30_000, random: () => 0 })).toBe(30_000);
    expect(computeBackoffMs(0, { baseMs: 1000, minMs: 30_000, random: () => 1 })).toBeGreaterThan(30_000);
  });
});

describe('text helpers', () => {
  it('normalizes questions for cache lookup', () => {
    expect(normalizeQuestion('  Qual é a MELHOR biblioteca?? ')).toBe('qual e a melhor biblioteca');
  });
  it('slugifies names', () => {
    expect(slugify('Projeto Ação #1')).toBe('projeto-acao-1');
  });
  it('infers task types from text', () => {
    expect(inferTaskType('Pesquisar bibliotecas de fila', '')).toBe('research');
    expect(inferTaskType('Revisar o PR de autenticação', '')).toBe('code_review');
    expect(inferTaskType('Corrigir bug no login', '')).toBe('bugfix');
    expect(inferTaskType('Implementar endpoint', '')).toBe('implementation');
    expect(inferTaskType('Olá', 'tudo bem?')).toBe('general');
  });
  it('manual clock advances deterministically', () => {
    const c = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    c.advance(60_000);
    expect(c.now().toISOString()).toBe('2026-01-01T00:01:00.000Z');
  });
});

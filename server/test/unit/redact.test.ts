import { describe, expect, it } from 'vitest';
import { Redactor, REDACTED } from '../../src/lib/redact.js';

describe('Redactor', () => {
  const secret = 'my-super-secret-value-123';
  const r = new Redactor([secret]);

  it('removes exact secret values anywhere in a string', () => {
    expect(r.redactString(`token is ${secret}!`)).toBe(`token is ${REDACTED}!`);
  });

  it('removes provider key patterns', () => {
    const s = r.redactString('keys: sk-ant-api03-abcdefghijklmnop and sk-proj-ABCDEFGHIJKLMNOPQRSTUV and ghp_abcdefghijklmnopqrstuv');
    expect(s).not.toMatch(/sk-ant-api03|sk-proj-ABC|ghp_abc/);
  });

  it('keeps prefixes for bearer/assignments/connection strings', () => {
    expect(r.redactString('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(r.redactString('api_key=abcdef123456')).toBe(`api_key=${REDACTED}`);
    expect(r.redactString('postgres://aicc:s3cretpass@db:5432/aicc')).toBe(`postgres://aicc:${REDACTED}@db:5432/aicc`);
  });

  it('deep-redacts objects and blanks secret-looking keys', () => {
    const out = r.redact({ apiKey: 'abc', nested: { password: 'p@ss', note: `uses ${secret}` }, list: ['Bearer zzzzzzzzzzzzzzzzzzzz'] });
    expect(out).toEqual({ apiKey: REDACTED, nested: { password: REDACTED, note: `uses ${REDACTED}` }, list: [`Bearer ${REDACTED}`] });
  });

  it('leaves normal text untouched', () => {
    const text = 'Implementar fila persistente com PostgreSQL e testes.';
    expect(r.redactString(text)).toBe(text);
  });
});

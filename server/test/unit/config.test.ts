import { describe, expect, it } from 'vitest';
import { ConfigError, credentialStatus, loadConfig } from '../../src/config/env.js';

const base = { DATABASE_URL: 'postgres://u:dbpassword@localhost:5432/x' };

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c.env.AICC_PORT).toBe(8787);
    expect(c.env.CLAUDE_AUTH_MODE).toBe('api_key');
    expect(c.env.OPENAI_MODEL).toBe('gpt-6.2-sol');
    expect(c.env.AICC_ENABLE_SIMULATED_PROVIDER).toBe(false);
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });

  it('rejects unsafe production settings', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AICC_ADMIN_PASSWORD: 'plaintextpw' })).toThrow(/not allowed in production/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AICC_ADMIN_PASSWORD_HASH: 'scrypt$x', AICC_ENABLE_SIMULATED_PROVIDER: 'true' })).toThrow(/simulated/i);
  });

  it('collects secret values for redaction, including the DB password', () => {
    const c = loadConfig({ ...base, OPENAI_API_KEY: 'sk-test-1234567890' });
    expect(c.secretValues).toContain('sk-test-1234567890');
    expect(c.secretValues).toContain('dbpassword');
  });

  it('reports credential status without values', () => {
    const c = loadConfig({ ...base, OPENAI_API_KEY: 'sk-test-1234567890' });
    expect(credentialStatus(c, 'OPENAI_API_KEY')).toBe('configured');
    expect(credentialStatus(c, 'ANTHROPIC_API_KEY')).toBe('missing');
    expect(credentialStatus(c, null)).toBe('not_required');
  });
});

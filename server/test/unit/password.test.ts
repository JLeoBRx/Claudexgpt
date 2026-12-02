import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../src/security/password.js';

describe('password hashing (scrypt)', () => {
  it('produces a hash without "$" (Docker Compose would interpolate it in .env) and verifies it', async () => {
    const h = await hashPassword('uma-senha-forte-123');
    expect(h.startsWith('scrypt:')).toBe(true);
    expect(h).not.toContain('$');
    expect(await verifyPassword('uma-senha-forte-123', h)).toBe(true);
    expect(await verifyPassword('senha-errada-12345', h)).toBe(false);
  });

  it('still accepts the legacy "$"-separated format', async () => {
    const h = await hashPassword('uma-senha-forte-123');
    expect(await verifyPassword('uma-senha-forte-123', h.split(':').join('$'))).toBe(true);
  });

  it('rejects short passwords and malformed hashes', async () => {
    await expect(hashPassword('curta')).rejects.toThrow();
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false);
  });
});

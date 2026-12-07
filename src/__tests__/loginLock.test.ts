import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loginLockMs, loginLockSecondsLeft } from '../lib/loginLock';
import { useTcheStore } from '../store/useTcheStore';

const st = () => useTcheStore.getState();

describe('bloqueio progressivo do login por PIN (auditoria 360°, P1-FOOD-002)', () => {
  beforeEach(() => {
    vi.useRealTimers();
    st().resetDemo();
    useTcheStore.setState({ currentUserId: null, loginFailures: 0, loginLockedUntil: null });
  });

  it('curva: 4 falhas livres, depois 30 s dobrando até 15 min', () => {
    expect([1, 2, 3, 4].map(loginLockMs)).toEqual([0, 0, 0, 0]);
    expect([5, 6, 7].map(loginLockMs)).toEqual([30_000, 60_000, 120_000]);
    expect(loginLockMs(50)).toBe(15 * 60_000);
    expect(loginLockSecondsLeft(null, 1)).toBe(0);
    expect(loginLockSecondsLeft(2000, 1000)).toBe(1);
  });

  it('a 5ª falha bloqueia e o PIN certo também espera', () => {
    for (let i = 0; i < 4; i++) expect(st().login('0000').ok).toBe(false);
    expect(st().loginLockedUntil).toBeNull();
    const fifth = st().login('0000');
    expect(fifth.ok).toBe(false);
    expect(st().loginLockedUntil).toBeGreaterThan(Date.now());
    const right = st().login('1111');
    expect(right.ok).toBe(false);
    expect(st().currentUserId).toBeNull();
  });

  it('depois da espera o PIN certo entra e zera o contador; a falha seguinte dobra', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:00:00Z'));
    for (let i = 0; i < 5; i++) st().login('0000');
    vi.setSystemTime(new Date('2026-12-07T10:00:31Z'));
    st().login('0000'); // 6ª falha: 60 s
    expect(st().loginLockedUntil).toBe(Date.now() + 60_000);
    vi.setSystemTime(new Date('2026-12-07T10:01:40Z'));
    expect(st().login('1111').ok).toBe(true);
    expect(st().loginFailures).toBe(0);
    vi.useRealTimers();
  });

  it('o contador sobrevive à reinicialização (está no estado persistido)', () => {
    for (let i = 0; i < 5; i++) st().login('0000');
    const saved = (useTcheStore.persist as unknown as { getOptions(): { partialize(s: unknown): Record<string, unknown> } }).getOptions().partialize(st());
    expect(saved.loginFailures).toBe(5);
    expect(saved.loginLockedUntil).toBe(st().loginLockedUntil);
  });
});

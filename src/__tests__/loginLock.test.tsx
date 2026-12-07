// @vitest-environment jsdom
/**
 * Bloqueio progressivo do login por PIN (auditoria 360°, P1-FOOD-002; GPT rodada 1 do PR #88):
 * a espera é medida por relógio monotônico, hora do sistema mexida não libera nem prolonga,
 * e o bloqueio sobrevive à reinicialização de verdade (gravação, nova hidratação, login recusado).
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOGIN_LOCK_MAX_MS, loginLockMs, loginLockRemainingMs } from '../lib/loginLock';
import { LoginScreen } from '../screens/LoginScreen';
import { useTcheStore } from '../store/useTcheStore';

const st = () => useTcheStore.getState();
const KEY = useTcheStore.persist.getOptions().name!;
const START = new Date('2026-12-07T10:00:00Z');
const wrong = (n: number) => { for (let i = 0; i < n; i++) st().login('0000'); };
const setClock = (iso: string | number) => vi.setSystemTime(new Date(iso));
/** Reinicia o app: o que foi gravado volta para um store zerado e o relógio monotônico da sessão se perde. */
const restart = async () => {
  const saved = window.localStorage.getItem(KEY)!;
  expect(saved).toBeTruthy();
  act(() => useTcheStore.setState({ loginFailures: 0, loginLockMs: 0, outbox: [], orders: [], currentUserId: null } as never));
  window.localStorage.setItem(KEY, saved);
  await act(async () => { await useTcheStore.persist.rehydrate(); });
};

describe('bloqueio progressivo do login por PIN', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    setClock(START.getTime());
    window.localStorage.clear();
    act(() => st().resetDemo());
    act(() => useTcheStore.setState({ currentUserId: null, loginFailures: 0, loginLockMs: 0 } as never));
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('curva: 4 falhas livres, depois 30 s dobrando até 15 min', () => {
    expect([1, 2, 3, 4].map(loginLockMs)).toEqual([0, 0, 0, 0]);
    expect([5, 6, 7].map(loginLockMs)).toEqual([30_000, 60_000, 120_000]);
    expect(loginLockMs(50)).toBe(LOGIN_LOCK_MAX_MS);
  });

  it('a 5ª falha bloqueia, o PIN certo também espera e a tentativa bloqueada não conta', () => {
    wrong(4);
    expect(st().loginLockMs).toBe(0);
    wrong(1);
    expect(st().loginLockMs).toBe(30_000);
    expect(st().login('1111').ok).toBe(false);
    expect(st().currentUserId).toBeNull();
    wrong(3);
    expect(st().loginFailures).toBe(5);
  });

  it('P1-01: adiantar a hora do sistema não libera o login durante a sessão', () => {
    wrong(5);
    setClock(START.getTime() + 60 * 60_000); // +1 h no relógio civil, nenhum tempo real
    expect(st().login('1111').ok).toBe(false);
    setClock(START.getTime() + 24 * 60 * 60_000); // +24 h
    expect(st().login('1111').ok).toBe(false);
    wrong(2); // tentativas bloqueadas também não são liberadas
    expect(st().loginFailures).toBe(5);
    // só o tempo real libera: 30 s de relógio monotônico
    vi.advanceTimersByTime(30_000);
    expect(st().login('1111').ok).toBe(true);
  });

  it('P1-01: esperas seguintes também não cedem à hora adiantada (30 s, depois 60 s)', () => {
    wrong(5);
    vi.advanceTimersByTime(30_000);
    wrong(1); // 6ª falha: 60 s
    expect(st().loginLockMs).toBe(60_000);
    setClock(Date.now() + 2 * 60 * 60_000);
    expect(st().login('1111').ok).toBe(false);
    vi.advanceTimersByTime(59_000);
    expect(st().login('1111').ok).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(st().login('1111').ok).toBe(true);
  });

  it('P2-02: atrasar a hora de 1 h ou de 24 h durante a espera não alonga a espera de 30 s', () => {
    for (const back of [60 * 60_000, 24 * 60 * 60_000]) {
      act(() => useTcheStore.setState({ currentUserId: null, loginFailures: 0, loginLockMs: 0 } as never));
      setClock(START.getTime());
      wrong(5);
      setClock(START.getTime() - back);
      expect(st().login('1111').ok).toBe(false); // continua bloqueado...
      vi.advanceTimersByTime(30_000); // ...e libera com os mesmos 30 s reais
      expect(st().login('1111').ok).toBe(true);
    }
  });

  it('P2-02: valor gravado adulterado nunca passa de 15 min', () => {
    expect(loginLockRemainingMs(10 * 60 * 60_000, null, 5)).toBe(LOGIN_LOCK_MAX_MS);
    expect(loginLockRemainingMs(30_000, 1000, 500)).toBe(30_000); // monotônico para trás não prolonga
    expect(loginLockRemainingMs(30_000, 1000, 1000 + 31_000)).toBe(0);
    expect(loginLockRemainingMs(0, null, 1)).toBe(0);
    expect(loginLockRemainingMs(Number.NaN, null, 1)).toBe(0);
    act(() => useTcheStore.setState({ loginFailures: 9, loginLockMs: 10 * 60 * 60_000 } as never));
    expect(st().login('1111').ok).toBe(false);
    vi.advanceTimersByTime(LOGIN_LOCK_MAX_MS);
    expect(st().login('1111').ok).toBe(true);
  });

  it('o bloqueio sobrevive à reinicialização: recarrega do armazenamento e recusa o PIN certo', async () => {
    wrong(5);
    await restart();
    expect(st().loginFailures).toBe(5);
    expect(st().loginLockMs).toBe(30_000);
    expect(st().login('1111').ok).toBe(false);
    expect(st().currentUserId).toBeNull();
  });

  it('depois de reiniciar a espera recomeça inteira (hora do sistema não vale) e nunca libera antes', async () => {
    wrong(5);
    vi.advanceTimersByTime(25_000);
    await restart();
    setClock(Date.now() + 3 * 60 * 60_000); // hora adiantada antes de reabrir não ajuda
    expect(st().login('1111').ok).toBe(false); // começa a contar os 30 s inteiros aqui
    vi.advanceTimersByTime(29_000);
    expect(st().login('1111').ok).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(st().login('1111').ok).toBe(true);
    expect(st().loginFailures).toBe(0);
  });

  it('estado antigo, sem os campos novos, entra normalmente', async () => {
    const saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') ?? { state: {}, version: 12 };
    delete saved.state.loginFailures;
    delete saved.state.loginLockMs;
    window.localStorage.setItem(KEY, JSON.stringify(saved));
    act(() => useTcheStore.setState({ loginFailures: undefined, loginLockMs: undefined } as never));
    await act(async () => { await useTcheStore.persist.rehydrate(); });
    expect(st().login('1111').ok).toBe(true);
  });

  it('reiniciar com bloqueio não apaga venda aberta, fila de sincronização nem caixa', async () => {
    const waiter = st().staff.find((u) => u.pin_code === '1111')!;
    act(() => useTcheStore.setState({ currentUserId: waiter.id } as never));
    const table = st().tables.find((t) => t.kind !== 'KIOSK')!;
    const opened = st().openTable(table.id, 2, null);
    expect(opened.ok).toBe(true);
    act(() => st().logout());
    wrong(5);
    const before = { orders: st().orders.length, outbox: st().outbox.length, cash: JSON.stringify(st().cashSessions) };
    expect(before.orders).toBeGreaterThan(0);
    const saved = window.localStorage.getItem(KEY)!;
    act(() => useTcheStore.setState({ orders: [], outbox: [], cashSessions: [] } as never));
    window.localStorage.setItem(KEY, saved);
    await act(async () => { await useTcheStore.persist.rehydrate(); });
    expect(st().orders.length).toBe(before.orders);
    expect(st().outbox.length).toBe(before.outbox);
    expect(JSON.stringify(st().cashSessions)).toBe(before.cash);
    expect(st().loginLockMs).toBe(30_000);
  });
});

describe('PINs de demonstração na tela de login (P3-FOOD-008)', () => {
  beforeEach(() => {
    (HTMLImageElement.prototype as unknown as { decode: () => Promise<void> }).decode = () => Promise.resolve();
    window.localStorage.clear();
    act(() => st().resetDemo());
  });
  afterEach(() => cleanup());

  it('loja de demonstração mostra a lista de PINs', () => {
    render(<LoginScreen />);
    expect(screen.getByText(/1111 · Garçom Tião/)).toBeTruthy();
    expect(screen.getByText(/9999 · Gerente/)).toBeTruthy();
  });

  it('loja real não mostra nenhum PIN de demonstração', () => {
    act(() => useTcheStore.setState({ tenant: { ...st().tenant, id: '11111111-2222-4333-8444-555555555555' } } as never));
    render(<LoginScreen />);
    for (const hint of [/1111/, /2222/, /7777/, /9999/, /8888/, /5555/, /4444/]) expect(screen.queryByText(hint)).toBeNull();
    expect(screen.queryByText(/Gerente/)).toBeNull();
  });
});

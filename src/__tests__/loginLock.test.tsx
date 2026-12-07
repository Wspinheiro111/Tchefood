// @vitest-environment jsdom
/**
 * Bloqueio progressivo do login por PIN (auditoria 360°, P1-FOOD-002; GPT rodada 1 do PR #88):
 * a espera é medida por relógio monotônico, hora do sistema mexida não libera nem prolonga,
 * e o bloqueio sobrevive à reinicialização de verdade (gravação, nova hidratação, login recusado).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createJSONStorage, type StateStorage } from 'zustand/middleware';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOGIN_LOCK_MAX_MS, loginLockMs, loginLockRemainingMs } from '../lib/loginLock';
import { LoginScreen } from '../screens/LoginScreen';
import { useTcheStore } from '../store/useTcheStore';

const st = () => useTcheStore.getState();
const KEY = useTcheStore.persist.getOptions().name!;
const START = new Date('2026-12-07T10:00:00Z');
/** Espera a gravação da tentativa errada terminar (a tela só aceita a próxima depois disso). */
const settle = async () => {
  for (let i = 0; i < 200 && st().loginSaving; i++) await act(async () => { await Promise.resolve(); });
  expect(st().loginSaving).toBe(false);
};
/** n tentativas erradas, uma de cada vez, como na tela. */
const wrong = async (n: number) => { for (let i = 0; i < n; i++) { act(() => { st().login('0000'); }); await settle(); } };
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

  it('a 5ª falha bloqueia, o PIN certo também espera e a tentativa bloqueada não conta', async () => {
    await wrong(4);
    expect(st().loginLockMs).toBe(0);
    await wrong(1);
    expect(st().loginLockMs).toBe(30_000);
    expect(st().login('1111').ok).toBe(false);
    expect(st().currentUserId).toBeNull();
    await wrong(3);
    expect(st().loginFailures).toBe(5);
  });

  it('P1-01: adiantar a hora do sistema não libera o login durante a sessão', async () => {
    await wrong(5);
    setClock(START.getTime() + 60 * 60_000); // +1 h no relógio civil, nenhum tempo real
    expect(st().login('1111').ok).toBe(false);
    setClock(START.getTime() + 24 * 60 * 60_000); // +24 h
    expect(st().login('1111').ok).toBe(false);
    await wrong(2); // tentativas bloqueadas também não são liberadas
    expect(st().loginFailures).toBe(5);
    // só o tempo real libera: 30 s de relógio monotônico
    vi.advanceTimersByTime(30_000);
    expect(st().login('1111').ok).toBe(true);
  });

  it('P1-01: esperas seguintes também não cedem à hora adiantada (30 s, depois 60 s)', async () => {
    await wrong(5);
    vi.advanceTimersByTime(30_000);
    await wrong(1); // 6ª falha: 60 s
    expect(st().loginLockMs).toBe(60_000);
    setClock(Date.now() + 2 * 60 * 60_000);
    expect(st().login('1111').ok).toBe(false);
    vi.advanceTimersByTime(59_000);
    expect(st().login('1111').ok).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(st().login('1111').ok).toBe(true);
  });

  it('P2-02: atrasar a hora de 1 h ou de 24 h durante a espera não alonga a espera de 30 s', async () => {
    for (const back of [60 * 60_000, 24 * 60 * 60_000]) {
      act(() => useTcheStore.setState({ currentUserId: null, loginFailures: 0, loginLockMs: 0 } as never));
      setClock(START.getTime());
      await wrong(5);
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
    await wrong(5);
    await restart();
    expect(st().loginFailures).toBe(5);
    expect(st().loginLockMs).toBe(30_000);
    expect(st().login('1111').ok).toBe(false);
    expect(st().currentUserId).toBeNull();
  });

  it('depois de reiniciar a espera recomeça inteira (hora do sistema não vale) e nunca libera antes', async () => {
    await wrong(5);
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

  // ---------- P1-04: o bloqueio só vale depois de gravado ----------
  describe('gravação durável da tentativa errada (P1-04, rodada 2 do PR #88)', () => {
    type Mode = 'auto' | 'hold' | 'fail';
    const disk = new Map<string, string>();
    let mode: Mode = 'auto';
    let held: Array<() => void> = [];
    const fake: StateStorage = {
      getItem: async (k) => disk.get(k) ?? null,
      setItem: (k, v) =>
        new Promise<void>((resolve) => {
          // 'fail' = gravação perdida: responde que gravou e não grava (a conferência de leitura acusa).
          if (mode === 'fail') return resolve();
          const commit = () => { disk.set(k, v); resolve(); };
          if (mode === 'hold') held.push(commit); else commit();
        }),
      removeItem: async (k) => { disk.delete(k); },
    };
    const original = useTcheStore.persist.getOptions().storage;
    const release = async () => { const w = held; held = []; await act(async () => { w.forEach((f) => f()); await Promise.resolve(); }); };
    const stored = () => JSON.parse(disk.get(KEY) ?? 'null')?.state as Record<string, unknown> | undefined;
    const reopen = async () => {
      const snapshot = disk.get(KEY)!;
      act(() => useTcheStore.setState({ loginFailures: 0, loginLockMs: 0, loginSaving: false, loginSaveFailed: false } as never));
      disk.set(KEY, snapshot);
      await act(async () => { await useTcheStore.persist.rehydrate(); });
    };
    beforeEach(() => {
      disk.clear(); held = []; mode = 'auto';
      act(() => useTcheStore.persist.setOptions({ storage: createJSONStorage(() => fake) }));
      act(() => useTcheStore.setState({ currentUserId: null, loginFailures: 0, loginLockMs: 0 } as never));
    });
    afterEach(() => { act(() => useTcheStore.persist.setOptions({ storage: original })); });

    it('o resultado da tentativa errada só sai depois da gravação; enquanto grava, nenhuma outra entra (nem o PIN certo)', async () => {
      mode = 'hold';
      let first: ReturnType<typeof st>['login'] extends (p: string) => infer R ? R : never;
      act(() => { first = st().login('0000'); });
      // antes do commit: resposta neutra e pendente, nenhuma resposta definitiva
      expect(first!).toMatchObject({ ok: false, pending: true, error: 'Verificando...' });
      expect(st().loginSaving).toBe(true);
      expect(st().loginMessage).toBeNull();
      expect(stored()?.loginFailures ?? 0).toBe(0);
      expect(st().login('1111').ok).toBe(false);
      expect(st().login('0000').ok).toBe(false);
      expect(st().loginFailures).toBe(1); // a segunda tentativa não foi contada nem aceita
      expect(st().loginMessage).toBeNull();
      await release();
      await settle();
      // depois do commit: gravado e só então informado
      expect(stored()?.loginFailures).toBe(1);
      expect(st().loginMessage).toBe('PIN não reconhecido.');
      expect(st().login('1111').ok).toBe(true);
    });

    it('gravação que falha fecha o login (não deixa o bloqueio só na memória) e reabre quando a gravação volta', async () => {
      mode = 'fail';
      act(() => { st().login('0000'); });
      await settle();
      expect(st().loginSaveFailed).toBe(true);
      // gravação perdida: o resultado da tentativa nunca é informado, só que o login está fechado
      expect(st().loginMessage).toMatch(/gravar a segurança/);
      expect(st().loginMessage).not.toMatch(/PIN não reconhecido/);
      const refused = st().login('1111');
      expect(refused.ok).toBe(false);
      expect(refused.ok === false && refused.error).toMatch(/gravar a segurança/);
      expect(st().currentUserId).toBeNull();
      mode = 'auto'; // armazenamento voltou
      await settle(); // a recusa acima já disparou uma nova gravação de conferência
      expect(st().loginSaveFailed).toBe(false);
      expect(stored()?.loginFailures).toBe(1);
      expect(st().login('1111').ok).toBe(true);
    });

    it('encerramento antes do fim da gravação: perde só a tentativa em voo, e nenhuma outra entrou nesse intervalo', async () => {
      await wrong(4); // 4 falhas gravadas
      expect(stored()?.loginFailures).toBe(4);
      mode = 'hold';
      act(() => { st().login('0000'); }); // 5ª: bloqueio criado na memória, gravação pendente
      expect(st().loginLockMs).toBe(30_000);
      expect(st().loginMessage).toBeNull(); // nada foi informado ao usuário: a tentativa perdida nunca "existiu" para ele
      expect(st().login('1111').ok).toBe(false);
      expect(stored()?.loginLockMs).toBe(0); // o que está no disco ainda não tem o bloqueio
      // o app é encerrado agora: o que vale é o disco
      await reopen();
      expect(st().loginFailures).toBe(4); // perdeu uma, e só uma
      expect(st().login('1111').ok).toBe(true);
    });

    it('tela de login: sem resposta definitiva antes do commit, teclado parado durante a gravação, rejeição só depois', async () => {
      (HTMLImageElement.prototype as unknown as { decode: () => Promise<void> }).decode = () => Promise.resolve();
      mode = 'hold';
      render(<LoginScreen />);
      const press = (d: string) => fireEvent.click(screen.getByRole('button', { name: d }));
      for (const d of ['0', '0', '0', '0']) act(() => { press(d); });
      expect(screen.queryByText(/PIN não reconhecido/)).toBeNull();
      expect(screen.getByText('Verificando...')).toBeTruthy();
      expect((screen.getByRole('button', { name: '1' }) as HTMLButtonElement).disabled).toBe(true);
      await release();
      await settle();
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByText('PIN não reconhecido.')).toBeTruthy();
    });

    it('bloqueio gravado sobrevive à reabertura; o que ficou pendente não aparece como confirmado', async () => {
      await wrong(5);
      expect(stored()?.loginLockMs).toBe(30_000);
      await reopen();
      expect(st().loginLockMs).toBe(30_000);
      expect(st().login('1111').ok).toBe(false);
    });
  });

  // ---------- P2-05: dados operacionais reais atravessam a gravação e a reabertura ----------
  describe('vendas, caixa e fila inteiros atravessam a reinicialização por armazenamento assíncrono (P2-05)', () => {
    const disk = new Map<string, string>();
    const fake: StateStorage = {
      getItem: async (k) => { await Promise.resolve(); return disk.get(k) ?? null; },
      setItem: async (k, v) => { await Promise.resolve(); disk.set(k, v); },
      removeItem: async (k) => { disk.delete(k); },
    };
    const original = useTcheStore.persist.getOptions().storage;
    beforeEach(() => {
      disk.clear();
      act(() => useTcheStore.persist.setOptions({ storage: createJSONStorage(() => fake) }));
    });
    afterEach(() => { act(() => useTcheStore.persist.setOptions({ storage: original })); });

    const operational = () => ({
      orders: st().orders, orderItems: st().orderItems, cashSessions: st().cashSessions,
      cashMovements: st().cashMovements, outbox: st().outbox, tray: st().tray,
    });
    const buildOperation = () => {
      expect(st().login('5555').ok).toBe(true);
      expect(st().openCashSession(150).ok).toBe(true);
      expect(st().addCashSupply(40, 'troco do banco').ok).toBe(true);
      act(() => st().logout());
      expect(st().login('1111').ok).toBe(true);
      const table = st().tables.find((t) => t.kind !== 'KIOSK')!;
      const order = st().openTable(table.id, 2, null);
      if (!order.ok) throw new Error('mesa não abriu');
      const p = st().products.find((x) => x.active && !x.requires_meat_doneness)!;
      expect(st().addToTray({ order_id: order.data.id, product_id: p.id, half_product_ids: [], quantity: 2, unit_price: p.price, modifiers: [], modifiers_unit_price: 0, meat_doneness: null, quick_tags: [], free_notes: 'sem cebola', sector: p.sector }).ok).toBe(true);
      expect(st().dispatchTray(order.data.id).ok).toBe(true);
      act(() => st().logout());
    };
    const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await Promise.resolve(); }); };
    const reopenFromDisk = async () => {
      const snapshot = disk.get(KEY)!;
      expect(snapshot).toBeTruthy();
      act(() => useTcheStore.setState({ orders: [], orderItems: [], cashSessions: [], cashMovements: [], outbox: [], tray: [] } as never));
      await flush(); // as gravações do estado zerado terminam antes de "reabrir" com o que estava no disco
      disk.set(KEY, snapshot);
      await act(async () => { await useTcheStore.persist.rehydrate(); });
    };

    it('caixa aberto com suprimento, comanda com itens e fila voltam idênticos, com o bloqueio ativo', async () => {
      buildOperation();
      await wrong(5);
      await flush();
      const before = JSON.parse(JSON.stringify(operational()));
      expect(before.cashSessions).toHaveLength(1);
      expect(before.cashSessions[0].status).toBe('OPEN');
      expect(before.cashMovements).toHaveLength(1);
      expect(before.orderItems.length).toBeGreaterThan(0);
      expect(before.outbox.length).toBeGreaterThan(0);
      await reopenFromDisk();
      expect(JSON.parse(JSON.stringify(operational()))).toEqual(before);
      expect(st().loginLockMs).toBe(30_000);
    });

    it('sensibilidade: o teste acusa troca de saldo do caixa, de item da comanda e de evento da fila com a mesma quantidade de registros', async () => {
      buildOperation();
      await flush();
      const before = JSON.parse(JSON.stringify(operational()));
      const saved = JSON.parse(disk.get(KEY)!);
      const mutations: Array<(s: Record<string, any>) => void> = [
        (s) => { s.cashSessions[0].opening_float += 1; },
        (s) => { s.cashMovements[0].amount += 1; },
        (s) => { s.orderItems[0].quantity += 1; },
        (s) => { s.outbox[0].payload = { ...s.outbox[0].payload, x: 1 }; },
        (s) => { s.cashSessions = []; },
      ];
      for (const mutate of mutations) {
        const copy = JSON.parse(JSON.stringify(saved));
        mutate(copy.state);
        disk.set(KEY, JSON.stringify(copy));
        await reopenFromDisk();
        expect(JSON.parse(JSON.stringify(operational()))).not.toEqual(before);
      }
    });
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

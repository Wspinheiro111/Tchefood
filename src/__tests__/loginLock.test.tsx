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
import { LOGIN_SYNC_DEFERRED_MESSAGE, useTcheStore } from '../store/useTcheStore';

const st = () => useTcheStore.getState();
const KEY = useTcheStore.persist.getOptions().name!;
const START = new Date('2026-12-07T10:00:00Z');
/** Espera a gravação da tentativa errada terminar (a tela só aceita a próxima depois disso). */
const settle = async () => {
  for (let i = 0; i < 200 && st().loginSaving; i++) await act(async () => { await Promise.resolve(); });
  expect(st().loginSaving).toBe(false);
};
/** Uma tentativa pela tela (reservada e gravada antes de conferir o PIN), esperando o resultado. */
const tryLogin = async (pin: string) => {
  let res!: Awaited<ReturnType<ReturnType<typeof st>['attemptLogin']>>;
  await act(async () => { res = await st().attemptLogin(pin); });
  return res;
};
/** n tentativas erradas, uma de cada vez, como na tela. */
const wrong = async (n: number) => { for (let i = 0; i < n; i++) await tryLogin('0000'); };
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
    expect((await tryLogin('1111')).ok).toBe(false);
    expect(st().currentUserId).toBeNull();
    await wrong(3);
    expect(st().loginFailures).toBe(5);
  });

  it('P1-01: adiantar a hora do sistema não libera o login durante a sessão', async () => {
    await wrong(5);
    setClock(START.getTime() + 60 * 60_000); // +1 h no relógio civil, nenhum tempo real
    expect((await tryLogin('1111')).ok).toBe(false);
    setClock(START.getTime() + 24 * 60 * 60_000); // +24 h
    expect((await tryLogin('1111')).ok).toBe(false);
    await wrong(2); // tentativas bloqueadas também não são liberadas
    expect(st().loginFailures).toBe(5);
    // só o tempo real libera: 30 s de relógio monotônico
    vi.advanceTimersByTime(30_000);
    expect((await tryLogin('1111')).ok).toBe(true);
  });

  it('P1-01: esperas seguintes também não cedem à hora adiantada (30 s, depois 60 s)', async () => {
    await wrong(5);
    vi.advanceTimersByTime(30_000);
    await wrong(1); // 6ª falha: 60 s
    expect(st().loginLockMs).toBe(60_000);
    setClock(Date.now() + 2 * 60 * 60_000);
    expect((await tryLogin('1111')).ok).toBe(false);
    vi.advanceTimersByTime(59_000);
    expect((await tryLogin('1111')).ok).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect((await tryLogin('1111')).ok).toBe(true);
  });

  it('P2-02: atrasar a hora de 1 h ou de 24 h durante a espera não alonga a espera de 30 s', async () => {
    for (const back of [60 * 60_000, 24 * 60 * 60_000]) {
      act(() => useTcheStore.setState({ currentUserId: null, loginFailures: 0, loginLockMs: 0 } as never));
      setClock(START.getTime());
      await wrong(5);
      setClock(START.getTime() - back);
      expect((await tryLogin('1111')).ok).toBe(false); // continua bloqueado...
      vi.advanceTimersByTime(30_000); // ...e libera com os mesmos 30 s reais
      expect((await tryLogin('1111')).ok).toBe(true);
    }
  });

  it('P2-02: valor gravado adulterado nunca passa de 15 min', async () => {
    expect(loginLockRemainingMs(10 * 60 * 60_000, null, 5)).toBe(LOGIN_LOCK_MAX_MS);
    expect(loginLockRemainingMs(30_000, 1000, 500)).toBe(30_000); // monotônico para trás não prolonga
    expect(loginLockRemainingMs(30_000, 1000, 1000 + 31_000)).toBe(0);
    expect(loginLockRemainingMs(0, null, 1)).toBe(0);
    expect(loginLockRemainingMs(Number.NaN, null, 1)).toBe(0);
    act(() => useTcheStore.setState({ loginFailures: 9, loginLockMs: 10 * 60 * 60_000 } as never));
    expect((await tryLogin('1111')).ok).toBe(false);
    vi.advanceTimersByTime(LOGIN_LOCK_MAX_MS);
    expect((await tryLogin('1111')).ok).toBe(true);
  });

  it('o bloqueio sobrevive à reinicialização: recarrega do armazenamento e recusa o PIN certo', async () => {
    await wrong(5);
    await restart();
    expect(st().loginFailures).toBe(5);
    expect(st().loginLockMs).toBe(30_000);
    expect((await tryLogin('1111')).ok).toBe(false);
    expect(st().currentUserId).toBeNull();
  });

  it('depois de reiniciar a espera recomeça inteira (hora do sistema não vale) e nunca libera antes', async () => {
    await wrong(5);
    vi.advanceTimersByTime(25_000);
    await restart();
    setClock(Date.now() + 3 * 60 * 60_000); // hora adiantada antes de reabrir não ajuda
    expect((await tryLogin('1111')).ok).toBe(false); // começa a contar os 30 s inteiros aqui
    vi.advanceTimersByTime(29_000);
    expect((await tryLogin('1111')).ok).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect((await tryLogin('1111')).ok).toBe(true);
    expect(st().loginFailures).toBe(0);
  });

  it('estado antigo, sem os campos novos, entra normalmente', async () => {
    const saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') ?? { state: {}, version: 12 };
    delete saved.state.loginFailures;
    delete saved.state.loginLockMs;
    window.localStorage.setItem(KEY, JSON.stringify(saved));
    act(() => useTcheStore.setState({ loginFailures: undefined, loginLockMs: undefined } as never));
    await act(async () => { await useTcheStore.persist.rehydrate(); });
    expect((await tryLogin('1111')).ok).toBe(true);
  });

  // ---------- P1-04: o bloqueio só vale depois de gravado ----------
  describe('gravação durável da tentativa errada (P1-04, rodada 2 do PR #88)', () => {
    type Mode = 'auto' | 'hold' | 'fail' | 'holdZero' | 'dropZero' | 'zeroNoReadBack' | 'zeroThenDead' | 'dropZeroThenDead';
    const disk = new Map<string, string>();
    let mode: Mode = 'auto';
    let failReads = 0;
    let held: Array<() => void> = [];
    const fake: StateStorage = {
      getItem: async (k) => { if (failReads > 0) { failReads--; return null; } return disk.get(k) ?? null; },
      setItem: (k, v) =>
        new Promise<void>((resolve) => {
          // 'fail' = gravação perdida: responde que gravou e não grava (a conferência de leitura acusa).
          if (mode === 'fail') return resolve();
          const commit = () => { disk.set(k, v); resolve(); };
          // 'holdZero'/'dropZero' só mexem na gravação do contador zerado (login certo); o resto grava na hora.
          const zeroed = (JSON.parse(v) as { state?: { loginFailures?: number; loginLockMs?: number } }).state;
          const isZero = (zeroed?.loginFailures ?? 0) === 0 && (zeroed?.loginLockMs ?? 0) === 0;
          // 'zeroNoReadBack': a gravação do contador zerado É efetuada, mas a leitura de volta falha.
          if (mode === 'zeroNoReadBack' && isZero) { commit(); failReads = 3; return; }
          // 'zeroThenDead' (rodada 14, P2-09): a gravação do zero É efetuada, a leitura de volta falha e, a partir
          // daí, NENHUMA gravação funciona ('dropZeroThenDead': o zero se perde e nada mais grava).
          if (mode === 'zeroThenDead' && isZero) { commit(); failReads = 3; mode = 'fail'; return; }
          if (mode === 'dropZeroThenDead' && isZero) { mode = 'fail'; return resolve(); }
          if (mode === 'dropZero' && isZero) return resolve();
          if (mode === 'hold' || (mode === 'holdZero' && isZero)) held.push(commit); else commit();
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
      disk.clear(); held = []; mode = 'auto'; failReads = 0;
      act(() => useTcheStore.persist.setOptions({ storage: createJSONStorage(() => fake) }));
      act(() => useTcheStore.setState({ currentUserId: null, loginFailures: 0, loginLockMs: 0 } as never));
    });
    afterEach(() => { act(() => useTcheStore.persist.setOptions({ storage: original })); });

    /** Tentativa que fica em andamento: devolve a promessa e um marcador de "já respondeu". */
    const startAttempt = (pin: string) => {
      const box: { settled: boolean; storedAtAnswer?: Record<string, unknown>; result?: Awaited<ReturnType<ReturnType<typeof st>['attemptLogin']>> } = { settled: false };
      let promise!: Promise<unknown>;
      act(() => { promise = st().attemptLogin(pin).then((r) => { box.settled = true; box.result = r; box.storedAtAnswer = stored(); }); });
      return { box, promise };
    };
    /** Libera as gravações presas até a tentativa responder (a conferência de leitura pode pedir mais de uma). */
    const finish = async (p: Promise<unknown>) => {
      let done = false;
      void p.then(() => { done = true; });
      for (let i = 0; i < 50 && !done; i++) { await release(); await act(async () => { await Promise.resolve(); }); }
      expect(done).toBe(true);
    };

    it('PIN errado: nada é respondido antes da gravação; enquanto grava, nenhuma outra tentativa entra (nem o PIN certo)', async () => {
      mode = 'hold';
      const first = startAttempt('0000');
      expect(first.box.settled).toBe(false); // sem resposta (nem "errado") antes do commit
      expect(st().loginSaving).toBe(true);
      expect(stored()?.loginFailures ?? 0).toBe(0);
      expect((await tryLogin('1111')).ok).toBe(false); // recusada: ainda gravando
      expect(st().currentUserId).toBeNull();
      expect(st().loginFailures).toBe(1); // a segunda não foi contada
      await finish(first.promise);
      expect(stored()?.loginFailures).toBe(1);
      expect(first.box.result).toMatchObject({ ok: false, error: 'PIN não reconhecido.' });
      mode = 'auto';
      expect((await tryLogin('1111')).ok).toBe(true);
    });

    it('P1-04: PIN certo e errado são idênticos até a gravação (sem sessão, sem resposta) e só depois divergem', async () => {
      mode = 'hold';
      const observe = () => ({ saving: st().loginSaving, user: st().currentUserId, failures: st().loginFailures });
      const wrongOne = startAttempt('0000');
      const wrongView = observe();
      await finish(wrongOne.promise);
      act(() => useTcheStore.setState({ loginFailures: 0, loginLockMs: 0 } as never));
      const rightOne = startAttempt('1111');
      const rightView = observe();
      // antes do commit: o mesmo estado observável e nenhuma resposta, para o certo e para o errado
      expect(rightView).toEqual(wrongView);
      expect(rightView.user).toBeNull();
      expect(rightOne.box.settled).toBe(false);
      expect(st().currentUserId).toBeNull();
      await finish(rightOne.promise);
      expect(rightOne.box.result?.ok).toBe(true);
      expect(st().currentUserId).not.toBeNull();
      expect(st().loginFailures).toBe(0); // a tentativa reservada foi devolvida
    });

    it('P1-04: a sessão só abre depois que a reserva da tentativa está no disco', async () => {
      await wrong(2);
      mode = 'hold';
      const right = startAttempt('1111');
      expect(stored()?.loginFailures).toBe(2); // reserva (3) ainda não chegou ao disco
      expect(st().currentUserId).toBeNull();
      await release();
      expect(stored()?.loginFailures).toBe(3); // reserva gravada...
      await finish(right.promise);
      expect(st().currentUserId).not.toBeNull(); // ...e só então a sessão
    });

    it('P1-04: encerrar durante a gravação não deixa obter o resultado de uma tentativa não contabilizada', async () => {
      await wrong(4); // 4 falhas gravadas
      expect(stored()?.loginFailures).toBe(4);
      mode = 'hold';
      const fifth = startAttempt('0000'); // 5ª: reserva só na memória
      expect(st().loginLockMs).toBe(30_000);
      expect(fifth.box.settled).toBe(false); // quem tentou nunca recebeu resposta
      expect(stored()?.loginLockMs).toBe(0);
      await reopen(); // o app é encerrado agora: vale o disco
      expect(st().loginFailures).toBe(4);
      expect(fifth.box.settled).toBe(false); // continua sem resposta: nada vazou
      // idem com o PIN certo: sem sessão e sem resposta
      const right = startAttempt('1111');
      expect(right.box.settled).toBe(false);
      expect(st().currentUserId).toBeNull();
      await reopen();
      expect(st().currentUserId).toBeNull();
      expect(right.box.settled).toBe(false);
      await release();
    });

    it('P1-04: gravação que falha mantém o login fechado, sem sessão e sem dizer se o PIN estava certo (certo ou errado)', async () => {
      mode = 'fail';
      for (const pin of ['0000', '1111']) {
        const res = await tryLogin(pin);
        expect(res.ok).toBe(false);
        expect(res.ok === false && res.error).toMatch(/gravar a segurança/);
        expect(res.ok === false && res.error).not.toMatch(/PIN não reconhecido/);
        expect(st().currentUserId).toBeNull();
        expect(st().loginSaveFailed).toBe(true);
      }
      mode = 'auto'; // armazenamento voltou
      const back = await tryLogin('1111');
      expect(back.ok).toBe(true);
      expect(st().loginSaveFailed).toBe(false);
    });

    const microtasks = async (n = 30) => { for (let i = 0; i < n; i++) await act(async () => { await Promise.resolve(); }); };

    describe('conclusão do login por PIN certo: o contador zerado é gravado e a sessão nunca vai ao disco (P2-06, P2-09 a P2-11, P1-11)', () => {
      const invalidate = {
        'desativação': () => act(() => useTcheStore.setState({ staff: st().staff.map((u) => (u.pin_code === '1111' ? { ...u, active: false } : u)) } as never)),
        'troca de PIN': () => act(() => useTcheStore.setState({ staff: st().staff.map((u) => (u.pin_code === '1111' ? { ...u, pin_code: '1212' } : u)) } as never)),
      };
      const snapshotOfDemo = (tenantId: string, deactivate?: string) => {
        const s = st();
        const { focus_nfe_token: _f, csc_id: _i, csc_token: _c, ...tenant } = s.tenant;
        return {
          tenant: { ...tenant, id: tenantId },
          staff: s.staff.map(({ pin_code: _p, ...u }) => (u.id === deactivate ? { ...u, active: false } : u)),
          terminals: s.terminals, categories: s.categories, products: s.products, modifierGroups: s.modifierGroups,
          modifierOptions: s.modifierOptions, productModifierGroups: s.productModifierGroups, priceSchedules: s.priceSchedules,
          tables: s.tables, rolePermissions: s.rolePermissions, suppliers: s.suppliers, supplierProductLinks: s.supplierProductLinks,
          purchaseInvoices: s.purchaseInvoices, deliveryZones: s.deliveryZones, couriers: s.couriers,
        } as never;
      };
      const link = () => act(() => useTcheStore.setState({ cloud: { url: 'https://x.supabase.co', anon_key: 'a', email: 'a@b', access_token: 'j', refresh_token: 'r', expires_at: 9e9, tenant_id: st().tenant.id } } as never));
      const idOf1111 = () => st().staff.find((u) => u.pin_code === '1111')!.id;
      /** 4 falhas gravadas e a 5ª tentativa (PIN certo) com a gravação do contador zerado retida. */
      const heldFinal = async () => {
        await wrong(4);
        mode = 'holdZero';
        const right = startAttempt('1111');
        await microtasks();
        return right;
      };
      /**
       * Reinicialização de verdade, sem internet (rodada 14): o módulo do store é carregado de novo, então memória,
       * relógio da espera, leituras adiadas e marcas de gravação somem; o novo store lê o disco como ele ficou.
       * O disco não é tocado aqui (nada corrige o armazenamento por fora).
       */
      const restartOffline = async () => {
        const onDisk = disk.get(KEY) ?? null;
        window.localStorage.clear();
        vi.resetModules();
        const fresh = (await import('../store/useTcheStore')).useTcheStore;
        expect(fresh).not.toBe(useTcheStore); // outra instância: nada da memória anterior sobrevive
        act(() => fresh.persist.setOptions({ storage: createJSONStorage(() => fake) }));
        await act(async () => { await fresh.persist.rehydrate(); });
        expect(disk.get(KEY) ?? null).toBe(onDisk);
        const login = async (pin: string) => {
          let res!: Awaited<ReturnType<ReturnType<typeof fresh.getState>['attemptLogin']>>;
          await act(async () => { res = await fresh.getState().attemptLogin(pin); });
          return res;
        };
        return { fresh, login };
      };
      /** Caixa aberto com suprimento, comanda com item enviado e fila, como na loja. */
      const operate = () => {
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
      const operational = (s: ReturnType<typeof st>) => JSON.parse(JSON.stringify({
        orders: s.orders, orderItems: s.orderItems, cashSessions: s.cashSessions, cashMovements: s.cashMovements, outbox: s.outbox,
      }));
      /** 4 falhas gravadas e a 5ª tentativa com a gravação da RESERVA retida (a conferência do PIN ainda não ocorreu). */
      const heldReserve = async () => {
        await wrong(4);
        mode = 'hold';
        const right = startAttempt('1111');
        await microtasks();
        expect(stored()?.loginFailures).toBe(4);
        return right;
      };

      it('gravação do contador zerado retida: sucesso não informado, sem sessão, disco ainda com a reserva e tentativa paralela recusada', async () => {
        const right = await heldFinal();
        expect(right.box.settled).toBe(false);
        expect(st().currentUserId).toBeNull();
        expect(st().loginFailures).toBe(5); // a memória mantém a reserva até a conclusão
        expect(stored()?.loginFailures).toBe(5);
        expect(stored()?.loginLockMs).toBe(30_000);
        const parallel = await tryLogin('1111');
        expect(parallel.ok === false && parallel.error).toMatch(/Gravando/);
        await finish(right.promise);
        expect(right.box.result?.ok).toBe(true);
      });

      it('P1-11: sucesso só com o contador zerado no disco e a sessão NUNCA no disco; reabrir o app pede o PIN de novo', async () => {
        const right = await heldFinal();
        await finish(right.promise);
        expect(right.box.result?.ok).toBe(true);
        expect(st().currentUserId).not.toBeNull();
        expect(right.box.storedAtAnswer?.loginFailures).toBe(0);
        expect(right.box.storedAtAnswer?.loginLockMs).toBe(0);
        expect('currentUserId' in (right.box.storedAtAnswer ?? {})).toBe(false);
        mode = 'auto';
        await release();
        expect('currentUserId' in (stored() ?? {})).toBe(false);
        await reopen(); // reabertura completa
        expect(st().currentUserId).toBeNull();
        expect(st().loginFailures).toBe(0); // contador zerado, sem bloqueio residual
        expect(st().loginLockMs).toBe(0);
        expect((await tryLogin('1111')).ok).toBe(true); // entra de novo com o PIN
      });

      it('sessão gravada por uma versão anterior que ainda esteja no disco é ignorada na reabertura', async () => {
        await wrong(1);
        const snapshot = JSON.parse(disk.get(KEY)!);
        snapshot.state = { ...snapshot.state, currentUserId: idOf1111() };
        disk.set(KEY, JSON.stringify(snapshot));
        act(() => useTcheStore.setState({ currentUserId: null, loginFailures: 0, loginLockMs: 0 } as never));
        disk.set(KEY, JSON.stringify(snapshot));
        await act(async () => { await useTcheStore.persist.rehydrate(); });
        expect(st().currentUserId).toBeNull();
        expect(st().loginFailures).toBe(1);
      });

      it('encerramento antes da conclusão: a reserva está no disco e a reabertura mantém 5 falhas e 30 s, sem sessão', async () => {
        const right = await heldFinal();
        expect(right.box.settled).toBe(false);
        await reopen();
        expect(st().loginFailures).toBe(5);
        expect(st().loginLockMs).toBe(30_000);
        expect(st().currentUserId).toBeNull();
        mode = 'auto';
        await release();
      });

      it('gravação do contador zerado perdida: nenhum sucesso, login fechado, reserva preservada depois de reiniciar', async () => {
        await wrong(4);
        mode = 'dropZero';
        const res = await tryLogin('1111');
        expect(res.ok).toBe(false);
        expect(res.ok === false && res.error).toMatch(/gravar a segurança/);
        expect(st().currentUserId).toBeNull();
        expect(st().loginSaveFailed).toBe(true);
        expect(st().loginFailures).toBe(5);
        expect(stored()?.loginFailures).toBe(5);
        await reopen();
        expect(st().loginFailures).toBe(5);
        expect(st().loginLockMs).toBe(30_000);
        expect(st().currentUserId).toBeNull();
        mode = 'auto';
        expect((await tryLogin('1111')).ok).toBe(false); // ainda bloqueado
        vi.advanceTimersByTime(30_000);
        expect((await tryLogin('1111')).ok).toBe(true);
      });

      it('gravação do contador zerado efetuada, mas a leitura de volta falha: login fechado, nenhum sucesso, sem sessão, estado coerente depois de reiniciar', async () => {
        await wrong(4);
        mode = 'zeroNoReadBack';
        const res = await tryLogin('1111');
        expect(res.ok === false && res.error).toMatch(/gravar a segurança/);
        expect(st().currentUserId).toBeNull();
        expect(st().loginSaveFailed).toBe(true);
        failReads = 0;
        mode = 'auto';
        await reopen();
        expect(st().currentUserId).toBeNull();
        // o login fechado regrava o estado da memória (reserva) por cima: contador e espera coerentes
        expect(st().loginFailures).toBe(5);
        expect(st().loginLockMs).toBe(30_000);
      });

      it('P2-09 (rodada 14): zeragem gravada, leitura de volta falha e TODAS as gravações seguintes falham; reinício offline segue a política: sem sessão, contador zerado só porque o PIN foi conferido, sem bloqueio residual, operação intacta', async () => {
        operate();
        await microtasks();
        await wrong(4);
        expect(stored()?.loginFailures).toBe(4);
        const before = operational(st());
        expect(before.cashSessions).toHaveLength(1);
        expect(before.orderItems.length).toBeGreaterThan(0);
        expect(before.outbox.length).toBeGreaterThan(0);
        mode = 'zeroThenDead';
        const res = await tryLogin('1111');
        // reprodução do P2-09 (igual no c13a6ab): o zero chegou ao disco, a confirmação não, nenhum sucesso informado
        expect(res.ok === false && res.error).toMatch(/gravar a segurança/);
        expect(st().currentUserId).toBeNull();
        expect(st().loginSaveFailed).toBe(true);
        expect(st().loginFailures).toBe(5); // a memória mantém a reserva
        expect(stored()?.loginFailures).toBe(0);
        expect(stored()?.loginLockMs).toBe(0);
        expect(mode).toBe('fail'); // daqui em diante nada grava
        const retry = await tryLogin('1111');
        expect(retry.ok === false && retry.error).toMatch(/gravar a segurança/);
        expect(st().currentUserId).toBeNull();
        expect(stored()?.loginFailures).toBe(0);
        const { fresh, login } = await restartOffline();
        expect(fresh.getState().currentUserId).toBeNull();
        expect(fresh.getState().loginFailures).toBe(0); // zero autorizado pelo PIN conferido antes da gravação
        expect(fresh.getState().loginLockMs).toBe(0);
        expect(fresh.getState().loginSaving).toBe(false);
        expect(fresh.getState().loginSaveFailed).toBe(false);
        expect(operational(fresh.getState())).toEqual(before); // caixa, comanda, pagamentos e fila
        mode = 'auto'; // armazenamento voltou
        const ok = await login('1111');
        expect(ok.ok).toBe(true); // sem bloqueio residual
        expect(fresh.getState().loginFailures).toBe(0);
        expect(fresh.getState().loginLockMs).toBe(0);
      });

      it('P2-09 (rodada 14): zeragem perdida e TODAS as gravações seguintes falham; reinício offline mantém a reserva (5 falhas, 30 s), sem sessão, e o PIN certo só entra depois da espera', async () => {
        await wrong(4);
        mode = 'dropZeroThenDead';
        const res = await tryLogin('1111');
        expect(res.ok === false && res.error).toMatch(/gravar a segurança/);
        expect(st().currentUserId).toBeNull();
        expect(stored()?.loginFailures).toBe(5);
        expect(stored()?.loginLockMs).toBe(30_000);
        expect(mode).toBe('fail');
        const { fresh, login } = await restartOffline();
        expect(fresh.getState().currentUserId).toBeNull();
        expect(fresh.getState().loginFailures).toBe(5);
        expect(fresh.getState().loginLockMs).toBe(30_000);
        mode = 'auto';
        const blocked = await login('1111');
        expect(blocked.ok === false && blocked.error).toBe('Muitas tentativas. Aguarde 30s para tentar de novo.');
        vi.advanceTimersByTime(30_000);
        expect((await login('1111')).ok).toBe(true);
        expect(fresh.getState().loginFailures).toBe(0);
      });

      it('armazenamento indisponível desde a reserva: login fechado, sem sessão, o que estava gravado fica', async () => {
        await wrong(4);
        mode = 'fail';
        const res = await tryLogin('1111');
        expect(res.ok === false && res.error).toMatch(/gravar a segurança/);
        expect(st().currentUserId).toBeNull();
        expect(stored()?.loginFailures).toBe(4);
        await reopen();
        expect(st().loginFailures).toBe(4);
        expect(st().currentUserId).toBeNull();
      });

      for (const [name, change] of Object.entries(invalidate)) {
        it(`${name} ANTES da conclusão (durante a gravação da reserva): login recusado, 5 falhas e 30 s preservados na memória, no disco e depois de reiniciar`, async () => {
          const right = await heldReserve();
          change();
          await finish(right.promise);
          expect(right.box.result?.ok === false && right.box.result.error).toBe('PIN não reconhecido. Aguarde 30s para tentar de novo.');
          expect(st().currentUserId).toBeNull();
          expect(st().loginFailures).toBe(5);
          expect(st().loginLockMs).toBe(30_000);
          expect(stored()?.loginFailures).toBe(5);
          expect(stored()?.loginLockMs).toBe(30_000);
          await reopen();
          expect(st().loginFailures).toBe(5);
          expect(st().loginLockMs).toBe(30_000);
          expect(st().currentUserId).toBeNull();
        });

        it(`${name} DURANTE a gravação do contador zerado e as gravações seguintes falham: sem sessão em lugar nenhum, também depois de reiniciar offline`, async () => {
          const right = await heldFinal();
          change();
          mode = 'fail'; // nada mais grava depois daqui
          await release();
          await finish(right.promise);
          expect(right.box.result?.ok).toBe(false);
          expect(st().currentUserId).toBeNull();
          expect('currentUserId' in (stored() ?? {})).toBe(false); // sessão nunca foi ao disco
          // o zero foi autorizado pela conferência antes da gravação; a revogação chegou depois
          expect(stored()?.loginFailures).toBe(0);
          expect(stored()?.loginLockMs).toBe(0);
          const { fresh } = await restartOffline();
          expect(fresh.getState().currentUserId).toBeNull();
          expect(fresh.getState().loginFailures).toBe(0);
          expect(fresh.getState().loginLockMs).toBe(0);
        });

        it(`${name} DURANTE a gravação do contador zerado, leitura de volta falha e as gravações seguintes falham: sem sessão, reinício offline conforme a política`, async () => {
          const right = await heldFinal();
          change();
          mode = 'fail'; // nada mais grava depois daqui
          failReads = 3; // e a leitura de volta da gravação retida falha
          await release();
          await finish(right.promise);
          expect(right.box.result?.ok === false && right.box.result.error).toMatch(/gravar a segurança/);
          expect(st().currentUserId).toBeNull();
          expect(st().loginFailures).toBe(5);
          expect(stored()?.loginFailures).toBe(0);
          const { fresh } = await restartOffline();
          expect(fresh.getState().currentUserId).toBeNull();
          expect(fresh.getState().loginFailures).toBe(0);
          expect(fresh.getState().loginLockMs).toBe(0);
        });
      }

      it('gravação demorada da reserva: nenhuma tentativa paralela e a espera de 30 s só começa depois da confirmação', async () => {
        const right = await heldReserve();
        invalidate['desativação']();
        vi.advanceTimersByTime(40_000);
        expect((await tryLogin('1111')).ok === false).toBe(true);
        await finish(right.promise);
        expect(right.box.result?.ok === false && right.box.result.error).toBe('PIN não reconhecido. Aguarde 30s para tentar de novo.');
        mode = 'auto';
        const blocked = await tryLogin('0000');
        expect(blocked.ok === false && blocked.error).toBe('Muitas tentativas. Aguarde 30s para tentar de novo.');
      });

      describe('leitura da nuvem durante o login (P2-12)', () => {
        it('atualização recebida com o login gravando é identificada como adiada (não é sucesso) e não muda nada na hora', async () => {
          link();
          const right = await heldFinal();
          const before = st().staff;
          const res = st().applyCloudSnapshot(snapshotOfDemo(st().tenant.id, idOf1111()));
          expect(res.ok).toBe(false);
          expect(res.ok === false && res.error).toBe(LOGIN_SYNC_DEFERRED_MESSAGE);
          expect(st().staff).toBe(before);
          await finish(right.promise);
        });

        it('P1-11: desativação recebida ANTES da conclusão (durante a gravação da reserva): login recusado, 5 falhas e 30 s preservadas, sem sessão nem depois de reiniciar', async () => {
          link();
          const right = await heldReserve();
          const id = idOf1111();
          st().applyCloudSnapshot(snapshotOfDemo(st().tenant.id, id));
          await finish(right.promise);
          expect(right.box.result?.ok === false && right.box.result.error).toBe('PIN não reconhecido. Aguarde 30s para tentar de novo.');
          expect(st().staff.find((u) => u.id === id)!.active).toBe(false);
          expect(st().currentUserId).toBeNull();
          expect(st().loginFailures).toBe(5);
          expect(st().loginLockMs).toBe(30_000);
          expect(stored()?.loginFailures).toBe(5);
          await reopen();
          expect(st().currentUserId).toBeNull();
          expect(st().loginFailures).toBe(5);
        });

        it('P1-11: desativação recebida DURANTE a gravação do contador zerado: conclusão já valia, o acesso é tirado como revogação posterior e nenhuma sessão chega ao disco', async () => {
          link();
          const right = await heldFinal();
          const id = idOf1111();
          st().applyCloudSnapshot(snapshotOfDemo(st().tenant.id, id));
          mode = 'fail'; // nenhuma gravação posterior funciona
          await release();
          await finish(right.promise);
          expect(right.box.result?.ok === false && right.box.result.error).toBe('Este acesso não está mais ativo.');
          expect(st().staff.find((u) => u.id === id)!.active).toBe(false);
          expect(st().currentUserId).toBeNull();
          expect('currentUserId' in (stored() ?? {})).toBe(false);
          await reopen(); // reinício offline: sem sessão
          expect(st().currentUserId).toBeNull();
        });

        it('atualização sem relação com a pessoa, recebida durante o login: o login conclui e a atualização é aplicada, não descartada', async () => {
          link();
          const right = await heldFinal();
          const snap = snapshotOfDemo(st().tenant.id) as { tenant: { name: string } };
          snap.tenant = { ...snap.tenant, name: 'Nome novo da nuvem' };
          expect(st().applyCloudSnapshot(snap as never).ok).toBe(false);
          await finish(right.promise);
          expect(right.box.result?.ok).toBe(true);
          expect(st().tenant.name).toBe('Nome novo da nuvem');
          expect(st().currentUserId).not.toBeNull();
          expect(st().loginFailures).toBe(0);
        });

        it('atualização de outra loja durante o login é recusada na hora e não fica guardada', async () => {
          link();
          const right = await heldFinal();
          const res = st().applyCloudSnapshot(snapshotOfDemo('99999999-9999-4999-8999-999999999999'));
          expect(res.ok === false && res.error).toMatch(/não são da loja/);
          await finish(right.promise);
          expect(right.box.result?.ok).toBe(true);
        });

        it('fora do login o comportamento original é o mesmo (aplica na hora)', () => {
          link();
          const id = idOf1111();
          expect(st().applyCloudSnapshot(snapshotOfDemo(st().tenant.id, id)).ok).toBe(true);
          expect(st().staff.find((u) => u.id === id)!.active).toBe(false);
        });
      });
    });

    it.each([20_000, 40_000])('P2-07: gravação de %i ms não consome a espera: a mensagem e o bloqueio valem 30 s contados da confirmação', async (heldMs) => {
      await wrong(4);
      mode = 'hold';
      const fifth = startAttempt('0000');
      vi.advanceTimersByTime(heldMs);
      const parallel = await tryLogin('0000'); // nenhuma tentativa paralela durante a gravação
      expect(parallel.ok === false && parallel.error).toMatch(/Gravando/);
      expect(st().loginFailures).toBe(5);
      await finish(fifth.promise);
      expect(fifth.box.result?.ok === false && fifth.box.result.error).toBe('PIN não reconhecido. Aguarde 30s para tentar de novo.');
      // a espera informada é a que vale: ainda faltam 30 s inteiros depois da confirmação
      mode = 'auto';
      const right = await tryLogin('1111');
      expect(right.ok === false && right.error).toBe('Muitas tentativas. Aguarde 30s para tentar de novo.');
      vi.advanceTimersByTime(29_000);
      expect((await tryLogin('1111')).ok).toBe(false);
      vi.advanceTimersByTime(1_000);
      expect((await tryLogin('1111')).ok).toBe(true);
    });

    it('tela de login: PIN certo e errado ficam em "Verificando..." sem sessão nem rejeição antes do commit', async () => {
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
      // PIN certo: o mesmo "Verificando..." e nenhuma sessão até gravar
      cleanup();
      render(<LoginScreen />);
      for (const d of ['1', '1', '1', '1']) act(() => { press2(d); });
      expect(screen.queryByText(/PIN não reconhecido/)).toBeNull();
      expect(screen.getByText('Verificando...')).toBeTruthy();
      expect(st().currentUserId).toBeNull();
      for (let i = 0; i < 50 && st().loginSaving; i++) { await release(); await act(async () => { await Promise.resolve(); }); }
      await act(async () => { await Promise.resolve(); });
      expect(st().currentUserId).not.toBeNull();
      function press2(d: string) { fireEvent.click(screen.getByRole('button', { name: d })); }
    });

    it('bloqueio gravado sobrevive à reabertura; o que ficou pendente não aparece como confirmado', async () => {
      await wrong(5);
      expect(stored()?.loginLockMs).toBe(30_000);
      await reopen();
      expect(st().loginLockMs).toBe(30_000);
      expect((await tryLogin('1111')).ok).toBe(false);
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

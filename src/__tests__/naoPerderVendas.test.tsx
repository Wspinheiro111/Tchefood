// @vitest-environment jsdom
/**
 * Auditoria geral de 22/12/2026: vendas que só existiam no aparelho podiam sumir.
 * P0-3: desconectar da nuvem com fila e iniciar (ou baixar) outra loja apagava a fila sem aviso.
 * P0-4: "Restaurar seed" aparecia para o caixa em loja de verdade sem nuvem e apagava tudo.
 * P1-22: falha ao abrir os dados salvos mostrava a demonstração e a gravação seguinte cobria a loja.
 * P2-24: aparelho cheio (nada gravado) não avisava na tela.
 * GPT, rodada 1 do PR #92: não conseguir ler o aparelho nunca prova que ele está vazio.
 */
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore, salesOnlyOnThisDevice, type CloudSession } from '../store/useTcheStore';
import { BackOffice } from '../screens/BackOffice';
import { CloudAdmin, StoreAdmin } from '../screens/admin/StoreCloudAdmin';
import type { CloudSnapshot } from '../lib/sync/cloudPull';
import type { SyncEvent } from '../types';
import { expectWholeDay, sellForADay, sellOneMore, type Day } from './lojaComVendas';

const st = () => useTcheStore.getState();
const KEY = 'tchefood-state-v1';
const REAL = '33333333-3333-4333-8333-333333333333';
const OTHER = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-12-22T12:00:00.000Z';
const OWNER = '8888';
const CASHIER = '5555';
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

const session = (tenantId: string): CloudSession => ({
  url: 'https://x.supabase.co', anon_key: 'anon', email: 'a@b', access_token: 'jwt', refresh_token: 'r', expires_at: 9e9, tenant_id: tenantId,
});
const pending = (id: string): SyncEvent => ({ id, table: 'orders', op: 'UPDATE', row_id: 'o1', payload: { id: 'o1' }, created_at: NOW });
const rejected = (id: string) => ({ event: pending(id), status: 409, message: 'recusado', rejected_at: NOW });

/** A demonstração vira uma loja de verdade (id próprio), sem contas abertas. */
function realStore() {
  st().resetDemo();
  useTcheStore.setState({
    tenant: { ...st().tenant, id: REAL, name: 'Bar de Verdade' },
    staff: st().staff.map((u) => ({ ...u, tenant_id: REAL })),
    orders: st().orders.map((o) => ({ ...o, tenant_id: REAL, status: 'CLOSED' as const })),
    outbox: [],
    syncRejected: [],
    cloudLinkedTenantId: null,
  });
}
afterEach(cleanup);
const login = (pin: string) => {
  st().logout();
  expect(st().login(pin).ok).toBe(true);
};
const newStore = () =>
  st().startNewStore(
    {
      tenant: { name: 'Bar Novo', legal_name: 'Bar Novo Ltda', cnpj: '11.222.333/0001-81', state_registration: null, city: 'Pelotas', state: 'RS', default_service_fee_pct: 10 },
      owner_name: 'Zé',
      owner_pin: '4826',
    },
    { managerPin: OWNER, reason: 'Aparelho trocado de loja' },
  );
function joinOther() {
  const s = st();
  const staff = s.staff.map((u) => ({ ...u, tenant_id: OTHER }));
  const snapshot = {
    tenant: { ...s.tenant, id: OTHER }, staff, terminals: [], categories: s.categories, products: s.products, modifierGroups: s.modifierGroups,
    modifierOptions: s.modifierOptions, productModifierGroups: s.productModifierGroups, priceSchedules: [], tables: s.tables, rolePermissions: [],
    suppliers: [], supplierProductLinks: [], purchaseInvoices: [], deliveryZones: [], couriers: [],
  } as unknown as CloudSnapshot;
  return s.joinCloudStore({ session: session(OTHER), snapshot, staff, userId: staff.find((u) => u.role === 'MANAGER')!.id });
}

describe('P0-3: a fila de uma loja da nuvem não some na troca de loja', () => {
  beforeEach(() => {
    realStore();
    login(OWNER);
    expect(st().setCloudSession(session(REAL)).ok).toBe(true);
  });

  const change = { 'iniciar loja nova': newStore, 'baixar outra loja': joinOther };
  for (const [name, run] of Object.entries(change)) {
    it(`desconectado com fila: ${name} é recusado e a fila fica`, () => {
      useTcheStore.setState({ outbox: [pending('VENDA-1'), pending('VENDA-2')] });
      expect(st().setCloudSession(null).ok).toBe(true);
      const r = run();
      expect(r).toMatchObject({ ok: false });
      if (!r.ok) expect(r.error).toMatch(/2 evento.*Conecte de novo na aba Nuvem/);
      expect(st().outbox.map((e) => e.id)).toEqual(['VENDA-1', 'VENDA-2']);
      expect(st().tenant.id).toBe(REAL);
    });

    it(`desconectado com recusados: ${name} é recusado e eles ficam`, () => {
      useTcheStore.setState({ syncRejected: [rejected('RECUSADO-1')] });
      expect(st().setCloudSession(null).ok).toBe(true);
      const r = run();
      expect(r).toMatchObject({ ok: false });
      if (!r.ok) expect(r.error).toMatch(/1 evento.*recusado/);
      expect(st().syncRejected).toHaveLength(1);
    });

    it(`fila vazia: ${name} continua funcionando depois de desconectar`, () => {
      expect(st().setCloudSession(null).ok).toBe(true);
      expect(run()).toMatchObject({ ok: true });
      expect(st().tenant.id).not.toBe(REAL);
    });
  }

  it('reconectar na mesma loja segue livre com fila (é a saída que a mensagem indica)', () => {
    useTcheStore.setState({ outbox: [pending('VENDA-1')] });
    expect(st().setCloudSession(null).ok).toBe(true);
    expect(st().setCloudSession(session(REAL)).ok).toBe(true);
    expect(st().outbox).toHaveLength(1);
  });
});

describe('loja que nunca foi à nuvem', () => {
  it('a fila sem destino não segura a troca, e a tela conta as vendas que serão apagadas', () => {
    realStore();
    login(OWNER);
    useTcheStore.setState({ outbox: [pending('LOCAL-1')] });
    const closed = st().orders.length;
    expect(closed).toBeGreaterThan(1);
    expect(salesOnlyOnThisDevice(st())).toBe(closed);
    render(createElement(StoreAdmin));
    fireEvent.click(screen.getByRole('button', { name: 'Iniciar loja nova' }));
    const form = within(screen.getByRole('dialog'));
    const fill = (label: RegExp, value: string) => fireEvent.change(form.getByLabelText(label), { target: { value } });
    fill(/Nome fantasia/, 'Bar Novo');
    fill(/Nome do proprietário/, 'Zé');
    fill(/PIN do proprietário/, '4826');
    fireEvent.click(form.getByRole('button', { name: 'Continuar' }));
    expect(screen.getByText(new RegExp(`Há ${closed} vendas que só existem neste aparelho e serão apagadas`))).toBeTruthy();
    cleanup();
    expect(newStore()).toMatchObject({ ok: true });
  });

  it('ao baixar outra loja da nuvem, a tela conta as vendas que serão apagadas', async () => {
    realStore();
    login(OWNER);
    const jwt = `h.${btoa(JSON.stringify({ tenant_id: OTHER }))}.s`;
    const manager = { ...st().staff.find((u) => u.role === 'MANAGER')!, tenant_id: OTHER };
    const answer = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(body), json: async () => body });
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      answer(url.includes('/auth/v1/token') ? { access_token: jwt, refresh_token: 'r', expires_in: 3600 } : url.includes('staff_users') ? [manager] : [])));
    try {
      render(createElement(CloudAdmin));
      const fill = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
      fill(/Endereço do projeto/, 'https://x.supabase.co');
      fill(/Chave pública/, 'anon');
      fill(/E-mail/, 'a@b.c');
      fill(/^Senha/, 'x');
      fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
      expect(await screen.findByText(/Apagar este aparelho e baixar a loja/)).toBeTruthy();
      expect(screen.getByText(new RegExp(`Há ${st().orders.length} vendas que só existem neste aparelho e serão apagadas`))).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('demonstração e loja ligada à nuvem não têm o aviso', () => {
    st().resetDemo();
    useTcheStore.setState({ orders: st().orders.map((o) => ({ ...o, status: 'CLOSED' as const })) });
    expect(salesOnlyOnThisDevice(st())).toBe(0);
    realStore();
    expect(st().setCloudSession(session(REAL)).ok).toBe(true);
    expect(salesOnlyOnThisDevice(st())).toBe(0);
    st().setCloudSession(null);
    expect(salesOnlyOnThisDevice(st())).toBe(0);
  });

  it('loja nova começa sem os recusados da demonstração', () => {
    st().resetDemo();
    useTcheStore.setState({
      orders: st().orders.map((o) => ({ ...o, status: 'CLOSED' as const })),
      syncRejected: [rejected('ANTIGO')],
      cloudLinkedTenantId: null,
    });
    login(OWNER);
    expect(newStore()).toMatchObject({ ok: true });
    expect(st().syncRejected).toEqual([]);
  });
});

describe('P0-4: "Restaurar seed" só existe na demonstração', () => {
  const openConfig = () => {
    render(createElement(BackOffice));
    fireEvent.click(screen.getByRole('button', { name: /Ajustes/ }));
  };

  it('loja de verdade sem nuvem: o caixa não vê o botão e a ação é recusada', () => {
    realStore();
    login(CASHIER);
    openConfig();
    expect(screen.getByText('Fila offline-first')).toBeTruthy();
    expect(screen.queryByText('Restaurar seed')).toBeNull();
    const before = st().orders;
    expect(st().restoreDemo()).toMatchObject({ ok: false });
    expect(st().orders).toBe(before);
    expect(st().tenant.id).toBe(REAL);
  });

  it('loja de exemplo que já foi ligada à nuvem: recusada também depois de desconectar', () => {
    st().resetDemo();
    login(OWNER);
    expect(st().setCloudSession(session(st().tenant.id)).ok).toBe(true);
    expect(st().restoreDemo()).toMatchObject({ ok: false });
    expect(st().setCloudSession(null).ok).toBe(true);
    expect(st().restoreDemo()).toMatchObject({ ok: false });
  });

  it('demonstração: o botão continua funcionando', () => {
    st().resetDemo();
    login(CASHIER);
    const seeded = st().orders.length;
    useTcheStore.setState({ orders: [] });
    openConfig();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByText('Restaurar seed'));
    vi.restoreAllMocks();
    expect(st().orders).toHaveLength(seeded);
  });
});

// ---------------------------------------------------------------------------
// Abertura do app com o armazenamento ruim: cada caso é uma "abertura" nova (módulos do zero, mesmo disco).
const disk = new Map<string, unknown>();
let broken: 'não' | 'abre' | 'lê' = 'não';
let writesFail = false;
/** Chaves cuja leitura falha com o resto do banco funcionando. */
const brokenKeys = new Set<string>();
/** Chaves cuja leitura não termina enquanto estiverem aqui (ver `release`). */
const heldKeys = new Set<string>();
const heldReads: (() => void)[] = [];
function release() {
  heldKeys.clear();
  for (const go of heldReads.splice(0)) go();
}
function fakeIndexedDB() {
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => undefined,
    transaction: (_store: string, mode: IDBTransactionMode) => {
      const t: Record<string, unknown> & { oncomplete?: () => void; onabort?: () => void; onerror?: () => void } = { error: null };
      let left = 0;
      const request = (run: () => unknown, key: string) => {
        left++;
        const req: { onsuccess?: () => void; onerror?: () => void; result?: unknown; error?: unknown } = {};
        const start = () => setTimeout(() => {
          if (t.error) return; // transação abortada: o resto dela não acontece
          if ((mode === 'readonly' && (broken === 'lê' || brokenKeys.has(key))) || (mode === 'readwrite' && writesFail)) {
            req.error = t.error = new DOMException('disco com defeito', 'UnknownError');
            req.onerror?.();
            t.onerror?.();
            t.onabort?.();
            return;
          }
          req.result = run();
          req.onsuccess?.();
          setTimeout(() => { if (--left === 0) t.oncomplete?.(); }, 0);
        }, 0);
        if (mode === 'readonly' && heldKeys.has(key)) heldReads.push(start);
        else start();
        return req;
      };
      t.objectStore = () => ({
        get: (k: string) => request(() => disk.get(k), k),
        put: (v: unknown, k: string) => request(() => void disk.set(k, v), k),
        delete: (k: string) => request(() => void disk.delete(k), k),
      });
      return t;
    },
  };
  return {
    open: () => {
      const req: { onsuccess?: () => void; onerror?: () => void; result?: unknown; error?: unknown } = {};
      setTimeout(() => {
        if (broken === 'abre') {
          req.error = new DOMException('não abriu', 'UnknownError');
          req.onerror?.();
        } else {
          req.result = db;
          req.onsuccess?.();
        }
      }, 0);
      return req;
    },
  };
}
async function openApp() {
  vi.resetModules();
  const store = await import('../store/useTcheStore');
  const idb = await import('../lib/idbStorage');
  await tick(80);
  return { S: store.useTcheStore, store, idb };
}
const savedStore = (over: Record<string, unknown> = {}, version = 12) =>
  JSON.stringify({ state: { tenant: { id: REAL, name: 'Bar de Verdade' }, orders: [], outbox: [], syncRejected: [], auditLogs: [], ...over }, version });

describe('P1-22: dados salvos que não abrem nunca são cobertos pela demonstração', () => {
  beforeEach(() => {
    disk.clear();
    localStorage.clear();
    broken = 'não';
    writesFail = false;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const bad: Record<string, string> = {
    'migração que lança': savedStore({ syncRejected: [{}] }, 11),
    'texto cortado': savedStore().slice(0, -20),
  };
  for (const where of ['IndexedDB', 'localStorage'] as const) {
    for (const [name, text] of Object.entries(bad)) {
      it(`${name} (${where}): nada é gravado por cima e a tela avisa`, async () => {
        vi.stubGlobal('indexedDB', where === 'IndexedDB' ? fakeIndexedDB() : undefined);
        const read = () => (where === 'IndexedDB' ? disk.get(KEY) : localStorage.getItem(KEY));
        if (where === 'IndexedDB') disk.set(KEY, text);
        else localStorage.setItem(KEY, text);
        const { S, store, idb } = await openApp();
        expect(S.getState().hydrated).toBe(false);
        expect(idb.getStorageStatus()).toBe('failed');
        // Qualquer mudança do estado em memória (demonstração) dispara a gravação automática do persist.
        S.setState({ soundEnabled: false });
        S.getState().resetDemo();
        expect(await store.awaitPersisted()).toBe(false);
        S.persist.clearStorage();
        await tick();
        expect(read()).toBe(text);
        const { StorageGuard } = await import('../components/StorageGuard');
        render(createElement(StorageGuard));
        const alert = screen.getByRole('alertdialog').textContent;
        expect(alert).toContain('Nada foi apagado');
        expect(alert).toContain('não limpe os dados do app');
        expect(alert).toMatch(/Para o suporte: \w*Error/);
        expect(screen.getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['Recarregar']);
      });
    }
  }

  for (const how of ['abre', 'lê'] as const) {
    it(`IndexedDB que não ${how} num aparelho que já tinha dados: bloqueia, e a loja volta quando ele volta`, async () => {
      vi.stubGlobal('indexedDB', fakeIndexedDB());
      disk.set(KEY, savedStore());
      const first = await openApp();
      expect(first.S.getState().tenant.name).toBe('Bar de Verdade');
      expect(await first.store.awaitPersisted()).toBe(true);
      const good = disk.get(KEY);

      broken = how;
      const second = await openApp();
      expect(second.S.getState().hydrated).toBe(false);
      expect(second.idb.getStorageStatus()).toBe('failed');
      // O banco volta com o app ainda aberto na demonstração: a gravação automática não pode cobrir a loja.
      broken = 'não';
      second.S.setState({ soundEnabled: false });
      await tick(80);
      expect(disk.get(KEY)).toBe(good);

      const third = await openApp();
      expect(third.S.getState().hydrated).toBe(true);
      expect(third.S.getState().tenant.name).toBe('Bar de Verdade');
      expect(third.idb.getStorageStatus()).toBe('ok');
    });
  }

  it('erro de um ouvinte depois de uma abertura boa não bloqueia o app', async () => {
    vi.stubGlobal('indexedDB', fakeIndexedDB());
    disk.set(KEY, savedStore());
    const { S, idb } = await openApp();
    const off = S.persist.onFinishHydration(() => { throw new Error('ouvinte'); });
    await S.persist.rehydrate();
    off();
    await tick();
    expect(S.getState().hydrated).toBe(true);
    expect(S.getState().tenant.name).toBe('Bar de Verdade');
    expect(idb.getStorageStatus()).toBe('ok');
  });
});

/** Loja com venda fechada, conta aberta, caixa, fila e histórico (`lojaComVendas`), e o texto que o app gravou dela. */
let day: Day;
let dayText: string;
beforeAll(async () => {
  vi.stubGlobal('indexedDB', fakeIndexedDB());
  const { S, store } = await openApp();
  day = sellForADay(S);
  expect(await store.awaitPersisted()).toBe(true);
  await openApp(); // a primeira reabertura anota a loja em `cloudTenantId`; daí em diante o texto não muda mais
  dayText = String(disk.get(KEY));
  expectWholeDay(JSON.parse(dayText).state, day);
  disk.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('GPT, rodada 1 do PR #92: não conseguir ler não é aparelho vazio', () => {
  const MARK = `${KEY}::gravado`;
  const realGet = Storage.prototype.getItem;
  const realSet = Storage.prototype.setItem;
  beforeEach(() => {
    disk.clear();
    localStorage.clear();
    broken = 'não';
    writesFail = false;
    vi.stubGlobal('indexedDB', fakeIndexedDB());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    Storage.prototype.getItem = realGet;
    Storage.prototype.setItem = realSet;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  /** O navegador passa a negar o localStorage (leitura e gravação), como com o armazenamento bloqueado. */
  const denyLocalStorage = (deny: boolean) => {
    const refuse = () => { throw new DOMException('negado', 'SecurityError'); };
    Storage.prototype.getItem = deny ? refuse : realGet;
    Storage.prototype.setItem = deny ? refuse : realSet;
  };
  /** Loja com o dia em andamento, gravada pela versão anterior: está no IndexedDB e não há marca. */
  const sold = () => dayText;
  const copies = () => Object.keys(localStorage).filter((k) => k.startsWith(`${KEY}::copia`)).map((k) => JSON.parse(realGet.call(localStorage, k)!) as { v: string });
  const conflicts = () => Object.keys(localStorage).filter((k) => k.startsWith(`${KEY}::conflito`)).map((k) => JSON.parse(realGet.call(localStorage, k)!) as { v: string });
  const showGuard = async () => {
    const { StorageGuard } = await import('../components/StorageGuard');
    render(createElement(StorageGuard));
    return screen.getByRole('alertdialog');
  };
  /** Os dois toques de quem decide começar do zero. */
  const startOver = async (first: RegExp, second: RegExp) => {
    fireEvent.click(screen.getByRole('button', { name: first }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: second })); await tick(80); });
  };
  const asFirstUse = () => startOver(/primeiro uso neste aparelho/, /Continuar como aparelho novo/);
  const expectRealStore = async () => {
    const { S, idb } = await openApp();
    expect(idb.getStorageStatus()).toBe('ok');
    expect(S.getState().hydrated).toBe(true);
    expectWholeDay(S.getState(), day);
    expect(disk.get(KEY) ?? localStorage.getItem(KEY)).toBe(dayText); // o estado gravado depois de reaberto é o mesmo, inteiro
    return S;
  };

  for (const how of ['abre', 'lê'] as const) {
    for (const mark of ['sem a marca', 'com o localStorage negado'] as const) {
      it(`P0-01: IndexedDB que não ${how}, ${mark}: a demonstração não abre, nada é gravado e a loja volta`, async () => {
        disk.set(KEY, sold());
        broken = how;
        if (mark !== 'sem a marca') denyLocalStorage(true);
        const { S, store, idb } = await openApp();
        expect(S.getState().hydrated).toBe(false);
        expect(idb.getStorageStatus()).toBe('failed');
        expect(idb.loadFailure()).toMatchObject({ reason: 'unknown' });
        broken = 'não';
        denyLocalStorage(false);
        S.setState({ soundEnabled: false });
        S.getState().resetDemo();
        expect(await store.awaitPersisted()).toBe(false);
        await tick(80);
        expect(disk.get(KEY)).toBe(sold());
        expect(copies()).toEqual([]);
        await expectRealStore();
      });
    }

    it(`P0-01/P0-02: "primeiro uso" confirmado por engano com IndexedDB que não ${how}: ao voltar, a loja não é coberta`, async () => {
      disk.set(KEY, sold());
      broken = how;
      const { S, store, idb } = await openApp();
      expect((await showGuard()).textContent).toContain('não sabe se já existe uma loja salva aqui');
      await asFirstUse();
      expect(S.getState().hydrated).toBe(true);
      expect(idb.getStorageStatus()).toBe('ok');
      expect(await store.awaitPersisted()).toBe(true); // na cópia do localStorage
      expect(disk.get(KEY)).toBe(sold());
      // O banco volta com o app aberto na demonstração: a primeira gravação lê antes e para tudo.
      broken = 'não';
      S.setState({ soundEnabled: false });
      await tick(80);
      expect(disk.get(KEY)).toBe(sold());
      expect(idb.getStorageStatus()).toBe('blocked');
      expect(await store.awaitPersisted()).toBe(false);
      S.setState({ soundEnabled: true });
      await tick(80);
      expect(disk.get(KEY)).toBe(sold());
      await expectRealStore();
      expect(conflicts().length).toBeGreaterThan(0); // o que foi lançado nesse meio tempo ficou guardado
    });

    it(`"primeiro uso" por engano e app fechado antes de o banco voltar (não ${how}): abre a loja, não a cópia da demonstração`, async () => {
      disk.set(KEY, sold());
      broken = how;
      const { store } = await openApp();
      await showGuard();
      await asFirstUse();
      expect(await store.awaitPersisted()).toBe(true);
      expect(copies()).toHaveLength(1);
      broken = 'não';
      await expectRealStore();
      expect(disk.get(KEY)).toContain(day.closedId);
      expect(copies()).toEqual([]);
      expect(conflicts()).toHaveLength(1);
    });
  }

  it('volta para a versão anterior do app: a cópia do "primeiro uso" tem número menor que o da loja, e entre elas vale a última', async () => {
    // As versões anteriores não conhecem `blind`: entre o banco e a cópia, para elas vale o número maior.
    disk.set(KEY, sold());
    const before = await openApp();
    before.S.setState({ soundEnabled: true });
    await tick(80);
    const storeSeq = Number(String(disk.get(`${KEY}::seq`)).split(':')[0]);
    expect(storeSeq).toBeGreaterThan(1e12);
    const text = disk.get(KEY);
    localStorage.clear(); // aparelho sem a marca: a tela pergunta
    broken = 'abre';
    await openApp();
    await showGuard();
    await asFirstUse();
    const written = () => copies() as unknown as { seq: number; base: string | null; blind?: boolean; v: string }[];
    let last = 0;
    for (const soundEnabled of [false, true, false]) {
      const { S } = await openApp(); // reaberto a cada vez, com o banco ainda fora
      S.setState({ soundEnabled });
      await tick(80);
      expect(written()).toHaveLength(1);
      const copy = written()[0]!;
      expect(copy).toMatchObject({ base: null, blind: true });
      expect(copy.v).toContain(`"soundEnabled":${soundEnabled}`);
      expect(copy.seq).toBeGreaterThan(last);
      expect(copy.seq).toBeLessThan(storeSeq);
      last = copy.seq;
    }
    expect(disk.get(KEY)).toBe(text);
  });

  it('o banco volta antes do segundo toque: abre a loja, não a demonstração', async () => {
    disk.set(KEY, sold());
    broken = 'abre';
    const { S, idb } = await openApp();
    await showGuard();
    broken = 'não';
    await asFirstUse();
    expect(S.getState().tenant.name).toBe('Bar de Verdade');
    expect(idb.getStorageStatus()).toBe('ok');
    S.setState({ soundEnabled: false });
    await tick(80);
    expect(disk.get(KEY)).toContain(day.closedId);
    expect(disk.get(KEY)).toContain('"soundEnabled":false');
  });

  it('aparelho mesmo novo com IndexedDB que nunca abre: pergunta uma vez, trabalha na cópia e não pergunta de novo', async () => {
    broken = 'abre';
    const { S, store, idb } = await openApp();
    const alert = await showGuard();
    expect(alert.textContent).toContain('Para o suporte: StorageUnreadableError: o banco do aparelho não abriu (não abriu)');
    // Um toque só não decide nada, e dá para voltar.
    fireEvent.click(screen.getByRole('button', { name: /primeiro uso neste aparelho/ }));
    expect(S.getState().hydrated).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Voltar' }));
    expect(screen.getByRole('button', { name: 'Recarregar' })).toBeTruthy();
    await asFirstUse();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(S.getState().hydrated).toBe(true);
    S.setState({ soundEnabled: false });
    await tick(80);
    expect(await store.awaitPersisted()).toBe(true);
    expect(idb.getStorageStatus()).toBe('ok');
    const again = await openApp();
    expect(again.S.getState().hydrated).toBe(true);
    expect(again.S.getState().soundEnabled).toBe(false);
    // O banco passa a funcionar e está vazio: a cópia entra nele e o app segue.
    broken = 'não';
    again.S.setState({ soundEnabled: true });
    await tick(120);
    expect(again.idb.getStorageStatus()).toBe('ok');
    expect(disk.get(KEY)).toContain('"soundEnabled":true');
    expect(copies()).toEqual([]);
  });

  it('aparelho novo com IndexedDB bom (lido e vazio): abre direto, sem perguntar', async () => {
    const { S, idb } = await openApp();
    expect(S.getState().hydrated).toBe(true);
    expect(idb.getStorageStatus()).toBe('ok');
    S.setState({ soundEnabled: false });
    await tick(80);
    expect(disk.get(KEY)).toContain('"soundEnabled":false');
  });

  it('P0-02: aberto por uma cópia antiga, o banco volta com venda mais nova: a cópia não cobre a venda', async () => {
    disk.set(KEY, sold());
    disk.set(`${KEY}::seq`, '500:x'); // texto de uma gravação posterior à cópia
    localStorage.setItem(`${KEY}::copia::1.a`, JSON.stringify({ seq: 400, id: 'a', v: savedStore(), base: 'outro texto' }));
    broken = 'abre';
    const { S, idb } = await openApp();
    expect(S.getState().tenant.name).toBe('Bar de Verdade');
    expect(S.getState().outbox).toEqual([]);
    S.setState({ soundEnabled: false }); // só na cópia
    await tick(80);
    broken = 'não';
    S.setState({ soundEnabled: true });
    await tick(80);
    expect(disk.get(KEY)).toBe(sold());
    expect(idb.getStorageStatus()).toBe('blocked');
    await expectRealStore();
  });

  it('continuidade: cópia feita em cima do que está no banco segue valendo com ele fora, com o app aberto ou reaberto', async () => {
    disk.set(KEY, sold());
    const first = await openApp();
    await tick(80);
    writesFail = true; // a gravação falha: a venda vai para a cópia
    first.S.setState((s) => ({ outbox: [...s.outbox, pending('VENDA-2')] }));
    await tick(80);
    expect(copies()).toHaveLength(1);
    broken = 'abre';
    const second = await openApp();
    expect(second.S.getState().outbox).toHaveLength(day.pendingEventIds.length + 1);
    second.S.setState((s) => ({ outbox: [...s.outbox, pending('VENDA-3')] }));
    await tick(80);
    expect(disk.get(KEY)).not.toContain('VENDA-2');
    // Reaberto com o banco bom: vale a cópia, que nasceu do texto que está nele.
    broken = 'não';
    writesFail = false;
    const third = await openApp();
    expect(third.S.getState().outbox.map((e) => e.id)).toEqual([...day.pendingEventIds, 'VENDA-2', 'VENDA-3']);
    expect(third.idb.getStorageStatus()).toBe('ok');
    expect(conflicts()).toEqual([]);
    // E sem reabrir: o banco volta no meio do uso e a gravação seguinte entra nele.
    await tick(80);
    writesFail = true;
    third.S.setState({ soundEnabled: false });
    await tick(80);
    broken = 'abre';
    const fourth = await openApp();
    broken = 'não';
    writesFail = false;
    fourth.S.setState({ outbox: [...fourth.S.getState().outbox, pending('VENDA-4')] });
    await tick(150);
    expect(fourth.idb.getStorageStatus()).toBe('ok');
    expect(disk.get(KEY)).toContain('VENDA-4');
    expect(copies()).toEqual([]);
  });

  it('cópia da demonstração deixada por uma versão anterior que abriu com o banco fora não cobre a loja', async () => {
    disk.set(KEY, sold());
    localStorage.setItem(`${KEY}::copia::zz.velha`, JSON.stringify({ seq: Date.now(), id: 'velha', v: savedStore({ tenant: { id: 'demo', name: 'Demonstração' } }), base: null }));
    await expectRealStore();
    expect(conflicts().map((c) => c.v).join()).toContain('Demonstração');
  });

  it('mudança de estado antes de a abertura terminar não vai para o disco', async () => {
    disk.set(KEY, sold());
    vi.resetModules();
    const { useTcheStore: S } = await import('../store/useTcheStore');
    const seen = new Set<unknown>();
    const watch = setInterval(() => seen.add(disk.get(KEY)), 0);
    S.setState({ soundEnabled: false });
    await tick(120);
    clearInterval(watch);
    expect(S.getState().tenant.name).toBe('Bar de Verdade');
    for (const text of seen) expect(String(text)).toContain(day.closedId);
  });

  it('P1-01: banco lido e vazio num aparelho que já teve dados: avisa que os dados sumiram e só abre com confirmação', async () => {
    disk.set(KEY, sold());
    const first = await openApp();
    expect(await first.store.awaitPersisted()).toBe(true);
    expect(localStorage.getItem(MARK)).not.toBeNull();
    disk.delete(KEY);
    const { S, store, idb } = await openApp();
    expect(S.getState().hydrated).toBe(false);
    expect(idb.loadFailure()).toMatchObject({ reason: 'missing' });
    S.setState({ soundEnabled: false });
    await tick(80);
    expect(disk.has(KEY)).toBe(false);
    const alert = await showGuard();
    expect(alert.textContent).toContain('Os dados salvos não foram encontrados');
    expect(alert.textContent).toContain('pode haver venda que só existia neste aparelho');
    await startOver(/Começar de novo neste aparelho/, /Começar sem os dados antigos/);
    expect(S.getState().hydrated).toBe(true);
    expect(await store.awaitPersisted()).toBe(true);
    expect(disk.has(KEY)).toBe(true);
    const again = await openApp();
    expect(again.S.getState().hydrated).toBe(true);
    expect(again.idb.getStorageStatus()).toBe('ok');
  });

  it('banco lido e vazio, mas sem conseguir ler a marca: pergunta em vez de supor que é novo', async () => {
    denyLocalStorage(true);
    const { S, idb } = await openApp();
    expect(S.getState().hydrated).toBe(false);
    expect(idb.loadFailure()).toMatchObject({ reason: 'unknown' });
  });

  it('dados que não foram lidos num aparelho com a marca: sem o botão de começar do zero', async () => {
    disk.set(KEY, sold());
    localStorage.setItem(MARK, '1');
    broken = 'abre';
    const { idb } = await openApp();
    expect(idb.loadFailure()).toMatchObject({ reason: 'unreadable' });
    await showGuard();
    expect(screen.getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['Recarregar']);
  });

  it('P2-01: a marca só sai depois de o IndexedDB confirmar a exclusão', async () => {
    disk.set(KEY, sold());
    const { idb } = await openApp();
    await tick(80);
    expect(localStorage.getItem(MARK)).not.toBeNull();
    writesFail = true;
    await expect(idb.idbStorage.removeItem(KEY)).rejects.toThrow('nada foi apagado');
    expect(disk.has(KEY)).toBe(true);
    expect(localStorage.getItem(MARK)).not.toBeNull();
    writesFail = false;
    await idb.idbStorage.removeItem(KEY);
    expect(disk.has(KEY)).toBe(false);
    expect(localStorage.getItem(MARK)).toBeNull();
  });

  it('sem IndexedDB e com o localStorage negado: mesma regra', async () => {
    vi.stubGlobal('indexedDB', undefined);
    localStorage.setItem(KEY, sold());
    denyLocalStorage(true);
    const { S, idb } = await openApp();
    expect(S.getState().hydrated).toBe(false);
    expect(idb.loadFailure()).toMatchObject({ reason: 'unknown' });
    await showGuard();
    await asFirstUse();
    expect(S.getState().hydrated).toBe(true);
    denyLocalStorage(false);
    S.setState({ soundEnabled: false });
    await tick(80);
    expect(localStorage.getItem(KEY)).toBe(sold());
    expect(idb.getStorageStatus()).toBe('blocked');
    await expectRealStore();
  });

  it('demonstração embutida em outra página, com o armazenamento negado: abre direto, só na memória, e não cobre loja nenhuma', async () => {
    disk.set(KEY, sold());
    broken = 'abre';
    denyLocalStorage(true);
    const top = vi.spyOn(window, 'self', 'get').mockReturnValue({} as Window & typeof globalThis);
    const { S, idb } = await openApp();
    expect(S.getState().hydrated).toBe(true);
    expect(idb.getStorageStatus()).toBe('ok');
    // Se era só uma falta passageira e havia loja no aparelho, a primeira gravação depois dela lê antes e para tudo.
    broken = 'não';
    denyLocalStorage(false);
    S.setState({ soundEnabled: false });
    await tick(80);
    expect(disk.get(KEY)).toBe(sold());
    expect(idb.getStorageStatus()).toBe('blocked');
    // Página normal com o mesmo erro pergunta.
    broken = 'abre';
    denyLocalStorage(true);
    top.mockRestore();
    const normal = await openApp();
    expect(normal.S.getState().hydrated).toBe(false);
  });
});

describe('GPT, rodada 2 do PR #92: excluir sem confirmação, ajuste auxiliar com defeito e confirmação de uso único', () => {
  const MARK = `${KEY}::gravado`;
  const AR = 'tchefood-ar';
  const FEES = 'tchefood-owner-settings';
  const realSet = Storage.prototype.setItem;
  const realRemove = Storage.prototype.removeItem;
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    disk.clear();
    localStorage.clear();
    broken = 'não';
    writesFail = false;
    vi.stubGlobal('indexedDB', fakeIndexedDB());
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    brokenKeys.clear();
    release();
    Storage.prototype.setItem = realSet;
    Storage.prototype.removeItem = realRemove;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  /** Tudo o que o localStorage tem da chave: cópias, conflitos e marca. */
  const localOf = (key = KEY) => Object.fromEntries(Object.keys(localStorage).filter((k) => k.startsWith(key)).sort().map((k) => [k, localStorage.getItem(k)]));
  const reload = async () => {
    const app = await openApp();
    expect(app.idb.getStorageStatus()).toBe('ok');
    return app;
  };

  describe('P0-92-R2-01: a exclusão só acontece inteira', () => {
    /** O IndexedDB fica com o dia (2 contas) e a cópia de emergência com 2 vendas a mais, feitas com a gravação falhando. */
    async function newerSalesOnlyInTheCopy() {
      disk.set(KEY, dayText);
      const app = await reload();
      writesFail = true;
      const newer = sellOneMore(app.S, sellOneMore(app.S, day));
      expect(await app.store.awaitPersisted()).toBe(true); // na cópia
      expect(disk.get(KEY)).toBe(dayText);
      expect(Object.keys(localOf()).some((k) => k.startsWith(`${KEY}::copia`))).toBe(true);
      localStorage.setItem(`${KEY}::conflito::1.outra`, JSON.stringify({ seq: 1, id: 'outra', v: 'guardado antes', base: null }));
      return { app, newer };
    }
    const expectEverythingBack = async (newer: Day) => {
      broken = 'não';
      writesFail = false;
      const { S } = await reload();
      expectWholeDay(S.getState(), newer);
      expect(localOf()[`${KEY}::conflito::1.outra`]).toBeTruthy();
    };

    it('o IndexedDB cai com o app aberto: a exclusão é recusada, a cópia fica intacta e as vendas voltam', async () => {
      const { app, newer } = await newerSalesOnlyInTheCopy();
      const before = localOf();
      broken = 'lê';
      await expect(app.idb.idbStorage.removeItem(KEY)).rejects.toThrow('nada foi apagado');
      app.S.persist.clearStorage(); // o caminho do persist: não espera a resposta nem devolve o erro
      await tick(80);
      expect(errors.mock.calls.flat().join()).toContain('exclusão recusada');
      expect(localOf()).toEqual(before);
      expect(disk.get(KEY)).toBe(dayText);
      await expectEverythingBack(newer);
    });

    for (const how of ['abre', 'lê'] as const) {
      it(`app reaberto com IndexedDB que não ${how}: a exclusão é recusada antes de mexer em qualquer coisa`, async () => {
        const { newer } = await newerSalesOnlyInTheCopy();
        broken = how;
        const { S, idb } = await reload(); // aberto pela cópia
        expectWholeDay(S.getState(), newer);
        await tick(80);
        const before = localOf();
        await expect(idb.idbStorage.removeItem(KEY)).rejects.toThrow('nada foi apagado');
        expect(localOf()).toEqual(before);
        expect(disk.get(KEY)).toBe(dayText);
        // E a loja segue trabalhando: a venda seguinte também não se perde.
        const later = sellOneMore(S, newer);
        await tick(80);
        await expectEverythingBack(later);
      });
    }

    it('vendas que só estão na memória (nada grava): a recusa não as tira de lá', async () => {
      disk.set(KEY, dayText);
      const { S, idb } = await reload();
      writesFail = true;
      Storage.prototype.setItem = () => { throw new DOMException('cheio', 'QuotaExceededError'); };
      const newer = sellOneMore(S, day);
      await tick(80);
      expect(idb.storedOnlyInMemory(KEY)).toBe(true);
      await expect(idb.idbStorage.removeItem(KEY)).rejects.toThrow('nada foi apagado');
      expect(idb.storedOnlyInMemory(KEY)).toBe(true);
      expect(JSON.parse(String(await idb.idbStorage.getItem(KEY))).state.orders.map((o: { id: string }) => o.id)).toContain(newer.more[0]);
      writesFail = false;
      Storage.prototype.setItem = realSet;
      S.setState({ soundEnabled: false });
      await tick(80);
      expectWholeDay((await reload()).S.getState(), newer);
    });

    it('com o IndexedDB confirmando, sai tudo: dados, cópias, conflitos e marca', async () => {
      const { app } = await newerSalesOnlyInTheCopy();
      expect(localStorage.getItem(MARK)).not.toBeNull();
      writesFail = false;
      await app.idb.idbStorage.removeItem(KEY);
      expect([...disk.keys()].filter((k) => k.startsWith(KEY))).toEqual([]);
      expect(localOf()).toEqual({});
    });

    it('sem IndexedDB: localStorage que não apaga ou não foi lido também recusa', async () => {
      vi.stubGlobal('indexedDB', undefined);
      localStorage.setItem(KEY, dayText);
      const { idb } = await reload();
      Storage.prototype.removeItem = () => { throw new DOMException('negado', 'SecurityError'); };
      await expect((async () => idb.idbStorage.removeItem(KEY))()).rejects.toThrow('nada foi apagado');
      Storage.prototype.removeItem = realRemove;
      expect(localStorage.getItem(KEY)).toBe(dayText);
      await idb.idbStorage.removeItem(KEY);
      expect(localStorage.getItem(KEY)).toBeNull();
    });
  });

  describe('P1-92-R2-02: ajuste auxiliar que não abre para só a parte dele', () => {
    const model = (productId: string) => ({
      product_id: productId, glb_url: 'https://x/xis.glb', usdz_url: null, scale_factor: 1, real_width_cm: 20, real_depth_cm: 20, real_height_cm: 8,
      explode_animation: null, components: [], active: true,
    });
    const rule = { acquirer: 'STONE' as const, method: 'DEBIT' as const, brand: null, pct: 1.99, fixed: 0, days: 1, businessDays: true };
    /** Loja do dia com um modelo 3D, uma taxa, uma comissão e uma meta salvos pelas ações do app. */
    async function saveSettings() {
      disk.set(KEY, dayText);
      const app = await openAll();
      expect(app.S.getState().login('4826').ok).toBe(true);
      expect(app.ar.getState().saveArModel(model(day.xisId))).toMatchObject({ ok: true });
      expect(app.fees.getState().saveFeeRule(rule)).toBeNull();
      expect(app.fees.getState().setAppCommission('IFOOD', 23)).toBeNull();
      expect(app.fees.getState().setDailyGoal(1, 1500)).toBeNull();
      await tick(80);
      return { saved: { [KEY]: disk.get(KEY), [AR]: disk.get(AR), [FEES]: disk.get(FEES) }, today: { ...day, pendingEventIds: app.S.getState().outbox.map((e) => e.id) } };
    }
    async function openAll() {
      vi.resetModules();
      const { useArStore: ar } = await import('../store/useArStore');
      const { useOwnerSettings: fees } = await import('../store/useOwnerSettings');
      const store = await import('../store/useTcheStore');
      const idb = await import('../lib/idbStorage');
      await tick(80);
      return { S: store.useTcheStore, store, idb, ar, fees };
    }

    it('só o cardápio AR não abre: o PDV continua vendendo, o AR salvo não é coberto e a alteração dele é recusada', async () => {
      const { saved, today } = await saveSettings();
      brokenKeys.add(AR);
      const { S, store, idb, ar, fees } = await openAll();
      expect(idb.getStorageStatus()).toBe('ok');
      expect(idb.loadFailure()).toBeNull();
      expect(idb.settingsFailure(AR)).toMatchObject({ reason: 'unreadable' });
      expect(idb.settingsFailure(FEES)).toBeNull();
      expect(fees.getState().dailyGoals[1]).toBe(1500);
      expectWholeDay(S.getState(), today);
      // O banco volta: nada do padrão entra no lugar do que estava salvo.
      brokenKeys.clear();
      S.getState().login('4826');
      const outbox = S.getState().outbox;
      expect(ar.getState().saveArModel(model(day.sodaId))).toEqual({ ok: false, error: idb.SETTINGS_LOCKED });
      expect(ar.getState().removeArModel(day.xisId)).toEqual({ ok: false, error: idb.SETTINGS_LOCKED });
      expect(S.getState().outbox).toBe(outbox); // nem na fila da nuvem
      ar.setState({ arEvents: [] }); // qualquer mudança em memória dispara a gravação automática
      await tick(80);
      expect(disk.get(AR)).toBe(saved[AR]);
      expect(Object.keys(localOf(AR))).toEqual([`${AR}::gravado`]);
      // A operação segue: vende, grava e não aparece tela de bloqueio.
      const { StorageGuard } = await import('../components/StorageGuard');
      render(createElement(StorageGuard));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      const later = sellOneMore(S, today);
      expect(await store.awaitPersisted()).toBe(true);
      expectWholeDay(JSON.parse(String(disk.get(KEY))).state, later);
      expect(idb.getStorageStatus()).toBe('ok');
      // Aberto de novo, o modelo salvo volta e a alteração passa a valer.
      await ar.persist.rehydrate();
      expect(idb.settingsFailure(AR)).toBeNull();
      expect(ar.getState().arModels.map((m) => m.product_id)).toEqual([day.xisId]);
      expect(ar.getState().saveArModel(model(day.sodaId))).toMatchObject({ ok: true });
      await tick(80);
      expect(JSON.parse(String(disk.get(AR))).state.arModels).toHaveLength(2);
    });

    it('taxas que não abrem: as contas que usam taxa ficam paradas, nada é mudado e Tentar de novo traz as salvas', async () => {
      const { saved } = await saveSettings();
      brokenKeys.add(FEES);
      const { S, idb, fees } = await openAll();
      S.getState().login('4826');
      expect(idb.getStorageStatus()).toBe('ok');
      const { BackOffice: Office } = await import('../screens/BackOffice');
      render(createElement(Office));
      // Painel do dono: a venda do dia aparece; o que sobra depois das taxas e a meta, não.
      expect(screen.getByText('Como está o dia?')).toBeTruthy();
      expect(screen.queryByText('Meta do dia')).toBeNull();
      expect(screen.getByRole('alert').textContent).toContain('O app não conseguiu ler as metas, taxas e comissões salvas');
      for (const tab of ['Taxas e recebíveis', 'Fechamento anual', 'Clientes & Cashback']) {
        fireEvent.click(screen.getByRole('button', { name: tab }));
        expect(screen.getByRole('alert').textContent).toContain('Nada foi apagado');
        expect(within(screen.getByRole('alert')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Tentar de novo']);
      }
      const f = fees.getState();
      const before = JSON.stringify(f);
      for (const err of [
        f.setDailyGoal(1, 10), f.saveFeeRule({ ...rule, method: 'PIX' }), f.setAppCommission('IFOOD', 1), f.adoptLegacyFees(day.tenantId), f.discardLegacyFees(),
        f.restoreLegacyFees(), f.saveWinbackCampaign(f.winbackCampaign),
      ]) expect(err).toBe(idb.SETTINGS_LOCKED);
      f.removeFeeRule('x');
      f.markWinbackSent('x');
      expect(JSON.stringify(fees.getState())).toBe(before);
      await tick(80);
      expect(disk.get(FEES)).toBe(saved[FEES]);
      // Continua sem ler: o aviso continua. Quando lê, a tela volta com o que estava salvo.
      fireEvent.click(screen.getByRole('button', { name: 'Taxas e recebíveis' }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' })); await tick(80); });
      expect(screen.getByRole('alert')).toBeTruthy();
      brokenKeys.clear();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' })); await tick(80); });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(document.body.textContent).toContain('1,99%');
      expect(fees.getState().dailyGoals[1]).toBe(1500);
      expect(disk.get(FEES)).toBe(saved[FEES]);
    });

    // GPT, rodada 3 do PR #92, P2-01: com a leitura ainda correndo, a mudança era aceita e depois trocada pelo que foi lido.
    it('taxas e metas ainda abrindo: a tela espera, a mudança é recusada, e só vale depois de aplicado o que estava salvo', async () => {
      const { saved, today } = await saveSettings();
      heldKeys.add(FEES);
      const { S, store, idb, fees } = await openAll();
      S.getState().login('4826');
      expect(idb.getStorageStatus()).toBe('ok');
      expect(fees.persist.hasHydrated()).toBe(false);
      const { BackOffice: Office } = await import('../screens/BackOffice');
      render(createElement(Office));
      expect(screen.getByText('Como está o dia?')).toBeTruthy();
      expect(screen.queryByText('Meta do dia')).toBeNull();
      for (const tab of ['Painel do dono', 'Fechamento anual', 'Clientes & Cashback', 'Taxas e recebíveis']) {
        fireEvent.click(screen.getByRole('button', { name: tab }));
        expect(screen.getByRole('status').textContent).toMatch(/^Abrindo /);
        expect(screen.queryByRole('alert')).toBeNull();
      }
      const f = fees.getState();
      const before = JSON.stringify(f);
      for (const err of [
        f.setDailyGoal(1, 10), f.saveFeeRule({ ...rule, method: 'PIX' }), f.setAppCommission('IFOOD', 1), f.adoptLegacyFees(day.tenantId), f.discardLegacyFees(),
        f.restoreLegacyFees(), f.saveWinbackCampaign(f.winbackCampaign),
      ]) expect(err).toMatch(/Ainda abrindo .*Nada foi mudado/);
      f.removeFeeRule('x');
      f.markWinbackSent('x');
      expect(JSON.stringify(fees.getState())).toBe(before);
      // A operação não espera por elas.
      sellOneMore(S, today);
      expect(await store.awaitPersisted()).toBe(true);
      await act(async () => { release(); await tick(80); });
      expect(screen.queryByRole('status')).toBeNull();
      expect(document.body.textContent).toContain('1,99%');
      expect(fees.getState().dailyGoals[1]).toBe(1500);
      expect(disk.get(FEES)).toBe(saved[FEES]);
      expect(fees.getState().setDailyGoal(2, 999)).toBeNull();
      await tick(80);
      const again = await openAll();
      expect(again.fees.getState().dailyGoals).toMatchObject({ 1: 1500, 2: 999 });
    });

    it('cardápio AR ainda abrindo: idem, e nada entra na fila da nuvem', async () => {
      await saveSettings();
      heldKeys.add(AR);
      const { S, idb, ar } = await openAll();
      S.getState().login('4826');
      expect(idb.getStorageStatus()).toBe('ok');
      const { MenuAdmin } = await import('../screens/admin/MenuAdmin');
      render(createElement(MenuAdmin));
      fireEvent.click(screen.getByRole('button', { name: /3D|AR/ }));
      expect(screen.getByRole('status').textContent).toMatch(/^Abrindo os modelos 3D salvos/);
      const outbox = S.getState().outbox;
      expect(ar.getState().saveArModel(model(day.sodaId))).toMatchObject({ ok: false, error: expect.stringMatching(/Ainda abrindo/) });
      expect(ar.getState().removeArModel(day.xisId)).toMatchObject({ ok: false, error: expect.stringMatching(/Ainda abrindo/) });
      expect(S.getState().outbox).toBe(outbox);
      await act(async () => { release(); await tick(80); });
      expect(screen.queryByRole('status')).toBeNull();
      expect(ar.getState().arModels.map((m) => m.product_id)).toEqual([day.xisId]);
      expect(ar.getState().saveArModel(model(day.sodaId))).toMatchObject({ ok: true });
      await tick(80);
      const again = await openAll();
      expect(again.ar.getState().arModels.map((m) => m.product_id)).toEqual([day.xisId, day.sodaId]);
    });

    it('Tentar de novo: enquanto lê não há outro toque, e o ajuste só é liberado com o que estava salvo já na memória', async () => {
      const { saved } = await saveSettings();
      brokenKeys.add(FEES);
      const { S, idb, fees } = await openAll();
      S.getState().login('4826');
      const { SettingsGate } = await import('../components/SettingsGate');
      render(createElement(SettingsGate, { store: fees, what: 'as taxas', children: 'tela das taxas' }));
      brokenKeys.clear();
      heldKeys.add(FEES);
      const freed: unknown[] = [];
      const off = idb.subscribeStorageStatus(() => { if (!idb.settingsFailure(FEES)) freed.push(fees.getState().dailyGoals[1]); });
      fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' }));
      expect(screen.queryAllByRole('button')).toEqual([]);
      expect(screen.getByRole('status').textContent).toMatch(/^Abrindo as taxas/);
      expect(fees.getState().setDailyGoal(1, 10)).toMatch(/Ainda abrindo/);
      await act(async () => { release(); await tick(80); });
      off();
      expect(freed.length).toBeGreaterThan(0);
      expect(new Set(freed)).toEqual(new Set([1500]));
      expect(screen.getByText('tela das taxas')).toBeTruthy();
      expect(disk.get(FEES)).toBe(saved[FEES]);
    });

    it('duas aberturas ao mesmo tempo: só libera quando a última termina', async () => {
      await saveSettings();
      const { idb, fees } = await openAll();
      heldKeys.add(FEES);
      void fees.persist.rehydrate();
      await tick();
      heldKeys.clear(); // a segunda lê normalmente; a primeira segue presa
      await fees.persist.rehydrate();
      await tick();
      expect(idb.settingsFailure(FEES)).toMatchObject({ reason: 'loading' });
      expect(fees.getState().setDailyGoal(1, 10)).toMatch(/Ainda abrindo/);
      release();
      await tick(80);
      expect(idb.settingsFailure(FEES)).toBeNull();
      expect(fees.getState().setDailyGoal(1, 10)).toBeNull();
      await tick(80);
    });

    it('"não havia nada salvo" por engano: o que foi mudado não cobre o que estava salvo, e a operação não para', async () => {
      const { saved } = await saveSettings();
      localStorage.removeItem(`${FEES}::gravado`); // gravado pela versão anterior à marca
      brokenKeys.add(FEES);
      const { S, idb, fees } = await openAll();
      S.getState().login('4826');
      expect(idb.settingsFailure(FEES)).toMatchObject({ reason: 'unknown' });
      const { SettingsGate } = await import('../components/SettingsGate');
      const show = () => render(createElement(SettingsGate, { store: fees, what: 'as taxas', children: 'tela das taxas' }));
      show();
      expect(screen.queryByText('tela das taxas')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Não havia nada salvo' }));
      fireEvent.click(screen.getByRole('button', { name: 'Voltar' }));
      fireEvent.click(screen.getByRole('button', { name: 'Não havia nada salvo' }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Começar do zero' })); await tick(80); });
      expect(screen.getByText('tela das taxas')).toBeTruthy();
      expect(fees.getState().setDailyGoal(2, 999)).toBeNull();
      await tick(80);
      expect(disk.get(FEES)).toBe(saved[FEES]);
      // O banco volta no meio do uso: a mudança seguinte lê antes, para só este ajuste, e o salvo volta.
      brokenKeys.clear();
      await act(async () => { fees.getState().setDailyGoal(3, 888); await tick(80); });
      expect(disk.get(FEES)).toBe(saved[FEES]);
      expect(idb.settingsFailure(FEES)).toMatchObject({ reason: 'blocked' });
      expect(idb.getStorageStatus()).toBe('ok');
      expect(screen.getByRole('alert').textContent).toContain('a última mudança feita aqui pode não ter sido salva');
      expect(fees.getState().setDailyGoal(4, 777)).toBe(idb.SETTINGS_LOCKED);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' })); await tick(80); });
      expect(screen.getByText('tela das taxas')).toBeTruthy();
      expect(fees.getState().dailyGoals).toMatchObject({ 1: 1500, 2: null, 3: null });
      expect(disk.get(FEES)).toBe(saved[FEES]);
      expect(Object.values(localOf(`${FEES}::conflito`)).join()).toContain('999'); // o que foi mudado nesse meio tempo ficou guardado
      expect(fees.getState().setDailyGoal(4, 777)).toBeNull();
      await tick(80);
      expect(String(disk.get(FEES))).toContain('777');
    });

    it('ajuste corrompido também para só a parte dele; erro de um ouvinte depois de abrir bem não para nada', async () => {
      await saveSettings();
      const cut = String(disk.get(FEES)).slice(0, -20);
      disk.set(FEES, cut);
      const { idb, fees, ar } = await openAll();
      expect(idb.getStorageStatus()).toBe('ok');
      expect(idb.settingsFailure(FEES)).toMatchObject({ reason: 'corrupt' });
      fees.setState({ winbackContacts: [] });
      await tick(80);
      expect(disk.get(FEES)).toBe(cut);
      const off = ar.persist.onFinishHydration(() => { throw new Error('ouvinte'); });
      await ar.persist.rehydrate();
      off();
      expect(idb.settingsFailure(AR)).toBeNull();
    });

    it('a falha dos dados da operação continua bloqueando o app inteiro, com os ajustes bons', async () => {
      await saveSettings();
      brokenKeys.add(KEY);
      const { S, idb } = await openAll();
      expect(S.getState().hydrated).toBe(false);
      expect(idb.getStorageStatus()).toBe('failed');
      expect(idb.loadFailure()).toMatchObject({ reason: 'unreadable' });
      expect([idb.settingsFailure(AR), idb.settingsFailure(FEES)]).toEqual([null, null]);
    });
  });

  describe('P2-92-R2-03: a confirmação de aparelho novo vale para uma chave e uma abertura', () => {
    it('confirmado uma vez, os dados que somem depois na mesma sessão voltam a perguntar', async () => {
      disk.set(KEY, dayText);
      await reload();
      disk.clear();
      const { S, store, idb } = await openApp();
      expect(idb.loadFailure()).toMatchObject({ reason: 'missing' });
      await store.openAsNewDevice();
      await tick(80);
      expect(idb.getStorageStatus()).toBe('ok');
      expect(await store.awaitPersisted()).toBe(true);
      disk.clear();
      await S.persist.rehydrate();
      await tick();
      expect(idb.getStorageStatus()).toBe('failed');
      expect(idb.loadFailure()).toMatchObject({ reason: 'missing' });
    });

    it('também é gasta quando a abertura confirmada acha os dados', async () => {
      disk.set(KEY, dayText);
      broken = 'abre';
      const { S, store, idb } = await openApp();
      broken = 'não';
      await store.openAsNewDevice(); // o banco voltou: abre a loja
      await tick(80);
      expectWholeDay(S.getState(), day);
      disk.clear();
      await S.persist.rehydrate();
      expect(idb.loadFailure()).toMatchObject({ reason: 'missing' });
    });

    it('e quando a abertura confirmada falha', async () => {
      disk.set(KEY, dayText.slice(0, -20));
      broken = 'abre';
      const { S, store, idb } = await openApp();
      broken = 'não';
      await store.openAsNewDevice(); // o que está salvo não abre
      expect(idb.loadFailure()).toMatchObject({ reason: 'corrupt' });
      disk.clear();
      await S.persist.rehydrate();
      expect(idb.loadFailure()).toMatchObject({ reason: 'missing' });
    });

    it('sem IndexedDB: a confirmação também não fica para a abertura seguinte', async () => {
      vi.stubGlobal('indexedDB', undefined);
      const realGet = Storage.prototype.getItem;
      Storage.prototype.getItem = () => { throw new DOMException('negado', 'SecurityError'); };
      try {
        const { idb } = await openApp();
        idb.confirmNewDevice('outra-chave');
        expect(() => idb.idbStorage.getItem(KEY)).toThrow('localStorage não abriu');
        expect(idb.idbStorage.getItem('outra-chave')).toBeNull();
        expect(() => idb.idbStorage.getItem('outra-chave')).toThrow('localStorage não abriu');
      } finally {
        Storage.prototype.getItem = realGet;
      }
    });

    it('confirmar os dados da operação não confirma os ajustes auxiliares', async () => {
      broken = 'abre';
      const { store, idb } = await openApp();
      await store.openAsNewDevice();
      expect(idb.getStorageStatus()).toBe('ok');
      const { useArStore: ar } = await import('../store/useArStore');
      await tick(80);
      expect(ar.persist.hasHydrated()).toBe(true);
      expect(idb.settingsFailure(AR)).toMatchObject({ reason: 'unknown' });
    });
  });
});

describe('P2-24: aparelho sem espaço avisa, e a loja pede armazenamento protegido', () => {
  const realSet = Storage.prototype.setItem;
  beforeEach(() => {
    disk.clear();
    localStorage.clear();
    broken = 'não';
    writesFail = false;
    vi.stubGlobal('indexedDB', fakeIndexedDB());
  });
  afterEach(() => {
    vi.useRealTimers();
    Storage.prototype.setItem = realSet;
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  const fill = (full: boolean) => {
    writesFail = full;
    Storage.prototype.setItem = full ? () => { throw new DOMException('cheio', 'QuotaExceededError'); } : realSet;
  };

  it('a faixa aparece quando nada é gravado, tenta de novo sozinha e some quando volta a gravar', async () => {
    disk.set(KEY, savedStore());
    const { S, store } = await openApp();
    const { MemoryOnlyBanner, MEMORY_ONLY_WARNING, MEMORY_ONLY_RETRY_MS } = await import('../components/UnsavedStorageBanner');
    render(createElement(MemoryOnlyBanner));
    expect(screen.queryByRole('alert')).toBeNull();
    fill(true);
    vi.useFakeTimers();
    await act(async () => {
      S.setState({ soundEnabled: false });
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByRole('alert').textContent).toBe(MEMORY_ONLY_WARNING);
    // Espaço liberado e ninguém mexe no app: a tentativa da faixa grava e ela some.
    fill(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(MEMORY_ONLY_RETRY_MS + 500); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(String(disk.get(KEY))).toContain('"soundEnabled":false');
    vi.useRealTimers();
    expect(await store.awaitPersisted()).toBe(true);
  });

  it('na demonstração não há aviso', async () => {
    const { S, idb } = await openApp();
    const { MemoryOnlyBanner } = await import('../components/UnsavedStorageBanner');
    render(createElement(MemoryOnlyBanner));
    fill(true);
    await act(async () => { S.setState({ soundEnabled: false }); await tick(80); });
    expect(idb.storedOnlyInMemory(KEY)).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('requestPersistentStorage: pede uma vez, respeita o que já foi dado e nunca lança', async () => {
    const { idb } = await openApp();
    const persist = vi.fn(async () => true);
    const withStorage = (storage: unknown) => vi.stubGlobal('navigator', { storage });
    withStorage({ persisted: async () => false, persist });
    expect(await idb.requestPersistentStorage()).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
    withStorage({ persisted: async () => true, persist });
    expect(await idb.requestPersistentStorage()).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
    withStorage({ persisted: async () => { throw new Error('x'); }, persist });
    expect(await idb.requestPersistentStorage()).toBe(false);
    withStorage(undefined);
    expect(await idb.requestPersistentStorage()).toBe(false);
  });
});

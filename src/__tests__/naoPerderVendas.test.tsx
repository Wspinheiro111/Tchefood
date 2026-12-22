// @vitest-environment jsdom
/**
 * Auditoria geral de 22/12/2026: vendas que só existiam no aparelho podiam sumir.
 * P0-3: desconectar da nuvem com fila e iniciar (ou baixar) outra loja apagava a fila sem aviso.
 * P0-4: "Restaurar seed" aparecia para o caixa em loja de verdade sem nuvem e apagava tudo.
 * P1-22: falha ao abrir os dados salvos mostrava a demonstração e a gravação seguinte cobria a loja.
 * P2-24: aparelho cheio (nada gravado) não avisava na tela.
 */
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore, salesOnlyOnThisDevice, type CloudSession } from '../store/useTcheStore';
import { BackOffice } from '../screens/BackOffice';
import { CloudAdmin, StoreAdmin } from '../screens/admin/StoreCloudAdmin';
import type { CloudSnapshot } from '../lib/sync/cloudPull';
import type { SyncEvent } from '../types';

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
function fakeIndexedDB() {
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => undefined,
    transaction: (_store: string, mode: IDBTransactionMode) => {
      const t: Record<string, unknown> & { oncomplete?: () => void; onabort?: () => void; onerror?: () => void } = { error: null };
      let left = 0;
      const request = (run: () => unknown) => {
        left++;
        const req: { onsuccess?: () => void; onerror?: () => void; result?: unknown; error?: unknown } = {};
        setTimeout(() => {
          if ((mode === 'readonly' && broken === 'lê') || (mode === 'readwrite' && writesFail)) {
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
        return req;
      };
      t.objectStore = () => ({
        get: (k: string) => request(() => disk.get(k)),
        put: (v: unknown, k: string) => request(() => void disk.set(k, v)),
        delete: (k: string) => request(() => void disk.delete(k)),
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

  it('aparelho novo onde o IndexedDB nunca funcionou: abre a demonstração como antes', async () => {
    vi.stubGlobal('indexedDB', fakeIndexedDB());
    broken = 'abre';
    const { S, store, idb } = await openApp();
    expect(S.getState().hydrated).toBe(true);
    expect(idb.getStorageStatus()).toBe('ok');
    expect(await store.awaitPersisted()).toBe(true); // na cópia de emergência do localStorage
    const again = await openApp();
    expect(again.S.getState().hydrated).toBe(true);
  });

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

  it('banco que não abriu uma vez é aberto de novo na gravação seguinte', async () => {
    broken = 'abre';
    const { S } = await openApp();
    broken = 'não';
    S.setState({ soundEnabled: false });
    await tick(80);
    expect(String(disk.get(KEY))).toContain('"soundEnabled":false');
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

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
          if (t.error) return; // transação abortada: o resto dela não acontece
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
  /** Loja com venda, gravada pela versão anterior: está no IndexedDB e não há marca. */
  const sold = (over: Record<string, unknown> = {}) => savedStore({ outbox: [pending('VENDA-REAL')], ...over });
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
    expect(S.getState().tenant.name).toBe('Bar de Verdade');
    expect(S.getState().outbox.map((e) => e.id)).toContain('VENDA-REAL');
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
      expect(disk.get(KEY)).toContain('VENDA-REAL');
      expect(copies()).toEqual([]);
      expect(conflicts()).toHaveLength(1);
    });
  }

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
    expect(disk.get(KEY)).toContain('VENDA-REAL');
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
    first.S.setState({ outbox: [pending('VENDA-REAL'), pending('VENDA-2')] });
    await tick(80);
    expect(copies()).toHaveLength(1);
    broken = 'abre';
    const second = await openApp();
    expect(second.S.getState().outbox).toHaveLength(2);
    second.S.setState({ outbox: [pending('VENDA-REAL'), pending('VENDA-2'), pending('VENDA-3')] });
    await tick(80);
    expect(disk.get(KEY)).not.toContain('VENDA-2');
    // Reaberto com o banco bom: vale a cópia, que nasceu do texto que está nele.
    broken = 'não';
    writesFail = false;
    const third = await openApp();
    expect(third.S.getState().outbox.map((e) => e.id)).toEqual(['VENDA-REAL', 'VENDA-2', 'VENDA-3']);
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
    for (const text of seen) expect(String(text)).toContain('VENDA-REAL');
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
    await idb.idbStorage.removeItem(KEY);
    expect(disk.has(KEY)).toBe(true);
    expect(localStorage.getItem(MARK)).not.toBeNull();
    // Não apagou: o que ficou lá também não é coberto pela gravação seguinte.
    writesFail = false;
    await expect(idb.idbStorage.setItem(KEY, savedStore())).rejects.toThrow();
    expect(disk.get(KEY)).toContain('VENDA-REAL');
    const again = await openApp();
    await again.idb.idbStorage.removeItem(KEY);
    expect(disk.has(KEY)).toBe(false);
    expect(localStorage.getItem(MARK)).toBeNull();
  });

  it('metas, taxas e cardápio AR: sem ler, abrem com o padrão, que não cobre o que estava salvo', async () => {
    const { useOwnerSettings } = await import('../store/useOwnerSettings');
    const { useArStore } = await import('../store/useArStore');
    vi.resetModules();
    for (const name of [useOwnerSettings.persist.getOptions().name!, useArStore.persist.getOptions().name!]) {
      const { idbSettingsStorage: settings, idbStorage, getStorageStatus } = await import('../lib/idbStorage');
      disk.set(name, 'salvo');
      broken = 'lê';
      expect(await settings.getItem(name)).toBeNull();
      await settings.setItem(name, 'padrão'); // com o banco fora, só na cópia
      expect(await idbStorage.getItem(name)).toBe('padrão');
      expect(disk.get(name)).toBe('salvo');
      broken = 'não';
      await settings.setItem(name, 'padrão mudado');
      expect(disk.get(name)).toBe('salvo');
      expect(getStorageStatus()).toBe('blocked');
      vi.resetModules();
      expect(await (await import('../lib/idbStorage')).idbSettingsStorage.getItem(name)).toBe('salvo');
      vi.resetModules();
    }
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

  it('demonstração embutida em outra página, com o armazenamento negado: abre direto, só na memória', async () => {
    broken = 'abre';
    denyLocalStorage(true);
    const top = vi.spyOn(window, 'self', 'get').mockReturnValue({} as Window & typeof globalThis);
    const { S, idb } = await openApp();
    expect(S.getState().hydrated).toBe(true);
    expect(idb.getStorageStatus()).toBe('ok');
    top.mockRestore();
    // Página normal com o mesmo erro pergunta.
    const normal = await openApp();
    expect(normal.S.getState().hydrated).toBe(false);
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

/**
 * Funções separadas por plano (pedido do Will, 23/12/2026): a lista do banco e a cópia do aplicativo dizem o
 * mesmo; quem não tem plano lido fica com tudo; trocar de plano não prende serviço em aberto nem gera nota de
 * venda antiga.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_TENANT_ID } from '../data/seed';
import { NAV_ACCESS } from '../lib/navAccess';
import { missingModules, offersFor, tabInPlan, type BackOfficeTab } from '../lib/plans/backofficeTabs';
import { MODULES, MODULE_IDS, PLANS, modulesOfPlan, storeModules, withNfceSince, type PlanId, type StorePlan } from '../lib/plans/modules';
import { hasOpenTickets, navKeysOf } from '../lib/plans/usePlan';
import { fetchStorePlan } from '../lib/sync/cloudPull';
import { dueNfceCalls, nfceCallNow } from '../lib/sync/nfceEmission';
import { resetPullLoopForTests, syncOnce } from '../lib/sync/useCloudSync';
import type { FetchLike } from '../lib/sync/supabaseSync';
import { beginLocalClaim, resetClaimLedger } from '../lib/payments/claimLedger';
import { defaultServiceFeePct, hasModule, useTcheStore, type CloudSession } from '../store/useTcheStore';

const st = () => useTcheStore.getState();
const SQL = readFileSync('db/schema_planos_modulos.sql', 'utf8');
const PLAN_IDS = PLANS.map((p) => p.id);

const session = (tenantId: string): CloudSession => ({
  url: 'https://proj.supabase.co', anon_key: 'anon', email: 'loja@x', access_token: 'jwt', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, tenant_id: tenantId,
});
const planOf = (plan: PlanId | null, tenantId = st().tenant.id): StorePlan => ({
  tenant_id: tenantId, plan_id: plan, plan_name: PLANS.find((p) => p.id === plan)?.name ?? null, modules: plan ? [...modulesOfPlan(plan)] : null,
  plans: PLANS.map((p) => ({ ...p, modules: [...modulesOfPlan(p.id)] })),
});
/** Loja real ligada à nuvem, com o plano dado. */
function realStore(plan: PlanId | null): void {
  useTcheStore.setState({ cloud: session(st().tenant.id), cloudTenantId: st().tenant.id, outbox: [], syncRejected: [] });
  st().setStorePlan(planOf(plan));
}

beforeEach(() => {
  resetPullLoopForTests();
  resetClaimLedger();
  st().resetDemo();
  useTcheStore.setState({ demoPlan: null, storePlan: null, cloud: null, cloudTenantId: null });
});

// A página de vendas é conferida em landing/src/__tests__/planosDoSistema.test.ts.
describe('uma lista só: banco e aplicativo', () => {
  it('o que a migration semeia é igual à cópia do aplicativo, plano por plano', () => {
    const rows = [...SQL.matchAll(/^\s*\((\d), '([a-z0-9_]+)'\)/gm)].map((m) => ({ from: Number(m[1]), id: m[2]! }));
    expect(rows).toHaveLength(MODULE_IDS.length);
    PLAN_IDS.forEach((plan, i) => {
      const seeded = rows.filter((r) => r.from <= i + 1).map((r) => r.id).sort();
      expect(seeded, plan).toEqual([...modulesOfPlan(plan)].sort());
    });
    expect(SQL).toContain("(1, 'bistro'), (2, 'salao-pro'), (3, 'rede-eventos')");
  });

  it('os planos têm o mesmo id e o mesmo nome no aplicativo e no banco', () => {
    const admin = readFileSync('db/schema_painel_admin.sql', 'utf8');
    for (const p of PLANS) expect(admin).toContain(`('${p.id}', '${p.name}'`);
  });

  it('todo módulo citado no menu existe', () => {
    for (const n of NAV_ACCESS) for (const m of [...(n.modules ?? []), ...(n.without ? [n.without] : [])]) expect(MODULE_IDS).toContain(m);
  });
});

describe('quais módulos valem neste aparelho', () => {
  it('loja de demonstração: tudo, até escolher "ver como" um plano', () => {
    expect(st().tenant.id).toBe(DEMO_TENANT_ID);
    expect(hasModule(st(), 'kds')).toBe(true);
    st().setDemoPlan('bistro');
    expect(hasModule(st(), 'kds')).toBe(false);
    expect(hasModule(st(), 'pdv_senha')).toBe(true);
    st().setDemoPlan(null);
    expect(hasModule(st(), 'kds')).toBe(true);
  });

  it('loja real: nunca leu o plano, sem assinatura ou plano sem lista = tudo liberado', () => {
    useTcheStore.setState({ cloud: session(st().tenant.id), cloudTenantId: st().tenant.id });
    expect(storeModules(st(), false)).toBeNull();
    expect(MODULE_IDS.every((m) => hasModule(st(), m))).toBe(true);
    st().setStorePlan(planOf(null));
    expect(MODULE_IDS.every((m) => hasModule(st(), m))).toBe(true);
  });

  it('loja real não obedece ao "ver como" da demonstração', () => {
    st().setDemoPlan('bistro');
    realStore('rede-eventos');
    expect(hasModule(st(), 'kds')).toBe(true);
    st().setDemoPlan('salao-pro');
    expect(st().demoPlan).not.toBe('salao-pro');
  });

  it('plano de outra loja é ignorado, e o plano fica valendo sem sessão (aparelho sem internet)', () => {
    realStore('bistro');
    st().setStorePlan(planOf('rede-eventos', '99999999-9999-4999-8999-999999999999'));
    expect(st().storePlan?.plan_id).toBe('bistro');
    useTcheStore.setState({ cloud: null });
    expect(hasModule(st(), 'kds')).toBe(false);
    // Aparelho que passou a ser de outra loja: o plano antigo não vale para ela.
    useTcheStore.setState((s) => ({ tenant: { ...s.tenant, id: '99999999-9999-4999-8999-999999999999' } }));
    expect(hasModule(st(), 'kds')).toBe(true);
  });

  it('módulo avulso (fora da lista do plano) vale só por estar na lista da loja', () => {
    realStore('bistro');
    st().setStorePlan({ ...planOf('bistro'), modules: [...modulesOfPlan('bistro'), 'chopp', 'funcao_que_ainda_nao_existe'] });
    expect(hasModule(st(), 'chopp')).toBe(true);
    expect(navKeysOf(st())).toContain('chopp');
    expect(missingModules(st())).not.toContain('chopp');
  });
});

describe('menu e Retaguarda de cada plano', () => {
  const menu = (p: PlanId) => {
    realStore(p);
    return navKeysOf(st()).join(' ');
  };
  it('menu', () => {
    expect(menu('bistro')).toBe('map soldout caixa pickup qr delivery backoffice');
    expect(menu('salao-pro')).toBe('map soldout caixa pickup qr delivery backoffice');
    expect(menu('rede-eventos')).toBe('map kds caixa pickup ficha chopp qr delivery board backoffice');
  });

  const ALL: BackOfficeTab[] = ['owner', 'financeiro', 'annual', 'fees', 'entrega', 'dash', 'recon', 'refunds', 'waiters', 'audit', 'chopp', 'crm', 'nfce', 'purchases', 'menu', 'tables', 'staff', 'store', 'point', 'stone', 'cloud', 'printers', 'config', 'plans'];
  const tabs = (p: PlanId) => {
    realStore(p);
    return ALL.filter((t) => tabInPlan(st(), t)).join(' ');
  };
  it('abas', () => {
    expect(tabs('bistro')).toBe('entrega dash menu tables staff store cloud printers config plans');
    expect(tabs('salao-pro')).toBe('owner financeiro annual entrega dash recon waiters audit nfce menu tables staff store point stone cloud printers config plans');
    expect(tabs('rede-eventos')).toBe('owner financeiro annual fees entrega dash recon waiters audit chopp crm nfce purchases menu tables staff store point stone cloud printers config');
  });

  it('"Conheça os outros planos" mostra cada função que falta uma vez só, no primeiro plano que a tem', () => {
    realStore('bistro');
    const offers = offersFor(st());
    expect(offers.map((o) => o.plan.id)).toEqual(['salao-pro', 'rede-eventos']);
    const all = offers.flatMap((o) => o.adds);
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort()).toEqual(missingModules(st()).sort());
    for (const o of offers) for (const m of o.adds) expect(MODULES[m].from, m).toBe(o.plan.id);
  });

  it('desceu de plano com serviço em aberto: a tela fica até terminar', () => {
    realStore('bistro');
    expect(navKeysOf(st())).not.toContain('ficha');
    const now = Date.now();
    const ticket = { id: 't1', redeemed: false, voided_at: null, created_at: new Date(now - 60_000).toISOString() };
    useTcheStore.setState({ eventTickets: [ticket] as never });
    expect(navKeysOf(st())).toContain('ficha');
    // Ficha esquecida não segura a tela para sempre.
    expect(hasOpenTickets(st(), now + 25 * 60 * 60 * 1000)).toBe(false);
    useTcheStore.setState({ eventTickets: [{ ...ticket, redeemed: true }] as never });
    expect(navKeysOf(st())).not.toContain('ficha');
  });

  it('desceu de plano depois de vender na Point: "Estornos" fica no lugar da Conciliação', () => {
    realStore('bistro');
    expect(tabInPlan(st(), 'refunds')).toBe(false);
    useTcheStore.setState({ payments: [{ id: 'p', acquirer: 'MERCADO_PAGO' }] as never });
    expect(tabInPlan(st(), 'refunds')).toBe(true);
    expect(tabInPlan(st(), 'recon')).toBe(false);
    realStore('salao-pro');
    expect(tabInPlan(st(), 'refunds')).toBe(false);
  });
});

describe('taxa de serviço', () => {
  it('sem o módulo: 10% ou desligada, seja qual for o número gravado; com o módulo, o número gravado', () => {
    const withPct = (pct: number) => useTcheStore.setState((s) => ({ tenant: { ...s.tenant, default_service_fee_pct: pct } }));
    realStore('bistro');
    withPct(13);
    expect(defaultServiceFeePct(st())).toBe(10);
    withPct(0);
    expect(defaultServiceFeePct(st())).toBe(0);
    realStore('salao-pro');
    withPct(13);
    expect(defaultServiceFeePct(st())).toBe(13);
  });
});

/** Abre a mesa 1, lança um item e paga em dinheiro: a conta fecha. */
function closeOrder(): string {
  expect(st().login('1111').ok).toBe(true);
  const table = st().tables.find((t) => t.kind === 'TABLE' && t.status === 'FREE')!;
  const opened = st().openTable(table.id, 1, null);
  if (!opened.ok) throw new Error(opened.error);
  const id = opened.data.id;
  const p = st().products.find((x) => x.code === '311')!;
  expect(st().addToTray({ order_id: id, product_id: p.id, half_product_ids: [], quantity: 1, unit_price: p.price, modifiers: [], modifiers_unit_price: 0, meat_doneness: null, quick_tags: [], free_notes: '', sector: p.sector }).ok).toBe(true);
  expect(st().dispatchTray(id).ok).toBe(true);
  st().startCheckout(id);
  if (st().cloud) beginLocalClaim(`k-${id}`, id, null);
  const paid = st().registerPayment({
    orderId: id, amount: order(id).remaining_balance, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK',
    acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: `k-${id}`, item_ids: [],
  });
  if (!paid.ok) throw new Error(paid.error);
  expect(paid.data.closed).toBe(true);
  return id;
}
const order = (id: string) => st().orders.find((o) => o.id === id)!;

describe('NFC-e por plano', () => {
  it('R$ 99: a conta fecha sem nota, na demonstração e na loja real, e nada é pedido ao servidor', () => {
    st().setDemoPlan('bistro');
    const demo = closeOrder();
    expect(order(demo)).toMatchObject({ status: 'CLOSED', nfce_status: 'DISPENSADA', nfce_key: null });
    realStore('bistro');
    const real = closeOrder();
    expect(order(real)).toMatchObject({ status: 'CLOSED', nfce_status: 'DISPENSADA' });
    useTcheStore.setState({ outbox: [] });
    expect(dueNfceCalls(st(), Date.now() + 3_600_000)).toEqual([]);
    expect(st().requestNfceNow(real).ok).toBe(false);
  });

  it('subiu para o R$ 199: a venda antiga não vira nota sozinha; a nova vira', () => {
    realStore('bistro');
    const old = closeOrder();
    // Venda feita antes por um aplicativo que não conhecia os planos: ficou como "pendente".
    useTcheStore.setState((s) => ({ outbox: [], orders: s.orders.map((o) => (o.id === old ? { ...o, nfce_status: 'PENDING', closed_at: '2026-12-01T12:00:00.000Z' } : o)) }));
    st().setStorePlan(planOf('salao-pro'));
    expect(st().storePlan?.nfce_since).toBeTruthy();
    expect(dueNfceCalls(st(), Date.now() + 3_600_000)).toEqual([]);
    const fresh = closeOrder();
    useTcheStore.setState({ outbox: [] });
    expect(order(fresh).nfce_status).toBe('PENDING');
    expect(dueNfceCalls(st(), Date.now() + 3_600_000)).toEqual([{ orderId: fresh, mode: 'emit' }]);
    // Ler o mesmo plano de novo não muda a data.
    const since = st().storePlan!.nfce_since;
    st().setStorePlan(planOf('salao-pro'));
    expect(st().storePlan!.nfce_since).toBe(since);
  });

  it('desceu para o R$ 99 com a nota em processamento: continua consultando, sem pedir nota nova', () => {
    realStore('salao-pro');
    const id = closeOrder();
    useTcheStore.setState((s) => ({ outbox: [], orders: s.orders.map((o) => (o.id === id ? { ...o, nfce_status: 'PROCESSANDO' } : o)) }));
    st().setStorePlan(planOf('bistro'));
    expect(nfceCallNow(st(), id, Date.now() + 3_600_000)).toBe('consult');
    expect(tabInPlan(st(), 'nfce')).toBe(true);
  });

  it('primeira leitura de plano com NFC-e não corta venda anterior', () => {
    expect(withNfceSince(planOf('salao-pro'), null, 'agora').nfce_since).toBeNull();
    expect(withNfceSince(planOf('salao-pro'), planOf(null), 'agora').nfce_since).toBeNull();
    expect(withNfceSince(planOf('salao-pro'), planOf('bistro'), 'agora').nfce_since).toBe('agora');
    expect(withNfceSince(planOf('bistro'), { ...planOf('salao-pro'), nfce_since: 'antes' }, 'agora').nfce_since).toBeNull();
  });
});

describe('Pronto e Entregue sem a tela da cozinha', () => {
  it('marca só o que estava na etapa anterior e manda para a nuvem', () => {
    st().login('1111');
    const table = st().tables.find((t) => t.kind === 'TABLE' && t.status === 'FREE')!;
    const opened = st().openTable(table.id, 1, null);
    if (!opened.ok) throw new Error(opened.error);
    const id = opened.data.id;
    const p = st().products.find((x) => x.code === '311')!;
    st().addToTray({ order_id: id, product_id: p.id, half_product_ids: [], quantity: 1, unit_price: p.price, modifiers: [], modifiers_unit_price: 0, meat_doneness: null, quick_tags: [], free_notes: '', sector: p.sector });
    st().dispatchTray(id);
    const item = st().orderItems.find((i) => i.order_id === id)!;
    useTcheStore.setState({ outbox: [] });
    expect(st().setItemsStage([item.id], 'DELIVERED').ok).toBe(false);
    expect(st().setItemsStage([item.id], 'READY').ok).toBe(true);
    const ready = st().orderItems.find((i) => i.id === item.id)!;
    expect(ready.status).toBe('READY');
    expect(ready.prepared_at).toBeTruthy();
    expect(st().setItemsStage([item.id], 'READY').ok).toBe(false);
    expect(st().setItemsStage([item.id], 'DELIVERED').ok).toBe(true);
    expect(st().orderItems.find((i) => i.id === item.id)!.status).toBe('DELIVERED');
    expect(st().outbox).toHaveLength(2);
  });
});

describe('leitura do plano na nuvem', () => {
  const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body }) as unknown as Response;
  const cfg = { url: 'https://proj.supabase.co', anonKey: 'anon', accessToken: 'jwt', tenantId: 't' } as never;

  it('entende a resposta do banco; lista vazia vale como plano sem lista', async () => {
    const ok = await fetchStorePlan(cfg, (async () => answer({ tenant_id: 't', plan_id: 'bistro', plan_name: 'Bistrô & Lancheria', modules: ['qr_mesa'], plans: [{ id: 'bistro', name: 'B', modules: ['qr_mesa'] }] })) as FetchLike);
    expect(ok).toMatchObject({ plan_id: 'bistro', modules: ['qr_mesa'] });
    const none = await fetchStorePlan(cfg, (async () => answer({ tenant_id: 't', plan_id: null, plan_name: null, modules: [], plans: [] })) as FetchLike);
    expect(none.modules).toBeNull();
  });

  it('resposta estranha é falha, nunca um plano vazio', async () => {
    for (const body of [null, {}, { tenant_id: 't' }, { tenant_id: 't', modules: 'kds', plans: [] }, { tenant_id: 't', modules: [1], plans: [] }, { tenant_id: 't', modules: null, plans: [{ id: 'x' }] }]) {
      await expect(fetchStorePlan(cfg, (async () => answer(body)) as FetchLike), JSON.stringify(body)).rejects.toThrow();
    }
    await expect(fetchStorePlan(cfg, (async () => answer({ message: 'x' }, 404)) as FetchLike)).rejects.toThrow();
  });

  /** Nuvem falsa: responde o plano; o resto (contas, cadastros) falha com HTTP 500. */
  function cloud(plan: () => Response): { fetchFn: FetchLike; plans: () => number } {
    let n = 0;
    const fetchFn = (async (url: string) => {
      if (String(url).endsWith('/rpc/tchefood_store_plan')) {
        n += 1;
        return plan();
      }
      return answer({ message: 'fora do ar' }, 500);
    }) as unknown as FetchLike;
    return { fetchFn, plans: () => n };
  }

  it('cadastros com HTTP 500 não seguram o plano; uma leitura por minuto; "Sincronizar agora" lê na hora', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      realStore('rede-eventos');
      const c = cloud(() => answer(planOf('bistro')));
      await syncOnce(c.fetchFn);
      expect(st().storePlan?.plan_id).toBe('bistro');
      expect(c.plans()).toBe(1);
      vi.setSystemTime(Date.now() + 5_000);
      await syncOnce(c.fetchFn);
      expect(c.plans()).toBe(1);
      await syncOnce(c.fetchFn, { forcePull: true });
      expect(c.plans()).toBe(2);
      vi.setSystemTime(Date.now() + 61_000);
      await syncOnce(c.fetchFn);
      expect(c.plans()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('plano com erro (banco sem a migration, sem internet): vale o último lido e nenhum aviso aparece por isso', async () => {
    realStore('salao-pro');
    await syncOnce(cloud(() => answer({ message: 'Could not find the function' }, 404)).fetchFn);
    expect(st().storePlan?.plan_id).toBe('salao-pro');
    await syncOnce((async () => {
      throw new Error('sem internet');
    }) as unknown as FetchLike, { forcePull: true });
    expect(st().storePlan?.plan_id).toBe('salao-pro');
    expect(hasModule(st(), 'kds')).toBe(false);
  });
});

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
import { MODULES, MODULE_IDS, PLANS, modulesOfPlan, nfceInPlanAt, storeModules, type NfcePeriod, type PlanId, type StorePlan } from '../lib/plans/modules';
import { hasOpenTickets, navKeysOf } from '../lib/plans/usePlan';
import { fetchStorePlan } from '../lib/sync/cloudPull';
import { dueNfceCalls, nfceCallNow, nfceStatusByPlan } from '../lib/sync/nfceEmission';
import { resetPullLoopForTests, syncOnce } from '../lib/sync/useCloudSync';
import type { FetchLike } from '../lib/sync/supabaseSync';
import { beginLocalClaim, resetClaimLedger } from '../lib/payments/claimLedger';
import { nfceCloudLabel } from '../screens/NfceViewer';
import { defaultServiceFeePct, hasModule, useTcheStore, type CloudSession } from '../store/useTcheStore';

const st = () => useTcheStore.getState();
const SQL = readFileSync('db/schema_planos_modulos.sql', 'utf8');
const PLAN_IDS = PLANS.map((p) => p.id);

const session = (tenantId: string): CloudSession => ({
  url: 'https://proj.supabase.co', anon_key: 'anon', email: 'loja@x', access_token: 'jwt', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, tenant_id: tenantId,
});
const planOf = (plan: PlanId | null, tenantId = st().tenant.id, nfce_periods: NfcePeriod[] | null = null): StorePlan => ({
  nfce_periods,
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

  it('plano com a lista esvaziada: só a base do sistema, com uma tela para cada perfil que vende', () => {
    realStore('bistro');
    st().setStorePlan({ ...planOf('bistro'), modules: [] });
    expect(MODULE_IDS.filter((m) => hasModule(st(), m))).toEqual([]);
    expect(navKeysOf(st())).toEqual(['map', 'soldout', 'caixa', 'backoffice']);
    for (const role of ['WAITER', 'CASHIER', 'KITCHEN', 'MANAGER', 'OWNER'] as const) {
      expect(NAV_ACCESS.some((n) => navKeysOf(st()).includes(n.key) && n.roles.includes(role)), role).toBe(true);
    }
    for (const t of ['dash', 'menu', 'tables', 'staff', 'store', 'cloud'] as BackOfficeTab[]) expect(tabInPlan(st(), t), t).toBe(true);
    expect(missingModules(st())).toEqual(MODULE_IDS);
    const id = closeOrder();
    expect(order(id)).toMatchObject({ status: 'CLOSED', remaining_balance: 0 });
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

  const later = () => Date.now() + 3_600_000;
  /** A conta subiu inteira e fechou nesta hora. */
  const closedAt = (id: string, at: string, nfce_status?: string) =>
    useTcheStore.setState((s) => ({ outbox: [], orders: s.orders.map((o) => (o.id === id ? { ...o, closed_at: at, ...(nfce_status ? { nfce_status } : {}) } : o)) }));

  it('P1-97-01: vendeu no R$ 199 sem internet e desceu para o R$ 99 antes da emissão: a nota sai; a venda feita depois da troca, não', () => {
    realStore('salao-pro');
    const before = closeOrder();
    const after = closeOrder();
    closedAt(before, '2026-12-24T10:00:00.000Z');
    // Fechada depois da troca por um aparelho que ainda não sabia dela.
    closedAt(after, '2026-12-24T12:30:00.000Z');
    expect(order(after).nfce_status).toBe('PENDING');
    st().setStorePlan(planOf('bistro', undefined, [{ from: null, until: '2026-12-24T12:00:00.123456+00:00' }]));
    expect(hasModule(st(), 'nfce')).toBe(false);
    expect(dueNfceCalls(st(), later())).toEqual([{ orderId: before, mode: 'emit' }]);
    expect(st().requestNfceNow(before).ok).toBe(true);
    expect(st().requestNfceNow(after)).toMatchObject({ ok: false, error: 'Esta venda foi feita num plano sem NFC-e.' });
    expect(nfceStatusByPlan(st(), order(after))).toBe('DISPENSADA');
    // A aba continua à mão para acompanhar essa nota.
    expect(tabInPlan(st(), 'nfce')).toBe(true);
  });

  it('P2-97-02: dois aparelhos que sabem da troca em horas diferentes decidem igual, pelo relógio do servidor', () => {
    // A loja ganhou a NFC-e às 12h. O aparelho A soube na hora e fechou a venda como pendente; o B estava sem
    // internet, fechou como dispensada e só leu o plano à noite. O que chega ao servidor é igual nos dois.
    const periods: NfcePeriod[] = [{ from: null, until: '2026-12-01T00:00:00+00:00' }, { from: '2026-12-24T12:00:00+00:00', until: null }];
    const decisions = (['PENDING', 'DISPENSADA'] as const).map((known) => {
      st().resetDemo();
      useTcheStore.setState({ storePlan: null });
      realStore('bistro');
      const ids = ['2026-11-30T23:00:00.000Z', '2026-12-24T11:59:59.999Z', '2026-12-24T12:00:00.000Z', '2026-12-24T18:00:00.000Z'].map((at) => {
        const id = closeOrder();
        closedAt(id, at, known);
        return id;
      });
      st().setStorePlan(planOf('salao-pro', undefined, periods));
      const due = new Set(dueNfceCalls(st(), later(), 10).map((c) => c.orderId));
      return ids.map((id) => due.has(id));
    });
    expect(decisions[0]).toEqual([true, false, true, true]);
    expect(decisions[1]).toEqual(decisions[0]);
  });

  it('loja que sempre teve a NFC-e (sem períodos), plano nunca lido ou venda sem hora: vale o plano de agora', () => {
    realStore('salao-pro');
    expect(nfceInPlanAt(st(), '2020-01-01T00:00:00.000Z')).toBe(true);
    st().setStorePlan(planOf('bistro', undefined, [{ from: null, until: '2026-12-24T12:00:00Z' }]));
    expect(nfceInPlanAt(st(), null)).toBe(false);
    useTcheStore.setState({ storePlan: null });
    expect(nfceInPlanAt(st(), '2026-12-25T00:00:00.000Z')).toBe(true);
  });

  it('desceu para o R$ 99 com a nota em processamento: continua consultando, sem pedir nota nova', () => {
    realStore('salao-pro');
    const id = closeOrder();
    closedAt(id, '2026-12-24T12:30:00.000Z', 'PROCESSANDO');
    st().setStorePlan(planOf('bistro', undefined, [{ from: null, until: '2026-12-24T12:00:00Z' }]));
    expect(nfceCallNow(st(), id, later())).toBe('consult');
    expect(tabInPlan(st(), 'nfce')).toBe(true);
  });

  it('o plano lido fica no aparelho: fechar e abrir o aplicativo não solta as funções nem os períodos', () => {
    realStore('bistro');
    st().setStorePlan({ ...planOf('bistro', undefined, [{ from: null, until: '2026-12-24T12:00:00Z' }]), modules: [] });
    const o = useTcheStore.persist.getOptions();
    const saved = JSON.parse(JSON.stringify(o.partialize!(st()))) as Record<string, unknown>;
    const back = o.merge!(o.migrate!(saved, o.version!), { ...st(), storePlan: null }) as ReturnType<typeof st>;
    expect(back.storePlan).toEqual(st().storePlan);
    expect(hasModule(back, 'nfce')).toBe(false);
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

  it('entende a resposta do banco: null é tudo liberado, lista vazia é plano só com a base, e os períodos da NFC-e', async () => {
    const ok = await fetchStorePlan(cfg, (async () => answer({ tenant_id: 't', plan_id: 'bistro', plan_name: 'Bistrô & Lancheria', modules: ['qr_mesa'], plans: [{ id: 'bistro', name: 'B', modules: ['qr_mesa'] }] })) as FetchLike);
    expect(ok).toMatchObject({ plan_id: 'bistro', modules: ['qr_mesa'] });
    const read = (extra: object) => fetchStorePlan(cfg, (async () => answer({ tenant_id: 't', plan_id: null, plan_name: null, plans: [], ...extra })) as FetchLike);
    expect(await read({ modules: null })).toMatchObject({ modules: null, nfce_periods: null });
    const periods = [{ from: null, until: '2026-12-24T12:00:00.5+00:00' }, { from: '2026-12-25T12:00:00+00:00', until: null }];
    expect(await read({ modules: [], nfce_periods: periods })).toMatchObject({ modules: [], nfce_periods: periods });
    for (const nfce_periods of ['x', [null], [{ from: 'ontem', until: null }], [{ from: null }]]) await expect(read({ modules: null, nfce_periods })).rejects.toThrow('resposta incompleta');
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

describe('P1-01 (rodada 2 do PR 97): nota nova só com o plano confirmado pelo servidor', () => {
  const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body }) as unknown as Response;
  const T = '2026-12-24T12:00:00.000Z';
  const BEFORE = '2026-12-24T11:00:00.000Z';
  const AFTER = '2026-12-24T13:00:00.000Z';
  const downgraded = () => planOf('bistro', undefined, [{ from: null, until: T }]);
  const upgraded = () => planOf('salao-pro', undefined, [{ from: null, until: '2026-12-01T00:00:00Z' }, { from: T, until: null }]);
  /** Comanda que subiu inteira e fechou nesta hora, com a situação que o aparelho deu a ela. */
  const sell = (at: string, nfce_status = 'PENDING') => {
    const id = closeOrder();
    useTcheStore.setState((s) => ({ outbox: [], orders: s.orders.map((o) => (o.id === id ? { ...o, closed_at: at, nfce_status } : o)) }));
    return id;
  };
  /** Nuvem falsa: `plan` null = leitura do plano fora do ar; a emissão sempre responde. `log` guarda a ordem. */
  function cloud(plan: StorePlan | null, emit: () => Response = () => reply({ status: 'processing', authorized: false, environment: 'homologacao' }, 202)) {
    const c = {
      plan,
      log: [] as string[],
      onPlan: undefined as undefined | (() => void),
      fetchFn: (async (url: string, init: { body?: string }) => {
        if (String(url).endsWith('/rpc/tchefood_store_plan')) {
          c.log.push('plano');
          const answer = c.plan;
          c.onPlan?.();
          return answer ? reply(answer) : reply({ message: 'fora do ar' }, 503);
        }
        if (String(url).endsWith('/functions/v1/emit-nfce')) {
          const b = JSON.parse(init.body!) as { order_id: string; mode: string };
          c.log.push(`${b.mode} ${b.order_id}`);
          return emit();
        }
        return reply([]);
      }) as unknown as FetchLike,
      calls: () => c.log.filter((l) => l !== 'plano'),
    };
    return c;
  }
  const settled = () => useTcheStore.setState({ pullStatus: { last_pull_at: new Date().toISOString(), last_error: null, cloud_staff_unknown: 0 } });
  const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    settled();
    return () => vi.useRealTimers();
  });

  it('descida: leitura do plano fora do ar e emissão no ar não geram nota; quando a leitura volta, só sai a da venda de antes', async () => {
    realStore('salao-pro');
    const before = sell(BEFORE);
    const after = sell(AFTER);
    const c = cloud(null);
    for (let i = 0; i < 4; i += 1) {
      await syncOnce(c.fetchFn);
      pass(61_000);
    }
    expect(c.log.length).toBeGreaterThanOrEqual(4);
    expect(c.calls()).toEqual([]);
    expect([before, after].map((id) => order(id).nfce_status)).toEqual(['PENDING', 'PENDING']);
    c.plan = downgraded();
    await syncOnce(c.fetchFn);
    pass(61_000);
    await syncOnce(c.fetchFn);
    expect(new Set(c.calls())).toEqual(new Set([`emit ${before}`]));
  });

  it('subida: a venda feita depois da troca espera a leitura e sai na mesma rodada em que ela volta; a de antes, não', async () => {
    realStore('bistro');
    st().setStorePlan(planOf('bistro', undefined, [{ from: null, until: '2026-12-01T00:00:00Z' }]));
    const before = sell(BEFORE, 'DISPENSADA');
    const after = sell(AFTER, 'DISPENSADA');
    const c = cloud(null);
    await syncOnce(c.fetchFn);
    pass(61_000);
    await syncOnce(c.fetchFn);
    expect(c.calls()).toEqual([]);
    c.plan = upgraded();
    pass(61_000);
    await syncOnce(c.fetchFn);
    expect(c.calls()).toEqual([`emit ${after}`]);
    expect(nfceStatusByPlan(st(), order(before))).toBe('DISPENSADA');
  });

  it('a venda que acabou de fechar não usa a leitura de antes dela, nem espera o minuto: o plano é lido na hora e só depois a nota é pedida', async () => {
    realStore('salao-pro');
    const c = cloud(planOf('salao-pro'));
    await syncOnce(c.fetchFn);
    expect(c.log).toEqual(['plano']);
    // A loja desce de plano logo depois dessa leitura; a venda fecha a seguir, dentro do mesmo minuto.
    c.plan = downgraded();
    pass(5_000);
    const after = sell(AFTER);
    await syncOnce(c.fetchFn);
    expect(c.log).toEqual(['plano', 'plano']);
    expect(nfceStatusByPlan(st(), order(after))).toBe('DISPENSADA');
    pass(5_000);
    const before = sell(BEFORE);
    await syncOnce(c.fetchFn);
    expect(c.log.slice(2)).toEqual([`plano`, `emit ${before}`]);
  });

  it('venda que fecha enquanto o plano está sendo lido espera a leitura seguinte', async () => {
    realStore('salao-pro');
    const c = cloud(planOf('salao-pro'));
    let late = '';
    c.onPlan = () => {
      late ||= sell(AFTER);
    };
    await syncOnce(c.fetchFn);
    expect(c.log).toEqual(['plano']);
    pass(5_000);
    await syncOnce(c.fetchFn);
    expect(c.log).toEqual(['plano', 'plano', `emit ${late}`]);
  });

  it('reaberta e fechada de novo: a confirmação do primeiro encerramento não serve para o segundo', async () => {
    realStore('salao-pro');
    const id = sell(BEFORE);
    const c = cloud(planOf('salao-pro'), () => reply({ message: 'x' }, 500));
    await syncOnce(c.fetchFn);
    expect(c.log).toEqual(['plano', `emit ${id}`]);
    useTcheStore.setState((s) => ({ orders: s.orders.map((o) => (o.id === id ? { ...o, closed_at: AFTER } : o)) }));
    c.plan = null;
    pass(30_000);
    await syncOnce(c.fetchFn);
    expect(c.log.slice(2)).toEqual(['plano']);
  });

  it('nota que já existe no servidor continua andando com a leitura do plano fora do ar, mesmo com várias vendas esperando', async () => {
    realStore('salao-pro');
    const waiting = ['2026-12-20T10:00:00Z', '2026-12-20T11:00:00Z', '2026-12-20T12:00:00Z', '2026-12-20T13:00:00Z'].map((at) => sell(at));
    const known = sell(AFTER);
    const c = cloud(planOf('salao-pro'));
    st().applyNfceOutcome(known, { kind: 'document', status: 'processing', environment: 'homologacao', access_key: null, protocol: null, number: null, series: null, qrcode_url: null, danfe_path: null, issued_at: null, payload: null, issuer: null, issuer_address: null, authorized_at: null, message: null });
    // Situação que veio de outro aparelho: consulta (só leitura), nunca nota nova.
    const elsewhere = sell(AFTER, 'PROCESSANDO');
    c.plan = null;
    pass(61_000);
    await syncOnce(c.fetchFn);
    expect(new Set(c.calls().map((l) => l.split(' ')[1]))).toEqual(new Set([known, elsewhere]));
    expect(c.calls()).toContain(`consult ${elsewhere}`);
    // O botão também espera: aceita o pedido, mas a nota nova só sai com o plano confirmado.
    expect(st().requestNfceNow(waiting[0]!).ok).toBe(true);
    pass(11_000);
    await syncOnce(c.fetchFn);
    expect(c.calls().some((l) => waiting.some((id) => l.endsWith(id)))).toBe(false);
  });

  it('plano já confirmado para a venda: a nova tentativa da nota não espera outra leitura', async () => {
    realStore('salao-pro');
    const id = sell(BEFORE);
    const c = cloud(planOf('salao-pro'), () => reply({ message: 'x' }, 500));
    await syncOnce(c.fetchFn);
    c.plan = null;
    pass(61_000);
    await syncOnce(c.fetchFn);
    expect(c.log).toEqual(['plano', `emit ${id}`, 'plano', `emit ${id}`]);
  });

  it('plano apagado do aparelho depois de lido (saiu da loja e entrou de novo): a confirmação antiga não libera a nota', async () => {
    realStore('bistro');
    const id = sell(AFTER);
    const c = cloud(downgraded());
    await syncOnce(c.fetchFn);
    expect(c.log).toEqual(['plano']);
    useTcheStore.setState({ storePlan: null });
    c.plan = null;
    pass(11_000);
    await syncOnce(c.fetchFn);
    expect(c.log).toEqual(['plano', 'plano']);
    c.plan = downgraded();
    pass(11_000);
    await syncOnce(c.fetchFn);
    expect(c.calls()).toEqual([]);
    expect(nfceStatusByPlan(st(), order(id))).toBe('DISPENSADA');
  });

  it('plano de outra loja na resposta não confirma nada, e a tela diz o que a nota está esperando', async () => {
    realStore('salao-pro');
    const id = sell(BEFORE);
    const c = cloud(planOf('salao-pro', '99999999-9999-4999-8999-999999999999'));
    await syncOnce(c.fetchFn);
    expect(c.calls()).toEqual([]);
    const label = () => nfceCloudLabel(order(id), st().nfceCloud[id], false, st().pullStatus.plan_error);
    expect(label()).toBe('Aguardando confirmar o plano da loja na nuvem');
    c.plan = planOf('salao-pro');
    pass(11_000);
    await syncOnce(c.fetchFn);
    expect(c.calls()).toEqual([`emit ${id}`]);
    expect(st().pullStatus.plan_error ?? null).toBeNull();
  });
});

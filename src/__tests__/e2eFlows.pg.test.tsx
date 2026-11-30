// @vitest-environment jsdom
/**
 * Ponta a ponta no banco real: caixa da mesa (CheckoutScreen), ficha rápida (FichaRapidaScreen), retirada
 * (chargePickupOrder), entrega própria (acerto do entregador) e sincronização (flushOutbox pelo laço,
 * ensureOrderSynced, claimSupervisor), numa loja ligada à nuvem, com a regra de que todo pagamento é
 * reservado no servidor antes (startPaymentClaim → tchefood_claim_payment).
 *
 * Todo fetch do app (reserva, batimento, liberação, leitura da reserva da Point, fila) passa pelo emulador do
 * PostgREST sobre o Postgres com db/schema.sql + supabase/migrations. Só a maquininha (createDriver) é falsa.
 * A rede pode cair: antes de chegar (`block`) ou depois de o servidor gravar (`lose`, resposta perdida).
 *
 * Em todo cenário confere, no servidor e no aparelho:
 *  - nenhum pagamento aprovado sem a reserva consumida com a mesma chave (fora o dinheiro do entregador);
 *  - nenhuma chave registrada duas vezes;
 *  - toda reserva termina liberada ou consumida;
 *  - a conta fecha no servidor com saldo zero;
 *  - o registro local de reservas fica vazio só depois de o servidor confirmar (o segredo não se perde antes).
 *
 * Só roda com TCHEFOOD_PG=host:porta:usuario (ex.: /var/tmp/tfpg:5499:postgres).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPaymentTerminalDriver, TerminalResult } from '../lib/payments/drivers';
import { createSupabaseLikeDb, pgTargetFromEnv, postgrestFetch, psql, psqlFile, type EmulatorLog, type PgTarget } from '../../db/tests/postgrestEmulator';

const createDriver = vi.fn();
vi.mock('../lib/payments/drivers', async (orig) => {
  const real = await orig<typeof import('../lib/payments/drivers')>();
  return { ...real, createDriver: (...a: unknown[]) => createDriver(...a) };
});

const { useTcheStore } = await import('../store/useTcheStore');
const { CheckoutScreen } = await import('../screens/CheckoutScreen');
const { FichaRapidaScreen } = await import('../screens/FichaRapidaScreen');
const { chargePickupOrder } = await import('../lib/pickupCharge');
const { syncOnce } = await import('../lib/sync/useCloudSync');
const { startPaymentClaim } = await import('../lib/payments/claimFlow');
const { claimPayment, retryPendingClaimReleases } = await import('../lib/payments/paymentClaim');
const { superviseSettledClaims, resetClaimSupervisor } = await import('../lib/payments/claimSupervisor');
const ledger = await import('../lib/payments/claimLedger');
const { clearReviewHold, getReviewHold, getReviewHoldByKey, setReviewHold, purgeReviewHolds } = await import('../lib/payments/reviewHolds');
const { HoldNotChargedButton } = await import('../components/StuckClaims');
const { stoneEvidence } = await import('../lib/payments/drivers');
const { FakeStoneLedger } = await import('./stoneFakeLedger');
const { useToast } = await import('../components/ui');
const { submitRefundedWriteOff, isRefundReopenedOrder, syncOrderFromServer, RefundReopenedOrders } = await import('../components/PointRefund');
const { listPointPayments } = await import('../lib/payments/pointPaymentsServer');
const { keptSaleCents, writeOffsByOrder } = await import('../lib/reports');
/** Mensagens de toast desde o começo do teste (o que o operador viu). */
const toastLog: string[] = [];
useToast.subscribe((s: { toasts: Array<{ id: unknown; kind: string; text: string }> }, prev: { toasts: Array<{ id: unknown }> }) => {
  for (const t of s.toasts) if (!prev.toasts.some((p) => p.id === t.id)) toastLog.push(`${t.kind}: ${t.text}`);
});
const toasts = () => toastLog;

const target = pgTargetFromEnv();
// Um banco por processo: outra execução da suíte ao mesmo tempo (npm test com TCHEFOOD_PG) não apaga este no meio.
const DB = `tchefood_e2e_flows_${process.pid}`;
const ROOT = join(__dirname, '..', '..');
const TENANT = '17171717-1717-4717-8717-171717171717';
const st = () => useTcheStore.getState();

const OWNER_PIN = '4826';
const MANAGER_PIN = '7391';
const CASHIER_PIN = '5162';
const MANAGER = { managerPin: MANAGER_PIN, reason: 'Teste ponta a ponta' };

function applySchema(t: PgTarget, db: string): void {
  createSupabaseLikeDb(t, db);
  psqlFile(t, join(ROOT, 'db', 'schema.sql'), db);
  const dir = join(ROOT, 'supabase', 'migrations');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) psqlFile(t, join(dir, f), db);
}

function sql(q: string): string {
  const r = psql(target!, q, DB);
  if (!r.ok) throw new Error(r.message ?? 'sql');
  return r.out;
}

// ---------------------------------------------------------------- rede

const emulatorLog: EmulatorLog[] = [];
const net = {
  down: false,
  /** RPCs/tabelas cuja próxima resposta se perde DEPOIS de o servidor gravar. */
  lose: [] as string[],
  /** RPCs/tabelas cujo próximo pedido não chega ao servidor. */
  block: [] as string[],
  calls: [] as string[],
  /** Roda DEPOIS de o servidor gravar e ANTES de a resposta chegar ao aparelho (uma vez por nome). */
  after: {} as Record<string, (() => Promise<void>) | undefined>,
};

function installFetch() {
  const base = postgrestFetch(target!, DB, { role: 'authenticated', tenant_id: TENANT, sub: 'device' }, emulatorLog);
  const fake = async (url: string, init: { method: string; headers?: Record<string, string>; body?: string }) => {
    const path = new URL(url).pathname.replace(/^\/rest\/v1\//, '');
    const name = path.replace(/^rpc\//, '');
    net.calls.push(name);
    if (net.down) throw new TypeError('Failed to fetch');
    const b = net.block.indexOf(name);
    if (b >= 0) {
      net.block.splice(b, 1);
      throw new TypeError('Failed to fetch');
    }
    const l = net.lose.indexOf(name);
    const res = await base(url, { ...init, headers: init.headers ?? {} } as never);
    const hook = net.after[name];
    if (hook) {
      delete net.after[name];
      await hook();
    }
    if (l >= 0) {
      net.lose.splice(l, 1);
      throw new TypeError('network connection lost');
    }
    return res;
  };
  vi.stubGlobal('fetch', fake);
}

// ---------------------------------------------------------------- helpers

function login(pin: string) {
  const r = st().login(pin);
  if (!r.ok) throw new Error(r.error);
}
function ok<T>(r: { ok: true; data: T } | { ok: false; error: string }): T {
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

/** Uma volta do laço de sincronização (a mesma função do app), com o fetch global. */
async function syncRound() {
  await syncOnce(undefined, { forcePull: false });
}
async function expectSynced(step: string) {
  for (let i = 0; i < 4 && st().outbox.length > 0; i += 1) await syncRound();
  const rej = (st().syncRejected ?? []).map((r) => `${r.event.table}/${r.event.op}: ${r.message}`);
  expect(rej, step).toEqual([]);
  expect(st().outbox.map((e) => `${e.table}/${e.op}`), step).toEqual([]);
}
/** Laço do supervisor e das liberações pendentes, até nada mudar. */
async function settleLoops(now = Date.now()) {
  resetClaimSupervisor();
  for (let i = 0; i < 3; i += 1) {
    await retryPendingClaimReleases(undefined, now, true);
    await superviseSettledClaims(undefined, now, true);
  }
}

let productId = '';
let productPrice = 0;

interface ServerPayment { id: string; key: string; status: string; amount: string; method: string; acquirer: string }
function serverPayments(orderId: string): ServerPayment[] {
  const out = sql(`SELECT coalesce(json_agg(json_build_object('id', id, 'key', idempotency_key, 'status', status, 'amount', amount, 'method', method, 'acquirer', acquirer) ORDER BY created_at), '[]') FROM payments WHERE order_id = '${orderId}'`);
  return JSON.parse(out) as ServerPayment[];
}
function serverClaims(orderId: string): Array<{ key: string; status: string; amount_cents: number; consumed_payment_id: string | null }> {
  const out = sql(`SELECT coalesce(json_agg(json_build_object('key', idempotency_key, 'status', status, 'amount_cents', amount_cents, 'consumed_payment_id', consumed_payment_id) ORDER BY created_at), '[]') FROM payment_claims WHERE order_id = '${orderId}'`);
  return JSON.parse(out);
}
const serverOrder = (orderId: string) => sql(`SELECT status || ' ' || remaining_balance FROM orders WHERE id = '${orderId}'`);

/**
 * As invariantes de todo cenário. `courierKeys`: chaves do dinheiro do entregador (única exceção sem reserva).
 */
function expectInvariants(orderId: string, opts: { closed?: boolean } = {}) {
  const pays = serverPayments(orderId);
  const claims = serverClaims(orderId);
  const approved = pays.filter((p) => p.status === 'APPROVED');
  // Nenhuma chave aprovada duas vezes.
  const keys = approved.map((p) => p.key);
  expect(new Set(keys).size, `chaves repetidas em ${orderId}`).toBe(keys.length);
  // Todo aprovado com a reserva consumida pela mesma chave (exceto entrega-<id>).
  for (const p of approved) {
    if (p.key.startsWith('entrega-')) continue;
    const c = claims.find((x) => x.key === p.key);
    expect(c, `pagamento ${p.key} sem reserva`).toBeDefined();
    expect(c!.status, `reserva de ${p.key}`).toBe('consumed');
    expect(c!.consumed_payment_id).toBe(p.id);
    expect(c!.amount_cents).toBe(Math.round(Number(p.amount) * 100));
  }
  // Nenhuma reserva aberta sobrando.
  expect(claims.filter((c) => c.status === 'open').map((c) => c.key), 'reservas abertas').toEqual([]);
  // O aparelho: nada pendente desta conta.
  expect(ledger.inFlightClaims().filter((c) => c.order_id === orderId).map((c) => `${c.key}:${c.state}`), 'registro local').toEqual([]);
  expect(ledger.pendingReleases().filter((c) => c.order_id === orderId).map((c) => c.key), 'liberações pendentes').toEqual([]);
  // Local e servidor com os mesmos pagamentos aprovados.
  const local = st().payments.filter((p) => p.order_id === orderId && p.status === 'APPROVED').map((p) => p.idempotency_key).sort();
  expect(local).toEqual([...keys].sort());
  if (opts.closed !== false) {
    expect(serverOrder(orderId)).toBe('CLOSED 0.00');
    expect(st().orders.find((o) => o.id === orderId)!.status).toBe('CLOSED');
  }
}

function fakeDriver(acquirer: 'STONE' | 'PAGBANK', result: (amount: number) => TerminalResult | Promise<TerminalResult>) {
  const d = {
    acquirer, mode: 'SMARTPOS_EMBEDDED', terminal: null,
    charge: vi.fn(async (req: { amount: number }) => result(req.amount)),
    print: vi.fn(async () => undefined),
    abort: vi.fn(),
  };
  return d as unknown as IPaymentTerminalDriver & { charge: ReturnType<typeof vi.fn> };
}
let nsuSeq = 100000;
const approved = (acquirer: 'STONE' | 'PAGBANK' = 'STONE') => (): TerminalResult => {
  nsuSeq += 1;
  return {
    status: 'APPROVED', acquirer, acquirer_cnpj: acquirer === 'STONE' ? '16501555000157' : '08561701000101', card_brand: 'VISA', nsu: String(nsuSeq),
    authorization_code: `A${nsuSeq}`, terminal_serial: `${acquirer}-01`, terminal_id: null, masked_pan: '**** 1234',
  } as TerminalResult;
};

function openTableWith(n: number, qty = 1): string {
  login(CASHIER_PIN);
  const mesa = st().tables.find((t) => t.number === n)!;
  const order = ok(st().openTable(mesa.id, 2, null));
  for (let i = 0; i < qty; i++) {
    ok(st().addToTray({ order_id: order.id, product_id: productId, half_product_ids: [], quantity: 1, unit_price: productPrice, modifiers: [], modifiers_unit_price: 0, meat_doneness: null, quick_tags: [], free_notes: '', sector: 'KITCHEN' }));
  }
  ok(st().dispatchTray(order.id));
  ok(st().startCheckout(order.id));
  return order.id;
}

const chargeButton = () => screen.getByRole('button', { name: /^(Enviar para maquininha|Cobrar na SmartPOS|Receber) R\$/ });

async function renderCheckout(orderId: string) {
  render(<CheckoutScreen orderId={orderId} onBack={() => undefined} onClosed={() => undefined} />);
  await waitFor(() => expect((chargeButton() as HTMLButtonElement).disabled).toBe(false), { timeout: 10_000 });
}
/** A tela relê a reserva da nuvem a cada 5 s (POINT_RESERVATION_POLL_MS). */
async function waitForReservationRead() {
  const before = net.calls.filter((c) => c === 'tchefood_point_reservation').length;
  await waitFor(() => expect(net.calls.filter((c) => c === 'tchefood_point_reservation').length).toBeGreaterThan(before), { timeout: 8_000 });
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
}
async function clickCharge() {
  await act(async () => {
    fireEvent.click(chargeButton());
  });
}
function chooseMethod(label: RegExp) {
  fireEvent.click(screen.getByRole('button', { name: label }));
}
function freeValue(v: string) {
  fireEvent.click(screen.getByRole('button', { name: /Valor livre/ }));
  fireEvent.change(screen.getByPlaceholderText('0,00'), { target: { value: v } });
}

// ---------------------------------------------------------------- testes

(target ? describe : describe.skip)('fluxos de pagamento ponta a ponta no banco real', () => {
  beforeAll(async () => {
    applySchema(target!, DB);
    sql(`INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${TENANT}', 'Loja E2E', 'Loja E2E Ltda', '11222333000181');`);
    installFetch();
    try { localStorage.clear(); } catch { /* sem armazenamento */ }
    ledger.resetClaimLedger();
    st().resetDemo();
    useTcheStore.setState({ orders: st().orders.map((o) => (o.status === 'OPEN' || o.status === 'PAYING' ? { ...o, status: 'CLOSED' as const } : o)) });
    login('8888');
    ok(st().startNewStore(
      {
        tenant: { name: 'Bar E2E', legal_name: 'E2E Comércio Ltda', cnpj: '11.222.333/0001-81', state_registration: null, city: 'Pelotas', state: 'RS', default_service_fee_pct: 10 },
        owner_name: 'Dona',
        owner_pin: OWNER_PIN,
        cloud: { url: 'http://cloud.test', anon_key: 'anon', email: 'loja@test', access_token: 'jwt', refresh_token: 'r', expires_at: 9e9, tenant_id: TENANT },
      },
      { managerPin: '8888', reason: 'Sair da demonstração' },
    ));
    await expectSynced('loja nova');
    login(OWNER_PIN);
    ok(st().saveStaff({ name: 'Gerente Ana', role: 'MANAGER', pin_code: MANAGER_PIN, active: true }));
    ok(st().saveStaff({ name: 'Caixa Bia', role: 'CASHIER', pin_code: CASHIER_PIN, active: true }));
    const cat = ok(st().saveCategory({ name: 'Pratos', sort_order: 1, icon_name: null, active: true }));
    const p = ok(st().saveProduct({
      category_id: cat.id, code: '301', name: 'Carreteiro', description: null, price: 40, sector: 'KITCHEN', available: true, active: true,
      requires_meat_doneness: false, allows_half_and_half: false, ncm: '19022000', cfop: '5102', csosn_cst: '102', unit: 'UN',
      cost_price: 0, stock_quantity: 0, barcode: null,
    }));
    productId = p.id;
    productPrice = p.price;
    for (let n = 1; n <= 9; n++) ok(st().saveTable({ number: n, label: `Mesa ${n}`, area: 'Salão', capacity: 4, active: true }));
    await expectSynced('equipe, cardápio e mesas');
  }, 120_000);

  afterAll(() => {
    psql({ ...target!, db: 'postgres' }, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE);`);
  });

  beforeEach(() => {
    net.down = false;
    net.lose.length = 0;
    net.block.length = 0;
    net.calls.length = 0;
    toastLog.length = 0;
    createDriver.mockReset();
    resetClaimSupervisor();
  });
  afterEach(() => {
    cleanup();
  });

  it('caixa da mesa, dinheiro: reserva, registra, sobe, consome e fecha a conta zerada', async () => {
    const id = openTableWith(1);
    await renderCheckout(id);
    chooseMethod(/Dinheiro/);
    await clickCharge();
    await waitFor(() => expect(st().payments.filter((p) => p.order_id === id && p.status === 'APPROVED')).toHaveLength(1));
    // A reserva foi pedida antes do registro; a chave é a do pagamento.
    const key = st().payments.find((p) => p.order_id === id)!.idempotency_key!;
    expect(net.calls.indexOf('tchefood_claim_payment')).toBeGreaterThanOrEqual(0);
    expect(serverClaims(id).map((c) => `${c.key}:${c.status}`)).toEqual([`${key}:open`]);
    // Antes de subir: o registro local fica (settled) com o segredo.
    expect(ledger.localClaim(key)).toMatchObject({ state: 'settled' });
    expect(ledger.localClaim(key)!.release_token).toMatch(/^[0-9a-f]{64}$/);
    // Divisão igual por 2: a segunda cota. Como o app: o laço sobe o 1º pagamento (consome a reserva) e a tela relê a
    // reserva (a cada 5 s). A 2ª cota antes disso: teste abaixo.
    await expectSynced('1º pagamento');
    expect(serverClaims(id).map((c) => c.status)).toEqual(['consumed']);
    await waitForReservationRead();
    await clickCharge();
    await waitFor(() => expect(st().payments.filter((p) => p.order_id === id && p.status === 'APPROVED'), toasts().join(' | ')).toHaveLength(2));
    await expectSynced('pagamento e fechamento');
    await settleLoops();
    expectInvariants(id);
  }, 60_000);

  it('caixa da mesa, 2ª cota logo depois da 1ª (antes do laço subir): a reserva já paga aqui não conta duas vezes', async () => {
    // Antes (r10): CheckoutScreen.charge descontava de novo a reserva aberta do 1º pagamento (mesma chave, aprovada
    // aqui), que o saldo local já tinha descontado. Agora o caixa exclui as chaves pagas aqui (withoutClaimsPaidHere,
    // a regra de reservationExceeds) e o servidor aceita a 2ª cota (ensureOrderSynced sobe a fila antes).
    const id = openTableWith(2);
    await renderCheckout(id);
    chooseMethod(/Dinheiro/);
    await clickCharge();
    await waitFor(() => expect(st().payments.filter((p) => p.order_id === id && p.status === 'APPROVED')).toHaveLength(1));
    await waitForReservationRead();
    await clickCharge();
    try {
      await waitFor(() => expect(st().payments.filter((p) => p.order_id === id && p.status === 'APPROVED'), toasts().join(' | ')).toHaveLength(2), { timeout: 3_000 });
    } finally {
      // Fecha a conta pelo caminho que funciona, para não sobrar reserva.
      await expectSynced('limpeza');
      await waitForReservationRead();
      if (st().payments.filter((p) => p.order_id === id && p.status === 'APPROVED').length < 2) await clickCharge();
      await waitFor(() => expect(st().orders.find((o) => o.id === id)!.status).toBe('CLOSED'));
      await expectSynced('limpeza 2');
      await settleLoops();
    }
  }, 60_000);

  it('2ª cota pelo fluxo de reserva (sem a tela), logo depois da 1ª: ensureOrderSynced sobe a 1ª antes e o servidor aceita', async () => {
    // O servidor e o fluxo de reserva (sem a tela) também aceitam a 2ª cota logo depois da 1ª.
    const id = openTableWith(2);
    const pay = async () => {
      const amount = st().orders.find((o) => o.id === id)!.remaining_balance / (serverPayments(id).length === 0 && st().payments.filter((p) => p.order_id === id).length === 0 ? 2 : 1);
      const key = crypto.randomUUID();
      const c = await startPaymentClaim(true, { orderId: id, key, method: 'CASH', acquirer: 'CASH_DESK', amount });
      expect(c, JSON.stringify(c)).toMatchObject({ ok: true });
      ok(st().registerPayment({ orderId: id, amount, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: key, item_ids: [] }));
      if (c.ok) { c.handle.settle(); c.handle.leave(); }
    };
    await pay();
    expect(st().outbox.some((e) => e.table === 'payments')).toBe(true);
    await pay();
    await expectSynced('duas cotas');
    await settleLoops();
    expectInvariants(id);
  }, 60_000);

  it('caixa da mesa, dividido: dinheiro (valor livre) + Stone no resto; nada sem reserva, conta fecha zerada', async () => {
    const id = openTableWith(3, 2);
    const total = st().orders.find((o) => o.id === id)!.remaining_balance;
    await renderCheckout(id);
    freeValue('30');
    chooseMethod(/Dinheiro/);
    await clickCharge();
    await waitFor(() => expect(st().payments.filter((p) => p.order_id === id && p.status === 'APPROVED'), toasts().join(' | ')).toHaveLength(1));
    await expectSynced('dinheiro parcial');
    await waitForReservationRead();
    // Resto na Stone (SmartPOS): reserva STONE antes da maquininha; a maquininha só é chamada com a reserva aberta.
    const seen: string[] = [];
    createDriver.mockImplementation(() => fakeDriver('STONE', () => {
      seen.push(serverClaims(id).filter((c) => c.status === 'open').map((c) => `${c.amount_cents}`).join(','));
      return approved('STONE')();
    }));
    chooseMethod(/Crédito/);
    fireEvent.click(screen.getByRole('button', { name: /SmartPOS Embarcado/ }));
    freeValue((total - 30).toFixed(2).replace('.', ','));
    await clickCharge();
    await waitFor(() => expect(st().orders.find((o) => o.id === id)!.status, toasts().join(' | ')).toBe('CLOSED'));
    expect(seen).toEqual([String(Math.round((total - 30) * 100))]);
    await expectSynced('Stone e fechamento');
    await settleLoops();
    expectInvariants(id);
    expect(serverPayments(id).map((p) => `${p.method}/${p.acquirer}`)).toEqual(['CASH/CASH_DESK', 'CREDIT/STONE']);
  }, 60_000);

  function counterSale(qty = 1): string {
    login(CASHIER_PIN);
    return ok(st().createCounterSale([{ product_id: productId, quantity: qty, modifiers: [], meat_doneness: null }])).id;
  }
  async function openSaleInFicha() {
    render(<FichaRapidaScreen />);
    const box = await screen.findByText('Vendas aguardando pagamento');
    const btns = box.parentElement!.querySelectorAll('button');
    fireEvent.click(btns[btns.length - 1]!);
  }
  const cobrar = () => screen.getByRole('button', { name: /^Cobrar R\$/ });

  it('ficha rápida: cartão recusado libera a reserva; depois dinheiro; outra venda no cartão aprovado', async () => {
    const a = counterSale();
    createDriver.mockImplementation(() => fakeDriver('STONE', () => ({ status: 'DECLINED', acquirer: 'STONE', reason: 'Saldo insuficiente', terminal_serial: 'STONE-01', terminal_id: null }) as TerminalResult));
    await openSaleInFicha();
    fireEvent.click(screen.getByRole('button', { name: /Crédito/ }));
    await act(async () => { fireEvent.click(cobrar()); });
    await waitFor(() => expect(serverClaims(a).map((c) => c.status), toasts().join(' | ')).toEqual(['released']), { timeout: 10_000 });
    expect(st().payments.filter((p) => p.order_id === a).map((p) => p.status)).toEqual(['DECLINED']);
    fireEvent.click(screen.getByRole('button', { name: /Dinheiro/ }));
    await act(async () => { fireEvent.click(cobrar()); });
    await waitFor(() => expect(st().orders.find((o) => o.id === a)!.status, toasts().join(' | ')).toBe('CLOSED'));
    await expectSynced('ficha: recusa e dinheiro');
    await settleLoops();
    expectInvariants(a);
    expect(serverPayments(a).map((p) => p.status).sort()).toEqual(['APPROVED', 'DECLINED']);
    cleanup();

    const b = counterSale(2);
    createDriver.mockImplementation(() => fakeDriver('STONE', approved('STONE')));
    await openSaleInFicha();
    fireEvent.click(screen.getByRole('button', { name: /Crédito/ }));
    await act(async () => { fireEvent.click(cobrar()); });
    await waitFor(() => expect(st().orders.find((o) => o.id === b)!.status, toasts().join(' | ')).toBe('CLOSED'));
    await expectSynced('ficha: cartão');
    await settleLoops();
    expectInvariants(b);
    expect(st().eventTickets.filter((t) => t.order_id === b)).toHaveLength(2);
  }, 60_000);

  const pickupLine = () => ({ product_id: productId, quantity: 1, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' });

  it('retirada (senha) no caixa: dinheiro e Stone pelo chargePickupOrder', async () => {
    login(CASHIER_PIN);
    const cash = ok(st().createPickupOrder({ lines: [pickupLine()], fulfillment: 'TAKEOUT', customerName: 'Ana' }));
    const r1 = await chargePickupOrder({ orderId: cash.id, method: 'CASH', chassis: 'STONE', cashGiven: 50, kitchenPreview: false });
    expect(r1).toMatchObject({ status: 'APPROVED' });
    createDriver.mockImplementation(() => fakeDriver('STONE', approved('STONE')));
    const card = ok(st().createPickupOrder({ lines: [pickupLine()], fulfillment: 'TAKEOUT', customerName: 'Bia' }));
    const r2 = await chargePickupOrder({ orderId: card.id, method: 'DEBIT', chassis: 'STONE', kitchenPreview: false });
    expect(r2).toMatchObject({ status: 'APPROVED' });
    await expectSynced('senhas');
    await settleLoops();
    expectInvariants(cash.id);
    expectInvariants(card.id);
  }, 60_000);

  it('entrega própria paga na entrega: dinheiro do entregador no acerto (sem reserva, entrega-<id>) fecha a conta no servidor', async () => {
    login(OWNER_PIN);
    const zone = ok(st().saveDeliveryZone({ name: 'Centro', fee: 6, eta_minutes: 30, active: true }));
    const courier = ok(st().saveCourier({ name: 'Juca', phone: '53999990000', fee_per_delivery: 5, active: true }));
    login(CASHIER_PIN);
    if (!st().cashSessions.some((c) => c.status === 'OPEN')) ok(st().openCashSession(50));
    const delivery = { customerName: 'Maria', phone: '53 98888-7777', address: 'Rua XV, 10', reference: '', zoneId: zone.id, changeFor: null };
    const onDelivery = ok(st().createPickupOrder({ lines: [pickupLine()], fulfillment: 'DELIVERY', customerName: 'Maria', delivery: { ...delivery, payOnDelivery: true } }));
    await expectSynced('pedido de entrega');
    const d = st().ownDeliveries.find((x) => x.order_id === onDelivery.id)!;
    ok(st().setOwnDeliveryStatus(d.id, 'READY'));
    ok(st().dispatchOwnDeliveries([d.id], courier.id));
    ok(st().setOwnDeliveryStatus(d.id, 'DELIVERED'));
    // Acerto antes de a marcação de entregue subir: o pagamento espera por ela na fila.
    ok(st().settleCourier(courier.id, { payFromDrawer: true, auth: MANAGER }));
    await expectSynced('acerto');
    await settleLoops();
    expectInvariants(onDelivery.id);
    expect(serverPayments(onDelivery.id).map((p) => p.key)).toEqual([`entrega-${d.id}`]);
    expect(serverClaims(onDelivery.id)).toEqual([]);
  }, 60_000);

  it('dois aparelhos na mesma conta: com a Stone reservando o saldo todo, a reserva do outro recebe TF003; depois fecha uma vez só', async () => {
    const id = openTableWith(4);
    const total = st().orders.find((o) => o.id === id)!.remaining_balance;
    let finish!: (r: TerminalResult) => void;
    const pending = new Promise<TerminalResult>((r) => { finish = r; });
    createDriver.mockImplementation(() => fakeDriver('STONE', () => pending));
    await renderCheckout(id);
    fireEvent.click(screen.getByRole('button', { name: /SmartPOS Embarcado/ }));
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Crédito/);
    await clickCharge();
    await waitFor(() => expect(serverClaims(id).map((c) => c.status)).toEqual(['open']));
    // Aparelho B (outro operador, a mesma conta, o mesmo servidor): tenta o dinheiro do saldo todo.
    const other = await claimPayment({ orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount: total, releaseToken: ledger.generateReleaseToken() });
    expect(other).toMatchObject({ ok: false, code: 'TF003' });
    // E 1 centavo também: o saldo livre é zero.
    const cent = await claimPayment({ orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount: 0.01, releaseToken: ledger.generateReleaseToken() });
    expect(cent).toMatchObject({ ok: false, code: 'TF003' });
    await act(async () => { finish(approved('STONE')()); });
    await waitFor(() => expect(st().orders.find((o) => o.id === id)!.status, toasts().join(' | ')).toBe('CLOSED'));
    await expectSynced('Stone do aparelho A');
    // Depois de fechada: o outro aparelho recebe "conta fechada" (TF002) ou "sem saldo" — nunca uma reserva.
    const late = await claimPayment({ orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount: total, releaseToken: ledger.generateReleaseToken() });
    expect(late.ok).toBe(false);
    await settleLoops();
    expectInvariants(id);
    expect(serverClaims(id)).toHaveLength(1);
  }, 60_000);

  it('rede cai no meio da reserva: resposta perdida, a nova tentativa (mesma chave e segredo) devolve a mesma reserva', async () => {
    login(CASHIER_PIN);
    const o = ok(st().createPickupOrder({ lines: [pickupLine()], fulfillment: 'TAKEOUT', customerName: 'Rede' }));
    net.lose.push('tchefood_claim_payment');
    const r = await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false });
    expect(r, toasts().join(' | ')).toMatchObject({ status: 'APPROVED' });
    expect(net.calls.filter((c) => c === 'tchefood_claim_payment')).toHaveLength(2);
    expect(serverClaims(o.id)).toHaveLength(1);
    await expectSynced('rede: resposta perdida');
    await settleLoops();
    expectInvariants(o.id);
  }, 60_000);

  it('rede cai no meio da reserva duas vezes: não recebe, libera com o segredo, e a próxima cobrança fecha', async () => {
    login(CASHIER_PIN);
    const o = ok(st().createPickupOrder({ lines: [pickupLine()], fulfillment: 'TAKEOUT', customerName: 'Rede 2' }));
    net.lose.push('tchefood_claim_payment', 'tchefood_claim_payment');
    const r = await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('ERROR');
    expect(st().payments.filter((p) => p.order_id === o.id)).toHaveLength(0);
    // A reserva foi criada no servidor (as respostas se perderam): a liberação com o segredo a encerra.
    await waitFor(() => expect(serverClaims(o.id).map((c) => c.status)).toEqual(['released']), { timeout: 10_000 });
    const r2 = await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false });
    expect(r2, toasts().join(' | ')).toMatchObject({ status: 'APPROVED' });
    await expectSynced('rede: duas perdas');
    await settleLoops();
    // Pendência da 1ª reserva: liberada, mas "não existe" não vale aqui (a reserva existia); sai do registro.
    expectInvariants(o.id);
    expect(serverClaims(o.id).map((c) => c.status).sort()).toEqual(['consumed', 'released']);
  }, 60_000);

  it('recusa da maquininha sem internet para liberar: a liberação pendente (com o segredo) sobrevive ao reabrir o app e termina quando a rede volta', async () => {
    login(CASHIER_PIN);
    const o = ok(st().createPickupOrder({ lines: [pickupLine()], fulfillment: 'TAKEOUT', customerName: 'Reabre' }));
    createDriver.mockImplementation(() => fakeDriver('STONE', () => {
      net.down = true; // a rede cai enquanto a maquininha recusa
      return { status: 'DECLINED', acquirer: 'STONE', reason: 'Cartão recusado', terminal_serial: 'STONE-01', terminal_id: null } as TerminalResult;
    }));
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('DECLINED');
    const key = st().payments.find((p) => p.order_id === o.id)!.idempotency_key!;
    await waitFor(() => expect(ledger.pendingRelease(key)?.last_error ?? null).not.toBeNull(), { timeout: 10_000 });
    expect(serverClaims(o.id).map((c) => c.status)).toEqual(['open']);
    // "Reabrir o app": o registro está no armazenamento do aparelho, com o segredo.
    const saved = JSON.parse(localStorage.getItem(`tchefood.paymentClaims.v2:r:${key}`) ?? 'null') as { key: string; release_token: string | null; final?: boolean } | null;
    expect(saved?.release_token).toMatch(/^[0-9a-f]{64}$/);
    expect(saved?.final).toBe(false);
    // O DECLINED espera a liberação (o servidor recusaria com TF010 com a reserva aberta).
    net.down = false;
    await syncRound();
    expect(st().outbox.some((e) => e.table === 'payments' && e.row_id === st().payments.find((p) => p.idempotency_key === key)!.id)).toBe(true);
    await settleLoops(Date.now() + 60_000);
    expect(serverClaims(o.id).map((c) => c.status)).toEqual(['released']);
    expect(ledger.pendingRelease(key)).toBeNull();
    const r2 = await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false });
    expect(r2, toasts().join(' | ')).toMatchObject({ status: 'APPROVED' });
    await expectSynced('reabrir: recusa e dinheiro');
    await settleLoops();
    expectInvariants(o.id);
  }, 60_000);

  it('envio do pagamento com a resposta perdida: a fila reenvia e o servidor não registra duas vezes', async () => {
    const id = openTableWith(5);
    const o = st().orders.find((x) => x.id === id)!;
    const c = await startPaymentClaim(true, { orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount: o.remaining_balance });
    expect(c.ok).toBe(true);
    const key = ledger.inFlightClaims().find((x) => x.order_id === id)!.key;
    ok(st().registerPayment({ orderId: id, amount: o.remaining_balance, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: key, item_ids: [] }));
    if (c.ok) { c.handle.settle(); c.handle.leave(); }
    net.lose.push('tchefood_register_payment');
    await syncRound();
    expect(st().outbox.some((e) => e.table === 'payments')).toBe(true);
    await expectSynced('reenvio');
    await settleLoops();
    expectInvariants(id);
  }, 60_000);

  it('TF010: pagamento sem reserva é recusado no aparelho e, forjado na fila, pelo servidor; nada entra', async () => {
    const id = openTableWith(6);
    const o = st().orders.find((x) => x.id === id)!;
    const input = { orderId: id, amount: o.remaining_balance, method: 'CASH' as const, status: 'APPROVED' as const, terminal_id: null, acquirer: 'CASH_DESK' as const, acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: crypto.randomUUID(), item_ids: [] };
    // O aparelho não registra pagamento sem a reserva local (registerPayment confere o registro de reservas).
    expect(st().registerPayment(input).ok).toBe(false);
    await expectSynced('conta');
    // Fila forjada / versão anterior: o servidor recusa com TF010.
    const pay = {
      id: crypto.randomUUID(), order_id: id, tenant_id: TENANT, waiter_id: st().currentUserId, terminal_id: null, amount: o.remaining_balance, tip_amount: 0,
      method: 'CASH', status: 'APPROVED', acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null,
      terminal_serial: null, idempotency_key: input.idempotency_key, created_at: new Date().toISOString(),
    };
    const res = await fetch('http://cloud.test/rest/v1/rpc/tchefood_register_payment', { method: 'POST', headers: {}, body: JSON.stringify({ p_payment: pay }) } as never);
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(JSON.parse(text).code).toBe('TF010');
    expect(serverPayments(id).filter((p) => p.status === 'APPROVED')).toEqual([]);
    expect(serverOrder(id)).not.toMatch(/^CLOSED/);
  }, 60_000);

  it('TF013: reserva liberada antes de o pagamento subir; o servidor recusa, o supervisor tira o pagamento e trava a conta', async () => {
    const id = openTableWith(7);
    const o = st().orders.find((x) => x.id === id)!;
    const c = await startPaymentClaim(true, { orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount: o.remaining_balance });
    expect(c.ok).toBe(true);
    const lc = ledger.inFlightClaims().find((x) => x.order_id === id)!;
    ok(st().registerPayment({ orderId: id, amount: o.remaining_balance, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: lc.key, item_ids: [] }));
    if (c.ok) { c.handle.settle(); c.handle.leave(); }
    // Liberada no servidor com o segredo deste aparelho (outra aba) antes da fila subir.
    sql(`BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"tenant_id":"${TENANT}","sub":"device"}', true);
         SELECT tchefood_release_payment_claim('${lc.key}', '${st().currentUserId}', '${lc.release_token}', 'Liberada por outra aba no teste'); COMMIT;`);
    for (let i = 0; i < 3 && st().outbox.length > 0; i += 1) await syncRound();
    expect((st().syncRejected ?? []).some((r) => r.event.table === 'payments' && r.event.payload.idempotency_key === lc.key)).toBe(true);
    await settleLoops();
    expect(serverPayments(id).filter((p) => p.status === 'APPROVED')).toEqual([]);
    expect(st().payments.filter((p) => p.order_id === id && p.status === 'APPROVED')).toEqual([]);
    expect(getReviewHold(id)?.code).toMatch(/CLAIM_RELEASED|PAYMENT_REJECTED/);
    // O segredo continua no aparelho (para o estorno confirmado no servidor).
    expect(ledger.localClaim(lc.key)?.release_token ?? ledger.pendingRelease(lc.key)?.release_token ?? null).toMatch(/^[0-9a-f]{64}$/);
    clearReviewHold(id);
    useTcheStore.setState((s) => ({ syncRejected: (s.syncRejected ?? []).filter((r) => r.event.payload.order_id !== id) }));
  }, 60_000);

  it('desconto depois de pagamento parcial: abaixo do pago é recusado aqui; com reserva aberta, recusado aqui (leitura) e no servidor (TF012)', async () => {
    const id = openTableWith(8, 2);
    await renderCheckout(id);
    freeValue('60');
    chooseMethod(/Dinheiro/);
    await clickCharge();
    await waitFor(() => expect(st().payments.filter((p) => p.order_id === id && p.status === 'APPROVED'), toasts().join(' | ')).toHaveLength(1));
    await expectSynced('parcial');
    cleanup();
    const o = () => st().orders.find((x) => x.id === id)!;
    login(CASHIER_PIN);
    // Abaixo do já pago: recusado no aparelho (TOTAL_BELOW_PAID).
    const below = st().applyDiscount(id, o().total_amount - 50, MANAGER);
    expect(below.ok).toBe(false);
    // Reserva aberta para o resto (Stone em andamento): desconto que deixaria o saldo abaixo do reservado.
    const rest = o().remaining_balance;
    const c = await startPaymentClaim(true, { orderId: id, key: crypto.randomUUID(), method: 'CREDIT', acquirer: 'STONE', amount: rest });
    expect(c.ok).toBe(true);
    const { fetchPointReservation } = await import('../lib/sync/cloudPull');
    const { rememberServerReservation } = await import('../lib/payments/pointReservation');
    const read = await fetchPointReservation({ url: 'http://cloud.test', anonKey: 'anon', accessToken: 'jwt' }, (u, i) => fetch(u, i), id);
    rememberServerReservation(id, read.reservedCents, read.claims ?? []);
    const local = st().applyDiscount(id, 5, MANAGER);
    expect(local.ok).toBe(false);
    // Sem leitura recente (outro aparelho, leitura velha): o aparelho deixa, o servidor recusa com TF012.
    rememberServerReservation(id, 0, [], Date.now() - 120_000);
    const blind = st().applyDiscount(id, 5, MANAGER);
    expect(blind.ok).toBe(true);
    for (let i = 0; i < 3 && st().outbox.length > 0; i += 1) await syncRound();
    const rej = (st().syncRejected ?? []).filter((r) => r.event.payload?.id === id || r.event.payload?.order_id === id);
    expect(rej.map((r) => r.message).join(' ')).toMatch(/reserv/i);
    // Fim: a Stone recusa, a reserva sai. A conta fica com a recusa do desconto para o gerente resolver.
    if (c.ok) { c.handle.noCharge('teste'); c.handle.leave(); }
    await waitFor(() => expect(serverClaims(id).filter((x) => x.status === 'open')).toEqual([]), { timeout: 10_000 });
    // A recusa do desconto prende só esta conta; sai da lista para não afetar os outros cenários.
    useTcheStore.setState((s) => ({ syncRejected: (s.syncRejected ?? []).filter((r) => r.event.payload?.id !== id && r.event.payload?.order_id !== id) }));
    for (let i = 0; i < 3 && st().outbox.length > 0; i += 1) await syncRound();
  }, 60_000);

  it('sem rede nenhuma na reserva: nada no servidor; a liberação pendente "não existe" só sai depois de 3 leituras em 2 min+', async () => {
    login(CASHIER_PIN);
    const o = ok(st().createPickupOrder({ lines: [pickupLine()], fulfillment: 'TAKEOUT', customerName: 'Sem rede' }));
    await expectSynced('pedido');
    net.block.push('tchefood_claim_payment', 'tchefood_claim_payment');
    const r = await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('ERROR');
    expect(serverClaims(o.id)).toEqual([]);
    await waitFor(() => expect(ledger.pendingReleases().filter((x) => x.order_id === o.id)).toHaveLength(1), { timeout: 10_000 });
    const t0 = Date.now();
    await settleLoops(t0);
    expect(ledger.pendingReleases().filter((x) => x.order_id === o.id), 'ainda dentro dos 2 min').toHaveLength(1);
    await settleLoops(t0 + 180_000);
    expect(ledger.pendingReleases().filter((x) => x.order_id === o.id)).toEqual([]);
    const r2 = await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false });
    expect(r2, toasts().join(' | ')).toMatchObject({ status: 'APPROVED' });
    await expectSynced('sem rede: dinheiro');
    await settleLoops();
    expectInvariants(o.id);
  }, 60_000);

  it('app cai no meio da cobrança na Stone: a reserva fica aberta (outro recebe TF003), o segredo fica; vencida, o gerente libera e a conta fecha', async () => {
    const id = openTableWith(9);
    const total = st().orders.find((o) => o.id === id)!.remaining_balance;
    createDriver.mockImplementation(() => fakeDriver('STONE', () => new Promise<TerminalResult>(() => undefined)));
    await renderCheckout(id);
    fireEvent.click(screen.getByRole('button', { name: /SmartPOS Embarcado/ }));
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Crédito/);
    await clickCharge();
    await waitFor(() => expect(serverClaims(id).map((c) => c.status)).toEqual(['open']));
    const lc = ledger.inFlightClaims().find((c) => c.order_id === id)!;
    // "App fechou": a tela sai e a memória de "rodando aqui" se perde; o registro persistido fica.
    cleanup();
    ledger.detachLocalClaim(lc.key);
    useTcheStore.setState({ pendingCharges: [] } as never);
    await settleLoops();
    expect(ledger.localClaim(lc.key)?.release_token).toBe(lc.release_token);
    expect(serverClaims(id).map((c) => c.status)).toEqual(['open']);
    const other = await claimPayment({ orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount: total, releaseToken: ledger.generateReleaseToken() });
    expect(other).toMatchObject({ ok: false, code: 'TF003' });
    // O gerente ainda não libera (prazo + espera): TF011.
    const { releasePaymentClaimManager } = await import('../lib/payments/paymentClaim');
    login(MANAGER_PIN);
    const early = await releasePaymentClaimManager(lc.key, MANAGER_PIN, 'Maquininha sem resposta, conferi o extrato');
    expect(early).toMatchObject({ ok: false, active: true });
    // O tempo passa (prazo de 90 s + 5 min sem batimento).
    sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE payment_claims SET active_until = now() - interval '10 minutes', created_at = created_at - interval '10 minutes' WHERE idempotency_key = '${lc.key}'; COMMIT;`);
    const rel = await releasePaymentClaimManager(lc.key, MANAGER_PIN, 'Maquininha sem resposta, conferi o extrato');
    expect(rel).toMatchObject({ ok: true });
    expect(serverClaims(id).map((c) => c.status)).toEqual(['released']);
    // O registro local sai depois de 3 leituras ausentes em 2 min+.
    const t0 = Date.now();
    await settleLoops(t0);
    await settleLoops(t0 + 60_000);
    await settleLoops(t0 + 180_000);
    expect(ledger.localClaim(lc.key)).toBeNull();
    login(CASHIER_PIN);
    await renderCheckout(id);
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Dinheiro/);
    await clickCharge();
    await waitFor(() => expect(st().orders.find((o) => o.id === id)!.status, toasts().join(' | ')).toBe('CLOSED'));
    await expectSynced('depois da liberação');
    await settleLoops();
    expectInvariants(id);
  }, 60_000);

  // Auditoria #75, rodada 12 (P0-75-38 / P2-75-09): a pendência nativa da Stone é encerrada e confirmada no livro da
  // maquininha ANTES de a reserva ser liberada no servidor. Enquanto não é, a reserva continua lá e nenhum outro aparelho
  // consegue cobrar a conta. O servidor é o banco de verdade; o livro nativo é o simulado (stoneFakeLedger.ts).
  it('Stone nativa: retorno tardio durante a liberação => a reserva NÃO sai do servidor e o outro aparelho recebe TF003; encerrada e confirmada, libera', async () => {
    const id = openTableWith(9);
    const total = st().orders.find((o) => o.id === id)!.remaining_balance;
    createDriver.mockImplementation(() => fakeDriver('STONE', () => new Promise<TerminalResult>(() => undefined)));
    await renderCheckout(id);
    fireEvent.click(screen.getByRole('button', { name: /SmartPOS Embarcado/ }));
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Crédito/);
    await clickCharge();
    await waitFor(() => expect(serverClaims(id).map((c) => c.status)).toEqual(['open']));
    const lc = ledger.inFlightClaims().find((c) => c.order_id === id)!;
    // "App fechou" no meio da cobrança; na volta, a recuperação deixou a trava de conferência com a pendência do livro
    // (cobrança sem retorno, versão 4).
    cleanup();
    ledger.detachLocalClaim(lc.key);
    useTcheStore.setState({ pendingCharges: [] } as never);
    const book = new FakeStoneLedger();
    book.put({ id: 'r-e2e', key: lc.key, state: 'lost', rev: 4 });
    (window as unknown as Record<string, unknown>).StoneBridge = book.bridge();
    const otherDevice = (amount = total) => claimPayment({ orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount, releaseToken: ledger.generateReleaseToken() });
    try {
      purgeReviewHolds(id);
      const hold = setReviewHold({
        order_id: id, amount: total, reason: 'Sem resposta da maquininha', code: 'TIMEOUT', method: 'CREDIT', acquirer: 'STONE', idempotency_key: lc.key, item_ids: [],
        evidence: stoneEvidence({ id: 'r-e2e', request_id: 'r-e2e', state: 'lost', rev: 4, idempotency_key: lc.key } as never),
      });
      // 1) A Stone devolve a aprovação tardia no instante em que o operador libera.
      book.beforeSettle = () => book.lateReturn('r-e2e');
      net.calls.length = 0;
      const onCleared = vi.fn();
      render(<HoldNotChargedButton hold={hold} label="Mesa 9" onCleared={onCleared} />);
      fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' }));
      await waitFor(() => expect(getReviewHoldByKey(lc.key)?.evidence?.ledger_rev).toBe('5'));
      await settleLoops();
      expect(net.calls.filter((c) => c.includes('release_payment_claim'))).toEqual([]);
      expect(serverClaims(id).map((c) => c.status)).toEqual(['open']);
      expect(onCleared).not.toHaveBeenCalled();
      // Outro aparelho tenta cobrar a mesma conta enquanto a pendência nativa não está encerrada: o servidor recusa.
      expect(await otherDevice()).toMatchObject({ ok: false, code: 'TF003' });
      expect(await otherDevice(0.01)).toMatchObject({ ok: false, code: 'TF003' });
      // 2) O livro não consegue gravar o encerramento: a reserva também não sai.
      cleanup();
      book.beforeSettle = null;
      book.saveFails = true;
      render(<HoldNotChargedButton hold={getReviewHoldByKey(lc.key)!} label="Mesa 9" onCleared={onCleared} />);
      fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' }));
      await waitFor(() => expect(book.settleCalls).toHaveLength(2));
      expect(net.calls.filter((c) => c.includes('release_payment_claim'))).toEqual([]);
      expect(serverClaims(id).map((c) => c.status)).toEqual(['open']);
      expect(await otherDevice()).toMatchObject({ ok: false, code: 'TF003' });
      // 3) Conferido de novo na versão atual (estornado na maquininha, nada ficou cobrado): o livro encerra e confirma, e
      //    só então a reserva é liberada no servidor.
      cleanup();
      book.saveFails = false;
      book.afterSettle = () => expect(serverClaims(id).map((c) => c.status)).toEqual(['open']);
      render(<HoldNotChargedButton hold={getReviewHoldByKey(lc.key)!} label="Mesa 9" onCleared={onCleared} />);
      fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' }));
      await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(book.get('r-e2e')).toMatchObject({ state: 'delivered', rev: 6, resolvedRev: 5 });
      expect(serverClaims(id).map((c) => c.status)).toEqual(['released']);
      expect(getReviewHoldByKey(lc.key)).toBeNull();
      // Rodada 14 (P0-75-38): o servidor soube da versão encerrada antes de liberar. A reserva saiu, mas o valor continua
      // RETIDO na conta, sem prazo: o encerramento local não prova que a Stone não cobrou. Outro aparelho não cobra o saldo.
      expect(sql(`SELECT seen_rev || '|' || settled_rev || '|' || retained FROM stone_claim_native WHERE idempotency_key = '${lc.key}'`)).toBe('5|5|true');
      expect(await otherDevice()).toMatchObject({ ok: false, code: 'TF003' });
      sql(`UPDATE stone_claim_native SET retained_at = retained_at - interval '2 hours' WHERE idempotency_key = '${lc.key}'`);
      expect(await otherDevice()).toMatchObject({ ok: false, code: 'TF003' });
      // O gerente confere o extrato da Stone e libera o valor retido com o PIN (liberação manual de risco, registrada).
      const { releaseStoneRisk } = await import('../lib/payments/stoneCentral');
      // (PIN errado e bloqueio por tentativas: db/tests/stoneRetorno.pg.test.ts; aqui contaria para o bloqueio dos testes seguintes.)
      const freed = await releaseStoneRisk(lc.key, 'r-e2e', 5, MANAGER_PIN, 'Conferido no extrato da Stone');
      expect(freed, JSON.stringify(freed)).toMatchObject({ ok: true });
      expect(Number(sql(`SELECT tchefood_point_reserved_cents('${TENANT}', '${id}', NULL)`))).toBe(0);
      expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_RISK_RELEASED' AND metadata->>'idempotency_key' = '${lc.key}'`))).toBe(1);
    } finally {
      delete (window as unknown as Record<string, unknown>).StoneBridge;
    }
    // Com a reserva liberada e o valor retido liberado pelo gerente, a conta volta a poder ser cobrada (aqui, no dinheiro) e fecha uma vez só.
    cleanup();
    await settleLoops();
    await renderCheckout(id);
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Dinheiro/);
    await clickCharge();
    await waitFor(() => expect(st().orders.find((o) => o.id === id)!.status, toasts().join(' | ')).toBe('CLOSED'));
    await expectSynced('depois da liberação com a Stone encerrada');
    await settleLoops();
    expectInvariants(id);
  }, 60_000);

  // Auditoria #75, rodada 13 (P0-75-38 residual / P2-75-09): dois aparelhos e o banco de verdade, com o retorno tardio da
  // Stone DURANTE a liberação efetiva (o servidor já gravou a liberação e a resposta ainda não chegou ao aparelho A). No
  // SHA da rodada 12 (a3b9d33) o aparelho B cobrava o mesmo saldo nesse instante; agora o servidor mantém o saldo protegido
  // até o aparelho A reler o livro, e o retorno novo volta a reservá-lo até o estorno ser registrado e relatado.
  it('Stone nativa, dois aparelhos: retorno tardio DURANTE a liberação efetiva => o aparelho B NÃO cobra o mesmo saldo; só o estorno registrado e relatado devolve o saldo', async () => {
    const id = openTableWith(9);
    const total = st().orders.find((o) => o.id === id)!.remaining_balance;
    createDriver.mockImplementation(() => fakeDriver('STONE', () => new Promise<TerminalResult>(() => undefined)));
    await renderCheckout(id);
    fireEvent.click(screen.getByRole('button', { name: /SmartPOS Embarcado/ }));
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Crédito/);
    await clickCharge();
    await waitFor(() => expect(serverClaims(id).map((c) => c.status)).toEqual(['open']));
    const lc = ledger.inFlightClaims().find((c) => c.order_id === id)!;
    // Aparelho A: "o app fechou" no meio da cobrança; na volta, a trava de conferência com a pendência do livro (versão 4).
    cleanup();
    ledger.detachLocalClaim(lc.key);
    useTcheStore.setState({ pendingCharges: [] } as never);
    const book = new FakeStoneLedger();
    book.put({ id: 'r-e2e2', key: lc.key, state: 'lost', rev: 4 });
    (window as unknown as Record<string, unknown>).StoneBridge = book.bridge();
    // Aparelho B: outra chave e outro segredo, tentando cobrar a MESMA conta.
    const deviceB = (amount = total) => claimPayment({ orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount, releaseToken: ledger.generateReleaseToken() });
    const native = () => sql(`SELECT seen_rev || '|' || settled_rev || '|' || after_release || '|' || covered FROM stone_claim_native WHERE idempotency_key = '${lc.key}'`);
    try {
      purgeReviewHolds(id);
      const hold = setReviewHold({
        order_id: id, amount: total, reason: 'Sem resposta da maquininha', code: 'TIMEOUT', method: 'CREDIT', acquirer: 'STONE', idempotency_key: lc.key, item_ids: [],
        evidence: stoneEvidence({ id: 'r-e2e2', request_id: 'r-e2e2', state: 'lost', rev: 4, idempotency_key: lc.key } as never),
      });
      // 1) A liberação é gravada no servidor; ANTES de a resposta chegar ao aparelho A, a Stone devolve a aprovação tardia e
      //    o aparelho B tenta cobrar o saldo todo. É a janela residual da rodada 12.
      let during: unknown = null;
      net.after.tchefood_release_payment_claim = async () => {
        expect(serverClaims(id).map((c) => c.status)).toEqual(['released']);
        book.lateReturn('r-e2e2');
        during = await deviceB();
        // A resposta do relato do retorno novo vai se perder (o servidor grava; o aparelho A não fica sabendo).
        net.lose.push('tchefood_report_stone_native');
      };
      const onCleared = vi.fn();
      render(<HoldNotChargedButton hold={hold} label="Mesa 9" onCleared={onCleared} />);
      fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' }));
      await waitFor(() => expect(getReviewHoldByKey(lc.key)?.code).toBe('CLAIM_RELEASED'), { timeout: 10_000 });
      expect(serverClaims(id).map((c) => c.status)).toEqual(['released']);
      // O aparelho B foi recusado NO INSTANTE da liberação: a reserva saiu, mas o saldo continuou protegido no servidor.
      expect(during).toMatchObject({ ok: false, code: 'TF003' });
      expect(onCleared).not.toHaveBeenCalled();
      const { syncStoneCentral, STONE_RETURN_COVERED } = await import('../lib/payments/stoneCentral');
      // 2) O relato do retorno novo chegou ao servidor (a resposta se perdeu): o valor voltou a ficar reservado.
      await waitFor(() => expect(native()).toBe('6|4|true|true'));
      expect(await deviceB()).toMatchObject({ ok: false, code: 'TF003' });
      expect(await deviceB(0.01)).toMatchObject({ ok: false, code: 'TF003' });
      // O tempo passa (muito além de cinco minutos): o valor continua reservado; não depende do relógio. E com o retorno
      // pendente nem o gerente libera o valor retido.
      sql(`UPDATE stone_claim_native SET retained_at = retained_at - interval '2 hours' WHERE idempotency_key = '${lc.key}'`);
      expect(await deviceB()).toMatchObject({ ok: false, code: 'TF003' });
      const { releaseStoneRisk, STONE_RISK_PENDING } = await import('../lib/payments/stoneCentral');
      expect(await releaseStoneRisk(lc.key, 'r-e2e2', 6, MANAGER_PIN, 'Conferido no extrato da Stone')).toEqual({ ok: false, error: STONE_RISK_PENDING });
      expect(await deviceB()).toMatchObject({ ok: false, code: 'TF003' });
      // 3) O aparelho A reinicia: a trava e o segredo estão gravados; o relato é reenviado (idempotente) e a trava passa
      //    a dizer que o valor está reservado. O registro local da reserva já tinha sido apagado pela liberação.
      cleanup();
      expect(ledger.localClaim(lc.key)).toBeNull();
      expect(getReviewHoldByKey(lc.key)?.central).toMatchObject({ seen: 4, settled: 4 });
      expect(await syncStoneCentral()).toMatchObject({ reported: 1, uncovered: [] });
      expect(getReviewHoldByKey(lc.key)).toMatchObject({ code: 'CLAIM_RELEASED', reason: STONE_RETURN_COVERED, central: { seen: 6, settled: 4, covered: true } });
      expect(native()).toBe('6|4|true|true');
      expect((await syncStoneCentral()).reported).toBe(0);
      // Registrar como pagamento não é mais possível (a reserva saiu), e sem o estorno registrado o servidor não aceita "resolvido".
      const { reportStoneNative } = await import('../lib/payments/stoneCentral');
      const c = getReviewHoldByKey(lc.key)!.central!;
      expect(await reportStoneNative(lc.key, c.token, c.native_id, 6, 6)).toMatchObject({ ok: false, refundRequired: true });
      expect(await deviceB()).toMatchObject({ ok: false, code: 'TF003' });
      // 4) Estornado na maquininha: o gerente confirma com o PIN. O servidor registra o estorno, o livro encerra a versão 6,
      //    o servidor fica sabendo e SÓ ENTÃO a trava sai e o saldo volta a ficar livre.
      const { confirmClaimRefunded } = await import('../lib/payments/claimFlow');
      const wrong = await confirmClaimRefunded(getReviewHoldByKey(lc.key)!, { managerPin: '0000', reason: 'Estornado na maquininha Stone' });
      expect(wrong.ok).toBe(false);
      expect(await deviceB()).toMatchObject({ ok: false, code: 'TF003' });
      expect(book.get('r-e2e2')).toMatchObject({ state: 'result', rev: 6 });
      const done = await confirmClaimRefunded(getReviewHoldByKey(lc.key)!, { managerPin: MANAGER_PIN, reason: 'Estornado na maquininha Stone' });
      expect(done.ok, done.ok ? '' : done.error).toBe(true);
      expect(getReviewHoldByKey(lc.key)).toBeNull();
      expect(book.get('r-e2e2')).toMatchObject({ state: 'delivered', rev: 7, resolvedRev: 6 });
      expect(native()).toBe('6|6|true|true');
      expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'CLAIM_RELEASED_REFUNDED' AND metadata->>'idempotency_key' = '${lc.key}'`))).toBe(1);
      // P0-75-40: o estorno ficou atestado para a operação nativa e a VERSÃO conferida (6).
      expect(sql(`SELECT string_agg((metadata->>'native_id') || '@' || (metadata->>'rev'), ',') FROM audit_logs WHERE action_type = 'STONE_REFUND_ATTESTED' AND metadata->>'idempotency_key' = '${lc.key}'`)).toBe('r-e2e2@6');
      expect(Number(sql(`SELECT tchefood_point_reserved_cents('${TENANT}', '${id}', NULL)`))).toBe(0);
    } finally {
      delete (window as unknown as Record<string, unknown>).StoneBridge;
      delete net.after.tchefood_release_payment_claim;
      net.lose.length = 0;
    }
    // Com o estorno registrado, a conta volta a poder ser cobrada (aqui, no dinheiro) e fecha uma vez só.
    cleanup();
    await settleLoops();
    await renderCheckout(id);
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Dinheiro/);
    await clickCharge();
    await waitFor(() => expect(st().orders.find((o) => o.id === id)!.status, toasts().join(' | ')).toBe('CLOSED'));
    await expectSynced('depois do estorno do retorno tardio');
    await settleLoops();
    expectInvariants(id);
    expect(serverPayments(id).filter((p) => p.status === 'APPROVED').map((p) => p.method)).toEqual(['CASH']);
  }, 60_000);

  it('Stone nativa, dois aparelhos: com o retorno pendente relatado pelo aparelho A, o gerente em outro aparelho NÃO libera a reserva (TF014); resolvida no A, o valor fica retido e o saldo só volta com a liberação de risco do gerente', async () => {
    const id = openTableWith(9);
    const total = st().orders.find((o) => o.id === id)!.remaining_balance;
    createDriver.mockImplementation(() => fakeDriver('STONE', () => new Promise<TerminalResult>(() => undefined)));
    await renderCheckout(id);
    fireEvent.click(screen.getByRole('button', { name: /SmartPOS Embarcado/ }));
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Crédito/);
    await clickCharge();
    await waitFor(() => expect(serverClaims(id).map((c) => c.status)).toEqual(['open']));
    const lc = ledger.inFlightClaims().find((c) => c.order_id === id)!;
    cleanup();
    ledger.detachLocalClaim(lc.key);
    useTcheStore.setState({ pendingCharges: [] } as never);
    const book = new FakeStoneLedger();
    book.put({ id: 'r-e2e3', key: lc.key, state: 'lost', rev: 4 });
    (window as unknown as Record<string, unknown>).StoneBridge = book.bridge();
    const deviceB = (amount = total) => claimPayment({ orderId: id, key: crypto.randomUUID(), method: 'CASH', acquirer: 'CASH_DESK', amount, releaseToken: ledger.generateReleaseToken() });
    const { syncStoneCentral } = await import('../lib/payments/stoneCentral');
    const { releasePaymentClaimManager } = await import('../lib/payments/paymentClaim');
    try {
      purgeReviewHolds(id);
      const hold = setReviewHold({
        order_id: id, amount: total, reason: 'Sem resposta da maquininha', code: 'TIMEOUT', method: 'CREDIT', acquirer: 'STONE', idempotency_key: lc.key, item_ids: [],
        evidence: stoneEvidence({ id: 'r-e2e3', request_id: 'r-e2e3', state: 'lost', rev: 4, idempotency_key: lc.key } as never),
      });
      // O aparelho A (recuperação do livro) relata a pendência ao servidor.
      expect((await syncStoneCentral()).reported).toBe(1);
      // O prazo da reserva vence. Em outro aparelho, o gerente tenta liberar a "reserva presa": recusado.
      sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE payment_claims SET active_until = now() - interval '10 minutes', created_at = created_at - interval '10 minutes' WHERE idempotency_key = '${lc.key}'; COMMIT;`);
      login(MANAGER_PIN);
      expect(await releasePaymentClaimManager(lc.key, MANAGER_PIN, 'Maquininha sem resposta, conferi o extrato')).toMatchObject({ ok: false, stoneReturn: true });
      login(CASHIER_PIN);
      expect(serverClaims(id).map((c) => c.status)).toEqual(['open']);
      expect(await deviceB()).toMatchObject({ ok: false, code: 'TF003' });
      // No aparelho A: conferido no extrato, não foi cobrado. A reserva sai; o valor fica retido (o aparelho B é recusado no
      // instante da liberação e depois dela, sem prazo). Só a liberação de risco do gerente, em qualquer aparelho, devolve o saldo.
      let during: unknown = null;
      net.after.tchefood_release_payment_claim = async () => { during = await deviceB(); };
      const onCleared = vi.fn();
      render(<HoldNotChargedButton hold={hold} label="Mesa 9" onCleared={onCleared} />);
      fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' }));
      await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      expect(during).toMatchObject({ ok: false, code: 'TF003' });
      expect(serverClaims(id).map((c) => c.status)).toEqual(['released']);
      expect(sql(`SELECT seen_rev || '|' || settled_rev || '|' || retained FROM stone_claim_native WHERE idempotency_key = '${lc.key}'`)).toBe('4|4|true');
      await settleLoops();
      expect(await deviceB()).toMatchObject({ ok: false, code: 'TF003' });
      const { releaseStoneRisk, listStoneRetained } = await import('../lib/payments/stoneCentral');
      expect((await listStoneRetained())?.filter((x) => x.key === lc.key)).toMatchObject([{ nativeId: 'r-e2e3', rev: 4, pending: false, retained: true }]);
      expect(await releaseStoneRisk(lc.key, 'r-e2e3', 4, MANAGER_PIN, 'Conferido no extrato da Stone')).toMatchObject({ ok: true });
      expect(Number(sql(`SELECT tchefood_point_reserved_cents('${TENANT}', '${id}', NULL)`))).toBe(0);
      expect((await listStoneRetained())?.filter((x) => x.key === lc.key)).toEqual([]);
    } finally {
      delete (window as unknown as Record<string, unknown>).StoneBridge;
      delete net.after.tchefood_release_payment_claim;
    }
    cleanup();
    await settleLoops();
    await renderCheckout(id);
    freeValue(total.toFixed(2).replace('.', ','));
    chooseMethod(/Dinheiro/);
    await clickCharge();
    await waitFor(() => expect(st().orders.find((o) => o.id === id)!.status, toasts().join(' | ')).toBe('CLOSED'));
    await expectSynced('depois da liberação confirmada');
    await settleLoops();
    expectInvariants(id);
  }, 60_000);

  it('laço de verdade (useCloudSync montado): pagamento sobe, a reserva é consumida e o registro local esvazia sem chamada manual', async () => {
    const { useCloudSync } = await import('../lib/sync/useCloudSync');
    function Loop() {
      useCloudSync(true);
      return null;
    }
    render(<Loop />);
    login(CASHIER_PIN);
    const o = ok(st().createPickupOrder({ lines: [pickupLine()], fulfillment: 'TAKEOUT', customerName: 'Laço' }));
    createDriver.mockImplementation(() => fakeDriver('STONE', approved('STONE')));
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r, toasts().join(' | ')).toMatchObject({ status: 'APPROVED' });
    await waitFor(() => expect(serverOrder(o.id)).toBe('CLOSED 0.00'), { timeout: 15_000 });
    await waitFor(() => expect(ledger.inFlightClaims().filter((c) => c.order_id === o.id)).toEqual([]), { timeout: 35_000, interval: 500 });
    expectInvariants(o.id);
  }, 60_000);
  it('auditoria interna 2 (P1-A): estorno da Point de um pagamento que não subiu: o estornado sobe, a conta reabre e deve no servidor e aqui, a mesa não fica livre', async () => {
    login(OWNER_PIN);
    if (!st().tables.some((t) => t.number === 10)) ok(st().saveTable({ number: 10, label: 'Mesa 10', area: 'Salão', capacity: 4, active: true }));
    const id = openTableWith(10);
    await expectSynced('conta da Point');
    const o = st().orders.find((x) => x.id === id)!;
    const cents = Math.round(o.remaining_balance * 100);
    const termId = crypto.randomUUID();
    const key = crypto.randomUUID();
    sql(`INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${termId}', '${TENANT}', 'Point E2E', 'MP-E2E', 'MERCADO_PAGO');`);
    useTcheStore.setState((s) => ({ terminals: [...s.terminals, { id: termId, tenant_id: TENANT, name: 'Point E2E', serial_number: 'MP-E2E', acquirer: 'MERCADO_PAGO', mode: 'TEF_POS_WIRELESS', online: true, battery_level: 90 } as never] }));
    // Aprovada na Point e registrada aqui; a fila (pagamento, itens pagos, conta fechada, mesa livre) ainda não subiu.
    net.down = true;
    const paid = ok(st().registerPayment({
      orderId: id, amount: o.remaining_balance, method: 'CREDIT', status: 'APPROVED', terminal_id: termId, acquirer: 'MERCADO_PAGO',
      acquirer_cnpj: '10573521000191', card_brand: 'VISA', nsu: 'PE2E1', authorization_code: 'AUT1', terminal_serial: 'MP-E2E', idempotency_key: key, item_ids: [],
    }));
    expect(paid.closed).toBe(true);
    // No servidor, a cobrança terminou estornada (o Mercado Pago provou o estorno) sem o pagamento gravado.
    sql(`BEGIN; SET LOCAL session_replication_role = replica;
         INSERT INTO terminal_charges (tenant_id, idempotency_key, order_id, terminal_id, provider, external_terminal_id, method, amount_cents, status, external_order_id, external_payment_id, paid_amount_cents, card_brand, authorization_code)
         VALUES ('${TENANT}', '${key}', '${id}', '${termId}', 'mercado_pago_point', 'MP-E2E', 'CREDIT', ${cents}, 'refunded', 'ORD-${key}', 'PE2E1', ${cents}, 'VISA', 'AUT1'); COMMIT;`);
    const m = st().mirrorServerPointRefund(key, 'Venda estornada na maquininha', { paymentRegistered: false });
    expect(m.ok).toBe(true);
    expect(st().orders.find((x) => x.id === id)).toMatchObject({ status: 'PAYING', remaining_balance: o.remaining_balance });
    expect(st().tables.find((t) => t.id === o.table_id)).toMatchObject({ status: 'PAYING', current_order_id: id });
    net.down = false;
    await expectSynced('estorno espelhado');
    expect(serverPayments(id).map((p) => `${p.key}:${p.status}`)).toEqual([`${key}:REFUNDED`]);
    expect(serverOrder(id)).not.toMatch(/^CLOSED/);
    expect(Number(sql(`SELECT remaining_balance FROM orders WHERE id = '${id}'`))).toBeCloseTo(o.remaining_balance, 2);
    expect(sql(`SELECT status || ' ' || COALESCE(current_order_id::text, '-') FROM dining_tables WHERE id = '${o.table_id}'`)).not.toMatch(/^FREE/);
    expect(sql(`SELECT count(*) FROM order_items WHERE order_id = '${id}' AND is_paid`)).toBe('0');
    // A conta volta a fechar pelo caminho normal (dinheiro, com reserva).
    await renderCheckout(id);
    chooseMethod(/Dinheiro/);
    freeValue(o.remaining_balance.toFixed(2));
    await waitForReservationRead();
    await clickCharge();
    await waitFor(() => expect(st().orders.find((x) => x.id === id)!.status, toasts().join(' | ')).toBe('CLOSED'));
    await expectSynced('conta paga depois do estorno');
    await waitFor(() => expect(serverOrder(id)).toBe('CLOSED 0.00'));
  }, 60_000);
  it('GPT r10 (P1-01/P1-02): conta com o saldo só do estorno da Point: a lista do servidor mostra o estornado, o gerente encerra como venda devolvida e a conta fecha nos dois lados', async () => {
    login(OWNER_PIN);
    if (!st().tables.some((t) => t.number === 11)) ok(st().saveTable({ number: 11, label: 'Mesa 11', area: 'Salão', capacity: 4, active: true }));
    const id = openTableWith(11);
    await expectSynced('conta da Point (venda devolvida)');
    const o = st().orders.find((x) => x.id === id)!;
    const cents = Math.round(o.remaining_balance * 100);
    const termId = crypto.randomUUID();
    const key = crypto.randomUUID();
    sql(`INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${termId}', '${TENANT}', 'Point E2E 2', 'MP-E2E-2', 'MERCADO_PAGO');`);
    useTcheStore.setState((s) => ({ terminals: [...s.terminals, { id: termId, tenant_id: TENANT, name: 'Point E2E 2', serial_number: 'MP-E2E-2', acquirer: 'MERCADO_PAGO', mode: 'TEF_POS_WIRELESS', online: true, battery_level: 90 } as never] }));
    net.down = true;
    ok(st().registerPayment({
      orderId: id, amount: o.remaining_balance, method: 'CREDIT', status: 'APPROVED', terminal_id: termId, acquirer: 'MERCADO_PAGO',
      acquirer_cnpj: '10573521000191', card_brand: 'VISA', nsu: 'PE2E2', authorization_code: 'AUT2', terminal_serial: 'MP-E2E-2', idempotency_key: key, item_ids: [],
    }));
    sql(`BEGIN; SET LOCAL session_replication_role = replica;
         INSERT INTO terminal_charges (tenant_id, idempotency_key, order_id, terminal_id, provider, external_terminal_id, method, amount_cents, status, external_order_id, external_payment_id, paid_amount_cents, card_brand, authorization_code)
         VALUES ('${TENANT}', '${key}', '${id}', '${termId}', 'mercado_pago_point', 'MP-E2E-2', 'CREDIT', ${cents}, 'refunded', 'ORD-${key}', 'PE2E2', ${cents}, 'VISA', 'AUT2'); COMMIT;`);
    expect(st().mirrorServerPointRefund(key, 'Venda estornada na maquininha', { paymentRegistered: false }).ok).toBe(true);
    net.down = false;
    await expectSynced('estorno espelhado (venda devolvida)');
    // Fechou aqui (NFC-e) e reabriu com o estorno: aparece em "Contas reabertas pelo estorno".
    expect(isRefundReopenedOrder(st().orders.find((x) => x.id === id)!, st().payments, st().auditLogs)).toBe(true);
    // P1-02: a lista do servidor acha o pagamento estornado pelo NSU, com o estado de lá.
    const listed = await listPointPayments({ from: null, to: null, search: 'PE2E2', cursor: null });
    expect(listed).toMatchObject({ kind: 'ok', nextCursor: null, items: [{ idempotency_key: key, order_id: id, status: 'REFUNDED', nsu: 'PE2E2' }] });
    // PIN errado: nada muda (nem lá, nem aqui).
    const wrong = await submitRefundedWriteOff(id, '0000', 'Cliente não vai pagar de novo', undefined, crypto.randomUUID());
    expect(wrong.ok).toBe(false);
    expect(st().orders.find((x) => x.id === id)!.status).toBe('PAYING');
    expect(serverOrder(id)).not.toMatch(/^CLOSED/);
    // P1-01: o gerente encerra como venda devolvida.
    const client = crypto.randomUUID();
    const r = await submitRefundedWriteOff(id, MANAGER_PIN, 'Cliente não vai pagar de novo', undefined, client);
    expect(r).toEqual({ ok: true, data: { writtenOff: o.remaining_balance } });
    expect(serverOrder(id)).toMatch(/^CLOSED/);
    const audit = sql(`SELECT id || ' ' || (metadata->>'written_off_cents') || ' ' || (metadata->>'client_audit_id') FROM audit_logs WHERE order_id = '${id}' AND action_type = 'ORDER_REFUNDED_WRITE_OFF'`);
    const [auditId, writtenCents, clientId] = audit.split(' ');
    expect([Number(writtenCents), clientId]).toEqual([cents, client]);
    expect(st().orders.find((x) => x.id === id)!.status).toBe('CLOSED');
    expect(st().auditLogs.find((l) => l.action_type === 'ORDER_REFUNDED_WRITE_OFF')!.id).toBe(auditId);
    // Repetir com o mesmo id: o servidor devolve o mesmo registro e nada muda aqui.
    expect((await submitRefundedWriteOff(id, MANAGER_PIN, 'Cliente não vai pagar de novo', undefined, client))).toEqual({ ok: true, data: { writtenOff: 0 } });
    await expectSynced('venda devolvida');
    expect(serverOrder(id)).toMatch(/^CLOSED/);
  }, 60_000);
  it('GPT r12 (P1-02, P1-03): conta paga na Point no aparelho A e estornada pelo B; os dois ficam com o estado do servidor (também depois de recarregar); a resposta do encerramento se perde, o app reinicia e a repetição fecha uma vez só', async () => {
    login(OWNER_PIN);
    if (!st().tables.some((t) => t.number === 12)) ok(st().saveTable({ number: 12, label: 'Mesa 12', area: 'Salão', capacity: 4, active: true }));
    const id = openTableWith(12);
    await expectSynced('conta da Point (dois aparelhos)');
    const o = st().orders.find((x) => x.id === id)!;
    const cents = Math.round(o.remaining_balance * 100);
    const termId = crypto.randomUUID();
    const key = crypto.randomUUID();
    sql(`INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${termId}', '${TENANT}', 'Point E2E 3', 'MP-E2E-3', 'MERCADO_PAGO');`);
    useTcheStore.setState((s) => ({ terminals: [...s.terminals, { id: termId, tenant_id: TENANT, name: 'Point E2E 3', serial_number: 'MP-E2E-3', acquirer: 'MERCADO_PAGO', mode: 'TEF_POS_WIRELESS', online: true, battery_level: 90 } as never] }));
    // Aparelho A: a Point aprovou (cobrança aprovada no servidor), o pagamento entra e a conta fecha nos dois lados.
    sql(`INSERT INTO terminal_charges (tenant_id, idempotency_key, order_id, terminal_id, provider, external_terminal_id, method, amount_cents, status, external_order_id, external_payment_id, paid_amount_cents, card_brand, authorization_code)
         VALUES ('${TENANT}', '${key}', '${id}', '${termId}', 'mercado_pago_point', 'MP-E2E-3', 'CREDIT', ${cents}, 'approved', 'ORD-${key}', 'PE2E3', ${cents}, 'VISA', 'AUT3');`);
    const paid = ok(st().registerPayment({
      orderId: id, amount: o.remaining_balance, method: 'CREDIT', status: 'APPROVED', terminal_id: termId, acquirer: 'MERCADO_PAGO',
      acquirer_cnpj: '10573521000191', card_brand: 'VISA', nsu: 'PE2E3', authorization_code: 'AUT3', terminal_serial: 'MP-E2E-3', idempotency_key: key, item_ids: [],
    }));
    expect(paid.closed).toBe(true);
    await expectSynced('pagamento da Point (A)');
    expect(serverOrder(id)).toBe('CLOSED 0.00');
    const firstClosed = sql(`SELECT to_jsonb(closed_at) #>> '{}' FROM orders WHERE id = '${id}'`);
    const pick = (ids: string) => ({
      orders: st().orders.filter((x) => x.id === ids), payments: st().payments.filter((x) => x.order_id === ids),
      orderItems: st().orderItems.filter((x) => x.order_id === ids), auditLogs: st().auditLogs.filter((x) => x.order_id === ids),
    });
    const deviceA = pick(id);
    const without = () => useTcheStore.setState((s) => ({
      orders: s.orders.filter((x) => x.id !== id), payments: s.payments.filter((x) => x.order_id !== id),
      orderItems: s.orderItems.filter((x) => x.order_id !== id), auditLogs: s.auditLogs.filter((x) => x.order_id !== id),
    }));
    // Aparelho B (não tem a conta): o gerente estorna; o point-charge confere no Mercado Pago e grava no servidor.
    without();
    const staff = st().currentUserId!;
    const auth = sql(`SELECT tchefood_authorize_point_reconcile('${TENANT}', '${key}', '${staff}', '${MANAGER_PIN}', 'Venda estornada na maquininha');`);
    expect(auth).toMatch(/^[0-9a-f-]{36}$/);
    const chargeId = sql(`SELECT id FROM terminal_charges WHERE idempotency_key = '${key}'`);
    const evidence = JSON.stringify({ authorization_audit_id: auth, operation_id: null, mp_payment_id: 'PE2E3', mp_amount_cents: cents, mp_external_reference: key, mp_status: 'refunded', mp_amount_refunded_cents: cents });
    sql(`BEGIN; SET LOCAL ROLE service_role; SELECT status FROM tchefood_refund_point_payment('${TENANT}', '${chargeId}', '${staff}', 'Venda estornada na maquininha', '{"raw_status":"refunded"}'::jsonb, '${evidence}'::jsonb); COMMIT;`);
    expect(serverOrder(id)).toBe(`PAYING ${o.remaining_balance.toFixed(2)}`);
    // B traz a conta do servidor (o que submitPointRefund faz depois do estorno de pagamento de outro aparelho).
    expect(await syncOrderFromServer(id)).toBe('applied');
    const fin = () => {
      const ord = st().orders.find((x) => x.id === id)!;
      return {
        status: ord.status, total: ord.total_amount, paid: ord.paid_amount, remaining: ord.remaining_balance, closedAt: ord.closed_at,
        payments: st().payments.filter((p) => p.order_id === id).map((p) => `${p.idempotency_key}:${p.status}`),
        paidItems: st().orderItems.filter((i) => i.order_id === id && i.is_paid).length,
        reopened: isRefundReopenedOrder(ord, st().payments, st().auditLogs),
      };
    };
    const server = { status: 'PAYING', remaining: o.remaining_balance, payments: [`${key}:REFUNDED`], paidItems: Number(sql(`SELECT count(*) FROM order_items WHERE order_id = '${id}' AND is_paid`)) };
    const onB = fin();
    expect(onB).toMatchObject({ ...server, closedAt: null, reopened: true });
    // GPT r12 P1-01: no servidor a conta não tem NFC-e e mesmo assim é reconhecida como reaberta.
    expect(sql(`SELECT COALESCE(nfce_key, '-') FROM orders WHERE id = '${id}'`)).toBe('-');
    expect(st().orders.find((x) => x.id === id)!.nfce_key).toBeNull();
    // Aparelho A (ainda com a conta fechada e o pagamento aprovado): a lista de contas reabertas lê o servidor e traz.
    without();
    useTcheStore.setState((s) => ({ orders: [...deviceA.orders, ...s.orders], payments: [...s.payments, ...deviceA.payments], orderItems: [...s.orderItems, ...deviceA.orderItems], auditLogs: [...deviceA.auditLogs, ...s.auditLogs] }));
    expect(fin()).toMatchObject({ status: 'CLOSED', payments: [`${key}:APPROVED`] });
    render(<RefundReopenedOrders />);
    await waitFor(() => expect(fin().status).toBe('PAYING'), { timeout: 10_000 });
    expect(fin()).toEqual(onB);
    await screen.findByText(/Servidor lido às/);
    expect(screen.getByRole('button', { name: 'Encerrar como venda devolvida' })).toBeTruthy();
    cleanup();
    // Recarregar a página: o que ficou gravado no aparelho é o estado do servidor.
    await useTcheStore.persist.rehydrate();
    expect(fin()).toEqual(onB);
    // P1-03: o encerramento como venda devolvida grava no servidor e a resposta se perde (e a leitura da conta também).
    net.lose.push('tchefood_close_refunded_order', 'tchefood_order_snapshot');
    const lost = await submitRefundedWriteOff(id, MANAGER_PIN, 'Cliente não vai pagar de novo');
    expect(lost.ok).toBe(false);
    expect(fin().status).toBe('PAYING');
    expect(serverOrder(id)).toMatch(/^CLOSED/);
    const attempt = localStorage.getItem(`tchefood.writeOffAttempt.v1:${id}`);
    expect(attempt).toMatch(/^[0-9a-f-]{36}$/);
    // O app reinicia (o id da tentativa ficou no aparelho) e o gerente repete: o servidor devolve o mesmo encerramento.
    await useTcheStore.persist.rehydrate();
    const again = await submitRefundedWriteOff(id, MANAGER_PIN, 'Cliente não vai pagar de novo');
    expect(again).toEqual({ ok: true, data: { writtenOff: o.remaining_balance } });
    expect(sql(`SELECT count(*) || '|' || sum((metadata->>'written_off_cents')::bigint) || '|' || min(metadata->>'client_audit_id') FROM audit_logs WHERE order_id = '${id}' AND action_type = 'ORDER_REFUNDED_WRITE_OFF'`)).toBe(`1|${cents}|${attempt}`);
    expect(st().auditLogs.filter((l) => l.order_id === id && l.action_type === 'ORDER_REFUNDED_WRITE_OFF')).toHaveLength(1);
    expect(localStorage.getItem(`tchefood.writeOffAttempt.v1:${id}`)).toBeNull();
    // Decisão do Will: a conta volta ao turno do primeiro fechamento, aqui e no servidor.
    expect(sql(`SELECT to_jsonb(closed_at) #>> '{}' FROM orders WHERE id = '${id}'`)).toBe(firstClosed);
    expect(new Date(fin().closedAt!).getTime()).toBe(new Date(firstClosed).getTime());
    expect(fin().status).toBe('CLOSED');
    // Repetir de novo (outro clique, id novo): o servidor recusa (já fechada) e o estado oficial confirma; nada muda.
    // GPT r15 P2-02: a resposta diz o que o servidor tem (encerrada como venda devolvida, com o total baixado), sem nova baixa.
    expect(await submitRefundedWriteOff(id, MANAGER_PIN, 'Cliente não vai pagar de novo')).toEqual({ ok: true, data: { writtenOff: o.remaining_balance } });
    expect(sql(`SELECT count(*) FROM audit_logs WHERE order_id = '${id}' AND action_type = 'ORDER_REFUNDED_WRITE_OFF'`)).toBe('1');
    expect(st().auditLogs.filter((l) => l.order_id === id && l.action_type === 'ORDER_REFUNDED_WRITE_OFF')).toHaveLength(1);
  }, 90_000);
  it('GPT r14 (ciclo completo no aparelho): 2 pagamentos Point → fecha → 1º estorno (outro aparelho) → baixa → 2º estorno com evento local recusado e depois na fila → converge → pagamento parcial → encerra; total baixado uma vez e relatório com o que ficou pago', async () => {
    login(OWNER_PIN);
    if (!st().tables.some((t) => t.number === 13)) ok(st().saveTable({ number: 13, label: 'Mesa 13', area: 'Salão', capacity: 4, active: true }));
    const id = openTableWith(13, 2);
    await expectSynced('conta de duas Point');
    const o = st().orders.find((x) => x.id === id)!;
    const totalCents = Math.round(o.remaining_balance * 100);
    const half = totalCents / 2;
    expect(Number.isInteger(half)).toBe(true);
    const termId = crypto.randomUUID();
    sql(`INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${termId}', '${TENANT}', 'Point E2E 4', 'MP-E2E-4', 'MERCADO_PAGO');`);
    useTcheStore.setState((s) => ({ terminals: [...s.terminals, { id: termId, tenant_id: TENANT, name: 'Point E2E 4', serial_number: 'MP-E2E-4', acquirer: 'MERCADO_PAGO', mode: 'TEF_POS_WIRELESS', online: true, battery_level: 90 } as never] }));
    const keys = [crypto.randomUUID(), crypto.randomUUID()];
    keys.forEach((k, i) => {
      sql(`INSERT INTO terminal_charges (tenant_id, idempotency_key, order_id, terminal_id, provider, external_terminal_id, method, amount_cents, status, external_order_id, external_payment_id, paid_amount_cents, card_brand, authorization_code)
           VALUES ('${TENANT}', '${k}', '${id}', '${termId}', 'mercado_pago_point', 'MP-E2E-4', 'CREDIT', ${half}, 'approved', 'ORD-${k}', 'PE2E4${i}', ${half}, 'VISA', 'AUT4');`);
      ok(st().registerPayment({
        orderId: id, amount: half / 100, method: 'CREDIT', status: 'APPROVED', terminal_id: termId, acquirer: 'MERCADO_PAGO',
        acquirer_cnpj: '10573521000191', card_brand: 'VISA', nsu: `PE2E4${i}`, authorization_code: 'AUT4', terminal_serial: 'MP-E2E-4', idempotency_key: k, item_ids: [],
      }));
    });
    await expectSynced('duas Point');
    expect(serverOrder(id)).toBe('CLOSED 0.00');
    const firstClosed = sql(`SELECT to_jsonb(closed_at) #>> '{}' FROM orders WHERE id = '${id}'`);
    const staff = st().currentUserId!;
    /** O outro aparelho estorna (o point-charge confere no Mercado Pago e grava no servidor). */
    const refundElsewhere = (k: string, i: number) => {
      const auth = sql(`SELECT tchefood_authorize_point_reconcile('${TENANT}', '${k}', '${staff}', '${MANAGER_PIN}', 'Venda estornada na maquininha');`);
      const chargeId = sql(`SELECT id FROM terminal_charges WHERE idempotency_key = '${k}'`);
      const evidence = JSON.stringify({ authorization_audit_id: auth, operation_id: null, mp_payment_id: `PE2E4${i}`, mp_amount_cents: half, mp_external_reference: k, mp_status: 'refunded', mp_amount_refunded_cents: half });
      sql(`BEGIN; SET LOCAL ROLE service_role; SELECT status FROM tchefood_refund_point_payment('${TENANT}', '${chargeId}', '${staff}', 'Venda estornada na maquininha', '{"raw_status":"refunded"}'::jsonb, '${evidence}'::jsonb); COMMIT;`);
    };
    const local = () => st().orders.find((x) => x.id === id)!;
    // 1º estorno em outro aparelho: este aparelho traz a conta pela lista de contas reabertas.
    refundElsewhere(keys[0]!, 0);
    render(<RefundReopenedOrders />);
    await waitFor(() => expect(local().status).toBe('PAYING'), { timeout: 10_000 });
    expect(Math.round(local().remaining_balance * 100)).toBe(half);
    cleanup();
    expect(await submitRefundedWriteOff(id, MANAGER_PIN, 'Cliente não vai pagar de novo')).toEqual({ ok: true, data: { writtenOff: half / 100 } });
    expect(local().status).toBe('CLOSED');
    // 2º estorno em outro aparelho, com um evento desta conta recusado aqui: a conta aparece com o motivo, sem ações.
    refundElsewhere(keys[1]!, 1);
    expect(serverOrder(id)).toBe(`PAYING ${(totalCents / 100).toFixed(2)}`);
    const stray = { id: crypto.randomUUID(), table: 'orders', op: 'UPDATE', row_id: id, payload: { id, customer_count: 3 }, created_at: new Date().toISOString() } as never;
    useTcheStore.setState({ syncRejected: [{ event: stray, message: 'recusado', rejected_at: new Date().toISOString() } as never] });
    render(<RefundReopenedOrders />);
    expect((await screen.findByTestId(`reopened-blocked-${id}`, {}, { timeout: 10_000 })).textContent).toMatch(/recusada pela nuvem/);
    expect(local().status).toBe('CLOSED');
    // O gerente resolve o recusado; o mesmo evento ainda na fila: "aguarde a sincronização".
    act(() => useTcheStore.setState({ syncRejected: [], outbox: [stray] }));
    await waitFor(() => expect(screen.getByTestId(`reopened-blocked-${id}`).textContent).toMatch(/aguarde a sincronização/), { timeout: 10_000 });
    expect(local().status).toBe('CLOSED');
    // A fila esvazia: a conta vem do servidor e as ações aparecem.
    act(() => useTcheStore.setState({ outbox: [] }));
    await waitFor(() => expect(local().status).toBe('PAYING'), { timeout: 10_000 });
    await screen.findByRole('button', { name: 'Encerrar como venda devolvida' });
    expect(Math.round(local().remaining_balance * 100)).toBe(totalCents);
    cleanup();
    // O cliente paga a metade (reserva + dinheiro); a outra metade já tinha sido baixada.
    const cashKey = crypto.randomUUID();
    const c = await startPaymentClaim(true, { orderId: id, key: cashKey, method: 'CASH', acquirer: 'CASH_DESK', amount: half / 100 });
    expect(c, JSON.stringify(c)).toMatchObject({ ok: true });
    ok(st().registerPayment({ orderId: id, amount: half / 100, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: cashKey, item_ids: [] }));
    if (c.ok) { c.handle.settle(); c.handle.leave(); }
    await expectSynced('pagamento parcial depois do 2º estorno');
    expect(serverOrder(id)).toBe(`PAYING ${(half / 100).toFixed(2)}`);
    // Antes da correção: TF007 (o saldo "já tinha sido baixado") e a conta ficava aberta.
    expect(await submitRefundedWriteOff(id, MANAGER_PIN, 'Cliente não vai pagar de novo')).toEqual({ ok: true, data: { writtenOff: half / 100 } });
    expect(serverOrder(id)).toBe(`CLOSED ${(half / 100).toFixed(2)}`);
    expect(local().status).toBe('CLOSED');
    expect(sql(`SELECT count(*) || '|' || sum((metadata->>'written_off_cents')::bigint) FROM audit_logs WHERE order_id = '${id}' AND action_type = 'ORDER_REFUNDED_WRITE_OFF'`)).toBe(`2|${half}`);
    expect(sql(`SELECT to_jsonb(closed_at) #>> '{}' FROM orders WHERE id = '${id}'`)).toBe(firstClosed);
    // Relatório: a venda vale o que ficou pago (metade), a baixa contada uma vez.
    const writeOffs = writeOffsByOrder(st().auditLogs);
    expect(writeOffs.get(id)).toBe(half);
    expect(keptSaleCents(local(), writeOffs)).toEqual({ totalCents, keptCents: half, writtenOff: true });
    await settleLoops();
  }, 120_000);
  it('GPT r15 (P1-01, P2-02): venda no aparelho A; estorno e encerramento como venda devolvida no B inteiros entre duas leituras do A (e com o A fechado): o A fica com pagamentos, baixa, saldo e relatório do servidor; conta quitada no B não vira venda devolvida no A', async () => {
    login(OWNER_PIN);
    const staff = st().currentUserId!;
    const termId = crypto.randomUUID();
    sql(`INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${termId}', '${TENANT}', 'Point E2E 5', 'MP-E2E-5', 'MERCADO_PAGO');`);
    useTcheStore.setState((s) => ({ terminals: [...s.terminals, { id: termId, tenant_id: TENANT, name: 'Point E2E 5', serial_number: 'MP-E2E-5', acquirer: 'MERCADO_PAGO', mode: 'TEF_POS_WIRELESS', online: true, battery_level: 90 } as never] }));
    for (const table of [14, 15, 16, 17]) if (!st().tables.some((t) => t.number === table)) ok(st().saveTable({ number: table, label: `Mesa ${table}`, area: 'Salão', capacity: 4, active: true }));
    /** Aparelho A: abre, cobra tudo na Point e fecha (servidor e aqui). */
    const sellOnA = async (table: number, n: string) => {
      const id = openTableWith(table);
      await expectSynced(`conta r15 ${n}`);
      const o = st().orders.find((x) => x.id === id)!;
      const cents = Math.round(o.remaining_balance * 100);
      const key = crypto.randomUUID();
      sql(`INSERT INTO terminal_charges (tenant_id, idempotency_key, order_id, terminal_id, provider, external_terminal_id, method, amount_cents, status, external_order_id, external_payment_id, paid_amount_cents, card_brand, authorization_code)
           VALUES ('${TENANT}', '${key}', '${id}', '${termId}', 'mercado_pago_point', 'MP-E2E-5', 'CREDIT', ${cents}, 'approved', 'ORD-${key}', 'PE2E5${n}', ${cents}, 'VISA', 'AUT5');`);
      ok(st().registerPayment({
        orderId: id, amount: o.remaining_balance, method: 'CREDIT', status: 'APPROVED', terminal_id: termId, acquirer: 'MERCADO_PAGO',
        acquirer_cnpj: '10573521000191', card_brand: 'VISA', nsu: `PE2E5${n}`, authorization_code: 'AUT5', terminal_serial: 'MP-E2E-5', idempotency_key: key, item_ids: [],
      }));
      await expectSynced(`pagamento r15 ${n}`);
      expect(serverOrder(id)).toBe('CLOSED 0.00');
      return { id, key, cents, total: o.total_amount, n };
    };
    /** Aparelho B, direto no servidor: estorna (o point-charge confere no Mercado Pago). */
    const refundOnB = (v: { key: string; cents: number; n: string }) => {
      const auth = sql(`SELECT tchefood_authorize_point_reconcile('${TENANT}', '${v.key}', '${staff}', '${MANAGER_PIN}', 'Venda estornada na maquininha');`);
      const chargeId = sql(`SELECT id FROM terminal_charges WHERE idempotency_key = '${v.key}'`);
      const evidence = JSON.stringify({ authorization_audit_id: auth, operation_id: null, mp_payment_id: `PE2E5${v.n}`, mp_amount_cents: v.cents, mp_external_reference: v.key, mp_status: 'refunded', mp_amount_refunded_cents: v.cents });
      sql(`BEGIN; SET LOCAL ROLE service_role; SELECT status FROM tchefood_refund_point_payment('${TENANT}', '${chargeId}', '${staff}', 'Venda estornada na maquininha', '{"raw_status":"refunded"}'::jsonb, '${evidence}'::jsonb); COMMIT;`);
    };
    const asB = (q: string) => sql(`BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"tenant_id":"${TENANT}"}', true); ${q}; COMMIT;`);
    /** Aparelho B: o gerente encerra como venda devolvida. */
    const writeOffOnB = (id: string) => asB(`SELECT tchefood_close_refunded_order('${id}', '${staff}', '${MANAGER_PIN}', 'Cliente não vai pagar de novo', '${crypto.randomUUID()}')`);
    const onA = (id: string) => {
      const ord = st().orders.find((x) => x.id === id)!;
      const w = writeOffsByOrder(st().auditLogs);
      return {
        status: ord.status, paid: ord.paid_amount, remaining: ord.remaining_balance,
        payments: st().payments.filter((p) => p.order_id === id).map((p) => `${p.idempotency_key}:${p.status}`).sort(),
        writeOffs: st().auditLogs.filter((l) => l.order_id === id && l.action_type === 'ORDER_REFUNDED_WRITE_OFF').map((l) => l.id).sort(),
        writtenOffCents: w.get(id) ?? 0, kept: keptSaleCents(ord, w).keptCents,
      };
    };
    const onServer = (id: string) => ({
      status: sql(`SELECT status FROM orders WHERE id = '${id}'`), paid: Number(sql(`SELECT paid_amount FROM orders WHERE id = '${id}'`)), remaining: Number(sql(`SELECT remaining_balance FROM orders WHERE id = '${id}'`)),
      payments: sql(`SELECT COALESCE(string_agg(idempotency_key || ':' || status, ',' ORDER BY idempotency_key || ':' || status), '') FROM payments WHERE order_id = '${id}'`).split(',').filter(Boolean).sort(),
      writeOffs: sql(`SELECT COALESCE(string_agg(id::text, ',' ORDER BY id::text), '') FROM audit_logs WHERE order_id = '${id}' AND action_type = 'ORDER_REFUNDED_WRITE_OFF'`).split(',').filter(Boolean),
      writtenOffCents: Number(sql(`SELECT COALESCE(sum((metadata->>'written_off_cents')::bigint), 0) FROM audit_logs WHERE order_id = '${id}' AND action_type = 'ORDER_REFUNDED_WRITE_OFF'`)),
    });

    // 1) Entre duas leituras do A: venda, estorno e baixa no B.
    const a = await sellOnA(14, 'a');
    await syncOnce(undefined, { forcePull: true }); // leitura do A antes
    expect(onA(a.id)).toMatchObject({ status: 'CLOSED', payments: [`${a.key}:APPROVED`], kept: a.cents, writtenOffCents: 0 });
    refundOnB(a);
    writeOffOnB(a.id);
    expect(serverOrder(a.id)).toBe(`CLOSED ${a.total.toFixed(2)}`);
    // A ainda mostra a venda inteira recebida (o achado).
    expect(onA(a.id)).toMatchObject({ status: 'CLOSED', payments: [`${a.key}:APPROVED`], kept: a.cents });
    await syncOnce(undefined, { forcePull: true }); // próxima leitura do A
    expect(onA(a.id)).toEqual({ ...onServer(a.id), kept: 0 });
    expect(onA(a.id)).toMatchObject({ status: 'CLOSED', paid: 0, remaining: a.total, payments: [`${a.key}:REFUNDED`], writtenOffCents: a.cents });
    expect(onA(a.id).writeOffs).toHaveLength(1);
    // Não aparece como conta reaberta (já está encerrada) e nada daqui foi para a fila.
    expect(isRefundReopenedOrder(st().orders.find((x) => x.id === a.id)!, st().payments, st().auditLogs)).toBe(false);
    expect(st().outbox).toHaveLength(0);
    // Ler de novo não muda nem duplica nada.
    await syncOnce(undefined, { forcePull: true });
    expect(onA(a.id)).toEqual({ ...onServer(a.id), kept: 0 });

    // 2) Com o A fechado durante toda a operação: ao abrir (o que está gravado no aparelho + primeira rodada do laço).
    const b = await sellOnA(15, 'b');
    cleanup();
    refundOnB(b);
    writeOffOnB(b.id);
    await useTcheStore.persist.rehydrate();
    expect(onA(b.id)).toMatchObject({ status: 'CLOSED', payments: [`${b.key}:APPROVED`], kept: b.cents });
    await syncOnce(undefined, { forcePull: true });
    expect(onA(b.id)).toEqual({ ...onServer(b.id), kept: 0 });
    await useTcheStore.persist.rehydrate();
    expect(onA(b.id)).toEqual({ ...onServer(b.id), kept: 0 });

    // 3) Estorno no B e o A com alteração desta conta recusada: nada muda aqui e a leitura não passa por cima;
    //    resolvido, a próxima leitura traz (o ponto de leitura não andou).
    const c = await sellOnA(16, 'c');
    refundOnB(c);
    writeOffOnB(c.id);
    const stray = { id: crypto.randomUUID(), table: 'orders', op: 'UPDATE', row_id: c.id, payload: { id: c.id }, created_at: new Date().toISOString() };
    useTcheStore.setState({ syncRejected: [{ event: stray, message: 'recusado', status: 400, rejected_at: new Date().toISOString() } as never] });
    await syncOnce(undefined, { forcePull: true });
    expect(onA(c.id)).toMatchObject({ status: 'CLOSED', payments: [`${c.key}:APPROVED`], kept: c.cents });
    useTcheStore.setState({ syncRejected: [] });
    await syncOnce(undefined, { forcePull: true });
    expect(onA(c.id)).toEqual({ ...onServer(c.id), kept: 0 });

    // 4) P2-02: conta reaberta vista nos dois; o B recebe (dinheiro) e fecha; o A tenta encerrar como venda devolvida.
    const d = await sellOnA(17, 'd');
    refundOnB(d);
    await syncOnce(undefined, { forcePull: true });
    expect(onA(d.id)).toMatchObject({ status: 'PAYING', remaining: d.total, payments: [`${d.key}:REFUNDED`] });
    // O B recebe pelo mesmo caminho do caixa (reserva + pagamento) e depois o A volta ao que via antes.
    const seenByA = { orders: st().orders.filter((x) => x.id === d.id), payments: st().payments.filter((x) => x.order_id === d.id), orderItems: st().orderItems.filter((x) => x.order_id === d.id) };
    const payCash = async (orderId: string, amount: number) => {
      const k = crypto.randomUUID();
      const cl = await startPaymentClaim(true, { orderId, key: k, method: 'CASH', acquirer: 'CASH_DESK', amount });
      expect(cl, JSON.stringify(cl)).toMatchObject({ ok: true });
      ok(st().registerPayment({ orderId, amount, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: k, item_ids: [] }));
      if (cl.ok) { cl.handle.settle(); cl.handle.leave(); }
      return k;
    };
    const cash = await payCash(d.id, d.total);
    await expectSynced('dinheiro do B');
    expect(serverOrder(d.id)).toBe('CLOSED 0.00');
    useTcheStore.setState((s) => ({
      orders: s.orders.map((x) => seenByA.orders.find((y) => y.id === x.id) ?? x),
      payments: [...s.payments.filter((x) => x.order_id !== d.id), ...seenByA.payments],
      orderItems: s.orderItems.map((x) => seenByA.orderItems.find((y) => y.id === x.id) ?? x),
    }));
    expect(onA(d.id)).toMatchObject({ status: 'PAYING', remaining: d.total });
    const tried = await submitRefundedWriteOff(d.id, MANAGER_PIN, 'Cliente não vai pagar de novo');
    expect(tried.ok).toBe(false);
    if (!tried.ok) expect(tried.error).toMatch(/quitada por pagamento/);
    expect(onServer(d.id).writeOffs).toHaveLength(0);
    expect(onA(d.id)).toEqual({ ...onServer(d.id), kept: d.cents });
    expect(onA(d.id).payments).toEqual([`${cash}:APPROVED`, `${d.key}:REFUNDED`].sort());

    // 5) GPT r16 P1-01: alteração de produto presa na fila do A (rede falhando só para ela); o B estorna e encerra
    //    outra conta. O laço do A (sem forçar) traz o estado financeiro e a alteração continua na fila.
    const e = await sellOnA(14, 'e');
    const product = st().products[0]!;
    const stuck = { id: crypto.randomUUID(), table: 'products', op: 'UPDATE', row_id: product.id, payload: { ...product }, created_at: new Date().toISOString() };
    useTcheStore.setState((s) => ({ outbox: [...s.outbox, stuck as never] }));
    net.block.push('products', 'products', 'products', 'products');
    refundOnB(e);
    writeOffOnB(e.id);
    // Rodada normal do laço, um minuto depois da última leitura dos estornos: a fila não esvazia.
    const real = Date.now;
    const later = vi.spyOn(Date, 'now').mockImplementation(() => real() + 61_000);
    try {
      await syncOnce();
    } finally {
      later.mockRestore();
    }
    expect(st().outbox.map((x) => x.id)).toEqual([stuck.id]);
    expect(onA(e.id)).toEqual({ ...onServer(e.id), kept: 0 });
    // A rede volta: a alteração do produto sobe.
    net.block.length = 0;
    await expectSynced('produto preso');
    await settleLoops();
  }, 180_000);
});

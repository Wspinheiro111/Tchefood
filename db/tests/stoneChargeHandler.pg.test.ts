/**
 * A Edge Function stone-charge de verdade (supabase/functions/stone-charge/handler.ts, o mesmo código que index.ts liga
 * no Deno) contra o banco de verdade e um Pagar.me falso. Prova o que o Connect não garante sozinho:
 *  - o pedido é enviado UMA vez por cobrança (repetir a criação, ou um envio sem resposta, nunca manda outro);
 *  - aprovada só com a prova completa lida do Pagar.me (referência, série, valor, NSU, autorização, bandeira, forma);
 *  - o que falta ou não bate vai para revisão manual e segura a reserva; a revisão só sai com PIN de gerente + leitura;
 *  - encerrar não estorna: "cancelada" só depois da espera e um pagamento que aparece antes vence.
 *
 * Só roda com TCHEFOOD_PG=host:porta:usuario (ex.: /var/tmp/tfpg:5499:postgres).
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PaymentTerminalProviderError, type PaymentTerminalChargeResult, type PaymentTerminalProvider } from '../../server/shared/paymentTerminal';
import { handleStoneCharge } from '../../supabase/functions/stone-charge/handler';
import { CANCEL_SETTLE_MS, UNKNOWN_GRACE_MS } from '../../supabase/functions/stone-charge/charge';
import { createSupabaseLikeDb, pgTargetFromEnv, psql, psqlFile } from './postgrestEmulator';
import { serviceDb } from './serviceDb';
import { supabaseStoneStore, type SupabaseLike } from '../../supabase/functions/stone-charge/repository';

const target = pgTargetFromEnv();
const DB = 'tchefood_stone_handler_' + process.pid;
const ROOT = join(__dirname, '..', '..');
const A = '1a1a1a1a-1a1a-41a1-81a1-1a1a1a1a1a1a';
const B = '2b2b2b2b-2b2b-42b2-82b2-2b2b2b2b2b2b';
const C = '3c3c3c3c-3c3c-43c3-83c3-3c3c3c3c3c3c';
const STAFF = '7a7a7a7a-7a7a-47a7-87a7-7a7a7a7a7a7a';
const MANAGER = '7b7b7b7b-7b7b-47b7-87b7-7b7b7b7b7b7b';
const T_STONE = '4d4d4d4d-4d4d-44d4-84d4-4d4d4d4d4d4d';
const T_MP = '5e5e5e5e-5e5e-45e5-85e5-5e5e5e5e5e5e';
const SERIAL = 'STONE-01';
const SECRET = 'sk_test_abcdefgh12345678';
const SESSIONS: Record<string, Record<string, unknown>> = {
  'jwt-a': { role: 'authenticated', tenant_id: A, sub: 'a' },
  'jwt-b': { role: 'authenticated', tenant_id: B, sub: 'b' },
  'jwt-c': { role: 'authenticated', tenant_id: C, sub: 'c' },
};

/** Pagar.me falso: guarda os pedidos criados e deixa o teste escolher o que cada consulta devolve. */
const fake = {
  creates: [] as { externalReference: string; externalTerminalId: string; amountCents: number; method?: string }[],
  cancels: [] as string[],
  cancelFails: false,
  getFails: false,
  refOnce: false,
  closes: [] as string[],
  secrets: [] as string[],
  next: null as null | (() => Promise<PaymentTerminalChargeResult>),
  orders: new Map<string, PaymentTerminalChargeResult>(),
  byReference: new Map<string, PaymentTerminalChargeResult>(),
  seq: 0,
  offset: 0,
};
function orderResult(over: Partial<PaymentTerminalChargeResult> & { externalOrderId: string; externalReference: string; amountCents: number }): PaymentTerminalChargeResult {
  return {
    provider: 'stone_connect', externalPaymentId: null, externalTransactionId: null, externalTerminalId: SERIAL, status: 'pending', rawStatus: 'pending', rawStatusDetail: null,
    paidAmountCents: null, paymentMethodId: null, paymentMethodType: null, installments: null, ...over,
  };
}
const approvedOver = (ref: string, cents: number, extra: Partial<PaymentTerminalChargeResult> = {}): Partial<PaymentTerminalChargeResult> => ({
  status: 'approved', rawStatus: 'paid', externalPaymentId: 'ch_12345678', paidAmountCents: cents, paymentMethodType: 'credit_card', installments: 1,
  cardBrand: 'Visa', authorizationCode: 'AUT123', nsu: `N${ref.slice(-6)}${++fake.seq}`, ...extra,
});
function provider(secret: string): PaymentTerminalProvider {
  fake.secrets.push(secret);
  return {
    key: 'stone_connect', createRetryPolicy: 'never', approvalIdentity: 'reference_and_terminal', supportedMethods: ['credit', 'debit'],
    listTerminals: async () => [],
    createCharge: async (r) => {
      fake.creates.push({ externalReference: r.externalReference, externalTerminalId: r.externalTerminalId, amountCents: r.amountCents, method: r.method });
      if (fake.next) {
        const run = fake.next;
        fake.next = null;
        return run();
      }
      const res = orderResult({ externalOrderId: `or_${String(++fake.seq).padStart(8, '0')}`, externalReference: r.externalReference, amountCents: r.amountCents });
      fake.orders.set(res.externalOrderId, res);
      return res;
    },
    getCharge: async (id) => {
      if (fake.getFails) throw new PaymentTerminalProviderError('unavailable', { outcomeUnknown: true });
      const o = fake.orders.get(id);
      if (!o) throw new PaymentTerminalProviderError('not_found');
      return o;
    },
    cancelCharge: async (id) => { if (fake.cancelFails) throw new PaymentTerminalProviderError('unavailable', { outcomeUnknown: true }); fake.cancels.push(id); return { outcome: 'cancellation_pending', charge: fake.orders.get(id) ?? null }; },
    closeApprovedOrder: async (id) => { fake.closes.push(id); },
    findChargeByReference: async (ref) => {
      const found = fake.byReference.get(ref) ?? null;
      if (found && fake.refOnce) fake.byReference.delete(ref);
      return found;
    },
  };
}

/** Corrida controlada: roda `beforeUpdate` (uma vez) logo antes do próximo UPDATE em stone_charges, como outra consulta que passou na frente. */
let beforeUpdate: (() => void) | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hooked<T extends { from: (t: string) => any }>(db: T): T {
  const from = db.from.bind(db);
  db.from = (t: string) => {
    const q = from(t);
    return new Proxy(q, {
      get(target, prop, receiver) {
        if (prop === 'update' && beforeUpdate && t === 'stone_charges') {
          const run = beforeUpdate;
          beforeUpdate = null;
          run();
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  };
  return db;
}

/** Corrida controlada entre dois pedidos: envolve a PRÓXIMA chamada de uma função do banco (uma vez). */
type RpcRun = () => ReturnType<SupabaseLike['rpc']>;
const rpcHooks = new Map<string, (run: RpcRun) => ReturnType<SupabaseLike['rpc']>>();
function hookedRpc(db: SupabaseLike): SupabaseLike {
  const rpc = db.rpc.bind(db);
  db.rpc = (fn, args) => {
    const hook = rpcHooks.get(fn);
    if (!hook) return rpc(fn, args);
    rpcHooks.delete(fn);
    return hook(() => rpc(fn, args));
  };
  return db;
}

async function call(auth: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await handleStoneCharge(
    new Request('http://cloud.test/functions/v1/stone-charge', { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    {
      callerDb: (h) => hooked(serviceDb(target!, DB, { role: 'authenticated', claims: SESSIONS[h.replace(/^Bearer\s+/, '')] ?? { role: 'authenticated', sub: 'x' } })),
      adminDb: () => hookedRpc(hooked(serviceDb(target!, DB))),
      provider,
      nowMs: () => Date.now() + fake.offset,
    },
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function sql(q: string, asRole?: { tenant: string }): string {
  const stmt = asRole
    ? `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"tenant_id":"${asRole.tenant}"}', true) \\g /dev/null\n${q}; COMMIT;`
    : q;
  const r = psql(target!, stmt, DB);
  if (!r.ok) throw new Error(r.message ?? 'sql');
  return r.out.split('\n').filter(Boolean).pop() ?? '';
}

let seq = 0;
function order(cents: number): string {
  seq += 1;
  const id = `f0f0f0f0-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  sql(`INSERT INTO dining_tables (tenant_id, number, label) VALUES ('${A}', ${3000 + seq}, 'Mesa ${seq}');
       INSERT INTO orders (id, tenant_id, table_id, opened_by_user_id) VALUES ('${id}', '${A}', (SELECT id FROM dining_tables WHERE number = ${3000 + seq} AND tenant_id = '${A}'), '${STAFF}');
       BEGIN; SET LOCAL session_replication_role = replica;
       INSERT INTO order_items (order_id, product_id, waiter_id, quantity, unit_price, total_item_price, sector) VALUES ('${id}', gen_random_uuid(), '${STAFF}', 1, ${cents / 100}, ${cents / 100}, 'NONE');
       UPDATE orders SET charge_service_fee = false, subtotal_items = ${cents / 100}, total_amount = ${cents / 100}, paid_amount = 0, remaining_balance = ${cents / 100} WHERE id = '${id}';
       COMMIT;`);
  return id;
}
const token = (k: string) => Buffer.from(k.padEnd(32, 'x')).toString('hex').slice(0, 64).padEnd(64, '0');
const key = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;

/** Reserva do aparelho + corpo da criação. */
function setup(cents = 1000, method = 'CREDIT'): { k: string; o: string; create: Record<string, unknown> } {
  const o = order(cents);
  const k = key('hd');
  sql(`SELECT tchefood_claim_payment('${k}', '${o}', '${method}', 'STONE', ${cents}, ${cents}, '${STAFF}', '${token(k)}')`, { tenant: A });
  return { k, o, create: { action: 'create', terminal_id: T_STONE, idempotency_key: k, order_id: o, amount_cents: cents, method, staff_id: STAFF } };
}
const cancelBody = (c: { k: string; o: string }, cents: number, over: Record<string, unknown> = {}) => ({ action: 'cancel', idempotency_key: c.k, order_id: c.o, amount_cents: cents, method: 'CREDIT', reason: 'operator', staff_id: STAFF, ...over });
const row = (k: string) => sql(`SELECT status || '|' || coalesce(external_order_id, '-') || '|' || coalesce(raw_status_detail, '-') FROM stone_charges WHERE idempotency_key = '${k}'`);
/** Passa a espera de 120 s: o relógio da função e a hora gravada do fechamento (o banco usa a dele, sem gatilho para voltar no tempo). */
function passSettle(k: string): void {
  fake.offset = CANCEL_SETTLE_MS + 5000;
  sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET closed_at = closed_at - interval '3 minutes' WHERE idempotency_key = '${k}'; COMMIT;`);
}
const orderIdOf = (k: string) => sql(`SELECT id FROM stone_charges WHERE idempotency_key = '${k}'`);
const orderOf = (k: string) => sql(`SELECT external_order_id FROM stone_charges WHERE idempotency_key = '${k}'`);
const clearPinFailures = () => sql(`BEGIN; SET LOCAL session_replication_role = replica; DELETE FROM audit_logs WHERE tenant_id = '${A}' AND action_type IN ('MANAGER_PIN_FAILED', 'MANAGER_PIN_LOCKOUT'); COMMIT;`);
const setOrder = (id: string, over: Partial<PaymentTerminalChargeResult>) => { fake.orders.set(id, { ...fake.orders.get(id)!, ...over }); };

describe.skipIf(!target)('stone-charge no banco real com Pagar.me falso', () => {
  beforeAll(() => {
    createSupabaseLikeDb(target!, DB);
    psqlFile(target!, join(ROOT, 'db', 'schema.sql'), DB);
    const dir = join(ROOT, 'supabase', 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) psqlFile(target!, join(dir, f), DB);
    sql(`INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${A}', 'A', 'A Ltda', '11222333000181'), ('${B}', 'B', 'B Ltda', '11444777000161'), ('${C}', 'C', 'C Ltda', '19131243000197');
         INSERT INTO payment_provider_secrets (tenant_id, provider, access_token) VALUES ('${A}', 'stone_connect', '${SECRET}'), ('${B}', 'stone_connect', 'sk_test_outraloja123456');
         INSERT INTO staff_users (id, tenant_id, name, role, pin_code) VALUES ('${STAFF}', '${A}', 'Caixa', 'CASHIER', '5162'), ('${MANAGER}', '${A}', 'Gerente', 'MANAGER', '8642');
         INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${T_STONE}', '${A}', 'Stone 01', '${SERIAL}', 'STONE'), ('${T_MP}', '${A}', 'Point', 'NEWLAND_N950__X1', 'MERCADO_PAGO');`);
  }, 120_000);

  it('cria uma vez, acompanha e aprova só com a prova completa; fecha o pedido pago', async () => {
    const c = setup(2450);
    const created = await call('Bearer jwt-a', c.create);
    expect(created).toMatchObject({ status: 200, body: { status: 'PENDING' } });
    expect(fake.secrets.at(-1)).toBe(SECRET);
    expect(fake.creates.filter((x) => x.externalReference === c.k)).toEqual([{ externalReference: c.k, externalTerminalId: SERIAL, amountCents: 2450, method: 'credit' }]);
    // Repetir a criação (resposta perdida) não manda outro pedido.
    expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200, body: { status: 'PENDING' } });
    expect(fake.creates.filter((x) => x.externalReference === c.k)).toHaveLength(1);
    const id = orderOf(c.k);
    setOrder(id, { status: 'at_terminal', rawStatus: 'waiting_payment' });
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    setOrder(id, approvedOver(c.k, 2450));
    const done = await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    expect(done).toMatchObject({ status: 200, body: { status: 'APPROVED', terminal_serial: SERIAL, amount_cents: 2450, method: 'CREDIT', card_brand: 'VISA', authorization_code: 'AUT123' } });
    expect(String(done.body.nsu)).toMatch(/^N/);
    expect(fake.closes).toContain(id);
    expect(row(c.k)).toMatch(/^approved\|/);
    // Estado final não é reconsultado.
    const before = fake.closes.length;
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    expect(fake.closes.length).toBe(before);
  });

  it('recusa definitiva do envio: DECLINED e a reserva pode ser liberada', async () => {
    const c = setup();
    fake.next = async () => { throw new PaymentTerminalProviderError('terminal_busy', { httpStatus: 409 }); };
    expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(row(c.k)).toMatch(/^rejected\|-/);
    expect(sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'recusada')`, { tenant: A })).not.toBe('');
  });

  it('envio sem resposta nunca é repetido: acha o pedido pela referência ou, passado o prazo, revisão manual segurando a reserva', async () => {
    const c = setup();
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200, body: { status: 'PENDING' } });
    expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200, body: { status: 'PENDING' } });
    expect(fake.creates.filter((x) => x.externalReference === c.k)).toHaveLength(1);
    // O pedido aparece na listagem: segue com ele.
    const found = orderResult({ externalOrderId: 'or_found0001', externalReference: c.k, amountCents: 1000 });
    fake.byReference.set(c.k, found);
    fake.orders.set('or_found0001', found);
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    expect(row(c.k)).toMatch(/^pending\|or_found0001/);

    const d = setup();
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', d.create);
    fake.offset = UNKNOWN_GRACE_MS + 1000;
    const review = await call('Bearer jwt-a', { action: 'status', idempotency_key: d.k });
    expect(review).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW', code: 'DISPATCH_UNKNOWN' } });
    expect(fake.creates.filter((x) => x.externalReference === d.k)).toHaveLength(1);
    // A reserva fica: liberar é recusado.
    expect(() => sql(`SELECT tchefood_release_payment_claim('${d.k}', '${STAFF}', '${token(d.k)}', 'x')`, { tenant: A })).toThrow();
    fake.offset = 0;
  });

  it.each([
    ['valor pago diferente', (k: string) => approvedOver(k, 999), 'PAID_AMOUNT_MISMATCH'],
    ['sem NSU', (k: string) => approvedOver(k, 1000, { nsu: null }), 'APPROVED_WITHOUT_NSU'],
    ['sem autorização', (k: string) => approvedOver(k, 1000, { authorizationCode: null }), 'APPROVED_WITHOUT_AUTHORIZATION'],
    ['bandeira desconhecida', (k: string) => approvedOver(k, 1000, { cardBrand: 'Amex' }), 'UNSUPPORTED_BRAND'],
    ['débito numa cobrança de crédito', (k: string) => approvedOver(k, 1000, { paymentMethodType: 'debit_card' }), 'METHOD_MISMATCH'],
    ['parcelado', (k: string) => approvedOver(k, 1000, { installments: 3 }), 'INSTALLMENTS_MISMATCH'],
    ['parcelado em 2', (k: string) => approvedOver(k, 1000, { installments: 2 }), 'INSTALLMENTS_MISMATCH'],
    ['crédito sem a quantidade de parcelas (GPT P2-76-15)', (k: string) => approvedOver(k, 1000, { installments: null }), 'INSTALLMENTS_UNKNOWN'],
    ['outra maquininha', (k: string) => approvedOver(k, 1000, { externalTerminalId: 'OUTRA-99' }), 'TERMINAL_MISMATCH'],
    ['sem maquininha ecoada', (k: string) => approvedOver(k, 1000, { externalTerminalId: null }), 'APPROVED_WITHOUT_TERMINAL'],
    ['outra referência', () => approvedOver('outra-ref', 1000, {}), 'REFERENCE_MISMATCH'],
    ['sem charge', (k: string) => approvedOver(k, 1000, { externalPaymentId: null }), 'APPROVED_WITHOUT_CHARGE'],
  ])('aprovação incompleta ou diferente (%s) vai para revisão manual e segura a reserva', async (_name, over, code) => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    setOrder(id, { ...over(c.k), ...(code === 'REFERENCE_MISMATCH' ? { externalReference: 'outra-ref' } : {}) });
    const r = await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    expect(r).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW', code } });
    expect(row(c.k)).toBe(`manual_review|${id}|${code}`);
    expect(() => sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'x')`, { tenant: A })).toThrow();
  });

  it('encerrar não estorna: só "cancelada" depois da espera, e pagamento que aparece antes vence', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    // Prazo do cartão ainda corre: o encerramento por tempo é recusado pelo banco.
    expect(await call('Bearer jwt-a', cancelBody(c, 1000, { reason: 'timeout', staff_id: undefined }))).toMatchObject({ status: 409, body: { error: 'too_early' } });
    // Conta, valor ou forma diferentes: recusa.
    expect(await call('Bearer jwt-a', cancelBody(c, 999))).toMatchObject({ status: 409, body: { error: 'idempotency_conflict' } });
    const asked = await call('Bearer jwt-a', cancelBody(c, 1000));
    expect(asked).toMatchObject({ status: 200, body: { status: 'PENDING' } });
    expect(fake.cancels).toContain(id);
    // A Stone já devolve "fechado sem charge", mas dentro da espera a maquininha ainda aceita cartão: segue PENDING.
    setOrder(id, { status: 'cancelled', rawStatus: 'canceled' });
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    // Passada a espera, vale o fim.
    passSettle(c.k);
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'DECLINED' } });
    expect(row(c.k)).toMatch(/^cancelled\|/);
    fake.offset = 0;

    // Pagamento que aparece depois do pedido de encerramento vence.
    const d = setup(1000);
    await call('Bearer jwt-a', d.create);
    const did = orderOf(d.k);
    await call('Bearer jwt-a', cancelBody(d, 1000));
    setOrder(did, approvedOver(d.k, 1000));
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: d.k })).toMatchObject({ body: { status: 'APPROVED' } });
  });

  it('cobrança nunca enviada que é encerrada vira "cancelada" no banco, sem nada ir à Stone', async () => {
    const c = setup(1000);
    // Aberta no banco (a reserva já existe), mas o envio nunca saiu daqui.
    sql(`BEGIN; SET LOCAL ROLE service_role; SELECT tchefood_open_stone_charge('${A}', '${c.k}', '${T_STONE}', '${STAFF}'); COMMIT;`);
    const before = { creates: fake.creates.length, cancels: fake.cancels.length };
    const r = await call('Bearer jwt-a', cancelBody(c, 1000));
    expect(r).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(row(c.k)).toBe('cancelled|-|-');
    expect({ creates: fake.creates.length, cancels: fake.cancels.length }).toEqual(before);
    // A criação atrasada do mesmo pedido não chega mais à Stone.
    expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(fake.creates.length).toBe(before.creates);
  });

  it('o banco recusa "cancelada" de leitura velha ou sem os 120 s do fechamento visto (Codex #76 P1, GPT P2-76-04)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const store = supabaseStoneStore(serviceDb(target!, DB), A);
    const stale = (await store.findByKey(c.k))!;
    // O encerramento é pedido depois de a consulta ler a cobrança: gravar "cancelada" direto não passa.
    await call('Bearer jwt-a', cancelBody(c, 1000));
    await expect(store.update(stale, { status: 'cancelled', raw_status: 'canceled' })).rejects.toThrow();
    expect(row(c.k)).toMatch(/^pending\|/);
    // O pedido de encerramento NÃO é fechamento visto (GPT r2 P0-76-01): closed_at só nasce quando a leitura mostra o pedido fechado.
    expect(sql(`SELECT closed_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    expect(() => sql(`BEGIN; SET LOCAL ROLE service_role; UPDATE stone_charges SET status = 'cancelled' WHERE idempotency_key = '${c.k}'; COMMIT;`)).toThrow(/120 segundos/);
    setOrder(orderOf(c.k), { status: 'cancelled', rawStatus: 'canceled' });
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    // Mesmo com o fechamento visto, a service role não cancela antes dos 120 s (relógio do banco).
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    expect(() => sql(`BEGIN; SET LOCAL ROLE service_role; UPDATE stone_charges SET status = 'cancelled' WHERE idempotency_key = '${c.k}'; COMMIT;`)).toThrow(/120 segundos/);
    // Depois dos 120 s gravados, passa.
    passSettle(c.k);
    sql(`BEGIN; SET LOCAL ROLE service_role; UPDATE stone_charges SET status = 'cancelled' WHERE idempotency_key = '${c.k}'; COMMIT;`);
    expect(row(c.k)).toMatch(/^cancelled\|/);
    fake.offset = 0;
  });

  it('pedido fechado por outro caminho (contingência de gravação, expiração) também cumpre os 120 s, e o pagamento tardio vence (GPT P0-76-01)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    // Sem nenhum pedido de encerramento registrado: o fechamento foi feito de fora (ou pela contingência sem registro).
    expect(sql(`SELECT cancel_requested_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    setOrder(id, { status: 'cancelled', rawStatus: 'canceled' });
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ status: 200, body: { status: 'PENDING' } });
    expect(row(c.k)).toMatch(/^pending\|/);
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    // O cartão que passa dentro da espera vence.
    setOrder(id, approvedOver(c.k, 1000));
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'APPROVED' } });
    // Sem pagamento, só cancela depois da espera.
    const d = setup(1000);
    await call('Bearer jwt-a', d.create);
    const did = orderOf(d.k);
    setOrder(did, { status: 'cancelled', rawStatus: 'canceled' });
    await call('Bearer jwt-a', { action: 'status', idempotency_key: d.k });
    expect(row(d.k)).toMatch(/^pending\|/);
    passSettle(d.k);
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: d.k })).toMatchObject({ body: { status: 'DECLINED' } });
    fake.offset = 0;
  });

  it('a espera conta do fechamento visto, não do pedido de encerramento: nova tentativa depois de falha não pula a espera (Codex #76 P1)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    // 1ª tentativa de fechar falha (fechamento incerto): encerramento pedido, nada fechado.
    fake.cancelFails = true;
    await call('Bearer jwt-a', cancelBody(c, 1000));
    fake.cancelFails = false;
    expect(sql(`SELECT closed_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    // Muito depois do pedido de encerramento, a consulta vê o pedido fechado pela primeira vez: a espera começa AGORA e a
    // cobrança NÃO vira cancelada na hora.
    fake.offset = CANCEL_SETTLE_MS + 5000;
    setOrder(id, { status: 'cancelled', rawStatus: 'canceled' });
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ status: 200, body: { status: 'PENDING' } });
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    expect(row(c.k)).toMatch(/^pending\|/);
    // O pagamento que aparecer dentro da espera ainda vence.
    setOrder(id, approvedOver(c.k, 1000));
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'APPROVED' } });
    fake.offset = 0;
    // O banco recusa "cancelada" sem fechamento visto.
    const d = setup(1000);
    await call('Bearer jwt-a', d.create);
    fake.cancelFails = true;
    await call('Bearer jwt-a', cancelBody(d, 1000));
    fake.cancelFails = false;
    expect(() => sql(`BEGIN; SET LOCAL ROLE service_role; UPDATE stone_charges SET status = 'cancelled' WHERE idempotency_key = '${d.k}'; COMMIT;`)).toThrow(/fechamento/);
  });

  it('pedido achado só pela referência, já fechado: a conferência liga o pedido, conta a espera e depois cancela com PIN (Codex #76 P2)', async () => {
    const c = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', c.create);
    // Encerramento pedido sem pedido conhecido: revisão manual com encerramento registrado.
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    const closed = orderResult({ externalOrderId: 'or_closed001', externalReference: c.k, amountCents: 1000, status: 'cancelled', rawStatus: 'canceled' });
    fake.byReference.set(c.k, closed);
    fake.orders.set('or_closed001', closed);
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    // 1ª conferência: vê o fechamento, liga o pedido e começa a espera (sem erro 500).
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(row(c.k)).toBe('manual_review|or_closed001|DISPATCH_UNKNOWN');
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    // Antes dos 120 s do banco o gerente também não cancela (nem pela RPC, mesmo com PIN válido e evidência).
    expect(() => sql(`BEGIN; SET LOCAL ROLE service_role; SELECT tchefood_resolve_stone_charge('${A}', '${orderIdOf(c.k)}', 'cancelled', '{}'::jsonb, '${STAFF}', '8642', 'conferido no portal da Stone', '{"operation":"or_closed001"}'::jsonb); COMMIT;`)).toThrow(/120 segundos/);
    passSettle(c.k);
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(row(c.k)).toMatch(/^cancelled\|or_closed001/);
    fake.offset = 0;
  });

  it('revisão manual: PIN errado não confere nada; PIN certo + o que a Stone prova libera', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    setOrder(id, approvedOver(c.k, 999));
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    expect(row(c.k)).toMatch(/^manual_review/);
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    // A Stone ainda mostra valor diferente: segue em revisão e não gasta PIN.
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    // O pedido aparece paga no valor certo.
    setOrder(id, approvedOver(c.k, 1000));
    expect(await call('Bearer jwt-a', { ...rec, manager_pin: '1111' })).toMatchObject({ status: 403, body: { error: 'manager_denied' } });
    expect(row(c.k)).toMatch(/^manual_review/);
    expect(await call('Bearer jwt-a', { ...rec, manager_pin: '' })).toMatchObject({ status: 403, body: { error: 'manager_required' } });
    const ok = await call('Bearer jwt-a', rec);
    expect(ok).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
    expect(row(c.k)).toMatch(/^approved\|/);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'idempotency_key' = '${c.k}'`)).toBe('1');
  });

  it('pedido com referência errada não é ligado: a conciliação ainda acha o pedido certo (GPT P1-76-02)', async () => {
    const c = setup(1000);
    fake.next = async () => orderResult({ externalOrderId: 'or_wrong0001', externalReference: 'outra-referencia', amountCents: 1000 });
    await call('Bearer jwt-a', c.create);
    expect(row(c.k)).toBe('manual_review|-|REFERENCE_MISMATCH');
    expect(sql(`SELECT raw_status FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('diverging_order:or_wrong0001');
    // O pedido certo aparece, aprovado: o gerente confere pela referência e a cobrança fecha sem mexer no banco à mão.
    const good = orderResult({ externalOrderId: 'or_right0001', amountCents: 1000, ...approvedOver(c.k!, 1000), externalReference: c.k! });
    fake.byReference.set(c.k!, good);
    fake.orders.set('or_right0001', good);
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
    expect(row(c.k)).toMatch(/^approved\|or_right0001/);
  });

  it('maquininha desativada depois de aberta a cobrança: a repetição do pedido não envia nada (GPT P1-76-03)', async () => {
    const c = setup(1000);
    sql(`BEGIN; SET LOCAL ROLE service_role; SELECT tchefood_open_stone_charge('${A}', '${c.k}', '${T_STONE}', '${STAFF}'); COMMIT;`);
    sql(`UPDATE pos_terminals SET online = false WHERE id = '${T_STONE}'`);
    try {
      const before = fake.creates.length;
      expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 409, body: { error: 'terminal_inactive' } });
      // Nem pela RPC do envio: o banco também confere a maquininha.
      expect(sql(`BEGIN; SET LOCAL ROLE service_role; SELECT tchefood_begin_stone_dispatch('${A}', '${orderIdOf(c.k)}'); COMMIT;`)).toBe('f');
      expect(fake.creates.length).toBe(before);
      expect(sql(`SELECT dispatched_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    } finally {
      sql(`UPDATE pos_terminals SET online = true WHERE id = '${T_STONE}'`);
    }
  });

  it('plano da loja sem maquininha: cobrança nova recusada sem gravar nem enviar e a reserva pode ser solta; a já criada vai até o fim', async () => {
    const plan = (id: string) => sql(`INSERT INTO store_subscriptions (tenant_id, plan_id, monthly_price, status, billing_day, contact_name, contact_phone)
      VALUES ('${A}', '${id}', 99, 'ACTIVE', 10, 'Contato', '5532210000') ON CONFLICT (tenant_id) DO UPDATE SET plan_id = EXCLUDED.plan_id`);
    try {
      plan('salao-pro');
      const open = setup(1000);
      expect(await call('Bearer jwt-a', open.create)).toMatchObject({ status: 200, body: { status: 'PENDING' } });
      plan('bistro');
      const c = setup(1000);
      const before = fake.creates.length;
      const res = await call('Bearer jwt-a', c.create);
      expect(res).toMatchObject({ status: 409, body: { error: 'plan_without_terminal' } });
      expect(res.body.message).toContain('Nada foi cobrado');
      expect(fake.creates.length).toBe(before);
      // A chave fica bloqueada no banco (nunca enviada): é o que sustenta o "nada foi cobrado" diante de um segundo pedido.
      expect(sql(`SELECT status || '|' || raw_status || '|' || (dispatched_at IS NULL) FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('cancelled|voided_before_send|true');
      expect(sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'recusada')`, { tenant: A })).not.toBe('');
      // A cobrança aberta antes da troca: a repetição não manda outra, e o pagamento do cliente é aprovado.
      expect(await call('Bearer jwt-a', open.create)).toMatchObject({ status: 200, body: { status: 'PENDING' } });
      setOrder(orderOf(open.k), approvedOver(open.k, 1000));
      expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: open.k })).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
      expect(fake.creates.length).toBe(before);
    } finally {
      sql(`DELETE FROM store_subscriptions WHERE tenant_id = '${A}'`);
    }
  });

  describe('dois pedidos da mesma chave com o plano trocado no meio (GPT PR 98)', () => {
    const plan = (id: string) => sql(`INSERT INTO store_subscriptions (tenant_id, plan_id, monthly_price, status, billing_day, contact_name, contact_phone)
      VALUES ('${A}', '${id}', 99, 'ACTIVE', 10, 'Contato', '5532210000') ON CONFLICT (tenant_id) DO UPDATE SET plan_id = EXCLUDED.plan_id`);
    const sent = (k: string) => fake.creates.filter((x) => x.externalReference === k).length;
    const release = (k: string) => sql(`SELECT tchefood_release_payment_claim('${k}', '${STAFF}', '${token(k)}', 'recusada')`, { tenant: A });
    afterEach(() => {
      rpcHooks.clear();
      sql(`DELETE FROM store_subscriptions WHERE tenant_id = '${A}'`);
    });

    it('um leu o plano com maquininha e ainda não gravou: depois do "nada foi cobrado" do outro, nada é enviado', async () => {
      plan('salao-pro');
      const c = setup(1000);
      let refused: Awaited<ReturnType<typeof call>> | null = null;
      rpcHooks.set('tchefood_tenant_modules', async (run) => {
        const withTerminal = await run();
        plan('bistro');
        refused = await call('Bearer jwt-a', c.create);
        return withTerminal;
      });
      const first = await call('Bearer jwt-a', c.create);
      expect(refused).toMatchObject({ status: 409, body: { error: 'plan_without_terminal' } });
      expect(first).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
      expect(sent(c.k)).toBe(0);
      expect(release(c.k)).not.toBe('');
      expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
      expect(sent(c.k)).toBe(0);
    });

    it('um gravou e ainda não enviou: a recusa do outro impede o envio', async () => {
      plan('salao-pro');
      const c = setup(1000);
      let openGate = () => {};
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      let reached = () => {};
      const atDispatch = new Promise<void>((resolve) => { reached = resolve; });
      let first: ReturnType<typeof call> | null = null;
      rpcHooks.set('tchefood_tenant_modules', async (run) => {
        rpcHooks.set('tchefood_begin_stone_dispatch', async (dispatch) => {
          reached();
          await gate;
          return dispatch();
        });
        first = call('Bearer jwt-a', c.create);
        await atDispatch;
        plan('bistro');
        return run();
      });
      expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 409, body: { error: 'plan_without_terminal' } });
      openGate();
      expect(await first!).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
      expect(sent(c.k)).toBe(0);
      expect(release(c.k)).not.toBe('');
    });

    it('pedido que não confere com a reserva não encerra a cobrança certa que está para sair (Codex PR 98)', async () => {
      plan('salao-pro');
      const c = setup(1000);
      let openGate = () => {};
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      let reached = () => {};
      const atDispatch = new Promise<void>((resolve) => { reached = resolve; });
      let first: ReturnType<typeof call> | null = null;
      rpcHooks.set('tchefood_tenant_modules', async (run) => {
        rpcHooks.set('tchefood_begin_stone_dispatch', async (dispatch) => {
          reached();
          await gate;
          return dispatch();
        });
        first = call('Bearer jwt-a', c.create);
        await atDispatch;
        plan('bistro');
        return run();
      });
      expect(await call('Bearer jwt-a', { ...c.create, amount_cents: 2000 })).toMatchObject({ status: 409, body: { error: 'idempotency_conflict' } });
      openGate();
      expect(await first!).toMatchObject({ status: 200, body: { status: 'PENDING' } });
      expect(sent(c.k)).toBe(1);
    });

    it('pedido divergente recusado não deixa cobrança: o pedido certo depois é recusado pelo plano e nada vai à Stone (GPT PR 98, P1-01)', async () => {
      plan('bistro');
      const c = setup(1000);
      expect(await call('Bearer jwt-a', { ...c.create, amount_cents: 2000 })).toMatchObject({ status: 409, body: { error: 'idempotency_conflict' } });
      expect(sql(`SELECT count(*) FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('0');
      expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 409, body: { error: 'plan_without_terminal' } });
      expect(sent(c.k)).toBe(0);
      expect(sql(`SELECT status || '|' || raw_status FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('cancelled|voided_before_send');
    });

    it('a função da recusa é só do servidor', () => {
      const c = setup(1000);
      const recusa = `SELECT tchefood_refuse_stone_charge('${A}', '${c.k}', '${T_STONE}', '${STAFF}', '${c.o}', 'CREDIT', 1000)`;
      expect(() => sql(recusa, { tenant: A })).toThrow(/permission denied/);
    });

    it('um já enviou: o outro devolve o estado da cobrança, nunca "nada foi cobrado", e não a encerra', async () => {
      plan('salao-pro');
      const c = setup(1000);
      rpcHooks.set('tchefood_tenant_modules', async (run) => {
        expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200, body: { status: 'PENDING' } });
        plan('bistro');
        return run();
      });
      expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200, body: { status: 'PENDING' } });
      expect(sent(c.k)).toBe(1);
      expect(sql(`SELECT cancel_requested_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
      expect(() => release(c.k)).toThrow();
    });
  });

  it('NSU maior que a coluna nunca é cortado: vai para a conferência (GPT P2-76-05)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    setOrder(orderOf(c.k), approvedOver(c.k, 1000, { nsu: 'N'.repeat(51) }));
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    expect(row(c.k)).toMatch(/^manual_review\|[^|]+\|NSU_TOO_LONG$/);
    expect(sql(`SELECT nsu IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
  });

  it('recusas do banco no encerramento e na conferência viram 4xx, não 500 (GPT P2-76-06)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const stranger = '99999999-9999-4999-8999-999999999999';
    expect(await call('Bearer jwt-a', cancelBody(c, 1000, { staff_id: stranger }))).toMatchObject({ status: 403, body: { error: 'invalid_staff' } });
    setOrder(orderOf(c.k), approvedOver(c.k, 999));
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    setOrder(orderOf(c.k), approvedOver(c.k, 1000));
    expect(await call('Bearer jwt-a', { action: 'reconcile', idempotency_key: c.k, staff_id: stranger, manager_pin: '8642', reason_text: 'conferido no portal da Stone' })).toMatchObject({ status: 403 });
  });

  it('recusa definitiva da criação depois do cancelamento concorrente fica como prova e o gerente a resolve (Codex #76 P2)', async () => {
    const c = setup(1000);
    // O POST de criação está em andamento: enquanto isso o operador encerra e a cobrança vai para a revisão manual.
    fake.next = async () => {
      await call('Bearer jwt-a', cancelBody(c, 1000));
      throw new PaymentTerminalProviderError('invalid_request');
    };
    await call('Bearer jwt-a', c.create);
    expect(row(c.k)).toMatch(/^manual_review\|-\|/);
    expect(sql(`SELECT raw_status FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('create_failed:invalid_request');
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', { ...rec, manager_pin: '0000' })).toMatchObject({ status: 403 });
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(row(c.k)).toMatch(/^rejected\|/);
  });

  // GPT r7 P1-76-17: a revisão manual que chega ENTRE a leitura e o UPDATE da recusa definitiva não perde a prova.
  it('recusa definitiva com a revisão manual chegando entre a leitura e o UPDATE: a prova create_failed fica gravada e o gerente resolve (GPT r7 P1-76-17)', async () => {
    const c = setup(1000);
    fake.next = async () => {
      beforeUpdate = () => sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET status = 'manual_review', raw_status_detail = 'DISPATCH_UNKNOWN' WHERE idempotency_key = '${c.k}'; COMMIT;`);
      throw new PaymentTerminalProviderError('invalid_request');
    };
    await call('Bearer jwt-a', c.create);
    expect(beforeUpdate).toBeNull();
    expect(row(c.k)).toMatch(/^manual_review\|-\|/);
    expect(sql(`SELECT raw_status FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('create_failed:invalid_request');
    expect(() => sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'x')`, { tenant: A })).toThrow();
    clearPinFailures();
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(row(c.k)).toMatch(/^rejected\|/);
  });

  // GPT r7 P1-76-18: identidade provada liga o identificador mesmo com o comprovante financeiro incompleto.
  it('conferência: pedido legítimo achado uma vez pela referência, aprovado sem NSU, fica ligado; o comprovante completo só pelo identificador permite resolver (GPT r7 P1-76-18)', async () => {
    const c = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', c.create);
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    expect(orderOf(c.k)).toBe('');
    const noNsu = orderResult({ ...approvedOver(c.k, 1000, { nsu: null }), externalOrderId: 'or_nonsu_lnk1', externalReference: c.k, amountCents: 1000 });
    fake.orders.set('or_nonsu_lnk1', noNsu);
    fake.byReference.set(c.k, noNsu);
    fake.refOnce = true;
    clearPinFailures();
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    fake.refOnce = false;
    expect(row(c.k)).toMatch(/^manual_review\|or_nonsu_lnk1/);
    // A busca por referência não acha mais; o comprovante completo aparece só pelo identificador.
    fake.byReference.delete(c.k);
    fake.orders.set('or_nonsu_lnk1', { ...noNsu, nsu: `N${c.k.slice(-6)}9` });
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
  });

  // GPT r8 P2-76-19: a ligação do identificador não depende do PIN. Cada fim admitido na conferência é testado.
  for (const fim of [
    { nome: 'aprovado', over: (k: string) => approvedOver(k, 1000), ok: 'APPROVED', row: /^approved\|/ },
    { nome: 'recusado', over: () => ({ status: 'rejected' as const, rawStatus: 'failed' }), ok: 'DECLINED', row: /^rejected\|/ },
  ]) {
    for (const pinRuim of ['errado', 'bloqueado']) {
      it(`conferência: pedido ${fim.nome} achado uma só vez pela referência fica ligado mesmo com PIN ${pinRuim}; o PIN certo resolve pelo identificador (GPT r8 P2-76-19)`, async () => {
        const c = setup(1000);
        fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
        await call('Bearer jwt-a', c.create);
        expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
        expect(orderOf(c.k)).toBe('');
        const id = `or_pin_${fim.nome}_${pinRuim}`.slice(0, 30);
        const ord = orderResult({ ...fim.over(c.k), externalOrderId: id, externalReference: c.k, amountCents: 1000 });
        fake.orders.set(id, ord);
        fake.byReference.set(c.k, ord);
        fake.refOnce = true;
        clearPinFailures();
        const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
        const tentativas = pinRuim === 'errado' ? 1 : 4;
        for (let i = 0; i < tentativas; i++) {
          expect(await call('Bearer jwt-a', { ...rec, manager_pin: '1111' })).toMatchObject({ status: 403, body: { error: 'manager_denied' } });
        }
        fake.refOnce = false;
        expect(row(c.k)).toMatch(new RegExp(`^manual_review\\|${id}`));
        expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'idempotency_key' = '${c.k}'`)).toBe('0');
        expect(() => sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'x')`, { tenant: A })).toThrow();
        fake.byReference.delete(c.k);
        clearPinFailures();
        expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: fim.ok } });
        expect(row(c.k)).toMatch(fim.row);
        expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'idempotency_key' = '${c.k}'`)).toBe('1');
        expect(fake.creates.filter((x) => x.externalReference === c.k)).toHaveLength(1);
      });
    }
  }

  it('conferência: pedido com identidade divergente (valor) nunca é ligado (GPT r7 P1-76-18)', async () => {
    const c = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', c.create);
    await call('Bearer jwt-a', cancelBody(c, 1000));
    const other = orderResult({ ...approvedOver(c.k, 999, { nsu: null }), externalOrderId: 'or_wrongamt_1', externalReference: c.k, amountCents: 999 });
    fake.orders.set('or_wrongamt_1', other);
    fake.byReference.set(c.k, other);
    clearPinFailures();
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(orderOf(c.k)).toBe('');
    fake.byReference.delete(c.k);
  });

  // GPT r2 P0-76-01: "cancellation_pending" é só um pedido; os 120 s começam quando o pedido aparece fechado.
  it('pedido de encerramento pendente não inicia a espera: ela começa quando o fechamento aparece, e o pagamento nesse intervalo vence', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    await call('Bearer jwt-a', cancelBody(c, 1000)); // o provedor falso responde cancellation_pending
    expect(fake.cancels).toContain(id);
    expect(sql(`SELECT closed_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    // Um minuto depois (dentro do prazo do encerramento) o pedido segue pendente: nada de closed_at, nada de cancelada.
    fake.offset = 60_000;
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    expect(sql(`SELECT closed_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    // O fechamento aparece AGORA: a espera conta daqui e ainda é PENDING.
    setOrder(id, { status: 'cancelled', rawStatus: 'canceled' });
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    // A aprovação dentro do intervalo prevalece.
    setOrder(id, approvedOver(c.k, 1000));
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'APPROVED' } });
    fake.offset = 0;
  });

  // GPT r2 P1-76-02: pedido sem a maquininha ecoada é identidade provisória: não se liga.
  it('pedido sem maquininha ecoada não é ligado; o pedido certo, com a maquininha, é ligado e aprovado depois', async () => {
    const c = setup(1000);
    fake.next = async () => {
      const res = orderResult({ externalOrderId: 'or_noserial1', externalReference: c.k, amountCents: 1000, externalTerminalId: null });
      fake.orders.set('or_noserial1', res);
      return res;
    };
    await call('Bearer jwt-a', c.create);
    expect(sql(`SELECT external_order_id IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    expect(sql(`SELECT raw_status FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('provisional_order:or_noserial1');
    // O pedido legítimo (mesma referência, com a maquininha) aparece pela referência e aí sim é ligado.
    const good = orderResult({ externalOrderId: 'or_withserial1', externalReference: c.k, amountCents: 1000 });
    fake.orders.set('or_withserial1', good);
    fake.byReference.set(c.k, good);
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    expect(orderOf(c.k)).toBe('or_withserial1');
    setOrder('or_withserial1', approvedOver(c.k, 1000));
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'APPROVED' } });
    fake.byReference.delete(c.k);
  });

  // GPT r3 P0-76-08: a identidade do pedido vale também na conferência do gerente (mesma função da criação e da consulta).
  it('conferência: pedido cancelado sem maquininha não liga nem cancela, mesmo com PIN e depois dos 120 s; o pedido legítimo depois é recuperado (GPT P0-76-08)', async () => {
    const c = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', c.create);
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    const noSerial = orderResult({ externalOrderId: 'or_cxl_noserial', externalReference: c.k, amountCents: 1000, status: 'cancelled', rawStatus: 'canceled', externalTerminalId: null });
    fake.byReference.set(c.k, noSerial);
    fake.orders.set('or_cxl_noserial', noSerial);
    fake.offset = CANCEL_SETTLE_MS + 5000;
    for (let i = 0; i < 2; i++) {
      expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
      expect(sql(`SELECT status || '|' || coalesce(external_order_id, '-') || '|' || (closed_at IS NULL)::text FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('manual_review|-|true');
    }
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'idempotency_key' = '${c.k}'`)).toBe('0');
    // O pedido legítimo (com a maquininha) aparece: a conferência o liga, conta a espera e só então cancela.
    const good = orderResult({ externalOrderId: 'or_cxl_good', externalReference: c.k, amountCents: 1000, status: 'cancelled', rawStatus: 'canceled' });
    fake.byReference.set(c.k, good);
    fake.orders.set('or_cxl_good', good);
    await call('Bearer jwt-a', rec);
    expect(orderOf(c.k)).toBe('or_cxl_good');
    passSettle(c.k);
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(row(c.k)).toMatch(/^cancelled\|or_cxl_good/);
    fake.offset = 0;
    fake.byReference.delete(c.k);
  });

  // GPT r4 P1-76-11: em revisão manual o pedido legítimo ainda aberto é identificado e fechado, sem sair da revisão.
  it('revisão manual: o pedido legítimo que aparece aberto é fechado pelo encerramento, espera 120 s e o gerente confirma com PIN; sem novo envio (GPT P1-76-11)', async () => {
    const c = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', c.create);
    fake.offset = UNKNOWN_GRACE_MS + 1000;
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'MANUAL_REVIEW', code: 'DISPATCH_UNKNOWN' } });
    // O pedido legítimo aparece pendente.
    const open = orderResult({ externalOrderId: 'or_rev_open1', externalReference: c.k, amountCents: 1000 });
    fake.byReference.set(c.k, open);
    fake.orders.set('or_rev_open1', open);
    // Pedido de outra referência não é fechado.
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    // Sem encerramento pedido, a conferência não fecha nada.
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(fake.cancels).not.toContain('or_rev_open1');
    // O operador pede o encerramento: a Stone recebe o cancelCharge e a cobrança continua em revisão.
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(fake.cancels).toContain('or_rev_open1');
    expect(sql(`SELECT closed_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    // O pedido aparece fechado: grava o fechamento visto e liga o pedido; ainda revisão manual.
    fake.byReference.set(c.k, { ...open, status: 'cancelled', rawStatus: 'canceled' });
    fake.orders.set('or_rev_open1', { ...open, status: 'cancelled', rawStatus: 'canceled' });
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    expect(row(c.k)).toMatch(/^manual_review\|or_rev_open1/);
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    // Antes dos 120 s o gerente não resolve; a reserva continua protegida.
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(() => sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'x')`, { tenant: A })).toThrow();
    passSettle(c.k);
    clearPinFailures();
    expect(await call('Bearer jwt-a', { ...rec, manager_pin: '1111' })).toMatchObject({ status: 403, body: { error: 'manager_denied' } });
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(row(c.k)).toMatch(/^cancelled\|or_rev_open1/);
    expect(fake.creates.filter((x) => x.externalReference === c.k)).toHaveLength(1);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'idempotency_key' = '${c.k}'`)).toBe('1');
    expect(sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'recusada')`, { tenant: A })).not.toBe('');
    fake.offset = 0;
    fake.byReference.delete(c.k);
  });

  it('revisão manual: pedido de outra referência ou sem maquininha não é fechado no encerramento; cartão aprovado na espera vence (GPT P1-76-11)', async () => {
    const c = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', c.create);
    fake.offset = UNKNOWN_GRACE_MS + 1000;
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    const before = fake.cancels.length;
    const wrong = orderResult({ externalOrderId: 'or_rev_wrong', externalReference: 'outra-ref', amountCents: 1000 });
    fake.byReference.set(c.k, wrong);
    fake.orders.set('or_rev_wrong', wrong);
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    const noTerm = orderResult({ externalOrderId: 'or_rev_noterm', externalReference: c.k, amountCents: 1000, externalTerminalId: null });
    fake.byReference.set(c.k, noTerm);
    fake.orders.set('or_rev_noterm', noTerm);
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    expect(fake.cancels.length).toBe(before);
    // Pedido legítimo: fechado na Stone, e na espera o cartão é aprovado: a aprovação vence com PIN.
    const good = orderResult({ externalOrderId: 'or_rev_good', externalReference: c.k, amountCents: 1000 });
    fake.byReference.set(c.k, good);
    fake.orders.set('or_rev_good', good);
    await call('Bearer jwt-a', cancelBody(c, 1000));
    expect(fake.cancels).toContain('or_rev_good');
    fake.byReference.set(c.k, { ...good, status: 'cancelled', rawStatus: 'canceled' });
    fake.orders.set('or_rev_good', { ...good, status: 'cancelled', rawStatus: 'canceled' });
    await call('Bearer jwt-a', cancelBody(c, 1000));
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    const paid = { ...good, ...approvedOver(c.k, 1000) };
    fake.byReference.set(c.k, paid);
    fake.orders.set('or_rev_good', paid);
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    clearPinFailures();
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
    expect(row(c.k)).toMatch(/^approved\|or_rev_good/);
    fake.offset = 0;
    fake.byReference.delete(c.k);
  });

  // GPT r4 P2-76-12: a conferência do gerente também exige pedido ligado, fechamento visto e 120 s para "cancelada".
  it('RPC do gerente: "cancelada" exige pedido ligado, fechamento visto e 120 s; sem isso o banco recusa e nada é gravado (GPT P2-76-12)', async () => {
    clearPinFailures();
    const rpc = (id: string, pin: string) => sql(`BEGIN; SET LOCAL ROLE service_role; SELECT tchefood_resolve_stone_charge('${A}', '${id}', 'cancelled', '{}'::jsonb, '${STAFF}', '${pin}', 'conferido no portal da Stone', '{"operation":"x"}'::jsonb); COMMIT;`);
    const audits = (k: string) => sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'idempotency_key' = '${k}'`);
    const force = (k: string, set: string) => sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET status = 'manual_review', ${set} WHERE idempotency_key = '${k}'; COMMIT;`);
    const stillHeld = (k: string) => expect(() => sql(`SELECT tchefood_release_payment_claim('${k}', '${STAFF}', '${token(k)}', 'x')`, { tenant: A })).toThrow();

    // Enviada e sem pedido conhecido: PIN certo não basta.
    const a = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', a.create);
    fake.offset = UNKNOWN_GRACE_MS + 1000;
    await call('Bearer jwt-a', { action: 'status', idempotency_key: a.k });
    fake.offset = 0;
    expect(row(a.k)).toMatch(/^manual_review\|-/);
    expect(() => rpc(orderIdOf(a.k), '8642')).toThrow(/sem prova|TF007|enviada/);
    expect(row(a.k)).toMatch(/^manual_review\|-/);
    expect(audits(a.k)).toBe('0');
    stillHeld(a.k);
    // PIN errado: recusado, nada resolvido.
    rpc(orderIdOf(a.k), '1111');
    expect(row(a.k)).toMatch(/^manual_review\|-/);
    expect(audits(a.k)).toBe('0');

    // Pedido ligado sem fechamento visto.
    const b = setup(1000);
    await call('Bearer jwt-a', b.create);
    force(b.k, 'raw_status = raw_status');
    expect(() => rpc(orderIdOf(b.k), '8642')).toThrow(/120 segundos/);
    expect(audits(b.k)).toBe('0');
    stillHeld(b.k);
    // Fechamento visto há menos de 120 s.
    force(b.k, 'closed_at = clock_timestamp()');
    expect(() => rpc(orderIdOf(b.k), '8642')).toThrow(/120 segundos/);
    expect(audits(b.k)).toBe('0');
    stillHeld(b.k);
    // Fechamento há mais de 120 s e PIN válido: permitido.
    force(b.k, `closed_at = clock_timestamp() - interval '3 minutes'`);
    rpc(orderIdOf(b.k), '8642');
    expect(row(b.k)).toMatch(/^cancelled\|/);
    expect(audits(b.k)).toBe('1');

    // Nunca enviada (sem envio e sem pedido): o fluxo próprio continua permitido.
    const d = setup(1000);
    await call('Bearer jwt-a', d.create);
    force(d.k, 'external_order_id = NULL, dispatched_at = NULL');
    rpc(orderIdOf(d.k), '8642');
    expect(row(d.k)).toMatch(/^cancelled\|-/);
    expect(audits(d.k)).toBe('1');
  });

  // GPT r5 P1-76-13: a resposta do POST que chega depois da revisão manual não se perde; o identificador é ligado e usado.
  it('resposta do envio que chega depois da revisão manual liga o pedido legítimo, mesmo sem a busca por referência achá-lo, e o encerramento o fecha (GPT P1-76-13)', async () => {
    const c = setup(1000);
    let release: (r: PaymentTerminalChargeResult) => void = () => undefined;
    fake.next = () => new Promise<PaymentTerminalChargeResult>((resolve) => { release = resolve; });
    const posting = call('Bearer jwt-a', c.create);
    for (let i = 0; i < 100 && sql(`SELECT dispatched_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`) !== 't'; i++) await new Promise((r) => setTimeout(r, 50));
    // O operador encerra com o POST ainda sem resposta: revisão manual (envio desconhecido).
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    expect(orderOf(c.k)).toBe('');
    // O POST responde com o pedido legítimo; a busca por referência NÃO o acha.
    const legit = orderResult({ externalOrderId: 'or_late_post1', externalReference: c.k, amountCents: 1000 });
    fake.orders.set('or_late_post1', legit);
    release(legit);
    expect(await posting).toMatchObject({ status: 200 });
    expect(row(c.k)).toMatch(/^manual_review\|or_late_post1/);
    expect(fake.cancels).toContain('or_late_post1');
    expect(fake.creates.filter((x) => x.externalReference === c.k)).toHaveLength(1);
    expect(() => sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'x')`, { tenant: A })).toThrow();
    // O pedido aparece fechado: lê pelo identificador (a referência continua sem achar) e conta a espera.
    fake.orders.set('or_late_post1', { ...legit, status: 'cancelled', rawStatus: 'canceled' });
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    passSettle(c.k);
    clearPinFailures();
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'DECLINED' } });
    expect(row(c.k)).toMatch(/^cancelled\|or_late_post1/);
    fake.offset = 0;
  });

  it('pedido achado pela referência e ligado na revisão: as leituras seguintes são pelo identificador (GPT P1-76-13)', async () => {
    const c = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', c.create);
    fake.offset = UNKNOWN_GRACE_MS + 1000;
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    const open = orderResult({ externalOrderId: 'or_byid_open1', externalReference: c.k, amountCents: 1000 });
    fake.byReference.set(c.k, open);
    fake.orders.set('or_byid_open1', open);
    await call('Bearer jwt-a', cancelBody(c, 1000));
    expect(row(c.k)).toMatch(/^manual_review\|or_byid_open1/);
    // A busca por referência deixa de achar; o pedido fechado só aparece pelo identificador.
    fake.byReference.delete(c.k);
    fake.orders.set('or_byid_open1', { ...open, status: 'cancelled', rawStatus: 'canceled' });
    await call('Bearer jwt-a', cancelBody(c, 1000));
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    fake.offset = 0;
  });

  // GPT r5 P1-76-14: pedido ligado que a Stone deixa de devolver não fica PENDING para sempre.
  it('pedido ligado cuja leitura falha sem parar vai para revisão manual depois do prazo; falha isolada não; a conferência resolve com PIN (GPT P1-76-14)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    // Falha isolada: PENDING; a leitura boa seguinte apaga a marca.
    fake.getFails = true;
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    expect(sql(`SELECT raw_status_detail LIKE 'read_failed:%' FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    fake.getFails = false;
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    expect(sql(`SELECT coalesce(raw_status_detail, '') LIKE 'read_failed:%' FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('f');
    // Falha persistente: dentro do prazo segue PENDING, passado o prazo revisão manual.
    fake.getFails = true;
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    fake.offset = UNKNOWN_GRACE_MS + 1000;
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW', code: 'ORDER_UNREADABLE' } });
    expect(row(c.k)).toMatch(new RegExp(`^manual_review\\|${id}\\|ORDER_UNREADABLE`));
    expect(() => sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'x')`, { tenant: A })).toThrow();
    // A Stone volta e mostra o pagamento: o gerente resolve com PIN e a prova completa.
    fake.getFails = false;
    setOrder(id, approvedOver(c.k, 1000));
    clearPinFailures();
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
    expect(fake.creates.filter((x) => x.externalReference === c.k)).toHaveLength(1);
    fake.offset = 0;
  });

  // GPT r6 P1-76-13 residual: a revisão manual que chega ENTRE a leitura e a ligação não é "segundo pedido".
  it('revisão manual concorrente entre a leitura e a ligação: grava o identificador legítimo, sem cancelar nem reenviar (GPT r6 P1-76-13)', async () => {
    const c = setup(1000);
    const legit = orderResult({ externalOrderId: 'or_race_link1', externalReference: c.k, amountCents: 1000 });
    fake.next = async () => {
      fake.orders.set('or_race_link1', legit);
      beforeUpdate = () => sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET status = 'manual_review', raw_status_detail = 'DISPATCH_UNKNOWN' WHERE idempotency_key = '${c.k}'; COMMIT;`);
      return legit;
    };
    expect(await call('Bearer jwt-a', c.create)).toMatchObject({ status: 200 });
    expect(beforeUpdate).toBeNull();
    expect(row(c.k)).toMatch(/^manual_review\|or_race_link1/);
    expect(fake.cancels.filter((x) => x === 'or_race_link1')).toEqual([]);
    expect(fake.creates.filter((x) => x.externalReference === c.k)).toHaveLength(1);
    expect(() => sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'x')`, { tenant: A })).toThrow();
  });

  it('conferência: o pedido já achado é repassado ao fechamento, mesmo que a busca por referência não ache de novo (GPT r6 P1-76-13)', async () => {
    const c = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', c.create);
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'MANUAL_REVIEW' } });
    expect(orderOf(c.k)).toBe('');
    const open = orderResult({ externalOrderId: 'or_known_ord1', externalReference: c.k, amountCents: 1000 });
    fake.orders.set('or_known_ord1', open);
    fake.byReference.set(c.k, open);
    fake.refOnce = true; // a segunda busca por referência não acha mais
    clearPinFailures();
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    fake.refOnce = false;
    expect(row(c.k)).toMatch(/^manual_review\|or_known_ord1/);
    expect(fake.cancels).toContain('or_known_ord1');
  });

  // GPT r6 P1-76-16: encerramento pedido que não se confirma não deixa a cobrança PENDING para sempre.
  it('encerramento pedido, cancelamento falhando e pedido pendente: tenta de novo e, passado o prazo, vai para revisão manual sem liberar a reserva (GPT r6 P1-76-16)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    fake.cancelFails = true;
    expect(await call('Bearer jwt-a', cancelBody(c, 1000))).toMatchObject({ body: { status: 'PENDING' } });
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    // O cancelamento volta a funcionar: a próxima consulta repete o pedido de fechamento (mesma chave de idempotência).
    fake.cancelFails = false;
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    expect(fake.cancels).toContain(id);
    // Sem prova de fechamento depois do prazo: revisão manual, com pedido e reserva.
    fake.cancelFails = true;
    fake.offset = CANCEL_SETTLE_MS + 5000;
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'MANUAL_REVIEW', code: 'CANCEL_UNCONFIRMED' } });
    expect(row(c.k)).toMatch(new RegExp(`^manual_review\\|${id}\\|CANCEL_UNCONFIRMED`));
    expect(sql(`SELECT closed_at IS NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    expect(() => sql(`SELECT tchefood_release_payment_claim('${c.k}', '${STAFF}', '${token(c.k)}', 'x')`, { tenant: A })).toThrow();
    expect(fake.creates.filter((x) => x.externalReference === c.k)).toHaveLength(1);
    // Um pagamento que aparecer depois ainda é reconhecido pelo gerente.
    fake.cancelFails = false;
    fake.offset = 0;
    fake.orders.set(id, { ...fake.orders.get(id)!, ...approvedOver(c.k, 1000) });
    clearPinFailures();
    const rec = { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' };
    expect(await call('Bearer jwt-a', rec)).toMatchObject({ status: 200, body: { status: 'APPROVED' } });
  });

  it('encerramento pedido cujo pedido fecha de verdade não vai para CANCEL_UNCONFIRMED: segue o fluxo da espera de 120 s (GPT r6 P1-76-16)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    await call('Bearer jwt-a', cancelBody(c, 1000));
    fake.orders.set(id, { ...fake.orders.get(id)!, status: 'cancelled', rawStatus: 'canceled' });
    fake.offset = CANCEL_SETTLE_MS + 5000;
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    expect(sql(`SELECT closed_at IS NOT NULL FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('t');
    fake.offset = 0;
  });

  // GPT r6 P2-76-14: a marca da primeira falha de leitura não é reescrita nem usada com leitura velha.
  it('consultas concorrentes: a marca da primeira falha de leitura é preservada (GPT r6 P2-76-14)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    fake.getFails = true;
    beforeUpdate = () => sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET raw_status_detail = 'read_failed:1000' WHERE idempotency_key = '${c.k}'; COMMIT;`);
    await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    expect(sql(`SELECT raw_status_detail FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('read_failed:1000');
    fake.getFails = false;
  });

  it('falha de leitura velha não promove a revisão se outra consulta já apagou a marca com uma leitura boa (GPT r6 P2-76-14)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    fake.getFails = true;
    sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET raw_status_detail = 'read_failed:${Date.now() - 10 * UNKNOWN_GRACE_MS}' WHERE idempotency_key = '${c.k}'; COMMIT;`);
    beforeUpdate = () => sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET raw_status_detail = NULL WHERE idempotency_key = '${c.k}'; COMMIT;`);
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    expect(row(c.k)).toMatch(/^pending\|/);
    // Sem a corrida, a mesma marca velha leva à revisão (a regra de r6 continua valendo).
    sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET raw_status_detail = 'read_failed:${Date.now() - 10 * UNKNOWN_GRACE_MS}' WHERE idempotency_key = '${c.k}'; COMMIT;`);
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'MANUAL_REVIEW', code: 'ORDER_UNREADABLE' } });
    fake.getFails = false;
  });

  it('débito sem parcelas é aprovado; débito parcelado vai para revisão (GPT P2-76-15)', async () => {
    const ok = setup(1000, 'DEBIT');
    await call('Bearer jwt-a', ok.create);
    setOrder(orderOf(ok.k), approvedOver(ok.k, 1000, { paymentMethodType: 'debit_card', installments: null }));
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: ok.k })).toMatchObject({ body: { status: 'APPROVED' } });
    const bad = setup(1000, 'DEBIT');
    await call('Bearer jwt-a', bad.create);
    setOrder(orderOf(bad.k), approvedOver(bad.k, 1000, { paymentMethodType: 'debit_card', installments: 2 }));
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: bad.k })).toMatchObject({ body: { status: 'MANUAL_REVIEW', code: 'INSTALLMENTS_MISMATCH' } });
  });

  // GPT r3 P1-76-02: pedido sem maquininha que volta sempre não segura a cobrança em "creating" para sempre.
  it('pedido sem maquininha que volta sempre: PENDING dentro do prazo, depois revisão manual sem ligar o pedido; encerramento pedido também (GPT P1-76-02)', async () => {
    const c = setup(1000);
    const prov = orderResult({ externalOrderId: 'or_always_prov', externalReference: c.k, amountCents: 1000, externalTerminalId: null });
    fake.byReference.set(c.k, prov);
    fake.orders.set('or_always_prov', prov);
    fake.next = async () => prov;
    const created = await call('Bearer jwt-a', c.create);
    expect(created).toMatchObject({ status: 200, body: { status: 'PENDING' } });
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ body: { status: 'PENDING' } });
    fake.offset = UNKNOWN_GRACE_MS + 2000;
    expect(await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k })).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(row(c.k)).toBe('manual_review|-|ORDER_WITHOUT_TERMINAL');
    expect(sql(`SELECT raw_status FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('provisional_order:or_always_prov');
    // O gerente consegue conferir sem autorizar nada enquanto a identidade for incompleta.
    expect(await call('Bearer jwt-a', { action: 'reconcile', idempotency_key: c.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' })).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    fake.offset = 0;
    // Encerramento pedido antes do prazo: também revisão manual, sem ligar o pedido provisório.
    const d = setup(1000);
    const prov2 = orderResult({ externalOrderId: 'or_always_prov2', externalReference: d.k, amountCents: 1000, externalTerminalId: null });
    fake.byReference.set(d.k, prov2);
    fake.next = async () => prov2;
    await call('Bearer jwt-a', d.create);
    expect(await call('Bearer jwt-a', cancelBody(d, 1000))).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(row(d.k)).toBe('manual_review|-|ORDER_WITHOUT_TERMINAL');
    fake.byReference.delete(c.k);
    fake.byReference.delete(d.k);
  });

  // GPT r3 P2-76-09: identificador de pedido acima da coluna: revisão manual com HTTP 200, nunca 500 nem cortado.
  it('pedido com identificador de 101 caracteres: revisão manual com HTTP 200 na criação e na conferência, sem gravar nem encerrar na Stone (GPT P2-76-09)', async () => {
    const longId = `or_${'x'.repeat(98)}`;
    expect(longId.length).toBe(101);
    const c = setup(1000);
    const cancelsBefore = fake.cancels.length;
    fake.next = async () => orderResult({ externalOrderId: longId, externalReference: c.k, amountCents: 1000 });
    const created = await call('Bearer jwt-a', c.create);
    expect(created).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(row(c.k)).toBe('manual_review|-|ORDER_ID_TOO_LONG');
    expect(fake.cancels.length).toBe(cancelsBefore);
    // Conferência: revisão sem pedido, a Stone devolve o pedido de 101 caracteres já fechado.
    const d = setup(1000);
    fake.next = async () => { throw new PaymentTerminalProviderError('timeout', { outcomeUnknown: true }); };
    await call('Bearer jwt-a', d.create);
    await call('Bearer jwt-a', cancelBody(d, 1000));
    fake.byReference.set(d.k, orderResult({ externalOrderId: longId, externalReference: d.k, amountCents: 1000, status: 'cancelled', rawStatus: 'canceled' }));
    const r = await call('Bearer jwt-a', { action: 'reconcile', idempotency_key: d.k, staff_id: STAFF, manager_pin: '8642', reason_text: 'conferido no portal da Stone' });
    expect(r).toMatchObject({ status: 200, body: { status: 'MANUAL_REVIEW' } });
    expect(sql(`SELECT coalesce(external_order_id, '-') FROM stone_charges WHERE idempotency_key = '${d.k}'`)).toBe('-');
    fake.byReference.delete(d.k);
  });

  // GPT r2 P2-76-05: charge_id maior que a coluna: revisão manual com HTTP 200, nunca 500 nem truncado.
  it('charge_id de 51 caracteres vai para revisão manual com HTTP 200 (CHARGE_ID_TOO_LONG)', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    setOrder(id, approvedOver(c.k, 1000, { externalPaymentId: 'c'.repeat(51) }));
    const r = await call('Bearer jwt-a', { action: 'status', idempotency_key: c.k });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'MANUAL_REVIEW' });
    expect(row(c.k)).toMatch(/^manual_review\|.*\|CHARGE_ID_TOO_LONG$/);
    expect(sql(`SELECT coalesce(external_charge_id, '-') FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe('-');
  });

  // GPT r2 P2-76-07: duas consultas leem closed_at nulo; a segunda não pode virar 500 nem mudar a hora gravada.
  it('duas consultas simultâneas do mesmo fechamento: as duas respondem e o primeiro closed_at fica', async () => {
    const c = setup(1000);
    await call('Bearer jwt-a', c.create);
    const id = orderOf(c.k);
    setOrder(id, { status: 'cancelled', rawStatus: 'canceled' });
    const q = { action: 'status', idempotency_key: c.k };
    const [r1, r2] = await Promise.all([call('Bearer jwt-a', q), call('Bearer jwt-a', q)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(r1.body).toMatchObject({ status: 'PENDING' });
    expect(r2.body).toMatchObject({ status: 'PENDING' });
    const first = sql(`SELECT closed_at FROM stone_charges WHERE idempotency_key = '${c.k}'`);
    expect(first).not.toBe('');
    // Nova leitura não muda a hora.
    await call('Bearer jwt-a', q);
    expect(sql(`SELECT closed_at FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe(first);
    // O repositório, com a leitura velha (closed_at nulo), não atropela: devolve o que está gravado.
    const store = supabaseStoneStore(serviceDb(target!, DB), A);
    const stale = { ...(await store.findByKey(c.k))!, closed_at: null };
    const back = await store.update(stale, { closed_at: new Date(Date.now() + 99_000).toISOString() });
    expect(back.closed_at).not.toBeNull();
    expect(sql(`SELECT closed_at FROM stone_charges WHERE idempotency_key = '${c.k}'`)).toBe(first);
  });

  it('chave e cobrança: loja, maquininha, Secret Key e chaves inválidas', async () => {
    const c = setup();
    expect(await call('Bearer jwt-b', c.create)).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(await call('Bearer jwt-b', { action: 'status', idempotency_key: c.k })).toMatchObject({ status: 404 });
    expect(await call('Bearer jwt-c', { ...c.create, terminal_id: T_STONE })).toMatchObject({ status: 404 });
    expect(await call('Bearer jwt-a', { ...c.create, terminal_id: T_MP })).toMatchObject({ status: 400, body: { error: 'not_stone' } });
    expect(await call('Bearer jwt-a', { ...c.create, idempotency_key: 'x-cancel' })).toMatchObject({ status: 400, body: { error: 'invalid_key' } });
    expect(await call('', c.create)).toMatchObject({ status: 401 });
    expect(await call('Bearer jwt-a', { action: 'estornar', idempotency_key: c.k })).toMatchObject({ status: 400, body: { error: 'action' } });
    // Sem reserva da chave, nada é cobrado.
    const o = order(500);
    const nokey = key('semreserva');
    const before = fake.creates.length;
    expect(await call('Bearer jwt-a', { ...c.create, idempotency_key: nokey, order_id: o, amount_cents: 500 })).toMatchObject({ status: 409, body: { error: 'claim_required' } });
    expect(fake.creates.length).toBe(before);
    // Pedido do aparelho diferente da reserva: recusa e nada vai à Stone.
    const w = setup(1000);
    expect(await call('Bearer jwt-a', { ...w.create, amount_cents: 1200 })).toMatchObject({ status: 409, body: { error: 'idempotency_conflict' } });
    expect(fake.creates.filter((x) => x.externalReference === w.k)).toHaveLength(0);
    // Loja sem Secret Key.
    sql(`INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${'6f6f6f6f-6f6f-46f6-86f6-6f6f6f6f6f6f'}', '${C}', 'Stone C', 'STONE-C1', 'STONE')`);
    expect(await call('Bearer jwt-c', { ...c.create, terminal_id: '6f6f6f6f-6f6f-46f6-86f6-6f6f6f6f6f6f' })).toMatchObject({ status: 412, body: { error: 'not_configured' } });
  });
});

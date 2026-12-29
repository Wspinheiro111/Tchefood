/**
 * Maquininha separada (db/schema_maquininha_separada.sql) no banco de verdade: cartão e Pix cobrados na maquininha
 * da própria loja, no plano sem a integrada. Reserva, comprovante obrigatório, comprovante repetido e o total da
 * maquininha no fechamento do caixa.
 *
 * Só roda com TCHEFOOD_PG=host:porta:usuario (ex.: /var/tmp/tfpg:5499:postgres).
 */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { RECEIPT_CASES, type Paper } from './receiptCases';
import { createSupabaseLikeDb, pgTargetFromEnv, postgrestFetch, psql, psqlFile } from './postgrestEmulator';

const target = pgTargetFromEnv();
const DB = 'tchefood_maquininha_separada_test';
const ROOT = join(__dirname, '..', '..');
const FILE = join(ROOT, 'db', 'schema_maquininha_separada.sql');
/** Plano de R$ 99 (sem a maquininha integrada), de R$ 199 (com ela), e loja sem assinatura (tudo liberado). */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NO_PLAN = '33333333-3333-4333-8333-333333333333';
const STORES = [A, B, NO_PLAN];
const staffOf = (tenant: string) => tenant.replace(/^.{8}/, 'aaaaaaaa');
const managerOf = (tenant: string) => tenant.replace(/^.{8}/, 'bbbbbbbb');
const DAY = 86_400_000;

function sql(q: string): string {
  const r = psql(target!, q, DB);
  if (!r.ok) throw new Error(r.message ?? 'sql');
  return r.out;
}
const token = (n: number) => String(n).padStart(64, '0');
const device = (tenant: string) => ({ role: 'authenticated', sub: '99999999-9999-4999-8999-999999999999', tenant_id: tenant });
async function call(tenant: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: string }> {
  const res = await postgrestFetch(target!, DB, device(tenant))(`http://cloud.test/rest/v1/${path}`, { method, headers: {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) } as never);
  return { status: res.status, body: await res.text() };
}

let seq = 0;
function bill(balance: number, tenant = A): string {
  seq += 1;
  const id = `f0f0f0f0-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  sql(`INSERT INTO dining_tables (tenant_id, number, label) VALUES ('${tenant}', ${1000 + seq}, 'Mesa ${seq}');
       INSERT INTO orders (id, tenant_id, table_id, opened_by_user_id) SELECT '${id}', '${tenant}', id, '${staffOf(tenant)}' FROM dining_tables WHERE tenant_id = '${tenant}' AND number = ${1000 + seq};
       BEGIN; SET LOCAL session_replication_role = replica;
       INSERT INTO order_items (order_id, product_id, waiter_id, quantity, unit_price, total_item_price, sector)
       VALUES ('${id}', gen_random_uuid(), '${staffOf(tenant)}', 1, ${balance}, ${balance}, 'NONE');
       UPDATE orders SET charge_service_fee = false, subtotal_items = ${balance}, total_amount = ${balance}, paid_amount = 0, remaining_balance = ${balance} WHERE id = '${id}';
       COMMIT;`);
  return id;
}

interface Pay { method?: string; acquirer?: string; nsu?: string | null; auth?: string | null; amount?: number; at?: string; tenant?: string; key?: string; serial?: string | null }
const claim = (order: string, key: string, p: Pay = {}) => call(p.tenant ?? A, 'POST', 'rpc/tchefood_claim_payment', {
  p_key: key, p_order: order, p_method: p.method ?? 'CREDIT', p_acquirer: p.acquirer ?? 'EXTERNAL', p_amount_cents: Math.round((p.amount ?? 10) * 100),
  p_expected_balance_cents: Number(sql(`SELECT round(remaining_balance * 100)::bigint FROM orders WHERE id = '${order}'`)),
  p_staff: staffOf(p.tenant ?? A), p_release_token: token(seq),
});
const paymentBody = (order: string, key: string, p: Pay = {}) => ({
  id: crypto.randomUUID(), order_id: order, tenant_id: p.tenant ?? A, waiter_id: staffOf(p.tenant ?? A), terminal_id: null, amount: p.amount ?? 10, tip_amount: 0,
  method: p.method ?? 'CREDIT', status: 'APPROVED', acquirer: p.acquirer ?? 'EXTERNAL', acquirer_cnpj: null, card_brand: null, nsu: p.nsu === undefined ? '123456' : p.nsu,
  authorization_code: p.auth === undefined ? 'A1B2C3' : p.auth, terminal_serial: p.serial ?? null, idempotency_key: key, created_at: p.at ?? new Date().toISOString(),
});
const register = (order: string, key: string, p: Pay = {}) => call(p.tenant ?? A, 'POST', 'rpc/tchefood_register_payment', { p_payment: paymentBody(order, key, p) });

/**
 * O mesmo registro numa conexão própria, que fica com a transação ABERTA por `holdSeconds` depois de gravar. O call() acima usa
 * um psql síncrono: dois dele num Promise.all rodam um depois do outro, e não provam nada sobre concorrência.
 */
function registerHolding(name: string, order: string, key: string, p: Pay, holdSeconds: number): Promise<{ ok: boolean; err: string }> {
  const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const child = spawn('psql', ['-h', target!.host, '-p', target!.port, '-U', target!.user, '-d', DB, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1'], { env: { ...process.env, PGAPPNAME: name } });
  let err = '';
  child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
  child.stdin.end(`BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', ${q(JSON.stringify(device(p.tenant ?? A)))}, true);
    SELECT public.tchefood_register_payment(${q(JSON.stringify(paymentBody(order, key, p)))}::jsonb); SELECT pg_sleep(${holdSeconds}); COMMIT;`);
  return new Promise((resolve) => child.on('close', (code) => resolve({ ok: code === 0, err })));
}
/** Espera a conexão chegar ao estado (uma consulta de pg_stat_activity por vez). */
async function until(name: string, where: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (sql(`SELECT count(*) FROM pg_stat_activity WHERE application_name = '${name}' AND ${where}`) !== '0') return;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  throw new Error(`${name} não chegou a: ${where}`);
}
/** Duas conexões: a primeira grava e segura a transação; a segunda tenta com ela ainda aberta. Devolve o que houve com cada uma. */
async function race(one: Pay, two: Pay) {
  const [o1, o2] = [bill(50), bill(50)];
  const [k1, k2] = [crypto.randomUUID(), crypto.randomUUID()];
  expect((await claim(o1, k1, one)).status).toBe(200);
  expect((await claim(o2, k2, two)).status).toBe(200);
  const tag = `race${seq}`;
  const first = registerHolding(`${tag}a`, o1, k1, one, 1.5);
  await until(`${tag}a`, "query ILIKE '%pg_sleep%' AND state = 'active'");
  const second = registerHolding(`${tag}b`, o2, k2, two, 0);
  return { first: await first, second: await second, rows: sql(`SELECT count(*) FROM payments WHERE idempotency_key IN ('${k1}', '${k2}')`) };
}

/** Conta nova, reserva e pagamento, como o caixa faz. */
async function pay(p: Pay = {}): Promise<{ status: number; body: string; order: string; key: string }> {
  const order = bill(50, p.tenant ?? A);
  const key = p.key ?? crypto.randomUUID();
  const c = await claim(order, key, p);
  expect(c.body, 'reserva').toContain('"status":"open"');
  return { ...(await register(order, key, p)), order, key };
}

describe.skipIf(!target)('maquininha separada no banco real', () => {
  beforeAll(() => {
    createSupabaseLikeDb(target!, DB);
    psqlFile(target!, join(ROOT, 'db', 'schema.sql'), DB);
    const dir = join(ROOT, 'supabase', 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql') && !x.includes('maquininha_separada')).sort()) psqlFile(target!, join(dir, f), DB);
    // Como na produção: o arquivo inteiro numa transação só (o valor novo do tipo não pode ser usado nela).
    sql(`BEGIN;\n${readFileSync(FILE, 'utf8')}\nCOMMIT;`);
    STORES.forEach((id, i) => {
      sql(`INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${id}', 'Loja ${i}', 'Loja ${i} Ltda', '1122233300018${i}');
           INSERT INTO staff_users (id, tenant_id, name, role, pin_code) VALUES ('${staffOf(id)}', '${id}', 'Caixa', 'CASHIER', '516${i}'), ('${managerOf(id)}', '${id}', 'Gerente', 'MANAGER', '864${i}');`);
    });
    for (const [id, plan] of [[A, 'bistro'], [B, 'salao-pro']])
      sql(`INSERT INTO store_subscriptions (tenant_id, plan_id, monthly_price, status, billing_day, trial_ends_on, contact_name, contact_phone)
           VALUES ('${id}', '${plan}', 99, 'ACTIVE', 10, '2026-01-01', 'Contato', '5532210000')`);
  }, 120_000);

  it('rodar o arquivo de novo não dá erro nem muda nada', () => {
    sql(`BEGIN;\n${readFileSync(FILE, 'utf8')}\nCOMMIT;`);
    expect(sql(`SELECT count(*) FROM pg_constraint WHERE conname = 'payment_claims_acquirer_check'`)).toBe('1');
  });

  it('crédito, débito e Pix: reserva, registra com o comprovante e baixa a conta', async () => {
    const credit = await pay({ nsu: '000101', auth: 'R10001' });
    expect(credit.status, credit.body).toBe(200);
    expect(sql(`SELECT remaining_balance FROM orders WHERE id = '${credit.order}'`)).toBe('40.00');
    expect(sql(`SELECT acquirer || ' ' || COALESCE(acquirer_cnpj, 'sem cnpj') FROM payments WHERE idempotency_key = '${credit.key}'`)).toBe('EXTERNAL sem cnpj');
    expect(sql(`SELECT status FROM payment_claims WHERE idempotency_key = '${credit.key}'`)).toBe('consumed');
    expect((await pay({ method: 'DEBIT', nsu: '000102', auth: 'R10002' })).status).toBe(200);
    expect((await pay({ method: 'PIX', nsu: '000103', auth: null })).status).toBe(200);
  });

  it('só no plano sem a maquininha integrada (TF015); sem assinatura é tudo liberado, com a integrada', async () => {
    for (const tenant of [B, NO_PLAN]) {
      const order = bill(50, tenant);
      const r = await claim(order, crypto.randomUUID(), { tenant });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.body).toContain('TF015');
      // A Stone continua como sempre nessas lojas.
      expect((await claim(order, crypto.randomUUID(), { tenant, acquirer: 'STONE' })).status).toBe(200);
    }
  });

  it('a loja que sobe de plano com a cobrança em andamento ainda registra o que já foi reservado', async () => {
    const order = bill(50);
    const key = crypto.randomUUID();
    expect((await claim(order, key)).status).toBe(200);
    try {
      sql(`UPDATE store_subscriptions SET plan_id = 'salao-pro' WHERE tenant_id = '${A}'`);
      // Reenvio da mesma reserva (a resposta se perdeu) devolve a gravada; reserva nova é recusada.
      expect((await claim(order, key)).body).toContain('"status":"open"');
      expect((await claim(order, crypto.randomUUID())).body).toContain('TF015');
      expect((await register(order, key, { nsu: '000201', auth: 'R20001' })).status).toBe(200);
    } finally {
      sql(`UPDATE store_subscriptions SET plan_id = 'bistro' WHERE tenant_id = '${A}'`);
    }
  });

  it('sem reserva, com reserva de outra credenciadora ou com outro valor: recusado', async () => {
    const order = bill(50);
    expect((await register(order, crypto.randomUUID(), { nsu: '000301' })).body).toContain('TF010');
    const key = crypto.randomUUID();
    expect((await claim(order, key, { acquirer: 'STONE' })).status).toBe(200);
    expect((await register(order, key, { nsu: '000301' })).body).toContain('TF010');
    const other = crypto.randomUUID();
    expect((await claim(order, other, { amount: 10 })).status).toBe(200);
    expect((await register(order, other, { nsu: '000301', amount: 11 })).status).toBeGreaterThanOrEqual(400);
    expect(sql(`SELECT remaining_balance FROM orders WHERE id = '${order}'`)).toBe('50.00');
  });

  it('o comprovante é obrigatório e tem formato: nada é registrado sem ele, e a mesma reserva aceita o número certo', async () => {
    const order = bill(50);
    const key = crypto.randomUUID();
    await claim(order, key);
    const bad: Array<[Pay, RegExp]> = [
      [{ nsu: null }, /sem o NSU/], [{ nsu: '' }, /sem o NSU/], [{ nsu: '123' }, /inválido/], [{ nsu: '000000' }, /inválido/],
      [{ nsu: '12-34' }, /inválido/], [{ nsu: 'abc123' }, /inválido/], [{ nsu: '1'.repeat(3) + '2'.repeat(34) }, /inválido/],
      [{ auth: null }, /autorização/], [{ auth: '12' }, /autorização/], [{ auth: '000000' }, /autorização/], [{ auth: 'A1B2C3D4E5F6G' }, /autorização/],
    ];
    for (const [p, why] of bad) {
      const r = await register(order, key, p);
      expect(r.status, JSON.stringify(p)).toBeGreaterThanOrEqual(400);
      expect(r.body, JSON.stringify(p)).toMatch(why);
    }
    expect((await register(order, key, { nsu: '000401', auth: 'R40001' })).status).toBe(200);
    // Pix não tem autorização: o segundo número é o código da transação, opcional.
    const pix = bill(50);
    const pixKey = crypto.randomUUID();
    await claim(pix, pixKey, { method: 'PIX' });
    // O código da transação no lugar do NSU, NSU curto ou comprido; código curto, comprido ou igual ao NSU.
    for (const p of [{ nsu: 'E18236120202612241234A1B2C3D4E5F' }, { nsu: '123' }, { nsu: '12345678901234567890' }, { nsu: '000402', auth: '123456789' }, { nsu: '000402', auth: '0000001234' },
      { nsu: '000402', auth: 'E1' + '23'.repeat(18) }, { nsu: '1234567890', auth: '001234567890' }, { nsu: '000402', auth: '' }] as Pay[])
      expect((await register(pix, pixKey, { method: 'PIX', auth: null, ...p })).body, JSON.stringify(p)).toMatch(/inválido/);
    expect((await register(pix, pixKey, { method: 'PIX', nsu: '000402', auth: null })).status).toBe(200);
  });

  it('cartão: o mesmo comprovante não paga outra conta, nem dias depois, nem com zeros na frente; outra autorização entra', async () => {
    const old = await pay({ nsu: '000501', auth: '050001' });
    sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE payments SET created_at = now() - interval '40 days', registered_at = now() - interval '40 days' WHERE idempotency_key = '${old.key}'; COMMIT;`);
    for (const p of [{ nsu: '000501', auth: '050001' }, { nsu: '0501', auth: '050001' }, { nsu: '000501', auth: '50001' }, { nsu: '000501', auth: '050001', method: 'DEBIT' }] as Pay[]) {
      const r = await pay(p);
      expect(r.status, JSON.stringify(p)).toBeGreaterThanOrEqual(400);
      expect(r.body).toMatch(/já pagou outra conta/);
    }
    // Duas maquininhas podem repetir o NSU: a autorização é do banco do cliente e não se repete junto.
    expect((await pay({ nsu: '000501', auth: 'Z50001' })).status).toBe(200);
    // Outra loja não é afetada, e um pagamento da Stone com o mesmo número também não conta.
    sql(`UPDATE store_subscriptions SET plan_id = 'bistro' WHERE tenant_id = '${B}'`);
    expect((await pay({ tenant: B, nsu: '000501', auth: '050001' })).status).toBe(200);
    sql(`UPDATE store_subscriptions SET plan_id = 'salao-pro' WHERE tenant_id = '${B}'`);
  });

  it('a hora do aparelho atrasada não escapa das 24 h: vale também a hora em que o servidor registrou', async () => {
    expect((await pay({ method: 'PIX', nsu: '601000', auth: null })).status).toBe(200);
    expect((await pay({ method: 'PIX', nsu: '601000', auth: null, at: new Date(Date.now() - 5 * DAY).toISOString() })).body).toMatch(/já pagou outra conta/);
  });

  it('a mesma tabela do aparelho, nas duas ordens: registrar e perguntar dão a mesma resposta', async () => {
    const toPay = (x: Paper): Pay => ({ method: x.method, nsu: x.nsu, auth: x.code, amount: x.amount ?? 10 });
    const wipe = () => sql(`BEGIN; SET LOCAL session_replication_role = replica; DELETE FROM payments WHERE tenant_id = '${A}' AND acquirer = 'EXTERNAL'; COMMIT;`);
    const saved = sql(`SELECT count(*) FROM payments WHERE tenant_id = '${A}'`);
    expect(Number(saved)).toBeGreaterThan(0);
    for (const c of RECEIPT_CASES) {
      for (const [i, [first, then]] of ([[c.a, c.b], [c.b, c.a]] as const).entries()) {
        wipe();
        const one = await pay(toPay(first));
        expect(one.status, `${c.name}: ${one.body}`).toBe(200);
        sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE payments SET created_at = now() - interval '${c.days} days', registered_at = now() - interval '${c.days} days' WHERE idempotency_key = '${one.key}'; COMMIT;`);
        const asked = JSON.parse((await call(A, 'POST', 'rpc/tchefood_external_receipt_check', { p_key: crypto.randomUUID(), p_method: then.method, p_nsu: then.nsu, p_authorization: then.code, p_amount: then.amount ?? 10 })).body) as { used: boolean };
        const two = await pay(toPay(then));
        expect([asked.used, two.status !== 200], `${c.name}, ordem ${i + 1}: ${two.body}`).toEqual([c.used[i], c.used[i]]);
        if (c.used[i]) expect(two.body).toMatch(/já pagou outra conta/);
      }
    }
    wipe();
  }, 120_000);

  it('a maquininha separada não aceita número de série, cadastro nem CNPJ', async () => {
    const order = bill(50);
    const key = crypto.randomUUID();
    await claim(order, key);
    expect((await register(order, key, { nsu: '000651', serial: 'POS-A' })).body).toMatch(/não tem número de série/);
    expect((await register(order, key, { nsu: '000651' })).status).toBe(200);
  });

  it.each<[string, Pay, Pay]>([
    ['cartão, mesmos números', { nsu: '000701', auth: 'R70001' }, { nsu: '000701', auth: 'R70001' }],
    ['cartão, NSU e autorização trocados de campo no segundo', { nsu: '000707', auth: '770007' }, { nsu: '770007', auth: '000707', method: 'DEBIT' }],
    ['um registra como cartão e o outro como Pix', { nsu: '000703', auth: 'R70003' }, { method: 'PIX', nsu: '000703', auth: null }],
    ['um registra como Pix e o outro como cartão', { method: 'PIX', nsu: '000704', auth: null }, { nsu: '000704', auth: 'R70004' }],
    // NSU diferentes: uma trava por número deixaria os dois passarem.
    ['Pix com o mesmo código da transação e NSU digitado diferente', { method: 'PIX', nsu: '000705', auth: 'E18236120202612241400S0000000705' }, { method: 'PIX', nsu: '000706', auth: 'E18236120202612241400S0000000705' }],
  ])('dois aparelhos com o mesmo comprovante, em duas conexões abertas ao mesmo tempo: só o primeiro entra (%s)', async (_name, one, two) => {
    const r = await race(one, two);
    expect(r.first).toMatchObject({ ok: true });
    expect(r.second.err).toMatch(/já pagou outra conta/);
    expect(r.rows).toBe('1');
  });

  it('a trava da loja só faz esperar: dois comprovantes diferentes ao mesmo tempo entram os dois', async () => {
    const r = await race({ nsu: '000711', auth: 'R70011' }, { nsu: '000712', auth: 'R70012' });
    expect([r.first.ok, r.second.ok, r.rows]).toEqual([true, true, '2']);
  });

  it('a pergunta do caixa diz qual pagamento já usou o comprovante, e não conta o reenvio do próprio', async () => {
    const paid = await pay({ nsu: '000801', auth: 'R80001' });
    const ask = async (tenant: string, key: string, over: Record<string, unknown> = {}) =>
      JSON.parse((await call(tenant, 'POST', 'rpc/tchefood_external_receipt_check', { p_key: key, p_method: 'CREDIT', p_nsu: '801', p_authorization: 'R80001', p_amount: 10, ...over })).body) as Record<string, unknown>;
    expect(await ask(A, crypto.randomUUID())).toMatchObject({ used: true, amount: 10 });
    expect(await ask(A, paid.key)).toEqual({ used: false });
    expect(await ask(A, crypto.randomUUID(), { p_authorization: 'OUTRA1' })).toEqual({ used: false });
    expect(await ask(B, crypto.randomUUID())).toEqual({ used: false });
    // A função interna (que recebe a loja) não é do aparelho.
    expect((await call(A, 'POST', 'rpc/tchefood_external_receipt_used', { p_tenant: B, p_method: 'CREDIT', p_nsu: '801', p_authorization: 'R80001', p_amount: 10, p_at: null, p_ignore_key: null })).status).toBeGreaterThanOrEqual(400);
  });

  describe('fechamento do caixa', () => {
    const open = (float = 100) => {
      const id = crypto.randomUUID();
      sql(`INSERT INTO cash_sessions (id, tenant_id, opened_by_user_id, opened_at, opening_float, status, machine_counted) VALUES ('${id}', '${A}', '${staffOf(A)}', now(), ${float}, 'OPEN', 999)`);
      return id;
    };
    const close = (id: string, over: Record<string, unknown>, at = new Date(Date.now() + 1000).toISOString()) =>
      call(A, 'PATCH', `cash_sessions?id=eq.${id}`, { status: 'CLOSED', counted_cash: 100, closed_at: at, closed_by_user_id: staffOf(A), closing_notes: null, ...over });
    const read = (id: string) => sql(`SELECT status || ' ' || COALESCE(machine_counted::text, '-') || ' ' || COALESCE(machine_expected::text, '-') || ' ' || COALESCE(machine_difference::text, '-') || ' ' || difference FROM cash_sessions WHERE id = '${id}'`);

    it('o banco soma o que passou na maquininha neste caixa; a diferença só avisa, e o reenvio não muda nada', async () => {
      const id = open();
      expect(sql(`SELECT machine_counted IS NULL AND machine_expected IS NULL FROM cash_sessions WHERE id = '${id}'`)).toBe('t');
      await pay({ nsu: '000901', auth: 'R90001', amount: 30 });
      await pay({ nsu: '000902', auth: null, method: 'PIX', amount: 12.5 });
      const at = new Date(Date.now() + 1000).toISOString();
      const done = await close(id, { machine_counted: 40, machine_expected: 1, machine_difference: 7 }, at);
      expect(done.status, done.body).toBeLessThan(300);
      expect(read(id)).toBe('CLOSED 40.00 42.50 -2.50 0.00');
      expect((await close(id, { machine_counted: 40 }, at)).status).toBeLessThan(300);
      expect((await close(id, { machine_counted: 42.5 }, at)).body).toMatch(/caixa fechado não muda/);
      expect(read(id)).toBe('CLOSED 40.00 42.50 -2.50 0.00');
    });

    it('aparelho com a versão antiga (não manda o campo) fecha como sempre, sem diferença inventada', async () => {
      const id = open();
      await pay({ nsu: '000903', auth: 'R90003', amount: 20 });
      expect((await close(id, {})).status).toBeLessThan(300);
      expect(read(id)).toBe('CLOSED - 20.00 - 0.00');
    });

    it('total negativo é recusado, e a diferença do dinheiro continua pedindo o gerente', async () => {
      const id = open();
      expect((await close(id, { machine_counted: -1 })).status).toBeGreaterThanOrEqual(400);
      expect((await close(id, { machine_counted: 0, counted_cash: 90 })).body).toMatch(/exige PIN de gerente/);
      expect((await close(id, { machine_counted: 0 })).status).toBeLessThan(300);
      expect(read(id)).toBe('CLOSED 0.00 0.00 0.00 0.00');
    });
  });
});

/**
 * Stone Connect pela nuvem no banco de verdade (db/schema_stone_connect.sql):
 *  - a cobrança só nasce com a reserva aberta da mesma chave (conta, forma e valor vêm da reserva);
 *  - o envio é UM só por cobrança (o Connect não deduplica a criação do pedido);
 *  - aprovada só com a prova completa; estado final não muda; revisão manual só sai pelo fim verificado com PIN de gerente;
 *  - a reserva de cobrança que pode ter dinheiro não é liberada;
 *  - o pagamento STONE com a chave de uma cobrança só entra se ela estiver aprovada e igual.
 *
 * Só roda com TCHEFOOD_PG=host:porta:usuario (ex.: /var/tmp/tfpg:5499:postgres).
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSupabaseLikeDb, pgTargetFromEnv, psql, psqlFile, type PgTarget, type PsqlResult } from './postgrestEmulator';

const target = pgTargetFromEnv();
const DB = 'tchefood_stone_connect_test';
const ROOT = join(__dirname, '..', '..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
const STAFF = '22222222-2222-4222-8222-222222222222';
const MANAGER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INACTIVE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_STAFF = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TABLE = '33333333-3333-4333-8333-333333333333';
const STONE_TERMINAL = '66666666-6666-4666-8666-666666666666';
const OFF_TERMINAL = '67676767-6767-4767-8767-676767676767';
const MP_TERMINAL = '55555555-5555-4555-8555-555555555555';
const OTHER_TERMINAL = '68686868-6868-4868-8868-686868686868';
const SERIAL = 'STONE-01';
const MANAGER_PIN = '8642';
const STONE_CNPJ = '16501555000157';
// Loja só para os PINs errados: o bloqueio por tentativas é por loja e não pode atrapalhar os outros testes.
const PIN_TENANT = '12121212-1212-4212-8212-121212121212';
const PIN_STAFF = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const PIN_MANAGER = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';
const PIN_TERMINAL = '69696969-6969-4969-8969-696969696969';
const PIN_PIN = '4321';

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
const last = (r: PsqlResult) => r.out.split('\n').pop() ?? '';
const json = <T = Record<string, unknown>>(r: PsqlResult): T => {
  if (!r.ok) throw new Error(r.message ?? 'json');
  return JSON.parse(last(r)) as T;
};
/** Como o aparelho (papel authenticated com o tenant no JWT). */
function asDevice(q: string, tenant = TENANT): PsqlResult {
  return psql(target!, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"tenant_id":"${tenant}"}', true); ${q}; COMMIT;`, DB);
}
/** Como a Edge Function (service role). */
const asService = (q: string): PsqlResult => psql(target!, `BEGIN; SET LOCAL ROLE service_role; ${q}; COMMIT;`, DB);

let seq = 0;
function order(balance: number): string {
  seq += 1;
  const id = `f0f0f0f0-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  sql(`INSERT INTO dining_tables (tenant_id, number, label) VALUES ('${TENANT}', ${2000 + seq}, 'Mesa ${seq}');
       INSERT INTO orders (id, tenant_id, table_id, opened_by_user_id) VALUES ('${id}', '${TENANT}', (SELECT id FROM dining_tables WHERE number = ${2000 + seq} AND tenant_id = '${TENANT}'), '${STAFF}');
       BEGIN; SET LOCAL session_replication_role = replica;
       INSERT INTO order_items (order_id, product_id, waiter_id, quantity, unit_price, total_item_price, sector)
       VALUES ('${id}', gen_random_uuid(), '${STAFF}', 1, ${balance}, ${balance}, 'NONE');
       UPDATE orders SET charge_service_fee = false, subtotal_items = ${balance}, total_amount = ${balance}, paid_amount = 0, remaining_balance = ${balance} WHERE id = '${id}';
       COMMIT;`);
  return id;
}
const bal = (o: string) => Number(sql(`SELECT round(remaining_balance * 100)::bigint FROM orders WHERE id = '${o}'`));
const key = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;
const token = (k: string) => Buffer.from(k.padEnd(32, 'x')).toString('hex').slice(0, 64).padEnd(64, '0');

/** Reserva de pagamento (o aparelho pede antes de cobrar). */
function claim(k: string, o: string, cents: number, method = 'CREDIT', acquirer = 'STONE'): PsqlResult {
  return asDevice(`SELECT tchefood_claim_payment('${k}', '${o}', '${method}', '${acquirer}', ${cents}, ${bal(o)}, '${STAFF}', '${token(k)}')`);
}
const open = (k: string, terminal = STONE_TERMINAL, staff = STAFF, tenant = TENANT) =>
  asService(`SELECT tchefood_open_stone_charge('${tenant}', '${k}', '${terminal}', '${staff}')`);
/** Reserva + cobrança aberta. */
function charge(cents = 1000, over: { method?: string } = {}): { k: string; o: string; id: string } {
  const o = order(100);
  const k = key('st');
  expect(claim(k, o, cents, over.method ?? 'CREDIT').ok).toBe(true);
  const r = open(k);
  expect(r.ok, r.message ?? '').toBe(true);
  return { k, o, id: last(r) };
}
const field = (id: string, expr: string) => sql(`SELECT ${expr} FROM stone_charges WHERE id = '${id}'`);
const begin = (id: string, tenant = TENANT) => last(asService(`SELECT tchefood_begin_stone_dispatch('${tenant}', '${id}')`)) === 't';
/** Grava como a Edge Function (service role) e devolve ok ou o código. */
const write = (stmt: string) => asService(stmt);
const attach = (id: string, ord = 'or_AAAAAAAA1') => write(`UPDATE stone_charges SET external_order_id = '${ord}', status = 'pending' WHERE id = '${id}'`);
const PROOF = () => `external_charge_id = 'ch_12345678', nsu = 'N${crypto.randomUUID().slice(0, 12)}', authorization_code = 'AUT123', card_brand = 'VISA'`;
const approve = (id: string, cents: number) => write(`UPDATE stone_charges SET status = 'approved', paid_amount_cents = ${cents}, ${PROOF()} WHERE id = '${id}'`);
function toReview(id: string): void {
  sql(`BEGIN; SET LOCAL ROLE service_role; UPDATE stone_charges SET status = 'manual_review', raw_status_detail = 'X' WHERE id = '${id}'; COMMIT;`);
}
const release = (k: string) => asDevice(`SELECT tchefood_release_payment_claim('${k}', '${STAFF}', '${token(k)}', 'desistiu')`);

/** O NSU da cobrança com a chave (cada NSU paga uma conta só: regra que já existia); sem cobrança, um novo. */
const nsuOf = (k: string) => sql(`SELECT COALESCE((SELECT nsu FROM stone_charges WHERE idempotency_key = '${k}'), 'N${crypto.randomUUID().slice(0, 12)}')`);
const stonePayment = (o: string, cents: number, k: string, over: Record<string, unknown> = {}) => JSON.stringify({
  id: crypto.randomUUID(), order_id: o, tenant_id: TENANT, waiter_id: STAFF, terminal_id: STONE_TERMINAL, amount: cents / 100, tip_amount: 0,
  method: 'CREDIT', status: 'APPROVED', acquirer: 'STONE', acquirer_cnpj: STONE_CNPJ, card_brand: 'VISA', nsu: nsuOf(k),
  authorization_code: 'AUT123', terminal_serial: SERIAL, idempotency_key: k, created_at: new Date().toISOString(), ...over,
});
const register = (j: string) => asDevice(`SELECT tchefood_register_payment('${j}'::jsonb)`);

describe.skipIf(!target)('Stone Connect pela nuvem no banco real', () => {
  beforeAll(() => {
    applySchema(target!, DB);
    sql(`INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${TENANT}', 'Loja', 'Loja Ltda', '11222333000181'), ('${OTHER}', 'Outra', 'Outra Ltda', '11444777000161');
         INSERT INTO staff_users (id, tenant_id, name, role, pin_code) VALUES ('${STAFF}', '${TENANT}', 'Caixa', 'CASHIER', '5162'),
                ('${MANAGER}', '${TENANT}', 'Gerente', 'MANAGER', '${MANAGER_PIN}'), ('${OTHER_STAFF}', '${OTHER}', 'Caixa da outra', 'CASHIER', '5162');
         INSERT INTO staff_users (id, tenant_id, name, role, pin_code, active) VALUES ('${INACTIVE}', '${TENANT}', 'Saiu', 'CASHIER', '7777', false);
         INSERT INTO dining_tables (id, tenant_id, number, label) VALUES ('${TABLE}', '${TENANT}', 1, 'Mesa 1');
         INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${STONE_TERMINAL}', '${TENANT}', 'Stone 01', '${SERIAL}', 'STONE'),
                ('${MP_TERMINAL}', '${TENANT}', 'Point', 'NEWLAND_N950__N950NCB801293324', 'MERCADO_PAGO'),
                ('${OTHER_TERMINAL}', '${OTHER}', 'Stone da outra', 'STONE-99', 'STONE');
         INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${PIN_TENANT}', 'Loja do PIN', 'Loja do PIN Ltda', '11555666000172');
         INSERT INTO staff_users (id, tenant_id, name, role, pin_code) VALUES ('${PIN_STAFF}', '${PIN_TENANT}', 'Caixa do PIN', 'CASHIER', '5164'), ('${PIN_MANAGER}', '${PIN_TENANT}', 'Gerente do PIN', 'MANAGER', '${PIN_PIN}');
         INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${PIN_TERMINAL}', '${PIN_TENANT}', 'Stone do PIN', 'STONE-PIN', 'STONE');
         INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer, online) VALUES ('${OFF_TERMINAL}', '${TENANT}', 'Stone 02', 'STONE-02', 'STONE', false);`);
  }, 120_000);

  describe('abrir a cobrança', () => {
    it('só com a reserva aberta da mesma chave; conta, forma e valor vêm da reserva', () => {
      const o = order(100);
      const k = key('st');
      const none = open(k);
      expect(none).toMatchObject({ ok: false, sqlstate: 'TF010' });
      expect(none.message).toMatch(/precisa da reserva/);
      expect(claim(k, o, 4590, 'DEBIT').ok).toBe(true);
      const r = open(k);
      expect(r.ok, r.message ?? '').toBe(true);
      const id = last(r);
      expect(field(id, `status || '|' || order_id || '|' || method || '|' || amount_cents || '|' || external_terminal_id || '|' || terminal_id || '|' || created_by`))
        .toBe(`creating|${o}|DEBIT|4590|${SERIAL}|${STONE_TERMINAL}|${STAFF}`);
      // Reenvio da mesma chave: a mesma cobrança, sem criar outra.
      expect(last(open(k))).toBe(id);
      expect(Number(sql(`SELECT count(*) FROM stone_charges WHERE idempotency_key = '${k}'`))).toBe(1);
    });

    it('recusa: reserva que não é de cartão Stone, maquininha que não é Stone da loja, desativada, operador fora da equipe', () => {
      const o = order(100);
      const cashKey = key('cash');
      expect(claim(cashKey, o, 100, 'CASH', 'CASH_DESK').ok).toBe(true);
      expect(open(cashKey)).toMatchObject({ ok: false, sqlstate: 'TF010' });
      const pagbank = key('pb');
      expect(claim(pagbank, o, 100, 'CREDIT', 'PAGBANK').ok).toBe(true);
      expect(open(pagbank)).toMatchObject({ ok: false, sqlstate: 'TF010' });
      const k = key('st');
      expect(claim(k, o, 100).ok).toBe(true);
      expect(open(k, MP_TERMINAL)).toMatchObject({ ok: false, sqlstate: 'TF005' });
      expect(open(k, OTHER_TERMINAL)).toMatchObject({ ok: false, sqlstate: 'TF005' });
      const off = open(k, OFF_TERMINAL);
      expect(off).toMatchObject({ ok: false, sqlstate: 'TF010' });
      expect(off.message).toMatch(/desativada/);
      expect(open(k, STONE_TERMINAL, INACTIVE)).toMatchObject({ ok: false, sqlstate: 'TF004' });
      expect(open(k, STONE_TERMINAL, OTHER_STAFF)).toMatchObject({ ok: false, sqlstate: 'TF004' });
      expect(Number(sql(`SELECT count(*) FROM stone_charges WHERE idempotency_key = '${k}'`))).toBe(0);
    });

    it('reserva liberada ou de outra loja não abre cobrança; o aparelho não chama a função', () => {
      const o = order(100);
      const k = key('st');
      expect(claim(k, o, 100).ok).toBe(true);
      expect(release(k).ok).toBe(true);
      expect(open(k)).toMatchObject({ ok: false, sqlstate: 'TF010' });
      const k2 = key('st');
      expect(claim(k2, o, 100).ok).toBe(true);
      expect(open(k2, OTHER_TERMINAL, OTHER_STAFF, OTHER)).toMatchObject({ ok: false, sqlstate: 'TF010' });
      expect(asDevice(`SELECT tchefood_open_stone_charge('${TENANT}', '${k2}', '${STONE_TERMINAL}', '${STAFF}')`)).toMatchObject({ ok: false, sqlstate: '42501' });
    });

    it('o aparelho só lê as cobranças da própria loja e não grava nada', () => {
      const c = charge();
      expect(json<unknown[]>(asDevice(`SELECT coalesce(jsonb_agg(id), '[]') FROM stone_charges WHERE id = '${c.id}'`))).toHaveLength(1);
      expect(json<unknown[]>(asDevice(`SELECT coalesce(jsonb_agg(id), '[]') FROM stone_charges WHERE id = '${c.id}'`, OTHER))).toHaveLength(0);
      expect(asDevice(`UPDATE stone_charges SET status = 'approved' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: '42501' });
      expect(asDevice(`INSERT INTO stone_charges (tenant_id, idempotency_key, order_id, terminal_id, external_terminal_id, method, amount_cents, status, created_by)
                       VALUES ('${TENANT}', 'forjada', '${c.o}', '${STONE_TERMINAL}', '${SERIAL}', 'CREDIT', 1, 'creating', '${STAFF}')`)).toMatchObject({ ok: false, sqlstate: '42501' });
    });
  });

  describe('o envio é um só', () => {
    it('só uma chamada ganha o envio; a segunda e as seguintes não mandam', () => {
      const c = charge();
      expect(begin(c.id)).toBe(true);
      expect(begin(c.id)).toBe(false);
      expect(begin(c.id)).toBe(false);
      expect(field(c.id, 'dispatched_at IS NOT NULL')).toBe('t');
    });

    it('não envia com encerramento pedido, com a reserva liberada nem com a cobrança já com pedido', () => {
      const a = charge();
      expect(json(asService(`SELECT to_jsonb(tchefood_request_stone_cancel('${TENANT}', '${a.id}', 'operator', '${STAFF}', 0))`)).status).toBe('cancelled');
      expect(begin(a.id)).toBe(false);
      const b = charge();
      expect(release(b.k).ok).toBe(true);
      expect(begin(b.id)).toBe(false);
      const c = charge();
      expect(begin(c.id)).toBe(true);
      expect(attach(c.id).ok).toBe(true);
      expect(begin(c.id)).toBe(false);
    });

    it('duas chamadas juntas: só uma manda', async () => {
      const c = charge();
      const run = () => new Promise<string>((resolve) => { setTimeout(() => resolve(last(asService(`SELECT tchefood_begin_stone_dispatch('${TENANT}', '${c.id}')`))), 0); });
      const results = await Promise.all([run(), run(), run()]);
      expect(results.filter((x) => x === 't')).toHaveLength(1);
    });

    it('o envio marcado não se desfaz e a marca não vale sem pedido nem depois do encerramento', () => {
      const c = charge();
      expect(begin(c.id)).toBe(true);
      expect(write(`UPDATE stone_charges SET dispatched_at = NULL WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`UPDATE stone_charges SET dispatched_at = now() WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      const d = charge();
      expect(write(`UPDATE stone_charges SET external_order_id = 'or_AAAAAAAA2', status = 'pending' WHERE id = '${d.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`UPDATE stone_charges SET dispatched_at = now() WHERE id = '${d.id}'`).ok).toBe(true);
    });
  });

  describe('encerrar a tentativa', () => {
    const cancel = (id: string, reason: string, staff: string | null, wait: number) =>
      asService(`SELECT to_jsonb(tchefood_request_stone_cancel('${TENANT}', '${id}', '${reason}', ${staff ? `'${staff}'` : 'NULL'}, ${wait}))`);

    it('prazo: cedo demais não grava nada; vencido, a cobrança nunca enviada vira cancelada com prova', () => {
      const c = charge();
      expect(last(cancel(c.id, 'timeout', null, 120_000))).toBe('');
      expect(field(c.id, 'status')).toBe('creating');
      const r = json<{ status: string; raw_status: string; cancel_reason: string }>(cancel(c.id, 'timeout', null, 0));
      expect(r).toMatchObject({ status: 'cancelled', raw_status: 'voided_before_send', cancel_reason: 'timeout' });
      expect(begin(c.id)).toBe(false);
    });

    it('cobrança enviada: só grava o pedido de encerramento, nunca cancela sem prova do Pagar.me', () => {
      const c = charge();
      expect(begin(c.id)).toBe(true);
      const r = json<{ status: string; cancel_reason: string; cancel_requested_at: string }>(cancel(c.id, 'operator', STAFF, 0));
      expect(r.status).toBe('creating');
      expect(r.cancel_reason).toBe('operator');
      expect(r.cancel_requested_at).toBeTruthy();
      // Repetir devolve a mesma linha; não vira cancelada sem pedido conhecido.
      expect(json<{ cancel_requested_at: string }>(cancel(c.id, 'timeout', null, 0)).cancel_requested_at).toBe(r.cancel_requested_at);
      expect(write(`UPDATE stone_charges SET status = 'cancelled' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
    });

    it('operador fora da equipe da loja não encerra; cobrança final fica como está', () => {
      const c = charge();
      expect(cancel(c.id, 'operator', INACTIVE, 0)).toMatchObject({ ok: false, sqlstate: 'TF004' });
      expect(cancel(c.id, 'operator', OTHER_STAFF, 0)).toMatchObject({ ok: false, sqlstate: 'TF004' });
      expect(cancel(c.id, 'operator', null, 0)).toMatchObject({ ok: false, sqlstate: 'TF004' });
      expect(cancel(c.id, 'qualquer', STAFF, 0)).toMatchObject({ ok: false, sqlstate: 'TF006' });
      expect(begin(c.id)).toBe(true);
      expect(attach(c.id).ok).toBe(true);
      expect(approve(c.id, 1000).ok).toBe(true);
      expect(json<{ status: string }>(cancel(c.id, 'operator', STAFF, 0)).status).toBe('approved');
    });
  });

  describe('a cobrança e o que ela guarda', () => {
    it('aprovada só com a prova completa e o valor pago igual; incompleta é recusada', () => {
      const c = charge(1000);
      expect(begin(c.id)).toBe(true);
      expect(attach(c.id).ok).toBe(true);
      expect(write(`UPDATE stone_charges SET status = 'approved' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(approve(c.id, 999)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`UPDATE stone_charges SET status = 'approved', paid_amount_cents = 1000, external_charge_id = 'ch_12345678', nsu = 'N1', authorization_code = 'A1' WHERE id = '${c.id}'`))
        .toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`UPDATE stone_charges SET status = 'approved', paid_amount_cents = 1000, external_charge_id = 'ch_12345678', nsu = ' ', authorization_code = 'A1', card_brand = 'VISA' WHERE id = '${c.id}'`))
        .toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(approve(c.id, 1000).ok).toBe(true);
    });

    it('estado final não muda mais, nem para a service role; a conta, a forma e o valor também não', () => {
      const c = charge(1000);
      expect(begin(c.id)).toBe(true);
      expect(attach(c.id).ok).toBe(true);
      expect(write(`UPDATE stone_charges SET amount_cents = 1 WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`UPDATE stone_charges SET method = 'DEBIT' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`UPDATE stone_charges SET external_terminal_id = 'OUTRA-99' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`UPDATE stone_charges SET external_order_id = 'or_AAAAAAAA3' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`UPDATE stone_charges SET status = 'creating' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(approve(c.id, 1000).ok).toBe(true);
      for (const to of ['rejected', 'cancelled', 'refunded', 'pending', 'manual_review']) {
        expect(write(`UPDATE stone_charges SET status = '${to}' WHERE id = '${c.id}'`), to).toMatchObject({ ok: false, sqlstate: 'TF007' });
      }
      expect(write(`UPDATE stone_charges SET nsu = 'OUTRO' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
    });

    it('nasce sempre "creating", sem pedido, comprovante, envio nem encerramento', () => {
      const o = order(10);
      const base = `tenant_id, idempotency_key, order_id, terminal_id, external_terminal_id, method, amount_cents, created_by`;
      const vals = (k: string) => `'${TENANT}', '${k}', '${o}', '${STONE_TERMINAL}', '${SERIAL}', 'CREDIT', 100, '${STAFF}'`;
      for (const [col, val] of [['status', "'approved'"], ['external_order_id', "'or_AAAAAAAA4'"], ['nsu', "'N'"], ['dispatched_at', 'now()'], ['closed_at', 'now()'], ['paid_amount_cents', '100']]) {
        const r = sql(`SELECT 1`) && psql(target!, `INSERT INTO stone_charges (${base}, status, ${col}) VALUES (${vals(key('x'))}, 'creating', ${val})`, DB);
        if (col === 'status') {
          expect(psql(target!, `INSERT INTO stone_charges (${base}, status) VALUES (${vals(key('x'))}, 'approved')`, DB)).toMatchObject({ ok: false, sqlstate: 'TF007' });
        } else {
          expect(r, col).toMatchObject({ ok: false, sqlstate: 'TF007' });
        }
      }
    });
  });

  describe('a reserva de uma cobrança que pode ter dinheiro', () => {
    it('cobrança nunca enviada solta a reserva; enviada, em andamento, em revisão ou aprovada não solta', () => {
      const idle = charge();
      expect(release(idle.k).ok).toBe(true);
      const sent = charge();
      expect(begin(sent.id)).toBe(true);
      const held = release(sent.k);
      expect(held).toMatchObject({ ok: false, sqlstate: 'TF011' });
      expect(attach(sent.id).ok).toBe(true);
      expect(release(sent.k)).toMatchObject({ ok: false, sqlstate: 'TF011' });
      toReview(sent.id);
      expect(release(sent.k)).toMatchObject({ ok: false, sqlstate: 'TF011' });
      const done = charge();
      expect(begin(done.id)).toBe(true);
      expect(attach(done.id).ok).toBe(true);
      expect(approve(done.id, 1000).ok).toBe(true);
      expect(release(done.k)).toMatchObject({ ok: false, sqlstate: 'TF011' });
    });

    it('a reserva sai depois da recusa, do cancelamento ou do estorno provados', () => {
      for (const to of ['rejected', 'cancelled', 'refunded']) {
        const c = charge();
        expect(begin(c.id)).toBe(true);
        expect(attach(c.id).ok).toBe(true);
        // "cancelada" de pedido já enviado só passa 120 s depois do fechamento visto (GPT P2-76-04)
        if (to === 'cancelled') {
          expect(write(`UPDATE stone_charges SET closed_at = clock_timestamp() WHERE id = '${c.id}'`).ok).toBe(true);
          sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET closed_at = clock_timestamp() - INTERVAL '200 seconds' WHERE id = '${c.id}'; COMMIT;`);
        }
        expect(write(`UPDATE stone_charges SET status = '${to}' WHERE id = '${c.id}'`).ok, to).toBe(true);
        expect(release(c.k).ok, to).toBe(true);
      }
    });

    it('o gerente também não solta a reserva de uma cobrança enviada', () => {
      const c = charge();
      expect(begin(c.id)).toBe(true);
      expect(attach(c.id).ok).toBe(true);
      sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE payment_claims SET active_until = clock_timestamp() - INTERVAL '1 hour' WHERE idempotency_key = '${c.k}'; COMMIT;`);
      const r = asDevice(`SELECT tchefood_release_payment_claim_manager('${c.k}', '${STAFF}', '${MANAGER_PIN}', 'conferido na maquininha')`);
      expect(r).toMatchObject({ ok: false, sqlstate: 'TF011' });
    });
  });

  describe('o pagamento STONE com a chave da cobrança', () => {
    function approved(cents = 1000): { k: string; o: string; id: string } {
      const c = charge(cents);
      expect(begin(c.id)).toBe(true);
      expect(attach(c.id).ok).toBe(true);
      expect(approve(c.id, cents).ok).toBe(true);
      return c;
    }

    it('entra com a cobrança aprovada e igual, e consome a reserva', () => {
      const c = approved(1000);
      const r = register(stonePayment(c.o, 1000, c.k));
      expect(r.ok, r.message ?? '').toBe(true);
      expect(sql(`SELECT status FROM payment_claims WHERE idempotency_key = '${c.k}'`)).toBe('consumed');
      expect(sql(`SELECT status FROM payments WHERE idempotency_key = '${c.k}'`)).toBe('APPROVED');
    });

    it('recusa o que não confere: NSU, autorização, bandeira, série, CNPJ, valor, forma, maquininha', () => {
      const c = approved(1000);
      const cases: [string, Record<string, unknown>][] = [
        ['nsu', { nsu: 'OUTRO' }], ['autorização', { authorization_code: 'OUTRA' }], ['bandeira', { card_brand: 'ELO' }],
        ['série', { terminal_serial: 'STONE-02' }], ['cnpj', { acquirer_cnpj: '10573521000191' }], ['maquininha', { terminal_id: OFF_TERMINAL }],
      ];
      for (const [name, over] of cases) {
        const rr = register(stonePayment(c.o, 1000, c.k, over)); expect(rr, name + " " + rr.message).toMatchObject({ ok: false, sqlstate: "TF006" });
      }
      expect(register(stonePayment(c.o, 1000, c.k, { nsu: null })).ok).toBe(false);
      expect(register(stonePayment(c.o, 1000, c.k, { amount: 5 })).ok).toBe(false);
      expect(register(stonePayment(c.o, 1000, c.k, { method: 'DEBIT' })).ok).toBe(false);
      expect(Number(sql(`SELECT count(*) FROM payments WHERE idempotency_key = '${c.k}'`))).toBe(0);
    });

    it('recusa o aprovado com a cobrança ainda sem fim, em revisão, recusada ou cancelada', () => {
      for (const to of ['pending', 'at_terminal', 'manual_review', 'rejected', 'cancelled']) {
        const c = charge(1000);
        expect(begin(c.id)).toBe(true);
        expect(attach(c.id).ok).toBe(true);
        // "cancelada" de pedido já enviado só passa 120 s depois do fechamento visto (GPT P2-76-04)
        if (to === 'cancelled') {
          expect(write(`UPDATE stone_charges SET closed_at = clock_timestamp() WHERE id = '${c.id}'`).ok).toBe(true);
          sql(`BEGIN; SET LOCAL session_replication_role = replica; UPDATE stone_charges SET closed_at = clock_timestamp() - INTERVAL '200 seconds' WHERE id = '${c.id}'; COMMIT;`);
        }
        expect(write(`UPDATE stone_charges SET status = '${to}' WHERE id = '${c.id}'`).ok, to).toBe(true);
        const rr = register(stonePayment(c.o, 1000, c.k)); expect(rr, to + ' ' + rr.message).toMatchObject({ ok: false, sqlstate: 'TF007' });
      }
    });

    it('o recusado só entra com a cobrança recusada ou cancelada (a reserva já liberada); pendente e estornado nunca', () => {
      const bad = charge(1000);
      expect(begin(bad.id)).toBe(true);
      expect(attach(bad.id).ok).toBe(true);
      expect(register(stonePayment(bad.o, 1000, bad.k, { status: 'DECLINED', nsu: null, authorization_code: null }))).toMatchObject({ ok: false });
      expect(write(`UPDATE stone_charges SET status = 'rejected' WHERE id = '${bad.id}'`).ok).toBe(true);
      expect(release(bad.k).ok).toBe(true);
      const declined = register(stonePayment(bad.o, 1000, bad.k, { status: 'DECLINED', nsu: null, authorization_code: null }));
      expect(declined.ok, declined.message ?? '').toBe(true);
      const c = approved(500);
      expect(register(stonePayment(c.o, 500, c.k, { status: 'PENDING' }))).toMatchObject({ ok: false });
      expect(register(stonePayment(c.o, 500, c.k, { status: 'REFUNDED' }))).toMatchObject({ ok: false });
    });

    it('pagamento STONE sem cobrança com a chave passa como antes (app nativo), mas ainda pede a reserva', () => {
      const o = order(100);
      const k = key('nat');
      expect(claim(k, o, 700).ok).toBe(true);
      const r = register(stonePayment(o, 700, k, { nsu: 'RETORNO1', authorization_code: 'ATK1', terminal_serial: 'QUALQUER' }));
      expect(r.ok, r.message ?? '').toBe(true);
      const semReserva = register(stonePayment(o, 100, key('nat'), { nsu: 'RETORNO2' }));
      expect(semReserva).toMatchObject({ ok: false, sqlstate: 'TF010' });
    });
  });

  describe('fim verificado da revisão manual', () => {
    const resolve = (id: string, to: string, patch: string, pin = MANAGER_PIN, staff = STAFF, reason = 'conferido no Pagar.me') =>
      asService(`SELECT tchefood_resolve_stone_charge('${TENANT}', '${id}', '${to}', '${patch}'::jsonb, '${staff}', '${pin}', '${reason}', '{"operation":"or_AAAAAAAA1"}'::jsonb)`);
    const full = (cents: number) => `{"external_order_id":"or_AAAAAAAA1","external_charge_id":"ch_12345678","nsu":"NSU9","authorization_code":"AUT9","card_brand":"VISA","paid_amount_cents":${cents},"raw_status":"paid"}`;
    function review(cents = 1000): { k: string; o: string; id: string } {
      const c = charge(cents);
      expect(begin(c.id)).toBe(true);
      toReview(c.id);
      return c;
    }

    it('revisão manual não sai por UPDATE direto, nem com a marca forjada', () => {
      const c = review();
      expect(write(`UPDATE stone_charges SET status = 'rejected' WHERE id = '${c.id}'`)).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(write(`SELECT set_config('tchefood.stone_resolution', '${crypto.randomUUID()}', true); UPDATE stone_charges SET status = 'rejected' WHERE id = '${c.id}'`))
        .toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(field(c.id, 'status')).toBe('manual_review');
    });

    it('com PIN de gerente: grava UM registro e o fim; aprovada leva o comprovante todo', () => {
      const c = review(1000);
      const r = json<{ authorized: boolean; charge: { status: string; nsu: string } }>(resolve(c.id, 'approved', full(1000)));
      expect(r.authorized).toBe(true);
      expect(r.charge).toMatchObject({ status: 'approved', nsu: 'NSU9' });
      expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'charge_id' = '${c.id}'`))).toBe(1);
      expect(sql(`SELECT authorized_by_manager_id FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'charge_id' = '${c.id}'`)).toBe(MANAGER);
      // Segunda vez: já não está em revisão.
      expect(resolve(c.id, 'approved', full(1000))).toMatchObject({ ok: false, sqlstate: 'TF007' });
    });

    it('aprovar sem comprovante completo ou com valor pago diferente é recusado e nada fica gravado', () => {
      const c = review(1000);
      expect(resolve(c.id, 'approved', '{"nsu":"N"}')).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(resolve(c.id, 'approved', full(999))).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(field(c.id, 'status')).toBe('manual_review');
      expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'charge_id' = '${c.id}'`))).toBe(0);
    });

    it('PIN errado não resolve, fica registrado e três erros bloqueiam a loja (o PIN de um caixa não vale como gerente)', () => {
      // Loja própria: o bloqueio por tentativas vale para a loja inteira.
      sql(`INSERT INTO dining_tables (id, tenant_id, number, label) VALUES ('13131313-1313-4313-8313-131313131313', '${PIN_TENANT}', 1, 'Mesa 1')`);
      const o = '14141414-1414-4414-8414-141414141414';
      sql(`INSERT INTO orders (id, tenant_id, table_id, opened_by_user_id) VALUES ('${o}', '${PIN_TENANT}', '13131313-1313-4313-8313-131313131313', '${PIN_STAFF}');
           BEGIN; SET LOCAL session_replication_role = replica;
           INSERT INTO order_items (order_id, product_id, waiter_id, quantity, unit_price, total_item_price, sector) VALUES ('${o}', gen_random_uuid(), '${PIN_STAFF}', 1, 100, 100, 'NONE');
           UPDATE orders SET charge_service_fee = false, subtotal_items = 100, total_amount = 100, paid_amount = 0, remaining_balance = 100 WHERE id = '${o}';
           COMMIT;`);
      const k = key('pin');
      expect(asDevice(`SELECT tchefood_claim_payment('${k}', '${o}', 'CREDIT', 'STONE', 1000, 10000, '${PIN_STAFF}', '${token(k)}')`, PIN_TENANT).ok).toBe(true);
      const id = last(open(k, PIN_TERMINAL, PIN_STAFF, PIN_TENANT));
      expect(begin(id, PIN_TENANT)).toBe(true);
      toReview(id);
      const res = (pin: string) => json<{ authorized: boolean }>(asService(`SELECT tchefood_resolve_stone_charge('${PIN_TENANT}', '${id}', 'rejected', '{}'::jsonb, '${PIN_STAFF}', '${pin}', 'conferido no Pagar.me', '{"operation":"x"}'::jsonb)`));
      // O PIN de um caixa não é de gerente.
      expect(res('5164').authorized).toBe(false);
      expect(res('0000').authorized).toBe(false);
      expect(res('1111').authorized).toBe(false);
      // Três erros em 60 s: até o PIN certo fica bloqueado, e o bloqueio fica registrado.
      expect(res(PIN_PIN).authorized).toBe(false);
      expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_FAILED' AND metadata->>'idempotency_key' = '${k}'`))).toBe(3);
      expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_LOCKOUT' AND metadata->>'idempotency_key' = '${k}'`))).toBe(1);
      expect(sql(`SELECT status FROM stone_charges WHERE id = '${id}'`)).toBe('manual_review');
      expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'STONE_CHARGE_RESOLVED' AND metadata->>'charge_id' = '${id}'`))).toBe(0);
    });

    it('recusa: fim que não existe, motivo curto, evidência vazia, campo fora da lista, operador de fora, cobrança que não está em revisão', () => {
      const c = review();
      expect(resolve(c.id, 'creating', '{}')).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(resolve(c.id, 'manual_review', '{}')).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(resolve(c.id, 'rejected', '{}', MANAGER_PIN, STAFF, 'curto')).toMatchObject({ ok: false, sqlstate: 'TF006' });
      expect(asService(`SELECT tchefood_resolve_stone_charge('${TENANT}', '${c.id}', 'rejected', '{}'::jsonb, '${STAFF}', '${MANAGER_PIN}', 'conferido no Pagar.me', '{}'::jsonb)`))
        .toMatchObject({ ok: false, sqlstate: 'TF006' });
      expect(resolve(c.id, 'rejected', '{"amount_cents":1}')).toMatchObject({ ok: false, sqlstate: 'TF006' });
      expect(resolve(c.id, 'rejected', '{}', MANAGER_PIN, INACTIVE)).toMatchObject({ ok: false, sqlstate: 'TF004' });
      expect(resolve(c.id, 'rejected', '{}', MANAGER_PIN, OTHER_STAFF)).toMatchObject({ ok: false, sqlstate: 'TF004' });
      const live = charge();
      expect(resolve(live.id, 'rejected', '{}')).toMatchObject({ ok: false, sqlstate: 'TF007' });
      expect(field(c.id, 'status')).toBe('manual_review');
    });

    it('o aparelho não chama a função nem grava o registro do fim verificado', () => {
      const c = review();
      expect(asDevice(`SELECT tchefood_resolve_stone_charge('${TENANT}', '${c.id}', 'rejected', '{}'::jsonb, '${STAFF}', '${MANAGER_PIN}', 'conferido no Pagar.me', '{"operation":"x"}'::jsonb)`))
        .toMatchObject({ ok: false, sqlstate: '42501' });
      expect(asDevice(`INSERT INTO audit_logs (tenant_id, performed_by_user_id, action_type, reason) VALUES ('${TENANT}', '${STAFF}', 'STONE_CHARGE_RESOLVED', 'forjado')`).ok).toBe(false);
    });

    it('a cobrança de outra loja não é resolvida pelo gerente desta', () => {
      const c = review();
      expect(asService(`SELECT tchefood_resolve_stone_charge('${OTHER}', '${c.id}', 'rejected', '{}'::jsonb, '${OTHER_STAFF}', '${MANAGER_PIN}', 'conferido no Pagar.me', '{"operation":"x"}'::jsonb)`))
        .toMatchObject({ ok: false, sqlstate: 'TF005' });
    });
  });

  describe('segredo do Pagar.me', () => {
    it('a tabela de segredos aceita stone_connect e o aparelho continua sem lê-la', () => {
      expect(psql(target!, `INSERT INTO payment_provider_secrets (tenant_id, provider, access_token) VALUES ('${TENANT}', 'stone_connect', 'sk_test_abcdefgh1234')`, DB).ok).toBe(true);
      expect(psql(target!, `INSERT INTO payment_provider_secrets (tenant_id, provider, access_token) VALUES ('${TENANT}', 'outro', 'x')`, DB)).toMatchObject({ ok: false, sqlstate: '23514' });
      expect(asDevice(`SELECT access_token FROM payment_provider_secrets`)).toMatchObject({ ok: false, sqlstate: '42501' });
    });
  });
});

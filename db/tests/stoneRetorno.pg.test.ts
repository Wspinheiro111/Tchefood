/**
 * PR #75, rodada 13 (P0-75-38), no banco de verdade: db/schema_stone_retorno.sql.
 * O aparelho A (dono da reserva, o único com o livro nativo da Stone) relata ao servidor a versão pendente e a
 * versão encerrada do livro. Com isso:
 *  - reserva com retorno pendente relatado não é liberada por ninguém (TF014), nem pelo gerente em outro aparelho;
 *  - a liberação com a resolução relatada deixa o saldo protegido: o aparelho B não cobra (TF003) até A confirmar com
 *    o livro relido, ou o prazo acabar;
 *  - retorno tardio antes, durante e depois da liberação efetiva: bloqueia a liberação, ou volta a reservar o saldo;
 *  - o retorno coberto só deixa de reservar com o estorno atestado pelo gerente (CLAIM_RELEASED_REFUNDED);
 *  - reenvio (resposta perdida) não muda nada; outra loja não vê a reserva; sem o segredo da reserva ninguém relata.
 *
 * Protocolo: docs/integracoes/stone-resolucao-central.md. Só roda com TCHEFOOD_PG=host:porta:usuario.
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSupabaseLikeDb, pgTargetFromEnv, psql, psqlFile, type PgTarget, type PsqlResult } from './postgrestEmulator';

const target = pgTargetFromEnv();
const DB = 'tchefood_stone_retorno_test';
const ROOT = join(__dirname, '..', '..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
const STAFF_A = '22222222-2222-4222-8222-222222222222';
const STAFF_B = '23232323-2323-4323-8323-232323232323';
const MANAGER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_STAFF = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MANAGER_PIN = '8642';
const NATIVE = 'op-1';
const STONE_TERMINAL = '66666666-6666-4666-8666-666666666666';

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
/** Roda como o aparelho (papel authenticated com o tenant no JWT). */
function asDevice(q: string, tenant = TENANT): PsqlResult {
  return psql(target!, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"tenant_id":"${tenant}"}', true); ${q}; COMMIT;`, DB);
}
/** "sqlstate|DETAIL" da recusa (sem erro: "ok|"). */
function detailOf(q: string, tenant = TENANT): string {
  const r = asDevice(`DO $d$ DECLARE c TEXT := 'ok'; d TEXT := ''; BEGIN
      BEGIN PERFORM ${q.replace(/^SELECT /, '')};
      EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS c = RETURNED_SQLSTATE, d = PG_EXCEPTION_DETAIL; END;
      PERFORM set_config('tchefood.test_err', c || '|' || d, true); END $d$;
    SELECT current_setting('tchefood.test_err')`, tenant);
  if (!r.ok) throw new Error(r.message ?? 'detailOf');
  return r.out.split('\n').pop() ?? '';
}
const last = (r: PsqlResult) => r.out.split('\n').pop() ?? '';
const json = <T = Record<string, unknown>>(r: PsqlResult): T => {
  if (!r.ok) throw new Error(r.message ?? 'json');
  return JSON.parse(last(r)) as T;
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function session() {
  const child = spawn('psql', ['-h', target!.host, '-p', target!.port, '-U', target!.user, '-d', DB, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1']);
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { err += String(d); });
  const done = new Promise<string>((resolve, reject) => {
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `psql saiu com ${code}`))));
  });
  done.catch(() => undefined);
  return { send: (text: string) => child.stdin.write(`${text}\n`), end: (text = '') => child.stdin.end(`${text}\n`), output: () => out, done };
}
async function until(what: string, check: () => boolean, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`Não aconteceu em ${ms} ms: ${what}`);
    await pause(25);
  }
}
const waiting = () => Number(sql(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${DB}' AND wait_event_type = 'Lock'`));
/** Disputa pela mesma conta, na ordem dada: cada comando só entra depois que o anterior está parado na trava. */
async function contend(lock: string, queries: string[]): Promise<string[]> {
  const before = waiting();
  const holder = session();
  holder.send(`BEGIN; ${lock}; SELECT 'held';`);
  await until('trava da linha', () => holder.output().includes('held'));
  const runs: Promise<string>[] = [];
  try {
    for (let i = 0; i < queries.length; i += 1) {
      const s = session();
      s.end(queries[i]);
      runs.push(s.done);
      await until(`sessão ${i + 1} esperando a linha`, () => waiting() === before + i + 1);
    }
  } finally {
    holder.end('COMMIT;');
  }
  await holder.done;
  return (await Promise.all(runs)).map((out) => out.split('\n').pop() ?? '');
}
const tryFn = `CREATE FUNCTION pg_temp.t(q text) RETURNS text LANGUAGE plpgsql AS $f$ BEGIN EXECUTE q; RETURN 'ok'; EXCEPTION WHEN others THEN RETURN 'recusado ' || SQLSTATE || ': ' || SQLERRM; END $f$;`;
const deviceQ = (q: string, tenant = TENANT) =>
  `${tryFn} BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"tenant_id":"${tenant}"}', true);
   SELECT pg_temp.t($q$${q}$q$); COMMIT;`;

let seq = 0;
/** Conta de verdade com saldo `balance` (um item, sem 10%). */
function account(balance: number, tenant = TENANT, staff = STAFF_A): string {
  seq += 1;
  const id = `f0f0f0f0-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  sql(`INSERT INTO orders (id, tenant_id, table_id, opened_by_user_id) VALUES ('${id}', '${tenant}', test_fresh_table('${tenant}'), '${staff}');
       BEGIN; SET LOCAL session_replication_role = replica;
       INSERT INTO order_items (order_id, product_id, waiter_id, quantity, unit_price, total_item_price, sector)
       VALUES ('${id}', gen_random_uuid(), '${staff}', 1, ${balance}, ${balance}, 'NONE');
       UPDATE orders SET charge_service_fee = false, subtotal_items = ${balance}, total_amount = ${balance}, paid_amount = 0, remaining_balance = ${balance} WHERE id = '${id}';
       COMMIT;`);
  return id;
}
const key = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;
const newToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
const tokens = new Map<string, string>();
const tok = (k: string) => {
  if (!tokens.has(k)) tokens.set(k, newToken());
  return tokens.get(k)!;
};
const claimQ = (k: string, order: string, cents: number, expected: number, staff = STAFF_A, method = 'CREDIT', acquirer = 'STONE') =>
  `SELECT tchefood_claim_payment('${k}', '${order}', '${method}', '${acquirer}', ${cents}, ${expected}, '${staff}', '${tok(k)}')`;
/** O aparelho A pede a reserva da cobrança Stone de `cents`. */
const claimA = (k: string, order: string, cents = 15000, expected = 15000) => asDevice(claimQ(k, order, cents, expected));
/** O aparelho B (outro operador, outro segredo) tenta cobrar o mesmo saldo. */
const claimB = (order: string, cents = 15000, expected = 15000, tenant = TENANT) => asDevice(claimQ(key('b'), order, cents, expected, STAFF_B), tenant);

type Report = { idempotency_key: string; claim_status: string; seen_rev: number; settled_rev: number; pending: boolean; protected: boolean; after_release: boolean; covered: boolean };
const reportQ = (k: string, seen: number, settled: number, confirm = false, over: { token?: string | null; native?: string; staff?: string } = {}) =>
  `SELECT tchefood_report_stone_native('${k}', '${over.staff ?? STAFF_A}', ${over.token === null ? 'NULL' : `'${over.token ?? tok(k)}'`}, '${over.native ?? NATIVE}', ${seen}, ${settled}, ${confirm})`;
const report = (k: string, seen: number, settled: number, confirm = false) => json<Report>(asDevice(reportQ(k, seen, settled, confirm)));
const releaseQ = (k: string) => `SELECT tchefood_release_payment_claim('${k}', '${STAFF_A}', '${tok(k)}', 'cobranca nao feita')`;
const release = (k: string) => asDevice(releaseQ(k));
const managerReleaseQ = (k: string, staff = STAFF_B) => `SELECT tchefood_release_payment_claim_manager('${k}', '${staff}', '${MANAGER_PIN}', 'reserva presa do aparelho')`;
const refunded = (k: string) => asDevice(`SELECT tchefood_authorize_claim_refunded('${k}', '${STAFF_A}', '${MANAGER_PIN}', 'estornado na maquininha Stone', '{"refund_kind":"card"}'::jsonb)`);
const idle = (k: string) => sql(`BEGIN; SET LOCAL session_replication_role = replica;
       UPDATE payment_claims SET active_until = clock_timestamp() - INTERVAL '5 minutes 1 second' WHERE idempotency_key = '${k}'; COMMIT;`);
/** O prazo de proteção acabou (o relógio andou): só para montar o cenário. */
const protectionOver = (k: string) => sql(`UPDATE stone_claim_native SET protect_until = clock_timestamp() - INTERVAL '1 second' WHERE idempotency_key = '${k}'`);
const reserved = (order: string) => Number(sql(`SELECT tchefood_point_reserved_cents('${TENANT}', '${order}', NULL)`));
const status = (k: string) => sql(`SELECT status FROM payment_claims WHERE idempotency_key = '${k}'`);
const native = (k: string) => sql(`SELECT seen_rev || '|' || settled_rev || '|' || (protect_until IS NOT NULL AND protect_until > clock_timestamp()) || '|' || after_release || '|' || covered FROM stone_claim_native WHERE idempotency_key = '${k}'`);

describe.skipIf(!target)('PR #75 r13: o retorno da Stone nativa conhecido pelo servidor (banco real)', () => {
  beforeAll(() => {
    applySchema(target!, DB);
    sql(`CREATE SEQUENCE IF NOT EXISTS test_table_seq START 1000;
         CREATE OR REPLACE FUNCTION test_fresh_table(p_tenant UUID) RETURNS UUID LANGUAGE sql AS $$
           INSERT INTO dining_tables (tenant_id, number, label) SELECT p_tenant, n, 'Mesa ' || n FROM (SELECT nextval('test_table_seq')::int AS n) s RETURNING id $$;`);
    sql(`INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${TENANT}', 'Loja', 'Loja Ltda', '11222333000181'), ('${OTHER}', 'Outra', 'Outra Ltda', '11444777000161');
         INSERT INTO staff_users (id, tenant_id, name, role, pin_code) VALUES ('${STAFF_A}', '${TENANT}', 'Caixa A', 'CASHIER', '5162'),
                ('${STAFF_B}', '${TENANT}', 'Caixa B', 'CASHIER', '5163'), ('${MANAGER}', '${TENANT}', 'Gerente', 'MANAGER', '${MANAGER_PIN}'),
                ('${OTHER_STAFF}', '${OTHER}', 'Caixa da outra', 'CASHIER', '5162');
         INSERT INTO pos_terminals (id, tenant_id, name, serial_number, acquirer) VALUES ('${STONE_TERMINAL}', '${TENANT}', 'Stone 01', 'STONE-01', 'STONE');`);
  }, 180_000);

  it('a janela da rodada 12 (SHA a3b9d33): sem o relato, a liberação devolve o saldo na hora e o aparelho B cobra os mesmos R$ 150', () => {
    const order = account(150);
    const k = key('semrelato');
    expect(claimA(k, order).ok).toBe(true);
    expect(release(k).ok).toBe(true);
    expect(reserved(order)).toBe(0);
    expect(claimB(order).ok).toBe(true);
  });

  it('com o relato da resolução, a liberação deixa o saldo protegido: B recebe TF003 até A confirmar com o livro relido', () => {
    const order = account(150);
    const k = key('protege');
    expect(claimA(k, order).ok).toBe(true);
    expect(report(k, 1, 0)).toMatchObject({ claim_status: 'open', seen_rev: 1, settled_rev: 0, pending: true, protected: false });
    expect(report(k, 1, 1)).toMatchObject({ pending: false, protected: false });
    expect(release(k).ok).toBe(true);
    expect(status(k)).toBe('released');
    expect(native(k)).toBe('1|1|true|false|false');
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // A confirma (livro igual): o saldo volta a ficar livre e B cobra.
    expect(report(k, 1, 1, true)).toMatchObject({ claim_status: 'released', pending: false, protected: false, after_release: false });
    expect(reserved(order)).toBe(0);
    expect(claimB(order).ok).toBe(true);
  });

  it('retorno tardio ANTES da liberação: com o retorno pendente relatado ninguém libera, nem o gerente em outro aparelho (TF014)', () => {
    const order = account(150);
    const k = key('antes');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 1);
    // A maquininha devolveu outro retorno (versão 3 pendente) antes de a liberação chegar ao servidor.
    expect(report(k, 3, 1)).toMatchObject({ claim_status: 'open', pending: true });
    expect(detailOf(releaseQ(k))).toBe('TF014|stone_return_pending seen_rev=3 settled_rev=1');
    idle(k);
    expect(detailOf(managerReleaseQ(k))).toBe('TF014|stone_return_pending seen_rev=3 settled_rev=1');
    expect(status(k)).toBe('open');
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type LIKE 'CLAIM_RELEASED%' AND metadata->>'idempotency_key' = '${k}'`))).toBe(0);
    // A resolve aquela versão no livro (recusa, por exemplo), relata, e a liberação passa.
    report(k, 3, 3);
    expect(release(k).ok).toBe(true);
    expect(native(k)).toBe('3|3|true|false|false');
  });

  it('retorno tardio DURANTE a liberação efetiva: o relato que chega logo depois encontra o saldo protegido e ele volta a ficar reservado', async () => {
    const order = account(150);
    const k = key('durante');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 1);
    // A liberação, o relato do retorno novo e a cobrança do aparelho B disputam a conta, nessa ordem de chegada.
    const kb = key('b');
    const out = await contend(`SELECT 1 FROM orders WHERE id = '${order}' FOR UPDATE`, [
      deviceQ(releaseQ(k)), deviceQ(reportQ(k, 3, 1)), deviceQ(claimQ(kb, order, 15000, 15000, STAFF_B)),
    ]);
    expect(out[0]).toBe('ok');
    expect(out[1]).toBe('ok');
    expect(out[2]).toMatch(/^recusado TF003/);
    expect(status(k)).toBe('released');
    expect(native(k)).toBe('3|1|true|true|true');
    // O prazo acaba e o saldo continua reservado: o retorno pendente coberto não depende do relógio.
    protectionOver(k);
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
  });

  it('o relato do retorno novo chega ANTES da liberação na disputa: a liberação é recusada (TF014) e B não cobra', async () => {
    const order = account(150);
    const k = key('corrida');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 1);
    const out = await contend(`SELECT 1 FROM orders WHERE id = '${order}' FOR UPDATE`, [
      deviceQ(reportQ(k, 3, 1)), deviceQ(releaseQ(k)), deviceQ(claimQ(key('b'), order, 15000, 15000, STAFF_B)),
    ]);
    expect(out[0]).toBe('ok');
    expect(out[1]).toMatch(/^recusado TF014/);
    expect(out[2]).toMatch(/^recusado TF003/);
    expect(status(k)).toBe('open');
  });

  it('segundo aparelho cobrando ao mesmo tempo da liberação: recusado, o saldo protegido já vale na mesma transação', async () => {
    const order = account(150);
    const k = key('simult');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 1);
    const out = await contend(`SELECT 1 FROM orders WHERE id = '${order}' FOR UPDATE`, [
      deviceQ(releaseQ(k)), deviceQ(claimQ(key('b'), order, 15000, 15000, STAFF_B)),
    ]);
    expect(out[0]).toBe('ok');
    expect(out[1]).toMatch(/^recusado TF003/);
  });

  it('retorno tardio DEPOIS da liberação e da confirmação, com o saldo ainda livre: volta a reservar (coberto) e B não cobra', () => {
    const order = account(150);
    const k = key('depois');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 1);
    expect(release(k).ok).toBe(true);
    report(k, 1, 1, true);
    expect(reserved(order)).toBe(0);
    expect(report(k, 3, 1)).toMatchObject({ claim_status: 'released', pending: true, after_release: true, covered: true });
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // Parte do saldo continua cobrável: só o valor da cobrança incerta fica reservado.
    const order2 = account(200);
    const k2 = key('parcial');
    expect(claimA(k2, order2, 15000, 20000).ok).toBe(true);
    report(k2, 1, 1);
    expect(release(k2).ok).toBe(true);
    expect(claimB(order2, 5000, 20000).ok).toBe(true);
    expect(claimB(order2, 100, 20000)).toMatchObject({ ok: false, sqlstate: 'TF003' });
  });

  it('recusa comum (liberação SEM relato nenhum) e aprovação contraditória depois: o primeiro relato chega com a reserva já liberada e volta a reservar (Codex em 23868da)', () => {
    const order = account(150);
    const k = key('recusa');
    expect(claimA(k, order).ok).toBe(true);
    expect(release(k).ok).toBe(true);
    expect(native(k)).toBe('');
    expect(reserved(order)).toBe(0);
    expect(report(k, 2, 0)).toMatchObject({ claim_status: 'released', seen_rev: 2, settled_rev: 0, pending: true, after_release: true, covered: true });
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // Só sai com o estorno atestado pelo gerente e o encerramento daquela versão.
    expect(asDevice(reportQ(k, 2, 2))).toMatchObject({ ok: false, sqlstate: 'TF007' });
    expect(refunded(k).ok).toBe(true);
    expect(report(k, 2, 2)).toMatchObject({ pending: false });
    expect(reserved(order)).toBe(0);
    // Com o saldo já usado por B antes do relato: fica gravado como não coberto.
    const order2 = account(150);
    const k2 = key('recusa-b');
    expect(claimA(k2, order2).ok).toBe(true);
    expect(release(k2).ok).toBe(true);
    expect(claimB(order2).ok).toBe(true);
    expect(report(k2, 2, 0)).toMatchObject({ pending: true, after_release: true, covered: false });
    expect(reserved(order2)).toBe(15000);
  });

  it('retorno tardio depois de B já ter ocupado o saldo: fica gravado como NÃO coberto (limite documentado), sem reservar acima do saldo', () => {
    const order = account(150);
    const k = key('tarde');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 1);
    expect(release(k).ok).toBe(true);
    report(k, 1, 1, true);
    expect(claimB(order).ok).toBe(true);
    expect(report(k, 3, 1)).toMatchObject({ pending: true, after_release: true, covered: false });
    expect(reserved(order)).toBe(15000);
    // O mesmo com o prazo de proteção vencido sem confirmação (aparelho A ficou fora do ar).
    const order2 = account(150);
    const k2 = key('vencido');
    expect(claimA(k2, order2).ok).toBe(true);
    report(k2, 1, 1);
    expect(release(k2).ok).toBe(true);
    expect(claimB(order2)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    protectionOver(k2);
    expect(reserved(order2)).toBe(0);
    // Saldo ainda livre depois do prazo: o relato tardio cobre.
    expect(report(k2, 3, 1)).toMatchObject({ covered: true });
    expect(reserved(order2)).toBe(15000);
  });

  it('o retorno coberto depois da liberação só deixa de reservar com o estorno atestado pelo gerente e o encerramento daquela versão', () => {
    const order = account(150);
    const k = key('estorno');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 1);
    expect(release(k).ok).toBe(true);
    expect(report(k, 3, 1)).toMatchObject({ covered: true });
    // Sem o estorno atestado, o aparelho não consegue dizer "resolvido" (nem com confirm).
    expect(detailOf(reportQ(k, 3, 3))).toBe('TF007|refund_required');
    expect(detailOf(reportQ(k, 3, 3, true))).toBe('TF007|refund_required');
    // Confirmar com retorno pendente não tira a proteção.
    expect(report(k, 3, 1, true)).toMatchObject({ pending: true, covered: true, protected: true });
    protectionOver(k);
    expect(reserved(order)).toBe(15000);
    // O estorno atestado sozinho não libera: falta encerrar a versão no livro e relatar.
    expect(last(refunded(k))).toMatch(/^[0-9a-f-]{36}$/);
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    expect(report(k, 3, 3)).toMatchObject({ pending: false, after_release: true });
    expect(reserved(order)).toBe(0);
    expect(claimB(order).ok).toBe(true);
    // Versão nova já encerrada no mesmo relato, depois da liberação, também pede o estorno.
    const order2 = account(150);
    const k2 = key('direto');
    expect(claimA(k2, order2).ok).toBe(true);
    report(k2, 1, 1);
    expect(release(k2).ok).toBe(true);
    expect(detailOf(reportQ(k2, 3, 3))).toBe('TF007|refund_required');
    expect(native(k2)).toBe('1|1|true|false|false');
  });

  it('resposta perdida e reenvio: relato, liberação e confirmação repetidos não mudam nada; as versões nunca descem', () => {
    const order = account(150);
    const k = key('reenvio');
    expect(claimA(k, order).ok).toBe(true);
    const first = report(k, 1, 1);
    expect(report(k, 1, 1)).toEqual(first);
    // Relato atrasado com versão menor não desfaz o que já foi relatado.
    expect(report(k, 1, 0)).toMatchObject({ seen_rev: 1, settled_rev: 1, pending: false });
    expect(release(k).ok).toBe(true);
    const until1 = sql(`SELECT protect_until FROM stone_claim_native WHERE idempotency_key = '${k}'`);
    expect(release(k).ok).toBe(true);
    expect(report(k, 1, 1)).toMatchObject({ protected: true });
    // A liberação e o relato repetidos não renovam nem encurtam a proteção.
    expect(sql(`SELECT protect_until FROM stone_claim_native WHERE idempotency_key = '${k}'`)).toBe(until1);
    expect(report(k, 1, 1, true)).toMatchObject({ protected: false });
    expect(report(k, 1, 1, true)).toMatchObject({ protected: false, pending: false });
    expect(Number(sql(`SELECT count(*) FROM stone_claim_native WHERE idempotency_key = '${k}'`))).toBe(1);
    // Retorno novo relatado duas vezes: uma linha, o mesmo estado.
    const late = report(k, 3, 1);
    expect(report(k, 3, 1)).toEqual(late);
    expect(reserved(order)).toBe(15000);
  });

  it('reinício do aparelho A: o relato pendente reenviado depois, com a reserva ainda aberta, continua bloqueando a liberação', () => {
    const order = account(150);
    const k = key('reinicio');
    expect(claimA(k, order).ok).toBe(true);
    // A caiu antes de relatar: o saldo segue reservado pela reserva aberta, e o gerente ainda pode liberar pelo prazo.
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // A reabre, lê o livro (versão 1 pendente) e relata: a partir daí só ele resolve.
    expect(report(k, 1, 0)).toMatchObject({ pending: true });
    idle(k);
    expect(detailOf(managerReleaseQ(k))).toBe('TF014|stone_return_pending seen_rev=1 settled_rev=0');
    expect(status(k)).toBe('open');
  });

  it('só o aparelho dono da reserva relata, só na própria loja, só de cobrança Stone, com dados válidos', () => {
    const order = account(150);
    const k = key('quem');
    expect(claimA(k, order).ok).toBe(true);
    expect(asDevice(reportQ(k, 1, 0, false, { token: newToken() }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    expect(asDevice(reportQ(k, 1, 0, false, { token: null }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    expect(asDevice(reportQ(k, 1, 0, false, { staff: OTHER_STAFF }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    // Outra loja: a reserva "não existe", mesmo com o segredo certo.
    expect(asDevice(reportQ(k, 1, 0, false, { staff: OTHER_STAFF }), OTHER)).toMatchObject({ ok: false, sqlstate: 'TF005' });
    expect(asDevice(reportQ('nao-existe', 1, 0))).toMatchObject({ ok: false, sqlstate: 'TF005' });
    for (const [seen, settled] of [[0, 0], [1, 2], [-1, 0], [1, -1]]) {
      expect(asDevice(reportQ(k, seen!, settled!)), `${seen}/${settled}`).toMatchObject({ ok: false, sqlstate: 'TF006' });
    }
    expect(asDevice(reportQ(k, 1, 0, false, { native: 'tem espaço' }))).toMatchObject({ ok: false, sqlstate: 'TF006' });
    expect(Number(sql(`SELECT count(*) FROM stone_claim_native WHERE idempotency_key = '${k}'`))).toBe(0);
    report(k, 1, 0);
    // O identificador da operação nativa não muda depois de gravado.
    expect(detailOf(reportQ(k, 1, 0, false, { native: 'op-2' }))).toBe('TF006|native_id_mismatch');
    // Reserva de dinheiro (ou de outra maquininha) não tem livro da Stone.
    const kc = key('dinheiro');
    expect(asDevice(claimQ(kc, account(50), 5000, 5000, STAFF_A, 'CASH', 'CASH_DESK')).ok).toBe(true);
    expect(asDevice(reportQ(kc, 1, 0))).toMatchObject({ ok: false, sqlstate: 'TF007' });
    // O aparelho não escreve na tabela direto, nem lê a de outra loja; anon não chama a função.
    expect(asDevice(`UPDATE stone_claim_native SET settled_rev = seen_rev WHERE idempotency_key = '${k}'`)).toMatchObject({ ok: false, sqlstate: '42501' });
    expect(asDevice(`INSERT INTO stone_claim_native (claim_id, tenant_id, order_id, idempotency_key, native_id, seen_rev, reported_by) SELECT id, tenant_id, order_id, 'x', 'y', 1, created_by FROM payment_claims LIMIT 1`)).toMatchObject({ ok: false, sqlstate: '42501' });
    expect(last(asDevice(`SELECT count(*) FROM stone_claim_native`, OTHER))).toBe('0');
    expect(Number(last(asDevice(`SELECT count(*) FROM stone_claim_native WHERE idempotency_key = '${k}'`)))).toBe(1);
    expect(sql(`SELECT has_function_privilege('anon', 'tchefood_report_stone_native(VARCHAR, UUID, TEXT, VARCHAR, INT, INT, BOOLEAN)', 'EXECUTE')`)).toBe('f');
    expect(sql(`SELECT has_function_privilege('authenticated', 'tchefood_payment_claim_stone_native()', 'EXECUTE')`)).toBe('f');
  });

  it('reserva paga: o pagamento registrado com a chave consome a reserva e o relato não segura nada', () => {
    const order = account(150);
    const k = key('paga');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 0);
    const pay = JSON.stringify({ id: crypto.randomUUID(), order_id: order, tenant_id: TENANT, waiter_id: STAFF_A, terminal_id: STONE_TERMINAL, amount: 150, tip_amount: 0,
      method: 'CREDIT', status: 'APPROVED', acquirer: 'STONE', acquirer_cnpj: '16501555000157', card_brand: 'VISA', nsu: `R${crypto.randomUUID().slice(0, 8)}`,
      authorization_code: 'A12345', terminal_serial: 'STONE-01', idempotency_key: k, created_at: new Date().toISOString() });
    const paid = asDevice(`SELECT tchefood_register_payment('${pay}'::jsonb)`);
    expect(paid.ok, paid.message ?? '').toBe(true);
    expect(status(k)).toBe('consumed');
    expect(reserved(order)).toBe(0);
    expect(report(k, 1, 0)).toMatchObject({ claim_status: 'consumed', after_release: false });
  });

  it('aplicar a migration de novo não muda nada (idempotente)', () => {
    const before = sql(`SELECT count(*) FROM stone_claim_native`);
    psqlFile(target!, join(ROOT, 'supabase', 'migrations', '20261130090000_stone_retorno_central.sql'), DB);
    expect(sql(`SELECT count(*) FROM stone_claim_native`)).toBe(before);
    expect(sql(`SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_payment_claims_stone_native'`)).toBe('1');
  });
});

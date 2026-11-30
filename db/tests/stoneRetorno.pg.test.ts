/**
 * PR #75, rodadas 13 e 14 (P0-75-38, P0-75-40, P2-75-09), no banco de verdade: db/schema_stone_retorno.sql.
 * O aparelho A (dono da reserva, o único com o livro nativo da Stone) relata ao servidor o início da operação (antes de
 * abrir a maquininha), a versão pendente e a versão encerrada do livro. Com isso:
 *  - reserva com retorno pendente relatado não é liberada por ninguém (TF014), nem pelo gerente em outro aparelho;
 *  - a liberação de reserva com operação nativa deixa o valor RETIDO, sem prazo: o aparelho B não cobra (TF003). Nem o
 *    tempo nem a palavra do aparelho devolvem o valor ao saldo;
 *  - o valor retido só sai com o estorno atestado pelo gerente para aquela operação e aquela versão (um atestado da
 *    versão 3 não encerra a versão 5), ou com a liberação manual de risco (PIN de gerente, extrato conferido);
 *  - retorno tardio antes, durante e depois da liberação: bloqueia a liberação, ou mantém/volta a reter o valor;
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

type Report = { idempotency_key: string; claim_status: string; seen_rev: number; settled_rev: number; pending: boolean; retained: boolean; after_release: boolean; covered: boolean };
const reportQ = (k: string, seen: number, settled: number, over: { token?: string | null; native?: string; staff?: string } = {}) =>
  `SELECT tchefood_report_stone_native('${k}', '${over.staff ?? STAFF_A}', ${over.token === null ? 'NULL' : `'${over.token ?? tok(k)}'`}, '${over.native ?? NATIVE}', ${seen}, ${settled})`;
const report = (k: string, seen: number, settled: number) => json<Report>(asDevice(reportQ(k, seen, settled)));
/** O relato que o aparelho faz ANTES de abrir a maquininha: operação iniciada, nenhum retorno visto. */
const started = (k: string) => report(k, 0, 0);
/** Rodada 15: a autorização para INICIAR a cobrança nativa (só com a reserva aberta). */
const startQ = (k: string, over: { token?: string | null; native?: string; staff?: string } = {}) =>
  `SELECT tchefood_authorize_stone_start('${k}', '${over.staff ?? STAFF_A}', ${over.token === null ? 'NULL' : `'${over.token ?? tok(k)}'`}, '${over.native ?? NATIVE}')`;
const releaseQ = (k: string) => `SELECT tchefood_release_payment_claim('${k}', '${STAFF_A}', '${tok(k)}', 'cobranca nao feita')`;
const release = (k: string) => asDevice(releaseQ(k));
const managerReleaseQ = (k: string, staff = STAFF_B) => `SELECT tchefood_release_payment_claim_manager('${k}', '${staff}', '${MANAGER_PIN}', 'reserva presa do aparelho')`;
/** O "Estornei / devolvi" das outras adquirentes: registra o estorno da RESERVA, sem operação nem versão. */
const refundedGeneric = (k: string) => asDevice(`SELECT tchefood_authorize_claim_refunded('${k}', '${STAFF_A}', '${MANAGER_PIN}', 'estornado na maquininha Stone', '{"refund_kind":"card"}'::jsonb)`);
const stoneRefundQ = (k: string, rev: number, over: { pin?: string; native?: string } = {}) =>
  `SELECT COALESCE(tchefood_authorize_stone_refund('${k}', '${STAFF_A}', '${over.pin ?? MANAGER_PIN}', 'estornado na maquininha Stone', '{"refund_kind":"card"}'::jsonb, '${over.native ?? NATIVE}', ${rev})::text, 'null')`;
/** O gerente atesta o estorno da operação nativa NA VERSÃO `rev`. Devolve o id do registro, ou 'null' (PIN recusado). */
const stoneRefund = (k: string, rev: number, over: { pin?: string; native?: string } = {}) => {
  const r = asDevice(stoneRefundQ(k, rev, over));
  if (!r.ok) throw new Error(r.message ?? 'stoneRefund');
  return last(r);
};
const riskQ = (k: string, rev: number, over: { pin?: string; native?: string; staff?: string; reason?: string } = {}) =>
  `SELECT COALESCE(tchefood_release_stone_risk('${k}', '${over.staff ?? STAFF_B}', '${over.pin ?? MANAGER_PIN}', '${over.reason ?? 'conferido no extrato da Stone: nao foi cobrado'}', '${over.native ?? NATIVE}', ${rev})::text, 'null')`;
/** Liberação manual de risco: o gerente, em QUALQUER aparelho da loja (aqui o B, sem o segredo da reserva). */
const risk = (k: string, rev: number) => {
  const r = asDevice(riskQ(k, rev));
  if (!r.ok) throw new Error(r.message ?? 'risk');
  return last(r);
};
const idle = (k: string) => sql(`BEGIN; SET LOCAL session_replication_role = replica;
       UPDATE payment_claims SET active_until = clock_timestamp() - INTERVAL '5 minutes 1 second' WHERE idempotency_key = '${k}'; COMMIT;`);
/** O relógio andou: o valor está retido há `interval`. Só para montar o cenário. */
const retainedFor = (k: string, interval: string) => sql(`UPDATE stone_claim_native SET retained_at = clock_timestamp() - INTERVAL '${interval}' WHERE idempotency_key = '${k}'`);
const reserved = (order: string) => Number(sql(`SELECT tchefood_point_reserved_cents('${TENANT}', '${order}', NULL)`));
const status = (k: string) => sql(`SELECT status FROM payment_claims WHERE idempotency_key = '${k}'`);
/** "seen|settled|retido|depois da liberação|coberto". */
const native = (k: string) => sql(`SELECT seen_rev || '|' || settled_rev || '|' || retained || '|' || after_release || '|' || covered FROM stone_claim_native WHERE idempotency_key = '${k}'`);
const audits = (k: string, type: string) => Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = '${type}' AND metadata->>'idempotency_key' = '${k}'`));
type Retained = { idempotency_key: string; amount_cents: number; native_id: string; seen_rev: number; pending: boolean; retained: boolean; overdue: boolean; covered: boolean };
const retainedList = (tenant = TENANT) => json<Retained[]>(asDevice('SELECT tchefood_list_stone_retained()', tenant));

describe.skipIf(!target)('PR #75 r13/r14: o retorno da Stone nativa conhecido pelo servidor (banco real)', () => {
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

  it('reserva Stone SEM operação nativa relatada (maquininha separada, NSU digitado): a liberação segue como sempre e devolve o saldo', () => {
    const order = account(150);
    const k = key('semlinha');
    expect(claimA(k, order).ok).toBe(true);
    expect(release(k).ok).toBe(true);
    expect(native(k)).toBe('');
    expect(reserved(order)).toBe(0);
    expect(claimB(order).ok).toBe(true);
  });

  it('r14 P0-75-38: liberação SEM relato de pendência (recusa comum): a linha gravada antes de abrir a maquininha retém o valor, e nem o tempo nem o aparelho o devolvem', () => {
    const order = account(150);
    const k = key('recusa');
    expect(claimA(k, order).ok).toBe(true);
    // Antes de abrir a maquininha, o aparelho diz ao servidor que a operação nativa vai começar.
    expect(started(k)).toMatchObject({ claim_status: 'open', seen_rev: 0, settled_rev: 0, pending: false, retained: false });
    // A maquininha respondeu "negado" e o app libera a reserva, sem nenhum outro relato.
    expect(release(k).ok).toBe(true);
    expect(native(k)).toBe('0|0|true|false|false');
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // Proteção "vencida" com a situação ainda incerta: cinco minutos, uma hora, trinta dias. Nada muda.
    for (const t of ['5 minutes 1 second', '1 hour', '30 days']) {
      retainedFor(k, t);
      expect(reserved(order), t).toBe(15000);
      expect(claimB(order), t).toMatchObject({ ok: false, sqlstate: 'TF003' });
    }
    // O aparelho A dizer "veio um retorno e eu encerrei no meu livro" é encerramento LOCAL: depois da liberação o
    // servidor nem aceita (pede o estorno daquela versão), e o valor continua retido.
    expect(detailOf(reportQ(k, 1, 1))).toBe('TF007|refund_required rev=1');
    expect(started(k)).toMatchObject({ claim_status: 'released', pending: false, retained: true });
    expect(reserved(order)).toBe(15000);
    // A "confirmação" do aparelho da rodada 13 não existe mais.
    expect(sql(`SELECT count(*) FROM pg_proc WHERE proname = 'tchefood_report_stone_native' AND pronargs = 7`)).toBe('0');
    expect(sql(`SELECT count(*) FROM pg_proc WHERE proname = 'tchefood_stone_native_protect'`)).toBe('0');
    // Só o gerente, com o extrato conferido, libera o risco (em outro aparelho, sem o segredo da reserva).
    expect(risk(k, 0)).toMatch(/^[0-9a-f-]{36}$/);
    expect(native(k)).toBe('0|0|false|false|false');
    expect(reserved(order)).toBe(0);
    expect(claimB(order).ok).toBe(true);
  });

  it('r14 P0-75-38: perda de conexão antes de qualquer confirmação: o aparelho A some com a operação iniciada; a liberação do gerente retém o valor e B não cobra', () => {
    const order = account(150);
    const k = key('sumiu');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    // A abriu a maquininha e perdeu a conexão: nenhum retorno chegou ao servidor. A reserva aberta segura o saldo.
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // Passado o prazo de atividade, o gerente libera a reserva presa em outro aparelho: o valor NÃO volta ao saldo.
    idle(k);
    expect(asDevice(managerReleaseQ(k)).ok).toBe(true);
    expect(status(k)).toBe('released');
    expect(native(k)).toBe('0|0|true|false|false');
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    retainedFor(k, '6 minutes');
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // A aprovação chega "depois de cinco minutos", com B tentando cobrar ao mesmo tempo: o valor estava retido, o
    // retorno fica coberto e B continua sem cobrar.
    expect(report(k, 2, 0)).toMatchObject({ claim_status: 'released', pending: true, retained: true, after_release: true, covered: true });
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // Com retorno pendente, a liberação de risco não serve: o caminho é o estorno.
    expect(detailOf(riskQ(k, 2))).toBe('TF014|stone_return_pending seen_rev=2 settled_rev=0');
    expect(reserved(order)).toBe(15000);
  });

  it('r14 P0-75-38: confirmação perdida, aprovação tardia depois de cinco minutos e cobrança simultânea do aparelho B', async () => {
    const order = account(150);
    const k = key('tardia');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    report(k, 1, 1);
    expect(release(k).ok).toBe(true);
    // Nenhuma confirmação chega (não existe mais confirmação que libere) e o relógio passa de cinco minutos.
    retainedFor(k, '5 minutes 30 seconds');
    // O relato da aprovação tardia e a cobrança de B disputam a conta: em qualquer ordem B é recusado.
    for (const first of ['report', 'claim'] as const) {
      const kb = key('b');
      const runs = [deviceQ(reportQ(k, 3, 1)), deviceQ(claimQ(kb, order, 15000, 15000, STAFF_B))];
      const out = await contend(`SELECT 1 FROM orders WHERE id = '${order}' FOR UPDATE`, first === 'report' ? runs : [runs[1]!, runs[0]!]);
      expect(out[first === 'report' ? 0 : 1], first).toBe('ok');
      expect(out[first === 'report' ? 1 : 0], first).toMatch(/^recusado TF003/);
    }
    expect(native(k)).toBe('3|1|true|true|true');
    expect(reserved(order)).toBe(15000);
  });

  it('Codex em 5d64c76: loja com mais de 200 valores retidos mais antigos em outras contas: a lista DESTA conta ainda mostra o dela (filtro antes do limite)', () => {
    const order = account(150);
    const k = key('muitos');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    expect(release(k).ok).toBe(true);
    // 205 valores retidos mais antigos, de outra conta da mesma loja (cópias da reserva e do relato, direto no banco).
    const other = account(150);
    sql(`BEGIN; SET LOCAL session_replication_role = replica;
      INSERT INTO payment_claims SELECT (jsonb_populate_record(pc, jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', '${k}-b' || g, 'order_id', '${other}', 'release_token_hash', NULL))).* FROM payment_claims pc, generate_series(1, 205) g WHERE pc.idempotency_key = '${k}';
      INSERT INTO stone_claim_native SELECT (jsonb_populate_record(n, jsonb_build_object('claim_id', pc.id, 'idempotency_key', pc.idempotency_key, 'order_id', pc.order_id, 'native_id', 'n-' || pc.idempotency_key, 'retained_at', n.retained_at - interval '1 hour'))).* FROM stone_claim_native n, payment_claims pc WHERE n.idempotency_key = '${k}' AND pc.idempotency_key LIKE '${k}-b%';
      COMMIT;`);
    const all = retainedList();
    expect(all).toHaveLength(200);
    expect(all.find((r) => r.idempotency_key === k)).toBeUndefined(); // a lista da loja inteira corta antes de chegar nela
    const mine = json<Retained[]>(asDevice(`SELECT tchefood_list_stone_retained('${order}')`));
    expect(mine.map((r) => r.idempotency_key)).toEqual([k]);
    expect(json<Retained[]>(asDevice(`SELECT tchefood_list_stone_retained('${order}')`, OTHER))).toEqual([]);
    sql(`BEGIN; SET LOCAL session_replication_role = replica; DELETE FROM stone_claim_native WHERE idempotency_key LIKE '${k}-b%'; DELETE FROM payment_claims WHERE idempotency_key LIKE '${k}-b%'; COMMIT;`);
  });

  it('o prazo de 5 minutos é só de alerta: marca o valor retido como atrasado na lista do gerente e não muda a soma', () => {
    const order = account(150);
    const k = key('alerta');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    expect(release(k).ok).toBe(true);
    const mine = () => retainedList().find((r) => r.idempotency_key === k);
    expect(mine()).toMatchObject({ amount_cents: 15000, native_id: NATIVE, seen_rev: 0, pending: false, retained: true, overdue: false });
    retainedFor(k, '5 minutes 1 second');
    expect(mine()).toMatchObject({ retained: true, overdue: true });
    expect(reserved(order)).toBe(15000);
    // Outra loja não vê; liberado o risco, sai da lista.
    expect(retainedList(OTHER)).toEqual([]);
    risk(k, 0);
    expect(mine()).toBeUndefined();
  });

  it('retorno tardio ANTES da liberação: com o retorno pendente relatado ninguém libera, nem o gerente em outro aparelho (TF014)', () => {
    const order = account(150);
    const k = key('antes');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    report(k, 1, 1);
    // A maquininha devolveu outro retorno (versão 3 pendente) antes de a liberação chegar ao servidor.
    expect(report(k, 3, 1)).toMatchObject({ claim_status: 'open', pending: true });
    expect(detailOf(releaseQ(k))).toBe('TF014|stone_return_pending seen_rev=3 settled_rev=1');
    idle(k);
    expect(detailOf(managerReleaseQ(k))).toBe('TF014|stone_return_pending seen_rev=3 settled_rev=1');
    expect(status(k)).toBe('open');
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type LIKE 'CLAIM_RELEASED%' AND metadata->>'idempotency_key' = '${k}'`))).toBe(0);
    // A resolve aquela versão no livro (recusa, por exemplo), relata, e a liberação passa, com o valor retido.
    report(k, 3, 3);
    expect(release(k).ok).toBe(true);
    expect(native(k)).toBe('3|3|true|false|false');
  });

  it('retorno tardio DURANTE a liberação efetiva: o relato que chega logo depois encontra o valor retido e ele continua reservado', async () => {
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
    retainedFor(k, '1 hour');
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

  it('segundo aparelho cobrando ao mesmo tempo da liberação: recusado, o valor retido já vale na mesma transação', async () => {
    const order = account(150);
    const k = key('simult');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    const out = await contend(`SELECT 1 FROM orders WHERE id = '${order}' FOR UPDATE`, [
      deviceQ(releaseQ(k)), deviceQ(claimQ(key('b'), order, 15000, 15000, STAFF_B)),
    ]);
    expect(out[0]).toBe('ok');
    expect(out[1]).toMatch(/^recusado TF003/);
  });

  it('só o valor da cobrança incerta fica retido: o resto do saldo continua cobrável', () => {
    const order = account(200);
    const k = key('parcial');
    expect(claimA(k, order, 15000, 20000).ok).toBe(true);
    started(k);
    expect(release(k).ok).toBe(true);
    expect(claimB(order, 5000, 20000).ok).toBe(true);
    expect(claimB(order, 100, 20000)).toMatchObject({ ok: false, sqlstate: 'TF003' });
  });

  it('retorno tardio DEPOIS da liberação manual de risco: com o saldo ainda livre o valor volta a ficar retido; com o saldo já usado fica gravado como NÃO coberto', () => {
    const order = account(150);
    const k = key('depois');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    expect(release(k).ok).toBe(true);
    risk(k, 0);
    expect(reserved(order)).toBe(0);
    expect(report(k, 3, 0)).toMatchObject({ claim_status: 'released', pending: true, retained: true, after_release: true, covered: true });
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // O limite que sobra: o gerente liberou o risco (decisão dele, registrada) e B cobrou antes de o retorno chegar.
    const order2 = account(150);
    const k2 = key('tarde');
    expect(claimA(k2, order2).ok).toBe(true);
    started(k2);
    expect(release(k2).ok).toBe(true);
    expect(claimB(order2)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    risk(k2, 0);
    expect(claimB(order2).ok).toBe(true);
    expect(report(k2, 3, 0)).toMatchObject({ pending: true, retained: false, after_release: true, covered: false });
    // Não reserva acima do saldo, e aparece na lista do gerente como retorno sem cobertura.
    expect(reserved(order2)).toBe(15000);
    expect(retainedList().find((r) => r.idempotency_key === k2)).toMatchObject({ pending: true, retained: false, covered: false });
    expect(audits(k2, 'STONE_RISK_RELEASED')).toBe(1);
  });

  it('r14 P0-75-40: o estorno atestado da versão 3 não encerra a versão 5; só o atestado da versão 5 encerra', () => {
    const order = account(150);
    const k = key('versao');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    report(k, 1, 1);
    expect(release(k).ok).toBe(true);
    // Aprovação tardia, versão 3: valor retido. O gerente confere, estorna na maquininha e atesta a versão 3.
    expect(report(k, 3, 1)).toMatchObject({ pending: true, covered: true });
    const a3 = stoneRefund(k, 3);
    expect(a3).toMatch(/^[0-9a-f-]{36}$/);
    expect(reserved(order)).toBe(15000);
    expect(report(k, 3, 3)).toMatchObject({ pending: false, retained: false });
    expect(reserved(order)).toBe(0);
    // Nova aprovação conflitante, versão 5: o valor volta a ficar retido.
    expect(report(k, 5, 3)).toMatchObject({ pending: true, retained: true, covered: true });
    expect(reserved(order)).toBe(15000);
    // Tentar encerrar a versão 5 só com a autorização antiga: TF007, e o saldo continua protegido.
    expect(detailOf(reportQ(k, 5, 5))).toBe('TF007|refund_required rev=5');
    // O "Estornei" genérico (sem operação nem versão) já existe para esta reserva e também não serve.
    expect(last(refundedGeneric(k))).toMatch(/^[0-9a-f-]{36}$/);
    expect(detailOf(reportQ(k, 5, 5))).toBe('TF007|refund_required rev=5');
    // Reenviar o atestado da versão 3 depois de o servidor conhecer a 5: recusado, e nada novo é gravado.
    expect(detailOf(stoneRefundQ(k, 3))).toBe('TF007|stale_revision seen_rev=5');
    expect(native(k)).toBe('5|3|true|true|true');
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // Com a autorização correspondente à versão 5, encerra.
    const a5 = stoneRefund(k, 5);
    expect(a5).toMatch(/^[0-9a-f-]{36}$/);
    expect(a5).not.toBe(a3);
    expect(reserved(order)).toBe(15000);
    expect(report(k, 5, 5)).toMatchObject({ pending: false, retained: false });
    expect(reserved(order)).toBe(0);
    expect(audits(k, 'STONE_REFUND_ATTESTED')).toBe(2);
    expect(sql(`SELECT string_agg(metadata->>'rev', ',' ORDER BY created_at) FROM audit_logs WHERE action_type = 'STONE_REFUND_ATTESTED' AND metadata->>'idempotency_key' = '${k}'`)).toBe('3,5');
    expect(sql(`SELECT freed_by || '|' || freed_rev || '|' || (freed_audit_id = '${a5}') FROM stone_claim_native WHERE idempotency_key = '${k}'`)).toBe('refund|5|true');
  });

  it('r14 P0-75-40: o reenvio do estorno da MESMA versão é idempotente (o mesmo registro, nada gravado de novo)', () => {
    const order = account(150);
    const k = key('idem');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    expect(release(k).ok).toBe(true);
    expect(report(k, 3, 0)).toMatchObject({ pending: true });
    const first = stoneRefund(k, 3);
    expect(stoneRefund(k, 3)).toBe(first);
    expect(stoneRefund(k, 3)).toBe(first);
    expect(audits(k, 'STONE_REFUND_ATTESTED')).toBe(1);
    expect(audits(k, 'CLAIM_RELEASED_REFUNDED')).toBe(1);
    // O relato do encerramento também: repetido, devolve o mesmo estado.
    const settled = report(k, 3, 3);
    expect(report(k, 3, 3)).toEqual(settled);
    expect(settled).toMatchObject({ pending: false, retained: false });
    // E o atestado repetido depois de tudo resolvido continua devolvendo o mesmo registro.
    expect(stoneRefund(k, 3)).toBe(first);
    expect(reserved(order)).toBe(0);
  });

  it('r14 P0-75-40: quem atesta e o que é conferido (PIN, operação, versão, reserva liberada, só o servidor grava)', () => {
    const order = account(150);
    const k = key('quematesta');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    // Reserva ainda aberta: não há estorno a registrar (o mesmo código das outras adquirentes).
    expect(detailOf(stoneRefundQ(k, 1))).toBe('TF007|claim_open');
    expect(release(k).ok).toBe(true);
    report(k, 2, 0);
    // PIN errado: nada gravado, valor retido.
    expect(stoneRefund(k, 2, { pin: '0000' })).toBe('null');
    expect(audits(k, 'STONE_REFUND_ATTESTED')).toBe(0);
    expect(audits(k, 'CLAIM_RELEASED_REFUNDED')).toBe(0);
    // Outra operação nativa, ou dados inválidos.
    expect(detailOf(stoneRefundQ(k, 2, { native: 'op-9' }))).toBe('TF006|native_id_mismatch');
    expect(asDevice(stoneRefundQ(k, -1))).toMatchObject({ ok: false, sqlstate: 'TF006' });
    expect(asDevice(stoneRefundQ(k, 2, { native: 'tem espaço' }))).toMatchObject({ ok: false, sqlstate: 'TF006' });
    // A recusa desfaz tudo: nem o registro da reserva ficou.
    expect(audits(k, 'CLAIM_RELEASED_REFUNDED')).toBe(0);
    // Outra loja não encontra a reserva.
    expect(asDevice(stoneRefundQ(k, 2), OTHER)).toMatchObject({ ok: false });
    // Reserva de outra adquirente: não é Stone.
    const kp = key('pagbank');
    expect(asDevice(claimQ(kp, account(50), 5000, 5000, STAFF_A, 'CREDIT', 'PAGBANK')).ok).toBe(true);
    expect(release(kp).ok).toBe(true);
    expect(asDevice(stoneRefundQ(kp, 1))).toMatchObject({ ok: false, sqlstate: 'TF007' });
    expect(audits(kp, 'CLAIM_RELEASED_REFUNDED')).toBe(0);
    // E a função das outras adquirentes continua como era para ela.
    expect(last(refundedGeneric(kp))).toMatch(/^[0-9a-f-]{36}$/);
    // O aparelho não grava o registro direto.
    for (const type of ['STONE_REFUND_ATTESTED', 'STONE_RISK_RELEASED']) {
      const forged = asDevice(`INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, action_type, amount_impact, reason, metadata)
        SELECT tenant_id, order_id, created_by, '${type}', 0, 'forjado pelo aparelho', jsonb_build_object('claim_id', id, 'idempotency_key', idempotency_key, 'native_id', '${NATIVE}', 'rev', 2)
          FROM payment_claims WHERE idempotency_key = '${k}'`);
      expect(forged.ok, type).toBe(false);
    }
    expect(detailOf(reportQ(k, 2, 2))).toBe('TF007|refund_required rev=2');
    expect(sql(`SELECT has_function_privilege('anon', 'tchefood_authorize_stone_refund(VARCHAR, UUID, VARCHAR, TEXT, JSONB, VARCHAR, INT)', 'EXECUTE')`)).toBe('f');
    expect(sql(`SELECT has_function_privilege('authenticated', 'tchefood_stone_refund_attested(UUID, UUID, VARCHAR, INT)', 'EXECUTE')`)).toBe('f');
  });

  it('pagamento recusado pelo servidor e estornado: sem retorno pendente, o estorno atestado da versão já devolve o valor retido', () => {
    const order = account(150);
    const k = key('rejeitado');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    report(k, 1, 1);
    expect(release(k).ok).toBe(true);
    expect(reserved(order)).toBe(15000);
    // O estorno genérico sozinho não devolve o valor da Stone nativa.
    expect(last(refundedGeneric(k))).toMatch(/^[0-9a-f-]{36}$/);
    expect(reserved(order)).toBe(15000);
    const id = stoneRefund(k, 1);
    expect(native(k)).toBe('1|1|false|false|false');
    expect(reserved(order)).toBe(0);
    expect(sql(`SELECT freed_by || '|' || freed_rev || '|' || (freed_audit_id = '${id}') FROM stone_claim_native WHERE idempotency_key = '${k}'`)).toBe('refund|1|true');
  });

  it('o retorno coberto depois da liberação só deixa de reservar com o estorno atestado daquela versão E o encerramento dela no livro', () => {
    const order = account(150);
    const k = key('estorno');
    expect(claimA(k, order).ok).toBe(true);
    report(k, 1, 1);
    expect(release(k).ok).toBe(true);
    expect(report(k, 3, 1)).toMatchObject({ covered: true });
    // Sem o estorno atestado, o aparelho não consegue dizer "resolvido".
    expect(detailOf(reportQ(k, 3, 3))).toBe('TF007|refund_required rev=3');
    retainedFor(k, '1 hour');
    expect(reserved(order)).toBe(15000);
    // O estorno atestado sozinho não libera: falta encerrar a versão no livro e relatar.
    expect(stoneRefund(k, 3)).toMatch(/^[0-9a-f-]{36}$/);
    expect(reserved(order)).toBe(15000);
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    expect(report(k, 3, 3)).toMatchObject({ pending: false, after_release: true, retained: false });
    expect(reserved(order)).toBe(0);
    expect(claimB(order).ok).toBe(true);
    // Versão nova já encerrada no mesmo relato, depois da liberação, também pede o estorno daquela versão.
    const order2 = account(150);
    const k2 = key('direto');
    expect(claimA(k2, order2).ok).toBe(true);
    report(k2, 1, 1);
    expect(release(k2).ok).toBe(true);
    expect(detailOf(reportQ(k2, 3, 3))).toBe('TF007|refund_required rev=3');
    expect(native(k2)).toBe('1|1|true|false|false');
    // Primeiro relato de todos com a reserva já liberada sem linha (app antigo, resposta perdida): mesma regra.
    const order3 = account(150);
    const k3 = key('semlinha2');
    expect(claimA(k3, order3).ok).toBe(true);
    expect(release(k3).ok).toBe(true);
    expect(detailOf(reportQ(k3, 2, 2))).toBe('TF007|refund_required rev=2');
    expect(report(k3, 2, 0)).toMatchObject({ pending: true, retained: true, after_release: true, covered: true });
    expect(reserved(order3)).toBe(15000);
  });

  it('liberação manual de risco: só gerente, só valor retido sem retorno pendente, só a versão que o servidor conhece; reenvio devolve o mesmo registro', () => {
    const order = account(150);
    const k = key('risco');
    expect(claimA(k, order).ok).toBe(true);
    // Sem operação nativa relatada, ou com a reserva ainda aberta: não se aplica.
    expect(detailOf(riskQ(k, 0))).toBe('TF007|not_stone_native');
    started(k);
    expect(detailOf(riskQ(k, 0))).toBe('TF007|claim_open');
    report(k, 1, 1);
    expect(release(k).ok).toBe(true);
    // Motivo curto, dados inválidos, outra operação, versão que não é a conhecida, outra loja, operador de fora.
    expect(asDevice(riskQ(k, 1, { reason: 'curto' }))).toMatchObject({ ok: false, sqlstate: 'TF006' });
    expect(asDevice(riskQ(k, -1))).toMatchObject({ ok: false, sqlstate: 'TF006' });
    expect(detailOf(riskQ(k, 1, { native: 'op-9' }))).toBe('TF006|native_id_mismatch');
    expect(detailOf(riskQ(k, 0))).toBe('TF007|stale_revision seen_rev=1');
    expect(detailOf(riskQ(k, 2))).toBe('TF007|stale_revision seen_rev=1');
    expect(asDevice(riskQ(k, 1, { staff: OTHER_STAFF }), OTHER)).toMatchObject({ ok: false, sqlstate: 'TF005' });
    expect(asDevice(riskQ(k, 1, { staff: OTHER_STAFF }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    // PIN de caixa (não é gerente): recusado, com a tentativa registrada, e o valor continua retido.
    expect(last(asDevice(riskQ(k, 1, { pin: '5162' })))).toBe('null');
    expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_FAILED' AND metadata->>'attempted_action' = 'STONE_RISK_RELEASED' AND metadata->>'idempotency_key' = '${k}'`))).toBe(1);
    expect(reserved(order)).toBe(15000);
    expect(audits(k, 'STONE_RISK_RELEASED')).toBe(0);
    // Gerente: um registro, com a operação e a versão.
    const id = risk(k, 1);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(reserved(order)).toBe(0);
    expect(sql(`SELECT (authorized_by_manager_id = '${MANAGER}') || '|' || (metadata->>'native_id') || '|' || (metadata->>'rev') FROM audit_logs WHERE id = '${id}'`)).toBe(`true|${NATIVE}|1`);
    // Resposta perdida e reenvio: o mesmo registro, nada novo.
    expect(risk(k, 1)).toBe(id);
    expect(audits(k, 'STONE_RISK_RELEASED')).toBe(1);
    // Sem valor retido e em outra situação: nada a liberar.
    const order2 = account(150);
    const k2 = key('risco2');
    expect(claimA(k2, order2).ok).toBe(true);
    started(k2);
    expect(release(k2).ok).toBe(true);
    expect(stoneRefund(k2, 0)).toMatch(/^[0-9a-f-]{36}$/);
    expect(detailOf(riskQ(k2, 0))).toBe('TF007|not_retained');
    expect(sql(`SELECT has_function_privilege('anon', 'tchefood_release_stone_risk(VARCHAR, UUID, VARCHAR, TEXT, VARCHAR, INT)', 'EXECUTE')`)).toBe('f');
    expect(sql(`SELECT has_function_privilege('anon', 'tchefood_list_stone_retained(uuid)', 'EXECUTE')`)).toBe('f');
  });

  it('resposta perdida e reenvio: relato e liberação repetidos não mudam nada; as versões nunca descem', () => {
    const order = account(150);
    const k = key('reenvio');
    expect(claimA(k, order).ok).toBe(true);
    expect(started(k)).toEqual(started(k));
    const first = report(k, 1, 1);
    expect(report(k, 1, 1)).toEqual(first);
    // Relato atrasado com versão menor (até o do início) não desfaz o que já foi relatado.
    expect(report(k, 1, 0)).toMatchObject({ seen_rev: 1, settled_rev: 1, pending: false });
    expect(started(k)).toMatchObject({ seen_rev: 1, settled_rev: 1, pending: false });
    expect(release(k).ok).toBe(true);
    const at1 = sql(`SELECT retained_at FROM stone_claim_native WHERE idempotency_key = '${k}'`);
    expect(release(k).ok).toBe(true);
    expect(report(k, 1, 1)).toMatchObject({ retained: true });
    // A liberação e o relato repetidos não mexem na retenção.
    expect(sql(`SELECT retained_at FROM stone_claim_native WHERE idempotency_key = '${k}'`)).toBe(at1);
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
    started(k);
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
    expect(asDevice(reportQ(k, 1, 0, { token: newToken() }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    expect(asDevice(reportQ(k, 1, 0, { token: null }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    expect(asDevice(reportQ(k, 1, 0, { staff: OTHER_STAFF }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    // Outra loja: a reserva "não existe", mesmo com o segredo certo.
    expect(asDevice(reportQ(k, 1, 0, { staff: OTHER_STAFF }), OTHER)).toMatchObject({ ok: false, sqlstate: 'TF005' });
    expect(asDevice(reportQ('nao-existe', 1, 0))).toMatchObject({ ok: false, sqlstate: 'TF005' });
    for (const [seen, settled] of [[0, 1], [1, 2], [-1, 0], [1, -1]]) {
      expect(asDevice(reportQ(k, seen!, settled!)), `${seen}/${settled}`).toMatchObject({ ok: false, sqlstate: 'TF006' });
    }
    expect(asDevice(reportQ(k, 1, 0, { native: 'tem espaço' }))).toMatchObject({ ok: false, sqlstate: 'TF006' });
    expect(Number(sql(`SELECT count(*) FROM stone_claim_native WHERE idempotency_key = '${k}'`))).toBe(0);
    report(k, 1, 0);
    // O identificador da operação nativa não muda depois de gravado.
    expect(detailOf(reportQ(k, 1, 0, { native: 'op-2' }))).toBe('TF006|native_id_mismatch');
    // Reserva de dinheiro (ou de outra maquininha) não tem livro da Stone.
    const kc = key('dinheiro');
    expect(asDevice(claimQ(kc, account(50), 5000, 5000, STAFF_A, 'CASH', 'CASH_DESK')).ok).toBe(true);
    expect(asDevice(reportQ(kc, 1, 0))).toMatchObject({ ok: false, sqlstate: 'TF007' });
    // O aparelho não escreve na tabela direto, nem lê a de outra loja; anon não chama a função.
    expect(asDevice(`UPDATE stone_claim_native SET settled_rev = seen_rev WHERE idempotency_key = '${k}'`)).toMatchObject({ ok: false, sqlstate: '42501' });
    expect(asDevice(`UPDATE stone_claim_native SET retained = false WHERE idempotency_key = '${k}'`)).toMatchObject({ ok: false, sqlstate: '42501' });
    expect(asDevice(`INSERT INTO stone_claim_native (claim_id, tenant_id, order_id, idempotency_key, native_id, seen_rev, reported_by) SELECT id, tenant_id, order_id, 'x', 'y', 1, created_by FROM payment_claims LIMIT 1`)).toMatchObject({ ok: false, sqlstate: '42501' });
    expect(last(asDevice(`SELECT count(*) FROM stone_claim_native`, OTHER))).toBe('0');
    expect(Number(last(asDevice(`SELECT count(*) FROM stone_claim_native WHERE idempotency_key = '${k}'`)))).toBe(1);
    expect(sql(`SELECT has_function_privilege('anon', 'tchefood_report_stone_native(VARCHAR, UUID, TEXT, VARCHAR, INT, INT)', 'EXECUTE')`)).toBe('f');
    expect(sql(`SELECT has_function_privilege('authenticated', 'tchefood_payment_claim_stone_native()', 'EXECUTE')`)).toBe('f');
  });

  it('r15 P0-75-38: a autorização de início só passa com a reserva ABERTA e grava a operação nativa; depois dela a liberação retém o valor', () => {
    const order = account(150);
    const k = key('inicio');
    expect(claimA(k, order).ok).toBe(true);
    expect(json(asDevice(startQ(k)))).toEqual({ idempotency_key: k, claim_status: 'open', native_id: NATIVE, started: true });
    expect(native(k)).toBe('0|0|false|false|false');
    // Reenvio (resposta perdida): o mesmo resultado, nada muda. Depois de um retorno já relatado, não baixa a versão.
    expect(json(asDevice(startQ(k)))).toMatchObject({ claim_status: 'open', started: true });
    report(k, 2, 2);
    expect(json(asDevice(startQ(k)))).toMatchObject({ claim_status: 'open', started: true });
    expect(native(k)).toBe('2|2|false|false|false');
    expect(release(k).ok).toBe(true);
    expect(native(k)).toBe('2|2|true|false|false');
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
  });

  it('r15 P0-75-38: reserva liberada, consumida ou inexistente, segredo errado, outra operação, outra adquirente, outra loja: a autorização de início é RECUSADA e nada é gravado', () => {
    // Liberada antes do registro inicial (o cenário do auditor): o aparelho B já pode ter o saldo.
    const order = account(150);
    const k = key('liberada');
    expect(claimA(k, order).ok).toBe(true);
    expect(release(k).ok).toBe(true);
    expect(claimB(order).ok).toBe(true);
    expect(detailOf(startQ(k))).toBe('TF007|claim_released');
    expect(native(k)).toBe('');
    // O relato de recuperação continua aceitando a reserva liberada (retorno tardio): é outra função, com outro fim.
    expect(report(k, 1, 0)).toMatchObject({ claim_status: 'released', pending: true, covered: false });
    expect(detailOf(startQ(k))).toBe('TF007|claim_released');
    // Consumida (já virou pagamento).
    const order2 = account(150);
    const k2 = key('consumida');
    expect(claimA(k2, order2).ok).toBe(true);
    const pay = JSON.stringify({ id: crypto.randomUUID(), order_id: order2, tenant_id: TENANT, waiter_id: STAFF_A, terminal_id: STONE_TERMINAL, amount: 150, tip_amount: 0,
      method: 'CREDIT', status: 'APPROVED', acquirer: 'STONE', acquirer_cnpj: '16501555000157', card_brand: 'VISA', nsu: `R${crypto.randomUUID().slice(0, 8)}`,
      authorization_code: 'A12345', terminal_serial: 'STONE-01', idempotency_key: k2, created_at: new Date().toISOString() });
    expect(asDevice(`SELECT tchefood_register_payment('${pay}'::jsonb)`).ok).toBe(true);
    expect(detailOf(startQ(k2))).toBe('TF007|claim_consumed');
    expect(native(k2)).toBe('');
    // Inexistente.
    expect(asDevice(startQ(key('nao-existe')))).toMatchObject({ ok: false, sqlstate: 'TF005' });
    // Aberta, mas: segredo errado ou ausente, operador de fora, identificador inválido, outra loja, outra adquirente.
    const order3 = account(150);
    const k3 = key('aberta');
    expect(claimA(k3, order3).ok).toBe(true);
    expect(asDevice(startQ(k3, { token: 'ff'.repeat(32) }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    expect(asDevice(startQ(k3, { token: null }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    expect(asDevice(startQ(k3, { staff: OTHER_STAFF }))).toMatchObject({ ok: false, sqlstate: 'TF004' });
    expect(asDevice(startQ(k3, { native: 'tem espaço' }))).toMatchObject({ ok: false, sqlstate: 'TF006' });
    expect(asDevice(startQ(k3, { staff: OTHER_STAFF }), OTHER)).toMatchObject({ ok: false, sqlstate: 'TF005' });
    expect(native(k3)).toBe('');
    const kp = key('pagbank');
    expect(asDevice(claimQ(kp, account(50), 5000, 5000, STAFF_A, 'CREDIT', 'PAGBANK')).ok).toBe(true);
    expect(detailOf(startQ(kp))).toBe('TF007|not_stone');
    // Outra operação nativa já ligada à reserva.
    expect(asDevice(startQ(k3)).ok).toBe(true);
    expect(detailOf(startQ(k3, { native: 'outra-op' }))).toBe('TF006|native_id_mismatch');
    expect(sql(`SELECT has_function_privilege('anon', 'tchefood_authorize_stone_start(VARCHAR, UUID, TEXT, VARCHAR)', 'EXECUTE')`)).toBe('f');
    expect(sql(`SELECT has_function_privilege('authenticated', 'tchefood_authorize_stone_start(VARCHAR, UUID, TEXT, VARCHAR)', 'EXECUTE')`)).toBe('t');
  });

  it('r15 P0-75-38: disputa entre a autorização de início e a liberação (sessões reais): liberação antes => início RECUSADO e B cobra; início antes => liberação retém e B é recusado', async () => {
    // 1) A liberação chega primeiro à conta; a autorização de início espera a trava, lê a reserva liberada e é recusada.
    const order = account(150);
    const k = key('disputa-lib');
    expect(claimA(k, order).ok).toBe(true);
    const first = await contend(`SELECT 1 FROM orders WHERE id = '${order}' FOR UPDATE`, [
      deviceQ(releaseQ(k)), deviceQ(startQ(k)), deviceQ(claimQ(key('b'), order, 15000, 15000, STAFF_B)),
    ]);
    expect(first[0]).toBe('ok');
    expect(first[1]).toMatch(/^recusado TF007/);
    expect(first[2]).toBe('ok'); // sem cobrança iniciada no aparelho A, o saldo é do B
    expect(native(k)).toBe('');
    // 2) A autorização chega primeiro; a liberação que vem a seguir encontra a operação e retém; B é recusado.
    const order2 = account(150);
    const k2 = key('disputa-ini');
    expect(claimA(k2, order2).ok).toBe(true);
    const second = await contend(`SELECT 1 FROM orders WHERE id = '${order2}' FOR UPDATE`, [
      deviceQ(startQ(k2)), deviceQ(releaseQ(k2)), deviceQ(claimQ(key('b'), order2, 15000, 15000, STAFF_B)),
    ]);
    expect(second[0]).toBe('ok');
    expect(second[1]).toBe('ok');
    expect(second[2]).toMatch(/^recusado TF003/);
    expect(status(k2)).toBe('released');
    expect(native(k2)).toBe('0|0|true|false|false');
    expect(reserved(order2)).toBe(15000);
    // 3) A liberação pelo GERENTE em outro aparelho disputando com o início: a mesma regra.
    const order3 = account(150);
    const k3 = key('disputa-ger');
    expect(claimA(k3, order3).ok).toBe(true);
    idle(k3);
    const third = await contend(`SELECT 1 FROM orders WHERE id = '${order3}' FOR UPDATE`, [deviceQ(managerReleaseQ(k3)), deviceQ(startQ(k3))]);
    expect(third[0]).toBe('ok');
    expect(third[1]).toMatch(/^recusado TF007/);
    expect(native(k3)).toBe('');
  });

  // Rodada 16 (P0-75-38 residual): a resposta positiva da autorização pode chegar atrasada ao aparelho A.
  const startAge = (k: string, interval: string) => sql(`UPDATE stone_claim_native SET start_authorized_at = clock_timestamp() - INTERVAL '${interval}' WHERE idempotency_key = '${k}'`);
  const startAt = (k: string) => sql(`SELECT start_authorized_at IS NOT NULL AND start_authorized_at > clock_timestamp() - INTERVAL '5 seconds' FROM stone_claim_native WHERE idempotency_key = '${k}'`);

  it('r16 P0-75-38: com a autorização de início ainda válida no aparelho, a liberação manual de risco NÃO tira a retenção (start_in_transit); passado o prazo libera, e a autorização antiga não vale mais', () => {
    expect(sql(`SELECT tchefood_stone_start_hold() = INTERVAL '60 seconds'`)).toBe('t');
    const order = account(150);
    const k = key('transito');
    expect(claimA(k, order).ok).toBe(true);
    // O servidor autoriza; a resposta fica presa no caminho.
    expect(json(asDevice(startQ(k)))).toMatchObject({ claim_status: 'open', started: true });
    expect(startAt(k)).toBe('t');
    // A reserva é liberada (gerente, outro aparelho): o valor fica retido.
    idle(k);
    expect(asDevice(managerReleaseQ(k)).ok).toBe(true);
    expect(native(k)).toBe('0|0|true|false|false');
    // O gerente conferiu o extrato (sem cobrança) e tenta liberar: recusado, sem gastar tentativa de PIN e sem registro.
    expect(detailOf(riskQ(k, 0))).toBe('TF007|start_in_transit');
    expect(detailOf(riskQ(k, 0, { pin: '0000' }))).toBe('TF007|start_in_transit');
    expect(audits(k, 'STONE_RISK_RELEASED')).toBe(0);
    expect(audits(k, 'MANAGER_PIN_FAILED')).toBe(0);
    expect(native(k)).toBe('0|0|true|false|false');
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    // Um segundo antes do fim do prazo: ainda recusado. No fim: libera, e o aparelho B tem o saldo.
    startAge(k, '59 seconds');
    expect(detailOf(riskQ(k, 0))).toBe('TF007|start_in_transit');
    startAge(k, '60 seconds');
    expect(risk(k, 0)).toMatch(/^[0-9a-f-]{36}$/);
    expect(native(k)).toBe('0|0|false|false|false');
    expect(claimB(order).ok).toBe(true);
    // O aparelho A pede de novo (ou a resposta antiga é reenviada): a reserva não está aberta, nada autoriza.
    expect(detailOf(startQ(k))).toBe('TF007|claim_released');
  });

  it('r16 P0-75-38: o estorno atestado também não tira a retenção com a autorização em trânsito; cada autorização dada renova a hora; operação sem autorização (relato antigo) não tem espera', () => {
    const order = account(150);
    const k = key('transito-estorno');
    expect(claimA(k, order).ok).toBe(true);
    expect(json(asDevice(startQ(k)))).toMatchObject({ started: true });
    startAge(k, '10 minutes');
    // Nova autorização (nova tentativa do aparelho): a hora é renovada.
    expect(json(asDevice(startQ(k)))).toMatchObject({ started: true });
    expect(startAt(k)).toBe('t');
    expect(release(k).ok).toBe(true);
    expect(detailOf(stoneRefundQ(k, 0))).toBe('TF007|start_in_transit');
    expect(audits(k, 'STONE_REFUND_ATTESTED')).toBe(0);
    expect(native(k)).toBe('0|0|true|false|false');
    expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
    startAge(k, '61 seconds');
    expect(stoneRefund(k, 0)).toMatch(/^[0-9a-f-]{36}$/);
    expect(native(k)).toBe('0|0|false|false|false');
    // Linha criada pelo relato de recuperação (sem autorização de início): sem espera.
    const order2 = account(150);
    const k2 = key('sem-autorizacao');
    expect(claimA(k2, order2).ok).toBe(true);
    started(k2);
    expect(sql(`SELECT start_authorized_at IS NULL FROM stone_claim_native WHERE idempotency_key = '${k2}'`)).toBe('t');
    expect(release(k2).ok).toBe(true);
    expect(risk(k2, 0)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('r16 P0-75-38: disputa em sessões reais entre a autorização de início e a liberação do gerente, e a liberação de risco logo depois: ou não há operação (início recusado), ou o valor fica retido e o risco não sai', async () => {
    for (const first of ['start', 'release'] as const) {
      const order = account(150);
      const k = key(`transito-${first}`);
      expect(claimA(k, order).ok).toBe(true);
      idle(k);
      const runs = [deviceQ(startQ(k)), deviceQ(managerReleaseQ(k))];
      await contend(`SELECT 1 FROM orders WHERE id = '${order}' FOR UPDATE`, first === 'start' ? runs : [runs[1]!, runs[0]!]);
      expect(status(k)).toBe('released');
      const row = sql(`SELECT count(*) FROM stone_claim_native WHERE idempotency_key = '${k}'`);
      if (row === '1') {
        // A autorização foi dada: a maquininha pode abrir, o valor está retido e o gerente não o libera agora.
        expect(native(k)).toBe('0|0|true|false|false');
        expect(detailOf(riskQ(k, 0))).toBe('TF007|start_in_transit');
        expect(claimB(order)).toMatchObject({ ok: false, sqlstate: 'TF003' });
      } else {
        // A liberação veio antes: não houve autorização, não há o que reter, e o aparelho B cobra.
        expect(detailOf(startQ(k))).toBe('TF007|claim_released');
        expect(detailOf(riskQ(k, 0))).toBe('TF007|not_stone_native');
        expect(claimB(order).ok).toBe(true);
      }
    }
  });

  it('reserva paga: o pagamento registrado com a chave consome a reserva e o relato não segura nada', () => {
    const order = account(150);
    const k = key('paga');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    report(k, 1, 0);
    const pay = JSON.stringify({ id: crypto.randomUUID(), order_id: order, tenant_id: TENANT, waiter_id: STAFF_A, terminal_id: STONE_TERMINAL, amount: 150, tip_amount: 0,
      method: 'CREDIT', status: 'APPROVED', acquirer: 'STONE', acquirer_cnpj: '16501555000157', card_brand: 'VISA', nsu: `R${crypto.randomUUID().slice(0, 8)}`,
      authorization_code: 'A12345', terminal_serial: 'STONE-01', idempotency_key: k, created_at: new Date().toISOString() });
    const paid = asDevice(`SELECT tchefood_register_payment('${pay}'::jsonb)`);
    expect(paid.ok, paid.message ?? '').toBe(true);
    expect(status(k)).toBe('consumed');
    expect(reserved(order)).toBe(0);
    expect(report(k, 1, 0)).toMatchObject({ claim_status: 'consumed', after_release: false, retained: false });
    expect(detailOf(riskQ(k, 1))).toBe('TF007|claim_consumed');
  });

  it('aplicar a migration de novo não muda nada (idempotente); banco que rodou a versão da rodada 13 vira retido, sem a coluna do prazo', () => {
    const order = account(150);
    const k = key('r13');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    expect(release(k).ok).toBe(true);
    const before = sql(`SELECT count(*) || '|' || count(*) FILTER (WHERE retained) FROM stone_claim_native`);
    const file = join(ROOT, 'supabase', 'migrations', '20261130090000_stone_retorno_central.sql');
    psqlFile(target!, file, DB);
    expect(sql(`SELECT count(*) || '|' || count(*) FILTER (WHERE retained) FROM stone_claim_native`)).toBe(before);
    expect(sql(`SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_payment_claims_stone_native'`)).toBe('1');
    // Forma da rodada 13: coluna protect_until, e o valor "protegido pelo prazo" (já vencido).
    sql(`ALTER TABLE stone_claim_native ADD COLUMN protect_until TIMESTAMPTZ;
         UPDATE stone_claim_native SET retained = FALSE, retained_at = NULL, protect_until = clock_timestamp() - INTERVAL '1 hour' WHERE idempotency_key = '${k}'`);
    expect(reserved(order)).toBe(0);
    psqlFile(target!, file, DB);
    expect(sql(`SELECT count(*) FROM information_schema.columns WHERE table_name = 'stone_claim_native' AND column_name = 'protect_until'`)).toBe('0');
    expect(native(k)).toBe('0|0|true|false|false');
    expect(reserved(order)).toBe(15000);
  });

  it('liberação manual de risco: três PINs errados em 60 s bloqueiam (nem o PIN certo libera)', () => {
    const order = account(150);
    const k = key('bloqueio');
    expect(claimA(k, order).ok).toBe(true);
    started(k);
    expect(release(k).ok).toBe(true);
    for (let i = 0; i < 3; i += 1) expect(last(asDevice(riskQ(k, 0, { pin: '0000' })))).toBe('null');
    expect(last(asDevice(riskQ(k, 0)))).toBe('null');
    expect(Number(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_LOCKOUT' AND metadata->>'attempted_action' = 'STONE_RISK_RELEASED' AND metadata->>'idempotency_key' = '${k}'`))).toBeGreaterThanOrEqual(1);
    expect(reserved(order)).toBe(15000);
    expect(audits(k, 'STONE_RISK_RELEASED')).toBe(0);
  });
});

/**
 * Financeiro, etapa 1 (db/schema_financeiro.sql): contas a pagar e a receber contra o banco de verdade, pelo mesmo
 * cliente da tela (src/lib/financeiro.ts) e o emulador do PostgREST, como o papel `authenticated` da loja.
 * Cobre: quem lança (só gerente/proprietário), tabela sem gravação direta, parcelas, reenvio, baixa e cancelamento
 * com PIN de gerente + auditoria, bloqueio por PIN errado, título de outra loja, datas e valores inválidos.
 *
 * Só roda com TCHEFOOD_PG=host:porta:usuario (ex.: /var/tmp/tfpg:5499:postgres).
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cancelTitle, createTitles, discardGroup, fetchSummary, findGroup, listPage, settleTitle, splitInstallments, type FinCursor, type FinTitle } from '../../src/lib/financeiro';
import { createSupabaseLikeDb, pgTargetFromEnv, postgrestFetch, psql, psqlFile, type PgTarget } from './postgrestEmulator';

const target = pgTargetFromEnv();
const DB = 'tchefood_financeiro_test';
const ROOT = join(__dirname, '..', '..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
const CASHIER = '22222222-2222-4222-8222-222222222222';
const MANAGER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_MANAGER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BIG = '33333333-3333-4333-8333-333333333333';
const BIG_MANAGER = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const PIN = '8642';
const CFG = { url: 'http://cloud.test', anonKey: 'anon', accessToken: 'token' };
const SUPPLIER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OTHER_SUPPLIER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

let seq = 0;
const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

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

const fetchAs = (tenant: string) => postgrestFetch(target!, DB, { role: 'authenticated', tenant_id: tenant, sub: 'user' });
const mine = fetchAs(TENANT);

const READER = { staff_id: MANAGER, manager_pin: PIN };

const baseInput = (over: Partial<Parameters<typeof createTitles>[1]> = {}) => ({
  group_id: id(),
  kind: 'PAYABLE' as const,
  description: 'Aluguel de dezembro',
  category: 'RENT' as const,
  installments: [{ due_date: '2026-12-10', amount: 3500 }],
  staff_id: MANAGER,
  manager_pin: PIN,
  ...over,
});

async function create(over: Partial<Parameters<typeof createTitles>[1]> = {}): Promise<FinTitle[]> {
  const r = await createTitles(CFG, baseInput(over), mine);
  if (!r.ok) throw new Error(`criar: ${r.message}`);
  return r.value;
}

describe.skipIf(!target)('financeiro: contas a pagar e a receber com o banco real', () => {
  beforeAll(() => {
    applySchema(target!, DB);
    sql(`CREATE OR REPLACE FUNCTION tchefood_fin_today() RETURNS DATE LANGUAGE sql STABLE AS $$ SELECT DATE '2026-11-30' $$;
         INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${TENANT}', 'Loja', 'Loja Ltda', '11222333000181'),
                ('${OTHER}', 'Outra', 'Outra Ltda', '45723174000110'),
                ('${BIG}', 'Grande', 'Grande Ltda', '07526557000100');
         INSERT INTO staff_users (id, tenant_id, name, role, pin_code) VALUES
                ('${CASHIER}', '${TENANT}', 'Caixa', 'CASHIER', '5162'),
                ('${MANAGER}', '${TENANT}', 'Gerente', 'MANAGER', '${PIN}'),
                ('${OWNER}', '${TENANT}', 'Dono', 'OWNER', '7391'),
                ('${OTHER_MANAGER}', '${OTHER}', 'Gerente B', 'MANAGER', '2846'),
                ('${BIG_MANAGER}', '${BIG}', 'Gerente G', 'MANAGER', '9513');
         INSERT INTO suppliers (id, tenant_id, document, legal_name) VALUES
                ('${SUPPLIER}', '${TENANT}', '11222333000181', 'Distribuidora'),
                ('${OTHER_SUPPLIER}', '${OTHER}', '45723174000110', 'Fornecedor B');`);
  }, 180_000);

  // A trava do PIN é de 3 erros em 60 segundos na loja: cada teste começa sem erros recentes.
  beforeEach(() => {
    sql(`BEGIN; SET LOCAL session_replication_role = replica;
         UPDATE audit_logs SET created_at = created_at - INTERVAL '10 minutes' WHERE action_type IN ('MANAGER_PIN_FAILED', 'MANAGER_PIN_LOCKOUT'); COMMIT;`);
  });

  it('lança uma conta a pagar parcelada e lista pela loja', async () => {
    const parcels = splitInstallments(1000, 3, '2026-12-31');
    expect(parcels.map((p) => p.amount)).toEqual([333.34, 333.33, 333.33]);
    expect(parcels.map((p) => p.due_date)).toEqual(['2026-12-31', '2027-01-31', '2027-02-28']);
    const rows = await create({ description: 'Compra de carne', category: 'SUPPLIES', supplier_id: SUPPLIER, party_name: 'Distribuidora', installments: parcels });
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.installment_no)).toEqual([1, 2, 3]);
    expect(rows.every((r) => r.status === 'OPEN' && r.installments_total === 3 && r.supplier_id === SUPPLIER)).toBe(true);
    expect(rows.reduce((s, r) => s + Math.round(r.amount * 100), 0)).toBe(100000);
    const list = await listPage(CFG, { ...READER, kind: 'PAYABLE', filter: 'ALL', after: null, limit: 200 }, mine);
    expect(list.ok && list.value.titles.some((t) => t.group_id === rows[0]!.group_id)).toBe(true);
    // Outra loja não enxerga.
    const other = await listPage(CFG, { staff_id: OTHER_MANAGER, manager_pin: '2846', kind: 'PAYABLE', filter: 'ALL', after: null }, fetchAs(OTHER));
    expect(other.ok && other.value.titles).toEqual([]);
  });

  it('só gerente ou proprietário lança; caixa e gerente de outra loja são recusados', async () => {
    for (const staff of [CASHIER, OTHER_MANAGER]) {
      const r = await createTitles(CFG, baseInput({ staff_id: staff }), mine);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.message).toMatch(/gerente ou proprietário/);
    }
    expect((await createTitles(CFG, baseInput({ staff_id: OWNER }), mine)).ok).toBe(true);
  });

  it('lançar também pede o PIN: PIN errado não grava nada, PIN certo grava e deixa auditoria', async () => {
    const input = baseInput({ description: 'Lançamento com PIN' });
    const wrong = await createTitles(CFG, { ...input, manager_pin: '0000' }, mine);
    expect(!wrong.ok && wrong.code).toBe('TCHEFOOD_PIN_RECUSADO');
    expect(sql(`SELECT count(*) FROM fin_titles WHERE group_id = '${input.group_id}';`)).toBe('0');
    expect((await createTitles(CFG, input, mine)).ok).toBe(true);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_TITLE_CREATED' AND metadata->>'group_id' = '${input.group_id}' AND authorized_by_manager_id = '${MANAGER}';`)).toBe('1');
    // Reenvio com PIN errado não devolve nada do gravado; com o PIN certo devolve, sem auditoria nova.
    const replayWrong = await createTitles(CFG, { ...input, manager_pin: '0000' }, mine);
    expect(!replayWrong.ok && replayWrong.code).toBe('TCHEFOOD_PIN_RECUSADO');
    expect((await createTitles(CFG, input, mine)).ok).toBe(true);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_TITLE_CREATED' AND metadata->>'group_id' = '${input.group_id}';`)).toBe('1');
  });

  it('lançamento inválido é recusado antes do PIN: não conta tentativa errada', async () => {
    const before = sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_FAILED';`);
    const r = await createTitles(CFG, baseInput({ installments: [{ due_date: '2026-12-10', amount: 0 }], manager_pin: '0000' }), mine);
    expect(!r.ok && r.message).toMatch(/valor da parcela 1 inválido/i);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_FAILED';`)).toBe(before);
  });

  it('o aparelho não lê, não grava e não apaga direto na tabela', async () => {
    await create();
    const asApp = (stmt: string) => psql(target!, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"role":"authenticated","tenant_id":"${TENANT}"}', true) \\g /dev/null\n${stmt} COMMIT;`, DB);
    const read = asApp(`SELECT * FROM fin_titles;`);
    expect(read.ok).toBe(false);
    expect(read.message).toMatch(/permission denied/);
    const ins = asApp(`INSERT INTO fin_titles (tenant_id, group_id, kind, description, category, installment_no, installments_total, due_date, amount, created_by_user_id)
        VALUES ('${TENANT}', gen_random_uuid(), 'PAYABLE', 'Direto', 'RENT', 1, 1, '2026-12-10', 10, '${MANAGER}');`);
    expect(ins.ok).toBe(false);
    expect(ins.message).toMatch(/permission denied/);
    expect(asApp(`UPDATE fin_titles SET amount = 1;`).ok).toBe(false);
    expect(asApp(`DELETE FROM fin_titles;`).ok).toBe(false);
    // Pela API (PostgREST) com o token da loja: a tabela não devolve nada.
    const viaApi = await mine('http://cloud.test/rest/v1/fin_titles?select=*', { method: 'GET', headers: { apikey: 'anon', Authorization: 'Bearer token' } });
    expect(viaApi.ok).toBe(false);
  });

  it('nem a service role baixa ou cancela direto: só as funções (PIN e auditoria)', async () => {
    const [t] = await create();
    const asService = (stmt: string) => psql(target!, `BEGIN; SET LOCAL ROLE service_role; ${stmt} COMMIT;`, DB);
    for (const stmt of [
      `UPDATE fin_titles SET amount = 1 WHERE id = '${t!.id}';`,
      `UPDATE fin_titles SET status = 'PAID', paid_on = '2026-11-30', paid_method = 'PIX', settled_at = now(), settled_by_user_id = '${MANAGER}', authorized_by_manager_id = '${MANAGER}' WHERE id = '${t!.id}';`,
      `UPDATE fin_titles SET status = 'CANCELED', cancel_reason = 'cancelado sem PIN', settled_at = now(), settled_by_user_id = '${MANAGER}', authorized_by_manager_id = '${MANAGER}' WHERE id = '${t!.id}';`,
      `DELETE FROM fin_titles WHERE id = '${t!.id}';`,
      `INSERT INTO fin_titles (tenant_id, group_id, kind, description, category, installment_no, installments_total, due_date, amount, created_by_user_id) VALUES ('${TENANT}', gen_random_uuid(), 'PAYABLE', 'Direto', 'RENT', 1, 1, '2026-12-10', 10, '${MANAGER}');`,
    ]) {
      const r = asService(stmt);
      expect(r.ok, stmt).toBe(false);
      expect(r.message, stmt).toMatch(/permission denied/);
    }
    // Mesmo quem ainda tem a permissão (o dono da tabela) só passa pelas funções: a trava do gatilho recusa.
    const asOwner = (stmt: string) => psql(target!, `${stmt}`, DB);
    expect(asOwner(`UPDATE fin_titles SET status = 'PAID', paid_on = '2026-11-30', paid_method = 'PIX', settled_at = now(), settled_by_user_id = '${MANAGER}', authorized_by_manager_id = '${MANAGER}' WHERE id = '${t!.id}';`).message).toMatch(/só muda pelas funções do financeiro/);
    expect(asOwner(`UPDATE fin_titles SET amount = 1 WHERE id = '${t!.id}';`).message).toMatch(/só muda pelas funções do financeiro/);
    expect(asOwner(`DELETE FROM fin_titles WHERE id = '${t!.id}';`).message).toMatch(/não se apaga/);
    expect(sql(`SELECT status FROM fin_titles WHERE id = '${t!.id}';`)).toBe('OPEN');
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_TITLE_SETTLED' AND metadata->>'title_id' = '${t!.id}';`)).toBe('0');
    // A baixa autorizada pela função continua funcionando, com auditoria.
    expect((await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'PIX', staff_id: MANAGER, manager_pin: PIN }, mine)).ok).toBe(true);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_TITLE_SETTLED' AND metadata->>'title_id' = '${t!.id}';`)).toBe('1');
    // Pago não volta a aberto, nem pelo dono da tabela (com a marca das funções ligada).
    expect(asOwner(`BEGIN; SELECT set_config('tchefood.fin_rpc', 'on', true); UPDATE fin_titles SET status = 'OPEN', paid_on = NULL, paid_method = NULL, settled_at = NULL, settled_by_user_id = NULL, authorized_by_manager_id = NULL WHERE id = '${t!.id}'; COMMIT;`).message).toMatch(/não muda mais/);
  });

  it('só gerente ou proprietário com o PIN lê o resumo, a lista e a conferência do lançamento', async () => {
    const rows = await create({ description: 'Conta que o caixa não vê' });
    // Caixa (mesmo com o PIN de gerente na mão) e gerente de outra loja: recusados.
    for (const staff of [CASHIER, OTHER_MANAGER]) {
      const reader = { staff_id: staff, manager_pin: PIN };
      const a = await fetchSummary(CFG, { ...reader, kind: 'PAYABLE' }, mine);
      const b = await listPage(CFG, { ...reader, kind: 'PAYABLE', filter: 'ALL', after: null }, mine);
      const c = await findGroup(CFG, { ...reader, group_id: rows[0]!.group_id }, mine);
      for (const r of [a, b, c]) {
        expect(r.ok).toBe(false);
        expect(!r.ok && r.message).toMatch(/gerente ou proprietário/);
      }
    }
    // PIN errado: recusado e conta tentativa; três erros bloqueiam até o PIN certo.
    for (let i = 0; i < 3; i++) {
      const bad = await fetchSummary(CFG, { staff_id: MANAGER, manager_pin: '0000', kind: 'PAYABLE' }, mine);
      expect(!bad.ok && bad.code).toBe('TCHEFOOD_PIN_RECUSADO');
    }
    const locked = await listPage(CFG, { ...READER, kind: 'PAYABLE', filter: 'ALL', after: null }, mine);
    expect(!locked.ok && locked.code).toBe('TCHEFOOD_PIN_RECUSADO');
    sql(`BEGIN; SET LOCAL session_replication_role = replica;
         UPDATE audit_logs SET created_at = created_at - INTERVAL '10 minutes' WHERE action_type IN ('MANAGER_PIN_FAILED', 'MANAGER_PIN_LOCKOUT'); COMMIT;`);
    expect((await listPage(CFG, { ...READER, kind: 'PAYABLE', filter: 'ALL', after: null }, mine)).ok).toBe(true);
    // Conferir o lançamento (a resposta se perdeu): devolve as linhas do group_id da loja, e nada de outra loja.
    const found = await findGroup(CFG, { ...READER, group_id: rows[0]!.group_id }, mine);
    expect(found.ok && found.value.map((t) => t.id)).toEqual(rows.map((t) => t.id));
    expect(await findGroup(CFG, { ...READER, group_id: id() }, mine)).toEqual({ ok: true, value: [] });
    const foreign = await findGroup(CFG, { staff_id: OTHER_MANAGER, manager_pin: '2846', group_id: rows[0]!.group_id }, fetchAs(OTHER));
    expect(foreign).toEqual({ ok: true, value: [] });
  });

  it('o resumo sai do banco inteiro e a lista anda por cursor, com 2.501 títulos', async () => {
    sql(`BEGIN; SELECT set_config('tchefood.fin_rpc', 'on', true);
         INSERT INTO fin_titles (tenant_id, group_id, kind, description, category, installment_no, installments_total, due_date, amount, created_by_user_id)
         SELECT '${BIG}', gen_random_uuid(), CASE WHEN g % 7 = 0 THEN 'RECEIVABLE' ELSE 'PAYABLE' END, 'Título ' || g,
                'OTHER', 1, 1, DATE '2026-11-30' + ((g % 61) - 30), ((g % 997) + 1) + ((g % 100) / 100.0), '${BIG_MANAGER}'
           FROM generate_series(1, 2501) g;
         UPDATE fin_titles SET status = 'PAID', paid_on = DATE '2026-11-30' - (split_part(description, ' ', 2)::int % 45), paid_method = 'PIX',
                settled_at = now(), settled_by_user_id = '${BIG_MANAGER}', authorized_by_manager_id = '${BIG_MANAGER}'
          WHERE tenant_id = '${BIG}' AND split_part(description, ' ', 2)::int % 5 = 0;
         UPDATE fin_titles SET status = 'CANCELED', cancel_reason = 'cancelado no teste', settled_at = now(),
                settled_by_user_id = '${BIG_MANAGER}', authorized_by_manager_id = '${BIG_MANAGER}'
          WHERE tenant_id = '${BIG}' AND status = 'OPEN' AND split_part(description, ' ', 2)::int % 11 = 0;
         COMMIT;`);
    expect(sql(`SELECT count(*) FROM fin_titles WHERE tenant_id = '${BIG}';`)).toBe('2501');
    const big = fetchAs(BIG);
    const reader = { staff_id: BIG_MANAGER, manager_pin: '9513' };
    for (const kind of ['PAYABLE', 'RECEIVABLE'] as const) {
      const q = (cond: string) => Number(sql(`SELECT COALESCE(sum(round(amount * 100)), 0)::bigint FROM fin_titles WHERE tenant_id = '${BIG}' AND kind = '${kind}' AND ${cond};`));
      const sum = await fetchSummary(CFG, { ...reader, kind }, big);
      expect(sum.ok && { ...sum.value, rev: 'x' }).toEqual({
        rev: 'x',
        today: '2026-11-30',
        openCents: q(`status = 'OPEN'`),
        overdueCents: q(`status = 'OPEN' AND due_date < '2026-11-30'`),
        overdueCount: Number(sql(`SELECT count(*) FROM fin_titles WHERE tenant_id = '${BIG}' AND kind = '${kind}' AND status = 'OPEN' AND due_date < '2026-11-30';`)),
        todayCents: q(`status = 'OPEN' AND due_date = '2026-11-30'`),
        nextSevenCents: q(`status = 'OPEN' AND due_date > '2026-11-30' AND due_date <= '2026-12-07'`),
        settledMonthCents: q(`status = 'PAID' AND paid_on >= '2026-11-01' AND paid_on < '2026-12-01'`),
      });
      expect(sum.ok && sum.value.openCents).toBeGreaterThan(0);
    }
    // Anda a lista inteira por cursor (200 por página), com um título novo de vencimento anterior entrando no meio.
    const seen: string[] = [];
    let cursor: FinCursor | null = null;
    let pages = 0;
    let injected = false;
    do {
      const page = await listPage(CFG, { ...reader, kind: 'PAYABLE', filter: 'ALL', after: cursor, limit: 200 }, big);
      if (!page.ok) throw new Error(page.message);
      seen.push(...page.value.titles.map((t) => t.id));
      cursor = page.value.next;
      pages += 1;
      if (!injected && pages === 2) {
        injected = true;
        sql(`BEGIN; SELECT set_config('tchefood.fin_rpc', 'on', true);
             INSERT INTO fin_titles (tenant_id, group_id, kind, description, category, installment_no, installments_total, due_date, amount, created_by_user_id)
             VALUES ('${BIG}', gen_random_uuid(), 'PAYABLE', 'Entrou no meio', 'OTHER', 1, 1, '2026-10-01', 10, '${BIG_MANAGER}'); COMMIT;`);
      }
    } while (cursor && pages < 100);
    const expected = Number(sql(`SELECT count(*) FROM fin_titles WHERE tenant_id = '${BIG}' AND kind = 'PAYABLE' AND description <> 'Entrou no meio';`));
    expect(new Set(seen).size).toBe(seen.length); // nenhuma linha repetida
    const origin = sql(`SELECT id FROM fin_titles WHERE tenant_id = '${BIG}' AND kind = 'PAYABLE' AND description <> 'Entrou no meio';`).split('\n');
    expect(origin.every((x) => seen.includes(x))).toBe(true); // nenhuma das que já existiam ficou de fora
    expect(seen.length).toBeGreaterThanOrEqual(expected);
    // Filtros: vencidas só abertas e vencidas; baixadas só baixadas.
    const overdue = await listPage(CFG, { ...reader, kind: 'PAYABLE', filter: 'OVERDUE', after: null, limit: 200 }, big);
    expect(overdue.ok && overdue.value.titles.every((t) => t.status === 'OPEN' && t.due_date < '2026-11-30')).toBe(true);
    const paid = await listPage(CFG, { ...reader, kind: 'PAYABLE', filter: 'PAID', after: null, limit: 200 }, big);
    expect(paid.ok && paid.value.titles.length > 0 && paid.value.titles.every((t) => t.status === 'PAID')).toBe(true);
  }, 120_000);

  it('parcela incompleta, sem valor ou sem vencimento é recusada antes do PIN, sem gastar tentativa', async () => {
    const before = sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_FAILED';`);
    const items: Array<[string, unknown[]]> = [
      ['objeto vazio', [{}]],
      ['sem valor', [{ due_date: '2026-12-10' }]],
      ['sem vencimento', [{ amount: 10 }]],
      ['valor nulo', [{ due_date: '2026-12-10', amount: null }]],
      ['vencimento nulo', [{ due_date: null, amount: 10 }]],
      ['valor em texto', [{ due_date: '2026-12-10', amount: '10' }]],
      ['vencimento em número', [{ due_date: 20261210, amount: 10 }]],
      ['parcela que não é objeto', [10]],
      ['parcela nula', [null]],
    ];
    for (const [name, installments] of items) {
      const r = await createTitles(CFG, baseInput({ installments: installments as never, manager_pin: '0000' }), mine);
      expect(r.ok, name).toBe(false);
      expect(!r.ok && r.code, name).not.toBe('TCHEFOOD_PIN_RECUSADO');
      expect(!r.ok && r.message, name).toMatch(/parcela 1 sem vencimento ou sem valor/i);
    }
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_FAILED';`)).toBe(before);
    // Reenvio incompleto não vale como o lançamento original.
    const input = baseInput({ installments: splitInstallments(600, 2, '2026-12-05') });
    expect((await createTitles(CFG, input, mine)).ok).toBe(true);
    for (const bad of [[{ due_date: '2026-12-05' }, { due_date: '2027-01-05', amount: 300 }], [{ amount: 300 }, { amount: 300 }], [{}, {}]]) {
      const r = await createTitles(CFG, { ...input, installments: bad as never }, mine);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.message).toMatch(/outro lançamento com este identificador/);
    }
  });

  it('reenvio do mesmo lançamento devolve o gravado; outros termos com o mesmo id são recusados', async () => {
    const input = baseInput({ installments: splitInstallments(600, 2, '2026-12-05') });
    const first = await createTitles(CFG, input, mine);
    const again = await createTitles(CFG, input, mine);
    expect(first.ok && again.ok && again.value.map((r) => r.id)).toEqual(first.ok ? first.value.map((r) => r.id) : []);
    for (const other of [
      { ...input, description: 'Outra descrição' },
      { ...input, party_name: 'Outro nome' },
      { ...input, installments: splitInstallments(700, 2, '2026-12-05') },
      { ...input, installments: splitInstallments(600, 3, '2026-12-05') },
    ]) {
      const r = await createTitles(CFG, other, mine);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.message).toMatch(/outro lançamento com este identificador/);
    }
    const count = sql(`SELECT count(*) FROM fin_titles WHERE group_id = '${input.group_id}';`);
    expect(count).toBe('2');
  });

  it('recusa dados inválidos: valor, data, ordem, quantidade, fornecedor de outra loja, categoria', async () => {
    const bad: Array<[string, Partial<Parameters<typeof createTitles>[1]>, RegExp]> = [
      ['valor zero', { installments: [{ due_date: '2026-12-10', amount: 0 }] }, /valor da parcela 1 inválido/i],
      ['fração de centavo', { installments: [{ due_date: '2026-12-10', amount: 10.005 }] }, /valor da parcela 1 inválido/i],
      ['dia que não existe', { installments: [{ due_date: '2026-02-30', amount: 10 }] }, /vencimento da parcela 1 inválido/i],
      ['fora da janela', { installments: [{ due_date: '2040-01-01', amount: 10 }] }, /fora da janela/],
      ['fora de ordem', { installments: [{ due_date: '2026-12-10', amount: 10 }, { due_date: '2026-12-01', amount: 10 }] }, /em ordem/],
      ['sem parcelas', { installments: [] }, /de 1 a 60 parcelas/],
      ['61 parcelas', { installments: Array.from({ length: 61 }, () => ({ due_date: '2026-12-10', amount: 1 })) }, /de 1 a 60 parcelas/],
      ['descrição curta', { description: 'ab' }, /descrição/],
      ['fornecedor de outra loja', { supplier_id: OTHER_SUPPLIER }, /fornecedor não é desta loja/i],
      ['categoria de receber em conta a pagar', { category: 'HOUSE_ACCOUNT' }, /categoria inválida/i],
      ['fornecedor em conta a receber', { kind: 'RECEIVABLE' as const, category: 'HOUSE_ACCOUNT' as const, supplier_id: SUPPLIER }, /só em conta a pagar/],
    ];
    for (const [name, over, pattern] of bad) {
      const r = await createTitles(CFG, baseInput(over), mine);
      expect(r.ok, name).toBe(false);
      expect(!r.ok && `${r.message} ${r.code ?? ""}`, name).toMatch(pattern);
    }
  });

  it('dá baixa com o PIN do gerente: grava quem pagou, a data, a forma e a auditoria', async () => {
    const [t] = await create({ description: 'Conta de luz', category: 'UTILITIES' });
    const wrong = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'PIX', staff_id: MANAGER, manager_pin: '0000' }, mine);
    expect(wrong.ok).toBe(false);
    expect(!wrong.ok && wrong.code).toBe('TCHEFOOD_PIN_RECUSADO');
    expect(sql(`SELECT status FROM fin_titles WHERE id = '${t!.id}';`)).toBe('OPEN');

    const ok = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-29', method: 'PIX', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(ok.ok && ok.value.status).toBe('PAID');
    expect(ok.ok && ok.value.paid_on).toBe('2026-11-29');
    expect(ok.ok && ok.value.paid_method).toBe('PIX');
    expect(ok.ok && ok.value.authorized_by_manager_id).toBe(MANAGER);
    const audit = sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_TITLE_SETTLED' AND metadata->>'title_id' = '${t!.id}' AND authorized_by_manager_id = '${MANAGER}';`);
    expect(audit).toBe('1');

    // Reenvio com PIN errado não devolve a baixa; com o PIN certo devolve o gravado, sem auditoria nova.
    const replayWrong = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-29', method: 'PIX', staff_id: MANAGER, manager_pin: '0000' }, mine);
    expect(!replayWrong.ok && replayWrong.code).toBe('TCHEFOOD_PIN_RECUSADO');
    const replay = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-29', method: 'PIX', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(replay.ok).toBe(true);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_TITLE_SETTLED' AND metadata->>'title_id' = '${t!.id}';`)).toBe('1');
    // Outra forma ou outra data não é reenvio: título já baixado.
    const other = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-29', method: 'CASH', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(!other.ok && other.message).toMatch(/já foi baixado/);
  });

  it('data da baixa futura é recusada; a forma de pagamento precisa existir', async () => {
    const [t] = await create();
    const future = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-12-01', method: 'PIX', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(!future.ok && future.message).toMatch(/não pode ser futura/);
    const method = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'FIADO' as never, staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(!method.ok && method.message).toMatch(/forma de pagamento/i);
    expect(sql(`SELECT status FROM fin_titles WHERE id = '${t!.id}';`)).toBe('OPEN');
  });

  it('o caixa não dá baixa nem com o PIN do gerente (só gerente ou proprietário opera)', async () => {
    const [t] = await create();
    const r = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'PIX', staff_id: CASHIER, manager_pin: PIN }, mine);
    expect(!r.ok && r.message).toMatch(/gerente ou proprietário/);
  });

  it('título de outra loja não é encontrado para baixa nem cancelamento', async () => {
    const [t] = await create();
    const theirs = fetchAs(OTHER);
    const s = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'PIX', staff_id: OTHER_MANAGER, manager_pin: '2846' }, theirs);
    expect(!s.ok && s.message).toMatch(/não encontrado nesta loja/);
    const c = await cancelTitle(CFG, { title_id: t!.id, reason: 'tentativa de outra loja', staff_id: OTHER_MANAGER, manager_pin: '2846' }, theirs);
    expect(!c.ok && c.message).toMatch(/não encontrado nesta loja/);
  });

  it('cancela com motivo e PIN; título cancelado ou pago não muda mais', async () => {
    const [t] = await create({ description: 'Lançado em duplicidade' });
    const short = await cancelTitle(CFG, { title_id: t!.id, reason: 'abc', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(!short.ok && short.message).toMatch(/motivo/);
    const wrong = await cancelTitle(CFG, { title_id: t!.id, reason: 'lançado em duplicidade', staff_id: MANAGER, manager_pin: '1111' }, mine);
    expect(!wrong.ok && wrong.code).toBe('TCHEFOOD_PIN_RECUSADO');
    const ok = await cancelTitle(CFG, { title_id: t!.id, reason: 'lançado em duplicidade', staff_id: OWNER, manager_pin: PIN }, mine);
    expect(ok.ok && ok.value.status).toBe('CANCELED');
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_TITLE_CANCELED' AND metadata->>'title_id' = '${t!.id}';`)).toBe('1');
    const settle = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'PIX', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(!settle.ok && settle.message).toMatch(/cancelado/);

    const [paid] = await create();
    await settleTitle(CFG, { title_id: paid!.id, paid_on: '2026-11-30', method: 'CASH', staff_id: MANAGER, manager_pin: PIN }, mine);
    const cancelPaid = await cancelTitle(CFG, { title_id: paid!.id, reason: 'queria desfazer o pago', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(!cancelPaid.ok && cancelPaid.message).toMatch(/já baixado não se cancela/);
  });

  it('PIN errado três vezes bloqueia: nem o PIN certo passa durante o bloqueio', async () => {
    const [t] = await create();
    for (let i = 0; i < 3; i++) {
      await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'PIX', staff_id: OWNER, manager_pin: '0001' }, mine);
    }
    const right = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'PIX', staff_id: OWNER, manager_pin: PIN }, mine);
    expect(right.ok).toBe(false);
    expect(sql(`SELECT status FROM fin_titles WHERE id = '${t!.id}';`)).toBe('OPEN');
  });

  it('o aparelho não grava a autorização do financeiro direto na auditoria', () => {
    const r = psql(target!, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"role":"authenticated","tenant_id":"${TENANT}"}', true) \\g /dev/null
      INSERT INTO audit_logs (tenant_id, performed_by_user_id, authorized_by_manager_id, action_type, reason) VALUES ('${TENANT}', '${MANAGER}', '${MANAGER}', 'FIN_TITLE_SETTLED', 'falsa'); COMMIT;`, DB);
    expect(r.ok).toBe(false);
  });

  it('reenvio de baixa e de cancelamento com PIN errado não devolve nem muda nada', async () => {
    const [t] = await create({ description: 'Reenvio sem PIN' });
    const [u] = await create({ description: 'Reenvio de cancelamento' });
    const paid = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-29', method: 'PIX', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(paid.ok).toBe(true);
    const canceled = await cancelTitle(CFG, { title_id: u!.id, reason: 'duplicado por engano', staff_id: MANAGER, manager_pin: PIN }, mine);
    expect(canceled.ok).toBe(true);
    const audits = sql(`SELECT count(*) FROM audit_logs WHERE action_type IN ('FIN_TITLE_SETTLED', 'FIN_TITLE_CANCELED') AND metadata->>'title_id' IN ('${t!.id}', '${u!.id}');`);
    const s1 = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-29', method: 'PIX', staff_id: MANAGER, manager_pin: '0000' }, mine);
    const c1 = await cancelTitle(CFG, { title_id: u!.id, reason: 'duplicado por engano', staff_id: MANAGER, manager_pin: '0000' }, mine);
    expect(!s1.ok && s1.code).toBe('TCHEFOOD_PIN_RECUSADO');
    expect(!c1.ok && c1.code).toBe('TCHEFOOD_PIN_RECUSADO');
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type IN ('FIN_TITLE_SETTLED', 'FIN_TITLE_CANCELED') AND metadata->>'title_id' IN ('${t!.id}', '${u!.id}');`)).toBe(audits);
    // Com o PIN certo o reenvio devolve o gravado, sem gravar de novo.
    expect((await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-29', method: 'PIX', staff_id: MANAGER, manager_pin: PIN }, mine)).ok).toBe(true);
    expect((await cancelTitle(CFG, { title_id: u!.id, reason: 'duplicado por engano', staff_id: MANAGER, manager_pin: PIN }, mine)).ok).toBe(true);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type IN ('FIN_TITLE_SETTLED', 'FIN_TITLE_CANCELED') AND metadata->>'title_id' IN ('${t!.id}', '${u!.id}');`)).toBe(audits);
  });

  it('descarte definitivo: conferência vazia, descarte, e o envio atrasado do mesmo identificador não grava', async () => {
    const input = baseInput({ description: 'Conta que ficou sem resposta' });
    // Conferência vazia (a gravação original ainda não terminou) e descarte com PIN.
    const empty = await findGroup(CFG, { ...READER, group_id: input.group_id }, mine);
    expect(empty.ok && empty.value).toEqual([]);
    const wrong = await discardGroup(CFG, { staff_id: MANAGER, manager_pin: '0000', group_id: input.group_id }, mine);
    expect(!wrong.ok && wrong.code).toBe('TCHEFOOD_PIN_RECUSADO');
    const cashier = await discardGroup(CFG, { staff_id: CASHIER, manager_pin: PIN, group_id: input.group_id }, mine);
    expect(!cashier.ok && cashier.message).toMatch(/gerente ou proprietário/);
    const done = await discardGroup(CFG, { ...READER, group_id: input.group_id }, mine);
    expect(done.ok && done.value.outcome).toBe('DISCARDED');
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_GROUP_DISCARDED' AND metadata->>'group_id' = '${input.group_id}';`)).toBe('1');
    // O envio atrasado do identificador descartado é recusado e não grava; descartar de novo é idempotente.
    const late = await createTitles(CFG, input, mine);
    expect(!late.ok && late.message).toMatch(/foi descartado/);
    expect(sql(`SELECT count(*) FROM fin_titles WHERE group_id = '${input.group_id}';`)).toBe('0');
    expect((await discardGroup(CFG, { ...READER, group_id: input.group_id }, mine)).ok).toBe(true);
    // Lançar de novo com outro identificador funciona.
    expect((await createTitles(CFG, { ...input, group_id: id() }, mine)).ok).toBe(true);
  });

  it('descarte depois de a gravação original terminar devolve as parcelas e não descarta', async () => {
    const input = baseInput({ description: 'Gravou depois da conferência', installments: splitInstallments(400, 2, '2026-12-05') });
    expect((await createTitles(CFG, input, mine)).ok).toBe(true);
    const r = await discardGroup(CFG, { ...READER, group_id: input.group_id }, mine);
    expect(r.ok && r.value.outcome).toBe('EXISTS');
    expect(r.ok && r.value.rows).toHaveLength(2);
    expect(sql(`SELECT count(*) FROM fin_discarded_groups WHERE group_id = '${input.group_id}';`)).toBe('0');
    expect(sql(`SELECT count(*) FROM fin_titles WHERE group_id = '${input.group_id}';`)).toBe('2');
  });

  it('descarte e criação concorrentes do mesmo identificador: nunca os dois valem', async () => {
    for (let round = 0; round < 3; round++) {
      const input = baseInput({ description: `Concorrência ${round}` });
      const [c, d] = await Promise.all([
        createTitles(CFG, input, mine),
        discardGroup(CFG, { ...READER, group_id: input.group_id }, mine),
      ]);
      const titles = Number(sql(`SELECT count(*) FROM fin_titles WHERE group_id = '${input.group_id}';`));
      const discarded = Number(sql(`SELECT count(*) FROM fin_discarded_groups WHERE group_id = '${input.group_id}';`));
      // Ou grava (e o descarte devolve EXISTS), ou descarta (e a criação é recusada): nunca os dois.
      expect(titles > 0 && discarded > 0, `rodada ${round}`).toBe(false);
      expect(titles + discarded).toBeGreaterThan(0);
      if (titles > 0) expect(c.ok && d.ok && d.value.outcome).toBe('EXISTS');
      else expect(!c.ok && d.ok && d.value.outcome).toBe('DISCARDED');
    }
  });

  it('descartar repetido (cinco vezes, em série e ao mesmo tempo): um descarte, uma auditoria, nenhum título', async () => {
    for (const mode of ['série', 'ao mesmo tempo'] as const) {
      const input = baseInput({ description: `Descarte repetido ${mode}` });
      const call = () => discardGroup(CFG, { ...READER, group_id: input.group_id }, mine);
      const results = mode === 'série' ? [await call(), await call(), await call(), await call(), await call()] : await Promise.all([call(), call(), call(), call(), call()]);
      expect(results.every((r) => r.ok && r.value.outcome === 'DISCARDED'), mode).toBe(true);
      expect(sql(`SELECT count(*) FROM fin_discarded_groups WHERE group_id = '${input.group_id}';`), mode).toBe('1');
      expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_GROUP_DISCARDED' AND metadata->>'group_id' = '${input.group_id}';`), mode).toBe('1');
      expect(sql(`SELECT count(*) FROM fin_titles WHERE group_id = '${input.group_id}';`), mode).toBe('0');
      const late = await createTitles(CFG, input, mine);
      expect(!late.ok && late.message, mode).toMatch(/foi descartado/);
    }
  });

  it('a marca da lista (rev) muda quando um título entra, é baixado ou cancelado', async () => {
    const rev = async () => {
      const r = await fetchSummary(CFG, { ...READER, kind: 'RECEIVABLE' }, mine);
      if (!r.ok) throw new Error(r.message);
      return r.value.rev;
    };
    const r0 = await rev();
    expect(await rev()).toBe(r0); // sem mudança, a marca é a mesma
    // A lista traz a mesma marca do resumo, lida na mesma consulta das linhas.
    const listed = await listPage(CFG, { ...READER, kind: 'RECEIVABLE', filter: 'ALL', after: null }, mine);
    expect(listed.ok && listed.value.rev).toBe(r0);
    const [t, u] = await create({ kind: 'RECEIVABLE', category: 'EVENT', description: 'Marca da lista', installments: splitInstallments(200, 2, '2026-12-05') });
    const r1 = await rev();
    expect(r1).not.toBe(r0);
    const listed1 = await listPage(CFG, { ...READER, kind: 'RECEIVABLE', filter: 'ALL', after: null }, mine);
    expect(listed1.ok && listed1.value.rev).toBe(r1);
    expect((await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-30', method: 'PIX', staff_id: MANAGER, manager_pin: PIN }, mine)).ok).toBe(true);
    const r2 = await rev();
    expect(r2).not.toBe(r1);
    expect((await cancelTitle(CFG, { title_id: u!.id, reason: 'cancelada para a marca', staff_id: MANAGER, manager_pin: PIN }, mine)).ok).toBe(true);
    expect(await rev()).not.toBe(r2);
  });

  it('a marca (rev) não depende da ordem dos commits: o que confirma depois também muda a marca', async () => {
    const rev = async () => {
      const r = await fetchSummary(CFG, { ...READER, kind: 'PAYABLE' }, mine);
      if (!r.ok) throw new Error(r.message);
      return r.value.rev;
    };
    const [a, b] = await create({ kind: 'PAYABLE', category: 'RENT', description: 'Commits fora de ordem', installments: splitInstallments(300, 2, '2026-12-05') });
    const r0 = await rev();
    // A transação 1 baixa A e demora para confirmar; a transação 2 baixa B e confirma primeiro.
    const slow = spawn('psql', ['-h', target!.host, '-p', String(target!.port), '-U', target!.user, '-d', DB, '-v', 'ON_ERROR_STOP=1', '-c',
      `BEGIN; SELECT set_config('tchefood.fin_rpc','on',true); UPDATE fin_titles SET status='PAID', paid_on='2026-11-30', paid_method='PIX', settled_at=now(), settled_by_user_id='${MANAGER}', authorized_by_manager_id='${MANAGER}' WHERE id='${a!.id}'; SELECT pg_sleep(2); COMMIT;`], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 500));
    sql(`BEGIN; SELECT set_config('tchefood.fin_rpc','on',true); UPDATE fin_titles SET status='PAID', paid_on='2026-11-30', paid_method='PIX', settled_at=now(), settled_by_user_id='${MANAGER}', authorized_by_manager_id='${MANAGER}' WHERE id='${b!.id}'; COMMIT;`);
    const r1 = await rev(); // só B confirmou: a marca já mudou
    expect(r1).not.toBe(r0);
    await new Promise<void>((resolve) => slow.on('exit', () => resolve()));
    const r2 = await rev(); // A confirmou depois (mas com data de criação/alteração anterior): a marca muda de novo
    expect(r2).not.toBe(r1);
    expect(r2).not.toBe(r0);
  });

  it('a marca (rev) muda quando o dia de Brasília vira entre o resumo e a lista', () => {
    const at = (d: string) => sql(`SELECT tchefood_fin_rev('${TENANT}', 'PAYABLE', '${d}'::date);`);
    expect(at('2026-11-30')).not.toBe(at('2026-12-01'));
    expect(at('2026-11-30')).toBe(at('2026-11-30'));
  });

  it('a tabela de descartes não é lida nem escrita direto pelo aparelho', () => {
    const r = psql(target!, `SET ROLE authenticated; SELECT count(*) FROM fin_discarded_groups;`, DB);
    expect(!r.ok && r.message).toMatch(/permission denied/i);
    const w = psql(target!, `SET ROLE authenticated; INSERT INTO fin_discarded_groups (group_id, tenant_id, discarded_by_user_id, authorized_by_manager_id) VALUES ('${id()}', '${TENANT}', '${MANAGER}', '${MANAGER}');`, DB);
    expect(!w.ok && w.message).toMatch(/permission denied/i);
  });
});

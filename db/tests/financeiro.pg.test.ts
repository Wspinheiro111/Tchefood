/**
 * Financeiro, etapa 1 (db/schema_financeiro.sql): contas a pagar e a receber contra o banco de verdade, pelo mesmo
 * cliente da tela (src/lib/financeiro.ts) e o emulador do PostgREST, como o papel `authenticated` da loja.
 * Cobre: quem lança (só gerente/proprietário), tabela sem gravação direta, parcelas, reenvio, baixa e cancelamento
 * com PIN de gerente + auditoria, bloqueio por PIN errado, título de outra loja, datas e valores inválidos.
 *
 * Só roda com TCHEFOOD_PG=host:porta:usuario (ex.: /var/tmp/tfpg:5499:postgres).
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cancelTitle, createTitles, listTitles, settleTitle, splitInstallments, type FinTitle } from '../../src/lib/financeiro';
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
                ('${OTHER}', 'Outra', 'Outra Ltda', '45723174000110');
         INSERT INTO staff_users (id, tenant_id, name, role, pin_code) VALUES
                ('${CASHIER}', '${TENANT}', 'Caixa', 'CASHIER', '5162'),
                ('${MANAGER}', '${TENANT}', 'Gerente', 'MANAGER', '${PIN}'),
                ('${OWNER}', '${TENANT}', 'Dono', 'OWNER', '7391'),
                ('${OTHER_MANAGER}', '${OTHER}', 'Gerente B', 'MANAGER', '2846');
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
    const list = await listTitles(CFG, mine);
    expect(list.ok && list.value.titles.some((t) => t.group_id === rows[0]!.group_id)).toBe(true);
    // Outra loja não enxerga.
    const other = await listTitles(CFG, fetchAs(OTHER));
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
    // Reenvio com os mesmos termos devolve o gravado sem PIN e sem auditoria nova.
    expect((await createTitles(CFG, { ...input, manager_pin: '0000' }, mine)).ok).toBe(true);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'FIN_TITLE_CREATED' AND metadata->>'group_id' = '${input.group_id}';`)).toBe('1');
  });

  it('lançamento inválido é recusado antes do PIN: não conta tentativa errada', async () => {
    const before = sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_FAILED';`);
    const r = await createTitles(CFG, baseInput({ installments: [{ due_date: '2026-12-10', amount: 0 }], manager_pin: '0000' }), mine);
    expect(!r.ok && r.message).toMatch(/valor da parcela 1 inválido/i);
    expect(sql(`SELECT count(*) FROM audit_logs WHERE action_type = 'MANAGER_PIN_FAILED';`)).toBe(before);
  });

  it('o aparelho não grava direto na tabela nem apaga', () => {
    const asApp = (stmt: string) => psql(target!, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"role":"authenticated","tenant_id":"${TENANT}"}', true) \\g /dev/null\n${stmt} COMMIT;`, DB);
    const ins = asApp(`INSERT INTO fin_titles (tenant_id, group_id, kind, description, category, installment_no, installments_total, due_date, amount, created_by_user_id)
                       VALUES ('${TENANT}', gen_random_uuid(), 'PAYABLE', 'Direto', 'OTHER', 1, 1, '2026-12-01', 10, '${MANAGER}');`);
    expect(ins.ok).toBe(false);
    expect(ins.message).toMatch(/permission denied/);
    expect(asApp(`UPDATE fin_titles SET amount = 1;`).ok).toBe(false);
    expect(asApp(`DELETE FROM fin_titles;`).ok).toBe(false);
  });

  it('mesmo a service role não muda valor, vencimento nem apaga', async () => {
    const [t] = await create();
    const asService = (stmt: string) => psql(target!, `BEGIN; SET LOCAL ROLE service_role; ${stmt} COMMIT;`, DB);
    expect(asService(`UPDATE fin_titles SET amount = 1 WHERE id = '${t!.id}';`).message).toMatch(/não mudam/);
    expect(asService(`UPDATE fin_titles SET due_date = '2027-01-01' WHERE id = '${t!.id}';`).message).toMatch(/não mudam/);
    expect(asService(`DELETE FROM fin_titles WHERE id = '${t!.id}';`).message).toMatch(/não se apaga/);
    expect(asService(`UPDATE fin_titles SET status = 'PAID', paid_on = '2026-11-30', paid_method = 'PIX', settled_at = now(), settled_by_user_id = '${MANAGER}', authorized_by_manager_id = '${MANAGER}' WHERE id = '${t!.id}';`).ok).toBe(true);
    expect(asService(`UPDATE fin_titles SET status = 'OPEN', paid_on = NULL, paid_method = NULL, settled_at = NULL, settled_by_user_id = NULL, authorized_by_manager_id = NULL WHERE id = '${t!.id}';`).message).toMatch(/não muda mais/);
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

    // Reenvio com os mesmos dados devolve o gravado, sem pedir o PIN e sem auditoria nova.
    const replay = await settleTitle(CFG, { title_id: t!.id, paid_on: '2026-11-29', method: 'PIX', staff_id: MANAGER, manager_pin: '0000' }, mine);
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
});

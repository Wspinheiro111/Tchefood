/**
 * Funções por plano (db/schema_planos_modulos.sql) contra o banco de verdade, lidas pela mesma função do
 * aplicativo (fetchStorePlan) e o emulador do PostgREST.
 *
 * Só roda com TCHEFOOD_PG=host:porta:usuario (ex.: /var/tmp/tfpg:5499:postgres).
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdminClient } from '../../admin/src/lib/api';
import { modulesOfPlan, nfceInPlanAt, PLANS } from '../../src/lib/plans/modules';
import { fetchStorePlan } from '../../src/lib/sync/cloudPull';
import type { SyncConfig } from '../../src/lib/sync/supabaseSync';
import { supabaseNfceRepository } from '../../supabase/functions/emit-nfce/repository';
import { serviceDb } from './serviceDb';
import { createSupabaseLikeDb, pgTargetFromEnv, postgrestFetch, psql, psqlFile } from './postgrestEmulator';

const target = pgTargetFromEnv();
const DB = 'tchefood_planos_modulos_test';
const ROOT = join(__dirname, '..', '..');
const FILE = join(ROOT, 'db', 'schema_planos_modulos.sql');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NO_PLAN = '33333333-3333-4333-8333-333333333333';

function sql(q: string): string {
  const r = psql(target!, q, DB);
  if (!r.ok) throw new Error(r.message ?? 'sql');
  return r.out;
}
const device = (tenant: string | null) => ({ role: 'authenticated', sub: '99999999-9999-4999-8999-999999999999', ...(tenant ? { tenant_id: tenant } : {}) });
const cfg: SyncConfig = { url: 'http://cloud.test', anonKey: 'anon', accessToken: 'jwt' };
const planOf = (tenant: string) => fetchStorePlan(cfg, postgrestFetch(target!, DB, device(tenant)));
const call = (claims: Record<string, unknown>, method: string, path: string, body?: unknown) =>
  postgrestFetch(target!, DB, claims)(`http://cloud.test/rest/v1/${path}`, { method, headers: {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) } as never);
const subscribe = (tenant: string, plan: string) =>
  sql(`INSERT INTO store_subscriptions (tenant_id, plan_id, monthly_price, status, billing_day, trial_ends_on, contact_name, contact_phone)
       VALUES ('${tenant}', '${plan}', 99, 'ACTIVE', 10, '2026-01-01', 'Contato', '5532210000') ON CONFLICT (tenant_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'ACTIVE'`);

(target ? describe : describe.skip)('funções por plano no banco real', () => {
  beforeAll(() => {
    createSupabaseLikeDb(target!, DB);
    psqlFile(target!, join(ROOT, 'db', 'schema.sql'), DB);
    const dir = join(ROOT, 'supabase', 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) psqlFile(target!, join(dir, f), DB);
    for (const [id, name, cnpj] of [[A, 'Loja A', '11222333000181'], [B, 'Loja B', '11444777000161'], [NO_PLAN, 'Sem plano', '12345678000195']])
      sql(`INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${id}', '${name}', '${name} Ltda', '${cnpj}')`);
  }, 120_000);

  beforeEach(() => {
    subscribe(A, 'bistro');
    subscribe(B, 'rede-eventos');
  });

  it('cada aparelho lê o plano da própria loja; a lista é a mesma da cópia do aplicativo', async () => {
    const a = await planOf(A);
    expect(a).toMatchObject({ tenant_id: A, plan_id: 'bistro', plan_name: 'Bistrô & Lancheria' });
    expect(a.modules).toEqual([...modulesOfPlan('bistro')].sort());
    const b = await planOf(B);
    expect(b).toMatchObject({ tenant_id: B, plan_id: 'rede-eventos' });
    expect(b.modules).toEqual([...modulesOfPlan('rede-eventos')].sort());
    expect(a.plans).toEqual(PLANS.map((p) => ({ ...p, modules: [...modulesOfPlan(p.id)].sort() })));
  });

  it('loja sem assinatura, ou plano que nunca teve lista: null (tudo liberado)', async () => {
    expect(await planOf(NO_PLAN)).toMatchObject({ plan_id: null, plan_name: null, modules: null, nfce_periods: null });
    sql(`INSERT INTO platform_plans (id, name, monthly_price, sort_order, active) VALUES ('sob-medida', 'Sob medida', 10, 9, false) ON CONFLICT DO NOTHING`);
    subscribe(A, 'sob-medida');
    const a = await planOf(A);
    expect(a).toMatchObject({ plan_id: 'sob-medida', modules: null });
    // Plano que não está à venda não aparece em "Conheça os outros planos".
    expect(a.plans.map((p) => p.id)).toEqual(PLANS.map((p) => p.id));
  });

  it('P2-97-01: tirar a última função do plano deixa só a base, sem liberar tudo; rodar o arquivo de novo não muda isso', async () => {
    sql(`INSERT INTO platform_plans (id, name, monthly_price, sort_order, active) VALUES ('enxuto', 'Enxuto', 10, 9, false)`);
    subscribe(A, 'enxuto');
    expect((await planOf(A)).modules).toBeNull();
    sql(`INSERT INTO platform_plan_modules VALUES ('enxuto', 'chopp'), ('enxuto', 'kds')`);
    expect((await planOf(A)).modules).toEqual(['chopp', 'kds']);
    sql(`DELETE FROM platform_plan_modules WHERE plan_id = 'enxuto' AND module = 'chopp'`);
    sql(`DELETE FROM platform_plan_modules WHERE plan_id = 'enxuto'`);
    expect((await planOf(A)).modules).toEqual([]);
    psqlFile(target!, FILE, DB);
    expect((await planOf(A)).modules).toEqual([]);
    // Plano que nasce sem função nenhuma, marcado à mão; e a marca tirada volta a liberar tudo.
    sql(`INSERT INTO platform_plans (id, name, monthly_price, sort_order, active, modules_defined) VALUES ('so-base', 'Só a base', 10, 9, false, true)`);
    subscribe(A, 'so-base');
    expect((await planOf(A)).modules).toEqual([]);
    sql(`UPDATE platform_plans SET modules_defined = false WHERE id = 'so-base'`);
    expect((await planOf(A)).modules).toBeNull();
  });

  it('teste vencido, atraso, suspensão ou cancelamento não tiram função', async () => {
    for (const status of ['TRIAL', 'SUSPENDED', 'CANCELLED']) {
      sql(`UPDATE store_subscriptions SET status = '${status}' WHERE tenant_id = '${A}'`);
      expect((await planOf(A)).modules, status).toEqual([...modulesOfPlan('bistro')].sort());
    }
  });

  it('trocar de plano ou mexer na lista vale na leitura seguinte, sem versão nova do aplicativo', async () => {
    subscribe(A, 'salao-pro');
    expect((await planOf(A)).modules).toContain('nfce');
    subscribe(A, 'bistro');
    sql(`INSERT INTO platform_plan_modules VALUES ('bistro', 'chopp')`);
    expect((await planOf(A)).modules).toContain('chopp');
    sql(`DELETE FROM platform_plan_modules WHERE plan_id = 'bistro' AND module = 'chopp'`);
  });

  describe('quando a loja teve a NFC-e (P1-97-01 e P2-97-02)', () => {
    const C = '44444444-4444-4444-8444-444444444444';
    const at = (iso: string | null) => (iso === null ? null : Date.parse(iso));
    const now = () => Date.parse(sql(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`));
    const covered = async (ms: number) => nfceInPlanAt({ tenant: { id: C }, storePlan: await planOf(C) }, new Date(ms).toISOString());
    const pause = () => new Promise((r) => setTimeout(r, 15));
    beforeEach(() => {
      sql(`DELETE FROM store_subscriptions WHERE tenant_id = '${C}'; DELETE FROM tenants WHERE id = '${C}';
           INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${C}', 'Loja C', 'Loja C Ltda', '19131243000197')`);
    });

    it('sobe, desce e sobe de novo: cada venda vale pelo plano da hora dela, e a leitura tardia dá a mesma resposta', async () => {
      const semPlano = now();
      await pause();
      subscribe(C, 'salao-pro');
      expect((await planOf(C)).nfce_periods).toBeNull();
      const noProAntes = now();
      await pause();
      subscribe(C, 'bistro');
      await pause();
      const noBistro = now();
      const first = await planOf(C);
      expect(first.nfce_periods).toEqual([{ from: null, until: expect.any(String) }]);
      await pause();
      subscribe(C, 'rede-eventos');
      await pause();
      const noRede = now();
      const answers = async () => Promise.all([semPlano, noProAntes, noBistro, noRede].map(covered));
      expect(await answers()).toEqual([true, true, false, true]);
      const read = await planOf(C);
      expect(read.nfce_periods).toHaveLength(2);
      expect(read.nfce_periods![0]).toEqual(first.nfce_periods![0]);
      expect(at(read.nfce_periods![1]!.from)!).toBeGreaterThan(at(read.nfce_periods![0]!.until)!);
      // Salvar a assinatura sem trocar o plano, ou trocar entre planos com NFC-e, não mexe nas datas.
      subscribe(C, 'salao-pro');
      sql(`UPDATE store_subscriptions SET plan_id = plan_id, status = 'SUSPENDED' WHERE tenant_id = '${C}'`);
      psqlFile(target!, FILE, DB);
      expect((await planOf(C)).nfce_periods).toEqual(read.nfce_periods);
      expect(await answers()).toEqual([true, true, false, true]);
    });

    it('a W9 tira e devolve a NFC-e da lista do plano: vale para as lojas dele, e só para elas', async () => {
      subscribe(C, 'salao-pro');
      sql(`DELETE FROM platform_plan_modules WHERE plan_id = 'salao-pro' AND module = 'nfce'`);
      expect((await planOf(C)).nfce_periods).toEqual([{ from: null, until: expect.any(String) }]);
      expect((await planOf(B)).nfce_periods).toBeNull();
      sql(`INSERT INTO platform_plan_modules VALUES ('salao-pro', 'nfce')`);
      expect((await planOf(C)).nfce_periods).toEqual([{ from: null, until: expect.any(String) }, { from: expect.any(String), until: null }]);
    });

    it('troca de plano da loja e da lista do plano ao mesmo tempo: a segunda espera a primeira e enxerga o resultado', async () => {
      subscribe(C, 'bistro');
      const run = (q: string) => promisify(execFile)('psql', ['-h', target!.host, '-p', target!.port, '-U', target!.user, '-d', DB, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', q]);
      const list = run(`BEGIN; DELETE FROM platform_plan_modules WHERE plan_id = 'salao-pro' AND module = 'nfce'; SELECT pg_sleep(0.6); COMMIT`);
      await new Promise((r) => setTimeout(r, 250));
      const store = run(`UPDATE store_subscriptions SET plan_id = 'salao-pro' WHERE tenant_id = '${C}'`);
      await Promise.all([list, store]);
      const read = await planOf(C);
      expect(read.modules).not.toContain('nfce');
      expect(read.nfce_periods).toEqual([{ from: null, until: expect.any(String) }]);
      sql(`INSERT INTO platform_plan_modules VALUES ('salao-pro', 'nfce')`);
    });

    it('troca de plano numa transação demorada: a leitura espera ela terminar e já responde de vez; desfeita, não deixa período', async () => {
      subscribe(C, 'salao-pro');
      const change = (end: 'COMMIT' | 'ROLLBACK') =>
        promisify(execFile)('psql', ['-h', target!.host, '-p', target!.port, '-U', target!.user, '-d', DB, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c',
          `BEGIN; UPDATE store_subscriptions SET plan_id = 'bistro' WHERE tenant_id = '${C}'; SELECT pg_sleep(0.7); ${end}`]);
      const duringChange = async (end: 'COMMIT' | 'ROLLBACK') => {
        const running = change(end);
        await new Promise((r) => setTimeout(r, 300));
        // Venda feita e plano lido com a troca já registrada e ainda não confirmada.
        const sold = new Date(now()).toISOString();
        const read = await planOf(C);
        await running;
        expect(await planOf(C)).toEqual(read);
        return { sold, read, nfce: nfceInPlanAt({ tenant: { id: C }, storePlan: read }, sold) };
      };
      const undone = await duringChange('ROLLBACK');
      expect(undone).toMatchObject({ nfce: true, read: { plan_id: 'salao-pro', nfce_periods: null } });
      const done = await duringChange('COMMIT');
      expect(done).toMatchObject({ nfce: false, read: { plan_id: 'bistro' } });
      // Vale a hora em que a troca foi registrada, antes da venda, e não a do commit.
      expect(at(done.read.nfce_periods![0]!.until)!).toBeLessThan(Date.parse(done.sold));
      expect(await covered(Date.parse(undone.sold))).toBe(true);
    });

    it('nem o aparelho nem o servidor mexem nos períodos', async () => {
      subscribe(C, 'bistro');
      for (const claims of [device(C), { role: 'service_role' }]) {
        expect((await call(claims, 'POST', 'store_nfce_periods', { tenant_id: C, starts_at: '2026-01-01T00:00:00Z' })).ok).toBe(false);
        expect((await call(claims, 'POST', 'rpc/tchefood_sync_nfce_periods', { p_tenant: C })).ok).toBe(false);
      }
      expect((await call(device(C), 'GET', 'store_nfce_periods')).ok).toBe(false);
    });
  });

  it('rodar o arquivo de novo não desfaz uma troca feita depois', async () => {
    sql(`DELETE FROM platform_plan_modules WHERE plan_id = 'salao-pro' AND module = 'financeiro'`);
    psqlFile(target!, FILE, DB);
    expect(sql(`SELECT count(*) FROM platform_plan_modules WHERE plan_id = 'salao-pro' AND module = 'financeiro'`)).toBe('0');
    sql(`INSERT INTO platform_plan_modules VALUES ('salao-pro', 'financeiro')`);
  });

  it('o aparelho não lê nem muda a tabela, não pergunta por outra loja, e token sem loja é recusado', async () => {
    for (const [method, body] of [['GET'], ['POST', { plan_id: 'bistro', module: 'kds' }]] as Array<[string, unknown?]>) {
      const res = await call(device(A), method, 'platform_plan_modules', body);
      expect(res.ok, method).toBe(false);
    }
    expect((await call(device(A), 'POST', 'rpc/tchefood_tenant_modules', { p_tenant: B })).ok).toBe(false);
    expect((await call(device(null), 'POST', 'rpc/tchefood_store_plan', {})).ok).toBe(false);
    expect((await call({ role: 'anon' }, 'POST', 'rpc/tchefood_store_plan', {})).ok).toBe(false);
    expect((await planOf(A)).modules).not.toContain('kds');
  });

  it('o painel da W9 lê as funções de cada plano pela função do próprio cliente; aparelho e quem não é da equipe não', async () => {
    const ADMIN = '66666666-6666-4666-8666-666666666666';
    sql(`INSERT INTO platform_admins (user_id, email, name) VALUES ('${ADMIN}', 'equipe@tchefood.test', 'Equipe') ON CONFLICT DO NOTHING`);
    const panel = (claims: Record<string, unknown>) => createAdminClient({ url: 'http://cloud.test', anonKey: 'anon' }, async () => 'jwt', postgrestFetch(target!, DB, claims) as never);
    const map = await panel({ role: 'authenticated', sub: ADMIN }).planModules();
    // Plano esvaziado de propósito vem com a lista vazia; o que nunca teve lista fica de fora.
    expect(map).toEqual({ ...Object.fromEntries(PLANS.map((p) => [p.id, [...modulesOfPlan(p.id)].sort()])), enxuto: [] });
    await expect(panel(device(A)).planModules()).rejects.toMatchObject({ status: 403 });
    await expect(panel({ role: 'authenticated', sub: '77777777-7777-4777-8777-777777777777' }).planModules()).rejects.toMatchObject({ status: 403 });
    await expect(panel({ role: 'anon' }).planModules()).rejects.toThrow(/permission denied/);
    await expect(panel({ role: 'service_role' }).planModules()).rejects.toThrow();
  });

  it('o servidor pergunta os módulos de uma loja, mas não muda a lista', async () => {
    const server = { role: 'service_role' };
    const res = await call(server, 'POST', 'rpc/tchefood_tenant_modules', { p_tenant: B });
    expect(res.ok).toBe(true);
    expect(JSON.parse(await res.text())).toEqual([...modulesOfPlan('rede-eventos')].sort());
    expect((await call(server, 'POST', 'platform_plan_modules', { plan_id: 'bistro', module: 'kds' })).ok).toBe(false);
  });

  it('a emit-nfce decide pela hora da venda, igual ao aparelho: antes, durante e depois do plano com NFC-e', async () => {
    const D = '55555555-5555-4555-8555-555555555555';
    sql(`INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${D}', 'Loja D', 'Loja D Ltda', '45723174000110')`);
    const nfce = supabaseNfceRepository(serviceDb(target!, DB));
    const sale = (tenant: string, closedAt: string | null) => {
      const id = randomUUID();
      sql(`SET session_replication_role = replica; INSERT INTO orders (id, tenant_id, table_id, opened_by_user_id, status, closed_at) VALUES ('${id}', '${tenant}', gen_random_uuid(), gen_random_uuid(), 'CLOSED', ${closedAt ? `'${closedAt}'` : 'NULL'})`);
      return id;
    };
    // Loja que sempre teve a NFC-e: qualquer venda. Loja que nasceu no R$ 99: nenhuma venda de agora em diante.
    expect(await nfce.saleHasNfce(NO_PLAN, sale(NO_PLAN, '2020-01-01T00:00:00Z'))).toBe(true);
    subscribe(D, 'salao-pro');
    subscribe(D, 'bistro');
    subscribe(D, 'rede-eventos');
    const periods = (await planOf(D)).nfce_periods!;
    const end = periods[0]!.until!;
    const start = periods[1]!.from!;
    const at = (iso: string, shift: string) => sql(`SELECT ('${iso}'::timestamptz + interval '${shift}')::text`);
    for (const [closedAt, right] of [[at(end, '-1 day'), true], [at(end, '-1 microsecond'), true], [end, false], [at(start, '-1 microsecond'), false], [start, true], [at(start, '1 day'), true]] as const) {
      const id = sale(D, closedAt);
      expect(await nfce.saleHasNfce(D, id), closedAt).toBe(right);
    }
    // Sem hora de fechamento vale o plano de agora; conta de outra loja não responde pela venda (e a emissão já a recusou antes).
    expect(await nfce.saleHasNfce(D, sale(D, null))).toBe(true);
    subscribe(D, 'bistro');
    expect(await nfce.saleHasNfce(D, sale(D, null))).toBe(false);
    // Troca de plano registrada e ainda não confirmada: a pergunta espera, como a leitura do aparelho.
    subscribe(D, 'salao-pro');
    const change = promisify(execFile)('psql', ['-h', target!.host, '-p', target!.port, '-U', target!.user, '-d', DB, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c',
      `BEGIN; UPDATE store_subscriptions SET plan_id = 'bistro' WHERE tenant_id = '${D}'; SELECT pg_sleep(0.7); COMMIT`]);
    await new Promise((r) => setTimeout(r, 300));
    const during = sale(D, sql('SELECT clock_timestamp()'));
    expect(await nfce.saleHasNfce(D, during)).toBe(false);
    await change;
    expect(await nfce.saleHasNfce(D, during)).toBe(false);
    expect((await call(device(D), 'POST', 'rpc/tchefood_sale_has_nfce', { p_tenant: D, p_order: sale(D, null) })).ok).toBe(false);
  });
});

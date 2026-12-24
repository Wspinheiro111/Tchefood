/**
 * Funções por plano (db/schema_planos_modulos.sql) contra o banco de verdade, lidas pela mesma função do
 * aplicativo (fetchStorePlan) e o emulador do PostgREST.
 *
 * Só roda com TCHEFOOD_PG=host:porta:usuario (ex.: /var/tmp/tfpg:5499:postgres).
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { modulesOfPlan, PLANS } from '../../src/lib/plans/modules';
import { fetchStorePlan } from '../../src/lib/sync/cloudPull';
import type { SyncConfig } from '../../src/lib/sync/supabaseSync';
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

  it('loja sem assinatura, ou com um plano sem nenhuma função na lista: null (tudo liberado)', async () => {
    expect(await planOf(NO_PLAN)).toMatchObject({ plan_id: null, plan_name: null, modules: null });
    sql(`INSERT INTO platform_plans (id, name, monthly_price, sort_order, active) VALUES ('sob-medida', 'Sob medida', 10, 9, false) ON CONFLICT DO NOTHING`);
    subscribe(A, 'sob-medida');
    const a = await planOf(A);
    expect(a).toMatchObject({ plan_id: 'sob-medida', modules: null });
    // Plano que não está à venda não aparece em "Conheça os outros planos".
    expect(a.plans.map((p) => p.id)).toEqual(PLANS.map((p) => p.id));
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

  it('o servidor pergunta os módulos de uma loja, mas não muda a lista', async () => {
    const server = { role: 'service_role' };
    const res = await call(server, 'POST', 'rpc/tchefood_tenant_modules', { p_tenant: B });
    expect(res.ok).toBe(true);
    expect(JSON.parse(await res.text())).toEqual([...modulesOfPlan('rede-eventos')].sort());
    expect((await call(server, 'POST', 'platform_plan_modules', { plan_id: 'bistro', module: 'kds' })).ok).toBe(false);
  });
});

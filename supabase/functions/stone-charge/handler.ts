/**
 * O tratamento das chamadas da Edge Function stone-charge (contrato no topo de index.ts), sem Deno e sem supabase-js:
 * index.ts só liga o Deno.serve às dependências de verdade, e os testes chamam este mesmo código com o banco de verdade
 * (cliente do chamador com RLS, service role) e um Pagar.me falso.
 */
import type { PaymentTerminalProvider } from '../../../server/shared/paymentTerminal.ts';
import { tenantHasModule } from '../../../server/shared/storePlan.ts';
import { ChargeInputError, ChargeRefusedError, cancelCharge, pollCharge, reconcileCharge, startCharge, validKey, validateCancel, validateReconcile, type ChargeContext, type CreateInput, type TerminalRecord } from './charge.ts';
import { supabaseStoneStore, type SupabaseLike } from './repository.ts';

export interface StoneChargeDeps {
  /** Cliente com o JWT do chamador: só enxerga o que o RLS deixa (a loja dele). */
  callerDb(authHeader: string): SupabaseLike;
  /** Service role: só usado filtrado pela loja já provada pelo cliente do chamador. */
  adminDb(): SupabaseLike;
  provider(secretKey: string): PaymentTerminalProvider;
  /** Relógio local (ms), só para os testes dos prazos de espera. */
  nowMs?: () => number;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function handleStoneCharge(req: Request, deps: StoneChargeDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method', message: 'Use POST.' }, 405);
  const authHeader = req.headers.get('Authorization') ?? '';
  if (!/^Bearer\s+\S+$/.test(authHeader)) return json({ error: 'auth', message: 'Sessão ausente.' }, 401);

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body');
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: 'json', message: 'JSON inválido.' }, 400);
  }
  const action = body.action;
  if (action !== 'create' && action !== 'status' && action !== 'cancel' && action !== 'reconcile') return json({ error: 'action', message: 'Ação inválida.' }, 400);
  if (!validKey(body.idempotency_key)) return json({ error: 'invalid_key', message: 'Chave da cobrança inválida.' }, 400);
  const key = body.idempotency_key;

  const reject = (error: unknown): Response | null => {
    if (error instanceof ChargeInputError) return json({ error: error.code, message: error.message }, error.httpStatus);
    // Recusa definitiva do banco (operador inativo, de outra loja, estado que não permite): não é falha de resultado desconhecido.
    if (error instanceof ChargeRefusedError) return json({ error: error.code, message: error.message }, error.code === 'invalid_staff' ? 403 : 409);
    return null;
  };
  if (action === 'cancel') {
    try { validateCancel(body as { reason: unknown }); } catch (error) { const r = reject(error); if (r) return r; throw error; }
  }
  if (action === 'reconcile') {
    try { validateReconcile(body as { idempotency_key: unknown }); } catch (error) { const r = reject(error); if (r) return r; throw error; }
  }

  const asCaller = deps.callerDb(authHeader);

  // 1) Prova de loja pelo RLS.
  let tenantId: string;
  let terminal: TerminalRecord | null = null;
  if (action === 'create') {
    if (typeof body.terminal_id !== 'string' || !UUID.test(body.terminal_id)) return json({ error: 'invalid_terminal', message: 'Maquininha inválida.' }, 400);
    const { data, error } = await asCaller.from('pos_terminals').select('id, tenant_id, serial_number, acquirer, online').eq('id', body.terminal_id).maybeSingle();
    if (error) return json({ error: 'auth', message: 'Não foi possível validar a sessão.' }, 401);
    if (!data) return json({ error: 'not_found', message: 'Maquininha não encontrada nesta loja.' }, 404);
    terminal = data as TerminalRecord;
    tenantId = terminal.tenant_id;
  } else {
    const { data, error } = await asCaller.from('stone_charges').select('tenant_id').eq('idempotency_key', key).maybeSingle();
    if (error) return json({ error: 'auth', message: 'Não foi possível validar a sessão.' }, 401);
    if (!data) return json({ error: 'not_found', message: 'Cobrança não encontrada nesta loja.' }, 404);
    tenantId = data.tenant_id;
  }

  // 2) Daqui em diante, service role filtrado pela loja provada acima.
  const admin = deps.adminDb();
  const secret = await admin.from('payment_provider_secrets').select('access_token').eq('tenant_id', tenantId).eq('provider', 'stone_connect').maybeSingle();
  if (secret.error) return json({ error: 'internal', message: 'Falha ao ler a configuração da Stone.' }, 500);
  const secretKey = secret.data?.access_token as string | undefined;
  if (!secretKey) return json({ error: 'not_configured', message: 'Stone sem Secret Key nesta loja.' }, 412);

  try {
    const ctx: ChargeContext = { store: supabaseStoneStore(admin, tenantId), provider: deps.provider(secretKey), nowMs: deps.nowMs, planHasTerminal: () => tenantHasModule(admin, tenantId, 'tef') };
    if (action === 'create') return json(await startCharge(ctx, terminal!, body as unknown as CreateInput), 200);
    if (action === 'reconcile') return json(await reconcileCharge(ctx, body as { idempotency_key: unknown }), 200);
    const row = await ctx.store.findByKey(key);
    if (!row) return json({ error: 'not_found', message: 'Cobrança não encontrada nesta loja.' }, 404);
    if (action === 'cancel') return json(await cancelCharge(ctx, row, body as { reason: unknown; staff_id?: unknown; order_id?: unknown; amount_cents?: unknown; method?: unknown }), 200);
    return json(await pollCharge(ctx, row), 200);
  } catch (error) {
    const r = reject(error);
    if (r) return r;
    console.error('[stone-charge]', error instanceof Error ? error.message : error);
    // Falha interna: a cobrança pode ter ido à maquininha. O aparelho consulta de novo antes de qualquer outra.
    return json({ error: 'internal', message: 'Falha interna. Consulte a cobrança de novo antes de cobrar outra vez.' }, 500);
  }
}

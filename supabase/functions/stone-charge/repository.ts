/**
 * stone_charges pela service role, sempre filtrado pelo tenant já provado pelo RLS em handler.ts.
 */
import { ChargeRefusedError, type StoneChargePatch, type StoneChargeRow, type StoneChargeStatus, type StoneChargeStore, type UpdateOptions } from './charge.ts';

// O query builder do supabase-js é encadeável e muito tipado; aqui basta o contrato mínimo.
// deno-lint-ignore no-explicit-any
type Query = any;
export interface SupabaseLike {
  from(table: string): Query;
  rpc(fn: string, args: Record<string, unknown>): Promise<{ data: Query; error: { message: string; code?: string; details?: string } | null }>;
}

export const STONE_COLUMNS =
  'id, tenant_id, idempotency_key, order_id, terminal_id, external_terminal_id, method, amount_cents, status, external_order_id, external_charge_id, nsu, authorization_code, card_brand, paid_amount_cents, raw_status, raw_status_detail, created_by, dispatched_at, cancel_reason, cancel_requested_by, cancel_requested_at, closed_at, created_at';

/** Estados de que uma cobrança não sai mais (o banco também recusa, gatilho tchefood_stone_charge_guard). */
const FINAL_LIST = '(approved,rejected,cancelled,refunded)';

/** Códigos das funções de db/schema_stone_connect.sql. */
const REFUSALS: Record<string, ChargeRefusedError['code']> = {
  TF001: 'order_not_found', TF002: 'order_closed', TF004: 'invalid_staff', TF005: 'not_found', TF006: 'invalid_reason', TF007: 'not_applicable', TF009: 'key_in_use', TF010: 'terminal_inactive', TF011: 'claim_active', TF015: 'mismatch',
};

function refusal(error: { message: string; code?: string; details?: string } | null): ChargeRefusedError | null {
  let code = error?.code ? REFUSALS[error.code] : undefined;
  // TF010 vale para duas recusas: sem a reserva que cobre a cobrança (claim_required) e maquininha desativada (terminal_inactive).
  if (error?.code === 'TF010') code = /terminal_inactive/.test(error.details ?? '') || /desativada/.test(error.message) ? 'terminal_inactive' : 'claim_required';
  return code ? new ChargeRefusedError(code, (error?.message ?? '').replace(/^TCHEFOOD_(COBRANCA|PAGAMENTO):\s*/, '')) : null;
}

function check(result: { data: Query; error: { message: string; code?: string } | null }, what: string): Query {
  if (result.error) throw new Error(`Falha ao ${what}: ${result.error.message}`);
  return result.data;
}

/** BIGINT pode chegar como texto; a cobrança trabalha com número inteiro. */
function normalize(row: Record<string, unknown> | null): StoneChargeRow | null {
  if (!row) return null;
  const int = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return { ...(row as unknown as StoneChargeRow), amount_cents: Number(row.amount_cents), paid_amount_cents: int(row.paid_amount_cents) };
}

export function supabaseStoneStore(db: SupabaseLike, tenantId: string): StoneChargeStore {
  return {
    async findByKey(idempotencyKey: string): Promise<StoneChargeRow | null> {
      return normalize(check(
        await db.from('stone_charges').select(STONE_COLUMNS).eq('tenant_id', tenantId).eq('idempotency_key', idempotencyKey).maybeSingle(),
        'ler a cobrança',
      ));
    },
    async open(input): Promise<StoneChargeRow> {
      // O banco confere operador, reserva aberta da chave (conta, forma e valor vêm dela), maquininha Stone da loja e ativa.
      const res = await db.rpc('tchefood_open_stone_charge', { p_tenant: tenantId, p_key: input.idempotency_key, p_terminal: input.terminal_id, p_staff: input.staff_id });
      const refused = refusal(res.error);
      if (refused) throw refused;
      check(res, 'gravar a cobrança');
      const inserted = await this.findByKey(input.idempotency_key);
      if (!inserted) throw new Error('Falha ao gravar a cobrança.');
      return inserted;
    },
    async refuse(input): Promise<StoneChargeRow> {
      const res = await db.rpc('tchefood_refuse_stone_charge', {
        p_tenant: tenantId, p_key: input.idempotency_key, p_terminal: input.terminal_id, p_staff: input.staff_id, p_order: input.order_id, p_method: input.method, p_amount: input.amount_cents,
      });
      const refused = refusal(res.error);
      if (refused) throw refused;
      check(res, 'gravar a recusa');
      const row = await this.findByKey(input.idempotency_key);
      if (!row) throw new Error('Falha ao gravar a recusa.');
      return row;
    },
    async beginDispatch(row: StoneChargeRow): Promise<boolean> {
      const res = await db.rpc('tchefood_begin_stone_dispatch', { p_tenant: tenantId, p_id: row.id });
      const refused = refusal(res.error);
      if (refused) throw refused;
      // Só TRUE libera o envio; qualquer outra resposta é "não mande".
      return check(res, 'marcar o envio') === true;
    },
    async update(row: StoneChargeRow, patch: StoneChargePatch, opts?: UpdateOptions): Promise<StoneChargeRow> {
      // Só grava se ninguém mudou o estado desde a leitura (UPDATE ... WHERE status = lido é atômico).
      let query = db
        .from('stone_charges')
        .update(patch)
        .eq('id', row.id)
        .eq('tenant_id', tenantId)
        .eq('status', row.status)
        .not('status', 'in', FINAL_LIST);
      if (opts?.noCancelRequest) query = query.is('cancel_requested_at', null);
      if (opts?.noClosed) query = query.is('closed_at', null);
      if (opts && opts.ifDetail !== undefined) query = opts.ifDetail === null ? query.is('raw_status_detail', null) : query.eq('raw_status_detail', opts.ifDetail);
      // O fechamento visto grava UMA vez (o primeiro vale): duas consultas ao mesmo tempo não se atropelam; a que perde relê.
      if (patch.closed_at !== undefined) query = query.is('closed_at', null);
      const updated = normalize(check(
        await query
          .select(STONE_COLUMNS)
          .maybeSingle(),
        'atualizar a cobrança',
      ));
      if (updated) return updated;
      // Outra consulta passou na frente: vale o que está gravado.
      const current = await this.findByKey(row.idempotency_key);
      if (!current) throw new Error('Cobrança não encontrada para atualizar.');
      return current;
    },
    async requestCancel(row, reason, staffId, waitMs): Promise<StoneChargeRow | null> {
      const res = await db.rpc('tchefood_request_stone_cancel', { p_tenant: tenantId, p_id: row.id, p_reason: reason, p_staff: staffId, p_wait_ms: waitMs });
      const refused = refusal(res.error);
      if (refused) throw refused;
      const data = check(res, 'registrar o encerramento');
      if (data === null || data === undefined) return null; // ainda é cedo
      const current = await this.findByKey(row.idempotency_key);
      if (!current) throw new Error('Cobrança não encontrada para encerrar.');
      return current;
    },
    async resolve(row: StoneChargeRow, to: StoneChargeStatus, patch: StoneChargePatch, audit): Promise<{ authorized: boolean; row: StoneChargeRow | null }> {
      const res = await db.rpc('tchefood_resolve_stone_charge', {
        p_tenant: tenantId, p_id: row.id, p_to: to, p_patch: patch, p_staff: audit.staff, p_manager_pin: audit.manager_pin, p_reason: audit.reason, p_evidence: audit.evidence,
      });
      const refused = refusal(res.error);
      if (refused) throw refused;
      const data = check(res, 'conferir a cobrança') as { authorized?: boolean } | null;
      if (!data || data.authorized !== true) return { authorized: false, row: null };
      return { authorized: true, row: await this.findByKey(row.idempotency_key) };
    },
  };
}

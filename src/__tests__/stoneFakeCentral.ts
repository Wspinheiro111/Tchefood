/**
 * Servidor SIMULADO da resolução central da Stone para os testes do app (auditoria #75, rodadas 13 e 14). Segue as regras
 * de db/schema_stone_retorno.sql que importam para o que o app FAZ com as respostas: versões que só sobem, liberação
 * recusada com retorno pendente (TF014), valor RETIDO sem prazo depois da liberação, retorno tardio coberto ou não,
 * resolução depois da liberação só com o estorno atestado para aquela operação e versão, e liberação manual de risco.
 * As regras de verdade são testadas no banco real (db/tests/stoneRetorno.pg.test.ts e src/__tests__/e2eFlows.pg.test.tsx).
 */
import type { RpcOutcome } from '../lib/payments/paymentClaim';

const AUDIT = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export class FakeStoneCentral {
  /** null = o servidor não tem a reserva. */
  status: 'open' | 'released' | 'consumed' | null = 'open';
  row: { native: string; seen: number; settled: number; after: boolean; covered: boolean } | null = null;
  /** Reserva liberada e o valor continua reservado na conta (sem prazo). */
  retained = false;
  /** Versões com estorno atestado pelo gerente (STONE_REFUND_ATTESTED), por operação nativa: "r9@4". */
  attested: string[] = [];
  /** Liberações manuais de risco aceitas: "r9@4". */
  risked: string[] = [];
  /** PIN de gerente que o servidor aceita. */
  pin = '8642';
  /** O saldo da conta ainda está livre (nenhum outro pagamento o ocupou). */
  free = true;
  /** Sem resposta do servidor. */
  offline = false;
  /** Recusa fixa do relato (SQLSTATE), no lugar da regra. */
  refuse: string | null = null;
  /** Tudo o que chegou, na ordem: "start r9", "report 4/4", "release", "release recusada TF014", "refund r9@4", "risk r9@4". */
  log: string[] = [];
  tokens: string[] = [];
  /** Relógio do servidor (ms) e a hora da última autorização de início dada (rodada 16: start_authorized_at). */
  nowMs = 0;
  startedAt: number | null = null;
  static readonly START_HOLD_MS = 60_000;

  /** A autorização de início ainda pode abrir a maquininha: o valor não sai da retenção (TF007 start_in_transit). */
  private startInTransit(): boolean {
    return this.startedAt !== null && this.nowMs < this.startedAt + FakeStoneCentral.START_HOLD_MS;
  }

  /** O saldo da conta está reservado por esta cobrança agora (o que o aparelho B encontra ao tentar cobrar). */
  reserved(): boolean {
    if (this.status === 'open') return true;
    return this.status === 'released' && this.retained;
  }

  /** A liberação da reserva (por segredo ou pelo gerente), com a regra do gatilho. */
  release(): { ok: true } | { ok: false; code: 'TF014' } {
    if (this.status === 'open' && this.row && this.row.seen > this.row.settled) {
      this.log.push('release recusada TF014');
      return { ok: false, code: 'TF014' };
    }
    this.log.push('release');
    if (this.status === 'open') {
      this.status = 'released';
      if (this.row) this.retained = true;
    }
    return { ok: true };
  }

  private isAttested(native: string, rev: number): boolean {
    return this.attested.some((a) => a.startsWith(`${native}@`) && Number(a.split('@')[1]) >= rev);
  }

  /** tchefood_authorize_stone_start: só com a reserva ABERTA; grava a operação nativa. */
  start(body: Record<string, unknown>): RpcOutcome {
    const native = String(body.p_native_id);
    this.log.push(`start ${native}`);
    this.tokens.push(String(body.p_release_token));
    if (this.offline) return { kind: 'offline' };
    if (this.refuse) return { kind: 'refused', code: this.refuse, message: 'recusado' };
    if (this.status === null) return { kind: 'refused', code: 'TF005', message: 'não encontrada' };
    if (this.status !== 'open') return { kind: 'refused', code: 'TF007', message: 'não está aberta', details: `claim_${this.status}` };
    if (this.row && this.row.native !== native) return { kind: 'refused', code: 'TF006', message: 'outra operação', details: 'native_id_mismatch' };
    this.row ??= { native, seen: 0, settled: 0, after: false, covered: false };
    this.startedAt = this.nowMs;
    const out = { idempotency_key: body.p_key, claim_status: 'open', native_id: native, started: true };
    return { kind: 'ok', body: out, text: JSON.stringify(out) };
  }

  /** tchefood_report_stone_native. */
  rpc(body: Record<string, unknown>): RpcOutcome {
    const seenIn = Number(body.p_seen_rev);
    const settledIn = Number(body.p_settled_rev);
    this.log.push(`report ${seenIn}/${settledIn}`);
    this.tokens.push(String(body.p_release_token));
    if (this.offline) return { kind: 'offline' };
    if (this.refuse) return { kind: 'refused', code: this.refuse, message: 'recusado' };
    if (this.status === null) return { kind: 'refused', code: 'TF005', message: 'não encontrada' };
    const old = this.row ?? { native: String(body.p_native_id), seen: 0, settled: 0, after: false, covered: false };
    if (old.native !== body.p_native_id) return { kind: 'refused', code: 'TF006', message: 'outra operação', details: 'native_id_mismatch' };
    const seen = Math.max(old.seen, seenIn);
    const settled = Math.max(old.settled, settledIn);
    const wasPending = old.seen > old.settled;
    let { after, covered } = old;
    if (this.status === 'released') {
      if (settled > old.settled && seen <= settled && (wasPending || seen > old.seen) && !this.isAttested(old.native, settled)) {
        return { kind: 'refused', code: 'TF007', message: 'estorno', details: `refund_required rev=${settled}` };
      }
      if (seen > settled) {
        if (this.retained) covered = true;
        else {
          covered = this.free;
          if (covered) this.retained = true;
        }
        after = true;
      } else if (this.retained && this.isAttested(old.native, seen)) {
        this.retained = false;
      }
    }
    this.row = { native: old.native, seen, settled, after, covered };
    const out = { idempotency_key: body.p_key, claim_status: this.status, seen_rev: seen, settled_rev: settled, pending: seen > settled, retained: this.retained, after_release: after, covered };
    return { kind: 'ok', body: out, text: JSON.stringify(out) };
  }

  /** tchefood_authorize_stone_refund: PIN, reserva liberada, operação e versão conferidas. */
  refund(body: Record<string, unknown>): RpcOutcome {
    const native = String(body.p_native_id);
    const rev = Number(body.p_rev);
    this.log.push(`refund ${native}@${rev}`);
    if (this.offline) return { kind: 'offline' };
    if (this.status === null) return { kind: 'refused', code: 'TF005', message: 'não encontrada' };
    if (this.status !== 'released') return { kind: 'refused', code: 'TF007', message: 'não liberada', details: this.status === 'open' ? 'claim_open' : 'claim_consumed' };
    if (body.p_manager_pin !== this.pin) return { kind: 'ok', body: null, text: 'null' };
    if (this.row && this.row.native !== native) return { kind: 'refused', code: 'TF006', message: 'outra operação', details: 'native_id_mismatch' };
    if (this.row && rev < this.row.seen) return { kind: 'refused', code: 'TF007', message: 'versão antiga', details: `stale_revision seen_rev=${this.row.seen}` };
    if (this.row && this.retained && this.row.seen <= this.row.settled && this.startInTransit()) return { kind: 'refused', code: 'TF007', message: 'autorizada há menos de 1 minuto', details: 'start_in_transit' };
    const tag = `${native}@${rev}`;
    if (!this.attested.includes(tag)) this.attested.push(tag);
    if (this.row && this.retained && this.row.seen <= this.row.settled) this.retained = false;
    const id = AUDIT(100 + this.attested.indexOf(tag));
    return { kind: 'ok', body: null, text: JSON.stringify(id) };
  }

  /** tchefood_release_stone_risk: o gerente conferiu o extrato; só valor retido, sem retorno pendente, na versão conhecida. */
  risk(body: Record<string, unknown>): RpcOutcome {
    const native = String(body.p_native_id);
    const rev = Number(body.p_rev);
    this.log.push(`risk ${native}@${rev}`);
    if (this.offline) return { kind: 'offline' };
    if (this.status === null) return { kind: 'refused', code: 'TF005', message: 'não encontrada' };
    if (!this.row) return { kind: 'refused', code: 'TF007', message: 'sem operação nativa', details: 'not_stone_native' };
    if (this.status !== 'released') return { kind: 'refused', code: 'TF007', message: 'não liberada', details: this.status === 'open' ? 'claim_open' : 'claim_consumed' };
    if (this.row.seen > this.row.settled) return { kind: 'refused', code: 'TF014', message: 'retorno pendente', details: 'stone_return_pending' };
    if (rev !== this.row.seen) return { kind: 'refused', code: 'TF007', message: 'versão', details: `stale_revision seen_rev=${this.row.seen}` };
    if (this.retained && this.startInTransit()) {
      this.log.push('risk recusada start_in_transit');
      return { kind: 'refused', code: 'TF007', message: 'autorizada há menos de 1 minuto', details: 'start_in_transit' };
    }
    if (body.p_manager_pin !== this.pin) return { kind: 'ok', body: null, text: 'null' };
    const tag = `${native}@${rev}`;
    if (!this.retained && !this.risked.includes(tag)) return { kind: 'refused', code: 'TF007', message: 'nada retido', details: 'not_retained' };
    if (!this.risked.includes(tag)) this.risked.push(tag);
    this.retained = false;
    return { kind: 'ok', body: null, text: JSON.stringify(AUDIT(200 + this.risked.indexOf(tag))) };
  }
}

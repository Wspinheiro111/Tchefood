/**
 * Servidor SIMULADO da resolução central da Stone para os testes do app (auditoria #75, rodada 13). Segue as regras de
 * db/schema_stone_retorno.sql que importam para o que o app FAZ com as respostas: versões que só sobem, liberação
 * recusada com retorno pendente (TF014), saldo protegido depois da liberação, retorno tardio coberto ou não, e
 * resolução depois da liberação só com o estorno atestado. As regras de verdade são testadas no banco real
 * (db/tests/stoneRetorno.pg.test.ts e src/__tests__/e2eFlows.pg.test.tsx).
 */
import type { RpcOutcome } from '../lib/payments/paymentClaim';

export class FakeStoneCentral {
  /** null = o servidor não tem a reserva. */
  status: 'open' | 'released' | 'consumed' | null = 'open';
  row: { native: string; seen: number; settled: number; after: boolean; covered: boolean } | null = null;
  /** O saldo continua protegido pela reserva liberada (protect_until no futuro). */
  protected = false;
  /** Existe o registro do estorno atestado pelo gerente (CLAIM_RELEASED_REFUNDED). */
  refunded = false;
  /** O saldo da conta ainda está livre (nenhum outro pagamento o ocupou). */
  free = true;
  /** Sem resposta do servidor. */
  offline = false;
  /** Recusa fixa do relato (SQLSTATE), no lugar da regra. */
  refuse: string | null = null;
  /** Tudo o que chegou, na ordem: "report 4/4", "confirm 4/4", "release", "release recusada TF014". */
  log: string[] = [];
  tokens: string[] = [];

  /** O saldo da conta está reservado por esta cobrança agora (o que o aparelho B encontra ao tentar cobrar). */
  reserved(): boolean {
    if (this.status === 'open') return true;
    if (this.status !== 'released' || !this.row) return false;
    return this.protected || (this.row.after && this.row.covered && this.row.seen > this.row.settled);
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
      if (this.row) this.protected = true;
    }
    return { ok: true };
  }

  /** tchefood_report_stone_native. */
  rpc(body: Record<string, unknown>): RpcOutcome {
    const seenIn = Number(body.p_seen_rev);
    const settledIn = Number(body.p_settled_rev);
    const confirm = body.p_confirm === true;
    this.log.push(`${confirm ? 'confirm' : 'report'} ${seenIn}/${settledIn}`);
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
      if (settled > old.settled && seen <= settled && (wasPending || seen > old.seen) && !this.refunded) {
        return { kind: 'refused', code: 'TF007', message: 'estorno', details: 'refund_required' };
      }
      if (seen > settled) {
        if (!(wasPending && after && covered)) covered = this.protected || this.free;
        after = true;
      } else if (confirm) {
        this.protected = false;
      }
    }
    this.row = { native: old.native, seen, settled, after, covered };
    const out = { idempotency_key: body.p_key, claim_status: this.status, seen_rev: seen, settled_rev: settled, pending: seen > settled, protected: this.protected, after_release: after, covered };
    return { kind: 'ok', body: out, text: JSON.stringify(out) };
  }
}

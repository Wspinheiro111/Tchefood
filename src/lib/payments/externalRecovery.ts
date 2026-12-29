/**
 * Maquininha separada: a trava é gravada antes de cobrar e só sai com o pagamento gravado no aparelho. Se o app fecha entre
 * as duas coisas, o pagamento está na conta e a trava sobra: ela sai aqui, sem PIN, porque não há mais nada a conferir.
 */
import { awaitPersisted, useTcheStore } from '../../store/useTcheStore';
import { allReviewHolds, clearReviewHold, reviewHoldKey, type ReviewHold } from './reviewHolds';

export const ALREADY_REGISTERED = 'O pagamento desta cobrança já está registrado na conta: não libere nem cobre de novo.';

/** O pagamento desta cobrança (mesma chave) já está neste aparelho? Trava de estorno não conta: o servidor recusou o pagamento. */
export function externalHoldRegistered(hold: ReviewHold): boolean {
  if (hold.acquirer !== 'EXTERNAL' || !hold.idempotency_key || hold.code === 'CLAIM_RELEASED' || hold.code === 'PAYMENT_REJECTED') return false;
  return useTcheStore.getState().payments.some(
    (p) => p.idempotency_key === hold.idempotency_key && p.order_id === hold.order_id && p.acquirer === 'EXTERNAL' && (p.status === 'APPROVED' || p.status === 'REFUNDED'),
  );
}

/** Tira as travas cujo pagamento já está gravado. Devolve quantas saíram; sem a gravação confirmada, nenhuma sai. */
export async function settleRegisteredExternalHolds(): Promise<number> {
  if (!allReviewHolds().some(externalHoldRegistered) || !(await awaitPersisted())) return 0;
  // Relidas depois da espera: a trava pode ter mudado nesse meio tempo.
  return allReviewHolds().filter((h) => externalHoldRegistered(h) && clearReviewHold(h.order_id, reviewHoldKey(h))).length;
}

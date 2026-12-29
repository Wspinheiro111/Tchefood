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

/**
 * Tira as travas cujo pagamento já está gravado. Devolve quantas saíram; sem a gravação confirmada, nenhuma sai.
 * A confirmação vale para o estado de quando ela começou: um pagamento que entra durante a espera pode ainda não estar no
 * disco. Por isso só saem as travas já registradas ANTES dela; as outras saem na próxima rodada (GPT, rodada 3 do PR #99).
 */
export async function settleRegisteredExternalHolds(): Promise<number> {
  const before = new Set(allReviewHolds().filter(externalHoldRegistered).map(reviewHoldKey));
  if (before.size === 0 || !(await awaitPersisted())) return 0;
  // Relidas depois da espera: a trava pode ter mudado nesse meio tempo.
  return allReviewHolds().filter((h) => before.has(reviewHoldKey(h)) && externalHoldRegistered(h) && clearReviewHold(h.order_id, reviewHoldKey(h))).length;
}

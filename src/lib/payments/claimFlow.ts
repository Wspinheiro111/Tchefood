/**
 * A reserva de um pagamento do começo ao fim, para as telas que recebem (caixa da mesa, ficha rápida,
 * retirada). Aparelho sem nuvem: não faz nada. Ligado à nuvem:
 *   1. gera o segredo da reserva e grava neste aparelho (chave + segredo) ANTES de chamar o servidor;
 *      reserva no servidor (claimPayment); sem resposta, tenta de novo com a MESMA chave e o MESMO segredo;
 *      ainda sem resposta, libera com o segredo (a reserva pode ter sido criada) e não recebe;
 *   2. batimento a cada 20 s enquanto a cobrança roda (no máximo PENDING_CHARGE_TTL_MS);
 *   3. antes de registrar uma aprovação (beforeRegister): adquirente igual à reservada e reserva ainda viva
 *      no servidor; senão, a tela não registra e trava a conta para conferência;
 *   4. fim conhecido (settle): o registro local passa a 'settled' e o laço de sincronização mantém a reserva
 *      viva até o servidor consumi-la (claimSupervisor);
 *   5. nada cobrado (recusa, dinheiro não registrado): libera com novas tentativas; se não der, fica pendente
 *      e aparece na lista de reservas presas;
 *   6. saída sem fim conhecido (erro inesperado): o registro local fica, e a reserva aparece na lista com o
 *      aviso de que foi este aparelho.
 */
import { PENDING_CHARGE_TTL_MS, useTcheStore } from '../../store/useTcheStore';
import type { ActionResult, AuditLog } from '../../types';
import { uuid } from '../ids';
import { beginLocalClaim, detachLocalClaim, endLocalClaim, forgetUnsavedClaim, generateReleaseToken, localClaim, settleLocalClaim } from './claimLedger';
import {
  authorizeClaimRefunded, CLAIM_HEARTBEAT_MS, CLAIM_OFFLINE_ERROR, claimPayment, reclaimPayment, releaseClaimAfterNoCharge, releasePaymentClaim,
  requirePaymentClaim, touchPaymentClaim, type ClaimAcquirer, type ClaimDeps, type ClaimInput, type ClaimResult,
} from './paymentClaim';
import { reportStoneSettled, stoneCentralTarget } from './stoneCentral';
import { clearReviewHold, getReviewHoldByKey, reviewHoldKey, setReviewHold, type ReviewHold } from './reviewHolds';
import { stoneExaminedOf, stoneRefusalMessage } from './drivers';

export const CLAIM_RELEASED_DURING_CHARGE = 'A reserva foi liberada pelo gerente durante a cobrança: confira e estorne na maquininha';
export const CLAIM_RELEASED_BEFORE_PUSH = 'Reserva liberada pelo gerente antes do pagamento chegar ao servidor: confira e estorne';
export const CLAIM_UNCONFIRMED = 'Não foi possível confirmar a reserva com o servidor: a maquininha aprovou, mas o pagamento não foi registrado. Quando a conexão voltar, registre pelo comprovante.';
/** A reserva foi recusada com código depois da aprovação (não é falta de conexão: esperar não resolve). */
export const CLAIM_REFUSED_AFTER_APPROVAL =
  'O servidor recusou a reserva desta cobrança: a maquininha aprovou, mas o pagamento não foi registrado. Chame o gerente: ele confere na maquininha e registra pelo comprovante ou estorna.';
export const CLAIM_TOUCH_UNAVAILABLE = 'Sem conexão com o servidor para conferir a reserva: tente de novo.';

/** Prazo da reserva no servidor (lease): sem batimento confirmado por este tempo, a aprovação não é registrada sozinha. */
export const CLAIM_LEASE_MS = 90_000;

/** Códigos de trava criados pela reserva. CLAIM_RELEASED só sai com "Estornei na maquininha" (PIN de gerente). */
export type ClaimHoldCode = 'CLAIM_RELEASED' | 'CLAIM_UNCONFIRMED' | 'ACQUIRER_MISMATCH';

export type BeforeRegister = { ok: true } | { ok: false; code: ClaimHoldCode; reason: string };

export interface ClaimHandle {
  /** Fim conhecido com dinheiro ou cobrança feita / em revisão. */
  settle(): void;
  /** Nada foi recebido: libera a reserva. */
  noCharge(why: string): void;
  /** Chamar no finally: sem fim conhecido, o registro local fica. */
  leave(): void;
  /**
   * Antes de registrar uma aprovação da maquininha: a adquirente é a reservada e a reserva ainda é desta
   * cobrança? Sem batimento confirmado há 90 s (o prazo da reserva), também não registra.
   */
  beforeRegister(resultAcquirer: string): Promise<BeforeRegister>;
}

const NONE: ClaimHandle = { settle: () => undefined, noCharge: () => undefined, leave: () => undefined, beforeRegister: async () => ({ ok: true }) };

const ACQUIRER_NAME: Record<string, string> = { STONE: 'Stone', PAGBANK: 'PagBank', MERCADO_PAGO: 'Mercado Pago', CASH_DESK: 'Dinheiro', EXTERNAL: 'Maquininha separada' };

function mismatchReason(claimed: ClaimAcquirer, got: string): string {
  return `A maquininha respondeu como ${ACQUIRER_NAME[got] ?? got}, mas a reserva foi para ${ACQUIRER_NAME[claimed] ?? claimed}: confira a maquininha antes de registrar.`;
}

/** O registro da reserva (com o segredo) não pôde ser gravado no aparelho: nada é pedido nem cobrado. */
export const CLAIM_NOT_STORED =
  'Não foi possível gravar no aparelho (armazenamento cheio ou bloqueado): nada foi cobrado. Libere espaço no navegador ou saia da janela privada e tente de novo.';

export async function startPaymentClaim(
  required: boolean,
  input: Omit<ClaimInput, 'releaseToken'>,
  now: () => number = Date.now,
): Promise<{ ok: true; handle: ClaimHandle } | { ok: false; code?: string; error: string }> {
  if (!required) return { ok: true, handle: NONE };
  // O segredo vive só aqui e no registro local; nunca vai para a tela nem para log.
  const token = generateReleaseToken();
  // Sem o segredo gravado no aparelho, uma reserva criada no servidor não teria como ser liberada depois de uma
  // queda: não pede a reserva nem cobra.
  if (!beginLocalClaim(input.key, input.orderId, token, { method: input.method, acquirer: input.acquirer, amount_cents: Math.round(input.amount * 100) })) {
    forgetUnsavedClaim(input.key);
    return { ok: false, code: 'CLAIM_NOT_STORED', error: CLAIM_NOT_STORED };
  }
  const full: ClaimInput = { ...input, releaseToken: token };
  const attempt = async (): Promise<ClaimResult> => {
    try {
      return await claimPayment(full);
    } catch {
      return { ok: false, offline: true, error: CLAIM_OFFLINE_ERROR };
    }
  };
  let c = await attempt();
  // Sem resposta (ou resposta que não prova nada): o servidor pode ter criado a reserva. A mesma chave e o
  // mesmo segredo devolvem a mesma reserva.
  const unknown = (r: ClaimResult) => !r.ok && Boolean(r.offline || r.unknown);
  if (unknown(c)) c = await attempt();
  if (!c.ok) {
    // Resultado desconhecido: não recebe; libera com o segredo (TF005 só encerra depois de 3 leituras espaçadas
    // por 2 min; sem rede, fica pendente). Só a recusa com código do servidor (nada gravado) tira o registro.
    if (unknown(c)) void releaseClaimAfterNoCharge(input.key, input.orderId, 'Reserva sem resposta do servidor: nada foi recebido', token, undefined, { unknownClaim: true });
    else endLocalClaim(input.key);
    return { ok: false, ...(c.code ? { code: c.code } : {}), error: c.error };
  }

  const startedAt = now();
  let lastOkTouchAt = startedAt;
  let done = false;
  let released = false;
  const markReleased = () => {
    released = true;
    stop();
  };
  // Batimento: renova o prazo da reserva enquanto a cobrança roda (sem ele, o gerente poderia liberar a
  // reserva de uma cobrança em andamento). Para no fim, ou ao passar do prazo de uma cobrança pendente: aí o
  // gerente pode liberar depois de 5 min sem batimento.
  const timer: ReturnType<typeof setInterval> = setInterval(() => {
    if (now() - startedAt >= PENDING_CHARGE_TTL_MS) {
      stop();
      return;
    }
    void touchPaymentClaim(input.key, token).then((t) => {
      if (done) return;
      if (t.ok) lastOkTouchAt = now();
      if (t.ok && t.status === 'released') markReleased();
    });
  }, CLAIM_HEARTBEAT_MS);
  function stop() {
    clearInterval(timer);
  }
  return {
    ok: true,
    handle: {
      settle: () => {
        stop();
        if (done) return;
        done = true;
        // Fica com o segredo até o servidor consumir a reserva (claimSupervisor, pelo laço de sincronização).
        settleLocalClaim(input.key);
      },
      noCharge: (why) => {
        stop();
        if (done) return;
        done = true;
        void releaseClaimAfterNoCharge(input.key, input.orderId, why, token);
      },
      leave: () => {
        stop();
        if (!done) detachLocalClaim(input.key);
      },
      beforeRegister: async (resultAcquirer) => {
        if (resultAcquirer !== input.acquirer) return { ok: false, code: 'ACQUIRER_MISMATCH', reason: mismatchReason(input.acquirer, resultAcquirer) };
        if (released) return { ok: false, code: 'CLAIM_RELEASED', reason: CLAIM_RELEASED_DURING_CHARGE };
        const t = await touchPaymentClaim(input.key, token);
        if (t.ok && t.status === 'released') {
          markReleased();
          return { ok: false, code: 'CLAIM_RELEASED', reason: CLAIM_RELEASED_DURING_CHARGE };
        }
        if (t.ok) {
          lastOkTouchAt = now();
          return { ok: true };
        }
        // Recusa definitiva (com código) não ganha o prazo: TF005 = a reserva não existe mais no servidor
        // (como em checkHoldClaim); outro código (TF004 segredo errado, TF006…) não confirma a reserva.
        if (t.code === 'TF005') {
          markReleased();
          return { ok: false, code: 'CLAIM_RELEASED', reason: CLAIM_RELEASED_DURING_CHARGE };
        }
        if (t.code) return { ok: false, code: 'CLAIM_UNCONFIRMED', reason: CLAIM_REFUSED_AFTER_APPROVAL };
        // Sem resposta agora: dentro do prazo da reserva, o servidor ainda a segura; passou do prazo, não registra.
        if (now() - lastOkTouchAt >= CLAIM_LEASE_MS) return { ok: false, code: 'CLAIM_UNCONFIRMED', reason: CLAIM_UNCONFIRMED };
        return { ok: true };
      },
    },
  };
}

export type ReclaimOutcome = { ok: true; key: string } | { ok: false; error: string };

/**
 * ACQUIRER_MISMATCH: troca a reserva para a adquirente real antes de registrar pelo comprovante. A chave e o
 * segredo novos vão para o registro local (e a chave para a trava) ANTES da chamada; sem resposta, tenta de
 * novo com os mesmos; ainda sem resposta, ficam guardados para a próxima tentativa. Falha: a trava fica.
 */
export async function reclaimForHold(hold: ReviewHold, method: ClaimInput['method'], acquirer: ClaimAcquirer): Promise<ReclaimOutcome> {
  const oldKey = hold.idempotency_key;
  const oldToken = oldKey ? localClaim(oldKey)?.release_token : null;
  if (!oldKey || !oldToken) return { ok: false, error: 'Este aparelho não tem o código da reserva antiga: o gerente libera a reserva na lista e registra de novo.' };
  const newKey = hold.reclaim_key ?? uuid();
  const newToken = localClaim(newKey)?.release_token ?? generateReleaseToken();
  if (!beginLocalClaim(newKey, hold.order_id, newToken, { method, acquirer, amount_cents: Math.round(hold.amount * 100) })) {
    forgetUnsavedClaim(newKey);
    return { ok: false, error: CLAIM_NOT_STORED };
  }
  if (hold.reclaim_key !== newKey) setReviewHold({ ...hold, reclaim_key: newKey });
  const input = { oldKey, oldToken, newKey, newToken, method, acquirer, amount: hold.amount };
  let r = await reclaimPayment(input);
  const unknownOutcome = (x: ClaimResult) => !x.ok && Boolean(x.offline || x.unknown);
  if (unknownOutcome(r)) r = await reclaimPayment(input);
  if (r.ok) return { ok: true, key: newKey };
  // Sem resposta, ou recusa (TF009…) em que a reserva nova pode existir no servidor: chave e segredo ficam para a
  // próxima tentativa (mesma troca, idempotente). Só sai quando o servidor diz que a chave nova não existe.
  detachLocalClaim(newKey);
  if (!unknownOutcome(r)) {
    const t = await touchPaymentClaim(newKey, newToken);
    if (!t.ok && t.code === 'TF005') {
      endLocalClaim(newKey);
      const { reclaim_key: _drop, ...rest } = getReviewHoldByKey(reviewHoldKey(hold)) ?? hold;
      void _drop;
      setReviewHold(rest);
    }
  }
  return { ok: false, error: r.error };
}

/** Depois de registrar com a chave nova: a reserva nova segue no laço até o servidor consumir; a antiga sai. */
export function finishReclaim(oldKey: string | undefined, newKey: string): void {
  settleLocalClaim(newKey);
  if (oldKey) endLocalClaim(oldKey);
}

export type HoldClaimCheck = { ok: true } | { ok: false; released: boolean; error: string };

/**
 * Antes de registrar pelo comprovante uma cobrança em conferência: a reserva desta chave ainda está no servidor?
 * Liberada → a trava vira CLAIM_RELEASED (estornar); sem resposta → não registra ("tente de novo").
 * Sem registro local da reserva (aparelho sem o segredo): segue, o servidor ainda confere ao gravar.
 */
export async function checkHoldClaim(key: string | null | undefined): Promise<HoldClaimCheck> {
  if (!key) return { ok: true };
  const token = localClaim(key)?.release_token;
  if (!token) return { ok: true };
  const t = await touchPaymentClaim(key, token);
  if (t.ok && t.status === 'released') return { ok: false, released: true, error: CLAIM_RELEASED_DURING_CHARGE };
  if (t.ok) return { ok: true };
  if (t.code === 'TF005') return { ok: false, released: true, error: CLAIM_RELEASED_DURING_CHARGE };
  return { ok: false, released: false, error: CLAIM_TOUCH_UNAVAILABLE };
}

export const REFUND_NEEDS_MANAGER_RELEASE =
  'Este aparelho não tem o código da reserva: o gerente libera a reserva na lista de reservas e confirma o estorno de novo.';

/**
 * "Estornei / devolvi" (CLAIM_RELEASED / PAYMENT_REJECTED). Ligado à nuvem: o servidor registra primeiro
 * (tchefood_authorize_claim_refunded); a trava só sai com o id que ele devolve. Sem resposta, PIN recusado ou
 * recusa: a trava fica. PAYMENT_REJECTED com a reserva ainda aberta (TF007): libera com o segredo deste
 * aparelho e tenta de novo; sem o segredo, o gerente libera pela lista de reservas.
 */
export async function confirmClaimRefunded(
  hold: ReviewHold,
  auth: { managerPin: string; reason: string },
  deps?: ClaimDeps,
): Promise<ActionResult<AuditLog>> {
  const store = useTcheStore.getState();
  const holdKey = reviewHoldKey(hold);
  // Stone nativa: a versão da pendência que o gerente viu nesta trava. Antes de o servidor registrar o estorno, a trava
  // tem de poder sair para essa versão (senão o servidor registraria e a trava ficaria).
  const examined = stoneExaminedOf(hold);
  if (!clearReviewHold(hold.order_id, holdKey, { authorized: true, examined, dryRun: true })) return { ok: false, error: stoneRefusalMessage() };
  if (!requirePaymentClaim(store)) return store.resolveRefundedClaimHold(hold.order_id, auth, holdKey, undefined, examined);
  const key = hold.idempotency_key;
  if (!key) return { ok: false, error: 'Trava sem a chave da reserva: o gerente confere pela lista de reservas.' };
  const paymentId = store.payments.find((p) => p.idempotency_key === key)?.id;
  const meta = { refund_kind: hold.refund === 'CASH' ? ('cash' as const) : ('card' as const), ...(paymentId ? { payment_local_id: paymentId } : {}) };
  // Stone nativa (rodada 14, P0-75-40): o estorno vai ligado à operação e à versão que o gerente conferiu nesta trava.
  const target = stoneCentralTarget(getReviewHoldByKey(holdKey) ?? hold);
  const native = target ? { id: examined?.ledger_id ?? target.nativeId, rev: examined ? Number(examined.ledger_rev) : target.rev } : null;
  // Sem operação nativa da Stone, a chamada é a de sempre (PagBank, Mercado Pago, Stone Connect, maquininha separada).
  const nativeArg: [{ id: string; rev: number }] | [] = native ? [native] : [];
  let r = await authorizeClaimRefunded(key, auth.managerPin, auth.reason, meta, deps, ...nativeArg);
  // TF007 claim_consumed (já virou pagamento) não passa por aqui: não libera nem tenta de novo, só avisa.
  // Stone nativa com a recusa já registrada nesta chave e aprovação contraditória depois (Codex em 6eb94b9): a tela manteve
  // a reserva ABERTA de propósito e a trava virou de estorno; a reserva sai aqui, pelo mesmo caminho.
  const declinedThenApproved = native !== null && hold.code === 'CLAIM_RELEASED' && store.payments.some((p) => p.idempotency_key === key && p.status === 'DECLINED');
  if (!r.ok && r.notReleased && (hold.code === 'PAYMENT_REJECTED' || declinedThenApproved)) {
    // A reserva ainda está aberta e vai ser liberada agora: antes, a pendência nativa da Stone (se houver) é ENCERRADA na
    // versão conferida. Pendência que só o gerente encerra: o PIN é conferido aqui antes (o servidor ainda não o aceitou).
    const plain = clearReviewHold(hold.order_id, holdKey, { authorized: false, examined, dryRun: true });
    if (!plain) {
      const pin = useTcheStore.getState().verifyManagerPin(auth, { orderId: hold.order_id, action: 'CLAIM_RELEASED_REFUNDED' });
      if (!pin.ok) return { ok: false, error: pin.error };
    }
    if (!clearReviewHold(hold.order_id, holdKey, { authorized: !plain, examined, prepareOnly: true })) return { ok: false, error: stoneRefusalMessage() };
    // O servidor fica sabendo da versão encerrada antes de liberar (liberada, o valor fica retido até o estorno desta versão).
    const reported = await reportStoneSettled(hold, deps);
    if (!reported.ok) return { ok: false, error: reported.error };
    const why = declinedThenApproved ? 'Recusa registrada e aprovação da Stone depois: estornado na maquininha' : 'Pagamento recusado pelo servidor: estornado ou devolvido ao cliente';
    const rel = await releasePaymentClaim(key, why, localClaim(key)?.release_token, deps);
    if (!rel.ok) return { ok: false, error: rel.noToken ? REFUND_NEEDS_MANAGER_RELEASE : rel.error };
    r = await authorizeClaimRefunded(key, auth.managerPin, auth.reason, meta, deps, ...nativeArg);
  }
  // O servidor não tem esta reserva (TF005): tira a trava só com o PIN e o motivo daqui (audit local marcado).
  if (!r.ok && r.notFound) {
    const local = useTcheStore.getState().resolveRefundedClaimHold(hold.order_id, auth, holdKey, { claimMissing: true }, examined);
    if (local.ok) endLocalClaim(key);
    return local;
  }
  if (!r.ok) return { ok: false, error: r.error };
  // O estorno desta versão está registrado no servidor. A versão da pendência é encerrada no livro e o servidor fica
  // sabendo ANTES de a trava sair: é isso que faz o valor deixar de ficar retido para os outros aparelhos. Sem a
  // confirmação a trava fica (o reenvio repete tudo sem gravar nada de novo).
  if (native) {
    if (!clearReviewHold(hold.order_id, holdKey, { authorized: true, examined, prepareOnly: true })) return { ok: false, error: stoneRefusalMessage() };
    const reported = await reportStoneSettled(hold, deps);
    if (!reported.ok) return { ok: false, error: reported.error };
  }
  const res = useTcheStore.getState().resolveRefundedClaimHold(hold.order_id, auth, holdKey, { auditId: r.auditId }, examined);
  if (res.ok) endLocalClaim(key);
  return res;
}

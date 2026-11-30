/**
 * Stone nativa: o que o livro da maquininha sabe de uma cobrança incerta passa a ser conhecido pelo servidor (auditoria
 * #75, rodada 13, P0-75-38). Protocolo, transições e invariantes: docs/integracoes/stone-resolucao-central.md; banco:
 * db/schema_stone_retorno.sql (tchefood_report_stone_native).
 *
 * O aparelho que cobrou (o único com o livro) relata, com o segredo da reserva:
 *  - a versão PENDENTE que a trava mostra (syncStoneCentral): com ela relatada, ninguém libera a reserva no servidor;
 *  - a versão ENCERRADA no livro, ANTES de pedir a liberação (reportStoneSettled): a liberação deixa o saldo protegido;
 *  - "reli o livro e nada mudou", depois de a trava sair (confirmStoneCentral): o saldo volta a ficar livre.
 * Retorno novo depois da liberação: a trava mostra a versão nova e syncStoneCentral a relata; o servidor volta a
 * reservar o valor (coberto) ou grava que o saldo já tinha sido usado (não coberto).
 *
 * O segredo fica guardado na própria trava (`central`): a liberação apaga o registro local da reserva, e o relato do
 * retorno tardio precisa dele depois. Trava que já saiu: reviewHolds guarda o relato dela. Reserva que terminou sem
 * trava (recusa comum): claimLedger guarda o segredo (endedClaimToken).
 */
import { useTcheStore } from '../../store/useTcheStore';
import { endedClaimToken, localClaim } from './claimLedger';
import { callRpc, defaultClaimDeps, requirePaymentClaim, CLAIM_OFFLINE_ERROR, type ClaimDeps } from './paymentClaim';
import { allReviewHolds, getReviewHoldByKey, reviewHoldKey, setReviewHold, type ReviewHold } from './reviewHolds';
import { stoneVersionOf } from './stoneHoldRelease';

/** A reserva já tinha sido liberada, a Stone mandou outro retorno e o saldo da conta já foi usado por outro pagamento. */
export const STONE_RETURN_NOT_COVERED =
  'A maquininha Stone enviou outro retorno desta cobrança depois de a reserva ser liberada, e o saldo da conta já foi usado por outro pagamento. Confira no extrato da Stone AGORA e estorne na maquininha se foi cobrado.';
/** A reserva já tinha sido liberada e a Stone mandou outro retorno: o valor voltou a ficar reservado no servidor. */
export const STONE_RETURN_COVERED =
  'A reserva foi liberada e a maquininha Stone enviou outro retorno desta cobrança: o valor voltou a ficar reservado nesta conta. Confira no extrato da Stone e estorne na maquininha se foi cobrado.';
/** O servidor já sabe de um retorno mais novo desta cobrança que ainda não foi resolvido aqui. */
export const STONE_CENTRAL_PENDING = 'A maquininha Stone enviou outro retorno desta cobrança: confira a versão atual da pendência antes de liberar.';
export const STONE_CENTRAL_UNAVAILABLE = 'O servidor não confirmou o registro da pendência da Stone. Nada foi liberado; tente de novo com conexão.';
export const STONE_CENTRAL_REFUND_REQUIRED = 'O servidor só encerra este retorno da Stone com o estorno confirmado pelo gerente.';

export type StoneReport =
  | { ok: true; claimStatus: string; seen: number; settled: number; pending: boolean; protected: boolean; afterRelease: boolean; covered: boolean }
  /**
   * skip: o servidor não tem o que proteger com este relato (não há reserva com a chave, ou não é da Stone).
   * transient: sem resposta (ou resposta que não prova nada): tenta de novo. refundRequired: falta o estorno atestado.
   */
  | { ok: false; skip?: true; transient: boolean; refundRequired?: true; error: string };

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Uma chamada a tchefood_report_stone_native. Nunca lança. */
export async function reportStoneNative(
  key: string, token: string, nativeId: string, seen: number, settled: number, confirm: boolean, deps: ClaimDeps = defaultClaimDeps(),
): Promise<StoneReport> {
  try {
    const staff = await deps.staff().catch(() => null);
    if (!staff) return { ok: false, transient: true, error: 'Sem operador identificado para registrar a pendência da Stone.' };
    const cfg = await deps.config().catch(() => null);
    if (!cfg) return { ok: false, transient: true, error: CLAIM_OFFLINE_ERROR };
    const out = await callRpc(cfg, 'tchefood_report_stone_native', {
      p_key: key, p_staff: staff, p_release_token: token, p_native_id: nativeId, p_seen_rev: seen, p_settled_rev: settled, p_confirm: confirm,
    }, deps);
    if (out.kind === 'offline') return { ok: false, transient: true, error: CLAIM_OFFLINE_ERROR };
    if (out.kind === 'refused') {
      if (out.code === 'TF005') return { ok: false, skip: true, transient: false, error: 'O servidor não tem esta reserva.' };
      if (out.code === 'TF007' && (out.details ?? '').startsWith('refund_required')) return { ok: false, transient: false, refundRequired: true, error: STONE_CENTRAL_REFUND_REQUIRED };
      if (out.code === 'TF007') return { ok: false, skip: true, transient: false, error: 'A reserva não é de uma cobrança Stone.' };
      // Recusa sem SQLSTATE (HTML de portal, proxy) não prova nada.
      if (!out.code) return { ok: false, transient: true, error: STONE_CENTRAL_UNAVAILABLE };
      return { ok: false, transient: false, error: `O servidor recusou o registro da pendência da Stone (código ${out.code}).` };
    }
    const b = out.body;
    if (!b || b.idempotency_key !== key || typeof b.claim_status !== 'string' || !isCount(b.seen_rev) || !isCount(b.settled_rev)
      || typeof b.pending !== 'boolean' || typeof b.covered !== 'boolean') {
      return { ok: false, transient: true, error: STONE_CENTRAL_UNAVAILABLE };
    }
    return {
      ok: true, claimStatus: b.claim_status, seen: b.seen_rev, settled: b.settled_rev, pending: b.pending,
      protected: b.protected === true, afterRelease: b.after_release === true, covered: b.covered,
    };
  } catch {
    return { ok: false, transient: true, error: STONE_CENTRAL_UNAVAILABLE };
  }
}

interface CentralTarget { key: string; token: string; nativeId: string; rev: number }

/**
 * O que relatar desta trava: só trava da Stone com chave, versão do livro nativo e o segredo da reserva (guardado na
 * trava, ou ainda no registro local da reserva), em aparelho ligado à nuvem. null = não há o que relatar (Stone pela
 * nuvem, demonstração, aparelho sem o segredo).
 */
export function stoneCentralTarget(hold: ReviewHold): CentralTarget | null {
  if (hold.acquirer !== 'STONE' || !hold.idempotency_key) return null;
  const v = stoneVersionOf(hold);
  if (!v || !/^[1-9]\d{0,8}$/.test(v.ledger_rev) || !/^[A-Za-z0-9_.:-]{1,100}$/.test(v.ledger_id)) return null;
  if (!requirePaymentClaim(useTcheStore.getState())) return null;
  // Por último, o segredo da reserva que já terminou aqui (recusa comum liberada sem trava, e a aprovação veio depois).
  const token = hold.central?.token ?? localClaim(hold.idempotency_key)?.release_token ?? endedClaimToken(hold.idempotency_key);
  if (!token) return null;
  return { key: hold.idempotency_key, token, nativeId: v.ledger_id, rev: Number(v.ledger_rev) };
}

function remember(hold: ReviewHold, t: CentralTarget, patch: Partial<NonNullable<ReviewHold['central']>>): ReviewHold | null {
  const current = getReviewHoldByKey(reviewHoldKey(hold));
  if (!current) return null;
  return setReviewHold({ ...current, central: { token: t.token, native_id: t.nativeId, seen: 0, settled: 0, ...(current.central ?? {}), ...patch } });
}

/**
 * Passo que vem DEPOIS de o livro encerrar a versão da trava e ANTES de qualquer liberação no servidor (ou, na reserva já
 * liberada, depois de o servidor registrar o estorno): relata "vi e encerrei a versão N". Sem isso confirmado, quem
 * chama não libera nada e a trava fica. Trava sem o que relatar: segue como antes (ok).
 */
export async function reportStoneSettled(hold: ReviewHold, deps?: ClaimDeps): Promise<{ ok: true } | { ok: false; error: string }> {
  const current = getReviewHoldByKey(reviewHoldKey(hold)) ?? hold;
  const t = stoneCentralTarget(current);
  if (!t) return { ok: true };
  // O segredo vai para a trava antes da chamada: a liberação que vem a seguir apaga o registro local da reserva.
  remember(current, t, {});
  const r = await reportStoneNative(t.key, t.token, t.nativeId, t.rev, t.rev, false, deps);
  if (r.ok) {
    remember(current, t, { seen: r.seen, settled: r.settled });
    // O servidor já sabe de uma versão mais nova pendente (relatada pela recuperação): esta saída não vale mais.
    return r.pending ? { ok: false, error: STONE_CENTRAL_PENDING } : { ok: true };
  }
  if (r.skip) return { ok: true };
  return { ok: false, error: r.error };
}

/**
 * A trava saiu (o livro foi relido e nada mudou): tira a proteção do saldo no servidor. Melhor esforço: sem resposta, a
 * proteção acaba sozinha no prazo do servidor. `hold` é a trava como estava ANTES de sair (com o segredo).
 */
export async function confirmStoneCentral(hold: ReviewHold | null | undefined, deps?: ClaimDeps): Promise<void> {
  const c = hold?.central;
  if (!hold?.idempotency_key || !c || c.settled < 1 || c.settled < c.seen) return;
  // Sem resposta: mais duas tentativas espaçadas (a trava já saiu, não há onde guardar o pedido). Depois disso o saldo
  // desta cobrança fica protegido até o prazo do servidor acabar.
  for (const wait of [0, ...CONFIRM_BACKOFF_MS]) {
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const r = await reportStoneNative(hold.idempotency_key, c.token, c.native_id, c.seen, c.settled, true, deps);
    if (r.ok || !r.transient) return;
  }
}

/** Esperas entre as tentativas da confirmação. */
export const CONFIRM_BACKOFF_MS = [1_000, 3_000];

let syncing = false;

/**
 * Relata ao servidor a versão pendente de cada trava da Stone que ainda não foi relatada (recuperação depois de
 * reinício, retorno tardio, relato que ficou sem resposta). Reserva já liberada com retorno pendente: a trava passa a
 * pedir o estorno e diz se o valor voltou a ficar reservado. Devolve as travas cujo retorno NÃO ficou coberto agora
 * (para a tela avisar). Chamado depois da recuperação do livro, no laço de sincronização e depois de cada saída de trava.
 */
export async function syncStoneCentral(deps?: ClaimDeps): Promise<{ reported: number; uncovered: ReviewHold[] }> {
  if (syncing) return { reported: 0, uncovered: [] };
  syncing = true;
  let reported = 0;
  const uncovered: ReviewHold[] = [];
  try {
    for (const snapshot of allReviewHolds()) {
      const t = stoneCentralTarget(snapshot);
      if (!t) continue;
      const c = snapshot.central;
      if (c && (c.seen >= t.rev || c.refused === t.rev)) continue;
      const r = await reportStoneNative(t.key, t.token, t.nativeId, t.rev, 0, false, deps);
      if (!r.ok) {
        // Recusa definitiva (ou reserva que o servidor não tem): não insiste nesta versão.
        if (!r.transient) remember(snapshot, t, { refused: t.rev });
        continue;
      }
      reported += 1;
      const saved = remember(snapshot, t, { seen: r.seen, settled: r.settled, ...(r.afterRelease ? { covered: r.covered } : {}) });
      if (!saved || !(r.claimStatus === 'released' && r.pending)) continue;
      // Reserva já liberada: esta cobrança não pode mais virar pagamento desta conta; a trava pede o estorno.
      const reason = r.covered ? STONE_RETURN_COVERED : STONE_RETURN_NOT_COVERED;
      const next = setReviewHold(saved.code === 'PAYMENT_REJECTED' ? { ...saved, reason } : { ...saved, code: 'CLAIM_RELEASED', reason });
      if (!r.covered) uncovered.push(next);
    }
  } finally {
    syncing = false;
  }
  return { reported, uncovered };
}

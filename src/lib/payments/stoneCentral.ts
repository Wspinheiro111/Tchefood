/**
 * Stone nativa: o que o livro da maquininha sabe de uma cobrança passa a ser conhecido pelo servidor (auditoria #75,
 * rodadas 13 e 14, P0-75-38 e P0-75-40). Protocolo, transições e invariantes: docs/integracoes/stone-resolucao-central.md;
 * banco: db/schema_stone_retorno.sql.
 *
 * O aparelho que cobra (o único com o livro) relata, com o segredo da reserva:
 *  - o INÍCIO da operação, ANTES de abrir a maquininha (authorizeStoneStart): sem a reserva aberta provada pelo servidor a maquininha não abre;
 *  - a versão PENDENTE que a trava mostra (syncStoneCentral): com ela relatada, ninguém libera a reserva no servidor;
 *  - a versão ENCERRADA no livro, ANTES de pedir a liberação (reportStoneSettled).
 * Liberada a reserva, o valor fica RETIDO no servidor, sem prazo. Encerrar no livro é encerramento local: não prova que
 * a Stone não cobrou. O valor só volta ao saldo com o estorno atestado pelo gerente para a operação e a versão
 * conferidas (authorizeClaimRefunded com `native`), ou com a liberação manual de risco (releaseStoneRisk: o gerente
 * conferiu o extrato da Stone), em qualquer aparelho da loja.
 *
 * O segredo fica guardado na própria trava (`central`): a liberação apaga o registro local da reserva, e o relato do
 * retorno tardio precisa dele depois. Trava que já saiu: reviewHolds guarda o relato dela. Reserva que terminou sem
 * trava (recusa comum): claimLedger guarda o segredo (endedClaimToken).
 */
import { useTcheStore } from '../../store/useTcheStore';
import { endedClaimToken, localClaim } from './claimLedger';
import { callRpc, defaultClaimDeps, requirePaymentClaim, CLAIM_OFFLINE_ERROR, MANAGER_RELEASE_MIN_REASON, type ClaimDeps } from './paymentClaim';
import { allReviewHolds, getReviewHoldByKey, reviewHoldKey, setReviewHold, type ReviewHold } from './reviewHolds';
import { setStoneStartGate } from './drivers';
import { stoneVersionOf } from './stoneHoldRelease';

/** A reserva já tinha sido liberada, a Stone mandou outro retorno e o saldo da conta já foi usado por outro pagamento. */
export const STONE_RETURN_NOT_COVERED =
  'A maquininha Stone enviou outro retorno desta cobrança depois de a reserva ser liberada, e o saldo da conta já foi usado por outro pagamento. Confira no extrato da Stone AGORA e estorne na maquininha se foi cobrado.';
/** A reserva já tinha sido liberada e a Stone mandou outro retorno: o valor está retido no servidor. */
export const STONE_RETURN_COVERED =
  'A reserva foi liberada e a maquininha Stone enviou outro retorno desta cobrança: o valor voltou a ficar reservado nesta conta. Confira no extrato da Stone e estorne na maquininha se foi cobrado.';
/** O servidor já sabe de um retorno mais novo desta cobrança que ainda não foi resolvido aqui. */
export const STONE_CENTRAL_PENDING = 'A maquininha Stone enviou outro retorno desta cobrança: confira a versão atual da pendência antes de liberar.';
export const STONE_CENTRAL_UNAVAILABLE = 'O servidor não confirmou o registro da pendência da Stone. Nada foi liberado; tente de novo com conexão.';
export const STONE_CENTRAL_REFUND_REQUIRED = 'O servidor só encerra este retorno da Stone com o estorno desta versão confirmado pelo gerente.';
/** O servidor não confirmou o registro do início da operação: a maquininha nem é aberta. */
export const STONE_START_UNAVAILABLE = 'O servidor não confirmou o registro desta cobrança da Stone. Nada foi enviado à maquininha; tente de novo com conexão.';
/** A reserva saiu, mas o valor de uma cobrança da Stone nativa não volta ao saldo sozinho. */
export const STONE_VALUE_RETAINED = 'A reserva foi liberada, mas o valor continua retido nesta conta: a Stone não confirma sozinha que não cobrou. O gerente confere o extrato da Stone e libera o valor.';

export type StoneReport =
  | { ok: true; claimStatus: string; seen: number; settled: number; pending: boolean; retained: boolean; afterRelease: boolean; covered: boolean }
  /**
   * skip: o servidor não tem o que proteger com este relato (não há reserva com a chave, ou não é da Stone).
   * transient: sem resposta (ou resposta que não prova nada): tenta de novo. refundRequired: falta o estorno atestado.
   */
  | { ok: false; skip?: true; transient: boolean; refundRequired?: true; error: string };

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Uma chamada a tchefood_report_stone_native. Nunca lança. */
export async function reportStoneNative(
  key: string, token: string, nativeId: string, seen: number, settled: number, deps: ClaimDeps = defaultClaimDeps(),
): Promise<StoneReport> {
  try {
    const staff = await deps.staff().catch(() => null);
    if (!staff) return { ok: false, transient: true, error: 'Sem operador identificado para registrar a pendência da Stone.' };
    const cfg = await deps.config().catch(() => null);
    if (!cfg) return { ok: false, transient: true, error: CLAIM_OFFLINE_ERROR };
    const out = await callRpc(cfg, 'tchefood_report_stone_native', {
      p_key: key, p_staff: staff, p_release_token: token, p_native_id: nativeId, p_seen_rev: seen, p_settled_rev: settled,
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
      retained: b.retained === true, afterRelease: b.after_release === true, covered: b.covered,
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
  const r = await reportStoneNative(t.key, t.token, t.nativeId, t.rev, t.rev, deps);
  if (r.ok) {
    remember(current, t, { seen: r.seen, settled: r.settled });
    // O servidor já sabe de uma versão mais nova pendente (relatada pela recuperação): esta saída não vale mais.
    return r.pending ? { ok: false, error: STONE_CENTRAL_PENDING } : { ok: true };
  }
  if (r.skip) return { ok: true };
  return { ok: false, error: r.error };
}

const NATIVE_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

/**
 * Autorização para INICIAR a cobrança nativa (rodada 15, P0-75-38 residual). Não é o relato de recuperação
 * (`reportStoneNative`, que aceita reserva já liberada para tratar o retorno tardio): aqui só vale a prova de que o
 * servidor tem a reserva ABERTA desta chave, com o segredo deste aparelho, e gravou a operação nativa `requestId` nela.
 * Qualquer outra coisa (sem segredo local, reserva que o servidor não tem, liberada, consumida, outra operação, resposta
 * que não prova nada, sem resposta) é recusa: a maquininha não abre e nada é enviado à Stone.
 * Aparelho que não exige reserva no servidor (modo local): não há o que autorizar e a cobrança segue como sempre.
 */
/** A cobrança precisa da autorização do servidor antes de abrir a maquininha? Toda cobrança de loja ligada à nuvem. */
export function stoneStartNeeded(_key: string): boolean {
  return requirePaymentClaim(useTcheStore.getState());
}

/**
 * Validade da autorização de início (rodada 16). Contada do ENVIO do pedido que foi respondido, no relógio deste
 * aparelho (só duração). O servidor segura a retenção do valor por 60 s a partir da hora em que autorizou
 * (tchefood_stone_start_hold), que é sempre depois do envio: quando o gerente consegue liberar o valor, esta
 * autorização já venceu aqui e não abre a maquininha. Tem de ficar bem abaixo do prazo do servidor.
 */
export const STONE_START_VALID_MS = 20_000;
export const STONE_START_EXPIRED = 'A confirmação do servidor para esta cobrança da Stone demorou demais e perdeu a validade. Nada foi enviado à maquininha; tente de novo.';
/** Dois relógios: o de parede anda com o aparelho suspenso, o monotônico não volta. Vale o MAIOR tempo decorrido. */
export interface StoneStartClock { wall: () => number; mono: () => number }
const systemStartClock: StoneStartClock = { wall: () => Date.now(), mono: () => performance.now() };
export type StoneStartResult = { ok: true; stillValid?: () => boolean } | { ok: false; error: string };

export async function authorizeStoneStart(
  key: string, requestId: string, deps: ClaimDeps = defaultClaimDeps(), clock: StoneStartClock = systemStartClock,
): Promise<StoneStartResult> {
  if (!requirePaymentClaim(useTcheStore.getState())) return { ok: true };
  const refuse = { ok: false as const, error: STONE_START_UNAVAILABLE };
  const token = key ? localClaim(key)?.release_token : undefined;
  if (!token || !NATIVE_ID_RE.test(requestId)) return refuse;
  try {
    const cfg = await deps.config().catch(() => null);
    const staff = cfg ? await deps.staff().catch(() => null) : null;
    if (!cfg || !staff) return refuse;
    const body = { p_key: key, p_staff: staff, p_release_token: token, p_native_id: requestId };
    // O prazo conta do envio do pedido cuja resposta for usada (o servidor só autoriza depois disso).
    let sent = { wall: clock.wall(), mono: clock.mono() };
    let out = await callRpc(cfg, 'tchefood_authorize_stone_start', body, deps);
    // Sem resposta: uma nova tentativa (a função é idempotente). Recusa do servidor não é repetida.
    if (out.kind === 'offline') {
      sent = { wall: clock.wall(), mono: clock.mono() };
      out = await callRpc(cfg, 'tchefood_authorize_stone_start', body, deps);
    }
    if (out.kind !== 'ok') return refuse;
    const b = JSON.parse(out.text) as Record<string, unknown> | null;
    const proven = b !== null && typeof b === 'object' && b.idempotency_key === key && b.claim_status === 'open' && b.native_id === requestId && b.started === true;
    if (!proven) return refuse;
    const stillValid = (): boolean => {
      const waited = Math.max(clock.wall() - sent.wall, clock.mono() - sent.mono);
      return Number.isFinite(waited) && waited < STONE_START_VALID_MS;
    };
    // Resposta positiva atrasada: a reserva pode ter sido liberada e o gerente pode ter tirado a retenção do valor.
    return stillValid() ? { ok: true, stillValid } : { ok: false, error: STONE_START_EXPIRED };
  } catch {
    return refuse;
  }
}

// A cobrança nativa da Stone (drivers) passa por aqui antes de abrir a maquininha.
setStoneStartGate({ needed: stoneStartNeeded, report: (key, requestId) => authorizeStoneStart(key, requestId) });

/** Um valor retido (ou um retorno sem cobertura) de cobrança da Stone nativa, como o servidor conhece. */
export interface StoneRetained {
  key: string;
  orderId: string;
  amountCents: number;
  method: string;
  nativeId: string;
  /** A versão que o servidor conhece: a liberação de risco vale só para ela. */
  rev: number;
  /** Há retorno sem resolução: o caminho é o estorno no aparelho que cobrou, não a liberação. */
  pending: boolean;
  retained: boolean;
  /** Retido há mais que o prazo de alerta do servidor (só aviso). */
  overdue: boolean;
  covered: boolean;
  afterRelease: boolean;
}

/**
 * tchefood_list_stone_retained: o que o gerente precisa conferir. Com `orderId`, o servidor filtra pela conta ANTES do
 * limite de 200 (loja com muitos valores retidos ainda mostra os da conta aberta). null = sem leitura.
 */
export async function listStoneRetained(orderId: string | null = null, deps: ClaimDeps = defaultClaimDeps()): Promise<StoneRetained[] | null> {
  try {
    const cfg = await deps.config().catch(() => null);
    if (!cfg) return null;
    const byOrder = orderId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId) ? { p_order: orderId } : {};
    const out = await callRpc(cfg, 'tchefood_list_stone_retained', byOrder, deps);
    if (out.kind !== 'ok') return null;
    const rows: unknown = JSON.parse(out.text);
    if (!Array.isArray(rows)) return null;
    const list: StoneRetained[] = [];
    for (const raw of rows) {
      const r = raw as Record<string, unknown>;
      if (typeof r.idempotency_key !== 'string' || typeof r.order_id !== 'string' || typeof r.native_id !== 'string' || !isCount(r.amount_cents) || !isCount(r.seen_rev)) return null;
      list.push({
        key: r.idempotency_key, orderId: r.order_id, amountCents: r.amount_cents, method: String(r.method ?? ''), nativeId: r.native_id, rev: r.seen_rev,
        pending: r.pending === true, retained: r.retained === true, overdue: r.overdue === true, covered: r.covered === true, afterRelease: r.after_release === true,
      });
    }
    return list;
  } catch {
    return null;
  }
}

export type StoneRiskResult = { ok: true; auditId: string } | { ok: false; pin?: true; error: string };

export const STONE_RISK_PENDING = 'A maquininha Stone enviou um retorno desta cobrança que ainda não foi resolvido: o caminho é o estorno no aparelho que cobrou, não a liberação.';
export const STONE_RISK_IN_TRANSIT = 'Esta cobrança da Stone foi autorizada há menos de 1 minuto e a maquininha ainda pode abrir. Aguarde 1 minuto, confira o extrato de novo e libere.';
export const STONE_RISK_STALE = 'A situação desta cobrança mudou no servidor. Atualize a lista e confira de novo antes de liberar.';

/**
 * Liberação manual de risco (tchefood_release_stone_risk): o gerente conferiu o extrato da Stone e afirma que a operação
 * `nativeId`, na versão `rev`, não foi cobrada. PIN e motivo conferidos no servidor; qualquer aparelho da loja.
 */
export async function releaseStoneRisk(
  key: string, nativeId: string, rev: number, managerPin: string, reason: string, deps: ClaimDeps = defaultClaimDeps(),
): Promise<StoneRiskResult> {
  if (reason.trim().length < MANAGER_RELEASE_MIN_REASON) return { ok: false, error: `Informe o motivo (mínimo ${MANAGER_RELEASE_MIN_REASON} caracteres).` };
  if (!/^\d{4,8}$/.test(managerPin)) return { ok: false, pin: true, error: 'Digite o PIN do gerente.' };
  try {
    const staff = await deps.staff().catch(() => null);
    if (!staff) return { ok: false, error: 'Sessão expirada. Entre com o seu PIN.' };
    const cfg = await deps.config().catch(() => null);
    if (!cfg) return { ok: false, error: CLAIM_OFFLINE_ERROR };
    const out = await callRpc(cfg, 'tchefood_release_stone_risk', {
      p_key: key, p_staff: staff, p_manager_pin: managerPin, p_reason: reason.trim().slice(0, 500), p_native_id: nativeId, p_rev: rev,
    }, deps);
    if (out.kind === 'offline') return { ok: false, error: CLAIM_OFFLINE_ERROR };
    if (out.kind === 'refused') {
      if (out.code === 'TF014') return { ok: false, error: STONE_RISK_PENDING };
      if (out.code === 'TF007' && (out.details ?? '').startsWith('stale_revision')) return { ok: false, error: STONE_RISK_STALE };
      if (out.code === 'TF007' && out.details === 'start_in_transit') return { ok: false, error: STONE_RISK_IN_TRANSIT };
      if (out.code === 'TF007' && out.details === 'not_retained') return { ok: false, error: 'Este valor não está mais retido no servidor. Atualize a lista.' };
      return { ok: false, error: `O servidor não liberou o valor retido: ${out.message}` };
    }
    let id: unknown;
    try {
      id = JSON.parse(out.text);
    } catch {
      return { ok: false, error: 'O servidor não confirmou a liberação do valor. Tente de novo.' };
    }
    if (id === null) return { ok: false, pin: true, error: 'PIN de gerente incorreto ou bloqueado. Nada foi liberado.' };
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: 'O servidor não confirmou a liberação do valor. Tente de novo.' };
    return { ok: true, auditId: id };
  } catch {
    return { ok: false, error: CLAIM_OFFLINE_ERROR };
  }
}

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
      const r = await reportStoneNative(t.key, t.token, t.nativeId, t.rev, 0, deps);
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

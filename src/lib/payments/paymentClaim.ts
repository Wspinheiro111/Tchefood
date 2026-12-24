/**
 * Reserva de pagamento no servidor antes de receber (decisão do Will, 14/11/2026; docs/integracoes/r6-spec.md C1).
 *
 * Loja conectada à nuvem (com ou sem Point Smart; auditoria r7 P1-01): todo pagamento que não é cobrado na
 * Point (dinheiro, Stone, PagBank, Pix manual, ficha rápida, retirada) pede ANTES a reserva no servidor
 * (tchefood_claim_payment), com a MESMA chave do pagamento. O servidor trava a conta, confere o saldo e o que
 * a Point e outras reservas já seguram; só depois o caixa recebe ou manda para a maquininha.
 *
 * Sem internet, sem sessão ou sem resposta no prazo: não recebe (nunca cai para "cobra assim mesmo").
 * Aparelho sem nuvem nenhuma (demonstração local): nenhuma chamada.
 */
import { getStorageStatus } from '../idbStorage';
import type { UUID } from '../../types';
import type { FetchLike, SyncConfig } from '../sync/supabaseSync';
import type { OrderSyncCheck } from '../sync/useCloudSync';
import { addPendingRelease, endLocalClaim, localClaim, pendingReleases, removePendingRelease } from './claimLedger';

export const CLAIM_TIMEOUT_MS = 10_000;
/** Prazo para subir a fila desta conta antes da reserva (rodadas de envio longas não são "sem internet"). */
export const CLAIM_PREPARE_TIMEOUT_MS = 30_000;

/** A fila desta conta ainda está subindo para a nuvem: nada foi pedido ao servidor nem recebido. */
export const CLAIM_SYNC_PENDING =
  'Enviando para a nuvem as alterações desta conta: tente de novo em instantes. Nada foi recebido.';

/** TF010 claim_required: o servidor recusa pagamento sem a reserva (toda loja conectada à nuvem). */
export const CLAIM_REQUIRED_ERROR =
  'Loja conectada à nuvem: todo pagamento é reservado no servidor antes. Este pagamento chegou sem a reserva: confira na Retaguarda e registre de novo pelo caixa.';

/** Motivo mínimo da liberação pelo gerente (tchefood_release_payment_claim_manager). */
export const MANAGER_RELEASE_MIN_REASON = 10;

/** Recusa sem texto próprio na liberação pelo gerente (auditoria interna 2, P2-8). */
export const MANAGER_RELEASE_REFUSED = 'O servidor não liberou esta reserva. Nada foi liberado; tente de novo e, se continuar, fale com o suporte.';

export const CLAIM_OFFLINE_ERROR =
  'Loja conectada à nuvem: todo pagamento é reservado no servidor antes; sem conexão não dá para receber neste aparelho. Confira a internet e tente de novo. Nada foi recebido.';

export type ClaimMethod = 'CASH' | 'CREDIT' | 'DEBIT' | 'PIX';
export type ClaimAcquirer = 'CASH_DESK' | 'STONE' | 'PAGBANK' | 'EXTERNAL';

/** Credenciadora da reserva de uma cobrança em maquininha, pela do driver que vai cobrar. */
export function claimAcquirerOf(driverAcquirer: string): Exclude<ClaimAcquirer, 'CASH_DESK'> {
  return driverAcquirer === 'PAGBANK' || driverAcquirer === 'EXTERNAL' ? driverAcquirer : 'STONE';
}

/** Mensagem de cada recusa do banco (SQLSTATE de tchefood_claim_payment). */
export const CLAIM_ERRORS: Record<string, string> = {
  TF001: 'O servidor não encontrou esta conta. Nada foi recebido; aguarde a sincronização e tente de novo.',
  TF002: 'Esta conta já está fechada no servidor. Nada foi recebido.',
  TF003: 'O valor passa do saldo livre desta conta no servidor (outro pagamento ou cobrança em andamento reserva parte do saldo). Nada foi recebido.',
  TF004: 'O servidor não reconhece o operador como da equipe ativa desta loja. Entre de novo com o seu PIN. Nada foi recebido.',
  TF006: 'O servidor recusou a reserva: dados do pagamento inválidos. Nada foi recebido.',
  TF008: 'O saldo desta conta no servidor é diferente do deste aparelho. Aguarde a sincronização e tente de novo. Nada foi recebido.',
  TF009: 'A chave deste pagamento já está em uso por outra cobrança. Nada foi recebido; tente de novo.',
  TF010: CLAIM_REQUIRED_ERROR,
  TF011: 'Reserva em andamento (outro aparelho): ainda não pode ser liberada.',
  TF014: 'A maquininha Stone devolveu um retorno desta cobrança que ainda não foi resolvido no aparelho que cobrou. A reserva continua: resolva a pendência na conta, no aparelho da maquininha.',
  TF015: 'O plano desta loja tem a maquininha integrada: aguarde o aparelho atualizar o plano e cobre por ela. Nada foi recebido.',
};

/** TF011 numa reserva que este aparelho fez: o prazo dela foi renovado pela cobrança daqui. */
export const CLAIM_ACTIVE_HERE = 'A reserva desta cobrança (feita neste aparelho) ainda está no prazo: ainda não pode ser liberada pelo gerente.';

export interface PaymentClaim {
  id: string;
  idempotency_key: string;
  status: 'open';
  amount_cents: number;
}

export type ClaimResult =
  | { ok: true; claim: PaymentClaim }
  /**
   * offline: sem rede, sem sessão ou sem resposta no prazo. code: SQLSTATE da recusa do banco (recusa
   * definitiva: nada foi gravado). unknown: a chamada pode ter gravado a reserva (2xx incompleto ou com outra
   * chave/valor, recusa sem código): como offline, guarda chave e segredo e agenda a liberação.
   */
  | { ok: false; offline?: true; unknown?: true; code?: string; error: string };

export interface ClaimDeps {
  /** Sessão da nuvem com token válido (useCloudSync.freshCloudConfig); null = sem sessão. */
  config: () => Promise<SyncConfig | null>;
  fetch: FetchLike;
  /** Sobe a fila da conta e devolve o saldo que o servidor tem (useCloudSync.ensureOrderSynced). */
  prepareOrder: (orderId: UUID) => Promise<OrderSyncCheck>;
  /** Quem está no caixa. */
  staff: () => Promise<string | null>;
  /** Resolve depois de ms (prazo de cada etapa). `signal` abortado: o timer é desligado (não precisa resolver). */
  timer: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Espera entre tentativas da liberação (padrão: o mesmo timer). */
  sleep?: (ms: number) => Promise<void>;
}

export function defaultClaimDeps(): ClaimDeps {
  return {
    config: async () => (await import('../sync/useCloudSync')).freshCloudConfig(),
    fetch: (url, init) => fetch(url, init),
    prepareOrder: async (orderId) => (await import('../sync/useCloudSync')).ensureOrderSynced(orderId),
    staff: async () => (await import('../../store/useTcheStore')).useTcheStore.getState().currentUserId,
    timer: (ms, signal) =>
      new Promise((r) => {
        const id = setTimeout(r, ms);
        signal?.addEventListener('abort', () => clearTimeout(id), { once: true });
      }),
  };
}

/**
 * Aparelho ligado à nuvem: todo pagamento fora da Point (dinheiro, Stone, PagBank, Pix manual) pede a reserva
 * antes, tenha ou não Point na lista de maquininhas daqui (auditoria r6 P0-01: a lista local pode estar velha;
 * quem sabe se a loja tem Point é o servidor, que recusa sem reserva com TF010). A lista local só serve para
 * mostrar. Aparelho sem nuvem nenhuma (demonstração local): não pede.
 */
export function requirePaymentClaim(store: { cloud?: unknown }): boolean {
  return Boolean(store.cloud);
}

/** `promise` com prazo: erro ou prazo vencido viram `{ done: false }`. */
async function within<T>(promise: Promise<T>, deps: ClaimDeps, ms = CLAIM_TIMEOUT_MS): Promise<{ done: true; value: T } | { done: false }> {
  const safe = promise.then((value) => ({ done: true as const, value }), () => ({ done: false as const }));
  // O prazo é desligado quando a etapa termina antes (sem timer pendurado por chamada).
  const stop = typeof AbortController === 'function' ? new AbortController() : null;
  try {
    return await Promise.race([safe, deps.timer(ms, stop?.signal).then(() => ({ done: false as const }))]);
  } finally {
    stop?.abort();
  }
}

function rpcUrl(cfg: SyncConfig, fn: string): string {
  return `${cfg.url.replace(/\/+$/, '')}/rest/v1/rpc/${fn}`;
}

function rpcHeaders(cfg: SyncConfig): Record<string, string> {
  return { apikey: cfg.anonKey, Authorization: `Bearer ${cfg.accessToken}`, 'Content-Type': 'application/json' };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export type RpcOutcome =
  | { kind: 'ok'; body: Record<string, unknown> | null; text: string }
  | { kind: 'offline' }
  /** details: o DETAIL do PostgreSQL (ex.: TF007 claim_open / claim_consumed), quando vem. */
  | { kind: 'refused'; code: string | null; message: string; details?: string | null };

/** POST numa RPC do PostgREST com prazo. Rede, prazo, 401, 408, 429 e 5xx = sem resposta do servidor. */
export async function callRpc(cfg: SyncConfig, fn: string, body: Record<string, unknown>, deps: ClaimDeps): Promise<RpcOutcome> {
  // Prazo vencido: cancela o pedido (não fica rodando por trás; o resultado já é tratado como sem resposta).
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const out = await within((async () => {
    const res = await deps.fetch(rpcUrl(cfg, fn), { method: 'POST', headers: rpcHeaders(cfg), body: JSON.stringify(body), ...(ctrl ? { signal: ctrl.signal } : {}) });
    return { res, text: await res.text() };
  })(), deps);
  if (!out.done) {
    ctrl?.abort();
    return { kind: 'offline' };
  }
  const { res, text } = out.value;
  if (res.ok) return { kind: 'ok', body: parseObject(text), text };
  if (res.status >= 500 || res.status === 401 || res.status === 408 || res.status === 429) return { kind: 'offline' };
  // PostgREST: { code: "<SQLSTATE>", message, details, hint }.
  const err = parseObject(text);
  return {
    kind: 'refused',
    code: err && typeof err.code === 'string' ? err.code : null,
    message: err && typeof err.message === 'string' ? err.message : `HTTP ${res.status}`,
    details: err && typeof err.details === 'string' ? err.details : null,
  };
}

export interface ClaimInput {
  orderId: UUID;
  /** A mesma idempotency_key do pagamento que vai ser registrado (ou mandado para a maquininha). */
  key: string;
  method: ClaimMethod;
  acquirer: ClaimAcquirer;
  /** Em reais. */
  amount: number;
  /**
   * Segredo da reserva gerado neste aparelho (claimLedger.generateReleaseToken), gravado no registro local
   * antes da chamada. A nova tentativa depois de um prazo vencido usa a MESMA chave e o MESMO segredo.
   * Nunca mostrar nem registrar em log.
   */
  releaseToken: string;
}

/**
 * Reserva o pagamento no servidor (tchefood_claim_payment). Antes, sobe a fila da conta e usa o saldo
 * comprovado (ensureOrderSynced) como saldo esperado: diferença com o do servidor = TF008.
 * Só `{ ok: true }` libera receber.
 */
export async function claimPayment(input: ClaimInput, deps: ClaimDeps = defaultClaimDeps()): Promise<ClaimResult> {
  const offline = (): ClaimResult => ({ ok: false, offline: true, error: CLAIM_OFFLINE_ERROR });
  const amountCents = Math.round(input.amount * 100);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return { ok: false, code: 'TF006', error: CLAIM_ERRORS.TF006! };
  if (!/^[0-9a-f]{64}$/.test(input.releaseToken ?? '')) return { ok: false, error: 'Reserva sem código deste aparelho. Nada foi recebido; tente de novo.' };
  const staff = await deps.staff().catch(() => null);
  if (!staff) return { ok: false, error: 'Entre com o seu PIN para receber.' };
  const session = await within(deps.config(), deps);
  if (!session.done || !session.value) return offline();
  const cfg = session.value;
  // A fila da conta ainda subindo no prazo não é falta de internet; e a reserva nem foi pedida (nada a liberar).
  const sync = await within(deps.prepareOrder(input.orderId), deps, CLAIM_PREPARE_TIMEOUT_MS);
  if (!sync.done) return { ok: false, error: CLAIM_SYNC_PENDING };
  const prepared = sync.value;
  if (!prepared.ok) return { ok: false, error: prepared.reason };
  const balance = prepared.balance_cents;
  if (!Number.isSafeInteger(balance) || balance < 0) return { ok: false, error: 'Saldo da conta inválido neste aparelho.' };

  const out = await callRpc(cfg, 'tchefood_claim_payment', {
    p_key: input.key,
    p_order: input.orderId,
    p_method: input.method,
    p_acquirer: input.acquirer,
    p_amount_cents: amountCents,
    p_expected_balance_cents: balance,
    p_staff: staff,
    p_release_token: input.releaseToken,
  }, deps);
  if (out.kind === 'offline') return offline();
  if (out.kind === 'refused') {
    // Só recusa com código (SQLSTATE) é definitiva; sem código, não se sabe se o servidor gravou.
    if (!out.code) return { ok: false, unknown: true, error: `O servidor não confirmou a reserva (${out.message}). Nada foi recebido; tente de novo.` };
    const known = CLAIM_ERRORS[out.code];
    return { ok: false, code: out.code, error: known ?? `O servidor recusou a reserva: ${out.message}. Nada foi recebido.` };
  }
  const b = out.body;
  // Só a reserva desta chave, aberta e com este valor, libera. Resposta incompleta ou diferente: resultado
  // desconhecido (o servidor pode ter gravado).
  if (!b || typeof b.id !== 'string' || b.idempotency_key !== input.key || b.status !== 'open' || Number(b.amount_cents) !== amountCents) {
    return { ok: false, unknown: true, error: 'O servidor não confirmou a reserva deste pagamento. Nada foi recebido; tente de novo.' };
  }
  return { ok: true, claim: { id: b.id, idempotency_key: input.key, status: 'open', amount_cents: amountCents } };
}

export interface ReclaimInput {
  oldKey: string;
  oldToken: string;
  newKey: string;
  newToken: string;
  method: ClaimMethod;
  acquirer: ClaimAcquirer;
  /** Em reais. */
  amount: number;
}

/**
 * Troca a reserva para a adquirente que a maquininha de fato usou (tchefood_reclaim_payment): a reserva
 * antiga (chave + segredo) vira uma nova (chave + segredo novos, gravados no registro local ANTES). Só
 * `{ ok: true }` libera registrar o pagamento com a chave nova. Nunca lança.
 */
export async function reclaimPayment(input: ReclaimInput, deps: ClaimDeps = defaultClaimDeps()): Promise<ClaimResult> {
  const offline = (): ClaimResult => ({ ok: false, offline: true, error: CLAIM_OFFLINE_ERROR });
  const amountCents = Math.round(input.amount * 100);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return { ok: false, code: 'TF006', error: CLAIM_ERRORS.TF006! };
  if (![input.oldToken, input.newToken].every((t) => /^[0-9a-f]{64}$/.test(t ?? ''))) return { ok: false, error: RELEASE_NEEDS_MANAGER };
  try {
    const staff = await deps.staff().catch(() => null);
    if (!staff) return { ok: false, error: 'Entre com o seu PIN para registrar.' };
    const session = await within(deps.config(), deps);
    if (!session.done || !session.value) return offline();
    const out = await callRpc(session.value, 'tchefood_reclaim_payment', {
      p_old_key: input.oldKey,
      p_old_token: input.oldToken,
      p_new_key: input.newKey,
      p_new_token: input.newToken,
      p_method: input.method,
      p_acquirer: input.acquirer,
      p_amount_cents: amountCents,
      p_staff: staff,
    }, deps);
    if (out.kind === 'offline') return offline();
    if (out.kind === 'refused') {
      if (!out.code) return { ok: false, unknown: true, error: `O servidor não confirmou a troca da reserva (${out.message}). Nada foi registrado; tente de novo.` };
      const known = CLAIM_ERRORS[out.code];
      return { ok: false, code: out.code, error: known ?? `O servidor não trocou a reserva: ${out.message}` };
    }
    // Resposta: { old: {id, idempotency_key, status, release_audit_id}, new: {id, idempotency_key, status, amount_cents} }.
    // Só a reserva nova (chave e valor pedidos, aberta) confirma; qualquer outra coisa não registra.
    const oldPart = out.body?.old;
    const n = out.body?.new;
    const b = n !== null && typeof n === 'object' && !Array.isArray(n) ? (n as Record<string, unknown>) : null;
    const oldOk = oldPart !== null && typeof oldPart === 'object' && (oldPart as Record<string, unknown>).idempotency_key === input.oldKey;
    if (!b || !oldOk || typeof b.id !== 'string' || b.idempotency_key !== input.newKey || b.status !== 'open' || Number(b.amount_cents) !== amountCents) {
      return { ok: false, unknown: true, error: 'O servidor não confirmou a troca da reserva. Nada foi registrado; tente de novo.' };
    }
    return { ok: true, claim: { id: b.id, idempotency_key: input.newKey, status: 'open', amount_cents: amountCents } };
  } catch {
    return offline();
  }
}

export type ReleaseResult =
  /** notFound: o servidor não tem a reserva (TF005). */
  | { ok: true; notFound?: true }
  /** transient: sem resposta do servidor (vale tentar de novo); noToken: só o gerente libera (lista de reservas). */
  | { ok: false; transient: boolean; noToken?: true; stoneReturn?: true; error: string };

/** Sem o segredo da reserva neste aparelho: a liberação só sai pelo gerente. */
export const RELEASE_NEEDS_MANAGER = 'Este aparelho não tem o código desta reserva: só o gerente libera, em "Liberar reserva".';

/** Uma tentativa de liberar pelo aparelho que criou a reserva (tchefood_release_payment_claim). Nunca lança. */
export async function releasePaymentClaim(key: string, reason: string, releaseToken: string | null | undefined, deps: ClaimDeps = defaultClaimDeps()): Promise<ReleaseResult> {
  if (!releaseToken) return { ok: false, transient: false, noToken: true, error: RELEASE_NEEDS_MANAGER };
  try {
    const staff = await deps.staff().catch(() => null);
    if (!staff) return { ok: false, transient: false, error: 'Sem operador identificado para liberar a reserva.' };
    const session = await within(deps.config(), deps);
    if (!session.done || !session.value) return { ok: false, transient: true, error: CLAIM_OFFLINE_ERROR };
    const cfg = session.value;
    const text = reason.trim().length >= 3 ? reason.trim() : 'Pagamento não recebido';
    const out = await callRpc(cfg, 'tchefood_release_payment_claim', { p_key: key, p_staff: staff, p_reason: text.slice(0, 500), p_release_token: releaseToken }, deps);
    if (out.kind === 'offline') return { ok: false, transient: true, error: CLAIM_OFFLINE_ERROR };
    // TF005: não há reserva com a chave (nada a liberar). TF007: já virou pagamento (não reserva mais à toa).
    if (out.kind === 'refused' && out.code === 'TF005') return { ok: true, notFound: true };
    if (out.kind === 'refused' && out.code === 'TF007') return { ok: true };
    // TF014: retorno da Stone relatado e ainda sem resolução neste aparelho. Não é recusa de vez: depois de a pendência
    // ser resolvida na conta (trava), a liberação passa; até lá a reserva protege o saldo em todos os aparelhos.
    if (out.kind === 'refused' && out.code === 'TF014') return { ok: false, transient: true, stoneReturn: true, error: CLAIM_ERRORS.TF014! };
    // Recusa sem SQLSTATE (HTML de portal, proxy): não prova nada; fica com o segredo e tenta de novo.
    if (out.kind === 'refused' && !out.code) return { ok: false, transient: true, error: 'O servidor não confirmou a liberação da reserva. Tentando de novo.' };
    if (out.kind === 'refused') return { ok: false, transient: false, error: `O servidor não liberou a reserva: ${out.message}` };
    // 2xx só prova a liberação desta reserva com status 'released' e a mesma chave. Outra resposta (vazia,
    // HTML de portal, outra reserva, outro status) não prova nada: fica com o segredo e tenta de novo.
    if (out.body?.status !== 'released' || out.body?.idempotency_key !== key) {
      return { ok: false, transient: true, error: 'O servidor não confirmou a liberação da reserva. Tentando de novo.' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, transient: true, error: (e as Error).message };
  }
}

/** Esperas entre as tentativas da liberação depois de uma recusa da maquininha. */
export const RELEASE_BACKOFF_MS = [1_000, 3_000];

/**
 * Nada foi cobrado (maquininha recusou, dinheiro não registrado): libera a reserva, com novas tentativas.
 * A liberação pendente é gravada antes da primeira tentativa e sai quando o servidor confirma. Se ainda falhar, guarda a liberação pendente neste aparelho (o laço de sincronização tenta de novo) e a
 * reserva aparece na lista de reservas presas para o gerente. Sempre encerra o registro local da cobrança.
 */
export async function releaseClaimAfterNoCharge(
  key: string,
  orderId: string,
  reason: string,
  releaseToken: string | null | undefined,
  deps: ClaimDeps = defaultClaimDeps(),
  opts: { unknownClaim?: boolean; nowMs?: number } = {},
): Promise<ReleaseResult> {
  const sleep = deps.sleep ?? deps.timer;
  // A pendência (com o segredo) é gravada ANTES da primeira tentativa: se o app cair no meio das tentativas
  // (até ~35 s), a liberação continua depois de reabrir, pelo laço de sincronização.
  addPendingRelease({ key, order_id: orderId, reason, release_token: releaseToken ?? null, last_error: null, ...(opts.unknownClaim ? { unknown_claim: true } : {}) });
  let out = await releasePaymentClaim(key, reason, releaseToken, deps);
  for (let i = 0; !out.ok && out.transient && i < RELEASE_BACKOFF_MS.length; i += 1) {
    await sleep(RELEASE_BACKOFF_MS[i]!);
    out = await releasePaymentClaim(key, reason, releaseToken, deps);
  }
  if (out.ok && out.notFound && opts.unknownClaim) {
    // A reserva pode ser gravada depois (a chamada que ficou sem resposta ainda pode chegar): fica pendente.
    const now = opts.nowMs ?? Date.now();
    addPendingRelease({ key, order_id: orderId, reason, release_token: releaseToken ?? null, last_error: null, unknown_claim: true, not_found_count: 1, not_found_first_at: now });
  } else if (out.ok) removePendingRelease(key);
  // O segredo vai junto na pendência (a nova tentativa precisa dele); sem ele, ou com recusa definitiva do
  // servidor, a pendência para de tentar e mostra o caminho do gerente.
  else addPendingRelease({ key, order_id: orderId, reason, release_token: releaseToken ?? null, last_error: out.error, final: !out.transient, ...(opts.unknownClaim ? { unknown_claim: true } : {}) });
  endLocalClaim(key);
  return out;
}

const RETRY_EVERY_MS = 30_000;
/** Reserva de resultado desconhecido: "não existe" 3 vezes, espaçadas por 2 min ou mais, encerra a pendência. */
export const NOT_FOUND_READS = 3;
export const NOT_FOUND_SPAN_MS = 120_000;
let lastRetry = 0;

/** Tenta de novo as liberações pendentes deste aparelho (abrir o app e laço de sincronização). */
export async function retryPendingClaimReleases(deps: ClaimDeps = defaultClaimDeps(), nowMs = Date.now(), force = false): Promise<number> {
  if (getStorageStatus() !== 'ok') return 0; // instância sem lock de escrita ou hidratação provisória: não mexe em reservas
  const list = pendingReleases();
  if (list.length === 0 || (!force && nowMs - lastRetry < RETRY_EVERY_MS)) return 0;
  lastRetry = nowMs;
  let released = 0;
  for (const p of list) {
    // Sem o segredo, ou recusada de vez pelo servidor: não tenta mais; fica para o gerente na lista de reservas.
    if (!p.release_token || p.final) continue;
    const out = await releasePaymentClaim(p.key, p.reason, p.release_token, deps);
    if (out.ok && out.notFound && p.unknown_claim) {
      // Ainda "não existe": só encerra depois de 3 respostas espaçadas por 2 min ou mais (r7 P2-F).
      const count = (p.not_found_count ?? 0) + 1;
      const first = p.not_found_first_at ?? nowMs;
      if (count >= NOT_FOUND_READS && nowMs - first >= NOT_FOUND_SPAN_MS) {
        removePendingRelease(p.key);
        released += 1;
      } else {
        addPendingRelease({ key: p.key, order_id: p.order_id, reason: p.reason, release_token: p.release_token, last_error: null, not_found_count: count, not_found_first_at: first });
      }
    } else if (out.ok) {
      removePendingRelease(p.key);
      released += 1;
    } else {
      addPendingRelease({ key: p.key, order_id: p.order_id, reason: p.reason, release_token: p.release_token, last_error: out.error, final: !out.transient });
    }
  }
  return released;
}

export type ManagerReleaseResult =
  /** notFound: o servidor não tem a reserva (TF005): nada foi conferido lá; quem chama confere o PIN aqui. */
  | { ok: true; notFound?: true }
  /**
   * pin: PIN de gerente recusado ou bloqueado (a função devolveu NULL). active: cobrança ainda rodando (TF011).
   * stoneReturn: retorno da Stone relatado e ainda não resolvido no aparelho que cobrou (TF014).
   */
  | { ok: false; pin?: true; active?: true; stoneReturn?: true; error: string };

/**
 * Liberação pelo gerente (tchefood_release_payment_claim_manager): reserva presa de outro aparelho, ou a
 * conferência do extrato da Stone/PagBank. PIN e motivo (10+) conferidos no servidor, que grava o registro.
 * Reserva que não existe ou já liberada contam como liberadas.
 */
export async function releasePaymentClaimManager(key: string, managerPin: string, reason: string, deps: ClaimDeps = defaultClaimDeps()): Promise<ManagerReleaseResult> {
  if (reason.trim().length < MANAGER_RELEASE_MIN_REASON) return { ok: false, error: `Informe o motivo (mínimo ${MANAGER_RELEASE_MIN_REASON} caracteres).` };
  if (!/^\d{4,8}$/.test(managerPin)) return { ok: false, pin: true, error: 'Digite o PIN do gerente.' };
  try {
    const staff = await deps.staff().catch(() => null);
    if (!staff) return { ok: false, error: 'Sessão expirada. Entre com o seu PIN.' };
    const session = await within(deps.config(), deps);
    if (!session.done || !session.value) return { ok: false, error: CLAIM_OFFLINE_ERROR };
    const out = await callRpc(session.value, 'tchefood_release_payment_claim_manager', {
      p_key: key, p_staff: staff, p_manager_pin: managerPin, p_reason: reason.trim().slice(0, 500),
    }, deps);
    if (out.kind === 'offline') return { ok: false, error: CLAIM_OFFLINE_ERROR };
    if (out.kind === 'refused') {
      if (out.code === 'TF005') return { ok: true, notFound: true };
      if (out.code === 'TF007') return { ok: false, error: 'Esta reserva já virou pagamento: não há o que liberar.' };
      // TF011 claim_active: a cobrança ainda está rodando em outro aparelho (a reserva tem prazo renovado).
      // O banco diz a partir de quando o gerente pode liberar (horário de Brasília): mostra isso quando vier.
      if (out.code === 'TF011') {
        const at = /a partir de (\d{2}:\d{2}(?::\d{2})?)/.exec(out.message)?.[1];
        // Reserva deste aparelho: não é "outro aparelho"; a cobrança desta chave renovou o prazo aqui.
        const lead = localClaim(key) ? CLAIM_ACTIVE_HERE : CLAIM_ERRORS.TF011!;
        return { ok: false, active: true, error: at ? `${lead} O gerente pode liberar a partir de ${at} (horário de Brasília).` : lead };
      }
      // TF014: o aparelho que cobrou relatou um retorno da Stone ainda sem resolução. Ninguém libera, nem o gerente.
      if (out.code === 'TF014') return { ok: false, stoneReturn: true, error: CLAIM_ERRORS.TF014! };
      // Auditoria interna 2 (P2-8): recusa desconhecida não mostra a mensagem crua do PostgREST.
      return { ok: false, error: `${MANAGER_RELEASE_REFUSED}${out.code ? ` (código ${out.code})` : ''}` };
    }
    // Só o JSON null literal é a resposta de PIN errado ou bloqueado; corpo vazio, HTML ou outro lixo é falha
    // de comunicação (não convida a digitar o PIN de novo).
    if (out.text.trim() === 'null') return { ok: false, pin: true, error: 'PIN de gerente incorreto ou bloqueado. Nada foi liberado.' };
    if (!out.body || out.body.status !== 'released' || out.body.idempotency_key !== key) {
      return { ok: false, error: 'O servidor não confirmou a liberação desta reserva. Nada foi tirado daqui; tente de novo.' };
    }
    removePendingRelease(key);
    endLocalClaim(key);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Prazo da reserva renovado enquanto a cobrança roda (tchefood_touch_payment_claim). */
export const CLAIM_HEARTBEAT_MS = 20_000;

export type TouchResult =
  | { ok: true; status: 'open' | 'released' | 'consumed'; activeUntil: string | null }
  /**
   * offline: sem resposta (vale tentar de novo). code: SQLSTATE da recusa (TF004 segredo errado, TF005 não existe).
   * unknown: resposta incompleta ou recusa sem código (não prova nada; quem chama trata como sem resposta).
   */
  | { ok: false; offline?: true; unknown?: true; code?: string; error: string };

/**
 * Renova o prazo da reserva (a cobrança desta chave continua rodando aqui). Devolve 'released' quando o gerente
 * liberou a reserva no meio (nada é renovado) e 'consumed' quando já virou pagamento. Nunca lança.
 */
export async function touchPaymentClaim(key: string, releaseToken: string | null | undefined, deps: ClaimDeps = defaultClaimDeps()): Promise<TouchResult> {
  // Sem o segredo o servidor recusa (TF004): não renova, a reserva só envelhece (gerente libera depois de 5 min).
  if (!releaseToken) return { ok: false, error: RELEASE_NEEDS_MANAGER };
  try {
    const staff = await deps.staff().catch(() => null);
    if (!staff) return { ok: false, error: 'Sem operador identificado.' };
    const session = await within(deps.config(), deps);
    if (!session.done || !session.value) return { ok: false, offline: true, error: CLAIM_OFFLINE_ERROR };
    const out = await callRpc(session.value, 'tchefood_touch_payment_claim', { p_key: key, p_staff: staff, p_release_token: releaseToken }, deps);
    if (out.kind === 'offline') return { ok: false, offline: true, error: CLAIM_OFFLINE_ERROR };
    if (out.kind === 'refused') {
      if (!out.code) return { ok: false, unknown: true, error: `O servidor não confirmou a renovação da reserva: ${out.message}` };
      return { ok: false, code: out.code, error: `O servidor recusou a renovação da reserva: ${out.message}` };
    }
    const status = out.body?.status;
    if (status !== 'open' && status !== 'released' && status !== 'consumed') return { ok: false, unknown: true, error: 'Resposta incompleta do servidor.' };
    // Resposta de outra reserva (ou sem a chave) não renova esta: o banco devolve {idempotency_key, status, active_until}.
    if (out.body?.idempotency_key !== key) {
      return { ok: false, unknown: true, error: 'O servidor respondeu sobre outra reserva.' };
    }
    return { ok: true, status, activeUntil: typeof out.body?.active_until === 'string' ? out.body.active_until : null };
  } catch (e) {
    return { ok: false, offline: true, error: (e as Error).message };
  }
}

export type ClaimRefundedResult =
  | { ok: true; auditId: string }
  /**
   * offline: sem resposta (a trava fica; tente de novo). pin: PIN recusado ou bloqueado (resposta NULL).
   * notReleased (TF007 claim_open, ou TF007 sem DETAIL): a reserva ainda está aberta. consumed (TF007
   * claim_consumed): a reserva já virou pagamento no servidor. notFound (TF005): não existe.
   */
  | { ok: false; offline?: true; pin?: true; notReleased?: true; consumed?: true; notFound?: true; error: string };

export interface ClaimRefundedMetadata {
  refund_kind: 'card' | 'cash';
  /** Id local do pagamento retirado da conta (até 100 caracteres). */
  payment_local_id?: string;
}

/** TF007 claim_consumed no "Estornei / devolvi": o pagamento desta reserva já entrou no servidor. */
export const CLAIM_CONSUMED_NO_REFUND =
  'Esta reserva já virou pagamento no servidor (o pagamento entrou): não há estorno a confirmar aqui. Confira a conta com o gerente.';

/** TF007 stale_revision: o servidor já conhece um retorno mais novo que o conferido pelo gerente. */
export const STONE_REFUND_STALE = 'A maquininha Stone enviou um retorno mais novo desta cobrança: confira a versão atual da pendência antes de confirmar o estorno.';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Estornei / devolvi" no servidor (tchefood_authorize_claim_refunded): PIN de gerente e motivo (10+)
 * conferidos lá, que grava o audit_log e devolve o id dele (NULL = PIN errado ou bloqueado). Idempotente por
 * chave com o PIN certo. Só reserva já liberada (TF007 se ainda aberta, TF005 se não existe).
 * `native` (Stone nativa, auditoria #75 P0-75-40): a operação e a versão do livro que o gerente conferiu. O servidor
 * grava o estorno ligado a elas (tchefood_authorize_stone_refund): o estorno de uma versão não encerra outra mais nova.
 */
export async function authorizeClaimRefunded(
  key: string,
  managerPin: string,
  reason: string,
  metadata: ClaimRefundedMetadata,
  deps: ClaimDeps = defaultClaimDeps(),
  native?: { id: string; rev: number } | null,
): Promise<ClaimRefundedResult> {
  if (reason.trim().length < MANAGER_RELEASE_MIN_REASON) return { ok: false, error: `Informe o motivo (mínimo ${MANAGER_RELEASE_MIN_REASON} caracteres).` };
  if (!/^\d{4,8}$/.test(managerPin)) return { ok: false, pin: true, error: 'Digite o PIN do gerente.' };
  const meta: ClaimRefundedMetadata = {
    refund_kind: metadata.refund_kind,
    ...(metadata.payment_local_id && metadata.payment_local_id.length <= 100 ? { payment_local_id: metadata.payment_local_id } : {}),
  };
  try {
    const staff = await deps.staff().catch(() => null);
    if (!staff) return { ok: false, error: 'Sessão expirada. Entre com o seu PIN.' };
    const session = await within(deps.config(), deps);
    if (!session.done || !session.value) return { ok: false, offline: true, error: CLAIM_OFFLINE_ERROR };
    const out = await callRpc(session.value, native ? 'tchefood_authorize_stone_refund' : 'tchefood_authorize_claim_refunded', {
      p_key: key, p_staff: staff, p_manager_pin: managerPin, p_reason: reason.trim().slice(0, 500), p_metadata: meta,
      ...(native ? { p_native_id: native.id, p_rev: native.rev } : {}),
    }, deps);
    if (out.kind === 'offline') return { ok: false, offline: true, error: CLAIM_OFFLINE_ERROR };
    if (out.kind === 'refused') {
      if (out.code === 'TF007' && (out.details ?? '').startsWith('stale_revision')) return { ok: false, error: STONE_REFUND_STALE };
      if (out.code === 'TF007' && out.details === 'claim_consumed') return { ok: false, consumed: true, error: CLAIM_CONSUMED_NO_REFUND };
      if (out.code === 'TF007') return { ok: false, notReleased: true, error: 'A reserva deste pagamento ainda está aberta no servidor: libere-a antes de confirmar o estorno.' };
      if (out.code === 'TF005') return { ok: false, notFound: true, error: 'A reserva deste pagamento não foi encontrada no servidor.' };
      return { ok: false, error: `O servidor não registrou o estorno: ${out.message}` };
    }
    let id: unknown;
    try {
      id = JSON.parse(out.text);
    } catch {
      // Corpo vazio ou HTML: falha de comunicação, não PIN errado.
      return { ok: false, error: 'O servidor não confirmou o registro do estorno. Tente de novo.' };
    }
    if (id === null) return { ok: false, pin: true, error: 'PIN de gerente incorreto ou bloqueado. Nada foi registrado.' };
    if (typeof id !== 'string' || !UUID_RE.test(id)) return { ok: false, error: 'O servidor não confirmou o registro do estorno. Tente de novo.' };
    return { ok: true, auditId: id };
  } catch (e) {
    return { ok: false, offline: true, error: (e as Error).message || CLAIM_OFFLINE_ERROR };
  }
}

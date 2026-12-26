// supabase/functions/stone-charge/charge.ts
//
// Cobrança na maquininha Stone pela nuvem (Stone Connect 2.0 / Pagar.me), sem Deno: a Edge Function (index.ts) só liga
// banco, chave e HTTP. Tudo o que decide se uma cobrança está aprovada fica aqui e é testado.
//
// Regras:
//  - A cobrança nasce em stone_charges só com a RESERVA aberta da mesma chave (tchefood_open_stone_charge): conta, forma e
//    valor vêm da reserva e o saldo já está segurado por ela.
//  - O Connect não deduplica a criação do pedido (createRetryPolicy "never"): repetir o POST cria outro pedido na maquininha.
//    Por isso o envio é UM só por cobrança, para sempre (tchefood_begin_stone_dispatch, um UPDATE atômico). Envio sem
//    resposta nunca é repetido: procura-se o pedido pela referência (o "code" do pedido é a chave) e, não achando, a
//    cobrança vai para revisão manual e segue segurando o saldo.
//  - Aprovada só com a prova completa lida do Pagar.me (StoneConnectProvider.getCharge): referência, número de série da
//    maquininha, UMA charge paga no valor da cobrança, NSU (code da charge), autorização, bandeira conhecida e forma.
//    Qualquer dado faltando ou diferente vira revisão manual, nunca aprovação. Nada é inventado.
//  - Estado final gravado (aprovado, recusado, cancelado, estornado) não é reconsultado nem rebaixado; o banco também recusa.
//  - Encerrar (cancel) não estorna nada. O Pagar.me só fecha o pedido: a maquininha o larga na próxima atualização (até
//    ~1 minuto) e até lá o cliente ainda pode pagar. Por isso "cancelada" só é gravada depois de CANCEL_SETTLE_MS do pedido
//    de encerramento, e um pagamento que apareça antes vence.
//  - Revisão manual só sai pelo fim verificado: PIN de gerente conferido no banco e o que o Pagar.me mostra agora.
import {
  PaymentTerminalProviderError,
  isValidExternalReference,
  type PaymentTerminalChargeResult,
  type PaymentTerminalProvider,
} from '../../../server/shared/paymentTerminal.ts';

export type StoneMethod = 'CREDIT' | 'DEBIT';
export type StoneCardBrand = 'VISA' | 'MASTERCARD' | 'ELO';

export type StoneChargeStatus = 'creating' | 'pending' | 'at_terminal' | 'approved' | 'rejected' | 'cancelled' | 'refunded' | 'manual_review';

export interface StoneChargeRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  order_id: string;
  terminal_id: string;
  external_terminal_id: string;
  method: StoneMethod;
  amount_cents: number;
  status: StoneChargeStatus;
  external_order_id: string | null;
  external_charge_id: string | null;
  nsu: string | null;
  authorization_code: string | null;
  card_brand: StoneCardBrand | null;
  paid_amount_cents: number | null;
  raw_status: string | null;
  raw_status_detail: string | null;
  created_by: string;
  /** Hora (do banco) do único envio do pedido. NULL = nenhum envio saiu daqui. */
  dispatched_at: string | null;
  cancel_reason: 'timeout' | 'operator' | null;
  cancel_requested_by: string | null;
  cancel_requested_at: string | null;
  /** Hora (do banco) em que o pedido foi visto fechado depois do encerramento pedido; a espera de 120 s conta daqui. */
  closed_at: string | null;
  created_at: string;
}

export type StoneChargePatch = Partial<Pick<StoneChargeRow,
  'status' | 'external_order_id' | 'external_charge_id' | 'nsu' | 'authorization_code' | 'card_brand' | 'paid_amount_cents' | 'raw_status' | 'raw_status_detail' | 'closed_at'>>;

export type ChargeRefusal = 'claim_required' | 'terminal_inactive' | 'order_not_found' | 'order_closed' | 'invalid_staff' | 'not_found' | 'invalid_reason' | 'not_applicable'
  | 'balance_mismatch' | 'key_in_use' | 'claim_active' | 'mismatch';

/** Recusa do banco (sem reserva, conta fechada, maquininha desativada, operador fora da equipe). Nada foi gravado. */
export class ChargeRefusedError extends Error {
  constructor(readonly code: ChargeRefusal, message: string) {
    super(message);
    this.name = 'ChargeRefusedError';
  }
}

/** Condições extras do UPDATE (além do status lido): quem perde a corrida recebe a linha atual. */
export interface UpdateOptions {
  noCancelRequest?: boolean;
  /** Só grava se o fechamento do pedido ainda não foi visto (closed_at vazio): decisão por leitura velha não atropela um fechamento visto entretanto. */
  noClosed?: boolean;
  /** Só grava se `raw_status_detail` ainda for exatamente o lido (null = vazio): a marca da primeira falha não é reescrita por leitura velha. */
  ifDetail?: string | null;
}

export interface StoneChargeStore {
  findByKey(idempotencyKey: string): Promise<StoneChargeRow | null>;
  /** Abre a cobrança a partir da reserva aberta da chave (tchefood_open_stone_charge). Chave já gravada: devolve a linha que ficou. */
  open(input: { idempotency_key: string; terminal_id: string; staff_id: string }): Promise<StoneChargeRow>;
  /**
   * Recusa pelo plano (tchefood_refuse_stone_charge): grava e encerra sem envio numa transação só e devolve a linha (já
   * enviada: fica como está). Pedido que não confere com a reserva: recusa 'mismatch', sem gravar nada.
   */
  refuse(input: { idempotency_key: string; terminal_id: string; staff_id: string; order_id: string; method: StoneMethod; amount_cents: number }): Promise<StoneChargeRow>;
  /** O único envio da cobrança (tchefood_begin_stone_dispatch): true só para quem ganhou. */
  beginDispatch(row: StoneChargeRow): Promise<boolean>;
  /** Grava só se a cobrança ainda estiver no estado de `row` e não for final. Se outra chamada passou na frente, devolve a linha atual. */
  update(row: StoneChargeRow, patch: StoneChargePatch, opts?: UpdateOptions): Promise<StoneChargeRow>;
  /**
   * Pedido de encerramento (tchefood_request_stone_cancel). 'timeout': o banco confere o prazo pela hora gravada e devolve null se
   * ainda é cedo. Cobrança nunca enviada vira "cancelada" com prova; enviada, só ganha o pedido de encerramento.
   */
  requestCancel(row: StoneChargeRow, reason: 'timeout' | 'operator', staffId: string | null, waitMs: number): Promise<StoneChargeRow | null>;
  /** Fim verificado da revisão manual (tchefood_resolve_stone_charge): PIN conferido no banco. authorized false = PIN errado ou bloqueado. */
  resolve(row: StoneChargeRow, to: StoneChargeStatus, patch: StoneChargePatch, audit: { staff: string; manager_pin: string; reason: string; evidence: Record<string, unknown> }): Promise<{ authorized: boolean; row: StoneChargeRow | null }>;
}

/** Maquininha lida pelo JWT do aparelho (RLS): só aparece se for da loja dele. */
export interface TerminalRecord {
  id: string;
  tenant_id: string;
  serial_number: string;
  acquirer: string;
  online: boolean;
}

export interface ChargeContext {
  store: StoneChargeStore;
  provider: PaymentTerminalProvider;
  /** O plano da loja inclui a maquininha integrada (módulo tef)? Só a cobrança NOVA pergunta. */
  planHasTerminal: () => Promise<boolean>;
  /** Relógio local (ms desde 1970), só para o prazo de espera depois de um encerramento e de um envio sem resposta. */
  nowMs?: () => number;
}

export interface CreateInput {
  idempotency_key: unknown;
  order_id: unknown;
  amount_cents: unknown;
  method: unknown;
  staff_id?: unknown;
}

export type ChargeReply =
  | { status: 'PENDING'; idempotency_key: string; detail: string; awaiting_send?: true }
  | {
      status: 'APPROVED';
      idempotency_key: string;
      nsu: string;
      authorization_code: string;
      card_brand: StoneCardBrand;
      last_four: null;
      terminal_serial: string;
      amount_cents: number;
      method: StoneMethod;
    }
  | { status: 'DECLINED'; idempotency_key: string; reason: string; code?: 'REFUNDED' }
  | { status: 'MANUAL_REVIEW'; idempotency_key: string; reason: string; code: string };

export class ChargeInputError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus = 400) {
    super(message);
    this.name = 'ChargeInputError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9_-]{1,50}$/;
const FINAL: ReadonlySet<StoneChargeStatus> = new Set(['approved', 'rejected', 'cancelled', 'refunded']);
/** Valor máximo de uma cobrança (R$ 100.000,00): protege contra digitação em centavos trocada. */
export const MAX_AMOUNT_CENTS = 10_000_000;
/** O "code" do pedido no Pagar.me aceita até 52 caracteres: a chave (até 50) cabe. */
const CANCEL_KEY_SUFFIX = /-cancel(-\d+)?$/i;

export function validKey(value: unknown): value is string {
  return typeof value === 'string' && KEY.test(value) && !CANCEL_KEY_SUFFIX.test(value) && isValidExternalReference(value);
}

/** Bandeira pelo nome do esquema que a Stone devolve (scheme_name). Outra bandeira não tem código no app: revisão manual. */
export function brandFromScheme(name: string | null | undefined): StoneCardBrand | null {
  switch ((name ?? '').trim().toLowerCase()) {
    case 'visa':
      return 'VISA';
    case 'master':
    case 'mastercard':
      return 'MASTERCARD';
    case 'elo':
      return 'ELO';
    default:
      return null;
  }
}

function expectedType(method: StoneMethod): 'credit_card' | 'debit_card' {
  return method === 'CREDIT' ? 'credit_card' : 'debit_card';
}

export function validateCharge(input: CreateInput): { idempotency_key: string; order_id: string; amount_cents: number; method: StoneMethod; staff_id: string | null } {
  if (!validKey(input.idempotency_key)) throw new ChargeInputError('invalid_key', 'Chave da cobrança inválida (até 50 letras, números, - ou _).');
  if (typeof input.order_id !== 'string' || !UUID.test(input.order_id)) throw new ChargeInputError('invalid_order', 'Conta inválida.');
  const cents = input.amount_cents;
  if (typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_AMOUNT_CENTS) throw new ChargeInputError('invalid_amount', 'Valor inválido.');
  if (input.method !== 'CREDIT' && input.method !== 'DEBIT') throw new ChargeInputError('invalid_method', 'Pela Stone esta versão cobra só crédito à vista e débito.');
  const staff = input.staff_id;
  if (staff !== undefined && staff !== null && (typeof staff !== 'string' || !UUID.test(staff))) throw new ChargeInputError('invalid_staff', 'Operador inválido.');
  return { idempotency_key: input.idempotency_key, order_id: input.order_id, amount_cents: cents, method: input.method, staff_id: (staff as string | null | undefined) ?? null };
}

function sameRequest(row: StoneChargeRow, req: { order_id: string; amount_cents: number; method: StoneMethod }, terminal: TerminalRecord): boolean {
  return row.tenant_id === terminal.tenant_id && row.order_id === req.order_id && row.terminal_id === terminal.id
    && row.amount_cents === req.amount_cents && row.method === req.method && row.external_terminal_id === terminal.serial_number;
}

/** Resposta ao aparelho a partir da linha gravada. */
export function replyFor(row: StoneChargeRow): ChargeReply {
  const key = row.idempotency_key;
  switch (row.status) {
    case 'approved':
      if (!row.nsu || !row.authorization_code || !row.card_brand) {
        return { status: 'MANUAL_REVIEW', idempotency_key: key, code: 'APPROVED_ROW_INCOMPLETE', reason: 'Aprovação gravada sem comprovante completo. Confira no portal da Stone.' };
      }
      return {
        status: 'APPROVED', idempotency_key: key, nsu: row.nsu, authorization_code: row.authorization_code, card_brand: row.card_brand,
        last_four: null, terminal_serial: row.external_terminal_id, amount_cents: row.amount_cents, method: row.method,
      };
    case 'rejected':
      return { status: 'DECLINED', idempotency_key: key, reason: declineReason(row) };
    case 'cancelled':
      if (row.raw_status === 'voided_before_send') return { status: 'DECLINED', idempotency_key: key, reason: 'A cobrança não chegou à maquininha (nada foi cobrado).' };
      return { status: 'DECLINED', idempotency_key: key, reason: 'Cobrança cancelada na maquininha (nada foi cobrado).' };
    case 'refunded':
      return { status: 'DECLINED', idempotency_key: key, code: 'REFUNDED', reason: 'A cobrança foi paga e depois estornada na Stone. Confira no portal da Stone antes de cobrar de novo.' };
    case 'manual_review':
      if (row.raw_status_detail === 'DISPATCH_UNKNOWN') {
        return { status: 'MANUAL_REVIEW', idempotency_key: key, code: 'DISPATCH_UNKNOWN', reason: 'A cobrança foi enviada e a Stone não respondeu. Ela pode ter sido paga: confira no portal da Stone antes de cobrar de novo.' };
      }
      return { status: 'MANUAL_REVIEW', idempotency_key: key, code: row.raw_status_detail ?? 'MANUAL_REVIEW', reason: 'A Stone não confirmou a cobrança por completo. Confira no portal da Stone antes de cobrar de novo.' };
    default:
      if (row.status === 'creating' && !row.dispatched_at && !row.cancel_requested_at && !row.external_order_id) {
        return { status: 'PENDING', idempotency_key: key, detail: 'Enviando para a maquininha.', awaiting_send: true };
      }
      if (row.cancel_requested_at) return { status: 'PENDING', idempotency_key: key, detail: 'Encerrando a cobrança. Aguarde a maquininha largar o pedido.' };
      return { status: 'PENDING', idempotency_key: key, detail: row.status === 'at_terminal' ? 'Aguardando o cartão na maquininha.' : 'Enviando para a maquininha.' };
  }
}

function declineReason(row: StoneChargeRow): string {
  const raw = row.raw_status ?? '';
  if (raw.startsWith('create_failed:')) {
    const code = raw.slice('create_failed:'.length);
    if (code === 'terminal_busy') return 'A maquininha já tem outra cobrança na fila. Finalize ou cancele nela e tente de novo.';
    if (code === 'unauthorized') return 'Chave da Stone recusada. Confira a Secret Key da loja.';
    if (code === 'invalid_request') return 'A Stone recusou o pedido (confira o número de série da maquininha).';
    return 'A Stone recusou o pedido de cobrança (nada foi cobrado).';
  }
  return `Transação recusada${row.raw_status_detail ? ` (${row.raw_status_detail})` : ''}.`;
}

/** Erros da criação que provam que ESTE pedido não criou ordem no Pagar.me. */
function definiteCreateFailure(error: unknown): string | null {
  if (!(error instanceof PaymentTerminalProviderError) || error.outcomeUnknown) return null;
  return error.code;
}

/** Quanto esperar depois do pedido de encerramento antes de gravar "cancelada": a maquininha larga o pedido em até ~1 minuto. */
export const CANCEL_SETTLE_MS = 120_000;
/** Quanto esperar por um pedido de criação sem resposta (que ainda pode aparecer na listagem) antes de ir para revisão manual. */
export const UNKNOWN_GRACE_MS = 90_000;
/** Prazo de espera do cartão, igual ao do app: encerrar por "timeout", sem operador, só depois dele (relógio do banco). */
export const SERVER_TIMEOUT_MS = 120_000;
const MAX_REASON = 500;

function now(ctx: ChargeContext): number {
  return ctx.nowMs ? ctx.nowMs() : Date.now();
}

function clip(value: string | null, max: number): string | null {
  return value !== null && value.length > max ? value.slice(0, max) : value;
}

async function reread(ctx: ChargeContext, row: StoneChargeRow): Promise<StoneChargeRow> {
  const fresh = await ctx.store.findByKey(row.idempotency_key);
  if (!fresh) throw new Error('Cobrança sumiu durante o envio.');
  return fresh;
}

function toReview(ctx: ChargeContext, row: StoneChargeRow, detail: string, rawStatus: string | null = null, opts?: UpdateOptions): Promise<StoneChargeRow> {
  return ctx.store.update(row, { status: 'manual_review', raw_status: clip(rawStatus, 50), raw_status_detail: clip(detail, 80) }, opts);
}

/**
 * Cria (ou retoma) a cobrança e devolve o estado atual. A cobrança nasce da reserva aberta da chave; o pedido do aparelho
 * (conta, valor e forma) precisa ser exatamente o da reserva.
 */
export async function startCharge(ctx: ChargeContext, terminal: TerminalRecord, input: CreateInput): Promise<ChargeReply> {
  const req = validateCharge(input);
  if (terminal.acquirer !== 'STONE') throw new ChargeInputError('not_stone', 'Esta maquininha não é Stone.');
  if (!terminal.serial_number.trim()) throw new ChargeInputError('terminal_without_serial', 'Maquininha sem o número de série da Stone.');
  const existing = await ctx.store.findByKey(req.idempotency_key);
  if (existing) {
    if (!sameRequest(existing, req, terminal)) throw new ChargeInputError('idempotency_conflict', 'Esta chave já foi usada em outra cobrança.', 409);
    // Repetição do pedido de criação (resposta anterior perdida): este pode mandar o único envio, se ainda não saiu, e só
    // com a maquininha ativa (o banco também confere ao autorizar o envio). Cobrança já enviada só consulta.
    if (!FINAL.has(existing.status) && !existing.dispatched_at && !existing.external_order_id && terminal.online !== true) {
      throw new ChargeInputError('terminal_inactive', 'Esta maquininha está desativada na loja. Nada foi cobrado: ative na Retaguarda ou use outra.', 409);
    }
    return replyFor(await resume(ctx, existing, true));
  }
  if (!req.staff_id) throw new ChargeInputError('invalid_staff', 'Informe quem está cobrando.', 403);
  if (terminal.online !== true) throw new ChargeInputError('terminal_inactive', 'Esta maquininha está desativada na loja. Nada foi cobrado: ative na Retaguarda ou use outra.', 409);
  // Plano sem maquininha integrada: recusa comercial, sem envio. O que já foi criado (ramo acima), consulta, encerramento e
  // conferência seguem em qualquer plano.
  if (!(await ctx.planHasTerminal())) return refuseForPlan(ctx, terminal, req, req.staff_id);
  const inserted = await openCharge(ctx, terminal, req.idempotency_key, req.staff_id);
  // A cobrança é a da reserva: se o aparelho pediu outra conta, valor ou forma, nada vai à maquininha por este pedido.
  if (!sameRequest(inserted, req, terminal)) throw new ChargeInputError('idempotency_conflict', 'A cobrança não confere com a reserva desta chave (conta, valor ou forma).', 409);
  return replyFor(await resume(ctx, inserted, true));
}

/** Grava a cobrança da reserva da chave (ou devolve a que já está gravada). */
async function openCharge(ctx: ChargeContext, terminal: TerminalRecord, key: string, staffId: string): Promise<StoneChargeRow> {
  try {
    return await ctx.store.open({ idempotency_key: key, terminal_id: terminal.id, staff_id: staffId });
  } catch (error) {
    if (error instanceof ChargeRefusedError) throw new ChargeInputError(error.code, error.message, error.code === 'invalid_staff' ? 403 : 409);
    throw error;
  }
}

/**
 * Recusa pelo plano (tchefood_refuse_stone_charge, numa transação): a chave fica com uma cobrança encerrada sem envio, e
 * só então o aparelho ouve que nada foi cobrado. Se a cobrança já saiu por outro pedido, a resposta é o estado dela.
 */
async function refuseForPlan(ctx: ChargeContext, terminal: TerminalRecord, req: ReturnType<typeof validateCharge>, staffId: string): Promise<ChargeReply> {
  const conflict = () => new ChargeInputError('idempotency_conflict', 'A cobrança não confere com a reserva desta chave (conta, valor ou forma).', 409);
  let row: StoneChargeRow;
  try {
    row = await ctx.store.refuse({ idempotency_key: req.idempotency_key, terminal_id: terminal.id, staff_id: staffId, order_id: req.order_id, method: req.method, amount_cents: req.amount_cents });
  } catch (error) {
    if (error instanceof ChargeRefusedError && error.code === 'mismatch') throw conflict();
    if (error instanceof ChargeRefusedError) throw new ChargeInputError(error.code, error.message, error.code === 'invalid_staff' ? 403 : 409);
    throw error;
  }
  if (!sameRequest(row, req, terminal)) throw conflict();
  if (row.status === 'cancelled' && row.raw_status === 'voided_before_send') {
    throw new ChargeInputError('plan_without_terminal', 'O plano desta loja não inclui a maquininha integrada. Nada foi cobrado: receba de outra forma.', 409);
  }
  return replyFor(row);
}

/** Consulta: reconsulta a cobrança na Stone. Nunca inicia a cobrança: sem envio gravado, não manda nada. */
export async function pollCharge(ctx: ChargeContext, row: StoneChargeRow): Promise<ChargeReply> {
  return replyFor(await resume(ctx, row, false));
}

async function resume(ctx: ChargeContext, row: StoneChargeRow, allowFirst: boolean): Promise<StoneChargeRow> {
  if (FINAL.has(row.status)) return row;
  if (!row.external_order_id) return sendCreate(ctx, row, allowFirst);
  return refreshCharge(ctx, row);
}

/**
 * Manda o pedido à Stone UMA vez. Só a criação (allowFirst) pode mandar, e só quem ganha o UPDATE do banco. Depois do
 * envio nunca há outro POST: o que resta é achar o pedido pela referência ou, passado o prazo, a revisão manual.
 */
async function sendCreate(ctx: ChargeContext, row: StoneChargeRow, allowFirst: boolean): Promise<StoneChargeRow> {
  if (row.status !== 'creating' || row.external_order_id) return row;
  if (row.cancel_requested_at) return recoverSent(ctx, row);
  if (row.dispatched_at) return recoverSent(ctx, row);
  // Consulta não inicia cobrança.
  if (!allowFirst) return row;
  const won = await ctx.store.beginDispatch(row);
  if (!won) return reread(ctx, row);
  let order: PaymentTerminalChargeResult;
  try {
    order = await ctx.provider.createCharge({
      externalTerminalId: row.external_terminal_id,
      amountCents: row.amount_cents,
      idempotencyKey: row.idempotency_key,
      externalReference: row.idempotency_key,
      method: row.method === 'CREDIT' ? 'credit' : 'debit',
      installments: 1,
      description: 'Tchê Food',
    });
  } catch (error) {
    const failure = definiteCreateFailure(error);
    // Recusa definitiva do PRIMEIRO envio: nenhum pedido foi criado.
    if (failure) return recordCreateFailure(ctx, row, failure);
    // Resultado desconhecido: o pedido pode ter sido criado. Nunca se repete o envio.
    return recoverSent(ctx, await reread(ctx, row));
  }
  return attachAndApply(ctx, await reread(ctx, row), order);
}

/**
 * Grava a recusa definitiva do PRIMEIRO envio (nenhum pedido foi criado). Cancelamento concorrente que já levou a cobrança
 * para a revisão manual: a recusa fica gravada como prova (create_failed) SEM tirar a cobrança da revisão; o gerente a resolve
 * na conferência (PIN, motivo e auditoria). O UPDATE só vale se ninguém mudou o estado desde a leitura: quem perde a corrida
 * recebe a linha atual, que é conferida (a prova precisa estar gravada) e regravada até 3 vezes. Estado final, ou pedido já
 * ligado, nunca se sobrescreve.
 */
async function recordCreateFailure(ctx: ChargeContext, row: StoneChargeRow, failure: string): Promise<StoneChargeRow> {
  const proof = clip(`create_failed:${failure}`, 50);
  let current = await reread(ctx, row);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (FINAL.has(current.status) || current.external_order_id) return current;
    const written = await ctx.store.update(current, current.status === 'manual_review' ? { raw_status: proof } : { status: 'rejected', raw_status: proof });
    if (FINAL.has(written.status) || written.external_order_id || written.raw_status === proof) return written;
    current = written;
  }
  return current;
}

/** Divergências que dizem que o pedido NÃO é desta cobrança (não se liga). */
const IDENTITY_MISMATCH = new Set(['ORDER_WITHOUT_ID', 'ORDER_ID_TOO_LONG', 'WITHOUT_REFERENCE', 'REFERENCE_MISMATCH', 'AMOUNT_MISMATCH', 'TERMINAL_MISMATCH']);

/** Liga o pedido devolvido à cobrança (duas tentativas) e confere o estado dele. */
async function attachAndApply(ctx: ChargeContext, row: StoneChargeRow, order: PaymentTerminalChargeResult, attempt = 0): Promise<StoneChargeRow> {
  if (FINAL.has(row.status)) return row;
  // A resposta do envio chegou depois de a cobrança ir para a revisão manual: o pedido legítimo (identidade conferida) não
  // se perde. Liga o identificador sem sair da revisão e, com encerramento pedido, fecha o pedido.
  if (row.status === 'manual_review') return closeOrderInReview(ctx, row, order);
  // O pedido só se liga depois de provado que é desta cobrança (referência, valor e maquininha): o banco não deixa trocar
  // o pedido ligado, então um pedido errado ligado trancaria a conciliação. O divergente fica como evidência.
  const identity = judgeOrder(row, order);
  if (identity.kind === 'mismatch' && IDENTITY_MISMATCH.has(identity.code)) {
    console.error('[stone-charge] pedido divergente não ligado', row.idempotency_key, order.externalOrderId, identity.code);
    return ctx.store.update(row, { status: 'manual_review', raw_status: clip(`diverging_order:${order.externalOrderId}`, 50), raw_status_detail: identity.code });
  }
  // Identidade provisória: pedido que não devolve a maquininha ainda não provou ser desta. Não se liga (o banco não deixa
  // trocar o pedido ligado): fica como evidência e a próxima leitura (por referência) o liga quando a maquininha vier.
  if (identity.kind === 'mismatch' && identity.code === 'ORDER_WITHOUT_TERMINAL') {
    return ctx.store.update(row, { raw_status: clip(`provisional_order:${order.externalOrderId}`, 50), raw_status_detail: 'ORDER_WITHOUT_TERMINAL' });
  }
  const patch: StoneChargePatch = { external_order_id: order.externalOrderId, status: row.status === 'creating' ? 'pending' : row.status, raw_status: clip(order.rawStatus, 50) };
  let linked: StoneChargeRow;
  try {
    linked = await ctx.store.update(row, patch);
  } catch {
    try {
      linked = await ctx.store.update(row, patch);
    } catch (error) {
      // O banco não gravou o pedido e ele está vivo na maquininha. Pede o fechamento (o cartão que passar antes ainda
      // aparece na reconsulta pela referência) e deixa a consulta seguinte achar o pedido.
      await ctx.provider.cancelCharge(order.externalOrderId, { idempotencyKey: `${row.idempotency_key}-cancel` }).catch(() => undefined);
      console.error('[stone-charge] pedido sem registro', row.idempotency_key, order.externalOrderId);
      throw error;
    }
  }
  if (!linked.external_order_id) {
    // O UPDATE perdeu a corrida (outra consulta mudou o estado entre a leitura e a ligação) e NADA foi ligado: não há segundo
    // pedido. O pedido legítimo não se cancela nem se perde: em revisão manual liga o identificador (e fecha, se pedido);
    // em outro estado ainda aberto tenta de novo com a linha atual (poucas vezes); sem sucesso, a próxima leitura o acha.
    if (FINAL.has(linked.status)) return linked;
    if (linked.status === 'manual_review') return closeOrderInReview(ctx, linked, order);
    if (attempt < 2) return attachAndApply(ctx, linked, order, attempt + 1);
    return linked;
  }
  if (linked.external_order_id !== order.externalOrderId) {
    // A cobrança já tem OUTRO pedido: este não pode ficar esperando cartão sem registro.
    await ctx.provider.cancelCharge(order.externalOrderId, { idempotencyKey: `${row.idempotency_key}-cancel-2` }).catch(() => undefined);
    console.error('[stone-charge] segundo pedido para a mesma chave', row.idempotency_key, linked.external_order_id, order.externalOrderId);
    return FINAL.has(linked.status) ? linked : toReview(ctx, linked, 'ORDER_ID_CHANGED', `second_order:${order.externalOrderId}`);
  }
  if (FINAL.has(linked.status)) return linked;
  return applyOrder(ctx, linked, order);
}

/**
 * Cobrança enviada e sem pedido conhecido: procura o pedido pela referência. Achou = segue com ele. Não achou (ou a
 * listagem falhou): dentro do prazo continua "creating" (o pedido pode ainda aparecer); passado o prazo, ou com
 * encerramento pedido, revisão manual segurando o saldo. Nunca recusa, nunca repete o envio.
 */
async function recoverSent(ctx: ChargeContext, row: StoneChargeRow): Promise<StoneChargeRow> {
  if (row.status !== 'creating' || row.external_order_id) return row;
  if (!row.dispatched_at) {
    // Encerramento pedido antes de qualquer envio: o banco já cancelou com prova (tchefood_request_stone_cancel); aqui só relê.
    return reread(ctx, row);
  }
  let found: PaymentTerminalChargeResult | null = null;
  try {
    found = await ctx.provider.findChargeByReference?.(row.idempotency_key, { createdAt: row.created_at }) ?? null;
  } catch {
    found = null;
  }
  const sentAt = Date.parse(row.dispatched_at);
  const waited = Number.isFinite(sentAt) ? now(ctx) - sentAt : Number.POSITIVE_INFINITY;
  const overdue = Boolean(row.cancel_requested_at) || waited >= UNKNOWN_GRACE_MS;
  if (found) {
    if (found.externalReference !== row.idempotency_key) return toReview(ctx, row, 'REFERENCE_MISMATCH', found.externalOrderId);
    const attached = await attachAndApply(ctx, row, found);
    // Pedido de identidade provisória (sem maquininha) não liga: não pode segurar a cobrança em "creating" para sempre.
    // Passado o prazo, ou com encerramento pedido, revisão manual SEM ligar o pedido e segurando a reserva.
    if (overdue && attached.status === 'creating' && !attached.external_order_id) return toReview(ctx, attached, 'ORDER_WITHOUT_TERMINAL', attached.raw_status);
    return attached;
  }
  if (overdue) return toReview(ctx, row, 'DISPATCH_UNKNOWN');
  return row;
}

/** Marca da primeira falha de leitura do pedido ligado (em raw_status_detail; a próxima leitura boa a apaga). */
const READ_FAILED = 'read_failed:';

/**
 * Pedido ligado que a Stone não devolve: uma falha isolada só é anotada (hora da primeira). Falhando sem parar por
 * UNKNOWN_GRACE_MS, o resultado é incerto: revisão manual, com o pedido, a reserva e o encerramento pedido preservados,
 * sem novo envio. A resolução continua sendo a do gerente, com PIN e a prova da Stone.
 */
async function unreadable(ctx: ChargeContext, row: StoneChargeRow): Promise<StoneChargeRow> {
  if (FINAL.has(row.status) || row.status === 'manual_review') return row;
  const marked = row.raw_status_detail?.startsWith(READ_FAILED) ? Number(row.raw_status_detail.slice(READ_FAILED.length)) : NaN;
  if (!Number.isFinite(marked)) {
    try {
      // Só grava se ninguém marcou antes: a marca da PRIMEIRA falha vale (consulta com leitura velha não a reinicia).
      return await ctx.store.update(row, { raw_status_detail: `${READ_FAILED}${now(ctx)}` }, { ifDetail: row.raw_status_detail });
    } catch {
      return row;
    }
  }
  if (now(ctx) - marked < UNKNOWN_GRACE_MS) return row;
  // Só se a marca lida ainda é a que está gravada: leitura boa que a apagou, entretanto, desfaz a decisão.
  return toReview(ctx, row, 'ORDER_UNREADABLE', row.raw_status, { ifDetail: row.raw_status_detail });
}

/** Só reconsulta o pedido que já existe; nunca manda pedido. */
async function refreshCharge(ctx: ChargeContext, row: StoneChargeRow, cancelTried = false): Promise<StoneChargeRow> {
  if (FINAL.has(row.status) || !row.external_order_id) return row;
  let order: PaymentTerminalChargeResult;
  try {
    order = await ctx.provider.getCharge(row.external_order_id);
  } catch {
    return unreadable(ctx, row);
  }
  return applyOrder(ctx, row, order, cancelTried);
}

type Verdict =
  | { kind: 'status'; status: Exclude<StoneChargeStatus, 'creating' | 'manual_review'>; patch: StoneChargePatch }
  | { kind: 'mismatch'; code: string; patch: StoneChargePatch };

/**
 * Veredito sobre o pedido da Stone para esta cobrança, sem gravar nada. É a ÚNICA conferência de aprovação: a consulta
 * normal (applyOrder) e a conferência da revisão manual (reconcileCharge) usam esta mesma função.
 */
/** Identificador do pedido cabe na coluna (VARCHAR(100)); maior que isso nunca é gravado nem cortado. */
const MAX_ORDER_ID = 100;

/**
 * Identidade do pedido da Stone para esta cobrança: referência, valor, maquininha e identificador. Devolve o código da
 * divergência ou null. Pedido ainda NÃO ligado à cobrança precisa trazer a maquininha: sem ela a identidade é provisória
 * (ORDER_WITHOUT_TERMINAL) e o pedido não se liga nem vira fim (aprovado, recusado ou cancelado) por nenhum caminho.
 */
export function orderIdentityProblem(row: StoneChargeRow, order: PaymentTerminalChargeResult): string | null {
  if (order.externalOrderId === null || order.externalOrderId === '') return 'ORDER_WITHOUT_ID';
  if (order.externalOrderId.length > MAX_ORDER_ID) return 'ORDER_ID_TOO_LONG';
  if (order.externalReference !== row.idempotency_key) return order.externalReference === null ? 'WITHOUT_REFERENCE' : 'REFERENCE_MISMATCH';
  if (order.amountCents !== row.amount_cents) return 'AMOUNT_MISMATCH';
  if (order.externalTerminalId !== null && order.externalTerminalId.toUpperCase() !== row.external_terminal_id.toUpperCase()) return 'TERMINAL_MISMATCH';
  if (order.externalTerminalId === null && !row.external_order_id) return 'ORDER_WITHOUT_TERMINAL';
  return null;
}

function judgeOrder(row: StoneChargeRow, order: PaymentTerminalChargeResult): Verdict {
  const base: StoneChargePatch = {
    ...(order.externalOrderId !== null && order.externalOrderId.length <= MAX_ORDER_ID ? { external_order_id: order.externalOrderId } : {}),
    raw_status: clip(order.rawStatus, 50),
    raw_status_detail: clip(order.rawStatusDetail, 80),
    paid_amount_cents: order.paidAmountCents,
    // Identificador maior que a coluna nunca é gravado nem cortado: a divergência (CHARGE_ID_TOO_LONG) o aponta.
    ...(order.externalPaymentId !== null && order.externalPaymentId.length <= 50 ? { external_charge_id: order.externalPaymentId } : {}),
  };
  const mismatch = (code: string): Verdict => ({ kind: 'mismatch', code, patch: { ...base, raw_status_detail: code } });
  // Identidade do pedido: UMA conferência, a mesma na criação, na consulta, no encerramento e na conferência do gerente.
  // Pedido ainda não ligado só vale com referência, valor E maquininha ecoada (nunca truncar o identificador).
  const identity = orderIdentityProblem(row, order);
  if (identity) return mismatch(identity);

  switch (order.status) {
    case 'pending':
    case 'at_terminal':
      return { kind: 'status', status: order.status, patch: base };
    case 'cancelled':
      // Pedido fechado sem nenhuma charge: a referência já foi conferida acima.
      return { kind: 'status', status: 'cancelled', patch: base };
    case 'rejected':
    case 'refunded':
      // Fim que libera a reserva: com charge, a maquininha ecoada precisa estar presente e ser a desta cobrança.
      if (order.externalTerminalId === null) return mismatch('FINAL_WITHOUT_TERMINAL');
      return { kind: 'status', status: order.status, patch: base };
    case 'expired':
    case 'manual_review':
      return mismatch('PROVIDER_STATUS_UNCERTAIN');
    case 'approved':
      break;
  }
  // Aprovação: maquininha ecoada e igual, valor pago igual, forma certa, à vista, e o comprovante inteiro.
  if (order.externalTerminalId === null) return mismatch('APPROVED_WITHOUT_TERMINAL');
  if (order.paidAmountCents !== row.amount_cents) return mismatch('PAID_AMOUNT_MISMATCH');
  if (order.paymentMethodType !== expectedType(row.method)) return mismatch('METHOD_MISMATCH');
  // À vista precisa estar PROVADO: crédito sem a quantidade de parcelas não aprova (INSTALLMENTS_UNKNOWN). Débito não tem
  // parcelas: ausente vale, mas mais de uma nunca.
  if (row.method === 'CREDIT' ? order.installments !== 1 : order.installments !== null && order.installments !== 1) {
    return mismatch(row.method === 'CREDIT' && order.installments === null ? 'INSTALLMENTS_UNKNOWN' : 'INSTALLMENTS_MISMATCH');
  }
  const charge = (order.externalPaymentId ?? '').trim();
  const nsu = (order.nsu ?? '').trim();
  const authorization = (order.authorizationCode ?? '').trim();
  if (!charge) return mismatch('APPROVED_WITHOUT_CHARGE');
  if (!nsu) return mismatch('APPROVED_WITHOUT_NSU');
  // Identificador financeiro nunca é cortado: maior que a coluna, vai para a conferência com o valor inteiro na Stone.
  if (nsu.length > 50) return mismatch('NSU_TOO_LONG');
  if (charge.length > 50) return mismatch('CHARGE_ID_TOO_LONG');
  if (!/^[A-Za-z0-9]{1,20}$/.test(authorization)) return mismatch('APPROVED_WITHOUT_AUTHORIZATION');
  const brand = brandFromScheme(order.cardBrand);
  if (!brand) return mismatch('UNSUPPORTED_BRAND');
  return {
    kind: 'status', status: 'approved',
    patch: { ...base, external_charge_id: charge, nsu, authorization_code: authorization, card_brand: brand, paid_amount_cents: order.paidAmountCents },
  };
}

/** Depois de aprovada e gravada: pedido pago aberto ocupa a fila da maquininha (limite de 30). Fechar não muda o dinheiro. */
async function closeAfterApproval(ctx: ChargeContext, row: StoneChargeRow): Promise<void> {
  if (row.status !== 'approved' || !row.external_order_id || !ctx.provider.closeApprovedOrder) return;
  try {
    await ctx.provider.closeApprovedOrder(row.external_order_id);
  } catch (error) {
    // O pagamento já está gravado; o pedido aberto só atrapalha a fila. A próxima passagem pela revisão ou o webhook fecham.
    console.error('[stone-charge] pedido pago não fechado', row.idempotency_key, error instanceof PaymentTerminalProviderError ? error.code : 'erro');
  }
}

/** Encerramento pedido e pedido ainda aberto depois deste prazo: não se sabe se fechou (CANCEL_UNCONFIRMED). */
export const CANCEL_UNCONFIRMED_MS = CANCEL_SETTLE_MS;

async function applyOrder(ctx: ChargeContext, row: StoneChargeRow, order: PaymentTerminalChargeResult, cancelTried = false): Promise<StoneChargeRow> {
  // Revisão manual só sai pela conferência do gerente (reconcileCharge): a consulta não grava nada nela.
  if (row.status === 'manual_review') return row;
  if (row.external_order_id && order.externalOrderId !== row.external_order_id) return toReview(ctx, row, 'ORDER_ID_CHANGED', order.rawStatus);
  let verdict = judgeOrder(row, order);
  // Encerramento pedido e o pedido segue aberto: o pedido de fechamento pode ter falhado. Tenta de novo (mesma chave de
  // idempotência), relê e, se passado o prazo sem prova de fechamento, revisão manual (reserva e pedido preservados;
  // um pagamento que apareça depois continua reconhecível pelo gerente). Nunca reenvia a criação nem marca fechamento sem prova.
  if (verdict.kind === 'status' && (verdict.status === 'pending' || verdict.status === 'at_terminal') && row.cancel_requested_at && !row.closed_at && row.external_order_id) {
    if (!cancelTried) {
      try {
        await ctx.provider.cancelCharge(row.external_order_id, { idempotencyKey: `${row.idempotency_key}-cancel` });
      } catch {
        // Segue aberto: o prazo abaixo decide.
      }
      try {
        const again = await ctx.provider.getCharge(row.external_order_id);
        if (again.externalOrderId === row.external_order_id) {
          order = again;
          verdict = judgeOrder(row, order);
        }
      } catch {
        // Sem releitura: vale a leitura anterior.
      }
    }
    const asked = Date.parse(row.cancel_requested_at);
    if (verdict.kind === 'status' && (verdict.status === 'pending' || verdict.status === 'at_terminal') && Number.isFinite(asked) && now(ctx) - asked >= CANCEL_UNCONFIRMED_MS) {
      return toReview(ctx, row, 'CANCEL_UNCONFIRMED', row.raw_status ?? order.rawStatus, { noClosed: true });
    }
  }
  if (verdict.kind === 'mismatch') return ctx.store.update(row, { ...verdict.patch, status: 'manual_review' });
  // "Cancelada" só 120 s depois de o pedido ser visto fechado, qualquer que seja quem o fechou (pedido de encerramento,
  // contingência de gravação, expiração do provedor): até lá o cliente ainda pode passar o cartão e o pagamento vence.
  // A hora do primeiro fechamento visto é a do banco; o banco também recusa "cancelada" antes do prazo.
  if (verdict.status === 'cancelled' && !settled(ctx, row)) {
    const hold: StoneChargePatch = { ...verdict.patch, status: row.status === 'creating' ? 'pending' : row.status };
    if (!row.closed_at) hold.closed_at = new Date(now(ctx)).toISOString();
    return ctx.store.update(row, hold);
  }
  const written = await ctx.store.update(row, { ...verdict.patch, status: verdict.status });
  await closeAfterApproval(ctx, written);
  return written;
}

/** Esperou o bastante depois de o pedido ser visto fechado? Sem fechamento visto, não (o encerramento pedido não prova que fechou). */
function settled(ctx: ChargeContext, row: StoneChargeRow): boolean {
  const closed = Date.parse(row.closed_at ?? '');
  return Number.isFinite(closed) && now(ctx) - closed >= CANCEL_SETTLE_MS;
}

export interface CancelInput {
  reason: unknown;
  staff_id?: unknown;
  order_id?: unknown;
  amount_cents?: unknown;
  method?: unknown;
}

export type CancelRequest = { reason: 'timeout'; staff_id: null } | { reason: 'operator'; staff_id: string };

/** "timeout": o servidor confere o prazo pela hora gravada. "operator": exige o operador (conferido no banco). */
export function validateCancel(input: CancelInput): CancelRequest {
  if (input.reason === 'timeout') return { reason: 'timeout', staff_id: null };
  if (input.reason !== 'operator') throw new ChargeInputError('invalid_reason', 'Motivo do encerramento inválido.');
  if (typeof input.staff_id !== 'string' || !UUID.test(input.staff_id)) throw new ChargeInputError('invalid_staff', 'Informe quem está encerrando a cobrança.');
  return { reason: 'operator', staff_id: input.staff_id };
}

function matchesRow(row: StoneChargeRow, input: CancelInput): boolean {
  return row.order_id === input.order_id && row.amount_cents === input.amount_cents && row.method === input.method;
}

/**
 * Encerra a tentativa: pede ao Pagar.me que feche o pedido sem pagamento e devolve o estado reconsultado. Não estorna:
 * cobrança já paga continua paga. "Cancelada" só é gravada depois de CANCEL_SETTLE_MS (a maquininha larga o pedido em até
 * ~1 minuto). Cobrança enviada sem pedido conhecido nunca vira recusa: procura o pedido pela referência e, não achando,
 * vai para revisão manual segurando o saldo.
 */
export async function cancelCharge(ctx: ChargeContext, row: StoneChargeRow, input: CancelInput): Promise<ChargeReply> {
  const req = validateCancel(input);
  if (!matchesRow(row, input)) throw new ChargeInputError('idempotency_conflict', 'O encerramento não confere com a cobrança (conta, valor ou forma).', 409);
  if (FINAL.has(row.status)) return replyFor(row);
  const requested = await ctx.store.requestCancel(row, req.reason, req.staff_id, SERVER_TIMEOUT_MS);
  if (!requested) throw new ChargeInputError('too_early', 'A cobrança ainda está no prazo de espera do cartão.', 409);
  let current = requested;
  if (FINAL.has(current.status) || !current.cancel_requested_at) return replyFor(current);
  // Em revisão manual o encerramento pedido ainda fecha o pedido legítimo na Stone (sem sair da revisão e sem novo envio).
  if (current.status === 'manual_review') return replyFor(await closeOrderInReview(ctx, current));
  if (!current.external_order_id) {
    // Nunca enviada: o banco já cancelou com prova. Enviada sem resposta: acha o pedido ou revisão manual.
    current = await recoverSent(ctx, current);
    if (!current.external_order_id || FINAL.has(current.status) || current.status === 'manual_review') return replyFor(current);
  }
  try {
    // O retorno é só um PEDIDO de fechamento (pode vir "cancellation_pending"): não prova que o pedido fechou, então nada de
    // closed_at aqui. A espera de 120 s só começa quando a leitura do pedido o mostra fechado (applyOrder/reconcileCharge).
    await ctx.provider.cancelCharge(current.external_order_id!, { idempotencyKey: `${current.idempotency_key}-cancel` });
  } catch {
    // Não cancelável (já pago, em andamento) ou erro: a reconsulta abaixo diz o que vale.
  }
  return replyFor(await refreshCharge(ctx, current, true));
}

/**
 * Cobrança em revisão manual com encerramento pedido: se o pedido que a Stone mostra é desta cobrança (identidade conferida)
 * e ainda aberto (na fila ou na maquininha), pede o fechamento dele. Nunca envia pedido novo, nunca sai da revisão manual e
 * nunca grava "cancelada": só registra a hora em que a leitura mostra o pedido fechado (com o pedido ligado), e é dali que
 * contam os 120 s. O pagamento que aparecer nesse intervalo continua valendo e o fim definitivo continua sendo o do gerente.
 */
async function closeOrderInReview(ctx: ChargeContext, start: StoneChargeRow, known?: PaymentTerminalChargeResult): Promise<StoneChargeRow> {
  let row = start;
  if (row.status !== 'manual_review' || row.closed_at) return row;
  const read = async (): Promise<PaymentTerminalChargeResult | null> => {
    try {
      return row.external_order_id
        ? await ctx.provider.getCharge(row.external_order_id)
        : await ctx.provider.findChargeByReference?.(row.idempotency_key, { createdAt: row.created_at }) ?? null;
    } catch {
      return null;
    }
  };
  let order = known ?? await read();
  if (!order || (row.external_order_id && order.externalOrderId !== row.external_order_id)) return row;
  if (orderIdentityProblem(row, order)) return row;
  // Identidade provada: liga o identificador (sem sair da revisão). Daqui em diante toda leitura é pelo identificador, não
  // pela busca por referência (que pode não achar o pedido). O banco não deixa trocar o pedido ligado.
  if (!row.external_order_id) {
    try {
      row = await ctx.store.update(row, { external_order_id: order.externalOrderId });
    } catch {
      return row;
    }
    if (row.external_order_id !== order.externalOrderId || row.status !== 'manual_review') return row;
  }
  if (!row.cancel_requested_at) return row;
  let verdict = judgeOrder(row, order);
  if (verdict.kind === 'status' && (verdict.status === 'pending' || verdict.status === 'at_terminal')) {
    try {
      await ctx.provider.cancelCharge(order.externalOrderId, { idempotencyKey: `${row.idempotency_key}-cancel` });
    } catch {
      // Não cancelável ou erro: a releitura diz o que vale.
    }
    const again = await read();
    if (!again || again.externalOrderId !== order.externalOrderId || orderIdentityProblem(row, again)) return row;
    order = again;
    verdict = judgeOrder(row, order);
  }
  if (verdict.kind === 'status' && verdict.status === 'cancelled') {
    return ctx.store.update(row, { closed_at: new Date(now(ctx)).toISOString() });
  }
  return row;
}

export interface ReconcileInput {
  idempotency_key: unknown;
  staff_id?: unknown;
  manager_pin?: unknown;
  reason_text?: unknown;
}

export interface ReconcileRequest {
  idempotency_key: string;
  staff_id: string;
  manager_pin: string;
  reason: string;
}

export function validateReconcile(input: ReconcileInput): ReconcileRequest {
  if (!validKey(input.idempotency_key)) throw new ChargeInputError('invalid_key', 'Chave da cobrança inválida.');
  if (typeof input.staff_id !== 'string' || !UUID.test(input.staff_id)) throw new ChargeInputError('invalid_staff', 'Informe quem está pedindo a conferência.');
  if (typeof input.manager_pin !== 'string' || !/^\d{4,8}$/.test(input.manager_pin)) throw new ChargeInputError('manager_required', 'A conferência exige o PIN do gerente.', 403);
  const reason = typeof input.reason_text === 'string' ? input.reason_text.trim() : '';
  if (reason.length < 10) throw new ChargeInputError('invalid_reason', 'Informe o motivo (mínimo 10 caracteres).');
  if (reason.length > MAX_REASON) throw new ChargeInputError('invalid_reason', `Motivo longo demais (máximo ${MAX_REASON} caracteres).`);
  return { idempotency_key: input.idempotency_key, staff_id: input.staff_id, manager_pin: input.manager_pin, reason };
}

/**
 * Conferência da cobrança em revisão manual: lê o pedido na Stone (pelo pedido gravado ou, sem ele, pela referência) e só
 * grava o fim que a Stone PROVA agora (aprovada com o comprovante completo, recusada, cancelada depois da espera, estornada),
 * com o PIN de gerente conferido no banco. O que a Stone ainda não decidiu, ou não bate, segue em revisão (e não gasta PIN).
 */
export async function reconcileCharge(ctx: ChargeContext, input: ReconcileInput): Promise<ChargeReply> {
  const req = validateReconcile(input);
  let row = await ctx.store.findByKey(req.idempotency_key);
  if (!row) throw new ChargeInputError('not_found', 'Cobrança não encontrada nesta loja.', 404);
  if (row.status !== 'manual_review') return replyFor(row);
  const foundBy = row.external_order_id ? 'order' : 'reference';
  let order: PaymentTerminalChargeResult | null = null;
  try {
    order = row.external_order_id
      ? await ctx.provider.getCharge(row.external_order_id)
      : await ctx.provider.findChargeByReference?.(row.idempotency_key, { createdAt: row.created_at }) ?? null;
  } catch {
    order = null;
  }
  if (!order) {
    // Recusa definitiva da criação gravada como prova (cancelamento concorrente levou a cobrança à revisão): nenhum pedido
    // foi criado, então o gerente pode confirmar a recusa. Sem prova gravada, segue em revisão.
    if (!row.external_order_id && row.raw_status?.startsWith('create_failed:')) {
      const proven = await ctx.store.resolve(row, 'rejected', {}, {
        staff: req.staff_id, manager_pin: req.manager_pin, reason: req.reason,
        evidence: { operation: row.raw_status, provider_status: row.raw_status, provider_detail: null, found_by: 'create_failed' },
      });
      if (!proven.authorized) throw new ChargeInputError('manager_denied', 'PIN de gerente incorreto ou bloqueado. Nada foi conferido.', 403);
      return replyFor(proven.row ?? (await ctx.store.findByKey(row.idempotency_key)) ?? row);
    }
    return replyFor(row);
  }
  if (row.external_order_id && order.externalOrderId !== row.external_order_id) return replyFor(row);
  // Identidade provada (referência, valor, identificador e maquininha): liga o identificador ANTES de qualquer resolução, para a
  // leitura seguinte (com PIN certo, depois de um PIN errado ou bloqueado) ser pelo identificador e não pela busca por
  // referência. Só grava o identificador: não sai da revisão, não libera a reserva, não aprova e não substitui o PIN.
  if (!row.external_order_id && orderIdentityProblem(row, order) === null) {
    let linked: StoneChargeRow;
    try {
      linked = await ctx.store.update(row, { external_order_id: order.externalOrderId });
    } catch {
      return replyFor(row);
    }
    // Linha efetivamente devolvida pelo UPDATE: corrida perdida, estado final ou outro pedido ligado param aqui.
    if (linked.status !== 'manual_review' || linked.external_order_id !== order.externalOrderId) return replyFor(linked);
    row = linked;
  }
  const verdict = judgeOrder(row, order);
  // Só um fim prova: pendente, na maquininha ou incoerente continua em revisão.
  if (verdict.kind === 'status' && (verdict.status === 'pending' || verdict.status === 'at_terminal')) {
    // Pedido legítimo ainda aberto: com encerramento pedido, fecha o pedido (sem gastar PIN, sem sair da revisão).
    return replyFor(await closeOrderInReview(ctx, row, order));
  }
  if (verdict.kind !== 'status') {
    // Identidade provada (referência, valor, identificador e maquininha) e comprovante financeiro incompleto ou incoerente
    // (sem NSU, parcelas...): o identificador é gravado mesmo assim, sem sair da revisão, para as leituras seguintes serem
    // pelo identificador e não pela busca por referência. Identidade divergente continua sem ligar.
    if (!row.external_order_id && orderIdentityProblem(row, order) === null) return replyFor(await closeOrderInReview(ctx, row, order));
    return replyFor(row);
  }
  if (verdict.status === 'cancelled' && !settled(ctx, row)) {
    // Pedido achado só pela referência: liga o pedido junto, o banco só aceita o fechamento com o pedido ligado.
    if (!row.closed_at) await ctx.store.update(row, { closed_at: new Date(now(ctx)).toISOString(), ...(row.external_order_id ? {} : { external_order_id: order.externalOrderId }) });
    return replyFor(row);
  }
  const patch: StoneChargePatch = { ...verdict.patch };
  if (row.external_order_id) delete patch.external_order_id;
  const result = await ctx.store.resolve(row, verdict.status, patch, {
    staff: req.staff_id, manager_pin: req.manager_pin, reason: req.reason,
    evidence: { operation: order.externalOrderId, provider_status: order.rawStatus, provider_detail: order.rawStatusDetail, found_by: foundBy },
  });
  if (!result.authorized) throw new ChargeInputError('manager_denied', 'PIN de gerente incorreto ou bloqueado. Nada foi conferido.', 403);
  const resolved = result.row ?? (await ctx.store.findByKey(row.idempotency_key)) ?? row;
  await closeAfterApproval(ctx, resolved);
  return replyFor(resolved);
}

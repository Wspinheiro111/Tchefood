/**
 * Regras de segurança do resultado da maquininha — portadas do Tchê Vendas
 * (apps/w9-smart-pagbank/.../PlugPagGateway.kt e providers/stoneConnect.ts).
 *
 * Princípios:
 *  - aprovado só com PROVA COMPLETA: retorno de sucesso do SDK + código "0000"
 *    + NSU + código de autorização + número de série da maquininha;
 *  - qualquer resultado desconhecido ou inconsistente é MANUAL_REVIEW;
 *  - pagamento incerto nunca é repetido automaticamente;
 *  - o mesmo request_id com dados diferentes é conflito de idempotência;
 *  - o sistema NUNCA inventa NSU ou autorização para um pagamento real.
 */
import type { AcquirerType } from '../../types';

/** Códigos do PlugPag (PagBank) com significado conhecido. */
export const PLUGPAG_APPROVED_CODE = '0000';
export const PLUGPAG_CANCELLED_CODES = new Set(['C13', 'B018']);
export const PLUGPAG_REJECTED_CODES = new Set(['B024', 'M3011']);
export const PLUGPAG_BUSY_CODES = new Set(['SV03', 'PP1017', 'PP1047']);

/** Resultado cru que a ponte Android devolve (espelho de PlugPagTransactionResult). */
export interface PlugPagRawResult {
  /** 0 = PlugPag.RET_OK. */
  result: number;
  errorCode?: string | null;
  message?: string | null;
  transactionCode?: string | null;
  transactionId?: string | null;
  hostNsu?: string | null;
  autoCode?: string | null;
  cardBrand?: string | null;
  userReference?: string | null;
  /** Valor em centavos (o PlugPag devolve como texto). */
  amount?: string | number | null;
  terminalSerialNumber?: string | null;
}

/**
 * Retorno cru do DeepLink de pagamento da Stone (payment-app://pay), como a ponte Android o repassa:
 * os parâmetros da URL de retorno, sem interpretação, mais três campos que SÓ a ponte preenche
 * (request_id, order_matched, terminal_serial). Doc: sdkandroid.stone.com.br (Pagamento — DeepLink).
 * O retorno traz atk/itk (chaves da transação), authorization_code, brand, amount (centavos), type, order_id e
 * code ("0" = sucesso). Não traz serial da maquininha nem um campo chamado NSU.
 */
export interface StoneDeepLinkRaw {
  /** Cobrança dona do resultado, conforme o livro da ponte (order_id devolvido pela Stone). */
  request_id?: string | null;
  /** "true" só nas falhas geradas pela própria ponte (TF_*); a ponte nunca deixa a URL de retorno preencher isto. */
  bridge_local?: string | null;
  /** "true" só quando a ponte casou o order_id do retorno com uma cobrança aberta por ela. */
  order_matched?: string | null;
  /** Versão do resultado no livro da ponte (só o ack dessa versão tira o resultado da lista). */
  rev?: number | string | null;
  code?: string | null;
  success?: string | null;
  reason?: string | null;
  response_code?: string | null;
  message?: string | null;
  atk?: string | null;
  itk?: string | null;
  nsu?: string | null;
  authorization_code?: string | null;
  brand?: string | null;
  installment_count?: string | null;
  pan?: string | null;
  /** Modalidade devolvida pela Stone (credit | debit | pix). */
  type?: string | null;
  entry_mode?: string | null;
  /** Valor em centavos, como a Stone devolve no retorno. */
  amount?: string | number | null;
  authorization_date_time?: string | null;
  /** Serial lido do aparelho pela ponte Android (pode faltar). */
  terminal_serial?: string | null;
}

/**
 * Política de prova da Stone embarcada. A doc do DeepLink não diz que o ATK é o NSU do comprovante:
 * enquanto o Will não conferir isso num comprovante real, só um campo `nsu` explícito vale como NSU
 * e toda aprovação sem ele vai para revisão manual. Depois da conferência, troque para true.
 */
export const STONE_PROOF_POLICY = { atkAsNsu: false } as const;

export interface StoneVerdict {
  status: GuardStatus;
  code: string;
  message: string | null;
  nsu: string | null;
  authorization_code: string | null;
  terminal_serial: string | null;
}

/** Não autorizada pelo emissor (exemplo da doc: success=false, reason=1016, response_code=-6, code=-6). */
const STONE_NOT_AUTHORIZED = new Set(['-6']);
/** Falhas locais da ponte Android: o app de pagamento da Stone nem chegou a abrir, nada foi cobrado. */
const STONE_NOT_STARTED = new Set(['TF_APP_NOT_FOUND', 'TF_INVALID_REQUEST', 'TF_BUSY', 'TF_STORAGE', 'TF_UNTRUSTED_APP']);
/** Falhas locais em que o app da Stone pode ter sido aberto (ou a cobrança já existe): nunca recusa, nunca repete. */
const STONE_MAYBE_CHARGED = new Set(['TF_REPEATED_REQUEST', 'TF_OPEN_FAILED']);

export interface StoneExpected {
  request_id: string;
  amount_cents: number;
  method: 'credit' | 'debit' | 'pix';
  registered_serial?: string | null;
}

export function classifyStoneDeepLink(
  raw: StoneDeepLinkRaw,
  expected: StoneExpected,
  policy: { atkAsNsu: boolean } = STONE_PROOF_POLICY,
): StoneVerdict {
  const code = clean(raw.code);
  const message = clean(raw.message) || null;
  const base = { nsu: null, authorization_code: null, terminal_serial: null };
  const review = (c: string): StoneVerdict => ({ status: 'MANUAL_REVIEW', code: c, message, ...base });
  if (clean(raw.request_id) !== expected.request_id) return review('STONE_RESULT_FOR_OTHER_CHARGE');
  // Falhas locais: só valem as geradas pela própria ponte (bridge_local), nunca um code TF_* vindo no retorno da Stone.
  if (clean(raw.bridge_local) === 'true') {
    if (STONE_MAYBE_CHARGED.has(code)) return review(code);
    if (STONE_NOT_STARTED.has(code)) return { status: 'DECLINED', code, message, ...base };
    return review(code || 'STONE_UNKNOWN_RESULT');
  }
  // Resultado da Stone: só vale se a ponte o casou, pelo order_id, com esta cobrança.
  if (clean(raw.order_matched) !== 'true') return review('STONE_UNMATCHED_RESULT');
  if (code.startsWith('TF_')) return review('STONE_FORGED_LOCAL_CODE');
  const success = clean(raw.success).toLowerCase();
  const failed = success === 'false';
  const approvalEvidence = [raw.atk, raw.itk, raw.nsu, raw.authorization_code].some((v) => clean(v) !== '');
  if (code !== '0' || failed) {
    // Só a recusa explícita e coerente do autorizador é recusa: code -6, success=false e nenhuma prova de aprovação.
    // reason=1016 sozinho (sem code/success) ou recusa com ATK/autorização é contraditório: revisão manual.
    const responseOk = clean(raw.response_code) === '' || clean(raw.response_code) === '-6';
    if (STONE_NOT_AUTHORIZED.has(code) && failed && !approvalEvidence && responseOk) {
      return { status: 'DECLINED', code: clean(raw.reason) || code, message, ...base };
    }
    if (STONE_NOT_AUTHORIZED.has(code) || clean(raw.reason) === '1016' || code === '0') return review('STONE_CONTRADICTORY_RESULT');
    return review(code ? `STONE_${code}` : 'STONE_UNKNOWN_RESULT');
  }
  // code 0: qualquer sinal de falha junto é contradição.
  const responseCode = clean(raw.response_code);
  if (failed || (success !== '' && success !== 'true') || (clean(raw.reason) !== '' && clean(raw.reason) !== '0') || (responseCode !== '' && responseCode !== '0' && responseCode !== '00')) {
    return review('STONE_CONTRADICTORY_RESULT');
  }
  const paid = parseCents(raw.amount);
  const nsu = clean(raw.nsu) || (policy.atkAsNsu ? clean(raw.atk) : '');
  const returnedSerial = clean(raw.terminal_serial);
  const registeredSerial = clean(expected.registered_serial);
  if (returnedSerial && registeredSerial && returnedSerial !== registeredSerial) return review('STONE_SERIAL_MISMATCH');
  // Só vale o serial lido do aparelho pela ponte: o cadastrado não prova que foi esta maquininha que cobrou.
  const serial = returnedSerial;
  const proof = { nsu: nsu || null, authorization_code: clean(raw.authorization_code) || null, terminal_serial: serial || null };
  // A Stone devolve a modalidade e as parcelas: têm de bater com o que foi pedido (à vista, na forma escolhida).
  const type = clean(raw.type).toLowerCase();
  if (!type) return { status: 'MANUAL_REVIEW', code: 'APPROVED_WITHOUT_TYPE', message, ...proof };
  if (type !== expected.method) return { status: 'MANUAL_REVIEW', code: 'STONE_TYPE_MISMATCH', message, ...proof };
  const installments = clean(raw.installment_count);
  // Crédito: a Stone tem de informar as parcelas (0 ou 1 = à vista); ausência não prova que foi à vista.
  if (expected.method === 'credit' && installments === '') return { status: 'MANUAL_REVIEW', code: 'STONE_INSTALLMENTS_MISSING', message, ...proof };
  if (installments !== '' && installments !== '0' && installments !== '1') return { status: 'MANUAL_REVIEW', code: 'STONE_INSTALLMENT_MISMATCH', message, ...proof };
  // A Stone devolve o valor cobrado: sem ele não dá para conferir e não se aprova.
  const missing = paid === null ? 'APPROVED_WITHOUT_AMOUNT' : missingApprovalProof({ ...proof, paid_amount_cents: paid }, { amount_cents: expected.amount_cents });
  if (missing) return { status: 'MANUAL_REVIEW', code: missing, message, ...proof };
  return { status: 'APPROVED', code: '0', message, ...proof };
}

export type GuardStatus = 'APPROVED' | 'DECLINED' | 'CANCELLED' | 'BUSY' | 'MANUAL_REVIEW';

export interface GuardVerdict {
  status: GuardStatus;
  /** Código técnico (do SDK ou da regra que reprovou). */
  code: string;
  message: string | null;
}

function clean(value: string | null | undefined): string {
  return (value ?? '').trim();
}

/** Mapeia o retorno do PlugPag como o PlugPagGateway do Tchê Vendas. */
export function classifyPlugPagResult(raw: PlugPagRawResult): GuardVerdict {
  const code = clean(raw.errorCode);
  const message = clean(raw.message) || null;
  const sdkSucceeded = raw.result === 0;
  if (sdkSucceeded) {
    // SDK diz sucesso mas o código não é 0000: não dá para saber se cobrou.
    if (code !== PLUGPAG_APPROVED_CODE) return { status: 'MANUAL_REVIEW', code: 'INCONSISTENT_APPROVAL', message };
    if (!clean(raw.transactionCode) || !clean(raw.transactionId)) {
      return { status: 'MANUAL_REVIEW', code: 'APPROVED_WITHOUT_REFERENCE', message };
    }
    return { status: 'APPROVED', code, message };
  }
  if (code === PLUGPAG_APPROVED_CODE) return { status: 'MANUAL_REVIEW', code: 'INCONSISTENT_APPROVAL', message };
  if (PLUGPAG_CANCELLED_CODES.has(code)) return { status: 'CANCELLED', code, message };
  if (code.startsWith('R ') || PLUGPAG_REJECTED_CODES.has(code)) return { status: 'DECLINED', code, message };
  if (PLUGPAG_BUSY_CODES.has(code)) return { status: 'BUSY', code, message };
  return { status: 'MANUAL_REVIEW', code: code || 'UNKNOWN_RESULT', message };
}

export interface ApprovalProof {
  nsu: string | null | undefined;
  authorization_code: string | null | undefined;
  terminal_serial: string | null | undefined;
  /** Valor pago informado pela maquininha, em centavos (null = não informado). */
  paid_amount_cents?: number | null;
  /** Referência devolvida pela maquininha (userReference / code do pedido). */
  reference?: string | null;
}

/**
 * Confere a prova de um pagamento aprovado. Devolve null quando está completa,
 * ou o código do motivo para mandar a revisão manual.
 */
export function missingApprovalProof(
  proof: ApprovalProof,
  expected: { amount_cents: number; reference?: string | null },
): string | null {
  if (!clean(proof.nsu)) return 'APPROVED_WITHOUT_NSU';
  if (!clean(proof.authorization_code)) return 'APPROVED_WITHOUT_AUTHORIZATION';
  if (!clean(proof.terminal_serial)) return 'APPROVED_WITHOUT_TERMINAL';
  if (proof.paid_amount_cents !== undefined && proof.paid_amount_cents !== null && proof.paid_amount_cents !== expected.amount_cents) {
    return 'PAID_AMOUNT_MISMATCH';
  }
  if (expected.reference && proof.reference !== undefined && proof.reference !== null && proof.reference !== expected.reference) {
    return 'REFERENCE_MISMATCH';
  }
  return null;
}

/**
 * Comprovante da maquininha digitado pelo gerente (cobrança incerta que a
 * maquininha mostra aprovada). O NSU e a autorização são SEMPRE os do papel:
 * aqui só se confere o formato, nada é completado ou gerado.
 *  - NSU: 6 a 12 dígitos, sem ser um único dígito repetido (000000, 111111…);
 *  - autorização (cAut): 4 a 12 letras/dígitos, sem ser um único caractere repetido.
 */
export function checkReceiptProof(input: { nsu: string; authorization_code: string }):
  | { ok: true; nsu: string; authorization_code: string }
  | { ok: false; error: string } {
  const nsu = input.nsu.replace(/\s+/g, '');
  const auth = input.authorization_code.replace(/\s+/g, '').toUpperCase();
  if (!/^\d{6,12}$/.test(nsu)) return { ok: false, error: 'NSU inválido: digite os 6 a 12 números do comprovante da maquininha.' };
  if (/^(\d)\1+$/.test(nsu)) return { ok: false, error: 'NSU inválido: confira o número no comprovante da maquininha.' };
  if (!/^[A-Z0-9]{4,12}$/.test(auth)) return { ok: false, error: 'Código de autorização inválido: digite as 4 a 12 letras/números do comprovante.' };
  if (/^(.)\1+$/.test(auth)) return { ok: false, error: 'Código de autorização inválido: confira no comprovante da maquininha.' };
  return { ok: true, nsu, authorization_code: auth };
}

/** Converte o valor do PlugPag (texto ou número, em centavos) sem aceitar lixo. */
export function parseCents(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : /^\d{1,12}$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * userReference do PlugPag (até 10 caracteres alfanuméricos), derivado do
 * request_id por hash: o mesmo pedido sempre gera a mesma referência, o que
 * permite reconferir a "última transação aprovada" depois de uma queda.
 */
export function terminalUserReference(requestId: string): string {
  // FNV-1a 32 bits: síncrono, estável e suficiente para 8 dígitos hex.
  let h = 0x811c9dc5;
  const bytes = new TextEncoder().encode(requestId);
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `TF${h.toString(16).toUpperCase().padStart(8, '0')}`;
}

/** Mensagem ao operador para cada motivo de revisão manual. */
export function manualReviewMessage(acquirer: AcquirerType, code: string): string {
  const name = acquirer === 'PAGBANK' ? 'PagBank' : acquirer === 'STONE' ? 'Stone' : acquirer === 'EXTERNAL' ? 'maquininha separada' : 'maquininha';
  return `Não foi possível confirmar o resultado na ${name} (${code}). Confira o extrato da maquininha antes de cobrar de novo.`;
}

/**
 * Registro de idempotência por request_id: repetir a mesma cobrança devolve o
 * mesmo resultado; reutilizar o request_id com outro valor/forma é conflito.
 */
export class IdempotencyRegistry<Req, Res> {
  private readonly entries = new Map<string, { fingerprint: string; result: Promise<Res> }>();

  constructor(private readonly fingerprint: (req: Req) => string) {}

  /** Este request_id já foi executado (ou está em execução) neste processo? */
  has(requestId: string): boolean {
    return this.entries.has(requestId);
  }

  run(requestId: string, req: Req, exec: () => Promise<Res>, onConflict: () => Res): Promise<Res> {
    const fp = this.fingerprint(req);
    const existing = this.entries.get(requestId);
    if (existing) return existing.fingerprint === fp ? existing.result : Promise.resolve(onConflict());
    const result = exec();
    this.entries.set(requestId, { fingerprint: fp, result });
    return result;
  }
}

/** Fila que serializa comandos bloqueantes do SDK (uma operação por vez). */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/**
 * Comprovante da maquininha separada (credenciadora EXTERNAL): a loja cobra numa maquininha que não conversa com o
 * sistema e o caixa digita o que está no papel. Espelho de db/schema_maquininha_separada.sql, que decide.
 *  - valor: tem de ser, em centavos, o da cobrança reservada (a maquininha separada aceita qualquer valor digitado nela);
 *  - cartão: NSU (4 a 36 letras/números) e código de autorização (4 a 12), guardado em authorization_code;
 *  - Pix: NSU (só números, 4 a 19) sempre, e o código da transação (10 a 36) quando o papel traz, também em
 *    authorization_code. Cada número no seu campo: com um campo só, a mesma transação podia entrar duas vezes, uma pelo
 *    NSU e outra pelo código (auditoria #99, P0-02);
 *  - um único caractere repetido ("0000") não é número de comprovante. Nada é completado, cortado nem gerado aqui.
 */
import type { Payment } from '../../types';
import { formatBRL, toCents } from '../money';
import { MONEY_NOT_UNDERSTOOD, parseMoneyInput } from '../moneyInput';
import { callRpc, defaultClaimDeps, type ClaimDeps } from './paymentClaim';

export type ExternalMethod = 'CREDIT' | 'DEBIT' | 'PIX';

const NSU_MAX = 36;
const AUTHORIZATION_MAX = 12;
const CARD_NSU_MIN = 4;
const AUTHORIZATION_MIN = 4;
/** NSU do Pix: contador da maquininha, só números. O código da transação (começa com E, tem letras) não cabe aqui. */
const PIX_NSU = /^\d{4,19}$/;
/** Código da transação do Pix: único para sempre. Abaixo disto (sem os zeros da frente) pode ser um contador que se repete. */
const PIX_CODE_MIN = 10;
const PIX_CODE_MAX = 36;
const NSU_REUSE_WINDOW_MS = 24 * 3_600_000;

/** Só letras maiúsculas e números, como o banco guarda (o papel traz espaços, pontos e hífens). */
export function cleanReceiptNumber(value: string): string {
  return value.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

/** Para comparar: a maquininha imprime "001234" e o operador digita "1234". É o mesmo comprovante. */
export function receiptKey(value: string | null | undefined): string {
  return cleanReceiptNumber(value ?? '').replace(/^0+/, '');
}

function numberOk(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && !/^(.)\1*$/.test(value);
}

export type ExternalProof = { ok: true; nsu: string; authorization_code: string | null } | { ok: false; error: string };

export function checkExternalReceipt(method: ExternalMethod, input: { nsu: string; authorization_code?: string | null }): ExternalProof {
  const nsu = cleanReceiptNumber(input.nsu);
  const code = cleanReceiptNumber(input.authorization_code ?? '');
  if (method === 'PIX') {
    if (!numberOk(nsu, CARD_NSU_MIN, NSU_MAX) || !PIX_NSU.test(nsu)) return { ok: false, error: 'NSU do Pix inválido: só números, de 4 a 19, como no comprovante (pode aparecer como NSU, DOC ou CV). O código da transação, com letras, vai no outro campo.' };
    if (!code) return { ok: true, nsu, authorization_code: null };
    if (!numberOk(code, PIX_CODE_MIN, PIX_CODE_MAX) || receiptKey(code).length < PIX_CODE_MIN) return { ok: false, error: `Código da transação do Pix inválido: digite as ${PIX_CODE_MIN} a ${PIX_CODE_MAX} letras ou números do comprovante, sem faltar nem sobrar.` };
    if (receiptKey(code) === receiptKey(nsu)) return { ok: false, error: 'O NSU e o código da transação são números diferentes no comprovante: confira os dois campos.' };
    return { ok: true, nsu, authorization_code: code };
  }
  if (!numberOk(nsu, CARD_NSU_MIN, NSU_MAX)) return { ok: false, error: 'NSU inválido: digite o número que está no comprovante da maquininha (pode aparecer como NSU, DOC ou CV).' };
  if (!numberOk(code, AUTHORIZATION_MIN, AUTHORIZATION_MAX)) return { ok: false, error: 'Código de autorização inválido: digite as 4 a 12 letras ou números do comprovante (AUT).' };
  return { ok: true, nsu, authorization_code: code };
}

/** O valor do papel é o desta cobrança? Compara em centavos inteiros. */
export function sameReceiptAmount(receipt: number | null | undefined, charged: number): boolean {
  return typeof receipt === 'number' && Number.isFinite(receipt) && toCents(receipt) === toCents(charged);
}

export function receiptAmountMessage(receipt: number, charged: number): string {
  return `O comprovante mostra ${formatBRL(receipt)}, mas esta cobrança é de ${formatBRL(charged)}. Nada foi registrado.`;
}

/** O que a pessoa digitou do papel, campo a campo (ExternalReceiptFields). */
export interface TypedReceipt {
  amount: string;
  nsu: string;
  /** Autorização do cartão ou código da transação do Pix. */
  code: string;
  /** Pix: a pessoa conferiu que o papel não traz o código da transação. */
  noCode: boolean;
}

export const EMPTY_RECEIPT: TypedReceipt = { amount: '', nsu: '', code: '', noCode: false };

export type ReceiptReading =
  | { ok: true; amount: number; nsu: string; authorization_code: string | null }
  /** `otherAmount`: o papel mostra outro valor; não se registra, e o gerente resolve. */
  | { ok: false; error: string; otherAmount?: number };

/** Todos os campos preenchidos? (Só liga o botão; quem confere é readTypedReceipt.) */
export function receiptFilled(method: ExternalMethod, t: TypedReceipt): boolean {
  return t.amount.trim() !== '' && t.nsu !== '' && (t.code !== '' || (method === 'PIX' && t.noCode));
}

/** Confere o que foi digitado contra a cobrança. Um caminho só para o caixa e para o gerente. */
export function readTypedReceipt(method: ExternalMethod, t: TypedReceipt, charged: number): ReceiptReading {
  if (t.amount.trim() === '') return { ok: false, error: 'Digite o valor que está no comprovante.' };
  const amount = parseMoneyInput(t.amount);
  if (!Number.isFinite(amount)) return { ok: false, error: MONEY_NOT_UNDERSTOOD };
  if (!sameReceiptAmount(amount, charged)) return { ok: false, error: receiptAmountMessage(amount, charged), otherAmount: amount };
  const proof = checkExternalReceipt(method, { nsu: t.nsu, authorization_code: t.code });
  if (!proof.ok) return proof;
  if (method === 'PIX' && !proof.authorization_code && !t.noCode) return { ok: false, error: 'Digite o código da transação do Pix ou marque que o comprovante não mostra esse código.' };
  return { ok: true, amount, nsu: proof.nsu, authorization_code: proof.authorization_code };
}

export interface ReceiptUse {
  amount: number;
  paid_at: string;
}

export interface ReceiptQuery {
  method: ExternalMethod;
  amount: number;
  nsu: string;
  authorization_code: string | null;
  idempotency_key: string | null;
}

/**
 * É o mesmo comprovante? A resposta não depende de qual dos dois entrou primeiro, com uma exceção no fim.
 *  1. Dois Pix com o código da transação de um igual ao código ou ao NSU do outro: sim, para sempre.
 *  2. Dois cartões: sim se os dois números são iguais, cada um no seu campo ou trocados de campo, para sempre (duas maquininhas
 *     repetem o NSU, não o par). Só um dos números igual: é outra venda.
 *  3. NSU diferente: não.
 *  4. Dois Pix com códigos diferentes: não.
 *  5. O resto (cartão com Pix, ou Pix sem o código): sim dentro de 24 h, porque o NSU curto volta a se repetir. Depois disso,
 *     só se o Pix registrado tem o código, o novo não traz e o valor é o mesmo: digitar o código resolve.
 */
function sameReceipt(p: Payment, r: ReceiptQuery, now: number): boolean {
  const [nsu, code, oldNsu, oldCode] = [receiptKey(r.nsu), receiptKey(r.authorization_code), receiptKey(p.nsu), receiptKey(p.authorization_code)];
  const [pix, oldPix] = [r.method === 'PIX', p.method === 'PIX'];
  const bothPix = pix && oldPix;
  if (bothPix && ((code !== '' && (code === oldCode || code === oldNsu)) || (oldCode !== '' && oldCode === nsu))) return true;
  if (!pix && !oldPix) return (nsu === oldNsu && code === oldCode) || (nsu !== '' && code !== '' && nsu === oldCode && code === oldNsu);
  if (nsu !== oldNsu) return false;
  if (bothPix && code !== '' && oldCode !== '') return false;
  if (Math.abs(now - Date.parse(p.created_at)) < NSU_REUSE_WINDOW_MS) return true;
  return bothPix && code === '' && oldCode !== '' && toCents(p.amount) === toCents(r.amount);
}

/** Pagamento deste aparelho que já usou o comprovante (mesma regra do banco), ou null. */
export function externalReceiptUsedHere(payments: readonly Payment[], receipt: ReceiptQuery, now: number = Date.now()): ReceiptUse | null {
  const used = payments.find((p) => {
    if (p.acquirer !== 'EXTERNAL' || (p.status !== 'APPROVED' && p.status !== 'REFUNDED') || !p.nsu) return false;
    if (receipt.idempotency_key !== null && p.idempotency_key === receipt.idempotency_key) return false;
    return sameReceipt(p, receipt, now);
  });
  return used ? { amount: used.amount, paid_at: used.created_at } : null;
}

export function receiptUsedMessage(use: ReceiptUse, method: ExternalMethod): string {
  const at = new Date(use.paid_at);
  const when = Number.isFinite(at.getTime()) ? ` de ${at.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}` : '';
  return `Este comprovante já pagou uma conta de ${formatBRL(use.amount)}${when}. Confira os números no papel desta cobrança${method === 'PIX' ? '. Se for outra venda, digite também o código da transação do Pix' : ''}.`;
}

/**
 * Pergunta ao servidor se o comprovante já pagou outra conta (cobrança de outro aparelho ou de outro dia). Sem conexão ou
 * sem resposta: null, e o registro segue (a cobrança já foi feita; quem decide é o servidor, quando o pagamento chegar lá).
 */
export async function externalReceiptUsedOnServer(
  receipt: ReceiptQuery,
  deps: ClaimDeps = defaultClaimDeps(),
): Promise<ReceiptUse | null> {
  try {
    const cfg = await Promise.race([deps.config(), deps.timer(RECEIPT_CHECK_SESSION_MS).then(() => null)]);
    if (!cfg) return null;
    const out = await callRpc(cfg, 'tchefood_external_receipt_check', {
      p_key: receipt.idempotency_key, p_method: receipt.method, p_nsu: receipt.nsu, p_authorization: receipt.authorization_code, p_amount: receipt.amount,
    }, deps);
    if (out.kind !== 'ok' || out.body?.used !== true) return null;
    const amount = Number(out.body.amount);
    return { amount: Number.isFinite(amount) ? amount : 0, paid_at: typeof out.body.paid_at === 'string' ? out.body.paid_at : '' };
  } catch {
    return null;
  }
}

/** A sessão da nuvem pode esperar a renovação do token: o cliente está no balcão, então a pergunta desiste antes. */
const RECEIPT_CHECK_SESSION_MS = 5_000;

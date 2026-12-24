/**
 * Comprovante da maquininha separada (credenciadora EXTERNAL): a loja cobra numa maquininha que não conversa com o
 * sistema e o caixa digita os números do papel. Espelho de db/schema_maquininha_separada.sql, que decide.
 *  - cartão: NSU (4 a 36 letras/números) e código de autorização (4 a 12);
 *  - Pix: um número só (6 a 36), o NSU ou o código da transação;
 *  - um único caractere repetido ("0000") não é número de comprovante. Nada é completado nem gerado aqui.
 */
import type { Payment } from '../../types';
import { formatBRL } from '../money';
import { callRpc, defaultClaimDeps, type ClaimDeps } from './paymentClaim';

export type ExternalMethod = 'CREDIT' | 'DEBIT' | 'PIX';

export const NSU_MAX = 36;
export const AUTHORIZATION_MAX = 12;
const CARD_NSU_MIN = 4;
const AUTHORIZATION_MIN = 4;
const PIX_CODE_MIN = 6;
/** Código de Pix deste tamanho para cima é único (o ID da transação tem 32): vale o histórico inteiro da loja. */
const PIX_UNIQUE_CODE = 20;
const PIX_REUSE_WINDOW_MS = 24 * 3_600_000;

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
  if (method === 'PIX') {
    if (!numberOk(nsu, PIX_CODE_MIN, NSU_MAX)) return { ok: false, error: `Número do Pix inválido: digite o NSU ou o código da transação que está no comprovante (${PIX_CODE_MIN} a ${NSU_MAX} letras ou números).` };
    return { ok: true, nsu, authorization_code: null };
  }
  const auth = cleanReceiptNumber(input.authorization_code ?? '');
  if (!numberOk(nsu, CARD_NSU_MIN, NSU_MAX)) return { ok: false, error: 'NSU inválido: digite o número que está no comprovante da maquininha (pode aparecer como NSU, DOC ou CV).' };
  if (!numberOk(auth, AUTHORIZATION_MIN, AUTHORIZATION_MAX)) return { ok: false, error: 'Código de autorização inválido: digite as 4 a 12 letras ou números do comprovante (AUT).' };
  return { ok: true, nsu, authorization_code: auth };
}

export interface ReceiptUse {
  amount: number;
  paid_at: string;
}

/** Pagamento deste aparelho que já usou o comprovante (mesma regra do banco), ou null. */
export function externalReceiptUsedHere(
  payments: readonly Payment[],
  receipt: { method: ExternalMethod; nsu: string; authorization_code: string | null; idempotency_key: string | null },
  now: number = Date.now(),
): ReceiptUse | null {
  const nsu = receiptKey(receipt.nsu);
  const auth = receiptKey(receipt.authorization_code);
  const used = payments.find((p) => {
    if (p.acquirer !== 'EXTERNAL' || (p.status !== 'APPROVED' && p.status !== 'REFUNDED') || !p.nsu) return false;
    if (receipt.idempotency_key !== null && p.idempotency_key === receipt.idempotency_key) return false;
    if (receiptKey(p.nsu) !== nsu) return false;
    if (receipt.method !== 'PIX') return receiptKey(p.authorization_code) === auth;
    return receipt.nsu.length >= PIX_UNIQUE_CODE || Math.abs(now - Date.parse(p.created_at)) < PIX_REUSE_WINDOW_MS;
  });
  return used ? { amount: used.amount, paid_at: used.created_at } : null;
}

export function receiptUsedMessage(use: ReceiptUse, method: ExternalMethod): string {
  const at = new Date(use.paid_at);
  const when = Number.isFinite(at.getTime()) ? ` de ${at.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}` : '';
  return `Este comprovante já pagou uma conta de ${formatBRL(use.amount)}${when}. Confira os números no papel desta cobrança${method === 'PIX' ? ' ou digite o código da transação (ID) em vez do NSU' : ''}.`;
}

/**
 * Pergunta ao servidor se o comprovante já pagou outra conta (cobrança de outro aparelho ou de outro dia). Sem conexão ou
 * sem resposta: null, e o registro segue (a cobrança já foi feita; quem decide é o servidor, quando o pagamento chegar lá).
 */
export async function externalReceiptUsedOnServer(
  receipt: { method: ExternalMethod; nsu: string; authorization_code: string | null; idempotency_key: string | null },
  deps: ClaimDeps = defaultClaimDeps(),
): Promise<ReceiptUse | null> {
  try {
    const cfg = await Promise.race([deps.config(), deps.timer(RECEIPT_CHECK_SESSION_MS).then(() => null)]);
    if (!cfg) return null;
    const out = await callRpc(cfg, 'tchefood_external_receipt_check', {
      p_key: receipt.idempotency_key, p_method: receipt.method, p_nsu: receipt.nsu, p_authorization: receipt.authorization_code,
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

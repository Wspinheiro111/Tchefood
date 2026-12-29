/**
 * Maquininha separada: o sistema não fala com ela. A cobrança abre a janela do caixa (ExternalChargeSheet), que pede para
 * passar o valor na maquininha da loja e devolve o que o operador viu: aprovou (com os números do comprovante), não passou,
 * ou aprovou sem o comprovante na mão (conferência do gerente). O resto do caminho é o de toda maquininha: reserva no
 * servidor antes, trava da conta durante a cobrança, resultado incerto nunca é cobrado de novo sozinho.
 */
import { create } from 'zustand';
import type { OperationMode } from '../../types';
import type { ChargeRequest, IPaymentTerminalDriver, TerminalResult } from './drivers';
import { formatBRL } from '../money';
import { sameReceiptAmount } from './externalReceipt';
import { clearReviewHold, getReviewHoldByKey, reviewHoldSaved, setReviewHold } from './reviewHolds';

export const EXTERNAL_DECLINED = 'não passou na maquininha';
export const EXTERNAL_NO_RECEIPT_CODE = 'EXTERNAL_APPROVED_NO_RECEIPT';
export const EXTERNAL_NO_RECEIPT =
  'A maquininha aprovou, mas o número do comprovante não foi informado. Reimprima o comprovante na maquininha; o gerente registra sem cobrar de novo.';
export const EXTERNAL_INTERRUPTED_CODE = 'EXTERNAL_INTERRUPTED';
export const EXTERNAL_INTERRUPTED = 'A cobrança na maquininha da loja foi interrompida antes de o resultado ser registrado. Confira o relatório da maquininha.';
export const EXTERNAL_HOLD_NOT_STORED = 'Não foi possível gravar no aparelho (armazenamento cheio ou bloqueado): nada foi cobrado. Libere espaço e tente de novo.';
/** A maquininha aprovou outro valor: nem o caixa nem o gerente registram; a venda se cancela na maquininha. */
export const EXTERNAL_OTHER_AMOUNT_CODE = 'EXTERNAL_APPROVED_OTHER_AMOUNT';
export function externalOtherAmount(receipt: number, charged: number): string {
  return `A maquininha aprovou ${formatBRL(receipt)}, mas esta cobrança é de ${formatBRL(charged)}. Cancele essa venda na maquininha; depois o gerente libera a conta aqui, com o PIN, e a cobrança é feita de novo com o valor certo. Se o valor foi digitado errado, o gerente registra pelo comprovante.`;
}
/** Na tela de cobrança, no lugar da escolha da maquininha. */
export const EXTERNAL_HINT = 'Você cobra na maquininha da loja e registra aqui os números do comprovante.';
export const EXTERNAL_BUSY = 'já há uma cobrança aberta neste aparelho; nada foi cobrado agora';

const BASE = { acquirer: 'EXTERNAL', terminal_serial: null, terminal_id: null } as const;

/**
 * A janela da cobrança e a resposta do operador ficam só na memória, e o cartão pode passar antes de qualquer resposta. Por
 * isso a trava de conferência é gravada ANTES de a janela abrir: recarregar o app não perde o que foi pago. Sai quando o
 * desfecho já está gravado (pagamento ou recusa). false = o aparelho não gravou a trava: não cobra.
 */
export function holdExternalCharge(c: { order_id: string; amount: number; method: ChargeRequest['method']; idempotency_key: string; item_ids?: string[] }): boolean {
  setReviewHold({ ...c, acquirer: 'EXTERNAL', code: EXTERNAL_INTERRUPTED_CODE, reason: EXTERNAL_INTERRUPTED });
  if (reviewHoldSaved(c.idempotency_key)) return true;
  clearReviewHold(c.order_id, c.idempotency_key);
  return false;
}

/**
 * O operador tocou em "Aprovou" (ou voltou atrás): a trava já gravada passa a dizer isso. Se o app fechar antes do registro,
 * "não foi cobrado" fica com o gerente (PIN), porque a maquininha disse que cobrou.
 */
export function noteExternalApproved(idempotencyKey: string, approved: boolean): void {
  const hold = getReviewHoldByKey(idempotencyKey);
  if (!hold || hold.acquirer !== 'EXTERNAL') return;
  setReviewHold({ ...hold, ...(approved ? { code: EXTERNAL_NO_RECEIPT_CODE, reason: EXTERNAL_NO_RECEIPT } : { code: EXTERNAL_INTERRUPTED_CODE, reason: EXTERNAL_INTERRUPTED }) });
}

interface ExternalChargeState {
  pending: { request: ChargeRequest; mode: OperationMode; resolve: (r: TerminalResult) => void } | null;
  open: (request: ChargeRequest, mode: OperationMode) => Promise<TerminalResult>;
  approve: (requestId: string, receipt: { amount: number; nsu: string; authorization_code: string | null }) => void;
  /** O comprovante mostra outro valor: nada é registrado, vai para o gerente. */
  approveOtherAmount: (requestId: string, amount: number) => void;
  decline: (requestId: string) => void;
  interrupt: (requestId: string) => void;
  /** Aprovou, mas sem os números: vira conferência (o gerente registra pelo comprovante, com PIN). */
  approveWithoutReceipt: (requestId: string) => void;
}

export const useExternalCharge = create<ExternalChargeState>((set, get) => {
  /** Só a cobrança que está na tela termina, e uma vez só (toque duplo, resposta atrasada da conferência). */
  const finish = (requestId: string, result: TerminalResult) => {
    const p = get().pending;
    if (!p || p.request.request_id !== requestId) return;
    set({ pending: null });
    p.resolve(result);
  };
  return {
    pending: null,
    open: (request, mode) =>
      new Promise((resolve) => {
        if (get().pending) {
          resolve({ ...BASE, status: 'DECLINED', reason: EXTERNAL_BUSY });
          return;
        }
        set({ pending: { request, mode, resolve } });
      }),
    approve: (requestId, receipt) => {
      const p = get().pending;
      if (!p) return;
      // Todo registro (mesa e PDV) passa por aqui: valor diferente do reservado nunca vira pagamento.
      if (!sameReceiptAmount(receipt.amount, p.request.amount)) return get().approveOtherAmount(requestId, receipt.amount);
      finish(requestId, {
        ...BASE,
        status: 'APPROVED',
        acquirer_cnpj: null,
        card_brand: p.request.method === 'PIX' ? 'PIX' : null,
        nsu: receipt.nsu,
        authorization_code: receipt.authorization_code,
        masked_pan: null,
        mode: p.mode,
        // Se o registro não puder ser feito agora, o gerente encontra os números já digitados na trava de conferência.
        evidence: { receipt_amount: String(receipt.amount), nsu: receipt.nsu, ...(receipt.authorization_code ? { authorization_code: receipt.authorization_code } : {}) },
      });
    },
    approveOtherAmount: (requestId, amount) => {
      const p = get().pending;
      if (!p) return;
      finish(requestId, {
        ...BASE, status: 'MANUAL_REVIEW', reason: externalOtherAmount(amount, p.request.amount), failure_code: EXTERNAL_OTHER_AMOUNT_CODE,
        evidence: { receipt_amount: String(amount) },
      });
    },
    decline: (requestId) => finish(requestId, { ...BASE, status: 'DECLINED', reason: EXTERNAL_DECLINED }),
    interrupt: (requestId) => finish(requestId, { ...BASE, status: 'MANUAL_REVIEW', reason: EXTERNAL_INTERRUPTED, failure_code: EXTERNAL_INTERRUPTED_CODE }),
    approveWithoutReceipt: (requestId) =>
      finish(requestId, { ...BASE, status: 'MANUAL_REVIEW', reason: EXTERNAL_NO_RECEIPT, failure_code: EXTERNAL_NO_RECEIPT_CODE }),
  };
});

export class ExternalTerminalDriver implements IPaymentTerminalDriver {
  readonly acquirer = 'EXTERNAL' as const;
  readonly terminal = null;

  constructor(readonly mode: OperationMode) {}

  charge(req: ChargeRequest): Promise<TerminalResult> {
    return useExternalCharge.getState().open(req, this.mode);
  }

  /** O comprovante do cartão sai da própria maquininha. */
  async print(): Promise<void> {}

  /** Interrompida sem resposta do operador: o cartão pode ter passado, então vira conferência, nunca "não passou". */
  abort(requestId: string): void {
    useExternalCharge.getState().interrupt(requestId);
  }
}

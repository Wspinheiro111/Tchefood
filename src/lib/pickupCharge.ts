import { awaitPersisted, hasModule, isDemoStore, useTcheStore } from '../store/useTcheStore';
import type { PaymentMethod } from '../types';
import { round2, toCents } from './money';
import { uuid } from './ids';
import { acknowledgeStoneCharge, acknowledgeStoneChargeChecked, stoneAckProceeds, STONE_RESULT_CHANGED, STONE_RESULT_CHANGED_MESSAGE, createDriver, useTerminalBus, type Chassis, type ChargeRequest } from './payments/drivers';
import { clearReviewHold, getReviewHold, setReviewHold, holdAcquirer } from './payments/reviewHolds';
import { EXTERNAL_HOLD_NOT_STORED, holdExternalCharge } from './payments/externalTerminal';
import { claimAcquirerOf, requirePaymentClaim } from './payments/paymentClaim';
import { startPaymentClaim, type ClaimHandle } from './payments/claimFlow';
import { cardReceiptLines } from './receipts';
import { formatPickupNumber, pickupReceipt } from './kiosk';
import { routeDispatch, usePrintPreview } from '../services/printer/printerService';

// Cobrança do pedido com senha (totem e caixa) com as mesmas regras de maquininha das mesas:
// trava da conta durante a cobrança, idempotência, aprovação só com prova completa e
// resultado incerto vira conferência manual (nunca inventa NSU nem cobra de novo sozinho).

export type PickupChargeResult =
  | { status: 'APPROVED'; change: number }
  | { status: 'DECLINED'; reason: string }
  | { status: 'MANUAL_REVIEW'; reason: string }
  | { status: 'ERROR'; reason: string };

export async function chargePickupOrder(params: {
  orderId: string;
  method: Exclude<PaymentMethod, 'VOUCHER'>;
  chassis: Chassis;
  /** Dinheiro: valor entregue pelo cliente (0 = exato). */
  cashGiven?: number;
  /** No totem a prévia do ticket da cozinha não abre na tela do cliente. */
  kitchenPreview?: boolean;
}): Promise<PickupChargeResult> {
  const preview = params.kitchenPreview ?? true;
  const s = useTcheStore.getState();
  const order = s.orders.find((o) => o.id === params.orderId);
  if (!order) return { status: 'ERROR', reason: 'Pedido não encontrado.' };
  if (order.status !== 'PAYING') return { status: 'ERROR', reason: 'Pedido já encerrado.' };
  const amount = order.remaining_balance;
  const idempotency_key = uuid();
  const label = `Senha ${formatPickupNumber(order.pickup_number)}`;

  // Cobrança incerta na maquininha trava QUALQUER novo pagamento (inclusive dinheiro) até o operador
  // conferir o extrato: se a maquininha tiver cobrado, receber de novo seria cobrança em dobro.
  if (getReviewHold(order.id)) return { status: 'MANUAL_REVIEW', reason: 'Há uma cobrança sem confirmação. Confira o extrato da maquininha antes de receber de novo.' };

  // Loja na nuvem: reserva no servidor, com a chave do pagamento, antes de receber (sem resposta, não recebe).
  const needsClaim = requirePaymentClaim(s);

  if (params.method === 'CASH') {
    const given = round2(params.cashGiven ?? 0);
    if (given > 0 && toCents(given) < toCents(amount)) return { status: 'ERROR', reason: 'Valor recebido menor que o total.' };
    const c = await startPaymentClaim(needsClaim, { orderId: order.id, key: idempotency_key, method: 'CASH', acquirer: 'CASH_DESK', amount });
    if (!c.ok) return { status: 'ERROR', reason: c.error };
    try {
      const r = useTcheStore.getState().registerPayment({ orderId: order.id, amount, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key, item_ids: [] });
      if (!r.ok) {
        c.handle.noCharge(`Dinheiro não registrado: ${r.error}`);
        return { status: 'ERROR', reason: r.error };
      }
      c.handle.settle();
      finishPaidPickup(order.id, params.chassis, null, r.data.payment.id, preview);
      return { status: 'APPROVED', change: given > amount ? round2(given - amount) : 0 };
    } finally {
      // Erro inesperado no meio: o batimento para; sem fim conhecido, o registro local fica (lista de presas).
      c.handle.leave();
    }
  }

  // Plano sem a maquininha integrada: cobra na maquininha da loja e registra pelo comprovante.
  const external = !hasModule(s, 'tef');
  // No totem não há operador para passar o cartão nem para digitar o comprovante: nada é reservado, o cliente paga no caixa.
  if (external && s.staff.find((u) => u.id === s.currentUserId)?.role === 'KIOSK') return { status: 'ERROR', reason: 'Pague no caixa: este totem não recebe cartão nem Pix.' };
  const driver = createDriver({ external, terminal: null, chassis: params.chassis, mode: 'SMARTPOS_EMBEDDED', demoStore: isDemoStore(s) });
  // Sem maquininha de verdade: nada é reservado, travado nem registrado como recusa.
  const unavailable = driver.chargeUnavailable?.();
  if (unavailable) return { status: 'ERROR', reason: unavailable };
  const req: ChargeRequest = {
    request_id: uuid(),
    idempotency_key,
    amount,
    method: params.method,
    table_label: label,
    order_id: order.id,
    description: 'Totem / pedido no caixa',
  };
  const lock = s.beginTerminalCharge(order.id, req.request_id, amount);
  if (!lock.ok) return { status: 'ERROR', reason: lock.error };
  let claim: ClaimHandle | null = null;
  try {
    const c = await startPaymentClaim(needsClaim, { orderId: order.id, key: idempotency_key, method: params.method, acquirer: claimAcquirerOf(driver.acquirer), amount });
    if (!c.ok) return { status: 'ERROR', reason: c.error };
    claim = c.handle;
    if (external && !holdExternalCharge({ order_id: order.id, amount, method: params.method, idempotency_key })) {
      claim.noCharge(EXTERNAL_HOLD_NOT_STORED);
      return { status: 'ERROR', reason: EXTERNAL_HOLD_NOT_STORED };
    }
    const result = await driver.charge(req);
    const check = result.status === 'APPROVED' ? await claim.beforeRegister(result.acquirer) : null;
    if (result.status === 'APPROVED' && check && !check.ok) {
      // Aprovou, mas a reserva não é mais desta cobrança (ou não confirmada, ou outra adquirente): nunca
      // registra sozinho; trava para conferência.
      claim.settle();
      setReviewHold({
        order_id: order.id, amount, reason: check.reason, code: check.code, method: params.method,
        acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial, idempotency_key,
        ...(result.evidence ? { evidence: result.evidence } : {}),
      });
      acknowledgeStoneCharge(req.request_id, { afterHold: true });
      return { status: 'MANUAL_REVIEW', reason: check.reason };
    }
    if (result.status !== 'DECLINED') claim.settle();
    const st = useTcheStore.getState();
    if (result.status === 'MANUAL_REVIEW') {
      setReviewHold({
        order_id: order.id, amount, reason: result.reason, code: result.failure_code, method: params.method,
        acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial, idempotency_key,
        ...(result.evidence ? { evidence: result.evidence } : {}),
      });
      acknowledgeStoneCharge(req.request_id, { afterHold: true });
      return { status: 'MANUAL_REVIEW', reason: result.reason };
    }
    if (result.status === 'DECLINED') {
      st.registerPayment({ orderId: order.id, amount, method: params.method, status: 'DECLINED', terminal_id: result.terminal_id, acquirer: result.acquirer, acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: result.terminal_serial, idempotency_key, item_ids: [], charge_request_id: req.request_id });
      // Nada cobrado: a reserva sai (com novas tentativas; se não der, fica pendente e aparece para o gerente).
      const declinedAck = await acknowledgeStoneChargeChecked(req.request_id, awaitPersisted);
      if (!stoneAckProceeds(declinedAck.outcome)) {
        // Outro retorno da Stone depois da recusa: a reserva NÃO sai; confere (P0-75-31).
        claim.settle();
        setReviewHold({
          order_id: order.id, amount, reason: STONE_RESULT_CHANGED_MESSAGE, code: STONE_RESULT_CHANGED, method: params.method,
          acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial, idempotency_key,
          evidence: { ...(declinedAck.evidence ?? {}) },
        });
        return { status: 'MANUAL_REVIEW', reason: STONE_RESULT_CHANGED_MESSAGE };
      }
      claim.noCharge(`Maquininha recusou: ${result.reason}`);
      if (external) clearReviewHold(order.id, idempotency_key);
      return { status: 'DECLINED', reason: result.reason };
    }
    const r = st.registerPayment({
      orderId: order.id, amount, method: params.method, status: 'APPROVED', terminal_id: result.terminal_id, acquirer: result.acquirer, acquirer_cnpj: result.acquirer_cnpj,
      card_brand: result.card_brand, nsu: result.nsu, authorization_code: result.authorization_code, terminal_serial: result.terminal_serial,
      idempotency_key, item_ids: [], charge_request_id: req.request_id,
    });
    if (!r.ok) {
      // A maquininha aprovou mas o registro falhou: trata como conferência manual, nunca cobra de novo.
      setReviewHold({
        order_id: order.id, amount, reason: `Aprovado na maquininha, mas não registrado: ${r.error}`, code: 'REGISTER_FAILED', method: params.method,
        acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial, idempotency_key,
        ...(result.evidence ? { evidence: result.evidence } : {}),
      });
      acknowledgeStoneCharge(req.request_id, { afterHold: true });
      return { status: 'MANUAL_REVIEW', reason: r.error };
    }
    const approvedAck = await acknowledgeStoneChargeChecked(req.request_id, awaitPersisted);
    if (!stoneAckProceeds(approvedAck.outcome)) {
      setReviewHold({
        order_id: order.id, amount, reason: STONE_RESULT_CHANGED_MESSAGE, code: STONE_RESULT_CHANGED, method: params.method,
        acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial, idempotency_key,
        evidence: { ...(result.evidence ?? {}), ...(approvedAck.evidence ?? {}) },
      });
      return { status: 'MANUAL_REVIEW', reason: STONE_RESULT_CHANGED_MESSAGE };
    }
    // A trava só sai com o pagamento já gravado no aparelho.
    if (external && (await awaitPersisted())) clearReviewHold(order.id, idempotency_key);
    finishPaidPickup(order.id, params.chassis, result.masked_pan, r.data.payment.id, preview);
    return { status: 'APPROVED', change: 0 };
  } finally {
    claim?.leave();
    useTcheStore.getState().endTerminalCharge(req.request_id);
  }
}

/** Pago: comprovante do cartão, senha do cliente e ticket da cozinha (o KDS já mostra sozinho). */
export function finishPaidPickup(orderId: string, chassis: Chassis, maskedPan: string | null, paymentId: string | null, kitchenPreview = true) {
  const s = useTcheStore.getState();
  const order = s.orders.find((o) => o.id === orderId);
  if (!order) return;
  const payment = paymentId ? s.payments.find((p) => p.id === paymentId) : undefined;
  const label = `Senha ${formatPickupNumber(order.pickup_number)}`;
  // Maquininha separada: o comprovante do cartão saiu dela; aqui só a senha.
  if (payment && payment.method !== 'CASH' && payment.acquirer !== 'EXTERNAL') {
    useTerminalBus.getState().enqueuePrint({ title: 'Comprovante TEF', lines: cardReceiptLines({ tenant: s.tenant, payment, tableLabel: label, maskedPan }), chassis });
  }
  printPickupReceipt(orderId, chassis);
  printPickupKitchen(orderId, kitchenPreview);
}

export function printPickupReceipt(orderId: string, chassis: Chassis) {
  const s = useTcheStore.getState();
  const order = s.orders.find((o) => o.id === orderId);
  if (!order) return;
  const r = pickupReceipt({ tenant: s.tenant, order, items: s.orderItems, productName: (id) => s.products.find((p) => p.id === id)?.name ?? 'Item', hasBoard: hasModule(s, 'painel_senhas') });
  useTerminalBus.getState().enqueuePrint({ title: `Senha ${r.headline}`, headline: r.headline, lines: r.lines, footer: r.footer, chassis });
}

/** Ticket de produção das praças com a SENHA no lugar da mesa. Só depois de pago. */
export function printPickupKitchen(orderId: string, preview = true) {
  const s = useTcheStore.getState();
  const order = s.orders.find((o) => o.id === orderId);
  // Entrega paga na entrega vai para a cozinha antes do pagamento (acerto do entregador).
  const payOnDelivery = s.ownDeliveries.some((d) => d.order_id === orderId && d.pay_on_delivery);
  if (!order || (order.status !== 'CLOSED' && !(payOnDelivery && order.status === 'PAYING'))) return;
  const items = s.orderItems.filter((i) => i.order_id === orderId && i.status !== 'CANCELED' && i.sector !== 'NONE');
  if (items.length === 0) return;
  const number = formatPickupNumber(order.pickup_number);
  const label = [`Senha ${number}`, order.fulfillment_type === 'DELIVERY' ? 'ENTREGA' : order.fulfillment_type === 'TAKEOUT' ? 'PARA LEVAR' : 'COMER AQUI', order.pickup_name].filter(Boolean).join(' · ');
  const tickets = routeDispatch({ items, printers: s.printers, products: s.products, staff: s.staff, tableLabel: label, tableNumber: order.pickup_number ?? 0, headline: `SENHA ${number}` });
  const failed = tickets.filter((t) => t.delivery.via === 'NATIVE' && !t.delivery.ok);
  if (failed.length > 0) {
    // Falha de impressão aparece para a equipe; no totem o KDS já mostra o pedido.
    if (preview) usePrintPreview.getState().show(s.showPrintSimulator ? tickets : failed);
    return;
  }
  if (preview && s.showPrintSimulator && tickets.some((t) => t.delivery.via === 'SIMULATOR')) usePrintPreview.getState().show(tickets);
}

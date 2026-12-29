import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Banknote, CheckCircle2, CreditCard, Divide, ListChecks, QrCode as QrIcon, Radio, Smartphone, Wallet } from 'lucide-react';
import { awaitPersisted, isDemoStore, NFCE_ALREADY_ISSUED, useTcheStore } from '../store/useTcheStore';
import type { ActionResult, OperationMode, Payment } from '../types';
import { computeEqualShare, computeItemsShare, formatBRL, round2, toCents } from '../lib/money';
import { MONEY_NOT_UNDERSTOOD, parseOptionalMoney } from '../lib/moneyInput';
import { acknowledgeStoneCharge, acknowledgeStoneChargeChecked, stoneAckProceeds, STONE_RESULT_CHANGED, STONE_RESULT_CHANGED_MESSAGE, createDriver, deviceChassis, useTerminalBus, type Chassis, type ChargeRequest, type IPaymentTerminalDriver } from '../lib/payments/drivers';
import { cardReceiptLines, conferenceLines } from '../lib/receipts';
import { uuid } from '../lib/ids';
import { clearReviewHold, getReviewHold, setReviewHold, subscribeReviewHolds, type ReviewHold, holdAcquirer } from '../lib/payments/reviewHolds';
import { Btn, Stepper, toast, useCheckoutBack } from '../components/ui';
import { NfceViewer } from './NfceViewer';
import { ReviewCapture } from '../components/ReviewCapture';
import { CashbackCapture, CashbackRedeem } from '../components/CashbackPanel';
import { ConfirmReviewedChargeSheet } from '../components/ConfirmReviewedChargeSheet';
import { effectiveReservation, freeCents, onlyClaims, pointReservationBlock, rememberServerReservation, reservationNotice, withoutClaimsPaidHere, type PointReservation } from '../lib/payments/pointReservation';
import { fetchPointReservation } from '../lib/sync/cloudPull';
import { freshCloudConfig } from '../lib/sync/useCloudSync';
import { declineMessage, pointCodeText } from '../lib/payments/pointTexts';
import { forgetPointChargeHere, isPointChargeHere, rememberPointChargeHere } from '../lib/payments/pointChargesHere';
import { claimAcquirerOf, requirePaymentClaim, type ClaimAcquirer, type ClaimMethod } from '../lib/payments/paymentClaim';
import { startPaymentClaim, type ClaimHandle } from '../lib/payments/claimFlow';
import { EXTERNAL_HINT, EXTERNAL_HOLD_NOT_STORED, EXTERNAL_OTHER_AMOUNT_CODE, holdExternalCharge } from '../lib/payments/externalTerminal';
import { HOLD_BLOCKS_ALL, holdBlocksCash, HoldNotChargedButton, isRefundHold, RefundedAtTerminalButton, StoneRetainedPanel, StuckClaimsPanel } from '../components/StuckClaims';
import type { CloudPaymentClaim } from '../lib/sync/cloudPull';
import { PointReviewSheet, type PointReviewTarget } from '../components/PointReviewSheet';
import { ManagerAuthSheet } from '../components/ManagerAuthSheet';
import { POINT_REFUND_ITEMS_PAID } from '../components/PointRefund';
import type { PaymentOutcome } from '../store/useTcheStore';
import { useModule } from '../lib/plans/usePlan';
import type { CloudPointCharge } from '../lib/sync/cloudPull';

/** De quanto em quanto tempo o caixa relê a reserva da Point desta conta na nuvem. */
const POINT_RESERVATION_POLL_MS = 5000;

/** Sem a leitura da reserva desta conta na nuvem: o caixa não recebe (toda loja conectada à nuvem). */
export const CLOUD_READ_BLOCK = 'Sem leitura da nuvem: loja conectada à nuvem só recebe com o servidor confirmando a reserva desta conta. Confira a internet e aguarde.';

/** O servidor recusou o PIN do pedido de cancelamento (auditoria interna 2, P2-5). */
export const CANCEL_PIN_REFUSED = 'PIN recusado: o servidor não aceitou o PIN do gerente e a cobrança segue na Point. Peça o cancelamento de novo com o PIN certo, ou aguarde o prazo.';

/** Cobrança da Point que ainda não terminou no servidor (enviando, na fila, na maquininha). */
const OPEN_POINT_STATUSES: ReadonlySet<string> = new Set(['creating', 'pending', 'at_terminal']);

/**
 * Cobrança da Point da conta que aparece na tela: revisão, aprovada sem pagamento, ou ainda não terminada no servidor
 * (revisão PR #49: aparelho fechado no meio, Point sem rede), menos a que este aparelho está cobrando agora.
 */
function needsResolution(c: CloudPointCharge, chargingKey: string | null): boolean {
  if (OPEN_POINT_STATUSES.has(c.status)) return c.idempotencyKey !== chargingKey;
  return c.status === 'manual_review' || (c.status === 'approved' && !c.hasPayment);
}

/**
 * Auditoria interna 3 (P1-02): só tem ação ("Resolver") a cobrança em revisão, a aprovada sem pagamento e a aberta que
 * o servidor diz vencida (`stale`, prazo de espera do cartão pelo relógio do banco). A aberta antes disso está sendo
 * cobrada em outro aparelho: só o aviso, sem ação (dois aparelhos registrando a mesma aprovação = duas NFC-e).
 * Auditoria interna 2 (P1): a aprovada sem pagamento também espera o `stale`, porque o pagamento pode estar na fila do
 * aparelho que cobrou; a deste aparelho (`own`, chave gravada aqui ao enviar e sem pagamento local) resolve já.
 */
export function canResolve(c: CloudPointCharge, own = false): boolean {
  if (c.status === 'manual_review') return true;
  if (c.status === 'approved' && own) return true;
  return c.stale === true;
}

export function resolutionLabel(c: CloudPointCharge, own = false): string {
  if (OPEN_POINT_STATUSES.has(c.status)) {
    if (own) return c.stale === true ? 'cobrança deste aparelho na maquininha, sem resposta' : 'cobrança deste aparelho na maquininha (o app foi reaberto); aguarde a Point terminar';
    return c.stale === true ? 'na maquininha, sem resposta' : 'cobrando em outro aparelho';
  }
  if (c.status === 'manual_review') return 'em revisão';
  if (own) return 'aprovada neste aparelho, sem pagamento registrado';
  return c.stale === true ? 'aprovada sem pagamento registrado' : 'aprovada; aguardando o pagamento do aparelho que cobrou';
}

/**
 * Pausa do botão de cobrar logo depois de um pagamento aprovado. Dinheiro aprova na hora e, no modo
 * "Por pessoa", a próxima cota já aparece no mesmo botão: o segundo toque de um toque duplo pagava por outra pessoa.
 */
export const AFTER_PAYMENT_PAUSE_MS = 1500;

type SplitMode = 'EQUAL' | 'FREE' | 'ITEMS';
/** WHOLE: loja sem a divisão de conta no plano recebe o saldo inteiro de uma vez. */
type ChargeMode = SplitMode | 'WHOLE';
type Method = 'CREDIT' | 'DEBIT' | 'PIX' | 'CASH';

const METHOD_META: Record<Method, { label: string; icon: typeof CreditCard }> = {
  CREDIT: { label: 'Crédito', icon: CreditCard },
  DEBIT: { label: 'Débito', icon: Wallet },
  PIX: { label: 'Pix', icon: QrIcon },
  CASH: { label: 'Dinheiro', icon: Banknote },
};

/** Fechamento de conta: Rachadinha em 3 modos + TEF POS Sem Fio / SmartPOS Embarcado. */
export function CheckoutScreen({ orderId, onBack, onClosed }: { orderId: string; onBack: () => void; onClosed: () => void }) {
  const s = useTcheStore();
  const order = s.orders.find((o) => o.id === orderId);
  const table = s.tables.find((t) => t.id === order?.table_id);
  const items = useMemo(() => s.orderItems.filter((i) => i.order_id === orderId && i.status !== 'CANCELED' && i.combo_parent_item_id == null), [s.orderItems, orderId]);

  const canSplit = useModule('dividir_conta');
  const hasTef = useModule('tef');
  const [splitMode, setMode] = useState<SplitMode>('EQUAL');
  const mode: ChargeMode = canSplit ? splitMode : 'WHOLE';
  const [peopleLeft, setPeopleLeft] = useState(order?.customer_count ?? 1);
  const [freeRaw, setFreeRaw] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [method, setMethod] = useState<Method>('CREDIT');
  // Sem maquininha integrada no plano, o cartão e o Pix são cobrados na maquininha da loja e registrados pelo comprovante.
  const external = !hasTef;
  const [opMode, setOpMode] = useState<OperationMode>(s.terminals.length === 0 ? 'SMARTPOS_EMBEDDED' : s.tenant.default_mode);
  const [terminalId, setTerminalId] = useState<string>(s.terminals.find((t) => t.online)?.id ?? '');
  const [chassis, setChassis] = useState<Chassis>(deviceChassis);
  const [cashGiven, setCashGiven] = useState('');
  const [busy, setBusy] = useState(false);
  /** Valor que acabou de entrar: enquanto aparece no botão, um novo toque não cobra a próxima cota. */
  const [justPaid, setJustPaid] = useState<number | null>(null);
  const pause = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (pause.current) clearTimeout(pause.current); }, []);
  const [closedOrderId, setClosedOrderId] = useState<string | null>(null);
  /** Cobrança com resultado incerto: bloqueia nova cobrança em maquininha até o operador conferir o extrato. */
  const [reviewHold, setReviewHoldState] = useState<ReviewHold | null>(() => getReviewHold(orderId));
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** Cobrança da Point de outro aparelho (sem trava aqui) aberta para conferência. */
  const [resolveTarget, setResolveTarget] = useState<PointReviewTarget | null>(null);
  /** Cobrança na Point em andamento neste aparelho: o operador pode pedir o cancelamento (PIN de gerente). */
  const [pointCharge, setPointCharge] = useState<{ driver: IPaymentTerminalDriver; requestId: string; idempotencyKey: string } | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  // Conta fechada: vai ao mapa, não à comanda que acabou de fechar.
  useCheckoutBack(busy, closedOrderId ? onClosed : onBack);

  // Trava criada fora da tela (reserva liberada antes do pagamento chegar ao servidor): aparece na hora.
  useEffect(() => subscribeReviewHolds((id) => {
    if (id === orderId) setReviewHoldState(getReviewHold(orderId));
  }), [orderId]);

  useEffect(() => {
    if (order && order.status === 'OPEN' && order.remaining_balance > 0) {
      const r = s.startCheckout(orderId);
      if (!r.ok) toast.error(r.error);
    }
  }, [orderId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Cobrança da Point em andamento nesta conta (de qualquer aparelho): o servidor reserva o valor para
  // qualquer forma de pagamento; o caixa lê a reserva para avisar e não aceitar o valor reservado.
  const cloudConnected = useTcheStore((st) => st.cloud !== null);
  const needsClaim = useTcheStore((st) => requirePaymentClaim(st));
  const [cloudReservation, setCloudReservation] = useState<(Omit<PointReservation, 'source'> & { claimsCents?: number; pointCents?: number; charges?: CloudPointCharge[]; claims?: CloudPaymentClaim[] }) | null>(null);
  /** Estado da leitura da reserva: loja na nuvem, só 'ok' libera receber. */
  const [reservationRead, setReservationRead] = useState<'pending' | 'ok' | 'failed'>('pending');
  /** Relê a reserva agora (depois de liberar uma reserva presa). */
  const [readTick, setReadTick] = useState(0);
  useEffect(() => {
    if (!cloudConnected) {
      setCloudReservation(null);
      setReservationRead('failed');
      return;
    }
    let alive = true;
    // Uma leitura por vez (a leitura pode levar até 15 s e a consulta é a cada 5 s): uma resposta antiga nunca
    // chega depois de uma mais nova. Leitura de um efeito já desfeito (alive = false) não grava nada.
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const cfg = await freshCloudConfig();
        if (!cfg) throw new Error('sem sessão');
        const r = await fetchPointReservation(cfg, (url, init) => fetch(url, init), orderId);
        if (alive) {
          rememberServerReservation(orderId, r.reservedCents, r.claims ?? [], Date.now(), r.charges ?? []);
          setCloudReservation(r);
          setReservationRead('ok');
        }
      } catch {
        // Sem leitura da nuvem: vale a cobrança incerta deste aparelho, e o caixa não recebe (aviso "Sem
        // leitura da nuvem"; toda loja na nuvem pede a reserva antes).
        if (alive) {
          setCloudReservation(null);
          setReservationRead('failed');
        }
      } finally {
        reading = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), POINT_RESERVATION_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [orderId, cloudConnected, busy, readTick]);
  // Reserva de pagamento já aprovado aqui nesta conta: o saldo local já o descontou (não conta duas vezes).
  const paidHereKeys = new Set(s.payments.filter((p) => p.order_id === orderId && p.status === 'APPROVED' && p.idempotency_key).map((p) => p.idempotency_key!));
  const countedReservation = withoutClaimsPaidHere(cloudReservation, paidHereKeys);
  const pointReservation = effectiveReservation(countedReservation, reviewHold);
  const cloudBlocked = needsClaim && reservationRead !== 'ok';
  const unresolvedCharges = (countedReservation?.charges ?? []).filter((c) => needsResolution(c, pointCharge?.idempotencyKey ?? null) && c.idempotencyKey !== reviewHold?.idempotency_key);

  if (closedOrderId) {
    const closedOrder = s.orders.find((o) => o.id === closedOrderId)!;
    return <ClosedView orderId={closedOrderId} label={table?.label ?? ''} total={closedOrder.total_amount} onDone={onClosed} />;
  }
  if (!order || !table) return <div className="p-6">Comanda não encontrada.</div>;

  const remaining = order.remaining_balance;
  const unpaidItems = items.filter((i) => !i.is_paid);
  const refundedWithPaidItems = items.some((i) => i.is_paid) && s.payments.some((p) => p.order_id === orderId && p.status === 'REFUNDED' && p.acquirer === 'MERCADO_PAGO');
  const itemShare = computeItemsShare(order, s.orderItems.filter((i) => selected.includes(i.id)), s.orderItems);
  const freeParsed = parseOptionalMoney(freeRaw);
  const freeValue = freeParsed || 0;

  const amount =
    mode === 'WHOLE' ? remaining : mode === 'EQUAL' ? computeEqualShare(remaining, peopleLeft) : mode === 'FREE' ? freeValue : itemShare.share;
  const amountValid = amount > 0 && toCents(amount) <= toCents(remaining);
  const trayPending = s.tray.some((t) => t.order_id === orderId);
  const cashGivenValue = parseOptionalMoney(cashGiven);
  const change = method === 'CASH' && cashGivenValue > amount ? round2(cashGivenValue - amount) : 0;

  const terminal = s.terminals.find((t) => t.id === terminalId) ?? null;
  const description =
    mode === 'WHOLE' ? 'Conta inteira' : mode === 'EQUAL' ? `Cota ${order.customer_count - peopleLeft + 1} de ${order.customer_count}` : mode === 'FREE' ? 'Valor parcial livre' : `${selected.length} item(ns) consumido(s)`;

  /** Conta fechada aqui; se já tinha NFC-e (reaberta pelo estorno), avisa que não houve nota nova. */
  const closedHere = () => {
    const st = useTcheStore.getState();
    const o = st.orders.find((x) => x.id === order.id);
    if (o?.closed_at && st.auditLogs.some((l) => l.order_id === order.id && l.action_type === 'NFCE_ALREADY_ISSUED' && l.created_at >= o.closed_at!)) toast.alert(NFCE_ALREADY_ISSUED);
    setClosedOrderId(order.id);
  };

  const pauseCharge = (paidAmount: number) => {
    if (pause.current) clearTimeout(pause.current);
    pause.current = setTimeout(() => { pause.current = null; setJustPaid(null); }, AFTER_PAYMENT_PAUSE_MS);
    setJustPaid(paidAmount);
  };

  const afterApproved = (payment: Payment, closed: boolean, pan: string | null, driver: IPaymentTerminalDriver | null) => {
    if (payment.method !== 'CASH' && driver) {
      // Bobina da própria maquininha quando há ponte nativa; no navegador, o simulador visual.
      const lines = cardReceiptLines({ tenant: s.tenant, payment, tableLabel: table.label, maskedPan: pan });
      driver.print(lines).catch(() => toast.error('Comprovante não impresso. Reimprima pela maquininha.'));
    }
    toast.success(`${formatBRL(payment.amount)} aprovado${payment.authorization_code && payment.method !== 'PIX' ? ` · cAut ${payment.authorization_code}` : ''}`);
    if (mode === 'EQUAL') setPeopleLeft((n) => Math.max(1, n - 1));
    setSelected([]);
    setFreeRaw('');
    setCashGiven('');
    if (closed) closedHere();
    else pauseCharge(payment.amount);
  };

  const charge = async () => {
    if (!amountValid || busy || trayPending || pause.current) return;
    const reserved = pointReservationBlock(amount, remaining, pointReservation, countedReservation);
    if (reserved) return toast.error(reserved);
    if (cloudBlocked) return toast.error(CLOUD_READ_BLOCK);
    const idempotency_key = uuid();
    const itemIds = mode === 'ITEMS' ? selected : [];
    /** Loja na nuvem: reserva no servidor, com a chave do pagamento, antes de receber. */
    let handle: ClaimHandle | null = null;
    const claim = async (claimMethod: ClaimMethod, acquirer: ClaimAcquirer): Promise<boolean> => {
      const c = await startPaymentClaim(needsClaim, { orderId, key: idempotency_key, method: claimMethod, acquirer, amount });
      if (!c.ok) {
        toast.error(c.error);
        return false;
      }
      handle = c.handle;
      return true;
    };
    const settleClaim = () => handle?.settle();
    const noCharge = (why: string) => handle?.noCharge(why);
    const leaveClaim = () => handle?.leave();

    // Maquininha aprovou e a reserva foi liberada (ou não confirmada): nem dinheiro até resolver a trava.
    if (holdBlocksCash(orderId)) return toast.error(HOLD_BLOCKS_ALL);
    if (method === 'CASH') {
      if (Number.isNaN(cashGivenValue)) return toast.error(MONEY_NOT_UNDERSTOOD);
      if (cashGivenValue > 0 && cashGivenValue < amount) return toast.error('Valor recebido menor que a cobrança.');
      setBusy(true);
      try {
        if (!(await claim('CASH', 'CASH_DESK'))) return;
        const r = useTcheStore.getState().registerPayment({
          orderId, amount, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null,
          card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key, item_ids: itemIds,
        });
        if (!r.ok) {
          // Nada recebido: a reserva sai.
          noCharge(`Dinheiro não registrado: ${r.error}`);
          return toast.error(r.error);
        }
        settleClaim();
        if (change > 0) toast.info(`Troco: ${formatBRL(change)}`);
        afterApproved(r.data.payment, r.data.closed, null, null);
      } finally {
        leaveClaim();
        setBusy(false);
      }
      return;
    }

    if (reviewHold) return toast.error('Há uma cobrança sem confirmação. Confira o extrato da maquininha antes de cobrar de novo.');
    const wireless = !external && opMode === 'TEF_POS_WIRELESS';
    if (wireless && (!terminal || !terminal.online)) return toast.error('Selecione uma maquininha online.');
    const driver = createDriver({ external, terminal: opMode === 'TEF_POS_WIRELESS' ? terminal : null, chassis: opMode === 'TEF_POS_WIRELESS' ? (terminal?.acquirer === 'PAGBANK' ? 'PAGBANK' : 'STONE') : chassis, mode: opMode, demoStore: isDemoStore(useTcheStore.getState()) });
    // Sem maquininha de verdade: nada é reservado, travado nem registrado como recusa.
    const unavailable = driver.chargeUnavailable?.();
    if (unavailable) return toast.error(unavailable);
    const req: ChargeRequest = { request_id: uuid(), idempotency_key, amount, method, table_label: table.label, order_id: orderId, description, item_ids: itemIds };
    const lock = s.beginTerminalCharge(orderId, req.request_id, amount);
    if (!lock.ok) return toast.error(lock.error);
    setBusy(true);
    // A cobrança na própria Point é a reserva dela (o servidor grava antes de mandar); outra maquininha reserva antes.
    const viaPoint = driver.acquirer === 'MERCADO_PAGO';
    const claimed = needsClaim && !viaPoint;
    try {
      if (claimed && !(await claim(method, claimAcquirerOf(driver.acquirer)))) return;
      if (wireless) toast.info(`Cobrança de ${formatBRL(amount)} enviada para ${terminal?.name} (${terminal?.serial_number}).`);
      if (viaPoint) {
        rememberPointChargeHere(idempotency_key, orderId);
        setPointCharge({ driver, requestId: req.request_id, idempotencyKey: idempotency_key });
      }
      if (external && !holdExternalCharge({ order_id: orderId, amount, method, idempotency_key, item_ids: itemIds })) {
        noCharge(EXTERNAL_HOLD_NOT_STORED);
        return toast.error(EXTERNAL_HOLD_NOT_STORED);
      }
      const result = await driver.charge(req);
      if (result.status === 'MANUAL_REVIEW') {
        // Não registra pagamento nem recusa: o resultado é desconhecido e não pode ser repetido sozinho.
        void (setReviewHold({
          order_id: orderId, amount, reason: result.reason, code: result.failure_code, method,
          acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial,
          idempotency_key, item_ids: itemIds, ...(result.evidence ? { evidence: result.evidence } : {}),
        }));
        acknowledgeStoneCharge(req.request_id, { afterHold: true }); // a trava de conferência já foi gravada
        // Resultado incerto: a reserva fica (a trava de conferência resolve).
        settleClaim();
        toast.alert(`${result.reason}`);
        return;
      }
      if (result.status === 'DECLINED') {
        // Point: recusa só vira pagamento recusado (com a chave da cobrança) quando o servidor disse que recusou.
        if (result.acquirer !== 'MERCADO_PAGO' || result.server_confirmed) {
          s.registerPayment({
            orderId, amount, method, status: 'DECLINED', terminal_id: result.terminal_id, acquirer: result.acquirer, acquirer_cnpj: null,
            card_brand: null, nsu: null, authorization_code: null, terminal_serial: result.terminal_serial, idempotency_key, item_ids: [],
            charge_request_id: req.request_id,
          });
        }
        const declinedAck = await acknowledgeStoneChargeChecked(req.request_id, awaitPersisted); // a recusa já está gravada no aparelho
        if (!stoneAckProceeds(declinedAck.outcome)) {
          // A Stone mandou outro retorno depois da recusa: a recusa não vale sozinha. A reserva NÃO sai; confere (P0-75-31).
          void (setReviewHold({
            order_id: orderId, amount, reason: STONE_RESULT_CHANGED_MESSAGE, code: STONE_RESULT_CHANGED, method,
            acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial,
            idempotency_key, item_ids: itemIds, evidence: { ...(declinedAck.evidence ?? {}) },
          }));
          settleClaim();
          toast.alert(`${STONE_RESULT_CHANGED_MESSAGE}`);
          return;
        }
        // Nada cobrado: a reserva sai.
        noCharge(`Maquininha recusou: ${result.reason}`);
        if (external) clearReviewHold(orderId, idempotency_key);
        toast.error(`${declineMessage(result.reason).text}`);
        return;
      }
      const check = handle ? await (handle as ClaimHandle).beforeRegister(result.acquirer) : null;
      if (check && !check.ok) {
        // Aprovou, mas a reserva já não é desta cobrança (ou não deu para confirmar, ou outra adquirente):
        // nunca registra sozinho; trava a conta para conferência.
        void (setReviewHold({
          order_id: orderId, amount, reason: check.reason, code: check.code, method,
          acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial,
          idempotency_key, item_ids: itemIds, ...(result.evidence ? { evidence: result.evidence } : {}),
        }));
        acknowledgeStoneCharge(req.request_id, { afterHold: true });
        settleClaim();
        toast.alert(`${check.reason}`);
        return;
      }
      settleClaim();
      const r = s.registerPayment({
        orderId, amount, method, status: 'APPROVED', terminal_id: result.terminal_id, acquirer: result.acquirer,
        acquirer_cnpj: result.acquirer_cnpj, card_brand: result.card_brand, nsu: result.nsu, authorization_code: result.authorization_code,
        terminal_serial: result.terminal_serial, idempotency_key, item_ids: itemIds, charge_request_id: req.request_id,
      });
      if (!r.ok) {
        // A maquininha aprovou mas o registro falhou: trava a conta (nunca cobra de novo) e o gerente registra pelo comprovante.
        void (setReviewHold({
          order_id: orderId, amount, reason: `Aprovado na maquininha, mas não registrado: ${r.error}`, code: 'REGISTER_FAILED', method,
          acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial,
          idempotency_key, item_ids: itemIds, ...(result.evidence ? { evidence: result.evidence } : {}),
        }));
        acknowledgeStoneCharge(req.request_id, { afterHold: true }); // a trava de conferência já foi gravada
        toast.alert(`Aprovado na maquininha, mas não registrado: ${r.error}`);
        return;
      }
      const approvedAck = await acknowledgeStoneChargeChecked(req.request_id, awaitPersisted); // o pagamento já está gravado no aparelho (senão a recuperação confere e confirma)
      if (!stoneAckProceeds(approvedAck.outcome)) {
        // Retorno conflitante depois da aprovação: trava a conta para conferência (P0-75-31).
        void (setReviewHold({
          order_id: orderId, amount, reason: STONE_RESULT_CHANGED_MESSAGE, code: STONE_RESULT_CHANGED, method,
          acquirer: holdAcquirer(result.acquirer), terminal_id: result.terminal_id, terminal_serial: result.terminal_serial,
          idempotency_key, item_ids: itemIds, evidence: { ...(result.evidence ?? {}), ...(approvedAck.evidence ?? {}) },
        }));
        toast.alert(`${STONE_RESULT_CHANGED_MESSAGE}`);
        return;
      }
      // A trava só sai com o pagamento já gravado no aparelho.
      if (external && (await awaitPersisted())) clearReviewHold(orderId, idempotency_key);
      afterApproved(r.data.payment, r.data.closed, result.masked_pan, driver);
    } catch (e) {
      // Fim desconhecido: a reserva (se houver) fica no servidor e aparece na lista de reservas presas.
      toast.alert(`Falha inesperada na cobrança: ${(e as Error).message}. Confira a maquininha antes de cobrar de novo.`);
    } finally {
      leaveClaim();
      useTcheStore.getState().endTerminalCharge(req.request_id);
      if (viaPoint) forgetPointChargeHere(idempotency_key);
      setPointCharge(null);
      setCancelOpen(false);
      setBusy(false);
    }
  };

  /** Pagamento registrado pela conferência (comprovante ou Mercado Pago): mesmos ajustes de afterApproved, sem reimprimir. */
  const afterReviewed = (outcome: PaymentOutcome) => {
    setReviewHoldState(getReviewHold(orderId));
    if (mode === 'EQUAL') setPeopleLeft((n) => Math.max(1, n - 1));
    setSelected([]);
    setFreeRaw('');
    setCashGiven('');
    if (outcome.closed) closedHere();
    else pauseCharge(outcome.payment.amount);
  };

  const requestCancel = (managerPin: string, reason: string): ActionResult<void> => {
    if (!pointCharge) return { ok: false, error: 'A cobrança já terminou.' };
    if (!/^\d{4}$/.test(managerPin)) return { ok: false, error: 'Digite o PIN do gerente.' };
    // O servidor confere o PIN e o motivo; sem autorização válida a cobrança segue até o prazo.
    // Auditoria interna 2 (P2-5): PIN recusado no servidor (403) aparece aqui; a cobrança segue e o pedido pode ser refeito.
    pointCharge.driver.abort(pointCharge.requestId, {
      manager_pin: managerPin, reason: reason.trim(),
      onRefused: () => toast.error(CANCEL_PIN_REFUSED),
    });
    return { ok: true, data: undefined };
  };

  const printPreview = () => {
    const waiter = s.staff.find((u) => u.id === order.opened_by_user_id) ?? null;
    useTerminalBus.getState().enqueuePrint({
      title: `Conferência ${table.label}`,
      lines: conferenceLines({ tenant: s.tenant, table, order, items: s.orderItems, products: s.products, waiter }),
      chassis: opMode === 'TEF_POS_WIRELESS' ? (terminal?.acquirer === 'PAGBANK' ? 'PAGBANK' : 'STONE') : chassis,
    });
  };

  return (
    <div className="mx-auto max-w-3xl px-3 pb-10 pt-3">
      <div className="mb-3 flex items-center gap-2">
        <button aria-label="Voltar" onClick={onBack} className="grid h-12 w-12 place-items-center rounded-xl bg-surface"><ArrowLeft className="h-6 w-6" /></button>
        <div className="flex-1">
          <div className="text-xl font-black">Fechamento · {table.label}</div>
          <div className="text-xs text-slate-500">Total {formatBRL(order.total_amount)} · pago {formatBRL(order.paid_amount)}</div>
        </div>
        <div className="text-right">
          <div className="text-xs text-slate-500">Saldo</div>
          <div className="text-2xl font-black tabular-nums text-brasa">{formatBRL(remaining)}</div>
        </div>
      </div>

      {pointReservation && (
        <div role="alert" className="mb-3 rounded-2xl border-2 border-ouro bg-ouro/10 p-4 text-sm">
          <div className="mb-1 font-black text-brasa">{reservationNotice(countedReservation)}</div>
          <p className="text-slate-800">
            {formatBRL(pointReservation.reservedCents / 100)} reservado{pointReservation.openCharges > 1 ? ` em ${pointReservation.openCharges} cobranças` : ''}.
            {' '}Livre para outro pagamento (dinheiro, Pix ou outra maquininha): <b>{formatBRL(freeCents(remaining, pointReservation) / 100)}</b>.
            {countedReservation?.claimsCents ? ` Inclui ${formatBRL(countedReservation.claimsCents / 100)} de outro pagamento sendo recebido.` : ''}
            {pointReservation.manualReview ? ' Uma cobrança está em revisão: o valor só é liberado quando o gerente conferir no Mercado Pago.' : onlyClaims(countedReservation) ? ' Aguarde o pagamento chegar ao servidor.' : ' Aguarde a Point terminar.'}
          </p>
          {unresolvedCharges.length > 0 && (
            <ul className="mt-3 grid gap-2">
              {unresolvedCharges.map((c) => {
                const own = isPointChargeHere(c.idempotencyKey);
                const detail = pointCodeText(c.rawStatusDetail);
                return (
                <li key={c.idempotencyKey} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface p-2">
                  <span>
                    {formatBRL(c.amountCents / 100)} · {resolutionLabel(c, own)}{detail ? `: ${detail}` : ''}
                    {c.rawStatusDetail && <span className="ml-1 text-xs text-slate-500">código {c.rawStatusDetail}</span>}
                  </span>
                  {canResolve(c, own) && (
                    <Btn variant="gold" onClick={() => setResolveTarget({ order_id: orderId, idempotency_key: c.idempotencyKey, amount: c.amountCents / 100, method: null, terminal_id: null, item_ids: [] })}>Resolver cobrança da Point</Btn>
                  )}
                </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {resolveTarget && (
        <PointReviewSheet
          open
          onClose={() => setResolveTarget(null)}
          label={table.label}
          charge={resolveTarget}
          onSuccess={afterReviewed}
        />
      )}
      {needsClaim && cloudReservation?.claims && (
        <StuckClaimsPanel claims={cloudReservation.claims} excludeKeys={[reviewHold?.idempotency_key]} label={table.label} onReleased={() => setReadTick((t) => t + 1)} />
      )}
      <StoneRetainedPanel orderId={orderId} label={table.label} onReleased={() => setReadTick((t) => t + 1)} />
      {needsClaim && reservationRead === 'failed' && (
        <div role="alert" className="mb-3 rounded-2xl border-2 border-brasa bg-brasa/10 p-4 text-sm">
          <div className="mb-1 font-black text-brasa">Sem leitura da nuvem</div>
          <p className="text-slate-800">{CLOUD_READ_BLOCK}</p>
        </div>
      )}

      {/* Rachadinha — 3 modos */}
      {canSplit && <div className="mb-3 grid grid-cols-3 gap-2">
        {([
          ['EQUAL', 'Por pessoa', Divide],
          ['FREE', 'Valor livre', Wallet],
          ['ITEMS', 'Por item', ListChecks],
        ] as const).map(([k, label, Icon]) => (
          <button key={k} onClick={() => setMode(k)} className={`flex min-h-touch-lg flex-col items-center justify-center rounded-xl text-sm font-bold ${mode === k ? 'bg-brasa text-white' : 'bg-surface text-slate-700'}`}>
            <Icon className="h-5 w-5" /> {label}
          </button>
        ))}
      </div>}

      {mode !== 'WHOLE' && <div className="mb-3 rounded-2xl border border-slate-200 bg-surface p-4">
        {mode === 'EQUAL' && (
          <div className="flex flex-col items-center gap-3">
            <p className="text-sm text-slate-500">Dividir o saldo restante entre quem ainda vai pagar</p>
            <Stepper value={peopleLeft} onChange={setPeopleLeft} max={50} />
            <div className="flex gap-2">{[2, 3, 4, 5, 6].map((n) => <button key={n} onClick={() => setPeopleLeft(n)} className={`h-11 w-11 rounded-lg font-bold ${peopleLeft === n ? 'bg-ouro text-slate-950' : 'bg-slate-200'}`}>{n}</button>)}</div>
            <p className="text-sm">Cota desta passada: <b className="text-lg text-brasa">{formatBRL(amount)}</b>{peopleLeft > 1 ? ` (${peopleLeft} pessoas restantes)` : ' (último pagante: saldo exato)'}</p>
          </div>
        )}
        {mode === 'FREE' && (
          <div>
            <label className="mb-1 block text-sm text-slate-500">Quanto o cliente quer pagar agora?</label>
            <input inputMode="decimal" value={freeRaw} onChange={(e) => setFreeRaw(e.target.value.replace(/[^\d.,]/g, ''))} placeholder="0,00" className="mb-2 min-h-touch-lg w-full rounded-xl border border-slate-300 bg-base px-3 text-3xl font-black outline-none focus:border-ouro" />
            <div className="flex flex-wrap gap-2">
              {[50, 80, 100, 150].map((v) => <button key={v} onClick={() => setFreeRaw(String(v))} className="min-h-touch rounded-xl bg-slate-200 px-4 font-bold">{formatBRL(v)}</button>)}
              <button onClick={() => setFreeRaw(remaining.toFixed(2))} className="min-h-touch rounded-xl bg-ouro px-4 font-bold text-slate-950">Saldo total</button>
            </div>
            {Number.isNaN(freeParsed) && <p className="mt-2 text-sm text-rose-600">{MONEY_NOT_UNDERSTOOD}</p>}
            {freeValue > remaining && <p className="mt-2 text-sm text-rose-600">Valor maior que o saldo restante.</p>}
          </div>
        )}
        {mode === 'ITEMS' && (
          <div>
            {refundedWithPaidItems && (
              // Auditoria interna 2 (P2-B): itens de pagamento estornado seguem pagos; o saldo vai por valor.
              <p role="alert" className="mb-2 rounded-xl border border-ouro bg-ouro/10 p-2 text-sm font-semibold text-brasa">{POINT_REFUND_ITEMS_PAID}</p>
            )}
            <p className="mb-2 text-sm text-slate-500">Marque o que este cliente consumiu (taxa de {order.charge_service_fee ? `${order.service_fee_pct}%` : '0%'} proporcional incluída)</p>
            <ul className="scroll-thin max-h-72 space-y-2 overflow-y-auto">
              {unpaidItems.map((i) => {
                const p = s.products.find((x) => x.id === i.product_id);
                const on = selected.includes(i.id);
                return (
                  <li key={i.id}>
                    <button onClick={() => setSelected((cur) => (on ? cur.filter((x) => x !== i.id) : [...cur, i.id]))} className={`flex min-h-touch w-full items-center justify-between rounded-xl border-2 px-3 text-left ${on ? 'border-stone bg-stone/15' : 'border-slate-200 bg-base'}`}>
                      <span><span className="mr-2 inline-block h-5 w-5 rounded border-2 border-slate-400 align-middle" style={on ? { background: '#10b981', borderColor: '#10b981' } : undefined} />{i.quantity}x {p?.name}</span>
                      <span className="tabular-nums">{formatBRL(i.total_item_price)}</span>
                    </button>
                  </li>
                );
              })}
              {items.filter((i) => i.is_paid).map((i) => (
                <li key={i.id} className="flex min-h-touch items-center justify-between rounded-xl bg-slate-50 px-3 text-slate-500 line-through">
                  <span>{i.quantity}x {s.products.find((x) => x.id === i.product_id)?.name}</span><span>pago</span>
                </li>
              ))}
            </ul>
            <div className="mt-2 text-sm">
              Itens {formatBRL(itemShare.items)} + taxa {formatBRL(itemShare.fee)}{itemShare.discount > 0 ? ` − desconto ${formatBRL(itemShare.discount)}` : ''} = <b className="text-brasa">{formatBRL(itemShare.share)}</b>
            </div>
          </div>
        )}
      </div>}

      <CashbackRedeem orderId={orderId} />

      {/* Forma de pagamento */}
      <div className="mb-3 grid grid-cols-4 gap-2">
        {(Object.keys(METHOD_META) as Method[]).map((m) => {
          const Icon = METHOD_META[m].icon;
          return (
            <button key={m} onClick={() => setMethod(m)} className={`flex min-h-touch-lg flex-col items-center justify-center rounded-xl text-sm font-bold ${method === m ? 'bg-ouro text-slate-950' : 'bg-surface text-slate-700'}`}>
              <Icon className="h-5 w-5" />{METHOD_META[m].label}
            </button>
          );
        })}
      </div>

      {method === 'CASH' ? (
        <div className="mb-3 rounded-2xl border border-slate-200 bg-surface p-4">
          <label className="mb-1 block text-sm text-slate-500">Valor recebido (para troco)</label>
          <input inputMode="decimal" value={cashGiven} onChange={(e) => setCashGiven(e.target.value.replace(/[^\d.,]/g, ''))} placeholder={amount.toFixed(2)} className="min-h-touch-lg w-full rounded-xl border border-slate-300 bg-base px-3 text-2xl font-bold outline-none" />
          {Number.isNaN(cashGivenValue) && <p className="mt-2 text-sm text-rose-600">{MONEY_NOT_UNDERSTOOD}</p>}
          {change > 0 && <p className="mt-2 text-lg font-bold text-verde">Troco: {formatBRL(change)}</p>}
        </div>
      ) : external ? (
        <p className="mb-3 rounded-2xl border border-slate-200 bg-surface p-4 text-sm text-slate-700">{EXTERNAL_HINT}</p>
      ) : (
        <div className="mb-3 rounded-2xl border border-slate-200 bg-surface p-4">
          <div className="mb-3 grid grid-cols-2 gap-2">
            <button onClick={() => setOpMode('TEF_POS_WIRELESS')} className={`flex min-h-touch-lg items-center justify-center gap-2 rounded-xl text-sm font-bold ${opMode === 'TEF_POS_WIRELESS' ? 'bg-stone text-white' : 'bg-base text-slate-700'}`}><Radio className="h-5 w-5" /> TEF POS Sem Fio</button>
            <button onClick={() => setOpMode('SMARTPOS_EMBEDDED')} className={`flex min-h-touch-lg items-center justify-center gap-2 rounded-xl text-sm font-bold ${opMode === 'SMARTPOS_EMBEDDED' ? 'bg-pagbank text-slate-950' : 'bg-base text-slate-700'}`}><Smartphone className="h-5 w-5" /> SmartPOS Embarcado</button>
          </div>
          {opMode === 'TEF_POS_WIRELESS' ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {s.terminals.length === 0 && <p className="p-2 text-sm text-slate-700 sm:col-span-2">Nenhuma maquininha cadastrada nesta loja. O dono ou o gerente cadastra na Retaguarda.</p>}
              {s.terminals.map((t) => (
                <button key={t.id} disabled={!t.online} onClick={() => setTerminalId(t.id)} className={`flex min-h-touch-lg items-center justify-between rounded-xl border-2 px-3 text-left disabled:opacity-40 ${terminalId === t.id ? 'border-ouro bg-ouro/10' : 'border-slate-200 bg-base'}`}>
                  <span>
                    <span className="block font-bold">{t.name}</span>
                    <span className="text-xs text-slate-500">{t.serial_number} · {t.online ? `${t.battery_level ?? '?'}% bateria` : 'offline'}</span>
                  </span>
                  <span className={`h-3 w-3 rounded-full ${t.acquirer === 'STONE' ? 'bg-stone' : 'bg-pagbank'}`} />
                </button>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => setChassis('STONE')} className={`min-h-touch-lg rounded-xl font-bold ${chassis === 'STONE' ? 'bg-stone text-white' : 'bg-base'}`}>Stone (Verde)</button>
              <button onClick={() => setChassis('PAGBANK')} className={`min-h-touch-lg rounded-xl font-bold ${chassis === 'PAGBANK' ? 'bg-pagbank text-slate-950' : 'bg-base'}`}>PagBank Moderninha (Amarelo)</button>
            </div>
          )}
        </div>
      )}

      {reviewHold && (
        <div role="alert" className="mb-3 rounded-2xl border-2 border-ouro bg-ouro/10 p-4 text-sm">
          <div className="mb-1 font-black text-brasa">
            Cobrança de {formatBRL(reviewHold.amount)} sem confirmação{pointCodeText(reviewHold.code) ? `: ${pointCodeText(reviewHold.code)}` : ''}
            {reviewHold.code && <span className="ml-1 text-xs font-normal text-slate-500">código {reviewHold.code}</span>}
          </div>
          <p className="mb-3 text-slate-800">{reviewHold.reason}{reviewHold.code === EXTERNAL_OTHER_AMOUNT_CODE ? '' : ' Se a maquininha mostra a transação aprovada, não cobre de novo: o gerente registra pelo comprovante. Se não houve cobrança, libere abaixo.'}</p>
          {isRefundHold(reviewHold) ? (
            // Reserva liberada: o comprovante não entra (o servidor recusaria); só o estorno com PIN de gerente.
            <RefundedAtTerminalButton hold={reviewHold} label={table.label} onCleared={() => setReviewHoldState(getReviewHold(orderId))} />
          ) : reviewHold.acquirer === 'MERCADO_PAGO' ? (
            // Point: só a leitura do Mercado Pago pelo servidor registra ou libera (decisão do Will, 14/11/2026).
            <Btn variant="success" size="lg" block onClick={() => setConfirmOpen(true)}>Conferir no Mercado Pago</Btn>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              <Btn variant="success" size="lg" onClick={() => setConfirmOpen(true)}>Maquininha aprovou: registrar comprovante</Btn>
              <HoldNotChargedButton hold={reviewHold} label={table.label} onCleared={() => setReviewHoldState(getReviewHold(orderId))} />
            </div>
          )}
          <ConfirmReviewedChargeSheet
            open={confirmOpen}
            onClose={() => setConfirmOpen(false)}
            hold={reviewHold}
            label={table.label}
            // Sem reimprimir o comprovante TEF (a maquininha já imprimiu).
            onSuccess={afterReviewed}
            onReleased={() => setReviewHoldState(getReviewHold(orderId))}
            onHoldChanged={setReviewHoldState}
          />
        </div>
      )}

      {trayPending && (
        <p className="mb-2 rounded-xl border border-rose-500 bg-rose-50 p-3 text-sm text-rose-700">Há itens na bandeja desta mesa que ainda não foram enviados. Volte e envie ou remova antes de cobrar.</p>
      )}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_2fr]">
        <Btn variant="secondary" size="lg" onClick={printPreview}>Prévia de conferência</Btn>
        <Btn variant="success" size="lg" disabled={!amountValid || busy || justPaid !== null || trayPending || cloudBlocked || (reviewHold !== null && (method !== 'CASH' || holdBlocksCash(orderId)))} onClick={charge}>
          {busy ? (method === 'CASH' ? 'Confirmando com o servidor…' : 'Aguardando maquininha…') : justPaid !== null ? `Recebido ${formatBRL(justPaid)}` : `${method === 'CASH' ? 'Receber' : external ? 'Cobrar' : opMode === 'TEF_POS_WIRELESS' ? 'Enviar para maquininha' : 'Cobrar na SmartPOS'} ${formatBRL(amount)}`}
        </Btn>
      </div>
      {pointCharge && (
        <div className="mt-2">
          <Btn variant="secondary" size="lg" block onClick={() => setCancelOpen(true)}>Cancelar cobrança</Btn>
          <ManagerAuthSheet
            open={cancelOpen}
            onClose={() => setCancelOpen(false)}
            title="Cancelar cobrança na Point"
            summary={<span>{formatBRL(amount)} · {table.label}. O pedido vai para a Point; o servidor confere o PIN do gerente. Cobrança já paga continua paga.</span>}
            confirmLabel="Pedir cancelamento"
            quickReasons={['Cliente desistiu', 'Cliente vai pagar de outro jeito', 'Valor errado']}
            onSubmit={requestCancel}
            onSuccess={() => undefined}
            successMessage="Pedido de cancelamento enviado. O servidor confere o PIN do gerente; se recusar, aparece um aviso e a cobrança segue."
          />
        </div>
      )}
    </div>
  );
}

function ClosedView({ orderId, label, total, onDone }: { orderId: string; label: string; total: number; onDone: () => void }) {
  const [showNfce, setShowNfce] = useState(false);
  const nfceModule = useModule('nfce');
  const hasNfce = useTcheStore((s) => nfceModule || Boolean(s.orders.find((o) => o.id === orderId)?.nfce_key));
  return (
    <div className="mx-auto flex max-w-md flex-col items-center px-4 py-10 text-center">
      <CheckCircle2 className="mb-3 h-20 w-20 text-verde" />
      <h2 className="text-2xl font-black">Conta encerrada!</h2>
      <p className="mb-1 text-slate-700">{label} · {formatBRL(total)} · saldo R$ 0,00</p>
      <p className="mb-6 text-sm text-slate-500">{hasNfce ? 'Mesa liberada no mapa e NFC-e modelo 65 gerada (tpIntegra = 1).' : 'Mesa liberada no mapa.'}</p>
      <div className="grid w-full gap-2">
        <CashbackCapture orderId={orderId} />
        <ReviewCapture orderId={orderId} source="TABLE" />
        {hasNfce && <Btn variant="gold" size="lg" onClick={() => setShowNfce(true)}>Ver NFC-e / Imprimir DANFE</Btn>}
        <Btn size="lg" onClick={onDone}>Voltar ao mapa de mesas</Btn>
      </div>
      {showNfce && <NfceViewer orderId={orderId} onClose={() => setShowNfce(false)} />}
    </div>
  );
}

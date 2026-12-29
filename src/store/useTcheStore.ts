/**
 * Estado global do Tchê Food (Zustand + persistência IndexedDB).
 *
 * Regras de ouro:
 *  1. Toda mutação financeira acontece em UM único set(): os itens, a comanda
 *     recalculada, a mesa, o audit_log e o evento da fila offline mudam juntos
 *     (atômico, como uma transação PostgreSQL).
 *  2. O recálculo usa computeOrderTotals(), cópia fiel da função
 *     tchefood_recalc_order() do schema.sql.
 *  3. Nenhum OrderItem é removido do array depois de despachado. Cancelamento
 *     = status 'CANCELED' + canceled_at/by/reason + audit_log.
 *  4. A validação do PIN de gerente acontece AQUI, nunca só na interface.
 */
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type {
  NfceCloudRecord,
  ActionResult,
  AuditActionType,
  AuditLog,
  CashbackLedgerEntry,
  CashbackRedeemSource,
  CashMovement,
  CashSession,
  Courier,
  CourierSettlement,
  Review,
  ReviewSource,
  DeliveryZone,
  OwnDelivery,
  Category,
  CloudPhoto,
  DiningTable,
  TableEditField,
  PointEditField,
  EventTicket,
  KegHistory,
  KegTap,
  KegTapProduct,
  LoyaltyCustomer,
  SelectedModifier,
  WeightSource,
  HalfAndHalfPricing,
  FulfillmentType,
  ModifierGroup,
  ModifierOption,
  Order,
  OrderItem,
  OrderStatus,
  Payment,
  Permission,
  PosTerminal,
  PriceSchedule,
  Product,
  ProductModifierGroup,
  PurchaseInvoice,
  PurchaseInvoiceItem,
  RolePermission,
  StaffUser,
  StockMovement,
  Supplier,
  SupplierProductLink,
  SyncEvent,
  Tenant,
  TrayItem,
  UUID,
  RejectedSyncEvent,
} from '../types';
import { applyOrderTotals, computeItemTotal, formatBRL, halfAndHalfPrice, round2, round3, toCents } from '../lib/money';
import { cloudDiscountOf } from '../lib/sync/cloudDiscount';
import { cloudConnectionChanged } from '../lib/sync/cloudReachability';
import {
  effectivePrice,
  validateCategory,
  validateModifierGroup,
  validateModifierOption,
  validatePriceSchedule,
  validateProduct,
  validateStaff,
  validateTable,
  validateCardRange,
  type PriceScheduleDraft,
  type ProductDraft,
  type StaffDraft,
  type TableDraft,
} from '../lib/catalog';
import { hasPhotoConflict, isNewPhotoRef, photoSeenOf, reconcilePhoto } from '../lib/productPhoto';
import { can, PERMISSION_LABEL } from '../lib/permissions';
import { planHas, type ModuleId, type PlanId, type StorePlan } from '../lib/plans/modules';
import { nowISO, stableUuid, uuid } from '../lib/ids';
import { MAX_REVIEW_COMMENT } from '../lib/reviews';
import { clearLoadFailed, confirmNewDevice, getStorageStatus, idbPersistStorage, markLoadFailed, storedOnlyInMemory } from '../lib/idbStorage';
import { createSeedData, DEMO_TENANT_ID, isQrSelfService, KIOSK_TABLE_ID, QR_SELF_SERVICE_PIN, SEED_STAFF, SEED_TENANT, SEED_TERMINALS } from '../data/seed';
import { nextPickupNumber, sanitizePickupName } from '../lib/kiosk';
import { clearReviewHold, getReviewHold, getReviewHoldByKey, reviewHoldKey, setReviewHold } from '../lib/payments/reviewHolds';
import type { ServerOrderSnapshot } from '../lib/payments/pointPaymentsServer';
import { checkReceiptProof } from '../lib/payments/terminalGuard';
import { checkExternalReceipt, externalReceiptUsedHere, receiptAmountMessage, receiptUsedMessage, sameReceiptAmount } from '../lib/payments/externalReceipt';
import { isTf012Rejection, reservationExceeds, TOTAL_BELOW_PAID } from '../lib/payments/pointReservation';
import { localClaim } from '../lib/payments/claimLedger';
import { ACQUIRER_CNPJ, stoneRefusalMessage, type StoneExamined } from '../lib/payments/drivers';
import { normalizeStoneSerial, STONE_ACTIVATION_BLOCKED, STONE_CLOUD_DRIVER_READY, STONE_SERIAL } from '../lib/payments/stoneTerminals';
import { stoneVersionOf } from '../lib/payments/stoneHoldRelease';
import { MP_TERMINAL_ID, PAIRING_TEXT, pairingState, type PointListing } from '../lib/payments/pointTerminals';
import { buildAccessKey } from '../lib/nfce';
import { NFCE_ORDER_STATUS, missingPrintData, nextNfceRecord, nfceCallNow, nfceStatusByPlan, ordersWithPendingEvents, type NfceEmitOutcome } from '../lib/sync/nfceEmission';
import type { PrinterConfig } from '../services/printer/escposBuilder';
import { NfeImportError, parsePurchaseNfeXml } from '../lib/nfeImport';
import { nextPurchaseProductCode, planPurchaseImport, type PurchaseImportPlan, type PurchaseItemDecision } from '../lib/purchaseImport';
import { comboChildrenOf, comboComponents, comboNeedsDoneness, expandComboItem } from '../lib/combos';
import { mergeCloudOrders, pendingOrderKeys, type CloudOrders } from '../lib/sync/orderPull';
import { heldRecordKeys, needsRefresh, recordKeys, refreshDevice, withRequestTimeout, type FetchLike } from '../lib/sync/supabaseSync';
import {
  COURIER_SETTLE_OFFLINE,
  COURIER_SETTLED_KEEP_MS,
  settleCourierInCloud,
  type CourierSettledRecently,
  type CourierSettleFollowUp,
  type CourierSettlePendingEntry,
  type CourierSettleResult,
} from '../lib/sync/courierSettle';
import { loginLockMs, loginLockRemainingMs, monotonicNow } from '../lib/loginLock';
import { adaptTable, MERGE, mergeCashback, mergeRows, mergeStaffWithoutPins, mergeStaffWithPins, pendingRowKeys, type CloudCashback, type CloudSnapshot } from '../lib/sync/cloudPull';
import { applyKegCancel, applyKegSale, resolveKegVolume, withRemaining } from '../lib/kegs';
import { generateTicketToken, isValidTicketToken, normalizeTicketToken } from '../lib/eventTickets';
import { computeNetWeight } from '../lib/scale';
import { cashSummary, closingDifference, externalSales, validCashAmount, type CashRange } from '../lib/cashRegister';
import { normalizePhone, validateCourier, validateDeliveryInput, validateZone, type DeliveryAddressInput } from '../lib/ownDelivery';
import {
  availableCashback,
  balanceCashback,
  CASHBACK_DAYS_LABEL,
  CASHBACK_PCT,
  cashbackBase,
  cashbackEarnAmount,
  cashbackUsable,
  cashbackValidity,
  cashbackFifoSources,
  cashbackOrphanCents,
  consumeCashbackFifo,
  planCashbackRefund,
  cashbackRefundCents,
  isCashbackRefund,
  isCashbackDay,
  normalizeWhatsapp,
} from '../lib/loyalty';

export const MANAGER_PIN_MAX_ATTEMPTS = 3;
export const MANAGER_PIN_LOCK_MS = 60_000;
export const MIN_REASON_LENGTH = 5;
/** Cobrança na maquininha sem resposta após este tempo é considerada abandonada. */
export const PENDING_CHARGE_TTL_MS = 5 * 60_000;

/** Trava de reserva liberada: o comprovante não é registrado (o servidor recusaria sem reserva). */
/** Prova do servidor para tirar a trava de estorno: o id do audit_log dele, ou a reserva que ele não tem (TF005). */
export type RefundedServerProof = { auditId: string } | { claimMissing: true };

export const CLAIM_RELEASED_REGISTER_ERROR = 'A reserva deste pagamento foi liberada pelo gerente: não dá para registrar. Estorne na maquininha.';
export const ACQUIRER_MISMATCH_REGISTER_ERROR = 'A reserva foi para outra maquininha: troque a reserva para a adquirente do comprovante antes de registrar.';

/** Cobrança enviada à maquininha e ainda sem resposta: trava a conta até voltar. */
export interface PendingCharge {
  request_id: string;
  order_id: UUID;
  amount: number;
  user_id: UUID;
  started_at: number;
}

/** Bandeiras que o gerente pode marcar ao registrar o comprovante (null = não informada). */
export const RECEIPT_CARD_BRANDS: ReadonlyArray<string> = ['VISA', 'MASTERCARD', 'ELO', 'AMEX', 'HIPERCARD'];

/** Início da mensagem do Cardápio QR quando o preço do carrinho ficou diferente do atual. */
export const QR_PRICE_CHANGED = 'Preço atualizado:';

/** adoptCloudDiscount sem PIN, com troca de desconto autorizada na fila da conta. */
export const ADOPT_CLOUD_DISCOUNT_NEEDS_MANAGER =
  'Esta conta tem troca de desconto com PIN de gerente ainda na fila. Com o desconto da nuvem, a troca muda de valor: o gerente confirma de novo com o PIN.';

/**
 * Início da mensagem de moveRejectedOrderToTableOrder quando só a conta recusada tem CPF na nota:
 * a tela oferece passar os itens sem o CPF ({ dropCpf: true }).
 */
export const REJECTED_ORDER_ONLY_CPF = 'A conta recusada tem CPF na nota';

/** A abertura desta conta (INSERT) foi recusada porque a mesa já tinha outra conta. */
const isTableTakenRejection = (r: RejectedSyncEvent): boolean =>
  r.event.table === 'orders' && r.event.op === 'INSERT' && /TCHEFOOD_MESA_OCUPADA/.test(r.message ?? '');

/**
 * Contas de itens atrasados (lateItemsOrderIds) cuja abertura a nuvem recusou com mesa ocupada:
 * a mesa já é de outro cliente. A leitura da nuvem mostra na mesa a conta que a ocupa lá, e a
 * conta daqui pode ser descartada (discardLateItemsOrder) (auditoria interna, rodada 8 do PR #54).
 */
export function lateOrdersRefusedTableTaken(s: { lateItemsOrderIds?: UUID[]; syncRejected?: RejectedSyncEvent[] }): UUID[] {
  const late = new Set(s.lateItemsOrderIds ?? []);
  return (s.syncRejected ?? []).filter((r) => isTableTakenRejection(r) && late.has(r.event.row_id)).map((r) => r.event.row_id);
}

const MANAGER_ROLES: ReadonlyArray<StaffUser['role']> = ['MANAGER', 'OWNER'];

export interface ManagerAuthInput {
  managerPin: string;
  reason: string;
}

export interface PaymentInput {
  orderId: UUID;
  amount: number;
  tip_amount?: number;
  method: Payment['method'];
  status: 'APPROVED' | 'DECLINED';
  terminal_id: UUID | null;
  acquirer: Payment['acquirer'];
  acquirer_cnpj: string | null;
  card_brand: string | null;
  nsu: string | null;
  authorization_code: string | null;
  terminal_serial: string | null;
  idempotency_key: string;
  /** Modo "por item consumido": itens que serão marcados is_paid = true. */
  item_ids: UUID[];
  /** request_id da cobrança em andamento na maquininha que originou este pagamento. */
  charge_request_id?: string | null;
  /**
   * Id do pagamento, quando a nuvem já o gravou (recebimento da senha gravado junto com o acerto
   * do entregador): o envio da fila devolve o mesmo pagamento (GPT, rodada 11 do PR #54).
   */
  payment_id?: UUID;
}

/** Conta reaberta pelo estorno e cobrada de novo: a NFC-e da venda já existe e não se emite outra. */
export const NFCE_ALREADY_ISSUED = 'NFC-e já emitida para esta venda (a forma de pagamento mudou: confira com o contador)';

export interface PaymentOutcome {
  payment: Payment;
  order: Order;
  closed: boolean;
  /** Só em confirmReviewedCharge: o pagamento foi registrado, mas a trava de conferência NÃO saiu (a tela avisa). */
  reviewHoldKept?: boolean;
  /**
   * Só em confirmReviewedCharge, com pendência nativa da Stone já encerrada na maquininha: a trava só sai depois de o
   * pagamento estar gravado neste aparelho (o livro nativo não devolve mais a cobrança; se o app fechasse antes da
   * gravação, não sobraria nem o pagamento nem a trava). Resolve com o que aconteceu com a trava.
   */
  reviewHoldSettled?: Promise<'cleared' | 'not_saved' | 'refused'>;
}

/**
 * Cobrança incerta (MANUAL_REVIEW) que o comprovante da maquininha mostra
 * aprovada. NSU e autorização são digitados do papel, nunca gerados. Forma e
 * adquirente vêm da trava; só são aceitos aqui quando a trava é antiga e não os tem.
 */
/**
 * Cobrança incerta da Point Smart não entra pelo comprovante: o banco só aceita a aprovação do
 * Mercado Pago confirmada pelo servidor (db/schema_mercado_pago.sql).
 */
export const MERCADO_PAGO_MANUAL_ERROR =
  'Cobrança do Mercado Pago não se registra pelo comprovante: o servidor só aceita a aprovação confirmada pelo Mercado Pago. Use "Conferir no Mercado Pago" (PIN de gerente e motivo): o servidor lê a cobrança e registra o pagamento ou libera o valor, sem cobrar de novo.';

export interface ReviewedChargeInput {
  orderId: UUID;
  nsu: string;
  authorization_code: string;
  /** Maquininha separada: o valor que está no papel (obrigatório nela; tem de ser o da trava). */
  receipt_amount?: number;
  card_brand: string | null;
  method?: 'CREDIT' | 'DEBIT' | 'PIX';
  acquirer?: 'STONE' | 'PAGBANK' | 'EXTERNAL';
  /** Qual trava da comanda (reviewHoldKey); sem ela, a trava mostrada (a mais antiga). */
  holdKey?: string;
  /** Chave do pagamento quando a reserva foi trocada para a adquirente real (tchefood_reclaim_payment). */
  registerKey?: string;
  /** Stone nativa: a versão da pendência que o gerente conferiu, capturada quando a conferência começou. */
  examined?: StoneExamined | null;
}

/** Linha da venda de balcão (Ficha Rápida): unidades inteiras, uma ficha por unidade. */
export interface CounterLine {
  product_id: UUID;
  quantity: number;
  modifiers: SelectedModifier[];
  meat_doneness: string | null;
}

/** Linha do pedido com senha (totem ou caixa). Mesmo formato do lançamento da comanda. */
export interface PickupLine {
  product_id: UUID;
  quantity: number;
  modifiers: SelectedModifier[];
  meat_doneness: string | null;
  half_product_ids: UUID[];
  quick_tags: string[];
  free_notes: string;
}

export interface PickupOrderInput {
  lines: PickupLine[];
  fulfillment: FulfillmentType;
  customerName: string | null;
  /** Obrigatório na entrega própria (fulfillment DELIVERY). */
  delivery?: DeliveryAddressInput;
}

/** Código do produto técnico da taxa de entrega (fora do cardápio). */
export const DELIVERY_FEE_CODE = 'TAXA-ENTREGA';

export interface LoyaltyInput {
  phone: string;
  name: string | null;
  cpf: string | null;
  optIn: boolean;
}

export interface CashbackEarnOutcome {
  customer: LoyaltyCustomer;
  entry: CashbackLedgerEntry;
  balance: number;
}

/** Venda de balcão sem resposta definitiva da maquininha (aguarda conferência). */
export const COUNTER_EVENT_LABEL = 'Ficha de Balcão';

export interface DispatchSummary {
  count: number;
  sectors: OrderItem['sector'][];
  items: OrderItem[];
}

interface DataSlice {
  tenant: Tenant;
  staff: StaffUser[];
  terminals: PosTerminal[];
  categories: Category[];
  products: Product[];
  modifierGroups: ModifierGroup[];
  modifierOptions: ModifierOption[];
  productModifierGroups: ProductModifierGroup[];
  tables: DiningTable[];
  orders: Order[];
  orderItems: OrderItem[];
  payments: Payment[];
  auditLogs: AuditLog[];
  printers: PrinterConfig[];
  suppliers: Supplier[];
  purchaseInvoices: PurchaseInvoice[];
  purchaseInvoiceItems: PurchaseInvoiceItem[];
  stockMovements: StockMovement[];
  supplierProductLinks: SupplierProductLink[];
  // Fase 5
  kegTaps: KegTap[];
  kegTapProducts: KegTapProduct[];
  kegHistory: KegHistory[];
  eventTickets: EventTicket[];
  loyaltyCustomers: LoyaltyCustomer[];
  cashbackLedger: CashbackLedgerEntry[];
  /** Etapa 0 — preço por dia/horário. */
  priceSchedules: PriceSchedule[];
  /** Etapa 0 — exceções ao padrão de permissões por perfil. */
  rolePermissions: RolePermission[];
  /** Caixa (db/schema_caixa.sql): turnos de caixa e movimentos de suprimento/sangria. */
  cashSessions: CashSession[];
  cashMovements: CashMovement[];
  /** Entrega própria (db/schema_entrega.sql). */
  deliveryZones: DeliveryZone[];
  couriers: Courier[];
  ownDeliveries: OwnDelivery[];
  courierSettlements: CourierSettlement[];
  /** Avaliações dos clientes (db/schema_avaliacoes.sql). */
  reviews: Review[];
}

/** Sessão do aparelho na nuvem (Supabase Auth). Tokens ficam só neste aparelho. */
export interface CloudSession {
  url: string;
  anon_key: string;
  email: string;
  access_token: string;
  refresh_token: string;
  /** Epoch em segundos (campo expires_at do Supabase Auth). */
  expires_at: number;
  tenant_id: UUID;
}

export interface SyncStatus {
  last_success_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  /** Evento que o servidor recusou (fica parado na fila até ser resolvido). */
  blocked_event_id: UUID | null;
}

export interface PullStatus {
  last_pull_at: string | null;
  last_error: string | null;
  /** Pessoas ativas na equipe da nuvem que este aparelho ainda não tem (entram com "Atualizar equipe"). */
  cloud_staff_unknown: number;
  /** Última leitura das contas e mesas da nuvem (src/lib/sync/orderPull.ts). Ausente nas versões antigas. */
  last_orders_pull_at?: string | null;
  /**
   * De qual leitura é last_error: a leitura que dá certo limpa só o erro dela (a das contas não
   * apaga a falha dos cadastros, e vice-versa). Ausente nas versões antigas (= cadastros).
   */
  last_error_source?: PullSource | null;
  /**
   * GPT r17: até onde este aparelho já leu e aplicou os estornos e encerramentos feitos em outros aparelhos
   * (audit_logs.server_seq da loja). Mora aqui, junto das contas que descreve (e não no localStorage, que as abas do
   * navegador dividem): quem avança o ponto é quem aplicou a alteração, na mesma memória e no mesmo estado salvo.
   */
  refund_seq?: number;
  /**
   * Falha da última leitura dos estornos e encerramentos feitos em outros aparelhos, à parte de last_error: só a
   * leitura dos estornos que dá certo a limpa, não a das contas nem a dos cadastros (GPT, rodada 17 do PR #54).
   */
  refund_error?: string | null;
  /** Nota nova parada porque o plano da loja não pôde ser lido (null: a última leitura do plano deu certo). */
  plan_error?: string | null;
}

/** Leitura da nuvem: cadastros (cloudPull.ts) ou contas e mesas (orderPull.ts). */
export type PullSource = 'catalog' | 'orders';

export const EMPTY_PULL_STATUS: PullStatus = { last_pull_at: null, last_error: null, cloud_staff_unknown: 0 };

export interface JoinCloudStoreInput {
  session: CloudSession;
  snapshot: CloudSnapshot;
  /** Equipe com os PINs, entregue pelo servidor depois de conferir o PIN de quem está entrando. */
  staff: StaffUser[];
  /** Gerente ou proprietário que confirmou com o PIN: entra logado. */
  userId: UUID;
}

export interface CategoryDraft {
  id?: UUID;
  name: string;
  sort_order: number;
  icon_name: string | null;
  active: boolean;
}

export interface ModifierGroupDraft {
  id?: UUID;
  name: string;
  min_selection: number;
  max_selection: number;
  required: boolean;
}

export interface ModifierOptionDraft {
  id?: UUID;
  group_id: UUID;
  name: string;
  additional_price: number;
  /** Combo: produto que a opção coloca no pedido (null = adicional comum). Ausente = mantém. */
  component_product_id?: UUID | null;
  component_quantity?: number;
}

export interface TenantDraft {
  name: string;
  legal_name: string;
  cnpj: string;
  state_registration: string | null;
  city: string;
  state: string;
  default_service_fee_pct: number;
}

export interface NewStoreInput {
  tenant: TenantDraft;
  owner_name: string;
  owner_pin: string;
  /**
   * Conta da nuvem já validada (login feito) a que a loja nova fica ligada.
   * Assim o aparelho de demonstração vira a loja real da conta: o id da loja
   * passa a ser o tenant_id da conta.
   */
  cloud?: CloudSession;
}

interface DeviceSlice {
  currentUserId: UUID | null;
  tray: TrayItem[];
  outbox: SyncEvent[];
  /** Eventos que a nuvem recusou: fora da fila (não travam o resto) até alguém reenviar. */
  syncRejected: RejectedSyncEvent[];
  /**
   * Contas abertas por moveLateItemsToNewOrder (itens atrasados de conta encerrada). Se o banco
   * recusar uma delas com mesa ocupada, a mesa já é de outro cliente: essa conta nunca é juntada
   * à conta da mesa (auditoria interna, rodada 8 do PR #54). Opcional: aparelho antigo não tem.
   */
  lateItemsOrderIds?: UUID[];
  /** Último plano lido da nuvem (vale sem internet). Opcional: aparelho antigo, ou que nunca leu, tem tudo liberado. */
  storePlan?: StorePlan | null;
  /** Loja de demonstração: "ver como" o plano escolhido na Retaguarda (null = tudo). */
  demoPlan?: PlanId | null;
  managerPinFailures: number;
  managerPinLockedUntil: number | null;
  /**
   * Falhas seguidas do login por PIN neste aparelho e a duração (ms) da espera em vigor (loginLock.ts).
   * A espera é medida por relógio monotônico, não pela hora do sistema. Opcionais: aparelho antigo não tem.
   */
  loginFailures?: number;
  loginLockMs?: number;
  /**
   * Só na memória (fora do `partialize`): uma tentativa de login ainda está sendo gravada no aparelho
   * (`loginSaving`) ou a gravação falhou (`loginSaveFailed`). Enquanto isso o login não aceita nova tentativa
   * e nenhuma sessão é aberta nem resposta sobre o PIN é dada (GPT, rodadas 2 a 5 do PR #88, P1-04).
   */
  loginSaving?: boolean;
  loginSaveFailed?: boolean;
  soundEnabled: boolean;
  hydrated: boolean;
  /** Sequencial de numeração da NFC-e (série 1) deste aparelho emissor. */
  nfceSeq: number;
  /** Abre o simulador 80mm vs 58mm a cada despacho para produção. */
  showPrintSimulator: boolean;
  cloud: CloudSession | null;
  syncStatus: SyncStatus;
  /** Nuvem → aparelho: última leitura dos cadastros (ver src/lib/sync/cloudPull.ts). */
  pullStatus: PullStatus;
  /** Cobranças em andamento na maquininha (persistidas para sobreviver a recarga). */
  pendingCharges: PendingCharge[];
  /**
   * Horários dos caixas da loja lidos da nuvem pela leitura das contas (abertos ou fechados nas
   * últimas 24 h, de qualquer aparelho). Só servem para o aviso de dinheiro recebido com o caixa
   * fechado (cashOutsideSessions); não entram em cashSessions. Ausente nas versões antigas (= []).
   */
  cloudCashRanges?: CashRange[];
  /**
   * Contas que a última leitura da nuvem deixou de lado (CloudOrders.skippedOrderIds: valor que
   * esta versão do app não conhece). Elas não são cobradas aqui (chargeBlock): a cópia deste
   * aparelho pode estar velha (auditoria interna, rodada 8 do PR #54). Ausente nas versões antigas (= []).
   */
  cloudSkippedOrderIds?: UUID[];
  /**
   * Contas antigas deste aparelho (em aberto aqui ou com entrega sem acerto) que ainda não foram
   * conferidas com a nuvem: com mais de 500, cada leitura pede um lote, e a conta que espera o
   * lote dela pode ter sido encerrada em outro aparelho há mais de 24 h (GPT, rodada 15 do PR #54).
   * Não são cobradas aqui até o lote delas chegar (chargeBlock), e a tela avisa. Ausente nas
   * versões antigas (= []).
   */
  cloudUnreconciledOrderIds?: UUID[];
  /**
   * Vendas de balcão (Ficha Rápida) que chegaram pagas pela leitura da nuvem: foram recebidas em
   * outro aparelho, que imprime as fichas delas. Este aparelho não as imprime, porque não tem as
   * fichas já entregues ao cliente e imprimiria outro jogo de códigos (Codex, PR #54). Ausente = [].
   */
  cloudClosedCounterOrderIds?: UUID[];
  /**
   * Acertos mandados à nuvem sem resposta (podem ter sido gravados): o quadro da entrega oferece
   * "tentar de novo" com o mesmo id e os mesmos termos. Da loja: sai na troca de loja. Ausente
   * nas versões antigas (= []) (auditoria interna, rodada 8 do PR #54).
   */
  courierSettlePending?: CourierSettlePendingEntry[];
  /** Loja que este aparelho já ligou à nuvem (fica ao desconectar): o acerto sem nuvem é recusado nela. */
  cloudLinkedTenantId?: UUID | null;
  /**
   * Acertos gravados na nuvem com pendência neste aparelho (senha paga na entrega não recebida,
   * sangria não feita): ficam no quadro da entrega até serem terminados. Ausente = [].
   */
  courierSettleFollowUps?: CourierSettleFollowUp[];
  /**
   * Entregas que este aparelho acertou há pouco (até COURIER_SETTLED_KEEP_MS): a leitura das
   * contas lida antes do acerto não as devolve para "sem acerto". Ausente = [].
   */
  courierSettledRecently?: CourierSettledRecently[];
  /** NFC-e real (emit-nfce) por comanda, como o servidor respondeu. Ver src/lib/sync/nfceEmission.ts. */
  nfceCloud: Record<UUID, NfceCloudRecord>;
  /** Comandas que o operador pediu para emitir/consultar já (botão da tela). */
  nfceForced: UUID[];
  /**
   * Loja da nuvem a que os dados deste aparelho pertencem, mesmo com a sessão
   * desconectada. Enquanto for a loja atual, a NFC-e é real (servidor), nunca simulada.
   */
  cloudTenantId: UUID | null;
}

interface Actions {
  /** Abre a sessão pelo PIN, sem política de tentativas (uso interno e de testes). A tela usa `attemptLogin`. */
  login: (pin: string) => ActionResult<StaffUser>;
  /**
   * Tentativa de login da tela, com bloqueio progressivo. A tentativa é reservada (contada como falha) e gravada
   * no aparelho ANTES de o PIN ser conferido; só depois da gravação confirmada o resultado, certo ou errado, sai.
   */
  attemptLogin: (pin: string) => Promise<ActionResult<StaffUser>>;
  logout: () => ActionResult;

  openTable: (tableId: UUID, customerCount: number, customerCpf: string | null) => ActionResult<Order>;
  releaseTable: (tableId: UUID) => ActionResult;
  updateCustomerCount: (orderId: UUID, count: number) => ActionResult;
  requestBill: (orderId: UUID) => ActionResult;
  resumeService: (orderId: UUID) => ActionResult;

  addToTray: (item: Omit<TrayItem, 'tray_id' | 'added_at'>) => ActionResult<TrayItem>;
  updateTrayQty: (trayId: UUID, quantity: number) => void;
  removeFromTray: (trayId: UUID) => void;
  clearTray: (orderId: UUID) => void;
  dispatchTray: (orderId: UUID) => ActionResult<DispatchSummary>;
  markItemDelivered: (itemId: UUID) => ActionResult;
  /** Loja sem a tela da cozinha: o salão e o caixa marcam de uma vez o que ficou pronto ou foi entregue. */
  setItemsStage: (itemIds: UUID[], stage: 'READY' | 'DELIVERED') => ActionResult<OrderItem[]>;

  cancelOrderItem: (itemId: UUID, auth: ManagerAuthInput) => ActionResult<AuditLog>;
  removeServiceFee: (orderId: UUID, auth: ManagerAuthInput) => ActionResult<AuditLog>;
  restoreServiceFee: (orderId: UUID) => ActionResult<AuditLog>;
  applyDiscount: (orderId: UUID, amount: number, auth: ManagerAuthInput) => ActionResult<AuditLog>;

  // Fase 2 — fechamento / rachadinha
  startCheckout: (orderId: UUID) => ActionResult;
  registerPayment: (input: PaymentInput) => ActionResult<PaymentOutcome>;
  /** Reserva a conta enquanto a maquininha processa: bloqueia descontos, cancelamentos e outros pagamentos. */
  beginTerminalCharge: (orderId: UUID, requestId: string, amount: number) => ActionResult;
  /** Encerra conta zerada sem nenhum pagamento (tudo cancelado ou 100% de desconto) e libera a mesa. */
  closeZeroOrder: (orderId: UUID) => ActionResult<Order>;
  endTerminalCharge: (requestId: string) => void;
  /**
   * Registra a cobrança incerta que a maquininha aprovou (NSU + autorização do comprovante,
   * PIN de gerente, audit_log) sem cobrar de novo. Libera a trava e fecha a conta se quitou.
   */
  confirmReviewedCharge: (input: ReviewedChargeInput, auth: ManagerAuthInput) => ActionResult<PaymentOutcome>;
  /**
   * Trava CLAIM_RELEASED (o gerente liberou a reserva com a maquininha aprovada): o caixa estornou na
   * maquininha; PIN de gerente e motivo tiram a trava. Registro só local em audit_logs.
   */
  /**
   * "Estornei / devolvi": tira a trava CLAIM_RELEASED / PAYMENT_REJECTED com o PIN de gerente. Ligado à nuvem, só
   * com o id do audit_log que o servidor gravou (tchefood_authorize_claim_refunded, via claimFlow.confirmClaimRefunded);
   * o registro daqui fica só neste aparelho (não sobe pela fila) e aponta para esse id.
   */
  resolveRefundedClaimHold: (orderId: UUID, auth: ManagerAuthInput, holdKey?: string, server?: RefundedServerProof, examined?: StoneExamined | null) => ActionResult<AuditLog>;
  /**
   * Confere só o PIN de gerente e o motivo, sem registrar a ação (antes de um passo no servidor). PIN errado conta
   * para o bloqueio e fica no audit_log como as outras tentativas.
   */
  verifyManagerPin: (auth: ManagerAuthInput, context: { orderId: UUID | null; action: AuditActionType }) => ActionResult<StaffUser>;
  /**
   * Pagamento APROVADO aqui que o servidor não aceitou (reserva liberada antes de chegar, ou recusado): sai da
   * conta (status REFUNDED, motivo local), o evento sai da fila, o saldo é recalculado e a conta reabre.
   * Recusa se o pagamento já subiu (não está na fila nem nos recusados).
   */
  withdrawUnacceptedPayment: (idempotencyKey: string, reason: string) => ActionResult<{ payment: Payment; nfceIssued: boolean }>;
  /**
   * Estorno da cobrança da Point já GRAVADO no servidor (ação `refund` da point-charge respondeu REFUNDED): espelha
   * aqui o que o servidor fez — o pagamento da chave vira REFUNDED e o saldo da conta é recalculado (conta fechada
   * segue fechada, como no servidor) —, tira a trava desta chave e guarda o registro só neste aparelho. Nada sobe pela
   * fila: o servidor já tem o estorno e o registro dele (POINT_PAYMENT_REFUNDED).
   */
  /**
   * Espelha aqui o estorno da Point que o servidor registrou. opts.paymentRegistered: a resposta do servidor diz se ele
   * tem o pagamento (point-charge, ação refund); false com a inclusão ainda na fila daqui: desfaz as consequências do
   * registro (auditoria interna 2, P1-A).
   */
  mirrorServerPointRefund: (
    idempotencyKey: string,
    reason: string,
    opts?: {
      paymentRegistered?: boolean;
      /** GPT r10 (a verificar 4): o registro do estorno no servidor e o gerente que autorizou, quando a resposta traz. */
      /** Registro POINT_PAYMENT_REFUNDED do servidor: o local usa o mesmo id (a leitura da nuvem não duplica). */
      serverAuditId?: string | null;
      /** Registro da autorização do gerente no servidor. */
      authorizationAuditId?: string | null;
      managerId?: string | null;
    },
  ) => ActionResult<{ payment: Payment | null; nfceIssued: boolean; reopened: boolean }>;
  /**
   * GPT r10 (P1-01): o servidor encerrou a conta reaberta pelo estorno como venda devolvida
   * (tchefood_close_refunded_order). Só depois da resposta dele: a conta fecha aqui com o saldo baixado e o registro
   * ORDER_REFUNDED_WRITE_OFF com o mesmo id do servidor (só local; o servidor grava o dele).
   */
  mirrorRefundedOrderWriteOff: (
    orderId: UUID,
    server: { auditId: UUID; managerId: UUID | null; writtenOffCents: number | null; cumulativeWrittenOffCents?: number | null; closedAt?: string | null },
    reason: string,
  ) => ActionResult<{ writtenOff: number }>;
  /**
   * GPT r12 (P1-02, P1-03): traz para este aparelho o estado oficial de uma conta (tchefood_order_snapshot): status,
   * fechamento e totais da conta, situação dos pagamentos e dos itens, e os registros do estorno e da venda devolvida.
   * Só local (nada vai para a fila: é o que o servidor já tem). Com alteração desta conta ainda na fila daqui, não
   * mexe (kind 'pending'): o servidor ainda não tem o que este aparelho fez.
   */
  applyServerOrderSnapshot: (snapshot: ServerOrderSnapshot) => ActionResult<{ kind: 'applied' | 'pending' | 'rejected'; status: OrderStatus }>;

  // Fase 3 — KDS e QR Code
  advanceItemStatus: (itemId: UUID) => ActionResult<OrderItem>;
  advanceItems: (itemIds: UUID[]) => ActionResult<OrderItem[]>;
  qrPlaceOrder: (tableId: UUID, drafts: Array<Omit<TrayItem, 'tray_id' | 'added_at' | 'order_id'>>) => ActionResult<DispatchSummary>;
  qrRequestBill: (tableId: UUID) => ActionResult;

  // Módulo de impressoras ESC/POS
  upsertPrinter: (printer: PrinterConfig) => ActionResult<PrinterConfig>;
  removePrinter: (printerId: string) => void;
  setShowPrintSimulator: (v: boolean) => void;

  // Fase 5 — Buffet a quilo (balança)
  addWeighedToTray: (orderId: UUID, productId: UUID, grossGrams: number, tareGrams: number, source: WeightSource) => ActionResult<TrayItem>;

  // Fase 5 — Ficha Rápida / Balcão & Eventos
  createCounterSale: (lines: CounterLine[]) => ActionResult<Order>;
  /** Desiste de uma venda de balcão ainda não paga (PIN de gerente: os itens viram CANCELED auditados). */
  voidCounterSale: (orderId: UUID, auth: ManagerAuthInput) => ActionResult;
  /** Emite (ou devolve as já emitidas) as fichas de uma venda de balcão paga. Idempotente. */
  issueEventTickets: (orderId: UUID) => ActionResult<EventTicket[]>;
  redeemEventTicket: (rawToken: string) => ActionResult<EventTicket>;

  // Totem de autoatendimento / pedido no caixa (pedido com senha que vai ao KDS depois de pago)
  createPickupOrder: (input: PickupOrderInput) => ActionResult<Order>;
  /** Desiste de um pedido com senha ainda não pago (PIN de gerente, itens auditados). */
  voidPickupOrder: (orderId: UUID, auth: ManagerAuthInput) => ActionResult;
  /** Fecha o modo totem neste aparelho (PIN de gerente; fica no audit_log). */
  exitKioskMode: (auth: ManagerAuthInput) => ActionResult;

  // Fase 5 — Barris de chopp
  registerKegWaste: (tapId: UUID, ml: number, reason: string) => ActionResult<KegTap>;
  recordKegReading: (tapId: UUID, remainingMl: number) => ActionResult<KegTap>;
  tapNewKeg: (tapId: UUID, keg: { beer_name: string; total_capacity_ml: number; keg_cost: number }, auth: ManagerAuthInput) => ActionResult<KegTap>;

  // Fase 5 — CRM de cashback
  earnCashback: (orderId: UUID, input: LoyaltyInput) => ActionResult<CashbackEarnOutcome>;
  redeemCashback: (orderId: UUID, phone: string) => ActionResult<{ amount: number; customer: LoyaltyCustomer }>;

  setSoundEnabled: (enabled: boolean) => void;
  setHalfAndHalfPricing: (rule: HalfAndHalfPricing) => void;
  /** Volta tudo aos dados de exemplo, sem conferir nada. A tela usa `restoreDemo`. */
  resetDemo: () => void;
  /** "Restaurar seed": só na loja de demonstração (loja de verdade perderia as vendas sem volta). */
  restoreDemo: () => ActionResult<void>;

  // Compras / estoque
  /** Importa a NF-e de compra (XML) com as decisões da conferência. Só gerente/proprietário. */
  importPurchaseInvoice: (xml: string, decisions: PurchaseItemDecision[]) => ActionResult<PurchaseImportPlan>;
  // Etapa 0 — cadastros
  saveCategory: (draft: CategoryDraft) => ActionResult<Category>;
  /**
   * `photo_seen`: a foto que a pessoa viu quando decidiu trocar (photoSeenOf). Trocar ou remover a foto de
   * um produto que já existe só vale por cima dela: se mudou nesse meio-tempo, nada é salvo.
   */
  saveProduct: (draft: Omit<ProductDraft, 'id'> & { id?: UUID; photo_seen?: string }) => ActionResult<Product>;
  setProductAvailable: (productId: UUID, available: boolean) => ActionResult<Product>;
  /** A nuvem respondeu ao envio de uma foto: `cloud` é a que ela tem agora. Uma troca feita aqui no meio do envio continua. */
  applyCloudPhoto: (productId: UUID, cloud: CloudPhoto) => void;
  /** Outro aparelho também mudou a foto: fica a deste aparelho (envia depois) ou a que já está na nuvem. */
  resolvePhotoConflict: (productId: UUID, keep: 'mine' | 'cloud') => ActionResult<Product>;
  saveModifierGroup: (draft: ModifierGroupDraft) => ActionResult<ModifierGroup>;
  saveModifierOption: (draft: ModifierOptionDraft) => ActionResult<ModifierOption>;
  removeModifierOption: (optionId: UUID) => ActionResult;
  setProductModifierGroups: (productId: UUID, groupIds: UUID[]) => ActionResult;
  savePriceSchedule: (draft: Omit<PriceScheduleDraft, 'id'> & { id?: UUID }) => ActionResult<PriceSchedule>;
  saveTable: (draft: Omit<TableDraft, 'id'> & { id?: UUID }) => ActionResult<DiningTable>;
  /** Cria os cartões de comanda numerados de `from` a `to` (pula os que já existem). */
  createCards: (from: number, to: number) => ActionResult<DiningTable[]>;
  /** Ativa ou desativa um cartão (perdido ou quebrado); só cartão livre é desativado. */
  setCardActive: (cardId: UUID, active: boolean) => ActionResult<DiningTable>;
  /** Abre a conta do cartão pelo número (1 pessoa); se já estiver em uso, devolve a conta aberta. */
  openCard: (number: number) => ActionResult<Order>;
  saveStaff: (draft: Omit<StaffDraft, 'id'> & { id?: UUID }, auth?: ManagerAuthInput) => ActionResult<StaffUser>;
  setRolePermission: (role: StaffUser['role'], permission: Permission, allowed: boolean, auth: ManagerAuthInput) => ActionResult<RolePermission>;
  updateTenant: (draft: TenantDraft) => ActionResult<Tenant>;
  startNewStore: (input: NewStoreInput, auth: ManagerAuthInput) => ActionResult<Tenant>;

  // Etapa 0 — nuvem
  setCloudSession: (session: CloudSession | null) => ActionResult;
  /** Aparelho novo: troca os dados deste aparelho pelos cadastros da loja da nuvem. */
  joinCloudStore: (input: JoinCloudStoreInput) => ActionResult<Tenant>;
  /** Aplica os cadastros lidos da nuvem; o que ainda não subiu daqui fica como está. */
  applyCloudSnapshot: (snapshot: CloudSnapshot) => ActionResult<{ unknownStaff: number }>;
  /** Equipe com PIN vinda do servidor ("Atualizar equipe"). */
  applyCloudStaff: (staff: StaffUser[]) => ActionResult<{ added: number }>;
  /**
   * Contas, itens, pagamentos e ocupação das mesas lidos da nuvem (src/lib/sync/orderPull.ts):
   * a nuvem manda no dinheiro; conta com mudança deste aparelho ainda pendente fica como está.
   */
  /**
   * `unreconciledOrderIds`: contas antigas que esta foto não conferiu (lote de outra leitura;
   * GPT, rodada 15 do PR #54). Ausente: nenhuma.
   */
  applyCloudOrders: (snapshot: CloudOrders, opts?: { unreconciledOrderIds?: UUID[] }) => ActionResult<{ replaced: number }>;
  /**
   * Conta recusada porque a mesa já tinha outra conta aberta (outro aparelho abriu antes,
   * TCHEFOOD_MESA_OCUPADA): os itens dela passam para a conta aberta da mesa e a conta
   * recusada sai deste aparelho (a nuvem nunca a gravou). Se só a conta recusada tem CPF na nota,
   * recusa com REJECTED_ORDER_ONLY_CPF: o CPF pode ser de outro cliente da mesa, então não vai
   * sozinho para a conta da mesa. `dropCpf: true` é a decisão do operador de passar os itens sem
   * o CPF (a conta da mesa continua sem CPF). CPFs diferentes nas duas contas seguem recusados.
   */
  moveRejectedOrderToTableOrder: (eventId: UUID, opts?: { dropCpf?: boolean }) => ActionResult<{ targetOrderId: UUID; items: number }>;
  /**
   * Item recusado porque a conta já foi encerrada em outro aparelho (TCHEFOOD_CONTA_ENCERRADA):
   * os itens desta conta que ainda não subiram vão para uma conta nova da mesma mesa, para
   * serem cobrados; a conta encerrada fica como o banco mandar.
   */
  moveLateItemsToNewOrder: (eventId: UUID) => ActionResult<{ newOrderId: UUID; items: number }>;
  /**
   * Conta de itens atrasados (moveLateItemsToNewOrder) recusada com mesa ocupada
   * (TCHEFOOD_MESA_OCUPADA): a mesa já é de outro cliente. Tira a conta deste aparelho com os
   * eventos dela (fila e recusados) e devolve os itens (nome × quantidade) para o operador lançar
   * de novo com o caixa. Nada foi cobrado: a nuvem nunca gravou a conta. Recusa se a conta tem
   * pagamento, desconto, cancelamento ou cashback. `preview: true` só confere e devolve a lista,
   * sem mudar nada (auditoria interna, rodada 8 do PR #54).
   */
  discardLateItemsOrder: (eventId: UUID, opts?: { preview?: boolean }) => ActionResult<{ orderId: UUID; items: Array<{ name: string; quantity: number }> }>;
  setPullError: (message: string, source?: PullSource) => void;
  /** Grava a resposta da emit-nfce (só com a loja na nuvem) e espelha a situação na comanda. */
  applyNfceOutcome: (orderId: UUID, outcome: NfceEmitOutcome, nowMs?: number) => ActionResult<NfceCloudRecord>;
  /** Botão "Emitir / consultar agora": a próxima rodada da sincronização chama a emit-nfce. */
  requestNfceNow: (orderId: UUID) => ActionResult;
  /** Guarda até onde os estornos de outros aparelhos já foram aplicados aqui (só anda para a frente). */
  setRefundSeq: (seq: number) => void;
  /** Plano lido da nuvem: só vale para a loja deste aparelho. */
  setStorePlan: (plan: StorePlan) => void;
  /** Loja de demonstração: escolhe o plano a mostrar (null = tudo). Em loja real não faz nada. */
  setDemoPlan: (plan: PlanId | null) => void;
  /** Falha (texto) ou sucesso (null) da leitura dos estornos de outros aparelhos (pullStatus.refund_error). */
  setRefundError: (message: string | null) => void;
  /** Falha (texto) ou sucesso (null) da leitura do plano de que uma nota nova depende (pullStatus.plan_error). */
  setPlanError: (message: string | null) => void;
  ackSyncedEvents: (eventIds: UUID[]) => void;
  setSyncError: (message: string | null, blockedEventId: UUID | null) => void;
  /** Tira da fila os eventos recusados pela nuvem e guarda em syncRejected. */
  rejectSyncEvents: (rejections: Array<{ eventId: UUID; status: number; message: string }>) => void;
  /** Devolve os recusados para o começo da fila, na ordem original, para nova tentativa. */
  /** Volta os recusados para a fila; os de `keep` ficam nos recusados (ex.: pagamento à espera do gerente). */
  retryRejectedSync: (keep?: ReadonlyArray<string>) => void;
  /** Volta só estes recusados para a fila, na frente (ex.: pagamento cuja reserva foi pedida agora). */
  requeueRejectedEvents: (eventIds: ReadonlyArray<string>) => void;
  /** Mudança antiga da mesa sem a lista de campos (tableEditOnly): sai da fila para os recusados. */
  parkLegacyTableReviews: () => void;
  /**
   * Autorização de gerente recusada (fila antiga sem PIN, ou PIN trocado em outro
   * aparelho antes de subir): o mesmo gerente digita o PIN atual e o evento fica
   * pronto para Reenviar recusados (o servidor confere outra vez, com o bloqueio).
   */
  confirmRejectedAuthorization: (eventId: UUID, managerPin: string) => ActionResult;
  /**
   * Item recusado pela nuvem porque o preço não bate com o cadastro (ou o servidor não
   * consegue conferir): o gerente aceita com PIN e motivo. A autorização (PRICE_OVERRIDE,
   * presa ao id e ao preço do item) sobe antes do item, que volta para a frente da fila.
   */
  approveRejectedItemPrice: (eventId: UUID, auth: ManagerAuthInput) => ActionResult<AuditLog>;
  /**
   * Conta recusada pela nuvem porque o desconto dela lá é outro (outro aparelho ou o
   * cashback mudou a conta): adota o desconto da nuvem neste aparelho e reenvia a conta.
   * Com troca de desconto autorizada ainda na fila desta conta, o gerente confirma de novo
   * com o PIN (auth): a autorização da fila descreve a troca a partir do desconto velho.
   */
  adoptCloudDiscount: (eventId: UUID, auth?: ManagerAuthInput) => ActionResult<number>;
  /**
   * Desconto recusado pela nuvem com TF012 (abaixo do reservado ou do já pago): desfaz aqui o desconto, voltando ao
   * de antes (o que o servidor tem), tira a recusa e corrige o desconto das versões seguintes da conta na fila.
   * Sem isso a recusa segura a conta (inclusive o pagamento que consumiria a reserva).
   */
  revertRejectedDiscount: (eventId: UUID, auth: ManagerAuthInput) => ActionResult<{ discount: number }>;
  /**
   * Resgate de cashback recusado pela nuvem (o banco não concedeu o crédito): desfaz aqui o
   * resgate, a baixa dos créditos e o desconto da conta, e refaz as versões seguintes da conta
   * na fila sem o cashback. Até isso, a conta não é cobrada nem encerrada. Resgate da
   * versão anterior do aparelho (sem redeem_sources): não se sabe de quais créditos saiu;
   * só desfaz com o extrato do cliente lido agora da nuvem (cloud), e só se ele não tiver
   * crédito baixado sem resgate (P0-01 da rodada 10 do GPT).
   */
  undoRejectedCashbackRedeem: (eventId: UUID, cloud?: CloudCashback) => ActionResult<number>;

  // Caixa
  /** Abre o caixa com o fundo de troco. Um caixa aberto por loja. */
  openCashSession: (openingFloat: number) => ActionResult<CashSession>;
  /** Suprimento: dinheiro que entra na gaveta (troco do banco, por exemplo). */
  addCashSupply: (amount: number, reason: string) => ActionResult<CashMovement>;
  /** Nota do cliente (1 a 5) para uma conta já paga. Uma por conta. */
  addReview: (orderId: UUID, score: number, comment: string, source: ReviewSource) => ActionResult<Review>;
  /** Sangria: dinheiro que sai da gaveta. PIN de gerente + motivo; nunca mais do que há na gaveta. */
  /**
   * Sangria com PIN de gerente. `meta` entra na autorização gravada (na mesma gravação da sangria):
   * o acerto do entregador usa `courier_settlement_id` para saber, depois de uma interrupção, que a
   * sangria dele já foi feita.
   */
  addCashWithdrawal: (amount: number, auth: ManagerAuthInput, meta?: { courier_settlement_id: UUID }) => ActionResult<CashMovement>;
  /**
   * Fechamento cego: recebe só o que foi contado. Com diferença (sobra ou falta),
   * só fecha com PIN de gerente + motivo (auth); sem auth devolve o erro com a diferença.
   */
  /** machineCounted: total do relatório da maquininha separada (null = o operador fechou sem informar). */
  closeCashSession: (countedCash: number, notes: string | null, auth: ManagerAuthInput | null, machineCounted?: number | null) => ActionResult<CashSession>;

  // Entrega própria
  saveDeliveryZone: (draft: Pick<DeliveryZone, 'name' | 'fee' | 'eta_minutes' | 'active'> & { id?: UUID }) => ActionResult<DeliveryZone>;
  saveCourier: (draft: Pick<Courier, 'name' | 'phone' | 'fee_per_delivery' | 'active'> & { id?: UUID }) => ActionResult<Courier>;
  /**
   * Cadastro da Point Smart (Mercado Pago) desta loja: nome, terminal_id do Mercado Pago (vai em serial_number) e
   * ativa/desativada (online). O ID não muda depois do cadastro: trocar de aparelho = desativar e cadastrar outro.
   * Ativar (cadastrar ativa ou religar uma desativada) só com `check`, a lista do Mercado Pago lida agora, mostrando a
   * maquininha na conta da loja e no modo PDV: sem isso ela não aparece no caixa. O servidor confere de novo a cada cobrança.
   */
  savePointTerminal: (draft: { id?: UUID; name: string; serial_number: string; active: boolean }, check?: PointListing | null) => ActionResult<PosTerminal>;
  /** Cadastro da maquininha Stone pela nuvem (Stone Connect): nome, número de série (fixo) e ativa no caixa. Sem dinheiro. */
  saveStoneTerminal: (draft: { id?: UUID; name: string; serial_number: string; active: boolean }) => ActionResult<PosTerminal>;
  /** Pronto (saiu da cozinha) ou entregue. */
  setOwnDeliveryStatus: (deliveryId: UUID, status: 'READY' | 'DELIVERED') => ActionResult<OwnDelivery>;
  /** Entregador sai com as entregas escolhidas (rota). */
  dispatchOwnDeliveries: (deliveryIds: UUID[], courierId: UUID) => ActionResult<OwnDelivery[]>;
  /** Cancela a entrega de um pedido ainda não pago (PIN de gerente; desfaz a senha). */
  cancelOwnDelivery: (deliveryId: UUID, auth: ManagerAuthInput) => ActionResult;
  /**
   * Acerto do entregador: as senhas pagas na entrega recebem o pagamento em dinheiro
   * e, com payFromDrawer, o que ele ganhou sai do caixa como sangria (PIN de gerente).
   */
  settleCourier: (courierId: UUID, opts: { payFromDrawer: boolean; auth: ManagerAuthInput | null }) => ActionResult<CourierSettlement>;
  /**
   * Acerto do entregador com a loja ligada à nuvem: a nuvem grava o acerto primeiro
   * (tchefood_settle_courier, que recusa a entrega já acertada em outro aparelho) e só
   * depois as senhas são recebidas e o ganho sai da gaveta como sangria comum. Sem
   * internet não acerta. Sem nuvem (demonstração, loja só neste aparelho), é o settleCourier.
   */
  settleCourierOnline: (
    courierId: UUID,
    opts: {
      payFromDrawer: boolean;
      auth: ManagerAuthInput | null;
      /**
       * Repete o acerto sem resposta da nuvem com este id (courierSettlePending), com as mesmas
       * entregas e valores. Sem ele, acerta só as entregas fora de qualquer acerto sem resposta.
       */
      pendingId?: UUID;
      /** As entregas que o operador viu ao abrir o acerto: se mudaram, não acerta. */
      deliveryIds?: UUID[];
      /** Os valores que o operador viu (dinheiro a receber das senhas e ganho): se mudaram, não acerta. */
      expected?: { cash: number; fees: number };
      fetchFn?: FetchLike;
    },
  ) => Promise<ActionResult<CourierSettlement>>;
  /**
   * Termina um acerto gravado na nuvem com pendência neste aparelho (courierSettleFollowUps):
   * recebe as senhas que faltaram, faz a sangria com PIN de gerente, ou marca o ganho como pago
   * por fora. Devolve a pendência que sobrou (null = terminada).
   */
  finishCourierSettleFollowUp: (
    settlementId: UUID,
    // "Pago por fora" pede PIN de gerente e motivo, como a sangria (GPT, rodada 10 do PR #54).
    // Senha presa (conta sumiu, fechada sem este dinheiro, saldo ou recebimento diferente): sai da
    // pendência só com PIN de gerente e registro (GPT, rodada 10 do PR #54).
    step:
      | { kind: 'payments' }
      | { kind: 'withdrawal'; auth: ManagerAuthInput }
      | { kind: 'paid_outside'; auth: ManagerAuthInput }
      | { kind: 'payment_resolved'; delivery_id: UUID; auth: ManagerAuthInput },
  ) => ActionResult<CourierSettleFollowUp | null>;
}

export type TcheState = DataSlice & DeviceSlice & Actions;

export function migrateToKiosk(p: Partial<TcheState>): Partial<TcheState> {
  const orders = (p.orders ?? []).map((o) => ({ ...o, pickup_number: o.pickup_number ?? null, pickup_name: o.pickup_name ?? null, fulfillment_type: o.fulfillment_type ?? null }));
  const tables = p.tables ?? [];
  const staff = p.staff ?? [];
  const tenantId = p.tenant?.id ?? SEED_TENANT.id;
  // O usuário de demonstração do totem (PIN 4444) só entra na loja de demonstração;
  // numa loja real o totem é cadastrado na Equipe.
  const isDemo = tenantId === SEED_TENANT.id;
  const kioskUsers = isDemo ? SEED_STAFF.filter((u) => u.role === 'KIOSK' && !staff.some((x) => x.id === u.id)) : [];
  return {
    ...p,
    orders,
    tables: tables.some((t) => t.kind === 'KIOSK') ? tables : [...tables, kioskTable(tenantId, isDemo ? KIOSK_TABLE_ID : uuid())],
    staff: [...staff, ...kioskUsers],
  };
}

/** Mesa técnica dos pedidos com senha (totem e pedido no caixa) de uma loja. */
export function kioskTable(tenantId: UUID, id: UUID = uuid()): DiningTable {
  return {
    id,
    tenant_id: tenantId,
    number: 950,
    label: 'Totem / Pedido no caixa',
    area: 'Totem',
    capacity: 1,
    status: 'FREE',
    qr_code_token: null,
    current_order_id: null,
    active: true,
    updated_at: nowISO(),
    kind: 'KIOSK',
  };
}

function initialData(): DataSlice {
  return createSeedData();
}

/**
 * Início (relógio monotônico) da espera do login em vigor. Só existe na memória: ao abrir o app de novo
 * ele some e a espera recomeça inteira (loginLock.ts). `failures` amarra o relógio à falha que o criou.
 */
/** Leitura da nuvem que chegou com o login gravando: guardada e aplicada quando ele termina (a mais nova vale). */
let deferredCloudSnapshot: CloudSnapshot | null = null;
/** Liga só enquanto o próprio login aplica a leitura guardada (o store a recusaria por `loginSaving`). */
let applyingDeferredSnapshot = false;
let loginLockClock: { failures: number; startedAt: number } | null = null;

/**
 * Política da tentativa de login (PR #88): a tentativa é reservada e gravada antes de o PIN ser conferido, igual
 * para PIN certo e errado. Enquanto grava, `loginSaving` recusa novas tentativas e nada é informado; se a gravação
 * falhar (armazenamento cheio, recusado, só na memória), `loginSaveFailed` fecha o login até uma gravação dar
 * certo. Encerrar o app no meio da gravação não revela nada: o resultado nunca chegou a existir para quem tentou.
 */
const LOGIN_SAVE_FAILED_MESSAGE = 'Não foi possível gravar a segurança do login neste aparelho. Libere espaço, feche e abra o app e tente de novo.';
/** Leitura da nuvem recusada só porque o login está gravando; a próxima rodada da sincronização lê de novo. */
export const LOGIN_SYNC_DEFERRED_MESSAGE = 'Login em andamento: a leitura da nuvem será refeita em instantes.';

function initialDevice(): DeviceSlice {
  return {
    currentUserId: null,
    tray: [],
    outbox: [],
    syncRejected: [],
    lateItemsOrderIds: [],
    // Os caixas da nuvem são da loja: resetDemo não leva os da loja anterior (auditoria interna, rodada 8 do PR #54).
    cloudCashRanges: [],
    cloudSkippedOrderIds: [],
    cloudUnreconciledOrderIds: [],
    cloudClosedCounterOrderIds: [],
    // Os acertos do entregador pendentes são da loja (auditoria interna, rodada 8 do PR #54).
    courierSettlePending: [],
    courierSettleFollowUps: [],
    courierSettledRecently: [],
    storePlan: null,
    demoPlan: null,
    managerPinFailures: 0,
    managerPinLockedUntil: null,
    loginFailures: 0,
    loginLockMs: 0,
    loginSaving: false,
    loginSaveFailed: false,
    soundEnabled: true,
    hydrated: false,
    nfceSeq: 1000,
    showPrintSimulator: true,
    cloud: null,
    pendingCharges: [],
    syncStatus: { last_success_at: null, last_error: null, last_error_at: null, blocked_event_id: null },
    pullStatus: EMPTY_PULL_STATUS,
    nfceCloud: {},
    nfceForced: [],
    cloudTenantId: null,
  };
}

/** Linha de vínculo produto ↔ grupo não tem id próprio; a fila usa a chave composta. */
function linkEvent(op: 'INSERT' | 'DELETE', link: ProductModifierGroup): SyncEvent {
  return {
    id: uuid(),
    table: 'product_modifier_groups',
    op,
    row_id: `${link.product_id}:${link.group_id}`,
    payload: { ...link } as unknown as Record<string, unknown>,
    created_at: nowISO(),
  };
}

function permissionEvent(row: RolePermission): SyncEvent {
  return {
    id: uuid(),
    table: 'role_permissions',
    op: 'UPDATE',
    row_id: `${row.tenant_id}:${row.role}:${row.permission}`,
    payload: { ...row } as unknown as Record<string, unknown>,
    created_at: nowISO(),
  };
}

/**
 * Fila antiga (sem caused_by_payment_id): as mudanças da conta gravadas até este tempo depois do pagamento são
 * dele (withdrawUnacceptedPayment).
 */
export const LEGACY_CONSEQUENCE_WINDOW_MS = 1_000;

function syncEvent(table: SyncEvent['table'], op: SyncEvent['op'], row: { id: UUID }): SyncEvent {
  return {
    id: uuid(),
    table,
    op,
    row_id: row.id,
    payload: { ...row } as Record<string, unknown>,
    created_at: nowISO(),
    // Atualização da mesa: lista vazia = nada do cadastro mudado (o cadastro troca pela lista dele).
    // Sem a lista, o evento foi gravado por uma versão anterior (tableEditOnly) (GPT, rodada 10 do PR #54).
    ...(table === 'dining_tables' && op === 'UPDATE' ? { table_edit_fields: [] } : {}),
  };
}

/**
 * Evento de item. O item de chopp leva a torneira (keg_tap_id): no banco ele baixa o
 * barril engatado (tchefood_keg_on_item), então não pode subir antes de uma troca de
 * barril recusada da mesma torneira, senão o volume cairia no barril velho.
 */
function itemEvent(op: SyncEvent['op'], item: OrderItem, links: readonly KegTapProduct[]): SyncEvent {
  const ev = syncEvent('order_items', op, item);
  const link = item.keg_volume_ml ? links.find((l) => l.product_id === item.product_id) : undefined;
  return link ? { ...ev, keg_tap_id: link.tap_id } : ev;
}

/**
 * Salvar de novo a mesma pessoa/permissão substitui o que a nuvem não pode aceitar
 * daquele registro. O evento novo leva o estado completo da linha, então:
 *  - qualquer evento RECUSADO do mesmo registro sai dos recusados (o servidor não
 *    gravou nada dele; ex.: PIN repetido por dois aparelhos, corrigido agora na
 *    tela Equipe). Sem isso, o recusado seguraria o novo para sempre;
 *  - na fila, só o evento antigo sem staff_auth (gravado antes desta versão) sai,
 *    porque o servidor sempre o recusaria. Os outros da fila sobem antes do novo,
 *    cada um com a sua autorização e o seu audit_log.
 * O proprietário da loja nova (store_start) nunca é substituído.
 */
function isSameRecord(e: SyncEvent, replacement: SyncEvent): boolean {
  return e.table === replacement.table && e.row_id === replacement.row_id && !e.store_start;
}

function withSupersededLegacy(s: TcheState, event: SyncEvent): Pick<TcheState, 'outbox' | 'syncRejected'> {
  return {
    outbox: [...s.outbox.filter((e) => !(isSameRecord(e, event) && !e.staff_auth)), event],
    syncRejected: (s.syncRejected ?? []).filter((r) => !isSameRecord(r.event, event)),
  };
}

/** Mesa mudada pelo pagamento ou fechamento de uma comanda: o envio dela depende daquela comanda. */
function tableEventForOrder(table: DiningTable, orderId: UUID): SyncEvent {
  return { ...syncEvent('dining_tables', 'UPDATE', table), depends_on_order_id: orderId };
}

/**
 * audit_log de autorização de gerente para a fila: leva o PIN digitado para o servidor
 * conferir de novo (tchefood_authorize_manager). O PIN não entra no audit_log.
 */
/**
 * Item recusado pela nuvem por preço diferente do cadastro, ou que ela não consegue conferir
 * (db/schema_preco_gerente.sql): só esses o gerente aceita com PIN. Produto ou conta fora da
 * loja (TCHEFOOD_REGISTRO_LOJA; antes da rodada 4 vinha como TCHEFOOD_PRECO com "não encontrado
 * nesta loja") não é preço: o PIN não resolve, então fica na lista sem o botão.
 */
/**
 * Desconto que dá para desfazer numa recusa TF012 da conta: a versão recusada é a da troca de desconto (a última
 * autorização da conta até ela é DISCOUNT_APPLIED com este desconto, gravada na mesma ação — até 1 s antes). Recusa
 * de outro ajuste (retirada dos 10%, cancelamento de item: a autorização deles é a última) não desfaz desconto
 * nenhum, que pode já estar aceito pela nuvem. Devolve a autorização e o desconto de antes, ou null.
 */
export function revertibleRejectedDiscount(
  state: Pick<TcheState, 'auditLogs'>,
  r: Pick<RejectedSyncEvent, 'event' | 'message'>,
): { audit: AuditLog; before: number } | null {
  const e = r.event;
  if (e.table !== 'orders' || e.op !== 'UPDATE' || e.payload.discount_amount === undefined || !isTf012Rejection(r.message)) return null;
  const own = toCents(Number(e.payload.discount_amount));
  const at = Date.parse(e.created_at);
  if (!Number.isFinite(own) || !Number.isFinite(at)) return null;
  const last = state.auditLogs
    .filter((l) => l.order_id === e.row_id && Date.parse(l.created_at) <= at)
    .reduce<AuditLog | null>((a, l) => (!a || Date.parse(l.created_at) > Date.parse(a.created_at) ? l : a), null);
  if (!last || last.action_type !== 'DISCOUNT_APPLIED' || at - Date.parse(last.created_at) > 1_000) return null;
  if (toCents(Number(last.metadata?.discount_after)) !== own) return null;
  const before = Number(last.metadata?.discount_before);
  return Number.isFinite(before) ? { audit: last, before } : null;
}

export function isRejectedItemPrice(r: RejectedSyncEvent): boolean {
  const message = r.message ?? '';
  return r.event.table === 'order_items' && r.event.op === 'INSERT'
    && /TCHEFOOD_PRECO:/.test(message) && !/não encontrado nesta loja/.test(message);
}

export const CLAIM_MISSING_REGISTER_ERROR = 'Este pagamento não tem a reserva no servidor feita neste aparelho: nada foi registrado. Tente de novo (a reserva é pedida antes de receber).';
export const CLAIM_TERMS_REGISTER_ERROR = 'O pagamento não bate com a reserva feita no servidor (forma, maquininha ou valor): nada foi registrado.';

/**
 * Ligado à nuvem, pagamento aprovado que não é da Point precisa da reserva aberta com a mesma chave (feita
 * aqui: claimFlow grava chave e termos no registro local antes de pedir). Exceção conferida no servidor: o
 * dinheiro do entregador (chave entrega-<id>).
 */
/** Registro pelo comprovante de uma cobrança cuja chave já tem pagamento (aprovado ou recusado) neste aparelho. */
const REVIEWED_CHARGE_KEY_USED =
  'Esta cobrança já tem um pagamento registrado neste aparelho (aprovado ou recusado), então não dá para registrá-la pelo comprovante. Se a maquininha cobrou, estorne na maquininha e confirme o estorno aqui.';

function claimRequiredBlock(state: { cloud?: unknown }, input: Pick<PaymentInput, 'idempotency_key' | 'method' | 'acquirer'>, amount: number): string | null {
  if (!state.cloud || input.acquirer === 'MERCADO_PAGO' || input.idempotency_key.startsWith('entrega-')) return null;
  const c = localClaim(input.idempotency_key);
  if (!c) return CLAIM_MISSING_REGISTER_ERROR;
  const t = c.terms;
  if (t && (t.method !== input.method || t.acquirer !== input.acquirer || t.amount_cents !== toCents(amount))) return CLAIM_TERMS_REGISTER_ERROR;
  return null;
}

function managerAuthEvent(log: AuditLog, managerPin: string | null): SyncEvent {
  const event = syncEvent('audit_logs', 'INSERT', log);
  // Sem gerente (ex.: resgate de cashback), o audit_log sobe direto, sem RPC.
  return managerPin === null ? event : { ...event, manager_pin: managerPin };
}

/**
 * Mudança da entrega recusada porque a nuvem já tem a entrega na versão final (acertada com o
 * entregador ou cancelada, db/schema_entrega.sql): a recusa não se resolve neste aparelho e,
 * parada na lista, seguraria a entrega (a leitura não a corrige e o acerto ficaria travado).
 * Ela sai da lista e a próxima leitura traz a entrega da nuvem (auditoria interna, rodada 8
 * do PR #54). O aviso fica no estado da sincronização.
 */
const DELIVERY_FINAL_REFUSAL = /entrega já acertada com o entregador não muda|entrega cancelada não muda/;
function isFinalDeliveryRefusal(event: SyncEvent, message: string): boolean {
  return event.table === 'own_deliveries' && event.op === 'UPDATE' && DELIVERY_FINAL_REFUSAL.test(message);
}
export const DELIVERY_REFUSAL_DROPPED =
  'A nuvem já tem a versão final desta entrega (acertada ou cancelada em outro aparelho). A mudança deste aparelho foi descartada; a próxima leitura traz a entrega da nuvem.';

/**
 * Acerto pela nuvem em andamento (por entregador), só na memória do app. O acerto sem resposta
 * fica no estado persistido (courierSettlePending; auditoria interna, rodada 8 do PR #54).
 */
const courierSettleInFlight = new Set<UUID>();

/**
 * Acerto com o entregador em andamento ou com algo a terminar (sem resposta da nuvem, ou gravado
 * com pendência): a troca de loja espera, porque apagaria o que falta fazer e a resposta da nuvem
 * entraria na loja nova (Codex, PR #54).
 */
function courierSettleBlocksStoreChange(s: TcheState): string | null {
  if (courierSettleInFlight.size > 0) return 'Há um acerto com o entregador esperando a resposta da nuvem. Aguarde antes de trocar a loja deste aparelho.';
  if ((s.courierSettlePending ?? []).length > 0 || (s.courierSettleFollowUps ?? []).length > 0) {
    return 'Há acerto com o entregador para terminar no quadro da entrega ("sem resposta da nuvem" ou "com pendência"). Termine antes de trocar a loja deste aparelho.';
  }
  return null;
}

/**
 * Vendas de balcão fechadas por outro aparelho (chegaram pagas pela leitura, sem estarem pagas
 * aqui antes): as fichas delas são impressas lá. A lista guarda só as que ainda estão no aparelho.
 */
function cloudClosedCounter(before: TcheState, orders: readonly Order[], tables: readonly DiningTable[]): UUID[] {
  const counter = new Set(tables.filter((t) => t.kind === 'COUNTER').map((t) => t.id));
  const prev = new Set(before.cloudClosedCounterOrderIds ?? []);
  const out: UUID[] = [];
  for (const o of orders) {
    if (o.status !== 'CLOSED' || !counter.has(o.table_id)) continue;
    const local = before.orders.find((x) => x.id === o.id);
    const closedHere = local?.status === 'CLOSED' && !prev.has(o.id);
    if (!closedHere) out.push(o.id);
  }
  return out;
}

/** Colunas que o aparelho guarda de uma linha do servidor (tchefood_order_snapshot): o resto da linha fica lá. */
const ORDER_KEYS = ['id', 'tenant_id', 'table_id', 'opened_by_user_id', 'status', 'customer_count', 'customer_cpf', 'subtotal_items', 'charge_service_fee', 'service_fee_pct', 'service_fee_amount', 'discount_amount', 'total_amount', 'paid_amount', 'remaining_balance', 'nfce_status', 'nfce_key', 'opened_at', 'closed_at', 'pickup_number', 'pickup_name', 'fulfillment_type'] as const satisfies readonly (keyof Order)[];
const PAYMENT_KEYS = ['id', 'order_id', 'tenant_id', 'waiter_id', 'terminal_id', 'amount', 'tip_amount', 'method', 'status', 'acquirer', 'acquirer_cnpj', 'card_brand', 'nsu', 'authorization_code', 'terminal_serial', 'idempotency_key', 'created_at'] as const satisfies readonly (keyof Payment)[];
const ITEM_KEYS = ['id', 'order_id', 'product_id', 'waiter_id', 'quantity', 'unit_price', 'modifiers_unit_price', 'total_item_price', 'meat_doneness', 'notes', 'sector', 'status', 'is_paid', 'origin', 'created_at', 'prepared_at', 'canceled_at', 'canceled_by_user_id', 'cancel_reason', 'weight_gross_grams', 'weight_tare_grams', 'weight_source', 'keg_volume_ml', 'combo_parent_item_id', 'priced_at', 'half_product_ids', 'modifier_option_ids'] as const satisfies readonly (keyof OrderItem)[];
const NUMERIC_KEYS = new Set(['customer_count', 'subtotal_items', 'service_fee_pct', 'service_fee_amount', 'discount_amount', 'total_amount', 'paid_amount', 'remaining_balance', 'amount', 'tip_amount', 'quantity', 'unit_price', 'modifiers_unit_price', 'total_item_price']);
function pickRow(row: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = row[k];
    out[k] = NUMERIC_KEYS.has(k) ? Number(v ?? 0) : k === 'half_product_ids' || k === 'modifier_option_ids' ? (Array.isArray(v) ? v : []) : v ?? null;
  }
  return out;
}

/** Campos da Point que a pessoa mudou (nome e ativação): só eles sobem no UPDATE (terminal_edit_fields). */
function pointEditFields(before: PosTerminal, after: PosTerminal): PointEditField[] {
  const out: PointEditField[] = [];
  if (before.name !== after.name) out.push('name');
  if (before.online !== after.online) out.push('online');
  return out;
}

const TABLE_EDIT_FIELDS: readonly TableEditField[] = ['number', 'label', 'area', 'capacity', 'active'];

/** Atualização da mesa pelo cadastro, com os campos que a pessoa mudou (table_edit_fields). */
function tableEditEvent(before: DiningTable, after: DiningTable): SyncEvent {
  return { ...syncEvent('dining_tables', 'UPDATE', after), table_edit_fields: TABLE_EDIT_FIELDS.filter((k) => before[k] !== after[k]) };
}

/**
 * Evento da mesa que apontava para uma conta que não vai existir na nuvem (recuperação de conta
 * recusada ou de itens atrasados): sai a ocupação, e do cadastro sobem só os campos que a pessoa
 * mudou aqui (table_edit_fields). Nome, área e lugares que eram cópia não sobem, para não regravar
 * o que outro aparelho mudou depois. Evento só de ocupação (sem campo mudado): sai da fila (null).
 * O PATCH só grava as colunas que vão nele (GPT, rodada 8 do PR #54).
 * Evento gravado por uma versão anterior (sem table_edit_fields): não dá para saber o que a
 * pessoa mudou, e a mudança não pode sumir (GPT, rodada 10 do PR #54) nem regravar calada uma
 * mudança mais nova de outro aparelho (GPT, rodada 11). Fica com o cadastro inteiro como o
 * aparelho viu, sem a ocupação, e marcado para conferência: vai para os recusados com o aviso
 * (parkLegacyTableReviews) e só sobe quando a pessoa reenvia.
 */
function tableEditOnly(e: SyncEvent): SyncEvent | null {
  const legacy = e.table_edit_fields === undefined;
  const fields = e.table_edit_fields ?? TABLE_EDIT_FIELDS;
  if (fields.length === 0) return null;
  const payload: Record<string, unknown> = {};
  for (const f of ['id', 'tenant_id', 'updated_at', ...fields]) if (e.payload[f] !== undefined) payload[f] = e.payload[f];
  return { ...e, payload, table_edit_fields: [...fields], ...(legacy ? { legacy_table_review: true as const } : {}) };
}

export const LEGACY_TABLE_REVIEW_MESSAGE =
  'Mudança no cadastro desta mesa feita antes da atualização do app: não dá para saber qual campo foi mudado aqui, e subir tudo pode desfazer uma mudança mais nova de outro aparelho. Confira o cadastro da mesa; "Reenviar recusados" sobe nome, área, lugares e situação como estão neste aparelho.';

/**
 * A loja deste aparelho já foi ligada à nuvem (o acerto sem a nuvem seria recusado ao conectar de
 * novo). Aparelho que veio de uma versão anterior não tem o vínculo gravado (undefined): não conta
 * como loja só do aparelho se ele já falou com a nuvem alguma vez (sincronizou, leu da nuvem ou tem
 * evento recusado por ela) (GPT, rodada 11 do PR #54). null = loja criada só neste aparelho.
 */
export function cloudLinkedStore(s: Pick<TcheState, 'cloud' | 'cloudLinkedTenantId' | 'tenant' | 'syncStatus' | 'pullStatus' | 'syncRejected'>): boolean {
  if (s.cloud) return true;
  if (s.cloudLinkedTenantId !== undefined) return s.cloudLinkedTenantId === s.tenant.id;
  return Boolean(s.syncStatus?.last_success_at || s.syncStatus?.last_error_at || s.pullStatus?.last_pull_at
    || s.pullStatus?.last_orders_pull_at || (s.syncRejected ?? []).length > 0);
}

/**
 * Trocar a loja deste aparelho apaga a fila e os recusados. Numa loja ligada à nuvem isso é venda que o servidor
 * ainda não tem, e desconectar não muda nada: a fila continua valendo até subir (auditoria geral de 22/12/2026,
 * P0-3). A fila da demonstração e a da loja que nunca foi à nuvem não têm para onde subir: não seguram.
 */
function cloudQueueBlocksStoreChange(s: TcheState, action: 'iniciar uma loja nova' | 'trocar a loja deste aparelho'): string | null {
  if (!cloudLinkedStore(s)) return null;
  const pending = s.outbox.length;
  const rejected = (s.syncRejected ?? []).length;
  if (pending > 0) {
    return s.cloud
      ? `Ainda há ${pending} evento(s) sem enviar para a nuvem. Sincronize antes.`
      : `Há ${pending} evento(s) desta loja que ainda não subiram para a nuvem e seriam apagados. Conecte de novo na aba Nuvem, espere a fila zerar e só depois volte aqui para ${action}.`;
  }
  if (rejected > 0) {
    return s.cloud
      ? `Há ${rejected} evento(s) recusado(s) pela nuvem. Resolva e reenvie antes de ${action}.`
      : `Há ${rejected} evento(s) desta loja recusado(s) pela nuvem que seriam apagados. Conecte de novo na aba Nuvem, resolva e reenvie antes de ${action}.`;
  }
  return null;
}

/**
 * Vendas fechadas que só existem neste aparelho (loja de verdade que nunca foi ligada à nuvem): somem quando a loja
 * do aparelho é trocada, então a tela diz quantas são antes do PIN.
 */
export function salesOnlyOnThisDevice(s: TcheState): number {
  if (isDemoStore(s) || cloudLinkedStore(s)) return 0;
  return s.orders.filter((o) => o.status === 'CLOSED').length;
}

/**
 * Sangria do acerto já feita neste aparelho: a autorização cita o acerto e tira da gaveta
 * exatamente o ganho devido (em centavos). Sangria de outro valor citando o acerto não resolve a
 * pendência (GPT, rodada 12 do PR #54; a nuvem recusa essa sangria).
 */
function settlementWithdrawalDone(s: TcheState, settlementId: UUID, amount: number): boolean {
  return s.auditLogs.some((l) => l.action_type === 'CASH_WITHDRAWAL'
    && (l.metadata as Record<string, unknown> | null)?.courier_settlement_id === settlementId
    && toCents(-l.amount_impact) === toCents(amount));
}

/**
 * Recusa da nuvem que diz que o passo do acerto já foi feito por outro registro (sangria ou "pago
 * por fora" do mesmo acerto, senha já resolvida, em outro aparelho): o passo não volta à
 * pendência, para ninguém pagar o ganho de novo (GPT, rodada 12 do PR #54).
 */
const COURIER_STEP_ALREADY_DONE = /já está registrad|já foi pago por fora|idx_audit_logs_courier_(settlement|resolved)_once/;

/** Aviso quando a sangria do acerto daqui foi recusada porque o ganho já foi pago em outro registro. */
export const COURIER_WITHDRAWAL_DUPLICATE_NOTICE =
  'A sangria do acerto com o entregador não foi aceita: o ganho já foi pago em outro registro (outro aparelho ou pago por fora). '
  + 'A sangria saiu deste caixa; se o dinheiro saiu da gaveta, devolva-o com um suprimento do mesmo valor.';

/** Troca (ou tira, quando nada sobrou) a pendência do acerto na lista. */
function withFollowUp(list: readonly CourierSettleFollowUp[] | undefined, f: CourierSettleFollowUp): CourierSettleFollowUp[] {
  const rest = (list ?? []).filter((x) => x.settlement_id !== f.settlement_id);
  return f.missing_payments.length === 0 && f.missing_withdrawal === null ? rest : [...rest, f];
}

/**
 * Registro do gerente da pendência do acerto ("pago por fora" ou senha resolvida) recusado pela
 * nuvem (PIN não conferiu, acerto não encontrado, sangria já registrada): o passo volta à
 * pendência, com o motivo, para o operador ver e refazer com o PIN certo. Sem isso o aparelho
 * dava por resolvido o que a nuvem não tem (auditoria interna do PR #54). Os dados vêm do próprio
 * registro (metadata) e do acerto; o que já está na pendência não entra de novo.
 */
function restoreFollowUpOnRejection(
  s: Pick<TcheState, 'courierSettleFollowUps' | 'courierSettlements' | 'couriers' | 'orders'>,
  event: SyncEvent,
  message: string,
): CourierSettleFollowUp[] | null {
  if (event.table === 'payments' && event.op === 'INSERT') return restorePaymentOnRejection(s, event, message);
  if (event.table !== 'audit_logs' || event.op !== 'INSERT') return null;
  const action = event.payload.action_type;
  const meta = (event.payload.metadata ?? {}) as Record<string, unknown>;
  const settlementId = typeof meta.courier_settlement_id === 'string' ? meta.courier_settlement_id : null;
  const isWithdrawal = action === 'CASH_WITHDRAWAL' && settlementId !== null;
  if (action !== 'COURIER_PAID_OUTSIDE' && action !== 'COURIER_PAYMENT_RESOLVED' && !isWithdrawal) return null;
  // Sangria do acerto: o valor é o que ela tirou da gaveta.
  const amount = isWithdrawal ? -Number(event.payload.amount_impact) : Number(meta.amount);
  if (!settlementId || !Number.isFinite(amount)) return null;
  if (COURIER_STEP_ALREADY_DONE.test(message)) return null;
  const error = isWithdrawal
    ? `A nuvem recusou a sangria do acerto: ${message} A sangria saiu deste caixa. Se o dinheiro já saiu da gaveta, refaça a sangria com o PIN do gerente sem tirar o dinheiro de novo.`
    : `A nuvem recusou o registro do gerente: ${message}`;
  const settlement = s.courierSettlements.find((x) => x.id === settlementId);
  const courierId = String(meta.courier_id ?? settlement?.courier_id ?? '');
  const base: CourierSettleFollowUp = (s.courierSettleFollowUps ?? []).find((x) => x.settlement_id === settlementId) ?? {
    settlement_id: settlementId,
    courier_id: courierId,
    courier_name: String(meta.courier_name ?? s.couriers.find((c) => c.id === courierId)?.name ?? 'Entregador'),
    delivery_ids: settlement?.delivery_ids ?? [],
    cash_collected: settlement?.cash_collected ?? 0,
    courier_fees: settlement?.courier_fees ?? 0,
    missing_payments: [],
    missing_withdrawal: null,
    created_at: nowISO(),
  };
  if (action === 'COURIER_PAID_OUTSIDE' || isWithdrawal) {
    if (base.missing_withdrawal) return null;
    return withFollowUp(s.courierSettleFollowUps, { ...base, missing_withdrawal: { amount, error } });
  }
  const deliveryId = typeof meta.delivery_id === 'string' ? meta.delivery_id : null;
  if (!deliveryId || typeof meta.order_id !== 'string' || base.missing_payments.some((m) => m.delivery_id === deliveryId)) return null;
  const pickup = meta.pickup_number == null ? null : Number(meta.pickup_number);
  return withFollowUp(s.courierSettleFollowUps, {
    ...base,
    missing_payments: [...base.missing_payments, { delivery_id: deliveryId, order_id: meta.order_id, pickup_number: pickup, amount, error }],
  });
}

/**
 * Recebimento `entrega-<id>` de um acerto recusado pela nuvem (conta recebida em outro aparelho,
 * saldo menor): a senha volta à pendência do acerto com o motivo, e só sai com o gerente
 * ("Resolver com gerente"). Sem isso o acerto parecia terminado com o dinheiro trazido fora da
 * nuvem (Codex, rodada 11 do PR #54).
 */
function restorePaymentOnRejection(
  s: Pick<TcheState, 'courierSettleFollowUps' | 'courierSettlements' | 'couriers' | 'orders'>,
  event: SyncEvent,
  message: string,
): CourierSettleFollowUp[] | null {
  const key = event.payload.idempotency_key;
  if (typeof key !== 'string' || !key.startsWith('entrega-')) return null;
  const deliveryId = key.slice('entrega-'.length);
  const settlement = s.courierSettlements.find((x) => (x.delivery_ids ?? []).includes(deliveryId));
  if (!settlement) return null;
  const orderId = String(event.payload.order_id ?? '');
  const amount = Number(event.payload.amount);
  if (!orderId || !Number.isFinite(amount)) return null;
  const base: CourierSettleFollowUp = (s.courierSettleFollowUps ?? []).find((x) => x.settlement_id === settlement.id) ?? {
    settlement_id: settlement.id,
    courier_id: settlement.courier_id,
    courier_name: s.couriers.find((c) => c.id === settlement.courier_id)?.name ?? 'Entregador',
    delivery_ids: settlement.delivery_ids ?? [],
    cash_collected: settlement.cash_collected,
    courier_fees: settlement.courier_fees,
    missing_payments: [],
    missing_withdrawal: null,
    created_at: nowISO(),
  };
  if (base.missing_payments.some((m) => m.delivery_id === deliveryId)) return null;
  const pickup = s.orders.find((o) => o.id === orderId)?.pickup_number ?? null;
  return withFollowUp(s.courierSettleFollowUps, {
    ...base,
    missing_payments: [...base.missing_payments, {
      delivery_id: deliveryId, order_id: orderId, pickup_number: pickup, amount,
      error: `A nuvem recusou o recebimento desta senha: ${message} Confira no caixa e resolva com o gerente.`,
    }],
  });
}

/** O que falta na pendência do acerto, para o operador (cada senha e a sangria, com o erro). */
function followUpText(f: CourierSettleFollowUp): string {
  const parts = f.missing_payments.map((m) => `Senha ${m.pickup_number ?? ''} (${formatBRL(m.amount)}) não recebida: ${m.error}`.replace('Senha  (', 'Senha ('));
  if (f.missing_withdrawal) parts.push(`Sangria de ${formatBRL(f.missing_withdrawal.amount)} não feita: ${f.missing_withdrawal.error}`);
  return parts.map((x) => (/[.!?]$/.test(x.trim()) ? x.trim() : `${x.trim()}.`)).join(' ');
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

const fromCentsLocal = (c: number) => c / 100;

const EDITABLE_ORDER_STATUSES: ReadonlyArray<Order['status']> = ['OPEN', 'PAYING'];

/** "Peso 645 g − tara 280 g = 0,365 kg" (vai para a nota do item e para a cozinha). */
export function weightNote(w: { gross_grams: number; tare_grams: number; source: WeightSource }): string {
  const kg = ((w.gross_grams - w.tare_grams) / 1000).toLocaleString('pt-BR', { minimumFractionDigits: 3 });
  return `Peso ${w.gross_grams} g − tara ${w.tare_grams} g = ${kg} kg${w.source === 'MANUAL' ? ' (peso digitado)' : ''}`;
}

function changedTaps(before: readonly KegTap[], after: readonly KegTap[]): KegTap[] {
  return after.filter((t, i) => t !== before[i]);
}

/** Perfis que vendem no balcão e conferem fichas. */
const COUNTER_ROLES: ReadonlyArray<StaffUser['role']> = ['WAITER', 'CASHIER', 'MANAGER', 'OWNER'];
/** Quem lança pedido com senha: o aparelho do totem e a equipe do caixa/balcão. */
const PICKUP_ROLES: ReadonlyArray<StaffUser['role']> = ['KIOSK', ...COUNTER_ROLES];
/** Perfis que operam o bar (sangria, leitura do barril). */
const BAR_ROLES: ReadonlyArray<StaffUser['role']> = ['KITCHEN', 'CASHIER', 'MANAGER', 'OWNER'];
/** Perfis que operam o caixa (abrir, suprimento, sangria, fechar). */
export const CASH_ROLES: ReadonlyArray<StaffUser['role']> = ['CASHIER', 'MANAGER', 'OWNER'];

function validateTenantDraft(d: TenantDraft): { ok: true } | { ok: false; error: string } {
  if (d.name.trim().length < 2) return { ok: false, error: 'Informe o nome fantasia da loja.' };
  if (d.legal_name.trim().length < 2) return { ok: false, error: 'Informe a razão social.' };
  if (!/^\d{14}$/.test(d.cnpj.replace(/\D/g, ''))) return { ok: false, error: 'CNPJ deve ter 14 dígitos.' };
  if (!isValidCnpj(d.cnpj.replace(/\D/g, ''))) return { ok: false, error: 'CNPJ inválido (dígito verificador).' };
  if (d.city.trim().length < 2) return { ok: false, error: 'Informe a cidade.' };
  if (!/^[A-Z]{2}$/.test(d.state.trim().toUpperCase())) return { ok: false, error: 'UF deve ter 2 letras.' };
  const fee = d.default_service_fee_pct;
  if (!Number.isFinite(fee) || fee < 0 || fee > 20) return { ok: false, error: 'Taxa de serviço entre 0% e 20%.' };
  if (Math.abs(fee * 100 - Math.round(fee * 100)) > 1e-6) return { ok: false, error: 'Taxa de serviço com no máximo 2 casas decimais.' };
  return { ok: true };
}

function cleanTenantDraft(d: TenantDraft): TenantDraft {
  return {
    name: d.name.trim(),
    legal_name: d.legal_name.trim(),
    cnpj: d.cnpj.replace(/\D/g, ''),
    state_registration: d.state_registration?.replace(/\D/g, '') || null,
    city: d.city.trim(),
    state: d.state.trim().toUpperCase(),
    default_service_fee_pct: round2(d.default_service_fee_pct),
  };
}

/** Dígitos verificadores do CNPJ (módulo 11). */
export function isValidCnpj(cnpj: string): boolean {
  if (!/^\d{14}$/.test(cnpj) || /^(\d)\1{13}$/.test(cnpj)) return false;
  const calc = (len: number) => {
    const weights = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const sum = weights.reduce((acc, w, i) => acc + w * Number(cnpj[i]), 0);
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === Number(cnpj[12]) && calc(13) === Number(cnpj[13]);
}

/**
 * NFC-e real (servidor) ou simulada (demonstração)? Real quando há sessão da nuvem ou
 * quando os dados do aparelho são de uma loja da nuvem que só foi desconectada.
 */
export function isRealFiscalStore(s: { cloud: CloudSession | null; cloudTenantId?: UUID | null; tenant: { id: UUID } }): boolean {
  if (s.cloud !== null) return true;
  if (s.cloudTenantId != null && s.cloudTenantId === s.tenant.id) return true;
  // Só a instalação genuinamente de demonstração (loja de exemplo, nunca ligada à nuvem) simula NFC-e.
  // Qualquer outra loja (id diferente do exemplo) veio da nuvem ou é loja própria: mesmo sem o vínculo
  // gravado (aparelho de versão anterior, desconectado antes da atualização), nunca gera chave simulada.
  return s.tenant.id !== DEMO_TENANT_ID;
}

/**
 * Loja de demonstração (dados de exemplo, nunca ligada à nuvem)? Só nela valem a maquininha e a balança
 * simuladas: em loja real, aprovação ou peso de mentira viram dinheiro e venda registrados.
 */
export function isDemoStore(s: { cloud: CloudSession | null; cloudTenantId?: UUID | null; tenant: { id: UUID } }): boolean {
  return !isRealFiscalStore(s);
}

/** A loja deste aparelho tem este módulo no plano? (src/lib/plans/modules.ts) */
export function hasModule(s: Parameters<typeof isDemoStore>[0] & { storePlan?: StorePlan | null; demoPlan?: PlanId | null }, id: ModuleId): boolean {
  return planHas(s, isDemoStore(s), id);
}

/** Taxa de serviço das contas novas: sem o módulo, os 10% de costume ou desligada (0). */
export function defaultServiceFeePct(s: Parameters<typeof hasModule>[0] & { tenant: { default_service_fee_pct: number } }): number {
  const pct = s.tenant.default_service_fee_pct;
  if (hasModule(s, 'taxa_servico')) return pct;
  return pct > 0 ? 10 : 0;
}

/**
 * Vínculo com a nuvem de um estado salvo por versão anterior: a sessão que sai, ou, sem sessão e sem
 * vínculo gravado, a loja dos dados quando ela não é a de demonstração (só a nuvem a trouxe para cá).
 */
export function inferCloudTenantId(s: { cloud: CloudSession | null; cloudTenantId?: UUID | null; tenant: { id: UUID } }): UUID | null {
  if (s.cloudTenantId != null) return s.cloudTenantId;
  if (s.cloud && s.cloud.tenant_id === s.tenant.id) return s.cloud.tenant_id;
  return s.tenant.id !== DEMO_TENANT_ID ? s.tenant.id : null;
}

/** A inclusão deste pagamento ainda na fila ou nos recusados deste aparelho (o servidor não a tem). */
function queuedPaymentInsert(state: TcheState, payment: Payment): SyncEvent | null {
  const isInsert = (e: SyncEvent) => e.table === 'payments' && e.op === 'INSERT' && e.row_id === payment.id;
  return state.outbox.find(isInsert) ?? (state.syncRejected ?? []).find((r) => isInsert(r.event))?.event ?? null;
}

/**
 * Desfaz aqui um pagamento que o servidor nunca recebeu (a inclusão está na fila ou nos recusados): tira da fila as
 * consequências do registro (itens pagos, comanda fechada, mesa livre), reabre a conta e sobe o estado atual de itens,
 * conta e mesa. `replacement` é o pagamento depois (estornado). keepInsert (auditoria interna 2, P1-A, Point estornada
 * no servidor): a inclusão fica, como `replacement`; senão sai junto (retirada do gerente). null: conta não encontrada.
 */
function undoQueuedPayment(state: TcheState, payment: Payment, replacement: Payment, keepInsert: boolean): { update: (s: TcheState) => Partial<TcheState>; nfceIssued: boolean } | null {
  const isInsert = (e: SyncEvent) => e.table === 'payments' && e.op === 'INSERT' && e.row_id === payment.id;
  const insertEvent = queuedPaymentInsert(state, payment);
  if (!insertEvent) return null;
  const order = state.orders.find((o) => o.id === payment.order_id);
  if (!order) return null;
  const ts = nowISO();
  const itemIds = new Set(state.orderItems.filter((i) => i.order_id === order.id).map((i) => i.id));
  // Consequências do registro deste pagamento na fila (itens pagos, comanda fechada, mesa livre): saem junto.
  // Fila gravada antes da marca caused_by_payment_id: as mudanças gravadas junto com o pagamento. Elas saem
  // da mesma ação, mas cada evento lê o relógio de novo e pode cair no milissegundo seguinte: vale a janela
  // de LEGACY_CONSEQUENCE_WINDOW_MS depois do pagamento, até o próximo pagamento da mesma conta (cujas
  // consequências seriam dele).
  const queued = [...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)];
  const t0 = Date.parse(insertEvent.created_at);
  const nextPayment = queued
    .filter((e) => e.table === 'payments' && e.op === 'INSERT' && e.row_id !== payment.id && e.payload.order_id === order.id)
    .map((e) => Date.parse(e.created_at))
    .filter((t) => t >= t0)
    .reduce((a, t) => Math.min(a, t), Infinity);
  const windowEnd = Math.min(t0 + LEGACY_CONSEQUENCE_WINDOW_MS, nextPayment);
  const inWindow = (e: SyncEvent) => {
    const t = Date.parse(e.created_at);
    // O mesmo instante do pagamento sempre conta (a regra antiga).
    return Number.isFinite(t0) && t >= t0 && (t < windowEnd || t === t0);
  };
  const isConsequence = (e: SyncEvent) => {
    if (e.caused_by_payment_id) return e.caused_by_payment_id === payment.id;
    if (e.op !== 'UPDATE' || !inWindow(e)) return false;
    return (e.table === 'orders' && e.row_id === order.id)
      || (e.table === 'order_items' && itemIds.has(e.row_id))
      || (e.table === 'dining_tables' && e.depends_on_order_id === order.id);
  };
  // keepInsert (Point estornada no servidor): a inclusão fica na fila, como `replacement` (estornado).
  const dropped = (e: SyncEvent) => (!keepInsert && isInsert(e)) || isConsequence(e);
  const droppedIds = new Set([...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)].filter(dropped).map((e) => e.id));

  const payments = state.payments.map((p) => (p.id === payment.id ? replacement : p));
  // "Pago" dos itens pelos pagamentos aprovados que sobram. Pagamento antigo sem a lista: mantém o que
  // estava marcado, menos os itens deste e os marcados só pelo fechamento que ele causou.
  const approved = payments.filter((p) => p.order_id === order.id && p.status === 'APPROVED');
  const paidByOthers = new Set(approved.flatMap((p) => p.paid_item_ids ?? []));
  const legacy = approved.some((p) => p.paid_item_ids === undefined);
  const closedByThis = order.status === 'CLOSED';
  const orderItems = state.orderItems.map((i) => {
    if (i.order_id !== order.id || i.status === 'CANCELED') return i;
    const paid = paidByOthers.has(i.id)
      || (legacy && !closedByThis && i.is_paid && !(payment.paid_item_ids ?? []).includes(i.id));
    return paid === i.is_paid ? i : { ...i, is_paid: paid };
  });
  const changedItems = orderItems.filter((i, idx) => i !== state.orderItems[idx]);
  let recalculated = applyOrderTotals(order, orderItems, payments);
  let table: DiningTable | null = null;
  const nfceIssued = Boolean(order.nfce_key);
  if (closedByThis) {
    // Reabre: a conta não está quitada no servidor. A NFC-e já emitida fica registrada (a trava pede o cancelamento).
    recalculated = { ...recalculated, status: 'PAYING', closed_at: null };
    const t = state.tables.find((x) => x.id === order.table_id);
    if (t && t.status === 'FREE' && t.current_order_id === null) table = { ...t, status: 'PAYING', current_order_id: order.id, updated_at: ts };
  }
  const tableNow = table ?? state.tables.find((x) => x.id === order.table_id) ?? null;
  // A mesa: se o fechamento dela saiu da fila, sobe o estado atual (que pode já ser de outra comanda).
  const tableDropped = [...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)].some((e) => droppedIds.has(e.id) && e.table === 'dining_tables');
  const droppedItemIds = new Set([...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)]
    .filter((e) => droppedIds.has(e.id) && e.table === 'order_items').map((e) => e.row_id));
  const keep = (e: SyncEvent): SyncEvent | null => {
    if (droppedIds.has(e.id)) return null;
    return e.depends_on_event_ids?.some((id) => droppedIds.has(id)) ? { ...e, depends_on_event_ids: e.depends_on_event_ids.filter((id) => !droppedIds.has(id)) } : e;
  };
  // keepInsert: a inclusão nos recusados volta para a fila (na frente), já como `replacement`.
  const asReplacement = (e: SyncEvent): SyncEvent => (keepInsert && isInsert(e) ? { ...e, payload: { ...e.payload, status: replacement.status } } : e);
  const back = keepInsert ? (state.syncRejected ?? []).filter((r) => isInsert(r.event)).map((r) => asReplacement(r.event)) : [];
  const update = (s: TcheState): Partial<TcheState> => ({
    payments,
    orderItems,
    orders: s.orders.map((o) => (o.id === order.id ? recalculated : o)),
    tables: table ? s.tables.map((t) => (t.id === table!.id ? table! : t)) : s.tables,
    outbox: [
      ...back,
      ...s.outbox.map(keep).filter((e): e is SyncEvent => e !== null).map(asReplacement),
      ...changedItems.map((i) => itemEvent('UPDATE', i, s.kegTapProducts)),
      // Item cuja mudança saiu da fila junto (fila antiga: pela janela de tempo, pode ser de outra ação, como o
      // KDS avançando o preparo): sobe o estado atual dele, para nada que não era do pagamento se perder.
      ...orderItems
        .filter((i) => droppedItemIds.has(i.id) && !changedItems.includes(i))
        .map((i) => itemEvent('UPDATE', i, s.kegTapProducts)),
      syncEvent('orders', 'UPDATE', recalculated),
      ...(tableNow && (table || tableDropped) ? [tableEventForOrder(tableNow, tableNow.current_order_id ?? order.id)] : []),
    ],
    // "Reenviar recusados" não traz de volta o pagamento nem o fechamento retirados.
    syncRejected: (s.syncRejected ?? []).filter((r) => !droppedIds.has(r.event.id) && !(keepInsert && isInsert(r.event))),
  });
  return { update, nfceIssued };
}

/** Chave do estado do app no armazenamento do aparelho. */
export const STATE_KEY = 'tchefood-state-v1';

export const useTcheStore = create<TcheState>()(
  persist(
    (set, get) => {
      // -----------------------------------------------------------------------
      // Helpers internos
      // -----------------------------------------------------------------------
      /**
       * Aplica a leitura da nuvem que chegou com o login gravando. O login a aplica ANTES de decidir (pontos de
       * revalidação), então uma desativação ou troca de PIN recebida antes da conclusão vale na decisão (GPT, rodada 11,
       * P1-11 residual). A leitura é completa e a nuvem a entrega de novo na próxima rodada, então uma interrupção
       * antes disso não perde nada (P2-12 residual).
       */
      const applyDeferredSnapshot = () => {
        if (!deferredCloudSnapshot) return;
        const snap = deferredCloudSnapshot;
        deferredCloudSnapshot = null;
        applyingDeferredSnapshot = true;
        try {
          const r = get().applyCloudSnapshot(snap);
          if (!r.ok) get().setPullError(r.error, 'catalog');
        } finally {
          applyingDeferredSnapshot = false;
        }
      };

      /**
       * Tentativa de login: reserva gravada, PIN conferido e, se certo, o contador zerado gravado e confirmado ANTES
       * de a sessão abrir. A sessão NUNCA vai ao disco (fora do `partialize`): reabrir o app por completo pede o PIN
       * de novo (decisão do Will, 08/12/2026; GPT, rodada 13 do PR #88, P1-11). Assim não existe sessão rejeitada que
       * uma reabertura possa recuperar, e a única coisa durável do login é o contador, que a reserva já protege.
       */
      const runLoginAttempt = async (pin: string): Promise<ActionResult<StaffUser>> => {
        // A tentativa anterior ainda está sendo gravada: nenhuma tentativa nova entra.
        if (get().loginSaving) return fail('Gravando a tentativa anterior. Aguarde um instante.');
        if (get().loginSaveFailed) {
          // Gravação anterior falhou: o login só reabre quando uma gravação dá certo.
          set({ loginSaving: true });
          const retried = await awaitPersisted();
          set({ loginSaving: false, loginSaveFailed: !retried });
          if (!retried) return fail(LOGIN_SAVE_FAILED_MESSAGE);
        }
        const mono = monotonicNow();
        const lockMs = get().loginLockMs ?? 0;
        const failuresNow = get().loginFailures ?? 0;
        // Espera ainda sem relógio (app recém-aberto): recomeça inteira a partir desta tentativa.
        if (lockMs > 0 && (!loginLockClock || loginLockClock.failures !== failuresNow)) loginLockClock = { failures: failuresNow, startedAt: mono };
        const left = loginLockRemainingMs(lockMs, lockMs > 0 ? loginLockClock?.startedAt ?? null : null, mono);
        if (left > 0) return fail(`Muitas tentativas. Aguarde ${Math.ceil(left / 1000)}s para tentar de novo.`);
        // Reserva: toda tentativa conta como falha e é gravada ANTES de o PIN ser conferido.
        const failures = failuresNow + 1;
        const ms = loginLockMs(failures);
        // O relógio da espera só começa depois da gravação confirmada (rodada 6, P2-07).
        loginLockClock = null;
        set({ loginFailures: failures, loginLockMs: ms, loginSaving: true });
        const refused = async (): Promise<ActionResult<StaffUser>> => {
          loginLockClock = ms > 0 ? { failures, startedAt: monotonicNow() } : null;
          set({ loginSaving: false, loginSaveFailed: false });
          return fail(ms > 0 ? `PIN não reconhecido. Aguarde ${Math.ceil(ms / 1000)}s para tentar de novo.` : 'PIN não reconhecido.');
        };
        const closed = (): ActionResult<StaffUser> => {
          set({ loginSaving: false, loginSaveFailed: true });
          return fail(LOGIN_SAVE_FAILED_MESSAGE);
        };
        if (!(await awaitPersisted())) return closed(); // sem gravação durável não há sessão nem resposta
        applyDeferredSnapshot(); // cadastros recebidos durante a gravação valem antes de conferir o PIN
        const valid = () => get().staff.find((s) => s.active && s.pin_code === pin && s.pin_code.length === pin.length);
        const user = valid();
        if (!user) return refused();
        // Conferência com os cadastros recebidos até aqui; entre ela e o início da gravação não há espera.
        applyDeferredSnapshot();
        const again = get().staff.find((s) => s.id === user.id && s.active && s.pin_code === pin);
        if (!again) return refused(); // a reserva já está no disco: nada a restaurar
        // PONTO DE AUTORIZAÇÃO DA ZERAGEM (rodada 14, P2-09). A conferência síncrona logo acima (cadastro ativo, PIN
        // igual, com os cadastros recebidos até aqui) autoriza a gravação do contador zerado que começa nesta linha:
        // awaitPersisted chama setItem sem nenhuma espera antes, e as repetições internas dele regravam o mesmo zero,
        // com os cadastros parados (leitura da nuvem adiada enquanto o login grava). Nenhum outro caminho grava um
        // contador menor que a reserva.
        // Resultado confirmado: sucesso. Resultado ambíguo (gravação perdida, ou feita sem leitura de volta): login
        // fechado, sem sessão, e a memória mantém a reserva; a próxima gravação que funcionar volta a gravá-la. Se
        // nenhuma funcionar e o app reiniciar, o disco tem a reserva ou o zero, e os dois valem: o zero só existe
        // depois de um PIN conferido, como num login certo (política da rodada 14). Não há gravação
        // compensatória.
        loginLockClock = null;
        if (!(await awaitPersisted({ loginFailures: 0, loginLockMs: 0 } as Partial<TcheState>))) return closed();
        set({ loginFailures: 0, loginLockMs: 0, currentUserId: again.id });
        // Revogação recebida durante a gravação é posterior à conclusão (a sessão nem está no disco): tratada como a de
        // qualquer sessão aberta e o resultado não é de sucesso.
        applyDeferredSnapshot();
        set({ loginSaving: false, loginSaveFailed: false });
        if (get().currentUserId !== again.id || !valid()) {
          set({ currentUserId: null });
          return fail('Este acesso não está mais ativo.');
        }
        return { ok: true, data: again };
      };

      const currentUser = (): StaffUser | null => {
        const id = get().currentUserId;
        return get().staff.find((s) => s.id === id && s.active) ?? null;
      };

      /**
       * Valida o PIN de gerente com bloqueio progressivo.
       * Falhas e bloqueios também viram audit_logs (tentativa de fraude).
       */
      const authorizeManager = (
        auth: ManagerAuthInput,
        context: { orderId: UUID | null; action: AuditActionType },
      ): ActionResult<StaffUser> => {
        const user = currentUser();
        if (!user) return fail('Sessão expirada. Faça login novamente.');

        const reason = auth.reason.trim();
        if (reason.length < MIN_REASON_LENGTH) {
          return fail(`Informe o motivo (mínimo ${MIN_REASON_LENGTH} caracteres).`);
        }

        const state = get();
        const now = Date.now();
        if (state.managerPinLockedUntil && state.managerPinLockedUntil > now) {
          const secs = Math.ceil((state.managerPinLockedUntil - now) / 1000);
          return fail(`PIN de gerente bloqueado. Aguarde ${secs}s.`);
        }

        const manager = state.staff.find(
          (s) => s.active && MANAGER_ROLES.includes(s.role) && s.pin_code === auth.managerPin,
        );
        if (manager) {
          if (state.managerPinFailures > 0 || state.managerPinLockedUntil) {
            set({ managerPinFailures: 0, managerPinLockedUntil: null });
          }
          return { ok: true, data: manager };
        }

        const failures = state.managerPinFailures + 1;
        const locked = failures >= MANAGER_PIN_MAX_ATTEMPTS;
        const log: AuditLog = {
          id: uuid(),
          tenant_id: state.tenant.id,
          order_id: context.orderId,
          performed_by_user_id: user.id,
          authorized_by_manager_id: null,
          action_type: locked ? 'MANAGER_PIN_LOCKOUT' : 'MANAGER_PIN_FAILED',
          amount_impact: 0,
          reason: `PIN de gerente incorreto ao tentar ${context.action}. Motivo informado: ${reason}`,
          whatsapp_alert_sent: locked,
          metadata: { attempted_action: context.action, attempt: failures },
          created_at: nowISO(),
        };
        set((s) => ({
          managerPinFailures: locked ? 0 : failures,
          managerPinLockedUntil: locked ? now + MANAGER_PIN_LOCK_MS : null,
          auditLogs: [log, ...s.auditLogs],
          outbox: [...s.outbox, syncEvent('audit_logs', 'INSERT', log)],
        }));
        return fail(
          locked
            ? `PIN incorreto ${MANAGER_PIN_MAX_ATTEMPTS}x. Bloqueado por ${MANAGER_PIN_LOCK_MS / 1000}s e proprietário alertado.`
            : `PIN de gerente inválido (${failures}/${MANAGER_PIN_MAX_ATTEMPTS}).`,
        );
      };

      const findEditableOrder = (orderId: UUID): ActionResult<Order> => {
        const order = get().orders.find((o) => o.id === orderId);
        if (!order) return fail('Comanda não encontrada.');
        if (!EDITABLE_ORDER_STATUSES.includes(order.status)) return fail('Comanda já encerrada.');
        return { ok: true, data: order };
      };
      /**
       * Conta que o aparelho ainda não conferiu com a nuvem (lote das contas antigas ainda não lido)
       * ou que a leitura deixou de lado (valor que esta versão não conhece): a situação dela na nuvem
       * é desconhecida, e ela pode já ter sido encerrada em outro aparelho. Não muda aqui (item,
       * pessoas, conta pedida, cancelamento, 10%), não só não é cobrada (GPT, rodada 17 do PR #54).
       * Fora disto: o registro da cobrança que a maquininha já fez (confirmReviewedCharge).
       */
      const findChangeableOrder = (orderId: UUID): ActionResult<Order> => {
        const res = findEditableOrder(orderId);
        if (!res.ok) return res;
        if ((get().cloudSkippedOrderIds ?? []).includes(orderId)) return fail(SKIPPED_ORDER_EDIT);
        if ((get().cloudUnreconciledOrderIds ?? []).includes(orderId)) return fail(UNRECONCILED_ORDER_EDIT);
        return res;
      };
      const SKIPPED_ORDER_EDIT = 'Esta conta tem um valor que esta versão do app não conhece: atualize o app antes de mudar a conta.';
      const UNRECONCILED_ORDER_EDIT =
        'Esta conta ainda não foi conferida com a nuvem (este aparelho tem mais de 500 contas antigas, conferidas em lotes): ela pode ter sido encerrada em outro aparelho. Espere alguns segundos e tente de novo.';

      /** Usuário logado com a permissão pedida (padrão + exceções da loja). */
      const requirePermission = (permission: Permission): ActionResult<StaffUser> => {
        const user = currentUser();
        if (!user) return fail('Sessão expirada. Faça login novamente.');
        if (!can(user.role, permission, get().rolePermissions)) {
          return fail(`Seu perfil não tem acesso a: ${PERMISSION_LABEL[permission]}.`);
        }
        return { ok: true, data: user };
      };

      /** audit_log de cadastro: não é alerta de fraude, então não dispara WhatsApp. */
      const catalogAudit = (
        params: Pick<AuditLog, 'performed_by_user_id' | 'authorized_by_manager_id' | 'action_type' | 'reason' | 'metadata'>,
      ): AuditLog => ({
        id: uuid(),
        tenant_id: get().tenant.id,
        order_id: null,
        amount_impact: 0,
        whatsapp_alert_sent: false,
        created_at: nowISO(),
        ...params,
      });

      /** Preço de venda agora (cadastro + regra de horário). */
      const salePrice = (product: Product): number => effectivePrice(product, get().priceSchedules, new Date());

      /** Preço base do item: cadastro + regra de horário, e a regra do meio a meio quando houver sabores. */
      const basePriceFor = (product: Product, halfIds: UUID[]): ActionResult<number> => {
        const halves: Product[] = [];
        for (const hid of halfIds) {
          const h = get().products.find((p) => p.id === hid);
          if (!h || !h.active) return fail('Sabor do meio-a-meio não encontrado.');
          if (!h.available) return fail(`${h.name} está em falta.`);
          if (!product.allows_half_and_half || !h.allows_half_and_half) return fail(`${h.name} não pode ser servido meio-a-meio.`);
          halves.push(h);
        }
        return {
          ok: true,
          data: halves.length ? halfAndHalfPrice([salePrice(product), ...halves.map(salePrice)], get().tenant.half_and_half_pricing) : salePrice(product),
        };
      };

      /** Cobrança em andamento na maquininha para a conta (ignora as abandonadas). */
      const activeCharge = (orderId: UUID): PendingCharge | null =>
        get().pendingCharges.find((c) => c.order_id === orderId && Date.now() - c.started_at < PENDING_CHARGE_TTL_MS) ?? null;

      const CHARGE_LOCK_ERROR = 'Há uma cobrança em andamento na maquininha para esta mesa. Aguarde a resposta.';

      /**
       * Espelho local do estorno de cashback (tchefood_orders_cashback_refund): quando um
       * ajuste deixa o desconto da conta abaixo do cashback usado, a diferença volta ao
       * cliente, cada parte com a validade do crédito de onde saiu (decisão do Will,
       * 10/11/2026: o cashback vale 30 dias de quando foi gerado, com ou sem cancelamento).
       * Não sobe: o banco grava o dele ao receber o ajuste, e a leitura da nuvem acerta.
       */
      // O estorno leva a operação que o provocou (P2-01 da rodada 5 do GPT): o cancelamento
      // do item ou a retirada dos 10%, com o operador e o gerente dela, como o banco grava.
      const cashbackRefundMirror = (
        order: Order, discountAfter: number, ts: string, cause: AuditLog,
      ): { refunds: CashbackLedgerEntry[]; refundLogs: AuditLog[] } => {
        const ledger = get().cashbackLedger;
        const redeem = ledger.find((e) => e.order_id === order.id && e.entry_type === 'REDEEM');
        if (!redeem) return { refunds: [], refundLogs: [] };
        // Cashback ainda aplicado: resgatado − devolvido ou retido. O desconto manual da conta
        // fica e o cashback absorve a queda do desconto (P0-02 da rodada 8 do GPT).
        const applied = toCents(redeem.amount) - ledger
          .filter((e) => e.order_id === order.id && isCashbackRefund(e))
          .reduce((sum, e) => sum + toCents(e.amount), 0);
        const refundCents = cashbackRefundCents(applied, toCents(order.discount_amount), toCents(discountAfter));
        if (refundCents <= 0) return { refunds: [], refundLogs: [] };
        return buildRefundMirror(ledger, redeem, order, order.discount_amount, discountAfter, refundCents, ts, cause);
      };

      /** Lançamentos REFUND e CASHBACK_REFUNDED do espelho de um estorno de refundCents. */
      const buildRefundMirror = (
        ledger: readonly CashbackLedgerEntry[], redeem: CashbackLedgerEntry, order: Order,
        discountBefore: number, discountAfter: number, refundCents: number, ts: string, cause: AuditLog,
      ): { refunds: CashbackLedgerEntry[]; refundLogs: AuditLog[] } => {
        const userId = cause.performed_by_user_id;
        const feeRemoved = cause.action_type === 'SERVICE_FEE_REMOVED';
        // Parte sem origem comprovada (P0-03 da rodada 8 do GPT): HOLD, sem saldo nem
        // validade, para conciliação; não entra no saldo do cliente.
        const parts = planCashbackRefund(ledger, redeem, fromCentsLocal(refundCents));
        const refunds: CashbackLedgerEntry[] = parts.map((part) => ({
          id: uuid(),
          tenant_id: order.tenant_id,
          customer_id: redeem.customer_id,
          order_id: order.id,
          entry_type: part.hold ? 'HOLD' : 'REFUND',
          amount: part.amount,
          remaining_amount: part.hold ? 0 : part.amount,
          base_amount: null,
          pct: null,
          valid_from: part.valid_from,
          expires_at: part.expires_at,
          created_by_user_id: userId,
          created_at: ts,
          refund_of_id: part.refund_of_id,
        }));
        const refundLogs: AuditLog[] = refunds.map((refund, i) => ({
          ...buildAudit({
            order_id: order.id,
            performed_by_user_id: userId,
            authorized_by_manager_id: cause.authorized_by_manager_id,
            action_type: refund.entry_type === 'HOLD' ? 'CASHBACK_REFUND_HELD' : 'CASHBACK_REFUNDED',
            amount_impact: refund.amount,
            reason: refund.entry_type === 'HOLD'
              ? 'Cashback a devolver retido para conciliação: o crédito de onde saiu não está comprovado (resgate da versão anterior do aparelho). Não volta ao saldo até o gerente conferir com o cliente.'
              : feeRemoved
                ? 'Cashback devolvido ao cliente (retirada dos 10% deixou o desconto abaixo do cashback usado)'
                : 'Cashback devolvido ao cliente (cancelamento de item deixou o desconto abaixo do cashback usado)',
            metadata: {
              table: tableLabel(order.table_id),
              customer_id: refund.customer_id,
              amount: refund.amount,
              redeem_id: redeem.id,
              refund_id: refund.id,
              refund_of_id: refund.refund_of_id ?? null,
              expires_at: refund.expires_at,
              already_expired: refund.expires_at ? new Date(refund.expires_at) <= new Date(ts) : null,
              ...(refund.entry_type === 'HOLD'
                ? { hold_id: refund.id, reconciliation: 'PENDING', reported_source_ids: parts[i]!.hold ? parts[i]!.reported_source_ids : [] }
                : {}),
              discount_before: discountBefore,
              discount_after: discountAfter,
              cause: cause.action_type,
              cause_audit_id: cause.id,
              item_cancel_audit_id: feeRemoved ? null : cause.id,
              canceled_item_id: feeRemoved ? null : (cause.metadata?.item_id ?? null),
              service_fee_audit_id: feeRemoved ? cause.id : null,
            },
          }),
          whatsapp_alert_sent: false,
        }));
        return { refunds, refundLogs };
      };

      /** Estado com o espelho do estorno aplicado (extrato, saldo do cliente e audit_logs). */
      const withCashbackRefund = (
        s: { cashbackLedger: CashbackLedgerEntry[]; loyaltyCustomers: LoyaltyCustomer[] },
        auditLogs: AuditLog[],
        mirror: { refunds: CashbackLedgerEntry[]; refundLogs: AuditLog[] },
        ts: string,
        newEvents: SyncEvent[],
      ) => {
        if (!mirror.refunds.length) return {};
        // O evento que faz o banco gravar o estorno: a atualização da conta desta operação.
        const orderId = mirror.refunds[0]!.order_id;
        const sourceEvent = [...newEvents].reverse().find((e) => e.table === 'orders' && e.row_id === orderId);
        const refunds = mirror.refunds.map((r) => (sourceEvent ? { ...r, source_event_id: sourceEvent.id } : r));
        const cashbackLedger = [...s.cashbackLedger, ...refunds];
        const customerId = mirror.refunds[0]!.customer_id;
        return {
          cashbackLedger,
          loyaltyCustomers: s.loyaltyCustomers.map((c) => (c.id === customerId ? { ...c, cashback_balance: balanceCashback(cashbackLedger, c.id, new Date(ts)) } : c)),
          auditLogs: [...[...mirror.refundLogs].reverse(), ...auditLogs],
        };
      };

      /**
       * De quais eventos da fila um resgate depende: os que fazem o banco gravar os estornos
       * feitos aqui (em outra conta) de onde ele sai. Estorno já lido da nuvem, ou cujo evento
       * já subiu, não segura nada (P2-01 da rodada 6 do GPT).
       */
      const refundDependencies = (
        ledger: readonly CashbackLedgerEntry[],
        sources: readonly CashbackRedeemSource[],
        orderId: UUID,
        queue: readonly SyncEvent[],
      ): UUID[] => {
        const waiting = new Set([...queue, ...(get().syncRejected ?? []).map((r) => r.event)].map((e) => e.id));
        return [
          ...new Set(
            sources
              .map((src) => ledger.find((e) => e.id === src.source_id))
              .filter((e): e is CashbackLedgerEntry => e?.entry_type === 'REFUND' && e.order_id !== orderId && !!e.source_event_id)
              .map((e) => e.source_event_id!)
              .filter((id) => waiting.has(id)),
          ),
        ];
      };

      /** A nuvem recusou a conta por ter outro desconto lá (outro aparelho ou o cashback). */
      const cloudDiscountConflict = (orderId: UUID): boolean =>
        (get().syncRejected ?? []).some((r) => r.event.table === 'orders' && r.event.row_id === orderId && cloudDiscountOf(r.message) !== null);
      /**
       * P0-01 da rodada 7 do GPT: o resgate de cashback desta conta foi recusado pela nuvem
       * (fora de terça a quinta pelo relógio do servidor, saldo, regra). O desconto do
       * cashback está na conta deste aparelho, mas o banco não o concedeu.
       */
      const rejectedCashbackRedeem = (orderId: UUID): boolean =>
        (get().syncRejected ?? []).some(
          (r) => r.event.table === 'cashback_ledger' && r.event.op === 'INSERT' && !!r.event.cashback_redeem && r.event.payload.order_id === orderId,
        );
      /** Motivo para não cobrar nem encerrar a conta enquanto a nuvem não conferir o desconto. */
      /**
       * Algum evento recusado pela nuvem toca esta conta (recordKeys). Enquanto ele não for
       * resolvido, a leitura da nuvem não atualiza a conta (mergeCloudOrders a segura como está
       * aqui), então este aparelho pode mostrar aberta uma conta que outro aparelho já encerrou e
       * recebeu: cobrar aqui cobraria o cliente duas vezes (auditoria interna, rodada 8 do PR #54).
       */
      const rejectedTouchesOrder = (orderId: UUID): boolean =>
        (get().syncRejected ?? []).some((r) => recordKeys(r.event).includes(`orders:${orderId}`));
      /**
       * Algum evento desta conta na fila está segurado atrás de um recusado de outro registro
       * (a mesa, por exemplo: o evento da mesa T segurado leva junto a conta que ele mostra), pela
       * mesma regra do envio (heldRecordKeys/flushOutbox). Ele nunca sobe sozinho e a leitura da
       * nuvem não atualiza a conta: o mesmo risco de cobrar duas vezes (auditoria interna, rodada 8
       * do PR #54).
       */
      const heldBehindRejected = (orderId: UUID): boolean => {
        const s = get();
        const rejected = (s.syncRejected ?? []).map((r) => r.event);
        if (rejected.length === 0) return false;
        return heldRecordKeys(s.outbox, rejected).has(`orders:${orderId}`);
      };
      /** A leitura da nuvem deixou esta conta de lado (valor que esta versão não conhece). */
      const skippedByPull = (orderId: UUID): boolean => (get().cloudSkippedOrderIds ?? []).includes(orderId);
      const chargeBlock = (orderId: UUID): string | null =>
        skippedByPull(orderId) ? SKIPPED_ORDER_CHARGE
          : (get().cloudUnreconciledOrderIds ?? []).includes(orderId) ? UNRECONCILED_ORDER_CHARGE
          : cloudDiscountConflict(orderId) ? CLOUD_DISCOUNT_CONFLICT
            : rejectedCashbackRedeem(orderId) ? REJECTED_CASHBACK_REDEEM
              : rejectedTouchesOrder(orderId) ? REJECTED_ORDER_EVENT
                : heldBehindRejected(orderId) ? HELD_ORDER_EVENT : null;
      /**
       * Conta da cobrança incerta sendo registrada por confirmReviewedCharge: a maquininha já
       * cobrou o cliente, então registerPayment não a segura em chargeBlock (como fromLockedCharge).
       * Só vale durante a chamada (auditoria interna, rodada 8 do PR #54).
       */
      let reviewedChargeOrderId: UUID | null = null;
      const SKIPPED_ORDER_CHARGE = 'Esta conta tem um valor que esta versão do app não conhece: atualize o app antes de cobrar.';
      const UNRECONCILED_ORDER_CHARGE =
        'Esta conta ainda não foi conferida com a nuvem (este aparelho tem mais de 500 contas antigas, conferidas em lotes): ela pode ter sido encerrada em outro aparelho. Espere alguns segundos e tente de novo.';
      const HELD_ORDER_EVENT =
        'Uma mudança desta conta está esperando na fila atrás de outra que a nuvem recusou (da mesa ou de outro registro), e a conta pode já ter sido encerrada e paga em outro aparelho: este aparelho não sabe o saldo certo. Resolva em Retaguarda › Nuvem › recusados antes de cobrar.';
      const CLOUD_DISCOUNT_NEEDS_MANAGER = ADOPT_CLOUD_DISCOUNT_NEEDS_MANAGER;
      const CLOUD_DISCOUNT_CONFLICT = 'A nuvem tem outro desconto para esta conta (outro aparelho ou o cashback mudou). Em Retaguarda › Nuvem, use o desconto da nuvem antes de cobrar.';
      const REJECTED_CASHBACK_REDEEM =
        'A nuvem recusou o cashback desta conta: o desconto dele não vale. Em Retaguarda › Nuvem › recusados, desfaça o cashback (ou reenvie, se a recusa foi resolvida) antes de cobrar.';
      const REJECTED_ORDER_WAITS =
        'Esta conta já foi encerrada aqui ou tem pagamento, desconto ou cancelamento, então não é juntada com a conta da mesa. A venda não se perde: ela fica esperando aqui. Quando a outra conta desta mesa for encerrada (mesa livre), toque em "Reenviar recusados" e ela sobe inteira.';
      const REJECTED_ORDER_EVENT =
        'A nuvem recusou uma mudança desta conta, e ela pode já ter sido encerrada e paga em outro aparelho: este aparelho não sabe o saldo certo. Resolva em Retaguarda › Nuvem › recusados antes de cobrar.';

      /**
       * Encerra a conta quando o saldo chega a zero com algo já pago: CLOSED,
       * NFC-e autorizada, itens quitados e mesa livre. Usado tanto pelo
       * pagamento quanto pelos ajustes autorizados que zeram o saldo.
       */
      const settleIfPaid = (
        s: TcheState,
        recalculated: Order,
        orderItems: OrderItem[],
        ts: string,
      ): { order: Order; orderItems: OrderItem[]; nfceSeq: number; table: DiningTable | null; closed: boolean; nfceKeptLog: AuditLog | null } => {
        if (toCents(recalculated.paid_amount) <= 0 || toCents(recalculated.remaining_balance) !== 0) {
          return { order: recalculated, orderItems, nfceSeq: s.nfceSeq, table: null, closed: false, nfceKeptLog: null };
        }
        const table = s.tables.find((t) => t.id === recalculated.table_id);
        const freedTable = table ? { ...table, status: 'FREE' as const, current_order_id: null, updated_at: ts } : null;
        const paidItems = orderItems.map((i) => (i.order_id === recalculated.id && i.status !== 'CANCELED' ? { ...i, is_paid: true } : i));
        // Conta reaberta pelo estorno e cobrada de novo: a NFC-e autorizada desta venda fica (nunca uma segunda nota para
        // a mesma venda). A forma de pagamento mudou: fica no registro da conta para o contador conferir.
        if (recalculated.nfce_key && recalculated.nfce_status === 'AUTORIZADA') {
          const user = currentUser();
          const nfceKeptLog = buildAudit({
            order_id: recalculated.id,
            performed_by_user_id: user?.id ?? recalculated.opened_by_user_id,
            authorized_by_manager_id: null,
            action_type: 'NFCE_ALREADY_ISSUED',
            amount_impact: 0,
            reason: NFCE_ALREADY_ISSUED,
            metadata: { nfce_key: recalculated.nfce_key, paid_amount: recalculated.paid_amount },
          });
          return {
            order: { ...recalculated, status: 'CLOSED', closed_at: ts },
            orderItems: paidItems,
            nfceSeq: s.nfceSeq,
            table: freedTable,
            closed: true,
            nfceKeptLog,
          };
        }
        // Loja na nuvem (mesmo desconectada): a NFC-e é real e sai do servidor (emit-nfce)
        // depois que a conta sobe; até lá fica pendente, sem chave. Demonstração: simulada.
        const real = isRealFiscalStore(s);
        // Plano sem NFC-e: a venda fecha sem nota. Na loja real isto é o que o aparelho sabe agora; quem decide é o plano da
        // hora da venda, pelo relógio do servidor (nfceStatusByPlan).
        const noNfce = !recalculated.nfce_key && !hasModule(s, 'nfce');
        const nfceSeq = real || noNfce ? s.nfceSeq : s.nfceSeq + 1;
        return {
          order: {
            ...recalculated,
            status: 'CLOSED',
            closed_at: ts,
            // Nuvem: uma nota do servidor que já tem chave (ex.: contingência) continua a mesma; o servidor é idempotente por comanda.
            nfce_status: noNfce ? 'DISPENSADA' : real ? (recalculated.nfce_key ? recalculated.nfce_status : 'PENDING') : 'AUTORIZADA',
            nfce_key: real || noNfce ? recalculated.nfce_key ?? null : buildAccessKey({ cnpj: s.tenant.cnpj, issuedAt: new Date(ts), number: nfceSeq }),
          },
          orderItems: paidItems,
          nfceSeq,
          table: freedTable,
          closed: true,
          nfceKeptLog: null,
        };
      };

      /**
       * Um ajuste que vai encerrar a conta não pode descartar itens ainda na bandeja:
       * o operador precisa enviar ou remover antes.
       */
      const blocksSettleWithTray = (simulated: Order): string | null =>
        toCents(simulated.paid_amount) > 0 && toCents(simulated.remaining_balance) === 0 && get().tray.some((t) => t.order_id === simulated.id)
          ? 'Este ajuste quita a conta, mas há itens na bandeja não enviados. Envie ou remova antes.'
          : null;

      /**
       * Reduzir o total abaixo do que o servidor tem reservado na comanda (TF012): recusa aqui antes, com a
       * última leitura da reserva (o servidor recusaria o evento depois). Abaixo do já pago (TF012
       * total_below_paid) cada ajuste confere antes, com TOTAL_BELOW_PAID; o cashback já é limitado ao saldo.
       */
      const reservationBlock = (simulated: Order): string | null => {
        const paidKeys = new Set(get().payments.filter((p) => p.status === 'APPROVED' && p.idempotency_key).map((p) => p.idempotency_key!));
        return reservationExceeds(simulated.id, simulated.remaining_balance, paidKeys);
      };

      /** Resultado de um ajuste financeiro: aplica totais e encerra se o saldo zerou. */
      const commitAdjustment = (
        s: TcheState,
        recalculated: Order,
        orderItems: OrderItem[],
        changedItems: OrderItem[],
        log: AuditLog | AuditLog[],
        managerPin: string | null,
      ): Partial<TcheState> => {
        const ts = nowISO();
        const logs = Array.isArray(log) ? log : [log];
        const settled = settleIfPaid(s, recalculated, orderItems, ts);
        const changed = settled.closed
          ? settled.orderItems.filter((i, idx) => i !== s.orderItems[idx])
          : changedItems;
        // Componentes de combo sobem antes do combo: cancelar o combo (que tem o preço)
        // pode zerar a conta, e o banco então fecha a comanda e dá como pagos os itens
        // ainda ativos, recusando o cancelamento dos componentes que viesse depois.
        const allChanged = [...changed.filter((i) => i.combo_parent_item_id != null), ...changed.filter((i) => i.combo_parent_item_id == null)];
        return {
          orderItems: settled.orderItems,
          nfceSeq: settled.nfceSeq,
          orders: s.orders.map((o) => (o.id === recalculated.id ? settled.order : o)),
          tables: settled.table ? s.tables.map((t) => (t.id === settled.table!.id ? settled.table! : t)) : s.tables,
          auditLogs: [...(settled.nfceKeptLog ? [settled.nfceKeptLog] : []), ...[...logs].reverse(), ...s.auditLogs],
          outbox: [
            ...s.outbox,
            // O audit_log sobe antes: o banco recusa o ajuste sem a autorização já gravada.
            ...logs.map((l) => managerAuthEvent(l, managerPin)),
            ...(settled.nfceKeptLog ? [syncEvent('audit_logs', 'INSERT', settled.nfceKeptLog)] : []),
            ...allChanged.map((i) => itemEvent('UPDATE', i, s.kegTapProducts)),
            syncEvent('orders', 'UPDATE', settled.order),
            ...(settled.table ? [tableEventForOrder(settled.table, recalculated.id)] : []),
          ],
        };
      };

      const tableLabel = (tableId: UUID): string => get().tables.find((t) => t.id === tableId)?.label ?? '?';

      const buildAudit = (
        params: Omit<AuditLog, 'id' | 'tenant_id' | 'created_at' | 'whatsapp_alert_sent'>,
      ): AuditLog => ({
        id: uuid(),
        tenant_id: get().tenant.id,
        created_at: nowISO(),
        // Fase 1: o alerta é simulado no app; o disparo real (WhatsApp/painel) chega na Fase 4.
        whatsapp_alert_sent: true,
        ...params,
      });

      /**
       * Desiste de uma venda técnica ainda sem pagamento (ficha de balcão ou pedido com senha):
       * PIN de gerente, itens CANCELED com um audit_log cada, conta CANCELED.
       */
      /**
       * Produto técnico "Taxa de entrega" (e a categoria inativa dele), criado na primeira
       * entrega com taxa. Fica fora do cardápio (inativo) e da cozinha (setor NONE).
       */
      /** A senha de entrega foi desfeita: a entrega em andamento sai do quadro junto. */
      const cancelDeliveryOf = (orderId: UUID): void => {
        const d = get().ownDeliveries.find((x) => x.order_id === orderId);
        if (!d || d.status === 'DELIVERED' || d.status === 'CANCELED') return;
        const updated: OwnDelivery = { ...d, status: 'CANCELED' };
        set((s) => ({
          ownDeliveries: s.ownDeliveries.map((x) => (x.id === d.id ? updated : x)),
          outbox: [...s.outbox, syncEvent('own_deliveries', 'UPDATE', updated)],
        }));
      };

      const ensureDeliveryFeeProduct = (s0: TcheState): { category: Category | null; product: Product | null } => {
        if (s0.products.some((p) => p.code === DELIVERY_FEE_CODE)) return { category: null, product: null };
        const existingCat = s0.categories.find((c) => c.name === 'Taxas (fora do cardápio)');
        const category: Category | null = existingCat
          ? null
          : { id: stableUuid(`taxas:${s0.tenant.id}`), tenant_id: s0.tenant.id, name: 'Taxas (fora do cardápio)', sort_order: 999, icon_name: null, active: false };
        // Id fixo por loja: dois aparelhos que criem ao mesmo tempo mandam o mesmo registro.
        const product: Product = {
          id: stableUuid(`taxa-entrega:${s0.tenant.id}`),
          tenant_id: s0.tenant.id,
          category_id: existingCat?.id ?? category!.id,
          code: DELIVERY_FEE_CODE,
          name: 'Taxa de entrega',
          description: 'Taxa do bairro na entrega própria (valor vem do cadastro do bairro).',
          price: 0,
          sold_by_weight: false,
          is_combo: false,
          tare_weight_grams: 0,
          cost_price: 0,
          stock_quantity: 0,
          barcode: null,
          sector: 'NONE',
          available: true,
          active: false,
          requires_meat_doneness: false,
          allows_half_and_half: false,
          ncm: '00000000',
          cfop: '5102',
          csosn_cst: '102',
          unit: 'UN',
          created_at: nowISO(),
        };
        return { category, product };
      };

      const voidTechnicalSale = (orderId: UUID, auth: ManagerAuthInput, kind: 'COUNTER' | 'KIOSK'): ActionResult => {
        const res = findChangeableOrder(orderId);
        if (!res.ok) return res;
        const order = res.data;
        const table = get().tables.find((t) => t.id === order.table_id);
        if (table?.kind !== kind) return fail(kind === 'COUNTER' ? 'Só vendas de balcão podem ser desfeitas aqui.' : 'Só pedidos com senha podem ser desfeitos aqui.');
        if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
        if (toCents(order.paid_amount) > 0) return fail('Venda já tem pagamento aprovado. Estorne pela maquininha.');
        const authRes = authorizeManager(auth, { orderId, action: 'ITEM_CANCELED' });
        if (!authRes.ok) return authRes;
        const user = currentUser()!;
        const manager = authRes.data;
        const ts = nowISO();
        const reason = auth.reason.trim();
        const targets = get().orderItems.filter((i) => i.order_id === orderId && i.status !== 'CANCELED');
        // Um audit_log por item: o banco exige o vínculo item ↔ autorização do gerente.
        const logs = targets.map((item) => {
          const product = get().products.find((p) => p.id === item.product_id);
          return buildAudit({
            order_id: orderId,
            performed_by_user_id: user.id,
            authorized_by_manager_id: manager.id,
            action_type: 'ITEM_CANCELED',
            amount_impact: -item.total_item_price,
            reason,
            metadata: {
              table: table.label,
              item_id: item.id,
              product_code: product?.code ?? null,
              product_name: product?.name ?? null,
              quantity: item.quantity,
              item_total: item.total_item_price,
              item_status_before: item.status,
              ...(kind === 'COUNTER' ? { counter_sale_voided: true } : { kiosk_order_voided: true, pickup_number: order.pickup_number }),
              waiter_name: user.name,
              manager_name: manager.name,
            },
          });
        });
        set((s) => {
          let kegTaps = s.kegTaps;
          const canceled = new Map<UUID, OrderItem>();
          for (const item of targets) {
            kegTaps = applyKegCancel(kegTaps, s.kegTapProducts, item);
            canceled.set(item.id, { ...item, status: 'CANCELED', canceled_at: ts, canceled_by_user_id: user.id, cancel_reason: reason });
          }
          const orderItems = s.orderItems.map((i) => canceled.get(i.id) ?? i);
          const current = s.orders.find((o) => o.id === orderId)!;
          const updated: Order = { ...applyOrderTotals(current, orderItems, s.payments), status: 'CANCELED', closed_at: ts, nfce_status: null };
          return {
            orderItems,
            kegTaps,
            orders: s.orders.map((o) => (o.id === orderId ? updated : o)),
            auditLogs: [...[...logs].reverse(), ...s.auditLogs],
            outbox: [
              ...s.outbox,
              // As autorizações sobem antes, pela RPC que confere o PIN: o banco só aceita
              // o cancelamento de cada item com o audit_log dele já gravado.
              ...logs.map((l) => managerAuthEvent(l, auth.managerPin)),
              ...[...canceled.values()].map((i) => itemEvent('UPDATE', i, s.kegTapProducts)),
              syncEvent('orders', 'UPDATE', updated),
              ...changedTaps(s.kegTaps, kegTaps).map((k) => syncEvent('keg_taps', 'UPDATE', k)),
            ],
          };
        });
        return { ok: true, data: undefined };
      };

      // -----------------------------------------------------------------------
      // Ações públicas
      // -----------------------------------------------------------------------
      return {
        ...initialData(),
        ...initialDevice(),

        login: (pin) => {
          const user = get().staff.find((s) => s.active && s.pin_code === pin);
          if (!user) return fail('PIN não reconhecido.');
          if (user.pin_code.length !== pin.length) return fail('PIN não reconhecido.');
          set({ currentUserId: user.id });
          return { ok: true, data: user };
        },

        attemptLogin: async (pin) => {
          try {
            return await runLoginAttempt(pin);
          } finally {
            // Atualização da nuvem que chegou com o login gravando: aplicada agora, sem descartar (GPT, rodada 10, P2-12).
            if (!get().loginSaving && deferredCloudSnapshot) {
              const snap = deferredCloudSnapshot;
              deferredCloudSnapshot = null;
              const r = get().applyCloudSnapshot(snap);
              if (!r.ok) get().setPullError(r.error, 'catalog');
            }
          }
        },

        logout: () => {
          const uid = get().currentUserId;
          if (get().pendingCharges.some((c) => c.user_id === uid && Date.now() - c.started_at < PENDING_CHARGE_TTL_MS)) {
            return fail('Há uma cobrança em andamento na maquininha. Aguarde a resposta antes de sair.');
          }
          set({ currentUserId: null });
          return { ok: true, data: undefined };
        },

        openTable: (tableId, customerCount, customerCpf) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const table = get().tables.find((t) => t.id === tableId);
          if (!table) return fail('Mesa não encontrada.');
          if (table.status !== 'FREE') {
            // Ocupada na nuvem por uma conta que a leitura deixou de lado (valor que esta versão do
            // app não conhece): a conta existe, só não aparece aqui (auditoria interna, rodada 8 do PR #54).
            const unknown = table.current_order_id !== null
              && (get().cloudSkippedOrderIds ?? []).includes(table.current_order_id)
              && !get().orders.some((o) => o.id === table.current_order_id);
            if (unknown) return fail(`${table.label} está com uma conta aberta que esta versão do app não conhece: atualize o app para ver e cobrar essa conta.`);
            return fail(`${table.label} não está livre.`);
          }
          const count = Math.floor(customerCount);
          if (!Number.isFinite(count) || count < 1) return fail('Informe ao menos 1 pessoa.');
          const cpf = customerCpf ? customerCpf.replace(/\D/g, '') : null;
          if (cpf && cpf.length !== 11) return fail('CPF deve ter 11 dígitos.');

          const ts = nowISO();
          const tenant = get().tenant;
          const order: Order = {
            id: uuid(),
            tenant_id: tenant.id,
            table_id: table.id,
            opened_by_user_id: user.id,
            status: 'OPEN',
            customer_count: count,
            customer_cpf: cpf,
            subtotal_items: 0,
            charge_service_fee: true,
            service_fee_pct: defaultServiceFeePct(get()),
            service_fee_amount: 0,
            discount_amount: 0,
            total_amount: 0,
            paid_amount: 0,
            remaining_balance: 0,
            nfce_status: 'PENDING',
            nfce_key: null,
            opened_at: ts,
            closed_at: null,
            pickup_number: null,
            pickup_name: null,
            fulfillment_type: null,
          };
          const updatedTable: DiningTable = { ...table, status: 'OCCUPIED', current_order_id: order.id, updated_at: ts };
          set((s) => ({
            orders: [...s.orders, order],
            tables: s.tables.map((t) => (t.id === table.id ? updatedTable : t)),
            outbox: [...s.outbox, syncEvent('orders', 'INSERT', order), syncEvent('dining_tables', 'UPDATE', updatedTable)],
          }));
          return { ok: true, data: order };
        },

        releaseTable: (tableId) => {
          const table = get().tables.find((t) => t.id === tableId);
          if (!table) return fail('Mesa não encontrada.');
          if (table.status !== 'DIRTY') return fail('Só é possível liberar mesas aguardando limpeza.');
          const updated: DiningTable = { ...table, status: 'FREE', current_order_id: null, updated_at: nowISO() };
          set((s) => ({
            tables: s.tables.map((t) => (t.id === tableId ? updated : t)),
            outbox: [...s.outbox, syncEvent('dining_tables', 'UPDATE', updated)],
          }));
          return { ok: true, data: undefined };
        },

        updateCustomerCount: (orderId, count) => {
          const res = findChangeableOrder(orderId);
          if (!res.ok) return res;
          const n = Math.floor(count);
          if (n < 1 || n > 99) return fail('Quantidade de pessoas inválida.');
          const updated = { ...res.data, customer_count: n };
          set((s) => ({
            orders: s.orders.map((o) => (o.id === orderId ? updated : o)),
            outbox: [...s.outbox, syncEvent('orders', 'UPDATE', updated)],
          }));
          return { ok: true, data: undefined };
        },

        requestBill: (orderId) => {
          const res = findChangeableOrder(orderId);
          if (!res.ok) return res;
          const order = res.data;
          if (get().tray.some((t) => t.order_id === orderId)) {
            return fail('Há itens na bandeja não enviados. Envie ou remova antes de pedir a conta.');
          }
          const table = get().tables.find((t) => t.id === order.table_id);
          if (!table) return fail('Mesa não encontrada.');
          if (table.status !== 'OCCUPIED') return fail('A mesa precisa estar ocupada.');
          const updated: DiningTable = { ...table, status: 'WAITING_BILL', updated_at: nowISO() };
          set((s) => ({
            tables: s.tables.map((t) => (t.id === table.id ? updated : t)),
            outbox: [...s.outbox, syncEvent('dining_tables', 'UPDATE', updated)],
          }));
          return { ok: true, data: undefined };
        },

        resumeService: (orderId) => {
          const res = findChangeableOrder(orderId);
          if (!res.ok) return res;
          const table = get().tables.find((t) => t.id === res.data.table_id);
          if (!table) return fail('Mesa não encontrada.');
          if (table.status !== 'WAITING_BILL') return { ok: true, data: undefined };
          const updated: DiningTable = { ...table, status: 'OCCUPIED', updated_at: nowISO() };
          set((s) => ({
            tables: s.tables.map((t) => (t.id === table.id ? updated : t)),
            outbox: [...s.outbox, syncEvent('dining_tables', 'UPDATE', updated)],
          }));
          return { ok: true, data: undefined };
        },

        addToTray: (draft) => {
          const res = findChangeableOrder(draft.order_id);
          if (!res.ok) return res;
          const product = get().products.find((p) => p.id === draft.product_id);
          if (!product || !product.active) return fail('Produto não encontrado.');
          if (!product.available) return fail(`${product.name} está em falta.`);
          // Preço base sempre do cadastro (com regra de horário), nunca o que a tela mandou.
          const base = basePriceFor(product, draft.half_product_ids);
          if (!base.ok) return base;
          const basePrice = base.data;
          if ((product.requires_meat_doneness || comboNeedsDoneness(product, draft.modifiers, get())) && !draft.meat_doneness) {
            return fail('Ponto da carne é obrigatório.');
          }
          const qty = round3(draft.quantity);
          if (!(qty > 0)) return fail('Quantidade deve ser maior que zero.');
          if (product.sold_by_weight) {
            // Item pesado: quantidade e preço vêm da balança e do cadastro (igual ao trigger do banco).
            const w = draft.weight;
            if (!w) return fail(`${product.name} é vendido por peso. Use a balança.`);
            const net = computeNetWeight(w.gross_grams, w.tare_grams);
            if ('error' in net) return fail(net.error);
            const item: TrayItem = {
              ...draft,
              half_product_ids: [],
              modifiers: [],
              modifiers_unit_price: 0,
              quantity: round3(net.quantityKg),
              unit_price: product.price,
              sector: product.sector,
              weight: { ...w },
              tray_id: uuid(),
              added_at: nowISO(),
            };
            set((s) => ({ tray: [...s.tray, item] }));
            return { ok: true, data: item };
          }
          if (draft.weight) return fail(`${product.name} não é vendido por peso.`);

          // Validação de grupos obrigatórios / limites (mesma regra do modal).
          const groups = get()
            .productModifierGroups.filter((l) => l.product_id === product.id)
            .map((l) => get().modifierGroups.find((g) => g.id === l.group_id))
            .filter((g): g is ModifierGroup => Boolean(g));
          for (const g of groups) {
            const chosen = draft.modifiers.filter((m) => m.group_id === g.id).length;
            const min = g.required ? Math.max(1, g.min_selection) : g.min_selection;
            if (chosen < min) return fail(`Escolha ${g.name}.`);
            if (chosen > g.max_selection) return fail(`${g.name}: máximo ${g.max_selection}.`);
          }
          // Combo: os itens escolhidos precisam estar no cardápio agora (a cozinha recebe cada um).
          const comps = comboComponents(product, draft.modifiers, get());
          if (!comps.ok) return comps;
          // Preço dos modificadores sempre recalculado a partir do cadastro.
          const options = get().modifierOptions;
          let modsCents = 0;
          for (const m of draft.modifiers) {
            const opt = options.find((o) => o.id === m.option_id && o.group_id === m.group_id);
            if (!opt) return fail('Modificador inválido.');
            modsCents += toCents(opt.additional_price);
          }

          const item: TrayItem = {
            ...draft,
            quantity: qty,
            unit_price: round2(basePrice),
            modifiers_unit_price: modsCents / 100,
            sector: product.sector,
            tray_id: uuid(),
            added_at: nowISO(),
          };
          set((s) => ({ tray: [...s.tray, item] }));
          return { ok: true, data: item };
        },

        updateTrayQty: (trayId, quantity) => {
          const qty = round3(quantity);
          set((s) => ({
            tray:
              qty > 0
                ? // Prato pesado não muda de quantidade na mão: remove e pesa de novo.
                  s.tray.map((t) => (t.tray_id === trayId && !t.weight ? { ...t, quantity: qty } : t))
                : s.tray.filter((t) => t.tray_id !== trayId),
          }));
        },

        removeFromTray: (trayId) => set((s) => ({ tray: s.tray.filter((t) => t.tray_id !== trayId) })),

        clearTray: (orderId) => set((s) => ({ tray: s.tray.filter((t) => t.order_id !== orderId) })),

        dispatchTray: (orderId) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const res = findChangeableOrder(orderId);
          if (!res.ok) return res;
          const pending = get().tray.filter((t) => t.order_id === orderId);
          if (pending.length === 0) return fail('Bandeja vazia.');

          const ts = nowISO();
          const products = get().products;
          const newItems: OrderItem[] = [];
          for (const t of pending) {
            const product = products.find((p) => p.id === t.product_id);
            const halfNames = t.half_product_ids
              .map((id) => products.find((p) => p.id === id)?.name)
              .filter((n): n is string => Boolean(n));
            const noteParts = [
              ...(halfNames.length && product ? [`1/2 ${product.name} + ${halfNames.map((n) => `1/2 ${n}`).join(' + ')}`] : []),
              ...(t.weight ? [weightNote(t.weight)] : []),
              ...t.modifiers.map((m) => `+ ${m.name}`),
              ...t.quick_tags,
              ...(t.free_notes.trim() ? [t.free_notes.trim()] : []),
            ];
            const built: OrderItem = {
              id: uuid(),
              order_id: orderId,
              product_id: t.product_id,
              waiter_id: user.id,
              quantity: t.quantity,
              unit_price: t.unit_price,
              modifiers_unit_price: t.modifiers_unit_price,
              total_item_price: computeItemTotal(t.quantity, t.unit_price, t.modifiers_unit_price),
              meat_doneness: t.meat_doneness,
              notes: noteParts.length ? noteParts.join(' · ') : null,
              sector: t.sector,
              // Prato pesado já está com o cliente (ele se serve no buffet): não vai para a produção.
              status: t.weight ? 'DELIVERED' : 'PENDING',
              is_paid: false,
              origin: 'WAITER',
              created_at: ts,
              prepared_at: null,
              canceled_at: null,
              canceled_by_user_id: null,
              cancel_reason: null,
              weight_gross_grams: t.weight?.gross_grams ?? null,
              weight_tare_grams: t.weight?.tare_grams ?? null,
              weight_source: t.weight?.source ?? null,
              keg_volume_ml: resolveKegVolume(t.product_id, t.modifiers, get().kegTapProducts, get().modifierOptions),
              combo_parent_item_id: null,
              // O preço foi tirado do cadastro quando o item entrou na bandeja.
              priced_at: t.added_at,
              half_product_ids: [...t.half_product_ids],
              modifier_option_ids: t.modifiers.map((m) => m.option_id),
            };
            if (!product) return fail('Produto não encontrado.');
            // Combo: o item do combo leva o preço; cada escolha vira um item na praça dela.
            const expanded = expandComboItem(built, product, t.modifiers, get());
            if (!expanded.ok) return expanded;
            newItems.push(...expanded.data);
          }

          set((s) => {
            const orderItems = [...s.orderItems, ...newItems];
            const order = s.orders.find((o) => o.id === orderId)!;
            const recalculated = applyOrderTotals(order, orderItems, s.payments);
            const table = s.tables.find((t) => t.id === order.table_id);
            // Novo pedido numa mesa que pediu a conta volta a "ocupada".
            const updatedTable =
              table && table.status === 'WAITING_BILL' ? { ...table, status: 'OCCUPIED' as const, updated_at: ts } : null;
            const kegTaps = applyKegSale(s.kegTaps, s.kegTapProducts, newItems);
            return {
              orderItems,
              kegTaps,
              orders: s.orders.map((o) => (o.id === orderId ? recalculated : o)),
              tables: updatedTable ? s.tables.map((t) => (t.id === updatedTable.id ? updatedTable : t)) : s.tables,
              tray: s.tray.filter((t) => t.order_id !== orderId),
              outbox: [
                ...s.outbox,
                ...newItems.map((i) => itemEvent('INSERT', i, s.kegTapProducts)),
                ...changedTaps(s.kegTaps, kegTaps).map((k) => syncEvent('keg_taps', 'UPDATE', k)),
                syncEvent('orders', 'UPDATE', recalculated),
                ...(updatedTable ? [syncEvent('dining_tables', 'UPDATE', updatedTable)] : []),
              ],
            };
          });

          const sectors = Array.from(new Set(newItems.map((i) => i.sector)));
          return { ok: true, data: { count: newItems.length, sectors, items: newItems } };
        },

        markItemDelivered: (itemId) => {
          const item = get().orderItems.find((i) => i.id === itemId);
          if (!item) return fail('Item não encontrado.');
          if (item.status !== 'READY') return fail('Só itens prontos podem ser entregues.');
          const updated: OrderItem = { ...item, status: 'DELIVERED' };
          set((s) => ({
            orderItems: s.orderItems.map((i) => (i.id === itemId ? updated : i)),
            outbox: [...s.outbox, itemEvent('UPDATE', updated, s.kegTapProducts)],
          }));
          return { ok: true, data: undefined };
        },

        setItemsStage: (itemIds, stage) => {
          const ts = nowISO();
          const from: OrderItem['status'][] = stage === 'READY' ? ['PENDING', 'PREPARING'] : ['READY'];
          const updated = get().orderItems.filter((i) => itemIds.includes(i.id) && from.includes(i.status)).map((i) => ({ ...i, status: stage, prepared_at: stage === 'READY' ? ts : i.prepared_at }));
          if (updated.length === 0) return fail(stage === 'READY' ? 'Nada em preparo neste pedido.' : 'Só itens prontos podem ser entregues.');
          const byId = new Map(updated.map((u) => [u.id, u]));
          set((s) => ({
            orderItems: s.orderItems.map((i) => byId.get(i.id) ?? i),
            outbox: [...s.outbox, ...updated.map((u) => itemEvent('UPDATE', u, s.kegTapProducts))],
          }));
          return { ok: true, data: updated };
        },

        cancelOrderItem: (itemId, auth) => {
          const item = get().orderItems.find((i) => i.id === itemId);
          if (!item) return fail('Item não encontrado.');
          if (item.status === 'CANCELED') return fail('Item já cancelado.');
          if (item.is_paid) return fail('Item já pago. Estorno deve ser feito pelo módulo de pagamentos.');
          if (item.combo_parent_item_id) return fail('Este item faz parte de um combo. Cancele o combo inteiro.');
          const orderRes = findChangeableOrder(item.order_id);
          if (!orderRes.ok) return orderRes;
          const order = orderRes.data;
          if (activeCharge(order.id)) return fail(CHARGE_LOCK_ERROR);

          // Simula o novo total antes de autorizar: não pode ficar abaixo do já pago.
          const ts = nowISO();
          const user = currentUser()!;
          const cancel = (i: OrderItem): OrderItem => ({
            ...i,
            status: 'CANCELED',
            canceled_at: ts,
            canceled_by_user_id: user?.id ?? null,
            cancel_reason: auth.reason.trim(),
          });
          const canceledItem = cancel(item);
          // Combo: os componentes saem junto (o banco pede um audit_log por item cancelado).
          const comboParts = comboChildrenOf(item.id, get().orderItems).filter((c) => c.status !== 'CANCELED');
          const canceledParts = comboParts.map(cancel);
          const canceledById = new Map([canceledItem, ...canceledParts].map((c) => [c.id, c]));
          const simulatedItems = get().orderItems.map((i) => canceledById.get(i.id) ?? i);
          const simulated = applyOrderTotals(order, simulatedItems, get().payments);
          if (toCents(simulated.total_amount) < toCents(order.paid_amount)) {
            return fail(TOTAL_BELOW_PAID);
          }
          // Conta com cashback: se o cancelamento deixa o desconto abaixo do cashback usado,
          // a diferença volta para o cliente (REFUND). Quem grava na nuvem é o banco, no
          // cancelamento do item (tchefood_orders_cashback_refund), pela mesma conta; aqui
          // fica o espelho local, que não sobe.
          const trayBlock = blocksSettleWithTray(simulated);
          if (trayBlock) return fail(trayBlock);
          const reservedBlock = reservationBlock(simulated);
          if (reservedBlock) return fail(reservedBlock);

          const authRes = authorizeManager(auth, { orderId: order.id, action: 'ITEM_CANCELED' });
          if (!authRes.ok) return authRes;
          const manager = authRes.data;

          const product = get().products.find((p) => p.id === item.product_id);
          const log = buildAudit({
            order_id: order.id,
            performed_by_user_id: user.id,
            authorized_by_manager_id: manager.id,
            action_type: 'ITEM_CANCELED',
            amount_impact: round2(simulated.total_amount - order.total_amount),
            reason: auth.reason.trim(),
            metadata: {
              table: tableLabel(order.table_id),
              item_id: item.id,
              product_code: product?.code ?? null,
              product_name: product?.name ?? null,
              quantity: item.quantity,
              item_total: item.total_item_price,
              item_status_before: item.status,
              sector: item.sector,
              waiter_name: user.name,
              manager_name: manager.name,
              ...(comboParts.length ? { combo_items: comboParts.map((c) => c.id) } : {}),
            },
          });
          const partLogs = comboParts.map((part) => {
            const partProduct = get().products.find((p) => p.id === part.product_id);
            return buildAudit({
              order_id: order.id,
              performed_by_user_id: user.id,
              authorized_by_manager_id: manager.id,
              action_type: 'ITEM_CANCELED',
              // O valor saiu da conta no combo; o componente tem preço zero.
              amount_impact: 0,
              reason: auth.reason.trim(),
              metadata: {
                table: tableLabel(order.table_id),
                item_id: part.id,
                combo_item_id: item.id,
                product_code: partProduct?.code ?? null,
                product_name: partProduct?.name ?? null,
                quantity: part.quantity,
                item_total: 0,
                item_status_before: part.status,
                sector: part.sector,
                waiter_name: user.name,
                manager_name: manager.name,
              },
            });
          });

          const { refunds, refundLogs } = cashbackRefundMirror(order, simulated.discount_amount, ts, log);

          set((s) => {
            const orderItems = s.orderItems.map((i) => canceledById.get(i.id) ?? i);
            const current = s.orders.find((o) => o.id === order.id)!;
            const recalculated = applyOrderTotals(current, orderItems, s.payments);
            let kegTaps = s.kegTaps;
            for (const id of canceledById.keys()) {
              const before = s.orderItems.find((i) => i.id === id);
              if (before) kegTaps = applyKegCancel(kegTaps, s.kegTapProducts, before);
            }
            const patch = commitAdjustment(s, recalculated, orderItems, [...canceledById.values()], [log, ...partLogs], auth.managerPin);
            // Estorno: só local (o banco grava o dele ao receber o cancelamento).
            return {
              ...patch,
              ...withCashbackRefund(s, patch.auditLogs!, { refunds, refundLogs }, ts, patch.outbox!.slice(s.outbox.length)),
              kegTaps,
              outbox: [...patch.outbox!, ...changedTaps(s.kegTaps, kegTaps).map((k) => syncEvent('keg_taps', 'UPDATE', k))],
            };
          });
          return { ok: true, data: log };
        },

        removeServiceFee: (orderId, auth) => {
          const res = findChangeableOrder(orderId);
          if (!res.ok) return res;
          const order = res.data;
          if (!order.charge_service_fee) return fail('A taxa de serviço já foi removida.');
          if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
          const simulated = applyOrderTotals({ ...order, charge_service_fee: false }, get().orderItems, get().payments);
          if (toCents(simulated.total_amount) < toCents(order.paid_amount)) {
            return fail(TOTAL_BELOW_PAID);
          }
          const trayBlock = blocksSettleWithTray(simulated);
          if (trayBlock) return fail(trayBlock);
          const reservedBlock = reservationBlock(simulated);
          if (reservedBlock) return fail(reservedBlock);
          const authRes = authorizeManager(auth, { orderId, action: 'SERVICE_FEE_REMOVED' });
          if (!authRes.ok) return authRes;
          const user = currentUser()!;
          const log = buildAudit({
            order_id: orderId,
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            action_type: 'SERVICE_FEE_REMOVED',
            amount_impact: round2(simulated.total_amount - order.total_amount),
            reason: auth.reason.trim(),
            metadata: {
              table: tableLabel(order.table_id),
              service_fee_pct: order.service_fee_pct,
              service_fee_amount_before: order.service_fee_amount,
              waiter_name: user.name,
              manager_name: authRes.data.name,
            },
          });
          // Sem os 10%, o desconto pode ficar limitado ao novo bruto e abaixo do cashback
          // usado: o banco devolve a diferença; aqui fica o mesmo espelho do cancelamento.
          const ts = nowISO();
          const mirror = cashbackRefundMirror(order, simulated.discount_amount, ts, log);
          set((s) => {
            const current = s.orders.find((o) => o.id === orderId)!;
            const recalculated = applyOrderTotals({ ...current, charge_service_fee: false }, s.orderItems, s.payments);
            const patch = commitAdjustment(s, recalculated, s.orderItems, [], log, auth.managerPin);
            return { ...patch, ...withCashbackRefund(s, patch.auditLogs!, mirror, ts, patch.outbox!.slice(s.outbox.length)) };
          });
          return { ok: true, data: log };
        },

        restoreServiceFee: (orderId) => {
          const res = findChangeableOrder(orderId);
          if (!res.ok) return res;
          const order = res.data;
          if (order.charge_service_fee) return fail('A taxa de serviço já está ativa.');
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          // Reativar a taxa aumenta a cobrança: não exige PIN, mas fica registrado.
          set((s) => {
            const current = s.orders.find((o) => o.id === orderId)!;
            const recalculated = applyOrderTotals({ ...current, charge_service_fee: true }, s.orderItems, s.payments);
            const log = buildAudit({
              order_id: orderId,
              performed_by_user_id: user.id,
              authorized_by_manager_id: null,
              action_type: 'SERVICE_FEE_RESTORED',
              amount_impact: round2(recalculated.total_amount - current.total_amount),
              reason: 'Taxa de serviço reativada pelo garçom.',
              metadata: { table: tableLabel(current.table_id), waiter_name: user.name },
            });
            return {
              orders: s.orders.map((o) => (o.id === orderId ? recalculated : o)),
              auditLogs: [{ ...log, whatsapp_alert_sent: false }, ...s.auditLogs],
              outbox: [...s.outbox, syncEvent('audit_logs', 'INSERT', log), syncEvent('orders', 'UPDATE', recalculated)],
            };
          });
          return { ok: true, data: get().auditLogs[0]! };
        },

        applyDiscount: (orderId, amount, auth) => {
          const res = findEditableOrder(orderId);
          if (!res.ok) return res;
          const order = res.data;
          const discount = round2(amount);
          if (!(discount > 0)) return fail('Informe um desconto maior que zero.');
          if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
          // Com o conflito pendente, a autorização nova descreveria a troca a partir do
          // desconto velho deste aparelho e não bateria com a nuvem depois de adotar o dela.
          const block = chargeBlock(orderId);
          if (block) return fail(block);
          // O desconto manual substitui o valor; com cashback já abatido ele apagaria o resgate.
          if (get().cashbackLedger.some((e) => e.order_id === orderId && e.entry_type === 'REDEEM')) {
            return fail('Esta conta já usou cashback. Desconto manual não pode ser combinado.');
          }
          const gross = round2(order.subtotal_items + order.service_fee_amount);
          if (toCents(discount) > toCents(gross)) return fail('Desconto maior que o valor da conta.');
          const simulated = applyOrderTotals({ ...order, discount_amount: discount }, get().orderItems, get().payments);
          if (toCents(simulated.total_amount) < toCents(order.paid_amount)) {
            return fail(TOTAL_BELOW_PAID);
          }
          const trayBlock = blocksSettleWithTray(simulated);
          if (trayBlock) return fail(trayBlock);
          const reservedBlock = reservationBlock(simulated);
          if (reservedBlock) return fail(reservedBlock);
          const authRes = authorizeManager(auth, { orderId, action: 'DISCOUNT_APPLIED' });
          if (!authRes.ok) return authRes;
          const user = currentUser()!;
          const log = buildAudit({
            order_id: orderId,
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            action_type: 'DISCOUNT_APPLIED',
            amount_impact: round2(simulated.total_amount - order.total_amount),
            reason: auth.reason.trim(),
            metadata: {
              table: tableLabel(order.table_id),
              discount_before: order.discount_amount,
              discount_after: discount,
              waiter_name: user.name,
              manager_name: authRes.data.name,
            },
          });
          set((s) => {
            const current = s.orders.find((o) => o.id === orderId)!;
            const recalculated = applyOrderTotals({ ...current, discount_amount: discount }, s.orderItems, s.payments);
            return commitAdjustment(s, recalculated, s.orderItems, [], log, auth.managerPin);
          });
          return { ok: true, data: log };
        },

        startCheckout: (orderId) => {
          const res = findEditableOrder(orderId);
          if (!res.ok) return res;
          const order = res.data;
          const block = chargeBlock(orderId);
          if (block) return fail(block);
          if (get().tray.some((t) => t.order_id === orderId)) {
            return fail('Há itens na bandeja não enviados. Envie ou remova antes de cobrar.');
          }
          if (order.remaining_balance <= 0) return fail('Conta sem saldo a cobrar.');
          const table = get().tables.find((t) => t.id === order.table_id);
          if (!table) return fail('Mesa não encontrada.');
          const ts = nowISO();
          const updatedOrder: Order = { ...order, status: 'PAYING' };
          const updatedTable: DiningTable = { ...table, status: 'PAYING', updated_at: ts };
          set((s) => ({
            orders: s.orders.map((o) => (o.id === orderId ? updatedOrder : o)),
            tables: s.tables.map((t) => (t.id === table.id ? updatedTable : t)),
            outbox: [...s.outbox, syncEvent('orders', 'UPDATE', updatedOrder), syncEvent('dining_tables', 'UPDATE', updatedTable)],
          }));
          return { ok: true, data: undefined };
        },

        registerPayment: (input) => {
          const res = findEditableOrder(input.orderId);
          if (!res.ok) return res;
          const order = res.data;
          // A resposta de uma cobrança da maquininha já em andamento continua sendo registrada.
          // "Em andamento" é a trava ativa com o mesmo request_id (fromLockedCharge), não a
          // simples presença de um charge_request_id: id arbitrário ou de cobrança já encerrada
          // (trava expirada ou liberada) passa pela mesma recusa e, se a maquininha aprovou,
          // a tela manda para a conferência pelo comprovante (REGISTER_FAILED).
          const lock = activeCharge(order.id);
          const fromLockedCharge = Boolean(lock && input.charge_request_id && lock.request_id === input.charge_request_id);
          // A cobrança incerta confirmada pelo comprovante (confirmReviewedCharge) também já tirou o
          // dinheiro do cliente: registrar não pode ser barrado (auditoria interna, rodada 8 do PR #54).
          const fromReviewedCharge = reviewedChargeOrderId === order.id;
          const block = input.status === 'APPROVED' && !fromLockedCharge && !fromReviewedCharge ? chargeBlock(order.id) : null;
          if (block) return fail(block);
          if (input.status === 'APPROVED' && get().tray.some((t) => t.order_id === order.id)) {
            return fail('Há itens na bandeja não enviados. Envie ou remova antes de cobrar.');
          }
          if (lock && !fromLockedCharge) return fail(CHARGE_LOCK_ERROR);
          // A maquininha já cobrou: o pagamento pertence a quem iniciou a cobrança,
          // mesmo que a sessão tenha mudado nesse meio-tempo.
          const user = fromLockedCharge ? get().staff.find((u) => u.id === lock!.user_id) ?? null : currentUser();
          if (!user) return fail('Sessão expirada.');
          const amount = round2(input.amount);
          if (!(amount > 0)) return fail('Valor do pagamento deve ser maior que zero.');
          if (get().payments.some((p) => p.idempotency_key === input.idempotency_key)) {
            return fail('Transação duplicada (idempotency_key já registrada).');
          }
          if (input.payment_id !== undefined && get().payments.some((p) => p.id === input.payment_id)) {
            return fail('Transação duplicada (pagamento já registrado).');
          }
          // Maquininha separada: só com os números do comprovante, e um comprovante paga uma conta só.
          if (input.status === 'APPROVED' && input.acquirer === 'EXTERNAL') {
            if (input.method !== 'CREDIT' && input.method !== 'DEBIT' && input.method !== 'PIX') return fail('Forma de pagamento inválida para a maquininha separada.');
            const proof = checkExternalReceipt(input.method, { nsu: input.nsu ?? '', authorization_code: input.authorization_code });
            if (!proof.ok) return fail(proof.error);
            const used = externalReceiptUsedHere(get().payments, { method: input.method, amount, nsu: proof.nsu, authorization_code: proof.authorization_code, idempotency_key: input.idempotency_key });
            if (used) return fail(receiptUsedMessage(used, input.method));
          }
          // Ligado à nuvem: o servidor só aceita pagamento aprovado (fora a Point) com a reserva aberta da mesma
          // chave, forma, credenciadora e valor (TF010). Sem a reserva feita aqui, nem registra.
          const claimBlock = input.status === 'APPROVED' ? claimRequiredBlock(get(), input, amount) : null;
          if (claimBlock) return fail(claimBlock);
          if (input.status === 'APPROVED' && toCents(amount) > toCents(order.remaining_balance)) {
            return fail('Valor maior que o saldo restante da mesa.');
          }
          const items = get().orderItems;
          for (const id of input.item_ids) {
            const it = items.find((i) => i.id === id);
            if (!it || it.order_id !== order.id) return fail('Item selecionado não pertence à mesa.');
            if (it.status === 'CANCELED') return fail('Item cancelado não pode ser pago.');
            if (it.is_paid) return fail('Item já está pago.');
          }

          const ts = nowISO();
          const payment: Payment = {
            id: input.payment_id ?? uuid(),
            order_id: order.id,
            tenant_id: get().tenant.id,
            waiter_id: user.id,
            terminal_id: input.terminal_id,
            amount,
            tip_amount: round2(input.tip_amount ?? 0),
            method: input.method,
            status: input.status,
            acquirer: input.acquirer,
            acquirer_cnpj: input.acquirer_cnpj,
            card_brand: input.card_brand,
            nsu: input.nsu,
            authorization_code: input.authorization_code,
            terminal_serial: input.terminal_serial,
            idempotency_key: input.idempotency_key,
            created_at: ts,
            ...(input.status === 'APPROVED' ? { paid_item_ids: [...input.item_ids] } : {}),
          };
          const causedBy = (e: SyncEvent): SyncEvent => ({ ...e, caused_by_payment_id: payment.id });

          let outcome: PaymentOutcome | null = null;
          set((s) => {
            const payments = [...s.payments, payment];
            const paidIds = new Set(input.status === 'APPROVED' ? input.item_ids : []);
            let orderItems = paidIds.size
              ? s.orderItems.map((i) => (paidIds.has(i.id) ? { ...i, is_paid: true } : i))
              : s.orderItems;
            const current = s.orders.find((o) => o.id === order.id)!;
            let recalculated = applyOrderTotals(current, orderItems, payments);
            const table = s.tables.find((t) => t.id === current.table_id);
            let nfceSeq = s.nfceSeq;
            let updatedTable: DiningTable | null = null;
            let closed = false;
            let nfceKeptLog: AuditLog | null = null;
            if (input.status === 'APPROVED') {
              const settled = settleIfPaid(s, recalculated, orderItems, ts);
              closed = settled.closed;
              nfceKeptLog = settled.nfceKeptLog;
              recalculated = settled.order;
              orderItems = settled.orderItems;
              nfceSeq = settled.nfceSeq;
              updatedTable = settled.table;
            }
            if (input.status === 'APPROVED' && !closed) {
              recalculated = { ...recalculated, status: 'PAYING' };
              if (table && table.status !== 'PAYING') updatedTable = { ...table, status: 'PAYING', updated_at: ts };
            }
            outcome = { payment, order: recalculated, closed };
            const changedItems = orderItems.filter((i, idx) => i !== s.orderItems[idx]);
            return {
              payments,
              orderItems,
              nfceSeq,
              pendingCharges: fromLockedCharge ? s.pendingCharges.filter((c) => c.request_id !== input.charge_request_id) : s.pendingCharges,
              orders: s.orders.map((o) => (o.id === order.id ? recalculated : o)),
              tables: updatedTable ? s.tables.map((t) => (t.id === updatedTable!.id ? updatedTable! : t)) : s.tables,
              ...(nfceKeptLog ? { auditLogs: [nfceKeptLog, ...s.auditLogs] } : {}),
              outbox: [
                ...s.outbox,
                syncEvent('payments', 'INSERT', payment),
                ...(nfceKeptLog ? [causedBy(syncEvent('audit_logs', 'INSERT', nfceKeptLog))] : []),
                ...changedItems.map((i) => causedBy(itemEvent('UPDATE', i, s.kegTapProducts))),
                causedBy(syncEvent('orders', 'UPDATE', recalculated)),
                ...(updatedTable ? [causedBy(tableEventForOrder(updatedTable, order.id))] : []),
              ],
            };
          });
          return { ok: true, data: outcome! };
        },

        beginTerminalCharge: (orderId, requestId, amount) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const res = findEditableOrder(orderId);
          if (!res.ok) return res;
          if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
          // Desconto diferente na nuvem: nenhuma cobrança nova na maquininha com o valor
          // antigo. A resposta de uma cobrança já em andamento continua sendo registrada.
          const block = chargeBlock(orderId);
          if (block) return fail(block);
          if (get().tray.some((t) => t.order_id === orderId)) return fail('Há itens na bandeja não enviados. Envie ou remova antes de cobrar.');
          const value = round2(amount);
          if (!(value > 0) || toCents(value) > toCents(res.data.remaining_balance)) return fail('Valor maior que o saldo restante da mesa.');
          set((s) => ({
            pendingCharges: [
              ...s.pendingCharges.filter((c) => c.order_id !== orderId),
              { request_id: requestId, order_id: orderId, amount: value, user_id: user.id, started_at: Date.now() },
            ],
          }));
          return { ok: true, data: undefined };
        },

        closeZeroOrder: (orderId) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const res = findEditableOrder(orderId);
          if (!res.ok) return res;
          const order = res.data;
          if (toCents(order.remaining_balance) !== 0 || toCents(order.paid_amount) !== 0) return fail('Só contas zeradas e sem pagamento podem ser encerradas assim.');
          if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
          // Conta zerada pelo desconto deste aparelho que a nuvem não conferiu: não encerra.
          const block = chargeBlock(orderId);
          if (block) return fail(block);
          if (get().tray.some((t) => t.order_id === orderId)) return fail('Há itens na bandeja não enviados. Envie ou remova antes de encerrar.');
          const ts = nowISO();
          const hasItems = get().orderItems.some((i) => i.order_id === orderId && i.status !== 'CANCELED');
          // Nada consumido: conta cancelada, sem NFC-e. Consumo com 100% de desconto
          // (já autorizado por gerente): conta fechada, NFC-e fica pendente para o fiscal.
          const closed: Order = hasItems
            ? { ...order, status: 'CLOSED', closed_at: ts, nfce_status: hasModule(get(), 'nfce') ? 'PENDING' : 'DISPENSADA' }
            : { ...order, status: 'CANCELED', closed_at: ts, nfce_status: 'DISPENSADA' };
          const table = get().tables.find((t) => t.id === order.table_id);
          const freed: DiningTable | null = table && table.current_order_id === orderId ? { ...table, status: 'FREE', current_order_id: null, updated_at: ts } : null;
          set((s) => ({
            orders: s.orders.map((o) => (o.id === orderId ? closed : o)),
            tables: freed ? s.tables.map((t) => (t.id === freed.id ? freed : t)) : s.tables,
            outbox: [...s.outbox, syncEvent('orders', 'UPDATE', closed), ...(freed ? [tableEventForOrder(freed, orderId)] : [])],
          }));
          return { ok: true, data: closed };
        },

        endTerminalCharge: (requestId) => set((s) => ({ pendingCharges: s.pendingCharges.filter((c) => c.request_id !== requestId) })),

        confirmReviewedCharge: (input, auth) => {
          const hold = input.holdKey ? getReviewHoldByKey(input.holdKey) : getReviewHold(input.orderId);
          if (!hold || hold.order_id !== input.orderId) return fail('Não há cobrança sem confirmação para esta conta.');
          // A reserva desta cobrança foi liberada no servidor: registrar aqui seria recusado (TF010). Só estornar.
          if (hold.code === 'CLAIM_RELEASED' || hold.code === 'PAYMENT_REJECTED') return fail(CLAIM_RELEASED_REGISTER_ERROR);
          // Outra adquirente que a reservada: só com a reserva trocada (chave nova); a antiga o servidor recusaria.
          if (hold.code === 'ACQUIRER_MISMATCH' && get().cloud && !input.registerKey) return fail(ACQUIRER_MISMATCH_REGISTER_ERROR);
          const res = findEditableOrder(input.orderId);
          if (!res.ok) return res;
          const order = res.data;
          if (activeCharge(order.id)) return fail(CHARGE_LOCK_ERROR);
          const method = hold.method ?? input.method;
          const acquirer = hold.acquirer ?? input.acquirer;
          if (method !== 'CREDIT' && method !== 'DEBIT' && method !== 'PIX') return fail('Informe a forma de pagamento que aparece no comprovante.');
          if (acquirer === 'MERCADO_PAGO') return fail(MERCADO_PAGO_MANUAL_ERROR);
          if (acquirer !== 'STONE' && acquirer !== 'PAGBANK' && acquirer !== 'EXTERNAL') return fail('Informe a maquininha (Stone ou PagBank) do comprovante.');
          if (input.card_brand !== null && !RECEIPT_CARD_BRANDS.includes(input.card_brand)) return fail('Bandeira do cartão inválida.');
          const proof = acquirer === 'EXTERNAL' ? checkExternalReceipt(method, input) : checkReceiptProof({ nsu: input.nsu, authorization_code: input.authorization_code });
          if (!proof.ok) return fail(proof.error);
          // O mesmo comprovante não pode quitar duas contas.
          if (acquirer === 'EXTERNAL') {
            // A maquininha separada cobra o que digitarem nela: o valor do papel tem de ser o desta cobrança, até para o gerente.
            if (typeof input.receipt_amount !== 'number' || !Number.isFinite(input.receipt_amount)) return fail('Informe o valor que está no comprovante.');
            if (!sameReceiptAmount(input.receipt_amount, hold.amount)) return fail(receiptAmountMessage(input.receipt_amount, hold.amount));
            const used = externalReceiptUsedHere(get().payments, { method, amount: hold.amount, nsu: proof.nsu, authorization_code: proof.authorization_code, idempotency_key: null });
            if (used) return fail(receiptUsedMessage(used, method));
          } else if (get().payments.some((p) => p.status === 'APPROVED' && p.acquirer === acquirer && p.nsu === proof.nsu)) {
            return fail(`O NSU ${proof.nsu} já está registrado em outro pagamento. Confira o comprovante.`);
          }
          const amount = round2(hold.amount);
          if (!(amount > 0) || toCents(amount) > toCents(order.remaining_balance)) return fail('Valor da cobrança incerta maior que o saldo restante.');
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          // A chave desta cobrança já tem pagamento neste aparelho (ex.: a recusa foi registrada e a Stone mandou uma
          // aprovação depois): o registro seria recusado como duplicado. Dito ANTES do PIN e de encerrar o livro nativo.
          const registerKey = input.registerKey ?? hold.idempotency_key;
          if (registerKey && get().payments.some((p) => p.idempotency_key === registerKey)) {
            // Stone nativa (Codex em 9a359ff): o caminho que a mensagem manda seguir precisa existir na tela. A trava passa
            // a ser de estorno ("Estornei / devolvi" com PIN do gerente); a evidência do livro e o relato ficam nela.
            if (hold.acquirer === 'STONE' && hold.evidence?.ledger_id && hold.code !== 'CLAIM_RELEASED' && hold.code !== 'PAYMENT_REJECTED') {
              setReviewHold({ ...hold, code: 'CLAIM_RELEASED', reason: REVIEWED_CHARGE_KEY_USED });
            }
            return fail(REVIEWED_CHARGE_KEY_USED);
          }

          const authRes = authorizeManager(auth, { orderId: order.id, action: 'CHARGE_CONFIRMED_MANUALLY' });
          if (!authRes.ok) return authRes;
          const manager = authRes.data;

          // A trava tem de poder sair ANTES de o pagamento ser registrado. Na pendência excepcional da Stone a resolução
          // nativa (o passo que pode falhar) acontece aqui, para a versão que o gerente conferiu; a trava continua até o
          // pagamento estar gravado. Recusou: nada é registrado.
          const release = { authorized: true, examined: input.examined ?? null };
          if (!clearReviewHold(order.id, reviewHoldKey(hold), { ...release, prepareOnly: true })) return fail(stoneRefusalMessage());

          // A maquininha cobrou de verdade (o comprovante tem NSU e autorização): o pagamento é
          // registrado mesmo com a conta segurada por um recusado (chargeBlock), como a resposta da
          // cobrança em andamento (fromLockedCharge). Ele entra na fila atrás do recusado e sobe
          // quando a recusa for resolvida (auditoria interna, rodada 8 do PR #54).
          reviewedChargeOrderId = order.id;
          let pay: ActionResult<PaymentOutcome>;
          try {
            pay = get().registerPayment({
              orderId: order.id,
              amount,
              method,
              status: 'APPROVED',
              terminal_id: acquirer === 'EXTERNAL' ? null : hold.terminal_id ?? null,
              acquirer,
              acquirer_cnpj: acquirer === 'EXTERNAL' ? null : ACQUIRER_CNPJ[acquirer],
              card_brand: method === 'PIX' ? 'PIX' : input.card_brand,
              nsu: proof.nsu,
              authorization_code: proof.authorization_code,
              terminal_serial: acquirer === 'EXTERNAL' ? null : hold.terminal_serial || null,
              idempotency_key: input.registerKey ?? hold.idempotency_key ?? uuid(),
              item_ids: hold.item_ids ?? [],
            });
          } finally {
            reviewedChargeOrderId = null;
          }
          if (!pay.ok) return pay;

          const log = buildAudit({
            order_id: order.id,
            performed_by_user_id: user.id,
            authorized_by_manager_id: manager.id,
            action_type: 'CHARGE_CONFIRMED_MANUALLY',
            amount_impact: amount,
            reason: auth.reason.trim(),
            metadata: {
              table: tableLabel(order.table_id),
              pickup_number: order.pickup_number ?? null,
              payment_id: pay.data.payment.id,
              method,
              acquirer,
              nsu: proof.nsu,
              authorization_code: proof.authorization_code,
              card_brand: pay.data.payment.card_brand,
              terminal_serial: pay.data.payment.terminal_serial,
              review_code: hold.code,
              review_reason: hold.reason,
              review_started_at: hold.created_at,
              order_closed: pay.data.closed,
              operator_name: user.name,
              manager_name: manager.name,
            },
          });
          // Sobe por tchefood_authorize_manager, depois do pagamento: o servidor confere o
          // PIN e que o pagamento com este NSU já está na conta.
          set((s) => ({ auditLogs: [log, ...s.auditLogs], outbox: [...s.outbox, managerAuthEvent(log, auth.managerPin)] }));
          // Mesmas opções da preparação. Se ainda assim a trava não sair (o livro mudou neste instante), o pagamento já
          // está registrado e a tela avisa: a trava fica para nova conferência.
          const holdKey = reviewHoldKey(hold);
          // Pendência nativa da Stone: a preparação acima já a encerrou no livro, que não a devolve mais. A trava é a
          // única proteção da conta até o pagamento estar GRAVADO no aparelho: só então ela sai (Codex no PR #75).
          // Maquininha separada: o mesmo. A trava sai do localStorage na hora e o pagamento vai para o IndexedDB depois: o app
          // fechado entre os dois perderia os dois (GPT, rodada 2 do PR #99, P2-99-R2-01).
          if (acquirer === 'EXTERNAL' || (hold.acquirer === 'STONE' && stoneVersionOf(getReviewHoldByKey(holdKey) ?? hold) !== null)) {
            const reviewHoldSettled = awaitPersisted().then(
              (saved): 'cleared' | 'not_saved' | 'refused' => (!saved ? 'not_saved' : clearReviewHold(order.id, holdKey, release) ? 'cleared' : 'refused'),
              (): 'not_saved' => 'not_saved',
            );
            return { ok: true, data: { ...pay.data, reviewHoldSettled } };
          }
          const released = clearReviewHold(order.id, holdKey, release);
          return released ? pay : { ok: true, data: { ...pay.data, reviewHoldKept: true } };
        },

        verifyManagerPin: (auth, context) => authorizeManager(auth, context),

        resolveRefundedClaimHold: (orderId, auth, holdKey, server, examined) => {
          const serverAuditId = server && 'auditId' in server ? server.auditId : undefined;
          const claimMissing = Boolean(server && 'claimMissing' in server);
          const hold = holdKey ? getReviewHoldByKey(holdKey) : getReviewHold(orderId);
          if (!hold || hold.order_id !== orderId || (hold.code !== 'CLAIM_RELEASED' && hold.code !== 'PAYMENT_REJECTED')) {
            return fail('Não há pagamento a estornar ou devolver nesta conta.');
          }
          // Ligado à nuvem: o servidor registra primeiro (o aparelho não grava este audit_log pela fila).
          if (get().cloud && !serverAuditId && !claimMissing) return fail('O estorno precisa ser confirmado no servidor: tente de novo com conexão.');
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const authRes = authorizeManager(auth, { orderId, action: 'CLAIM_RELEASED_REFUNDED' });
          if (!authRes.ok) return authRes;
          const manager = authRes.data;
          // Mesma regra de confirmReviewedCharge: a saída da trava é preparada (resolução nativa da Stone, se for o caso)
          // antes de o registro do estorno ser gravado.
          const release = { authorized: true, examined: examined ?? null };
          if (!clearReviewHold(orderId, reviewHoldKey(hold), { ...release, prepareOnly: true })) return fail(stoneRefusalMessage());
          const log = buildAudit({
            order_id: orderId,
            performed_by_user_id: user.id,
            authorized_by_manager_id: manager.id,
            action_type: 'CLAIM_RELEASED_REFUNDED',
            amount_impact: 0,
            reason: auth.reason.trim(),
            metadata: {
              amount: hold.amount,
              method: hold.method ?? null,
              acquirer: hold.acquirer ?? null,
              terminal_serial: hold.terminal_serial ?? null,
              idempotency_key: hold.idempotency_key ?? null,
              refund: hold.refund ?? 'TERMINAL',
              review_code: hold.code,
              review_reason: hold.reason,
              review_started_at: hold.created_at,
              operator_name: user.name,
              manager_name: manager.name,
              server_audit_id: serverAuditId ?? null,
              // O servidor não tem a reserva (TF005): só o PIN e o motivo daqui.
              ...(claimMissing ? { server_claim_missing: true } : {}),
            },
          });
          // Registro só deste aparelho: o do servidor é o de tchefood_authorize_claim_refunded (server_audit_id).
          set((s) => ({ auditLogs: [log, ...s.auditLogs] }));
          if (!clearReviewHold(orderId, reviewHoldKey(hold), release)) return fail(stoneRefusalMessage());
          return { ok: true, data: log };
        },

        withdrawUnacceptedPayment: (idempotencyKey, reason) => {
          const state = get();
          const payment = state.payments.find((p) => p.idempotency_key === idempotencyKey && p.status === 'APPROVED');
          if (!payment) return fail('Pagamento aprovado não encontrado neste aparelho.');
          // Point: quem diz se a cobrança vale é o servidor (point-charge); nunca vira estorno aqui.
          if (payment.acquirer === 'MERCADO_PAGO') return fail('Pagamento da Point: só o servidor desfaz.');
          if (!queuedPaymentInsert(state, payment)) return fail('Este pagamento já entrou no servidor: não pode ser retirado aqui.');
          const withdrawn: Payment = { ...payment, status: 'REFUNDED', withdrawn_reason: reason };
          const out = undoQueuedPayment(state, payment, withdrawn, false);
          if (!out) return fail('Conta do pagamento não encontrada.');
          set(out.update);
          return { ok: true, data: { payment: withdrawn, nfceIssued: out.nfceIssued } };
        },

        mirrorServerPointRefund: (idempotencyKey, reason, opts) => {
          const state = get();
          const payment = state.payments.find((p) => p.idempotency_key === idempotencyKey && p.acquirer === 'MERCADO_PAGO') ?? null;
          const hold = getReviewHoldByKey(idempotencyKey);
          const orderId = payment?.order_id ?? hold?.order_id ?? null;
          const order = orderId ? state.orders.find((o) => o.id === orderId) ?? null : null;
          // Já espelhado (pagamento estornado aqui): nada de novo (sem outro registro, sem mexer na trava).
          if (payment && payment.status === 'REFUNDED') return { ok: true, data: { payment, nfceIssued: Boolean(order?.nfce_key), reopened: false } };
          let mirrored: Payment | null = payment;
          let orders = state.orders;
          let payments = state.payments;
          let orderItems = state.orderItems;
          // Auditoria interna 2 (P1-A): o servidor nunca recebeu o pagamento (a inclusão está na fila ou nos recusados
          // daqui, e ele não diz que tem). As consequências do registro (itens pagos, comanda fechada, mesa livre) seriam
          // recusadas lá (a conta deve o valor) ou deixariam a mesa livre com a conta aberta: saem, a conta reabre aqui e
          // o estado atual sobe. A inclusão fica, como estornada (o servidor aceita com a cobrança estornada).
          const undo = payment && payment.status === 'APPROVED' && opts?.paymentRegistered !== true
            ? undoQueuedPayment(state, payment, { ...payment, status: 'REFUNDED' }, true)
            : null;
          if (payment && payment.status === 'APPROVED' && !undo) {
            mirrored = { ...payment, status: 'REFUNDED' };
            payments = state.payments.map((p) => (p.id === payment.id ? mirrored! : p));
            // O saldo volta a dever, como no servidor (tchefood_refund_point_payment). GPT r10 (P1-01): a conta fechada
            // reabre (PAYING, sem closed_at), como o servidor faz agora; a mesa fica como está. Os próximos passos (cobrar
            // de novo ou encerrar como venda devolvida) ficam com o gerente.
            // GPT r10: os itens pagos por este pagamento (paid_item_ids) voltam a não pagos, como no servidor.
            const unpaid = new Set(payment.paid_item_ids ?? []);
            if (unpaid.size > 0) {
              orderItems = state.orderItems.map((i) => (i.order_id === payment.order_id && unpaid.has(i.id) && i.is_paid ? { ...i, is_paid: false } : i));
            }
            if (order) {
              const recalculated = applyOrderTotals(order, orderItems, payments);
              const reopen = order.status === 'CLOSED' && toCents(recalculated.remaining_balance) > 0;
              orders = state.orders.map((o) => (o.id === order.id
                ? { ...recalculated, status: reopen ? 'PAYING' : order.status, closed_at: reopen ? null : order.closed_at }
                : o));
            }
          }
          const user = currentUser();
          // Sem pagamento aqui: nada a registrar neste aparelho (o servidor tem o registro do estorno).
          const log = user && payment
            ? buildAudit({
              order_id: orderId,
              performed_by_user_id: user.id,
              authorized_by_manager_id: opts?.managerId ?? null,
              action_type: 'POINT_PAYMENT_REFUNDED',
              amount_impact: 0,
              reason: reason.trim(),
              metadata: {
                idempotency_key: idempotencyKey,
                payment_id: payment?.id ?? null,
                amount: payment?.amount ?? null,
                nsu: payment?.nsu ?? null,
                server_verified: true,
                // GPT r12: a conta fechada reabriu com este estorno (identifica a conta reaberta, com ou sem NFC-e).
                order_reopened: Boolean(order && order.status === 'CLOSED'),
                server_audit_id: opts?.serverAuditId ?? null,
                authorization_audit_id: opts?.authorizationAuditId ?? null,
                operator_name: user.name,
              },
            })
            : null;
          if (log && opts?.serverAuditId) log.id = opts.serverAuditId;
          const reopened = Boolean(order && order.status === 'CLOSED');
          // A inclusão deste pagamento ainda na fila ou nos recusados (APROVADO) seria recusada para sempre (TF007: a
          // cobrança está estornada no servidor): sobe como estornado, que o servidor aceita com a cobrança estornada
          // (db/schema_mercado_pago.sql), e sai dos recusados.
          const isInsert = (e: SyncEvent) => payment !== null && e.table === 'payments' && e.op === 'INSERT' && e.row_id === payment.id;
          const asRefunded = (e: SyncEvent): SyncEvent => (isInsert(e) ? { ...e, payload: { ...e.payload, status: 'REFUNDED' } } : e);
          if (undo) {
            set((s) => ({ ...undo.update(s), ...(log ? { auditLogs: [log, ...s.auditLogs] } : {}) }));
            if (hold && orderId) clearReviewHold(orderId, reviewHoldKey(hold));
            return { ok: true, data: { payment: { ...payment!, status: 'REFUNDED' }, nfceIssued: undo.nfceIssued, reopened } };
          }
          set((s) => {
            const back = (s.syncRejected ?? []).filter((r) => isInsert(r.event)).map((r) => asRefunded(r.event));
            return {
              payments,
              orders,
              orderItems,
              ...(log ? { auditLogs: [log, ...s.auditLogs] } : {}),
              // Os itens que voltaram a não pagos sobem (PATCH de order_items): o servidor não liga item a pagamento.
              outbox: [
                ...back,
                ...s.outbox.map(asRefunded),
                ...orderItems.filter((i, idx) => i !== state.orderItems[idx]).map((i) => itemEvent('UPDATE', i, s.kegTapProducts)),
              ],
              syncRejected: (s.syncRejected ?? []).filter((r) => !isInsert(r.event)),
            };
          });
          if (hold && orderId) clearReviewHold(orderId, reviewHoldKey(hold));
          const nowOrder = orders.find((o) => o.id === orderId);
          return { ok: true, data: { payment: mirrored, nfceIssued: Boolean(order?.nfce_key), reopened: reopened && nowOrder?.status === 'PAYING' } };
        },

        mirrorRefundedOrderWriteOff: (orderId, server, reason) => {
          const state = get();
          const order = state.orders.find((o) => o.id === orderId);
          if (!order) return fail('Conta não encontrada neste aparelho.');
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (order.status === 'CLOSED') return { ok: true, data: { writtenOff: 0 } };
          // O valor baixado é o do servidor (written_off_cents); sem ele, o saldo daqui.
          const writtenOff = server.writtenOffCents !== null ? server.writtenOffCents / 100 : order.remaining_balance;
          // Total baixado da conta agora (esta baixa e as anteriores), para mostrar ao operador.
          const totalWrittenOff = server.cumulativeWrittenOffCents != null ? server.cumulativeWrittenOffCents / 100 : writtenOff;
          const ts = nowISO();
          // Decisão do Will (15/11): a conta fecha com a hora do primeiro fechamento (turno da venda original), do servidor.
          const closedAt = server.closedAt ?? ts;
          const log = buildAudit({
            order_id: orderId,
            performed_by_user_id: user.id,
            authorized_by_manager_id: server.managerId,
            action_type: 'ORDER_REFUNDED_WRITE_OFF',
            amount_impact: writtenOff,
            reason: reason.trim(),
            metadata: { written_off_cents: toCents(writtenOff), cumulative_written_off_cents: toCents(totalWrittenOff), server_verified: true, server_audit_id: server.auditId, operator_name: user.name },
          });
          // O mesmo id do registro do servidor: a leitura da nuvem não duplica. Nada vai para a fila: o servidor já fechou
          // a conta e liberou a mesa (um UPDATE daqui com saldo devendo seria recusado lá).
          set((s) => ({
            orders: s.orders.map((o) => (o.id === orderId ? { ...o, status: 'CLOSED', closed_at: closedAt } : o)),
            tables: s.tables.map((t) => (t.id === order.table_id && t.current_order_id === orderId ? { ...t, status: 'FREE', current_order_id: null, updated_at: ts } : t)),
            auditLogs: [{ ...log, id: server.auditId }, ...s.auditLogs],
          }));
          return { ok: true, data: { writtenOff: totalWrittenOff } };
        },

        applyServerOrderSnapshot: (snap) => {
          const state = get();
          const so = snap.order;
          const orderId = typeof so.id === 'string' ? so.id : '';
          const status = so.status as OrderStatus;
          if (!orderId || !['OPEN', 'PAYING', 'CLOSED', 'CANCELED'].includes(String(status))) return fail('Resposta do servidor sem a conta.');
          // GPT r16 P0-01: só entra aqui conta da loja deste aparelho. Resposta de outra loja (leitura começada antes de
          // trocar a loja, com a sessão antiga) é descartada inteira; linha de outra conta ou de outra loja também.
          const foreign = (r: Record<string, unknown>) => r.order_id !== orderId || (r.tenant_id !== undefined && r.tenant_id !== null && r.tenant_id !== state.tenant.id);
          if (so.tenant_id !== state.tenant.id || snap.items.some(foreign) || snap.payments.some(foreign) || snap.audits.some(foreign)) {
            return fail('A resposta do servidor é de outra loja ou de outra conta. Nada foi alterado neste aparelho.');
          }
          const itemIds = new Set(snap.items.map((i) => String(i.id)));
          const paymentIds = new Set(snap.payments.map((p) => String(p.id)));
          const touches = (e: SyncEvent) => e.row_id === orderId || itemIds.has(e.row_id) || paymentIds.has(e.row_id) || (e.payload as Record<string, unknown> | undefined)?.order_id === orderId;
          // GPT r14 P1-01: recusado (precisa de ação em Nuvem › recusados) e na fila (sobe sozinho) são ditos à parte.
          const localStatus = state.orders.find((o) => o.id === orderId)?.status ?? status;
          if ((state.syncRejected ?? []).some((r) => touches(r.event))) return { ok: true, data: { kind: 'rejected', status: localStatus } };
          if (state.outbox.some(touches)) return { ok: true, data: { kind: 'pending', status: localStatus } };
          const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
          const money = { subtotal_items: num(so.subtotal_items), service_fee_amount: num(so.service_fee_amount), discount_amount: num(so.discount_amount), total_amount: num(so.total_amount), paid_amount: num(so.paid_amount), remaining_balance: num(so.remaining_balance) };
          const closedAt = typeof so.closed_at === 'string' ? so.closed_at : null;
          const local = state.orders.find((o) => o.id === orderId);
          const merged: Order = local
            ? {
              ...local, ...money, status, closed_at: closedAt,
              nfce_status: (so.nfce_status as string | null) ?? local.nfce_status, nfce_key: (so.nfce_key as string | null) ?? local.nfce_key,
            }
            : { ...(pickRow(so, ORDER_KEYS) as unknown as Order), ...money, status, closed_at: closedAt };
          const payments = [...state.payments];
          for (const sp of snap.payments) {
            const i = payments.findIndex((p) => p.id === sp.id);
            if (i >= 0) payments[i] = { ...payments[i]!, status: sp.status as Payment['status'], amount: num(sp.amount) };
            else payments.push({ ...(pickRow(sp, PAYMENT_KEYS) as unknown as Payment), amount: num(sp.amount), tip_amount: num(sp.tip_amount) });
          }
          const orderItems = [...state.orderItems];
          for (const si of snap.items) {
            const i = orderItems.findIndex((x) => x.id === si.id);
            if (i >= 0) orderItems[i] = { ...orderItems[i]!, is_paid: Boolean(si.is_paid), status: si.status as OrderItem['status'] };
            else orderItems.push(pickRow(si, ITEM_KEYS) as unknown as OrderItem);
          }
          const known = new Set(state.auditLogs.flatMap((l) => [l.id, String(l.metadata?.server_audit_id ?? '')]));
          const audits: AuditLog[] = snap.audits.filter((a) => !known.has(String(a.id))).map((a) => ({
            id: String(a.id), tenant_id: merged.tenant_id, order_id: orderId, performed_by_user_id: String(a.performed_by_user_id ?? ''),
            authorized_by_manager_id: (a.authorized_by_manager_id as string | null) ?? null, action_type: a.action_type as AuditLog['action_type'],
            amount_impact: num(a.amount_impact), reason: String(a.reason ?? ''), whatsapp_alert_sent: false,
            metadata: (a.metadata as Record<string, unknown> | null) ?? null, created_at: String(a.created_at),
          }));
          const ts = nowISO();
          set((s) => ({
            orders: local ? s.orders.map((o) => (o.id === orderId ? merged : o)) : [merged, ...s.orders],
            payments,
            orderItems,
            // Conta encerrada no servidor: a mesa dela fica livre aqui também (como o servidor faz).
            tables: status === 'CLOSED' || status === 'CANCELED'
              ? s.tables.map((t) => (t.current_order_id === orderId ? { ...t, status: 'FREE', current_order_id: null, updated_at: ts } : t))
              : s.tables,
            auditLogs: audits.length ? [...audits, ...s.auditLogs] : s.auditLogs,
          }));
          // A trava local da chave (revisão) de um pagamento que o servidor já resolveu sai.
          for (const sp of snap.payments) {
            const key = typeof sp.idempotency_key === 'string' ? sp.idempotency_key : null;
            const hold = key && sp.status !== 'PENDING' ? getReviewHoldByKey(key) : null;
            if (hold && hold.order_id === orderId) clearReviewHold(orderId, reviewHoldKey(hold));
          }
          return { ok: true, data: { kind: 'applied', status } };
        },

        advanceItemStatus: (itemId) => {
          const res = get().advanceItems([itemId]);
          if (!res.ok) return res;
          return { ok: true, data: res.data[0]! };
        },

        advanceItems: (itemIds) => {
          const next: Record<OrderItem['status'], OrderItem['status'] | null> = {
            PENDING: 'PREPARING',
            PREPARING: 'READY',
            READY: 'DELIVERED',
            DELIVERED: null,
            CANCELED: null,
          };
          const ts = nowISO();
          const targets = get().orderItems.filter((i) => itemIds.includes(i.id) && next[i.status]);
          if (targets.length === 0) return fail('Nenhum item para avançar.');
          const updated = targets.map((i) => {
            const status = next[i.status]!;
            return { ...i, status, prepared_at: status === 'READY' ? ts : i.prepared_at };
          });
          const byId = new Map(updated.map((u) => [u.id, u]));
          set((s) => ({
            orderItems: s.orderItems.map((i) => byId.get(i.id) ?? i),
            outbox: [...s.outbox, ...updated.map((u) => itemEvent('UPDATE', u, s.kegTapProducts))],
          }));
          return { ok: true, data: updated };
        },

        qrPlaceOrder: (tableId, drafts) => {
          if (drafts.length === 0) return fail('Carrinho vazio.');
          const s0 = get();
          const table = s0.tables.find((t) => t.id === tableId);
          if (!table) return fail('Mesa não encontrada.');
          if (table.status === 'DIRTY') return fail('Mesa em limpeza. Chame o garçom.');
          if (table.status === 'PAYING') return fail('Conta em fechamento. Chame o garçom para novos pedidos.');
          const qrUser = s0.staff.find((u) => isQrSelfService(u) && u.active);
          if (!qrUser) return fail('Autoatendimento indisponível.');
          const ts = nowISO();
          let order = table.current_order_id ? s0.orders.find((o) => o.id === table.current_order_id) : undefined;
          // Conta da mesa ainda não conferida com a nuvem ou deixada de lado pela leitura: o pedido do QR
          // não entra nela (GPT, rodada 17 do PR #54, como o envio da bandeja).
          if (order && ((s0.cloudSkippedOrderIds ?? []).includes(order.id) || (s0.cloudUnreconciledOrderIds ?? []).includes(order.id))) {
            return fail('Conta em conferência com o sistema. Chame o garçom para fazer o pedido.');
          }
          const newOrder = !order;
          if (!order) {
            order = {
              id: uuid(),
              tenant_id: s0.tenant.id,
              table_id: table.id,
              opened_by_user_id: qrUser.id,
              status: 'OPEN',
              customer_count: 1,
              customer_cpf: null,
              subtotal_items: 0,
              charge_service_fee: true,
              service_fee_pct: defaultServiceFeePct(s0),
              service_fee_amount: 0,
              discount_amount: 0,
              total_amount: 0,
              paid_amount: 0,
              remaining_balance: 0,
              nfce_status: 'PENDING',
              nfce_key: null,
              opened_at: ts,
              closed_at: null,
              pickup_number: null,
              pickup_name: null,
              fulfillment_type: null,
            };
          }
          const products = s0.products;
          const newItems: OrderItem[] = [];
          for (const d of drafts) {
            const product = products.find((p) => p.id === d.product_id);
            if (!product || !product.active || !product.available) return fail('Produto indisponível.');
            if (product.sold_by_weight) return fail(`${product.name} é pesado no buffet. Chame o garçom.`);
            const base = basePriceFor(product, d.half_product_ids);
            if (!base.ok) return base;
            const price = base.data;
            if ((product.requires_meat_doneness || comboNeedsDoneness(product, d.modifiers, s0)) && !d.meat_doneness) return fail(`Escolha o ponto de ${product.name}.`);
            let modsCents = 0;
            for (const m of d.modifiers) {
              const opt = s0.modifierOptions.find((o) => o.id === m.option_id && o.group_id === m.group_id);
              if (!opt) return fail('Adicional inválido.');
              modsCents += toCents(opt.additional_price);
            }
            const groups = s0.productModifierGroups
              .filter((l) => l.product_id === product.id)
              .map((l) => s0.modifierGroups.find((g) => g.id === l.group_id))
              .filter((g): g is ModifierGroup => Boolean(g));
            for (const g of groups) {
              const chosen = d.modifiers.filter((m) => m.group_id === g.id).length;
              const min = g.required ? Math.max(1, g.min_selection) : g.min_selection;
              if (chosen < min || chosen > g.max_selection) return fail(`${product.name}: verifique ${g.name}.`);
            }
            const qty = round3(d.quantity);
            if (!(qty > 0)) return fail('Quantidade inválida.');
            // Sabor do meio a meio precisa ser outro produto da mesma categoria.
            if (d.half_product_ids.some((id) => { const h = products.find((p) => p.id === id); return !h || h.id === product.id || h.category_id !== product.category_id; })) {
              return fail('Sabor do meio a meio inválido.');
            }
            // O cliente confirma o preço que viu. Se a regra de horário (ou o cadastro) mudou
            // desde que ele montou o carrinho, o pedido não sai com outro valor sem ele ver.
            if (toCents(d.unit_price) !== toCents(price) || toCents(d.modifiers_unit_price) !== modsCents) {
              return fail(`${QR_PRICE_CHANGED} ${product.name} agora custa ${formatBRL(price)}${modsCents > 0 ? ` + ${formatBRL(fromCentsLocal(modsCents))} de adicionais` : ''}. Confira o pedido e envie de novo.`);
            }
            const halfNames = d.half_product_ids.map((id) => products.find((p) => p.id === id)?.name).filter((n): n is string => Boolean(n));
            const noteParts = [
              ...(halfNames.length ? [`1/2 ${product.name} + ${halfNames.map((n) => `1/2 ${n}`).join(' + ')}`] : []),
              ...d.modifiers.map((m) => `+ ${m.name}`),
              ...d.quick_tags, ...(d.free_notes.trim() ? [d.free_notes.trim()] : [])];
            const expanded = expandComboItem(
              {
                id: uuid(),
                order_id: order.id,
                product_id: product.id,
                waiter_id: qrUser.id,
                quantity: qty,
                unit_price: price,
                modifiers_unit_price: fromCentsLocal(modsCents),
                total_item_price: computeItemTotal(qty, price, fromCentsLocal(modsCents)),
                meat_doneness: d.meat_doneness,
                notes: noteParts.length ? noteParts.join(' · ') : null,
                sector: product.sector,
                status: 'PENDING',
                is_paid: false,
                origin: 'QRCODE_TABLE',
                created_at: ts,
                prepared_at: null,
                canceled_at: null,
                canceled_by_user_id: null,
                cancel_reason: null,
                weight_gross_grams: null,
                weight_tare_grams: null,
                weight_source: null,
                keg_volume_ml: resolveKegVolume(product.id, d.modifiers, s0.kegTapProducts, s0.modifierOptions),
                combo_parent_item_id: null,
                priced_at: ts,
                half_product_ids: [...d.half_product_ids],
                modifier_option_ids: d.modifiers.map((m) => m.option_id),
              },
              product,
              d.modifiers,
              s0,
            );
            if (!expanded.ok) return expanded;
            newItems.push(...expanded.data);
          }
          const baseOrder = order;
          set((s) => {
            const orderItems = [...s.orderItems, ...newItems];
            const current = newOrder ? baseOrder : s.orders.find((o) => o.id === baseOrder.id)!;
            const recalculated = applyOrderTotals(current, orderItems, s.payments);
            const updatedTable: DiningTable = {
              ...table,
              status: 'OCCUPIED',
              current_order_id: recalculated.id,
              updated_at: ts,
            };
            const kegTaps = applyKegSale(s.kegTaps, s.kegTapProducts, newItems);
            return {
              orderItems,
              kegTaps,
              orders: newOrder ? [...s.orders, recalculated] : s.orders.map((o) => (o.id === recalculated.id ? recalculated : o)),
              tables: s.tables.map((t) => (t.id === table.id ? updatedTable : t)),
              outbox: [
                ...s.outbox,
                ...(newOrder ? [syncEvent('orders', 'INSERT', recalculated)] : [syncEvent('orders', 'UPDATE', recalculated)]),
                ...newItems.map((i) => itemEvent('INSERT', i, s.kegTapProducts)),
                syncEvent('dining_tables', 'UPDATE', updatedTable),
                ...changedTaps(s.kegTaps, kegTaps).map((k) => syncEvent('keg_taps', 'UPDATE', k)),
              ],
            };
          });
          const sectors = Array.from(new Set(newItems.map((i) => i.sector)));
          return { ok: true, data: { count: newItems.length, sectors, items: newItems } };
        },

        qrRequestBill: (tableId) => {
          const table = get().tables.find((t) => t.id === tableId);
          if (!table || !table.current_order_id) return fail('Mesa sem consumo.');
          if (table.status === 'WAITING_BILL') return { ok: true, data: undefined };
          if (table.status !== 'OCCUPIED') return fail('A conta já está sendo fechada.');
          const updated: DiningTable = { ...table, status: 'WAITING_BILL', updated_at: nowISO() };
          set((s) => ({
            tables: s.tables.map((t) => (t.id === tableId ? updated : t)),
            outbox: [...s.outbox, syncEvent('dining_tables', 'UPDATE', updated)],
          }));
          return { ok: true, data: undefined };
        },

        upsertPrinter: (printer) => {
          if (!printer.name.trim()) return fail('Informe o nome da impressora.');
          if (printer.connection === 'NETWORK_TCP' && !/^(\d{1,3}\.){3}\d{1,3}$/.test(printer.ipAddress ?? '')) return fail('IP inválido (ex.: 192.168.1.200).');
          if (printer.connection === 'BLUETOOTH' && !/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(printer.macAddress ?? '')) return fail('MAC inválido (ex.: 66:22:A1:3C:7F:10).');
          const clean: PrinterConfig = { ...printer, name: printer.name.trim(), port: printer.connection === 'NETWORK_TCP' ? printer.port || 9100 : undefined };
          set((s) => ({
            printers: s.printers.some((p) => p.id === clean.id) ? s.printers.map((p) => (p.id === clean.id ? clean : p)) : [...s.printers, clean],
          }));
          return { ok: true, data: clean };
        },
        removePrinter: (printerId) => set((s) => ({ printers: s.printers.filter((p) => p.id !== printerId) })),
        setShowPrintSimulator: (v) => set({ showPrintSimulator: v }),

        // ---------------------------------------------------------------------
        // Fase 5 — Buffet a quilo
        // ---------------------------------------------------------------------
        addWeighedToTray: (orderId, productId, grossGrams, tareGrams, source) => {
          const product = get().products.find((p) => p.id === productId);
          if (!product) return fail('Produto não encontrado.');
          if (!product.sold_by_weight) return fail(`${product.name} não é vendido por peso.`);
          return get().addToTray({
            order_id: orderId,
            product_id: product.id,
            half_product_ids: [],
            quantity: 1,
            unit_price: product.price,
            modifiers: [],
            modifiers_unit_price: 0,
            meat_doneness: null,
            quick_tags: [],
            free_notes: '',
            sector: product.sector,
            weight: { gross_grams: Math.round(grossGrams), tare_grams: Math.round(tareGrams), source },
          });
        },

        // ---------------------------------------------------------------------
        // Fase 5 — Ficha Rápida / Balcão & Eventos
        // ---------------------------------------------------------------------
        createCounterSale: (lines) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          if (!COUNTER_ROLES.includes(user.role)) return fail('Seu perfil não vende no balcão.');
          if (lines.length === 0) return fail('Toque nos produtos para montar a venda.');
          const s0 = get();
          const counter = s0.tables.find((t) => t.kind === 'COUNTER');
          if (!counter) return fail('Balcão não configurado.');
          const ts = nowISO();
          const order: Order = {
            id: uuid(),
            tenant_id: s0.tenant.id,
            table_id: counter.id,
            opened_by_user_id: user.id,
            status: 'PAYING',
            customer_count: 1,
            customer_cpf: null,
            subtotal_items: 0,
            // Balcão / evento não cobra os 10% do garçom.
            charge_service_fee: false,
            service_fee_pct: defaultServiceFeePct(s0),
            service_fee_amount: 0,
            discount_amount: 0,
            total_amount: 0,
            paid_amount: 0,
            remaining_balance: 0,
            nfce_status: 'PENDING',
            nfce_key: null,
            opened_at: ts,
            closed_at: null,
            pickup_number: null,
            pickup_name: null,
            fulfillment_type: null,
          };
          const items: OrderItem[] = [];
          for (const line of lines) {
            const product = s0.products.find((p) => p.id === line.product_id);
            if (!product || !product.available) return fail('Produto indisponível.');
            if (product.sold_by_weight) return fail(`${product.name} é vendido por peso: lance pela balança na comanda.`);
            if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 99) return fail('Quantidade inválida (1 a 99 fichas por item).');
            if ((product.requires_meat_doneness || comboNeedsDoneness(product, line.modifiers, s0)) && !line.meat_doneness) return fail(`Escolha o ponto de ${product.name}.`);
            const groups = s0.productModifierGroups
              .filter((l) => l.product_id === product.id)
              .map((l) => s0.modifierGroups.find((g) => g.id === l.group_id))
              .filter((g): g is ModifierGroup => Boolean(g));
            for (const g of groups) {
              const chosen = line.modifiers.filter((m) => m.group_id === g.id).length;
              const min = g.required ? Math.max(1, g.min_selection) : g.min_selection;
              if (chosen < min || chosen > g.max_selection) return fail(`${product.name}: verifique ${g.name}.`);
            }
            let modsCents = 0;
            for (const m of line.modifiers) {
              const opt = s0.modifierOptions.find((o) => o.id === m.option_id && o.group_id === m.group_id);
              if (!opt) return fail('Adicional inválido.');
              modsCents += toCents(opt.additional_price);
            }
            const mods = fromCentsLocal(modsCents);
            const notes = [...(line.meat_doneness ? [line.meat_doneness] : []), ...line.modifiers.map((m) => `+ ${m.name}`)];
            const expanded = expandComboItem(
              {
                id: uuid(),
                order_id: order.id,
                product_id: product.id,
                waiter_id: user.id,
                quantity: line.quantity,
                // Preço sempre do cadastro (com a regra de horário, como na comanda), nunca do aparelho.
                unit_price: effectivePrice(product, s0.priceSchedules, new Date(ts)),
                modifiers_unit_price: mods,
                total_item_price: computeItemTotal(line.quantity, effectivePrice(product, s0.priceSchedules, new Date(ts)), mods),
                meat_doneness: line.meat_doneness,
                notes: notes.length ? notes.join(' · ') : null,
                sector: product.sector,
                // Fica PENDING até a ficha ser resgatada no balcão (não entra no KDS).
                status: 'PENDING',
                is_paid: false,
                origin: 'SMARTPOS',
                created_at: ts,
                prepared_at: null,
                canceled_at: null,
                canceled_by_user_id: null,
                cancel_reason: null,
                weight_gross_grams: null,
                weight_tare_grams: null,
                weight_source: null,
                keg_volume_ml: resolveKegVolume(product.id, line.modifiers, s0.kegTapProducts, s0.modifierOptions),
                combo_parent_item_id: null,
                priced_at: ts,
                half_product_ids: [],
                modifier_option_ids: line.modifiers.map((m) => m.option_id),
              },
              product,
              line.modifiers,
              s0,
            );
            if (!expanded.ok) return expanded;
            items.push(...expanded.data);
          }
          const recalculated = applyOrderTotals(order, items, []);
          if (!(recalculated.total_amount > 0)) return fail('Venda sem valor.');
          set((s) => {
            const kegTaps = applyKegSale(s.kegTaps, s.kegTapProducts, items);
            return {
              orders: [...s.orders, recalculated],
              orderItems: [...s.orderItems, ...items],
              kegTaps,
              outbox: [
                ...s.outbox,
                syncEvent('orders', 'INSERT', recalculated),
                ...items.map((i) => itemEvent('INSERT', i, s.kegTapProducts)),
                ...changedTaps(s.kegTaps, kegTaps).map((k) => syncEvent('keg_taps', 'UPDATE', k)),
              ],
            };
          });
          return { ok: true, data: recalculated };
        },

        voidCounterSale: (orderId, auth) => voidTechnicalSale(orderId, auth, 'COUNTER'),

        issueEventTickets: (orderId) => {
          const s0 = get();
          const order = s0.orders.find((o) => o.id === orderId);
          if (!order) return fail('Venda não encontrada.');
          const table = s0.tables.find((t) => t.id === order.table_id);
          if (table?.kind !== 'COUNTER') return fail('Fichas só existem na venda de balcão.');
          if (order.status !== 'CLOSED' || toCents(order.remaining_balance) !== 0) return fail('Ficha só é impressa depois da venda paga.');
          const existing = s0.eventTickets.filter((t) => t.order_id === orderId);
          if (existing.length > 0) return { ok: true, data: existing };
          if ((s0.cloudClosedCounterOrderIds ?? []).includes(orderId)) {
            return fail('Esta venda foi paga em outro aparelho: as fichas dela saem lá. Para reimprimir, use o aparelho que recebeu o pagamento.');
          }
          const payment = [...s0.payments].reverse().find((p) => p.order_id === orderId && p.status === 'APPROVED') ?? null;
          const ts = nowISO();
          const used = new Set(s0.eventTickets.map((t) => t.barcode_token));
          const tickets: EventTicket[] = [];
          for (const item of s0.orderItems.filter((i) => i.order_id === orderId && i.status !== 'CANCELED')) {
            const product = s0.products.find((p) => p.id === item.product_id);
            // Combo: sai uma ficha por componente (cada um é retirado na praça dele), não do combo.
            if (product?.is_combo && comboChildrenOf(item.id, s0.orderItems).length > 0) continue;
            const name = product ? `${product.name}${item.notes ? ` (${item.notes.replace(/\+ /g, '')})` : ''}` : 'Item';
            for (let seq = 1; seq <= item.quantity; seq++) {
              let token = generateTicketToken();
              while (used.has(token)) token = generateTicketToken();
              used.add(token);
              tickets.push({
                id: uuid(),
                tenant_id: s0.tenant.id,
                order_id: orderId,
                order_item_id: item.id,
                payment_id: payment?.id ?? null,
                product_id: item.product_id,
                product_name_snapshot: name.slice(0, 120),
                unit_price: round2(item.unit_price + item.modifiers_unit_price),
                ticket_seq: seq,
                barcode_token: token,
                redeemed: false,
                redeemed_at: null,
                redeemed_by_user_id: null,
                voided_at: null,
                voided_reason: null,
                created_at: ts,
              });
            }
          }
          set((s) => ({
            eventTickets: [...s.eventTickets, ...tickets],
            outbox: [...s.outbox, ...tickets.map((t) => syncEvent('event_tickets', 'INSERT', t))],
          }));
          return { ok: true, data: tickets };
        },

        redeemEventTicket: (rawToken) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const token = normalizeTicketToken(rawToken);
          if (!isValidTicketToken(token)) return fail('Código inválido. Confira os 16 caracteres impressos na ficha.');
          const ticket = get().eventTickets.find((t) => t.barcode_token === token);
          if (!ticket) return fail('Ficha não encontrada neste estabelecimento.');
          if (ticket.voided_at) return fail(`Ficha anulada: ${ticket.voided_reason ?? ''}`.trim());
          if (ticket.redeemed) {
            const who = get().staff.find((u) => u.id === ticket.redeemed_by_user_id)?.name ?? '?';
            const when = new Date(ticket.redeemed_at!).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
            return fail(`FICHA JÁ USADA às ${when} (${who}). Não entregue.`);
          }
          const ts = nowISO();
          const redeemed: EventTicket = { ...ticket, redeemed: true, redeemed_at: ts, redeemed_by_user_id: user.id };
          set((s) => {
            const eventTickets = s.eventTickets.map((t) => (t.id === ticket.id ? redeemed : t));
            const open = eventTickets.some((t) => t.order_item_id === ticket.order_item_id && !t.redeemed && !t.voided_at);
            const item = s.orderItems.find((i) => i.id === ticket.order_item_id);
            const delivered: OrderItem | null =
              !open && item && item.status !== 'CANCELED' && item.status !== 'DELIVERED'
                ? { ...item, status: 'DELIVERED', prepared_at: item.prepared_at ?? ts }
                : null;
            return {
              eventTickets,
              orderItems: delivered ? s.orderItems.map((i) => (i.id === delivered.id ? delivered : i)) : s.orderItems,
              outbox: [
                ...s.outbox,
                syncEvent('event_tickets', 'UPDATE', redeemed),
                ...(delivered ? [itemEvent('UPDATE', delivered, s.kegTapProducts)] : []),
              ],
            };
          });
          return { ok: true, data: redeemed };
        },

        // ---------------------------------------------------------------------
        // Totem de autoatendimento / pedido no caixa
        // ---------------------------------------------------------------------
        createPickupOrder: (input) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          if (!PICKUP_ROLES.includes(user.role)) return fail('Seu perfil não lança pedido com senha.');
          if (input.lines.length === 0) return fail('Escolha pelo menos um item.');
          if (input.fulfillment !== 'DINE_IN' && input.fulfillment !== 'TAKEOUT' && input.fulfillment !== 'DELIVERY') return fail('Escolha comer aqui, para levar ou entrega.');
          if (input.fulfillment === 'DELIVERY' && (!input.delivery || !COUNTER_ROLES.includes(user.role))) return fail('Entrega própria é lançada no caixa, com o endereço.');
          const s0 = get();
          const kiosk = s0.tables.find((t) => t.kind === 'KIOSK');
          if (!kiosk) return fail('Totem não configurado.');
          const ts = nowISO();
          const order: Order = {
            id: uuid(),
            tenant_id: s0.tenant.id,
            table_id: kiosk.id,
            opened_by_user_id: user.id,
            // Nasce aguardando pagamento: só vai para a cozinha depois de pago.
            status: 'PAYING',
            customer_count: 1,
            customer_cpf: null,
            subtotal_items: 0,
            // Autoatendimento e retirada no balcão não cobram os 10% do garçom.
            charge_service_fee: false,
            service_fee_pct: defaultServiceFeePct(s0),
            service_fee_amount: 0,
            discount_amount: 0,
            total_amount: 0,
            paid_amount: 0,
            remaining_balance: 0,
            nfce_status: 'PENDING',
            nfce_key: null,
            opened_at: ts,
            closed_at: null,
            pickup_number: nextPickupNumber(s0.orders.filter((o) => o.table_id === kiosk.id), new Date(ts)),
            pickup_name: sanitizePickupName(input.customerName),
            fulfillment_type: input.fulfillment,
          };
          const items: OrderItem[] = [];
          for (const d of input.lines) {
            const product = s0.products.find((p) => p.id === d.product_id);
            if (!product || !product.active || !product.available) return fail('Produto indisponível.');
            if (product.sold_by_weight) return fail(`${product.name} é pesado no buffet: peça no balcão.`);
            if (!Number.isInteger(d.quantity) || d.quantity < 1 || d.quantity > 99) return fail('Quantidade inválida (1 a 99).');
            if ((product.requires_meat_doneness || comboNeedsDoneness(product, d.modifiers, s0)) && !d.meat_doneness) return fail(`Escolha o ponto de ${product.name}.`);
            const groups = s0.productModifierGroups
              .filter((l) => l.product_id === product.id)
              .map((l) => s0.modifierGroups.find((g) => g.id === l.group_id))
              .filter((g): g is ModifierGroup => Boolean(g));
            for (const g of groups) {
              const chosen = d.modifiers.filter((m) => m.group_id === g.id).length;
              const min = g.required ? Math.max(1, g.min_selection) : g.min_selection;
              if (chosen < min || chosen > g.max_selection) return fail(`${product.name}: verifique ${g.name}.`);
            }
            let modsCents = 0;
            for (const m of d.modifiers) {
              const opt = s0.modifierOptions.find((o) => o.id === m.option_id && o.group_id === m.group_id);
              if (!opt) return fail('Adicional inválido.');
              if (!groups.some((g) => g.id === opt.group_id)) return fail('Adicional não pertence ao produto.');
              modsCents += toCents(opt.additional_price);
            }
            // Sabor do meio a meio precisa ser outro produto da mesma categoria.
            const halves = d.half_product_ids.map((id) => s0.products.find((p) => p.id === id));
            if (halves.some((h) => !h || h.id === product.id || h.category_id !== product.category_id)) {
              return fail('Sabor do meio a meio inválido.');
            }
            // Preço sempre do cadastro (com regra de horário), nunca do aparelho.
            const base = basePriceFor(product, d.half_product_ids);
            if (!base.ok) return base;
            const unitPrice = base.data;
            const mods = fromCentsLocal(modsCents);
            const halfNote = halves.length ? `1/2 ${product.name} + ${halves.map((h) => `1/2 ${h!.name}`).join(' + ')}` : null;
            const noteParts = [
              ...(halfNote ? [halfNote] : []),
              ...d.modifiers.map((m) => `+ ${m.name}`),
              ...d.quick_tags,
              ...(d.free_notes.trim() ? [d.free_notes.trim().slice(0, 140)] : []),
            ];
            const expanded = expandComboItem(
              {
                id: uuid(),
                order_id: order.id,
                product_id: product.id,
                waiter_id: user.id,
                quantity: d.quantity,
                unit_price: unitPrice,
                modifiers_unit_price: mods,
                total_item_price: computeItemTotal(d.quantity, unitPrice, mods),
                meat_doneness: d.meat_doneness,
                notes: noteParts.length ? noteParts.join(' · ') : null,
                sector: product.sector,
                // PENDING, mas o KDS só mostra depois que a conta fecha (pago).
                status: 'PENDING',
                is_paid: false,
                origin: user.role === 'KIOSK' ? 'KIOSK' : 'WAITER',
                created_at: ts,
                prepared_at: null,
                canceled_at: null,
                canceled_by_user_id: null,
                cancel_reason: null,
                weight_gross_grams: null,
                weight_tare_grams: null,
                weight_source: null,
                keg_volume_ml: resolveKegVolume(product.id, d.modifiers, s0.kegTapProducts, s0.modifierOptions),
                combo_parent_item_id: null,
                priced_at: ts,
                half_product_ids: [...d.half_product_ids],
                modifier_option_ids: d.modifiers.map((m) => m.option_id),
              },
              product,
              d.modifiers,
              s0,
            );
            if (!expanded.ok) return expanded;
            items.push(...expanded.data);
          }
          // Entrega própria: a taxa do bairro entra como item da conta (produto técnico,
          // fora do cardápio e da cozinha) e a entrega nasce em preparo.
          let delivery: OwnDelivery | null = null;
          let feeCatalog: { category: Category | null; product: Product | null } = { category: null, product: null };
          if (input.fulfillment === 'DELIVERY') {
            const d = input.delivery!;
            const zone = s0.deliveryZones.find((z) => z.id === d.zoneId && z.active);
            const itemsTotal = applyOrderTotals(order, items, []).total_amount;
            const err = validateDeliveryInput(d, s0.deliveryZones, round2(itemsTotal + (zone?.fee ?? 0)));
            if (err || !zone) return fail(err ?? 'Escolha o bairro da entrega.');
            if (zone.fee > 0) {
              feeCatalog = ensureDeliveryFeeProduct(s0);
              const feeProduct = feeCatalog.product ?? s0.products.find((p) => p.code === DELIVERY_FEE_CODE)!;
              items.push({
                id: uuid(),
                order_id: order.id,
                product_id: feeProduct.id,
                waiter_id: user.id,
                quantity: 1,
                unit_price: zone.fee,
                modifiers_unit_price: 0,
                total_item_price: zone.fee,
                meat_doneness: null,
                notes: `Entrega: ${zone.name}`,
                sector: 'NONE',
                // Taxa não vai para a cozinha.
                status: 'DELIVERED',
                is_paid: false,
                origin: 'WAITER',
                created_at: ts,
                prepared_at: ts,
                canceled_at: null,
                canceled_by_user_id: null,
                cancel_reason: null,
                weight_gross_grams: null,
                weight_tare_grams: null,
                weight_source: null,
                keg_volume_ml: null,
                combo_parent_item_id: null,
                priced_at: ts,
                half_product_ids: [],
                modifier_option_ids: [],
              });
            }
            delivery = {
              id: uuid(),
              tenant_id: s0.tenant.id,
              order_id: order.id,
              customer_name: d.customerName.trim().slice(0, 60),
              customer_phone: normalizePhone(d.phone)!,
              address: d.address.trim().slice(0, 160),
              reference: d.reference.trim().slice(0, 120) || null,
              zone_id: zone.id,
              zone_name: zone.name,
              delivery_fee: zone.fee,
              pay_on_delivery: d.payOnDelivery,
              change_for: d.payOnDelivery && d.changeFor !== null ? round2(d.changeFor) : null,
              status: 'PREPARING',
              courier_id: null,
              courier_fee: null,
              out_at: null,
              delivered_at: null,
              settlement_id: null,
              created_at: ts,
            };
            if (!order.pickup_name) order.pickup_name = sanitizePickupName(delivery.customer_name);
          }
          const recalculated = applyOrderTotals(order, items, []);
          if (!(recalculated.total_amount > 0)) return fail('Pedido sem valor.');
          set((s) => {
            const kegTaps = applyKegSale(s.kegTaps, s.kegTapProducts, items);
            return {
              orders: [...s.orders, recalculated],
              orderItems: [...s.orderItems, ...items],
              categories: feeCatalog.category ? [...s.categories, feeCatalog.category] : s.categories,
              products: feeCatalog.product ? [...s.products, feeCatalog.product] : s.products,
              ownDeliveries: delivery ? [delivery, ...s.ownDeliveries] : s.ownDeliveries,
              kegTaps,
              outbox: [
                ...s.outbox,
                ...(feeCatalog.category ? [syncEvent('categories', 'INSERT', feeCatalog.category)] : []),
                ...(feeCatalog.product ? [syncEvent('products', 'INSERT', feeCatalog.product)] : []),
                syncEvent('orders', 'INSERT', recalculated),
                // A entrega sobe antes dos itens: o banco confere o preço da taxa pela entrega (schema_entrega.sql).
                ...(delivery ? [syncEvent('own_deliveries', 'INSERT', delivery)] : []),
                ...items.map((i) => itemEvent('INSERT', i, s.kegTapProducts)),
                ...changedTaps(s.kegTaps, kegTaps).map((k) => syncEvent('keg_taps', 'UPDATE', k)),
              ],
            };
          });
          return { ok: true, data: recalculated };
        },

        voidPickupOrder: (orderId, auth) => {
          // Cobrança incerta pode ter sido aprovada: cancelar agora sumiria com um pedido pago.
          if (getReviewHold(orderId)) {
            return fail('Há uma cobrança sem confirmação nesta senha. Confira o extrato da maquininha antes de cancelar.');
          }
          const voided = voidTechnicalSale(orderId, auth, 'KIOSK');
          if (voided.ok) cancelDeliveryOf(orderId);
          return voided;
        },

        exitKioskMode: (auth) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          if (user.role !== 'KIOSK') return fail('Este aparelho não está em modo totem.');
          if (get().pendingCharges.some((c) => c.user_id === user.id && Date.now() - c.started_at < PENDING_CHARGE_TTL_MS)) {
            return fail('Há uma cobrança em andamento na maquininha. Aguarde a resposta antes de sair.');
          }
          const authRes = authorizeManager(auth, { orderId: null, action: 'KIOSK_EXIT' });
          if (!authRes.ok) return authRes;
          const log = buildAudit({
            order_id: null,
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            action_type: 'KIOSK_EXIT',
            amount_impact: 0,
            reason: auth.reason.trim(),
            metadata: { device_user: user.name, manager_name: authRes.data.name },
          });
          const exitLog: AuditLog = { ...log, whatsapp_alert_sent: false };
          set((s) => ({
            currentUserId: null,
            auditLogs: [exitLog, ...s.auditLogs],
            outbox: [...s.outbox, managerAuthEvent(exitLog, auth.managerPin)],
          }));
          return { ok: true, data: undefined };
        },

        // ---------------------------------------------------------------------
        // Fase 5 — Barris de chopp
        // ---------------------------------------------------------------------
        registerKegWaste: (tapId, ml, reason) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          if (!BAR_ROLES.includes(user.role)) return fail('Só o bar, o caixa ou a gerência registram desperdício.');
          const tap = get().kegTaps.find((t) => t.id === tapId);
          if (!tap || !tap.active) return fail('Torneira não encontrada.');
          const value = Math.round(ml);
          if (!(value > 0) || value > tap.total_capacity_ml) return fail('Volume inválido.');
          if (reason.trim().length < MIN_REASON_LENGTH) return fail(`Informe o motivo (mínimo ${MIN_REASON_LENGTH} caracteres).`);
          const updated = withRemaining({ ...tap, wasted_foam_ml: tap.wasted_foam_ml + value });
          set((s) => ({
            kegTaps: s.kegTaps.map((t) => (t.id === tapId ? updated : t)),
            outbox: [...s.outbox, syncEvent('keg_taps', 'UPDATE', updated)],
          }));
          return { ok: true, data: updated };
        },

        recordKegReading: (tapId, remainingMl) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          if (!BAR_ROLES.includes(user.role)) return fail('Só o bar, o caixa ou a gerência registram a leitura.');
          const tap = get().kegTaps.find((t) => t.id === tapId);
          if (!tap || !tap.active) return fail('Torneira não encontrada.');
          const value = Math.round(remainingMl);
          if (!Number.isFinite(value) || value < 0 || value > tap.total_capacity_ml) return fail(`Leitura deve estar entre 0 e ${tap.total_capacity_ml / 1000} L.`);
          const updated = withRemaining({ ...tap, measured_remaining_ml: value, measured_at: nowISO() });
          set((s) => ({
            kegTaps: s.kegTaps.map((t) => (t.id === tapId ? updated : t)),
            outbox: [...s.outbox, syncEvent('keg_taps', 'UPDATE', updated)],
          }));
          return { ok: true, data: updated };
        },

        tapNewKeg: (tapId, keg, auth) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const tap = get().kegTaps.find((t) => t.id === tapId);
          if (!tap) return fail('Torneira não encontrada.');
          const beer = keg.beer_name.trim();
          if (beer.length < 3) return fail('Informe o chopp do barril novo.');
          const capacity = Math.round(keg.total_capacity_ml);
          if (!(capacity >= 5000 && capacity <= 100000)) return fail('Capacidade entre 5 L e 100 L.');
          const cost = round2(keg.keg_cost);
          if (!(cost >= 0)) return fail('Custo inválido.');
          const authRes = authorizeManager(auth, { orderId: null, action: 'KEG_CHANGED' });
          if (!authRes.ok) return authRes;
          const ts = nowISO();
          const history: KegHistory = {
            id: uuid(),
            tenant_id: tap.tenant_id,
            tap_id: tap.id,
            tap_number: tap.tap_number,
            beer_name: tap.beer_name,
            total_capacity_ml: tap.total_capacity_ml,
            billed_volume_ml: tap.billed_volume_ml,
            wasted_foam_ml: tap.wasted_foam_ml,
            measured_remaining_ml: tap.measured_remaining_ml,
            keg_cost: tap.keg_cost,
            tapped_at: tap.tapped_at,
            kicked_at: ts,
            kicked_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
          };
          const log = buildAudit({
            order_id: null,
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            action_type: 'KEG_CHANGED',
            amount_impact: 0,
            reason: auth.reason.trim(),
            metadata: {
              tap_number: tap.tap_number,
              beer_before: tap.beer_name,
              beer_after: beer,
              billed_ml: tap.billed_volume_ml,
              wasted_ml: tap.wasted_foam_ml,
              measured_remaining_ml: tap.measured_remaining_ml,
              manager_name: authRes.data.name,
            },
          });
          const updated = withRemaining({
            ...tap,
            beer_name: beer,
            total_capacity_ml: capacity,
            keg_cost: cost,
            billed_volume_ml: 0,
            wasted_foam_ml: 0,
            measured_remaining_ml: null,
            measured_at: null,
            active: true,
            tapped_at: ts,
          });
          set((s) => ({
            kegTaps: s.kegTaps.map((t) => (t.id === tapId ? updated : t)),
            kegHistory: [history, ...s.kegHistory],
            auditLogs: [{ ...log, whatsapp_alert_sent: false }, ...s.auditLogs],
            // A troca sobe inteira por tchefood_change_keg (histórico + audit_log + barril
            // novo), com o PIN para o servidor conferir. O UPDATE da torneira vem depois
            // e fica segurado se a troca for recusada (recordKeys).
            outbox: [
              ...s.outbox,
              {
                ...syncEvent('keg_history', 'INSERT', history),
                manager_pin: auth.managerPin,
                keg_change: { audit_id: log.id, beer_name: beer, total_capacity_ml: capacity, keg_cost: cost, reason: auth.reason.trim() },
              },
              syncEvent('keg_taps', 'UPDATE', updated),
            ],
          }));
          return { ok: true, data: updated };
        },

        // ---------------------------------------------------------------------
        // Fase 5 — CRM de cashback
        // ---------------------------------------------------------------------
        earnCashback: (orderId, input) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const order = get().orders.find((o) => o.id === orderId);
          if (!order) return fail('Conta não encontrada.');
          if (order.status !== 'CLOSED') return fail('O cashback é creditado depois da conta paga.');
          if (get().cashbackLedger.some((e) => e.order_id === orderId && e.entry_type === 'EARN')) {
            return fail('Esta conta já gerou cashback.');
          }
          const phone = normalizeWhatsapp(input.phone);
          if (!phone) return fail('WhatsApp inválido. Use DDD + número, ex.: (55) 99999-1234.');
          const cpf = input.cpf ? input.cpf.replace(/\D/g, '') : null;
          if (cpf && cpf.length !== 11) return fail('CPF deve ter 11 dígitos.');
          if (!input.optIn) return fail('Peça a autorização do cliente para receber mensagens no WhatsApp (LGPD).');
          const amount = cashbackEarnAmount(order);
          if (!(amount > 0)) return fail('Conta sem valor para gerar cashback.');
          const now = new Date();
          const ts = now.toISOString();
          const tenantId = get().tenant.id;
          const existing = get().loyaltyCustomers.find((c) => c.phone_whatsapp === phone);
          const validity = cashbackValidity(now);
          const entry: CashbackLedgerEntry = {
            id: uuid(),
            tenant_id: tenantId,
            customer_id: existing?.id ?? uuid(),
            order_id: orderId,
            entry_type: 'EARN',
            amount,
            remaining_amount: amount,
            base_amount: cashbackBase(order),
            pct: CASHBACK_PCT,
            valid_from: validity.valid_from,
            expires_at: validity.expires_at,
            created_by_user_id: user.id,
            created_at: ts,
          };
          const ledger = [...get().cashbackLedger, entry];
          const customer: LoyaltyCustomer = {
            id: entry.customer_id,
            tenant_id: tenantId,
            name: input.name?.trim() || existing?.name || null,
            phone_whatsapp: phone,
            cpf: cpf ?? existing?.cpf ?? null,
            whatsapp_opt_in: true,
            opt_in_at: existing?.whatsapp_opt_in ? existing.opt_in_at : ts,
            cashback_balance: balanceCashback(ledger, entry.customer_id, now),
            total_spent: round2((existing?.total_spent ?? 0) + order.total_amount),
            visits_count: (existing?.visits_count ?? 0) + 1,
            last_visit_at: ts,
            created_at: existing?.created_at ?? ts,
          };
          set((s) => ({
            cashbackLedger: [...s.cashbackLedger, entry],
            loyaltyCustomers: existing ? s.loyaltyCustomers.map((c) => (c.id === customer.id ? customer : c)) : [...s.loyaltyCustomers, customer],
            outbox: [
              ...s.outbox,
              syncEvent('loyalty_customers', existing ? 'UPDATE' : 'INSERT', customer),
              syncEvent('cashback_ledger', 'INSERT', entry),
            ],
          }));
          return { ok: true, data: { customer, entry, balance: customer.cashback_balance } };
        },

        redeemCashback: (orderId, rawPhone) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const res = findEditableOrder(orderId);
          if (!res.ok) return res;
          const order = res.data;
          if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
          // O mesmo bloqueio da cobrança (desconto da nuvem, cashback recusado, evento recusado ou
          // segurado atrás de um recusado, conta deixada de lado na leitura): o cashback abate a
          // conta e consome o saldo do cliente, e esta conta pode já ter sido encerrada e paga em
          // outro aparelho (auditoria interna, rodada 8 do PR #54).
          const block = chargeBlock(orderId);
          if (block) return fail(block);
          const now = new Date();
          if (!isCashbackDay(now)) return fail(`Cashback só pode ser usado de ${CASHBACK_DAYS_LABEL}.`);
          if (get().cashbackLedger.some((e) => e.order_id === orderId && e.entry_type === 'REDEEM')) return fail('Esta conta já usou cashback.');
          const phone = normalizeWhatsapp(rawPhone);
          if (!phone) return fail('WhatsApp inválido.');
          const customer = get().loyaltyCustomers.find((c) => c.phone_whatsapp === phone);
          if (!customer) return fail('Cliente não cadastrado no programa de cashback.');
          const available = availableCashback(get().cashbackLedger, customer.id, now);
          if (!(available > 0)) return fail('Sem cashback liberado para hoje (o crédito vale a partir do dia seguinte à visita).');
          const amount = cashbackUsable(available, order);
          if (!(amount > 0)) return fail('Conta sem saldo para abater.');
          const reservedCashback = reservationBlock(applyOrderTotals({ ...order, discount_amount: round2(order.discount_amount + amount) }, get().orderItems, get().payments));
          if (reservedCashback) return fail(reservedCashback);
          const ts = now.toISOString();
          const entry: CashbackLedgerEntry = {
            id: uuid(),
            tenant_id: order.tenant_id,
            customer_id: customer.id,
            order_id: orderId,
            entry_type: 'REDEEM',
            amount,
            remaining_amount: 0,
            base_amount: null,
            pct: null,
            valid_from: null,
            expires_at: null,
            created_by_user_id: user.id,
            created_at: ts,
          };
          let ledger: CashbackLedgerEntry[];
          try {
            // De onde saiu o resgate: o estorno de um cancelamento vence junto com o crédito.
            entry.redeem_sources = cashbackFifoSources(get().cashbackLedger, customer.id, amount, now);
            ledger = [...consumeCashbackFifo(get().cashbackLedger, customer.id, amount, now), entry];
          } catch (e) {
            return fail((e as Error).message);
          }
          const updatedCustomer: LoyaltyCustomer = { ...customer, cashback_balance: balanceCashback(ledger, customer.id, now) };
          // P1-02 da rodada 5 do GPT: crédito que é estorno de outra comanda (cancelamento ou
          // retirada dos 10% feitos aqui): o resgate só sobe depois do evento que faz o banco
          // gravar aquele estorno. Se ele for recusado, o estorno não existe na nuvem.
          const refundDeps = refundDependencies(get().cashbackLedger, entry.redeem_sources ?? [], orderId, get().outbox);
          const log: AuditLog = {
            ...buildAudit({
              order_id: orderId,
              performed_by_user_id: user.id,
              authorized_by_manager_id: null,
              action_type: 'CASHBACK_REDEEMED',
              amount_impact: -amount,
              reason: 'Cashback de fidelidade resgatado',
              // discount_before/discount_after: o banco só aceita o aumento do desconto da
              // comanda que bate com este resgate (mesma regra do DISCOUNT_APPLIED).
              metadata: {
                table: tableLabel(order.table_id),
                customer_id: customer.id,
                phone,
                amount,
                discount_before: order.discount_amount,
                discount_after: round2(order.discount_amount + amount),
              },
            }),
            whatsapp_alert_sent: false,
          };
          set((s) => {
            const current = s.orders.find((o) => o.id === orderId)!;
            const recalculated = applyOrderTotals({ ...current, discount_amount: round2(current.discount_amount + amount) }, s.orderItems, s.payments);
            const patch = commitAdjustment(s, recalculated, s.orderItems, [], log, null);
            // O resgate sobe por tchefood_register_cashback_redeem, que confere a regra no
            // banco, baixa os créditos e grava o audit_log e o desconto da comanda. Por isso
            // o audit_log e a baixa dos créditos não sobem sozinhos, e o resgate vai antes da
            // atualização da comanda (que então já encontra o desconto gravado).
            const [, ...orderEvents] = patch.outbox!.slice(s.outbox.length);
            return {
              ...patch,
              auditLogs: patch.auditLogs,
              cashbackLedger: ledger,
              loyaltyCustomers: s.loyaltyCustomers.map((c) => (c.id === customer.id ? updatedCustomer : c)),
              outbox: [
                ...s.outbox,
                {
                  ...syncEvent('cashback_ledger', 'INSERT', entry),
                  depends_on_order_id: orderId,
                  ...(refundDeps.length ? { depends_on_event_ids: refundDeps } : {}),
                  cashback_redeem: { audit_id: log.id },
                },
                ...orderEvents,
                { ...syncEvent('loyalty_customers', 'UPDATE', updatedCustomer), depends_on_order_id: orderId },
              ],
            };
          });
          return { ok: true, data: { amount, customer: updatedCustomer } };
        },

        setSoundEnabled: (enabled) => set({ soundEnabled: enabled }),
        setHalfAndHalfPricing: (rule) => {
          // Regra da loja: sobe para a nuvem, que confere o preço do item com ela.
          const tenant: Tenant = { ...get().tenant, half_and_half_pricing: rule };
          set((s) => ({ tenant, outbox: [...s.outbox, syncEvent('tenants', 'UPDATE', tenant)] }));
        },

        // ---------------------------------------------------------------------
        // Etapa 0 — cadastros
        // ---------------------------------------------------------------------
        saveCategory: (draft) => {
          const perm = requirePermission('MENU_MANAGE');
          if (!perm.ok) return perm;
          const state = get();
          const existing = draft.id ? state.categories.find((c) => c.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Categoria não encontrada.');
          const row: Category = {
            id: existing?.id ?? uuid(),
            tenant_id: state.tenant.id,
            name: draft.name.trim(),
            sort_order: Math.floor(draft.sort_order),
            icon_name: draft.icon_name?.trim() || null,
            active: draft.active,
          };
          const check = validateCategory(row, state.categories);
          if (!check.ok) return check;
          if (existing && existing.active && !row.active) {
            const live = state.products.filter((p) => p.category_id === row.id && p.active);
            if (live.length > 0) return fail(`Desative ou mova os ${live.length} produto(s) de ${existing.name} antes.`);
          }
          set((s) => ({
            categories: existing ? s.categories.map((c) => (c.id === row.id ? row : c)) : [...s.categories, row],
            outbox: [...s.outbox, syncEvent('categories', existing ? 'UPDATE' : 'INSERT', row)],
          }));
          return { ok: true, data: row };
        },

        saveProduct: (draft) => {
          const perm = requirePermission('MENU_MANAGE');
          if (!perm.ok) return perm;
          const user = perm.data;
          const state = get();
          const existing = draft.id ? state.products.find((p) => p.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Produto não encontrado.');
          const row: Product = {
            id: existing?.id ?? uuid(),
            tenant_id: state.tenant.id,
            category_id: draft.category_id,
            code: draft.code.trim(),
            name: draft.name.trim(),
            description: draft.description?.trim() || null,
            price: round2(draft.price),
            sold_by_weight: draft.sold_by_weight ?? existing?.sold_by_weight ?? false,
            is_combo: draft.is_combo ?? existing?.is_combo ?? false,
            tare_weight_grams: draft.tare_weight_grams ?? existing?.tare_weight_grams ?? 0,
            cost_price: draft.cost_price ?? existing?.cost_price ?? 0,
            // Estoque só muda por movimento (compra/venda), nunca pelo cadastro.
            stock_quantity: existing?.stock_quantity ?? 0,
            barcode: draft.barcode ?? existing?.barcode ?? null,
            sector: draft.sector,
            available: draft.available,
            active: draft.active,
            requires_meat_doneness: draft.requires_meat_doneness,
            allows_half_and_half: draft.allows_half_and_half,
            ncm: draft.ncm.trim(),
            cfop: draft.cfop.trim(),
            csosn_cst: draft.csosn_cst.trim(),
            unit: draft.unit.trim().toUpperCase(),
            created_at: existing?.created_at ?? nowISO(),
            photo_path: draft.photo_path !== undefined ? draft.photo_path : existing?.photo_path ?? null,
            photo_revision: existing?.photo_revision ?? 0,
            photo_change: existing?.photo_change ?? null,
            photo_pending: existing?.photo_pending ?? null,
          };
          const check = validateProduct(row, state.products, state.categories);
          if (!check.ok) return check;
          const photo = row.photo_path ?? null;
          const photoBefore = existing?.photo_path ?? null;
          if (photo !== photoBefore) {
            if (!isNewPhotoRef(photo)) return fail('Foto inválida. Escolha a foto de novo.');
            if (existing && hasPhotoConflict(existing)) return fail('Outro aparelho também mudou a foto deste produto. Escolha qual fica, na lista de produtos, antes de trocar de novo.');
            // Conferida aqui, no mesmo passo que grava: entre a pessoa ver a foto e o cadastro sair, a leitura da nuvem pode
            // ter trazido a de outro aparelho, e a troca daqui viraria "por cima dela" sem ninguém ter visto.
            if (existing && draft.photo_seen !== photoSeenOf(existing)) return fail('A foto deste produto mudou antes de salvar. Confira a foto de agora e salve de novo.');
            // A foto não vai na fila com o cadastro: fica pendente sobre a que a nuvem tinha, até sendProductPhoto.
            const base = existing?.photo_pending ? existing.photo_pending.base : photoBefore;
            // A que sai daqui pode já ter chegado à nuvem com a resposta perdida: sem guardar isso, remover a foto
            // pareceria "voltar ao que era", nada subiria e a leitura da nuvem traria a foto de volta.
            const mine = existing?.photo_pending && cloudLinkedStore(state)
              ? [...(existing.photo_pending.mine ?? []), existing.photo_pending.id]
              : undefined;
            row.photo_pending = mine ? { id: uuid(), base, mine } : photo === base ? null : { id: uuid(), base };
          }
          // Mudança de preço não mexe em item já lançado (OrderItem guarda unit_price) e fica auditada.
          const priceChanged = existing && toCents(existing.price) !== toCents(row.price);
          const log = priceChanged
            ? catalogAudit({
                performed_by_user_id: user.id,
                authorized_by_manager_id: null,
                action_type: 'PRODUCT_PRICE_CHANGED',
                reason: `Preço de ${row.code} ${row.name} alterado no cadastro.`,
                metadata: { product_id: row.id, product_code: row.code, price_before: existing.price, price_after: row.price, user_name: user.name },
              })
            : null;
          set((s) => ({
            products: existing ? s.products.map((p) => (p.id === row.id ? row : p)) : [...s.products, row],
            auditLogs: log ? [log, ...s.auditLogs] : s.auditLogs,
            outbox: [
              ...s.outbox,
              syncEvent('products', existing ? 'UPDATE' : 'INSERT', row),
              ...(log ? [syncEvent('audit_logs', 'INSERT', log)] : []),
            ],
          }));
          return { ok: true, data: row };
        },

        setProductAvailable: (productId, available) => {
          const perm = requirePermission('MENU_AVAILABILITY');
          if (!perm.ok) return perm;
          const product = get().products.find((p) => p.id === productId);
          if (!product || !product.active) return fail('Produto não encontrado.');
          if (product.available === available) return { ok: true, data: product };
          const row: Product = { ...product, available };
          set((s) => ({
            products: s.products.map((p) => (p.id === productId ? row : p)),
            outbox: [...s.outbox, syncEvent('products', 'UPDATE', row)],
          }));
          return { ok: true, data: row };
        },

        applyCloudPhoto: (productId, cloud) => {
          set((s) => ({ products: s.products.map((p) => (p.id === productId ? { ...p, ...reconcilePhoto(p, cloud) } : p)) }));
        },

        resolvePhotoConflict: (productId, keep) => {
          const perm = requirePermission('MENU_MANAGE');
          if (!perm.ok) return perm;
          const product = get().products.find((p) => p.id === productId);
          const cloud = product?.photo_pending?.cloud;
          if (!product || !cloud) return fail('A escolha da foto deste produto já foi feita.');
          const row: Product = keep === 'cloud'
            ? { ...product, ...cloud, photo_pending: null }
            : { ...product, ...cloud, photo_path: product.photo_path, photo_pending: { id: uuid(), base: cloud.photo_path } };
          set((s) => ({ products: s.products.map((p) => (p.id === productId ? row : p)) }));
          return { ok: true, data: row };
        },

        saveModifierGroup: (draft) => {
          const perm = requirePermission('MENU_MANAGE');
          if (!perm.ok) return perm;
          const state = get();
          const existing = draft.id ? state.modifierGroups.find((g) => g.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Grupo não encontrado.');
          const row: ModifierGroup = {
            id: existing?.id ?? uuid(),
            tenant_id: state.tenant.id,
            name: draft.name.trim(),
            min_selection: draft.min_selection,
            max_selection: draft.max_selection,
            required: draft.required,
          };
          const check = validateModifierGroup(row);
          if (!check.ok) return check;
          const optionCount = state.modifierOptions.filter((o) => o.group_id === row.id).length;
          if (existing && optionCount > 0 && Math.max(1, row.min_selection) > optionCount && row.required) {
            return fail(`O grupo tem ${optionCount} opção(ões); o mínimo não pode ser maior.`);
          }
          set((s) => ({
            modifierGroups: existing ? s.modifierGroups.map((g) => (g.id === row.id ? row : g)) : [...s.modifierGroups, row],
            outbox: [...s.outbox, syncEvent('modifier_groups', existing ? 'UPDATE' : 'INSERT', row)],
          }));
          return { ok: true, data: row };
        },

        saveModifierOption: (draft) => {
          const perm = requirePermission('MENU_MANAGE');
          if (!perm.ok) return perm;
          const state = get();
          const existing = draft.id ? state.modifierOptions.find((o) => o.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Adicional não encontrado.');
          const row: ModifierOption = {
            id: existing?.id ?? uuid(),
            group_id: existing?.group_id ?? draft.group_id,
            name: draft.name.trim(),
            additional_price: round2(draft.additional_price),
            volume_ml: existing?.volume_ml ?? null,
            component_product_id: draft.component_product_id !== undefined ? draft.component_product_id : existing?.component_product_id ?? null,
            component_quantity: draft.component_quantity ?? existing?.component_quantity ?? 1,
          };
          const check = validateModifierOption(row, state.modifierGroups, state.modifierOptions, state.products);
          if (!check.ok) return check;
          set((s) => ({
            modifierOptions: existing ? s.modifierOptions.map((o) => (o.id === row.id ? row : o)) : [...s.modifierOptions, row],
            outbox: [...s.outbox, syncEvent('modifier_options', existing ? 'UPDATE' : 'INSERT', row)],
          }));
          return { ok: true, data: row };
        },

        removeModifierOption: (optionId) => {
          const perm = requirePermission('MENU_MANAGE');
          if (!perm.ok) return perm;
          const state = get();
          const option = state.modifierOptions.find((o) => o.id === optionId);
          if (!option) return fail('Adicional não encontrado.');
          const group = state.modifierGroups.find((g) => g.id === option.group_id);
          const remaining = state.modifierOptions.filter((o) => o.group_id === option.group_id && o.id !== optionId).length;
          if (group?.required && remaining < Math.max(1, group.min_selection)) {
            return fail(`${group.name} é obrigatório e ficaria sem opções suficientes.`);
          }
          // Item já lançado guarda o nome do adicional no texto; apagar a opção não muda conta nenhuma.
          set((s) => ({
            modifierOptions: s.modifierOptions.filter((o) => o.id !== optionId),
            outbox: [...s.outbox, { ...syncEvent('modifier_options', 'DELETE', option) }],
          }));
          return { ok: true, data: undefined };
        },

        setProductModifierGroups: (productId, groupIds) => {
          const perm = requirePermission('MENU_MANAGE');
          if (!perm.ok) return perm;
          const state = get();
          if (!state.products.some((p) => p.id === productId)) return fail('Produto não encontrado.');
          const unique = Array.from(new Set(groupIds));
          if (unique.some((gid) => !state.modifierGroups.some((g) => g.id === gid))) return fail('Grupo de adicionais não encontrado.');
          const before = state.productModifierGroups.filter((l) => l.product_id === productId);
          const after: ProductModifierGroup[] = unique.map((group_id, i) => ({ product_id: productId, group_id, sort_order: i + 1 }));
          const removed = before.filter((b) => !after.some((a) => a.group_id === b.group_id));
          const upserted = after.filter((a) => {
            const b = before.find((x) => x.group_id === a.group_id);
            return !b || b.sort_order !== a.sort_order;
          });
          set((s) => ({
            productModifierGroups: [...s.productModifierGroups.filter((l) => l.product_id !== productId), ...after],
            outbox: [...s.outbox, ...removed.map((l) => linkEvent('DELETE', l)), ...upserted.map((l) => linkEvent('INSERT', l))],
          }));
          return { ok: true, data: undefined };
        },

        savePriceSchedule: (draft) => {
          const perm = requirePermission('MENU_MANAGE');
          if (!perm.ok) return perm;
          const state = get();
          const existing = draft.id ? state.priceSchedules.find((x) => x.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Regra de preço não encontrada.');
          const row: PriceSchedule = {
            id: existing?.id ?? uuid(),
            tenant_id: state.tenant.id,
            product_id: existing?.product_id ?? draft.product_id,
            name: draft.name.trim(),
            weekdays: Array.from(new Set(draft.weekdays)).sort((a, b) => a - b),
            start_time: draft.start_time,
            end_time: draft.end_time,
            price: round2(draft.price),
            active: draft.active,
            created_at: existing?.created_at ?? nowISO(),
          };
          const check = validatePriceSchedule(row, state.priceSchedules, state.products);
          if (!check.ok) return check;
          set((s) => ({
            priceSchedules: existing ? s.priceSchedules.map((x) => (x.id === row.id ? row : x)) : [...s.priceSchedules, row],
            outbox: [...s.outbox, syncEvent('price_schedules', existing ? 'UPDATE' : 'INSERT', row)],
          }));
          return { ok: true, data: row };
        },

        saveTable: (draft) => {
          const perm = requirePermission('TABLES_MANAGE');
          if (!perm.ok) return perm;
          const state = get();
          const existing = draft.id ? state.tables.find((t) => t.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Mesa não encontrada.');
          if (existing?.kind === 'COUNTER') return fail('O balcão da Ficha Rápida é técnico e não é editado.');
          const candidate: TableDraft = {
            id: existing?.id ?? uuid(),
            number: draft.number,
            label: draft.label.trim(),
            area: draft.area.trim(),
            capacity: draft.capacity,
            active: draft.active,
          };
          const check = validateTable(candidate, state.tables);
          if (!check.ok) return check;
          const row: DiningTable = existing
            ? { ...existing, ...candidate, updated_at: nowISO() }
            : {
                ...candidate,
                tenant_id: state.tenant.id,
                status: 'FREE',
                qr_code_token: `tchefood-${uuid().replace(/-/g, '')}`,
                current_order_id: null,
                updated_at: nowISO(),
                kind: 'TABLE',
              };
          set((s) => ({
            tables: existing ? s.tables.map((t) => (t.id === row.id ? row : t)) : [...s.tables, row],
            outbox: [...s.outbox, existing ? tableEditEvent(existing, row) : syncEvent('dining_tables', 'INSERT', row)],
          }));
          return { ok: true, data: row };
        },

        createCards: (from, to) => {
          const perm = requirePermission('TABLES_MANAGE');
          if (!perm.ok) return perm;
          const check = validateCardRange(from, to);
          if (!check.ok) return check;
          const state = get();
          const taken = new Set(state.tables.filter((t) => t.kind === 'CARD').map((t) => t.number));
          const ts = nowISO();
          const rows: DiningTable[] = [];
          for (let n = from; n <= to; n++) {
            if (taken.has(n)) continue;
            rows.push({
              id: uuid(),
              tenant_id: state.tenant.id,
              number: n,
              label: `Cartão ${n}`,
              area: 'Cartões',
              capacity: 1,
              status: 'FREE',
              qr_code_token: null,
              current_order_id: null,
              active: true,
              updated_at: ts,
              kind: 'CARD',
            });
          }
          if (rows.length === 0) return fail('Esses cartões já estão cadastrados.');
          set((s) => ({ tables: [...s.tables, ...rows], outbox: [...s.outbox, ...rows.map((r) => syncEvent('dining_tables', 'INSERT', r))] }));
          return { ok: true, data: rows };
        },

        setCardActive: (cardId, active) => {
          const perm = requirePermission('TABLES_MANAGE');
          if (!perm.ok) return perm;
          const card = get().tables.find((t) => t.id === cardId && t.kind === 'CARD');
          if (!card) return fail('Cartão não encontrado.');
          if (!active && card.status !== 'FREE') return fail(`${card.label} está com conta aberta. Feche a conta antes de desativar.`);
          const updated: DiningTable = { ...card, active, updated_at: nowISO() };
          set((s) => ({ tables: s.tables.map((t) => (t.id === card.id ? updated : t)), outbox: [...s.outbox, syncEvent('dining_tables', 'UPDATE', updated)] }));
          return { ok: true, data: updated };
        },

        openCard: (number) => {
          const card = get().tables.find((t) => t.kind === 'CARD' && t.number === number);
          if (!card) return fail(`Cartão ${number} não cadastrado.`);
          if (!card.active) return fail(`${card.label} está desativado (perdido ou quebrado).`);
          if (card.current_order_id) {
            const open = get().orders.find((o) => o.id === card.current_order_id);
            if (open) return { ok: true, data: open };
          }
          return get().openTable(card.id, 1, null);
        },

        saveStaff: (draft, auth) => {
          const perm = requirePermission('STAFF_MANAGE');
          if (!perm.ok) return perm;
          const actor = perm.data;
          const state = get();
          const existing = draft.id ? state.staff.find((u) => u.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Pessoa não encontrada.');
          if (existing && isQrSelfService(existing)) return fail('O usuário do cardápio QR é técnico e não é editado.');
          const candidate: StaffDraft = {
            id: existing?.id ?? uuid(),
            name: draft.name.trim(),
            role: draft.role,
            pin_code: draft.pin_code.trim(),
            active: draft.active,
          };
          const check = validateStaff(candidate, state.staff, actor);
          if (!check.ok) return check;

          // Troca de PIN de outra pessoa, de perfil ou de acesso pede PIN de gerente e motivo.
          const changes: AuditActionType[] = [];
          if (existing) {
            if (existing.pin_code !== candidate.pin_code) changes.push('STAFF_PIN_CHANGED');
            if (existing.role !== candidate.role) changes.push('STAFF_ROLE_CHANGED');
            if (existing.active && !candidate.active) changes.push('STAFF_DEACTIVATED');
            if (!existing.active && candidate.active) changes.push('STAFF_REACTIVATED');
          }
          const ownPinOnly = existing?.id === actor.id && changes.length === 1 && changes[0] === 'STAFF_PIN_CHANGED';
          let manager: StaffUser | null = null;
          let reason = existing ? 'Cadastro atualizado.' : `Cadastro de ${candidate.name} como ${candidate.role}.`;
          if (changes.length > 0 && !ownPinOnly) {
            if (!auth) return fail('Informe o PIN de gerente e o motivo para esta alteração.');
            const authRes = authorizeManager(auth, { orderId: null, action: changes[0]! });
            if (!authRes.ok) return authRes;
            manager = authRes.data;
            reason = auth.reason.trim();
          } else if (ownPinOnly) {
            reason = 'Troca do próprio PIN.';
          }

          const row: StaffUser = existing
            ? { ...existing, ...candidate }
            : { ...candidate, tenant_id: state.tenant.id, created_at: nowISO() };
          const actions: AuditActionType[] = existing ? changes : ['STAFF_CREATED'];
          const logs = actions.map((action_type) =>
            catalogAudit({
              performed_by_user_id: actor.id,
              authorized_by_manager_id: manager?.id ?? null,
              action_type,
              reason,
              // O PIN nunca vai para o log, nem o antigo nem o novo.
              metadata: {
                staff_id: row.id,
                staff_name: row.name,
                role_before: existing?.role ?? null,
                role_after: row.role,
                active_after: row.active,
                actor_name: actor.name,
                manager_name: manager?.name ?? null,
              },
            }),
          );
          // No servidor, equipe só muda por tchefood_save_staff: confere o PIN de quem alterou
          // e o do gerente, grava a pessoa e os audit_logs juntos. Por isso os logs não sobem à parte.
          // Troca do próprio PIN que a nuvem recusou (ex.: PIN já usado em outro aparelho):
          // o PIN novo já está no aparelho, mas na nuvem continua o anterior. A correção
          // prova quem é com o PIN que a nuvem ainda conhece, o do recusado mais antigo.
          const cloudPin = (get().syncRejected ?? [])
            .filter((r) => r.event.table === 'staff_users' && r.event.row_id === actor.id && r.event.staff_auth?.actor_id === actor.id)
            .sort((x, y) => x.event.created_at.localeCompare(y.event.created_at))[0]?.event.staff_auth?.actor_pin;
          const staffEvent: SyncEvent = {
            ...syncEvent('staff_users', existing ? 'UPDATE' : 'INSERT', row),
            staff_auth: {
              actor_id: actor.id,
              actor_pin: cloudPin ?? actor.pin_code,
              manager_pin: manager ? auth!.managerPin : null,
              reason: manager ? reason : null,
            },
          };
          set((s) => ({
            staff: existing ? s.staff.map((u) => (u.id === row.id ? row : u)) : [...s.staff, row],
            auditLogs: [...logs, ...s.auditLogs],
            ...withSupersededLegacy(s, staffEvent),
          }));
          return { ok: true, data: row };
        },

        setRolePermission: (role, permission, allowed, auth) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (user.role !== 'OWNER') return fail('Só o proprietário muda permissões.');
          if (role === 'OWNER') return fail('O proprietário sempre tem todas as permissões.');
          const authRes = authorizeManager(auth, { orderId: null, action: 'PERMISSION_CHANGED' });
          if (!authRes.ok) return authRes;
          const state = get();
          const before = can(role, permission, state.rolePermissions);
          const row: RolePermission = { tenant_id: state.tenant.id, role, permission, allowed, updated_at: nowISO() };
          const log = catalogAudit({
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            action_type: 'PERMISSION_CHANGED',
            reason: auth.reason.trim(),
            metadata: { role, permission, allowed_before: before, allowed_after: allowed },
          });
          // Sobe por tchefood_set_role_permission (confere os PINs e grava o audit_log junto).
          const event: SyncEvent = {
            ...permissionEvent(row),
            staff_auth: { actor_id: user.id, actor_pin: user.pin_code, manager_pin: auth.managerPin, reason: auth.reason.trim() },
          };
          set((s) => ({
            rolePermissions: [...s.rolePermissions.filter((r) => !(r.role === role && r.permission === permission)), row],
            auditLogs: [log, ...s.auditLogs],
            ...withSupersededLegacy(s, event),
          }));
          return { ok: true, data: row };
        },

        updateTenant: (draft) => {
          const perm = requirePermission('STORE_SETTINGS');
          if (!perm.ok) return perm;
          const check = validateTenantDraft(draft);
          if (!check.ok) return check;
          const row: Tenant = { ...get().tenant, ...cleanTenantDraft(draft) };
          set((s) => ({ tenant: row, outbox: [...s.outbox, syncEvent('tenants', 'UPDATE', row)] }));
          return { ok: true, data: row };
        },

        startNewStore: (input, auth) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (user.role !== 'OWNER') return fail('Só o proprietário inicia uma loja nova neste aparelho.');
          const state = get();
          if (state.orders.some((o) => o.status === 'OPEN' || o.status === 'PAYING')) {
            return fail('Há contas abertas. Feche todas antes de iniciar uma loja nova.');
          }
          const queued = cloudQueueBlocksStoreChange(state, 'iniciar uma loja nova');
          if (queued) return fail(queued);
          const settling = courierSettleBlocksStoreChange(state);
          if (settling) return fail(settling);
          const check = validateTenantDraft(input.tenant);
          if (!check.ok) return check;
          const authRes = authorizeManager(auth, { orderId: null, action: 'STORE_RESET' });
          if (!authRes.ok) return authRes;
          if (authRes.data.role !== 'OWNER') return fail('Use o PIN do proprietário para iniciar uma loja nova.');

          const linkedCloud = input.cloud ?? state.cloud;
          const tenantId = linkedCloud?.tenant_id ?? uuid();
          const ts = nowISO();
          const tenant: Tenant = {
            ...cleanTenantDraft(input.tenant),
            id: tenantId,
            default_acquirer: state.tenant.default_acquirer,
            default_mode: state.tenant.default_mode,
            half_and_half_pricing: state.tenant.half_and_half_pricing,
            focus_nfe_token: null,
            csc_id: null,
            csc_token: null,
            created_at: ts,
          };
          const owner: StaffUser = {
            id: uuid(),
            tenant_id: tenantId,
            name: input.owner_name.trim(),
            role: 'OWNER',
            pin_code: input.owner_pin.trim(),
            active: true,
            created_at: ts,
          };
          const ownerCheck = validateStaff(owner, [], { ...owner });
          if (!ownerCheck.ok) return ownerCheck;
          // As maquininhas de exemplo não existem: a loja nova só leva as cadastradas de verdade neste aparelho.
          const demoSerials = new Set(SEED_TERMINALS.map((t) => t.serial_number));
          const terminals: PosTerminal[] = state.terminals.filter((t) => !demoSerials.has(t.serial_number)).map((t) => ({ ...t, id: uuid(), tenant_id: tenantId }));
          // Cada loja tem o seu usuário técnico do Cardápio QR (id próprio, mesmo PIN não digitável).
          const qrUser: StaffUser = {
            id: uuid(),
            tenant_id: tenantId,
            name: 'Autoatendimento QR Code',
            role: 'WAITER',
            pin_code: QR_SELF_SERVICE_PIN,
            active: true,
            created_at: ts,
          };
          const log: AuditLog = {
            id: uuid(),
            tenant_id: tenantId,
            order_id: null,
            performed_by_user_id: owner.id,
            authorized_by_manager_id: owner.id,
            action_type: 'STORE_RESET',
            amount_impact: 0,
            reason: auth.reason.trim(),
            whatsapp_alert_sent: false,
            metadata: { previous_tenant_id: state.tenant.id, previous_tenant_name: state.tenant.name },
            created_at: ts,
          };
          // Balcão da Ficha Rápida (Fase 5) da loja nova.
          const counter = counterTable(tenantId);
          const kiosk = kioskTable(tenantId);
          set({
            tenant,
            staff: [owner, qrUser],
            // As maquininhas cadastradas neste aparelho continuam, com id novo e enviadas à nuvem antes de
            // qualquer pagamento; as da demonstração ficam de fora.
            terminals,
            categories: [],
            products: [],
            modifierGroups: [],
            modifierOptions: [],
            productModifierGroups: [],
            tables: [counter, kiosk],
            orders: [],
            orderItems: [],
            payments: [],
            auditLogs: [log],
            printers: [],
            priceSchedules: [],
            rolePermissions: [],
            kegTaps: [],
            kegTapProducts: [],
            kegHistory: [],
            eventTickets: [],
            loyaltyCustomers: [],
            cashbackLedger: [],
            cashSessions: [],
            cashMovements: [],
            deliveryZones: [],
            couriers: [],
            ownDeliveries: [],
            courierSettlements: [],
            reviews: [],
            tray: [],
            outbox: [
              syncEvent('tenants', 'UPDATE', tenant),
              // Proprietário, usuário do QR e o STORE_RESET sobem juntos por tchefood_start_store
              // (só numa loja da nuvem ainda sem equipe).
              {
                ...syncEvent('staff_users', 'INSERT', owner),
                store_start: { qr_user_id: qrUser.id, reason: log.reason, metadata: log.metadata ?? {} },
              },
              ...terminals.map((t) => syncEvent('pos_terminals', 'INSERT', t)),
              syncEvent('dining_tables', 'INSERT', counter),
              syncEvent('dining_tables', 'INSERT', kiosk),
            ],
            syncRejected: [],
            // Da loja anterior: os horários dos caixas da nuvem e as contas de itens atrasados
            // (auditoria interna, rodada 8 do PR #54).
            cloudCashRanges: [],
            lateItemsOrderIds: [],
            cloudSkippedOrderIds: [],
            cloudUnreconciledOrderIds: [],
            cloudClosedCounterOrderIds: [],
            // Acertos do entregador pendentes da loja anterior (auditoria interna, rodada 8 do PR #54).
            courierSettlePending: [],
            courierSettleFollowUps: [],
            courierSettledRecently: [],
            currentUserId: owner.id,
            cloud: linkedCloud ?? null,
            cloudLinkedTenantId: linkedCloud?.tenant_id ?? null,
            managerPinFailures: 0,
            managerPinLockedUntil: null,
            nfceSeq: 1,
            nfceCloud: {},
            nfceForced: [],
            cloudTenantId: linkedCloud ? tenantId : null,
            syncStatus: { last_success_at: null, last_error: null, last_error_at: null, blocked_event_id: null },
            pullStatus: EMPTY_PULL_STATUS,
          });
          return { ok: true, data: tenant };
        },

        // ---------------------------------------------------------------------
        // Etapa 0 — nuvem
        // ---------------------------------------------------------------------
        setCloudSession: (session) => {
          if (session && session.tenant_id !== get().tenant.id) {
            return fail('Esta conta da nuvem é de outra loja. Use a conta desta loja ou inicie uma loja nova.');
          }
          // Desconectar com acerto do entregador incerto ou a terminar: o acerto sem nuvem faria
          // outro acerto das mesmas entregas e outra sangria (Codex, rodada 11 do PR #54).
          if (!session && get().cloud) {
            const settling = courierSettleBlocksStoreChange(get());
            if (settling) return fail(settling.replace('trocar a loja deste aparelho', 'desconectar da nuvem'));
          }
          // Desconectar (session null) não volta a loja para demonstração: cloudTenantId fica.
          // Aparelho atualizado com sessão já salva (cloudTenantId ainda null): a loja vem da sessão que sai.
          // cloudLinkedTenantId (acerto sem nuvem recusado) segue a mesma regra e também vale para o aparelho
          // que veio de uma versão anterior sem o vínculo gravado (GPT, rodada 11 do PR #54).
          set((s) =>
            session
              ? { cloud: session, cloudTenantId: session.tenant_id, cloudLinkedTenantId: session.tenant_id }
              : {
                  cloud: null,
                  cloudTenantId: s.cloudTenantId ?? s.cloud?.tenant_id ?? null,
                  cloudLinkedTenantId: s.cloud?.tenant_id ?? s.cloudLinkedTenantId ?? null,
                },
          );
          return { ok: true, data: undefined };
        },

        joinCloudStore: ({ session, snapshot, staff, userId }) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (user.role !== 'OWNER') return fail('Só o proprietário troca a loja deste aparelho.');
          const state = get();
          // As contas de exemplo da demonstração não seguram: são apagadas junto.
          if (state.tenant.id !== DEMO_TENANT_ID && state.orders.some((o) => o.status === 'OPEN' || o.status === 'PAYING')) {
            return fail('Há contas abertas. Feche todas antes de trocar a loja deste aparelho.');
          }
          const queued = cloudQueueBlocksStoreChange(state, 'trocar a loja deste aparelho');
          if (queued) return fail(queued);
          const settling = courierSettleBlocksStoreChange(state);
          if (settling) return fail(settling);
          const tenantId = snapshot.tenant.id;
          if (session.tenant_id !== tenantId) return fail('Os dados baixados não são da loja desta conta.');
          if (staff.some((u) => u.tenant_id !== tenantId)) return fail('A equipe baixada não é da loja desta conta.');
          const who = staff.find((u) => u.id === userId);
          if (!who || !who.active || !isManagerRole(who.role)) return fail('Quem confirma precisa ser gerente ou proprietário ativo da loja.');

          const ts = nowISO();
          const tables = snapshot.tables.map((t) => adaptTable(t, undefined));
          // Loja sem a mesa técnica do balcão ou do totem (criada antes delas): cria e sobe.
          const extraTables: DiningTable[] = [
            ...(tables.some((t) => t.kind === 'COUNTER') ? [] : [counterTable(tenantId)]),
            ...(tables.some((t) => t.kind === 'KIOSK') ? [] : [kioskTable(tenantId)]),
          ];
          const tenant: Tenant = { ...snapshot.tenant, focus_nfe_token: null, csc_id: null, csc_token: null };
          set({
            tenant,
            staff: [...staff],
            terminals: [...snapshot.terminals],
            categories: [...snapshot.categories],
            products: [...snapshot.products],
            modifierGroups: [...snapshot.modifierGroups],
            modifierOptions: [...snapshot.modifierOptions],
            productModifierGroups: [...snapshot.productModifierGroups],
            priceSchedules: [...snapshot.priceSchedules],
            rolePermissions: [...snapshot.rolePermissions],
            suppliers: [...snapshot.suppliers],
            supplierProductLinks: [...snapshot.supplierProductLinks],
            purchaseInvoices: [...snapshot.purchaseInvoices],
            deliveryZones: [...snapshot.deliveryZones],
            couriers: [...snapshot.couriers],
            ownDeliveries: [],
            courierSettlements: [],
            reviews: [],
            tables: [...tables, ...extraTables],
            orders: [],
            orderItems: [],
            payments: [],
            auditLogs: [],
            printers: [],
            purchaseInvoiceItems: [],
            stockMovements: [],
            kegTaps: [],
            kegTapProducts: [],
            kegHistory: [],
            eventTickets: [],
            loyaltyCustomers: [...(snapshot.loyaltyCustomers ?? [])],
            cashbackLedger: [...(snapshot.cashbackLedger ?? [])],
            tray: [],
            pendingCharges: [],
            outbox: extraTables.map((t) => syncEvent('dining_tables', 'INSERT', t)),
            syncRejected: [],
            // Da loja anterior: os horários dos caixas da nuvem e as contas de itens atrasados
            // (auditoria interna, rodada 8 do PR #54).
            cloudCashRanges: [],
            lateItemsOrderIds: [],
            cloudSkippedOrderIds: [],
            cloudUnreconciledOrderIds: [],
            cloudClosedCounterOrderIds: [],
            // Acertos do entregador pendentes da loja anterior (auditoria interna, rodada 8 do PR #54).
            courierSettlePending: [],
            courierSettleFollowUps: [],
            courierSettledRecently: [],
            currentUserId: who.id,
            cloud: session,
            cloudLinkedTenantId: session.tenant_id,
            managerPinFailures: 0,
            managerPinLockedUntil: null,
            nfceSeq: 1,
            nfceCloud: {},
            nfceForced: [],
            cloudTenantId: tenantId,
            syncStatus: { last_success_at: null, last_error: null, last_error_at: null, blocked_event_id: null },
            pullStatus: { last_pull_at: ts, last_error: null, cloud_staff_unknown: 0 },
          });
          return { ok: true, data: tenant };
        },

        applyCloudSnapshot: (snapshot) => {
          const state = get();
          if (!state.cloud || snapshot.tenant.id !== state.tenant.id || state.cloud.tenant_id !== state.tenant.id) {
            return fail('Os dados da nuvem não são da loja deste aparelho.');
          }
          // Login gravando (alguns milissegundos): os cadastros não mudam no meio da conclusão. A leitura (já validada
          // como desta loja) fica guardada e o login a aplica nos pontos de decisão; o resultado NÃO é de sucesso,
          // porque nada foi aplicado ainda: o laço da nuvem registra o aviso e lê de novo na próxima rodada
          // (GPT, rodadas 10 e 11 do PR #88, P2-12).
          if (state.loginSaving && !applyingDeferredSnapshot) {
            deferredCloudSnapshot = snapshot;
            return fail(LOGIN_SYNC_DEFERRED_MESSAGE);
          }
          const pending = pendingRowKeys([...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)]);
          const tenant: Tenant = pending.has(`tenants:${state.tenant.id}`) ? state.tenant : { ...state.tenant, ...snapshot.tenant };
          const team = mergeStaffWithoutPins(state.staff, snapshot.staff, pending);
          const currentStillActive = team.staff.some((u) => u.id === state.currentUserId && u.active);
          set({
            tenant,
            staff: team.staff,
            terminals: mergeRows(state.terminals, snapshot.terminals, pending, MERGE.terminals),
            categories: mergeRows(state.categories, snapshot.categories, pending, MERGE.categories),
            products: mergeRows(state.products, snapshot.products, pending, MERGE.products),
            modifierGroups: mergeRows(state.modifierGroups, snapshot.modifierGroups, pending, MERGE.modifierGroups),
            modifierOptions: mergeRows(state.modifierOptions, snapshot.modifierOptions, pending, MERGE.modifierOptions),
            productModifierGroups: mergeRows(state.productModifierGroups, snapshot.productModifierGroups, pending, MERGE.productModifierGroups),
            priceSchedules: mergeRows(state.priceSchedules, snapshot.priceSchedules, pending, MERGE.priceSchedules),
            tables: mergeRows(state.tables, snapshot.tables, pending, MERGE.tables),
            rolePermissions: mergeRows(state.rolePermissions, snapshot.rolePermissions, pending, MERGE.rolePermissions),
            suppliers: mergeRows(state.suppliers, snapshot.suppliers, pending, MERGE.suppliers),
            supplierProductLinks: mergeRows(state.supplierProductLinks, snapshot.supplierProductLinks, pending, MERGE.supplierProductLinks),
            purchaseInvoices: mergeRows(state.purchaseInvoices, snapshot.purchaseInvoices, pending, MERGE.purchaseInvoices),
            deliveryZones: mergeRows(state.deliveryZones, snapshot.deliveryZones, pending, MERGE.deliveryZones),
            couriers: mergeRows(state.couriers, snapshot.couriers, pending, MERGE.couriers),
            ...(snapshot.loyaltyCustomers && snapshot.cashbackLedger
              ? mergeCashback(state, { loyaltyCustomers: snapshot.loyaltyCustomers, cashbackLedger: snapshot.cashbackLedger },
                [...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)])
              : {}),
            // Desativado em outro aparelho: sai da sessão aqui também.
            currentUserId: currentStillActive ? state.currentUserId : null,
            pullStatus: {
              ...(state.pullStatus ?? EMPTY_PULL_STATUS),
              last_pull_at: nowISO(),
              // O erro da leitura das contas continua até ela dar certo.
              ...(state.pullStatus?.last_error_source === 'orders' ? {} : { last_error: null, last_error_source: null }),
              cloud_staff_unknown: team.unknown,
            },
          });
          return { ok: true, data: { unknownStaff: team.unknown } };
        },

        applyCloudOrders: (snapshot, opts) => {
          const state = get();
          if (!state.cloud || snapshot.tenant_id !== state.tenant.id || state.cloud.tenant_id !== state.tenant.id) {
            return fail('As contas da nuvem não são da loja deste aparelho.');
          }
          const pending = pendingOrderKeys(
            [...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)],
            // A mesma validade da trava de cobrança (activeCharge): trava vencida não segura a conta para sempre.
            state.pendingCharges.filter((c) => Date.now() - c.started_at < PENDING_CHARGE_TTL_MS).map((c) => c.order_id),
            // Conta de itens atrasados recusada com mesa ocupada: a mesa mostra quem a ocupa na
            // nuvem (auditoria interna, rodada 8 do PR #54).
            lateOrdersRefusedTableTaken(state),
          );
          const merged = mergeCloudOrders(state, snapshot, pending);
          // Mesa que a leitura tirou da conta de itens atrasados recusada (L) e deu à conta que a
          // ocupa na nuvem: o evento da mesa na fila que ainda aponta para L (a ocupação da abertura,
          // ou "pagando" do startCheckout) ficaria segurado atrás da recusa de L e seguraria junto
          // dining_tables:T, e com ela tudo o que a conta da nuvem mudar aqui na mesa. Sai dele só
          // a ocupação, como no descarte e no retarget de moveRejectedOrderToTableOrder; nome, área e
          // lugares continuam subindo (auditoria interna, rodada 8 do PR #54).
          const retaken = new Map<UUID, UUID>();
          for (const t of state.tables) {
            const now = merged.tables.find((m) => m.id === t.id);
            if (t.current_order_id && pending.tableTakenOrders?.has(t.current_order_id) && now && now.current_order_id !== t.current_order_id) {
              retaken.set(t.id, t.current_order_id);
            }
          }
          const freeTable = (e: SyncEvent): SyncEvent | null => {
            const late = e.table === 'dining_tables' && e.op === 'UPDATE' ? retaken.get(e.row_id) : undefined;
            if (!late || e.payload.current_order_id !== late) return e;
            return tableEditOnly(e);
          };
          set({
            ...(retaken.size > 0
              ? {
                  outbox: state.outbox.flatMap((e) => freeTable(e) ?? []),
                  syncRejected: (state.syncRejected ?? []).flatMap((r) => { const ev = freeTable(r.event); return ev ? [{ ...r, event: ev }] : []; }),
                }
              : {}),
            orders: merged.orders,
            orderItems: merged.orderItems,
            payments: merged.payments,
            ownDeliveries: merged.ownDeliveries,
            tables: merged.tables,
            // Só o horário dos caixas (de qualquer aparelho), à parte dos caixas deste aparelho.
            cloudCashRanges: snapshot.cashSessions.map((c) => ({ id: c.id, opened_at: c.opened_at, closed_at: c.closed_at })),
            // Contas deixadas de lado nesta leitura (valor que esta versão não conhece): não são
            // cobradas aqui até o app ser atualizado (auditoria interna, rodada 8 do PR #54).
            cloudSkippedOrderIds: [...(snapshot.skippedOrderIds ?? [])],
            // Contas antigas que esperam o lote delas: não são cobradas até lá (GPT, rodada 15).
            cloudUnreconciledOrderIds: [...(opts?.unreconciledOrderIds ?? [])],
            cloudClosedCounterOrderIds: cloudClosedCounter(state, merged.orders, merged.tables),
            pullStatus: {
              ...(state.pullStatus ?? EMPTY_PULL_STATUS),
              last_orders_pull_at: nowISO(),
              // Limpa só o erro desta leitura: a falha dos cadastros continua aparecendo.
              ...(state.pullStatus?.last_error_source === 'orders' ? { last_error: null, last_error_source: null } : {}),
            },
          });
          return { ok: true, data: { replaced: merged.replaced } };
        },

        moveRejectedOrderToTableOrder: (eventId, opts) => {
          if (!currentUser()) return fail('Sessão expirada.');
          const s = get();
          const rejected = (s.syncRejected ?? []).find((r) => r.event.id === eventId);
          if (!rejected) return fail('Evento recusado não encontrado.');
          const ev = rejected.event;
          if (ev.table !== 'orders' || ev.op !== 'INSERT' || !/TCHEFOOD_MESA_OCUPADA/.test(rejected.message ?? '')) {
            return fail('Esta recusa não é de mesa ocupada por outra conta.');
          }
          const orderId = ev.row_id;
          const order = s.orders.find((o) => o.id === orderId);
          if (!order) return fail('A conta recusada não está mais neste aparelho.');
          // Encerrada aqui ou com pagamento: não se junta, mas a venda não se perde. O INSERT recusado
          // leva a conta como foi aberta, e o fechamento e os pagamentos esperam atrás dele na fila;
          // com a mesa livre na nuvem, o reenvio sobe tudo em ordem (auditoria interna, rodada 8 do PR #54).
          if (!EDITABLE_ORDER_STATUSES.includes(order.status)) return fail(REJECTED_ORDER_WAITS);
          if (s.pendingCharges.some((c) => c.order_id === orderId)) return fail(CHARGE_LOCK_ERROR);
          // Conta aberta com os itens atrasados de uma conta encerrada: a mesa foi liberada quando
          // aquela conta fechou, então quem ocupa a mesa agora é outro cliente. Juntar levaria os
          // itens do cliente anterior para a conta dele (auditoria interna, rodada 8 do PR #54).
          if ((s.lateItemsOrderIds ?? []).includes(orderId)) {
            return fail('Esta conta tem os itens atrasados de uma conta já encerrada, e a mesa já é de outro cliente. Os itens não passam para a conta dele: toque em "Descartar a conta dos itens atrasados", confira com o cliente anterior e lance os itens com o caixa.');
          }
          const all = [...s.outbox, ...(s.syncRejected ?? []).map((r) => r.event)];
          const touching = all.filter((e) => recordKeys(e).includes(`orders:${orderId}`));
          // Só itens, a própria conta e a mesa: pagamento, desconto, cancelamento com gerente ou
          // cashback dependem desta conta e não se movem sozinhos para outra.
          const MOVABLE: ReadonlyArray<SyncEvent['table']> = ['orders', 'order_items', 'dining_tables'];
          if (touching.some((e) => !MOVABLE.includes(e.table)) || s.payments.some((p) => p.order_id === orderId)) {
            return fail(REJECTED_ORDER_WAITS);
          }
          const items = s.orderItems.filter((i) => i.order_id === orderId);
          if (items.some((i) => i.status === 'CANCELED')) return fail('Esta conta tem item cancelado. Ela não pode ser juntada sozinha: chame o suporte.');
          // Só a conta que ocupava a mesa na hora da recusa (o banco diz qual em holder_order_id):
          // se ela foi encerrada e outro cliente abriu a mesa depois, os itens iriam para a conta
          // de outra pessoa (GPT, rodada 6 do PR #54).
          const holder = /"holder_order_id"\s*:\s*"([0-9a-fA-F-]{36})"/.exec(rejected.message ?? '')?.[1]?.toLowerCase();
          const gone = 'A conta que estava nesta mesa na hora da recusa não está mais aberta. Os itens não passam sozinhos para outra conta da mesa: confira com o cliente e chame o caixa.';
          if (!holder) return fail('A recusa não diz qual conta estava na mesa. Os itens não passam sozinhos para outra conta: chame o caixa.');
          const held = s.orders.find((o) => o.id.toLowerCase() === holder);
          if (held && !EDITABLE_ORDER_STATUSES.includes(held.status)) return fail(gone);
          // A conta que ficou na mesa: aberta, da mesma mesa, e que a nuvem já tem (não é outra conta
          // deste aparelho esperando para subir).
          const targets = s.orders.filter(
            (o) => o.id !== orderId && o.table_id === order.table_id && EDITABLE_ORDER_STATUSES.includes(o.status)
              && !all.some((e) => e.table === 'orders' && e.op === 'INSERT' && e.row_id === o.id),
          );
          if (targets.length === 1 && targets[0]!.id.toLowerCase() !== holder) return fail(gone);
          if (targets.length !== 1) return fail('A conta aberta desta mesa ainda não chegou a este aparelho. Toque em Sincronizar agora e tente de novo.');
          const target = targets[0]!;
          // CPF na nota: com um CPF em cada conta, os itens iriam para a nota de outra pessoa
          // (GPT, rodada 1 do PR #54). Fica para o caixa resolver com o cliente.
          if (order.customer_cpf && target.customer_cpf && order.customer_cpf !== target.customer_cpf) {
            return fail('As duas contas desta mesa têm CPF diferente na nota. Elas não podem ser juntadas sozinhas: chame o caixa.');
          }
          // Só a conta recusada tem CPF: ele pode ser de outro cliente da mesma mesa, então não vai
          // sozinho para a conta da mesa, e a conta recusada não some levando o CPF sem aviso (GPT,
          // rodada 7 do PR #54). Com dropCpf o operador confirmou passar os itens sem o CPF.
          if (order.customer_cpf && !target.customer_cpf && !opts?.dropCpf) {
            const digits = order.customer_cpf.replace(/\D/g, '');
            const masked = digits.length >= 2 ? `***.***.***-${digits.slice(-2)}` : '***.***.***-**';
            return fail(`${REJECTED_ORDER_ONLY_CPF} (${masked}) e a conta da mesa não tem. O CPF não passa sozinho para a conta da mesa: confira com o cliente. Para passar os itens sem o CPF, confirme no botão "Passar os itens sem o CPF".`);
          }
          // Ids novos: os itens nunca chegaram à nuvem (estavam atrás da conta recusada), mas um id
          // repetido seria ignorado pelo banco e o item ficaria fora da conta.
          const newId = new Map(items.map((i) => [i.id, uuid()]));
          const moved: OrderItem[] = items.map((i) => ({
            ...i,
            id: newId.get(i.id)!,
            order_id: target.id,
            is_paid: false,
            combo_parent_item_id: i.combo_parent_item_id ? (newId.get(i.combo_parent_item_id) ?? i.combo_parent_item_id) : null,
          }));
          // A mudança da mesa que estava na fila (nome ou lugar mudados aqui) continua subindo, só
          // sem a ocupação: a conta que ficou já ocupa a mesa na nuvem, e a situação da hora da
          // abertura (ocupada) voltaria atrás a mesa que lá já está aguardando conta ou pagando
          // (GPT, rodada 1, e auditoria interna, rodada 8, do PR #54). O PATCH só grava as colunas
          // que vão nele. O resto (a conta e os itens dela) sai da fila.
          const retarget = (e: SyncEvent): SyncEvent | null => {
            if (e.table !== 'dining_tables' || e.payload.current_order_id !== orderId) return e;
            if (e.op !== 'UPDATE') return { ...e, payload: { ...e.payload, current_order_id: target.id, status: e.payload.status === 'FREE' ? 'OCCUPIED' : e.payload.status } };
            return tableEditOnly(e);
          };
          const dropped = new Set(touching.filter((e) => e.table !== 'dining_tables').map((e) => e.id));
          const orderItems = [...s.orderItems.filter((i) => i.order_id !== orderId), ...moved];
          const recalculated = applyOrderTotals(target, orderItems, s.payments);
          set({
            orders: s.orders.filter((o) => o.id !== orderId).map((o) => (o.id === target.id ? recalculated : o)),
            orderItems,
            tray: s.tray.map((t) => (t.order_id === orderId ? { ...t, order_id: target.id } : t)),
            // A mesa mostra a conta que ficou; a próxima leitura da nuvem traz a situação dela.
            tables: s.tables.map((t) =>
              t.id === order.table_id && t.current_order_id === orderId
                ? { ...t, current_order_id: target.id, status: t.status === 'FREE' ? 'OCCUPIED' : t.status }
                : t,
            ),
            outbox: [...s.outbox.filter((e) => !dropped.has(e.id)).flatMap((e) => retarget(e) ?? []), ...moved.map((i) => itemEvent('INSERT', i, s.kegTapProducts))],
            syncRejected: (s.syncRejected ?? []).filter((r) => !dropped.has(r.event.id)).flatMap((r) => { const ev = retarget(r.event); return ev ? [{ ...r, event: ev }] : []; }),
          });
          return { ok: true, data: { targetOrderId: target.id, items: moved.length } };
        },

        moveLateItemsToNewOrder: (eventId) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const s = get();
          const rejected = (s.syncRejected ?? []).find((r) => r.event.id === eventId);
          if (!rejected) return fail('Evento recusado não encontrado.');
          const ev = rejected.event;
          if (ev.table !== 'order_items' || ev.op !== 'INSERT' || !/TCHEFOOD_CONTA_ENCERRADA/.test(rejected.message ?? '')) {
            return fail('Esta recusa não é de item lançado em conta já encerrada.');
          }
          const orderId = (ev.payload as { order_id?: unknown }).order_id;
          const order = typeof orderId === 'string' ? s.orders.find((o) => o.id === orderId) : undefined;
          if (!order) return fail('A conta do item não está mais neste aparelho.');
          if (s.pendingCharges.some((c) => c.order_id === order.id)) return fail(CHARGE_LOCK_ERROR);
          // Entrega própria: a entrega (endereço, taxa, entregador, acerto) é do pedido encerrado e
          // acontece uma vez só. Um pedido novo sem entrega iria para a cozinha como pedido de senha,
          // e uma entrega copiada cobraria a taxa e pagaria o entregador duas vezes (GPT, rodada 6
          // do PR #54). O item fica na lista para ser lançado num pedido de entrega novo.
          if (order.fulfillment_type === 'DELIVERY' || s.ownDeliveries.some((d) => d.order_id === order.id)) {
            return fail('Pedido de entrega: o item não vai sozinho para um pedido novo, porque a entrega e a taxa ficam no pedido encerrado. Lance o item num pedido de entrega novo.');
          }
          const table = s.tables.find((t) => t.id === order.table_id);
          if (!table) return fail('A mesa da conta não está neste aparelho.');
          const points = table.kind === 'TABLE' || table.kind === 'CARD';
          // Mesa que já tem outra conta aberta: a conta encerrada liberou a mesa e outro cliente
          // abriu a dele. A conta nova seria recusada (mesa ocupada) e os itens não podem ir para a
          // conta desse cliente (auditoria interna, rodada 8 do PR #54).
          if (points && (
            s.orders.some((o) => o.id !== order.id && o.table_id === table.id && EDITABLE_ORDER_STATUSES.includes(o.status))
            || (table.status !== 'FREE' && table.current_order_id !== null && table.current_order_id !== order.id
              && !s.orders.some((o) => o.id === table.current_order_id && !EDITABLE_ORDER_STATUSES.includes(o.status)))
          )) {
            return fail('A mesa já tem outra conta aberta, de outro cliente. Os itens atrasados não vão para a conta dele: confira com o cliente anterior e lance com o caixa.');
          }
          const all = [...s.outbox, ...(s.syncRejected ?? []).map((r) => r.event)];
          const touching = all.filter((e) => recordKeys(e).includes(`orders:${order.id}`));
          // Só itens novos, atualização de cozinha, a própria conta e a mesa: pagamento, desconto,
          // cancelamento com gerente ou cashback esperando para subir não se movem sozinhos.
          const movable = (e: SyncEvent) =>
            e.table === 'dining_tables' || (e.table === 'orders' && e.op === 'UPDATE') || (e.table === 'order_items' && e.op !== 'DELETE');
          if (touching.some((e) => !movable(e))) {
            return fail('Esta conta tem pagamento, desconto ou cancelamento esperando para subir. Ela não pode ser passada sozinha: chame o suporte.');
          }
          const unsent = new Set(touching.filter((e) => e.table === 'order_items' && e.op === 'INSERT').map((e) => e.row_id));
          const items = s.orderItems.filter((i) => i.order_id === order.id && unsent.has(i.id));
          if (items.length === 0) return fail('Não há item desta conta esperando para subir.');
          if (items.some((i) => i.status === 'CANCELED')) return fail('Um dos itens foi cancelado. Ele não pode ser passado sozinho: chame o suporte.');
          const ts = nowISO();
          const tenant = s.tenant;
          const fresh: Order = {
            id: uuid(),
            tenant_id: tenant.id,
            table_id: order.table_id,
            opened_by_user_id: user.id,
            // Mesa e comanda abrem a conta; balcão e totem nascem aguardando pagamento, como na venda
            // normal (o banco recusa pedido de senha que não nasce PAYING; Codex no PR #54).
            status: points ? 'OPEN' : 'PAYING',
            customer_count: Math.max(1, order.customer_count),
            // Sem CPF: a conta encerrada pode ser de outro cliente da mesa (ou ter recebido os
            // itens de outra conta), e o CPF dela iria para a nota errada.
            customer_cpf: null,
            subtotal_items: 0,
            // Os 10% do garçom só em mesa e comanda, como na abertura normal; balcão e totem não cobram.
            charge_service_fee: points,
            // A porcentagem da conta encerrada: o cliente foi atendido com ela (auditoria interna,
            // rodada 8 do PR #54). Taxa ligada no INSERT não pede autorização (tchefood_require_order_audit
            // só confere a retirada da taxa num UPDATE).
            service_fee_pct: order.service_fee_pct,
            service_fee_amount: 0,
            discount_amount: 0,
            total_amount: 0,
            paid_amount: 0,
            remaining_balance: 0,
            nfce_status: 'PENDING',
            nfce_key: null,
            opened_at: ts,
            closed_at: null,
            // Pedido de senha ganha senha nova do dia: com a senha antiga e a abertura de agora, a
            // próxima venda do totem repetiria a senha seguinte à antiga (nextPickupNumber segue a
            // mais recente; GPT, rodada 10 do PR #54).
            pickup_number: order.pickup_number === null ? null : nextPickupNumber(s.orders.filter((o) => o.table_id === order.table_id), new Date(ts)),
            pickup_name: order.pickup_name,
            fulfillment_type: order.fulfillment_type,
          };
          // Componente de combo cujo combo já subiu na conta encerrada (o pai não está entre os
          // itens que não subiram): o banco recusa o componente em outra conta (TCHEFOOD_COMBO), e
          // levar o combo junto o cobraria duas vezes. Fica para o caixa (GPT, rodada 7 do PR #54).
          const unsentIds = new Set(items.map((i) => i.id));
          if (items.some((i) => i.combo_parent_item_id && !unsentIds.has(i.combo_parent_item_id))) {
            return fail('Item de combo: o combo já foi lançado na conta encerrada. Os componentes dele não passam sozinhos para outra conta: lance o item de novo com o caixa ou chame o suporte.');
          }
          // Ids novos, como na junção de contas: um id repetido seria ignorado pelo banco.
          const newId = new Map(items.map((i) => [i.id, uuid()]));
          const moved: OrderItem[] = items.map((i) => ({
            ...i,
            id: newId.get(i.id)!,
            order_id: fresh.id,
            is_paid: false,
            combo_parent_item_id: i.combo_parent_item_id ? (newId.get(i.combo_parent_item_id) ?? i.combo_parent_item_id) : null,
          }));
          // Saem da fila: os eventos da conta encerrada que só valiam para ela (itens que não subiram
          // e a conta). A atualização de cozinha de item que já subiu continua na fila.
          const dropped = new Set(
            touching
              .filter((e) => e.table !== 'dining_tables' && (e.table !== 'order_items' || unsent.has(e.row_id)))
              .map((e) => e.id),
          );
          // A mudança da mesa feita aqui com a conta aberta (nome, área, lugares) continua subindo,
          // só sem a ocupação: a situação e a conta da hora voltariam atrás a mesa que a nuvem já
          // liberou ou deu a outra conta. Igual ao retarget de moveRejectedOrderToTableOrder
          // (auditoria interna, rodada 8 do PR #54). A mesa só gera INSERT na criação, sem conta,
          // então na prática só o UPDATE chega aqui; o INSERT, se vier, sobe do mesmo jeito.
          const stripTable = (e: SyncEvent): SyncEvent | null => {
            if (e.table !== 'dining_tables' || e.op !== 'UPDATE' || e.payload.current_order_id !== order.id) return e;
            return tableEditOnly(e);
          };
          const orderItems = [...s.orderItems.filter((i) => !(i.order_id === order.id && unsent.has(i.id))), ...moved];
          const opened = applyOrderTotals(fresh, orderItems, s.payments);
          // A conta nova ocupa a mesa no próprio INSERT (trg_orders_reserve_table): nenhuma atualização
          // da mesa sobe daqui, para a cópia deste aparelho não regravar nome, área ou capacidade
          // mudados em outro aparelho (GPT, rodada 6 do PR #54). Aqui a mesa já mostra a conta nova.
          const updatedTable: DiningTable = points ? { ...table, status: 'OCCUPIED', current_order_id: fresh.id, updated_at: ts } : table;
          set({
            orders: [...s.orders, opened],
            orderItems,
            tray: s.tray.map((t) => (t.order_id === order.id ? { ...t, order_id: fresh.id } : t)),
            tables: s.tables.map((t) => (t.id === table.id ? updatedTable : t)),
            outbox: [
              ...s.outbox.filter((e) => !dropped.has(e.id)).flatMap((e) => stripTable(e) ?? []),
              syncEvent('orders', 'INSERT', fresh),
              ...moved.map((i) => itemEvent('INSERT', i, s.kegTapProducts)),
            ],
            syncRejected: (s.syncRejected ?? []).filter((r) => !dropped.has(r.event.id)).flatMap((r) => { const ev = stripTable(r.event); return ev ? [{ ...r, event: ev }] : []; }),
            lateItemsOrderIds: [...(s.lateItemsOrderIds ?? []), fresh.id].slice(-200),
          });
          return { ok: true, data: { newOrderId: fresh.id, items: moved.length } };
        },

        discardLateItemsOrder: (eventId, opts) => {
          // Apaga itens lançados sem PIN: só quem cuida da nuvem, a mesma permissão da tela
          // Retaguarda › Nuvem onde fica o botão (auditoria interna, rodada 8 do PR #54).
          const perm = requirePermission('SYNC_MANAGE');
          if (!perm.ok) return perm;
          const user = perm.data;
          const s = get();
          const rejected = (s.syncRejected ?? []).find((r) => r.event.id === eventId);
          if (!rejected) return fail('Evento recusado não encontrado.');
          if (!isTableTakenRejection(rejected)) return fail('Esta recusa não é de mesa ocupada por outra conta.');
          const orderId = rejected.event.row_id;
          // Só a conta aberta aqui com itens atrasados: uma conta comum recusada com mesa ocupada tem
          // os itens do próprio cliente da mesa e passa para a conta dela (moveRejectedOrderToTableOrder).
          if (!(s.lateItemsOrderIds ?? []).includes(orderId)) {
            return fail('Esta conta não é de itens atrasados: passe os itens para a conta da mesa.');
          }
          const order = s.orders.find((o) => o.id === orderId);
          if (!order) return fail('A conta recusada não está mais neste aparelho.');
          const waits = 'Esta conta já foi encerrada aqui ou tem pagamento, desconto, cancelamento ou cashback: ela não é descartada. Chame o suporte.';
          if (!EDITABLE_ORDER_STATUSES.includes(order.status)) return fail(waits);
          if (s.pendingCharges.some((c) => c.order_id === orderId)) return fail(CHARGE_LOCK_ERROR);
          // Cobrança da maquininha sem confirmação: o cliente pode ter pago; descartar apagaria a conta dela.
          if (getReviewHold(orderId)) return fail('Há uma cobrança sem confirmação nesta conta. Confira o extrato da maquininha antes de descartar.');
          const all = [...s.outbox, ...(s.syncRejected ?? []).map((r) => r.event)];
          const touching = all.filter((e) => recordKeys(e).includes(`orders:${orderId}`));
          // As mesmas conferências das junções: só a própria conta, os itens e a mesa. Pagamento,
          // desconto, cancelamento com gerente (audit_logs) ou cashback não somem sozinhos.
          const MOVABLE: ReadonlyArray<SyncEvent['table']> = ['orders', 'order_items', 'dining_tables'];
          if (
            touching.some((e) => !MOVABLE.includes(e.table))
            || s.payments.some((p) => p.order_id === orderId)
            || toCents(order.discount_amount) > 0
            || s.cashbackLedger.some((e) => e.order_id === orderId)
          ) {
            return fail(waits);
          }
          const items = s.orderItems.filter((i) => i.order_id === orderId);
          if (items.some((i) => i.status === 'CANCELED')) return fail('Esta conta tem item cancelado. Ela não pode ser descartada sozinha: chame o suporte.');
          const tray = s.tray.filter((t) => t.order_id === orderId);
          const nameOf = (productId: UUID) => s.products.find((p) => p.id === productId)?.name ?? 'Produto';
          // Os componentes de combo (preço zero) vão com o combo: na lista, só o que se lança de novo.
          const list = [
            ...items.filter((i) => !i.combo_parent_item_id).map((i) => ({ name: nameOf(i.product_id), quantity: i.quantity })),
            ...tray.map((t) => ({ name: nameOf(t.product_id), quantity: t.quantity })),
          ];
          if (opts?.preview) return { ok: true, data: { orderId, items: list } };
          // A mudança da mesa feita aqui (nome, área, lugares) continua subindo, sem a ocupação por
          // esta conta, como nas junções. O resto (a conta e os itens dela) sai da fila e dos recusados:
          // a nuvem nunca gravou a conta, então nada foi cobrado.
          const strip = (e: SyncEvent): SyncEvent | null => {
            if (e.table !== 'dining_tables' || e.op !== 'UPDATE' || e.payload.current_order_id !== orderId) return e;
            return tableEditOnly(e);
          };
          const dropped = new Set(touching.filter((e) => e.table !== 'dining_tables').map((e) => e.id));
          // Chopp: a venda baixou o barril aqui, e o item nunca chegou ao banco. O volume volta ao
          // barril neste aparelho (sem desperdício: os itens são lançados de novo com o caixa, e a
          // venda nova baixa outra vez). Só aqui: nenhuma mudança da torneira entra na fila por
          // isto; a próxima mudança do barril feita aqui leva o volume certo (auditoria interna,
          // rodada 8 do PR #54).
          let kegTaps = s.kegTaps;
          for (const i of items) kegTaps = applyKegCancel(kegTaps, s.kegTapProducts, { ...i, status: 'PENDING' });
          // Registro do descarte: itens já lançados saem sem PIN de gerente e sem nada na nuvem. Sem
          // order_id (a conta não existe no banco); a conta, a mesa e os itens vão no metadata. O
          // banco aceita o registro sem gerente (tchefood_guard_audit_insert só barra gerente e
          // cashback) (auditoria interna, rodada 8 do PR #54).
          const tableLabel = s.tables.find((t) => t.id === order.table_id)?.label ?? null;
          const log: AuditLog = {
            ...buildAudit({
              order_id: null,
              performed_by_user_id: user.id,
              authorized_by_manager_id: null,
              action_type: 'LATE_ITEMS_DISCARDED',
              amount_impact: round2(-items.reduce((sum, i) => sum + i.total_item_price, 0)),
              reason: `Conta de itens atrasados descartada: ${tableLabel ? `a ${tableLabel}` : 'a mesa'} já era de outro cliente na nuvem. Itens para lançar de novo com o caixa: ${list.map((i) => `${i.name} × ${i.quantity}`).join(', ') || 'nenhum'}.`,
              metadata: {
                discarded_order_id: orderId,
                table_id: order.table_id,
                table: tableLabel,
                items: items.map((i) => ({ item_id: i.id, product_id: i.product_id, name: nameOf(i.product_id), quantity: i.quantity, total_item_price: i.total_item_price, status: i.status })),
                tray: tray.map((t) => ({ product_id: t.product_id, name: nameOf(t.product_id), quantity: t.quantity })),
                user_name: user.name,
                server_message: rejected.message,
              },
            }),
            whatsapp_alert_sent: false,
          };
          set({
            orders: s.orders.filter((o) => o.id !== orderId),
            orderItems: s.orderItems.filter((i) => i.order_id !== orderId),
            tray: s.tray.filter((t) => t.order_id !== orderId),
            kegTaps,
            auditLogs: [log, ...s.auditLogs],
            // A mesa que ainda mostra esta conta fica livre aqui até a próxima leitura da nuvem trazer
            // a conta que a ocupa lá.
            tables: s.tables.map((t) => (t.current_order_id === orderId ? { ...t, status: 'FREE' as const, current_order_id: null } : t)),
            outbox: [
              ...s.outbox.filter((e) => !dropped.has(e.id)).flatMap((e) => strip(e) ?? []),
              syncEvent('audit_logs', 'INSERT', log),
            ],
            syncRejected: (s.syncRejected ?? []).filter((r) => !dropped.has(r.event.id)).flatMap((r) => { const ev = strip(r.event); return ev ? [{ ...r, event: ev }] : []; }),
            lateItemsOrderIds: (s.lateItemsOrderIds ?? []).filter((id) => id !== orderId),
          });
          return { ok: true, data: { orderId, items: list } };
        },

        applyCloudStaff: (cloudStaff) => {
          const state = get();
          if (cloudStaff.some((u) => u.tenant_id !== state.tenant.id)) return fail('A equipe baixada não é da loja deste aparelho.');
          const pending = pendingRowKeys([...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)]);
          const before = new Set(state.staff.map((u) => u.id));
          const staff = mergeStaffWithPins(state.staff, cloudStaff, pending);
          const currentStillActive = staff.some((u) => u.id === state.currentUserId && u.active);
          set({
            staff,
            currentUserId: currentStillActive ? state.currentUserId : null,
            pullStatus: { ...(state.pullStatus ?? EMPTY_PULL_STATUS), cloud_staff_unknown: 0 },
          });
          return { ok: true, data: { added: staff.filter((u) => !before.has(u.id)).length } };
        },

        setPullError: (message, source = 'catalog') =>
          set((s) => ({ pullStatus: { ...(s.pullStatus ?? EMPTY_PULL_STATUS), last_error: message, last_error_source: source } })),
        setRefundError: (message) =>
          set((s) => ((s.pullStatus?.refund_error ?? null) === message ? {} : { pullStatus: { ...(s.pullStatus ?? EMPTY_PULL_STATUS), refund_error: message } })),
        setPlanError: (message) =>
          set((s) => ((s.pullStatus?.plan_error ?? null) === message ? {} : { pullStatus: { ...(s.pullStatus ?? EMPTY_PULL_STATUS), plan_error: message } })),
        setRefundSeq: (seq) => set((s) => ((s.pullStatus?.refund_seq ?? 0) >= seq ? {} : { pullStatus: { ...(s.pullStatus ?? EMPTY_PULL_STATUS), refund_seq: seq } })),

        setStorePlan: (plan) =>
          set((s) => {
            if (plan.tenant_id !== s.tenant.id) return {};
            // Mesmo plano: nada é gravado de novo (a leitura é de minuto em minuto).
            return JSON.stringify(plan) === JSON.stringify(s.storePlan) ? {} : { storePlan: plan };
          }),
        setDemoPlan: (plan) => set((s) => (isDemoStore(s) ? { demoPlan: plan } : {})),

        applyNfceOutcome: (orderId, outcome, nowMs = Date.now()) => {
          const state = get();
          if (!state.cloud || state.cloud.tenant_id !== state.tenant.id) return fail('Loja sem nuvem: a NFC-e real não se aplica.');
          const order = state.orders.find((o) => o.id === orderId);
          if (!order || order.status !== 'CLOSED') return fail('Comanda não encontrada ou não encerrada.');
          const prev = (state.nfceCloud ?? {})[orderId];
          const next = nextNfceRecord(orderId, prev, outcome, nowMs);
          // Emitente: só o que o servidor gravou junto do payload transmitido (nextNfceRecord); o cadastro
          // deste aparelho nunca entra no DANFE real.
          const record: NfceCloudRecord = next;
          // Situação fiscal da comanda só muda pelo documento (o upload ignora nfce_status/nfce_key).
          const fiscalChanged = record.status !== null && record.status !== (prev?.status ?? null);
          const keyed = record.status === 'authorized' || record.status === 'contingency' || record.status === 'cancelled';
          const mirrored: Order | null =
            fiscalChanged || (keyed && record.access_key && record.access_key !== order.nfce_key)
              ? { ...order, nfce_status: NFCE_ORDER_STATUS[record.status!], nfce_key: keyed && record.access_key ? record.access_key : order.nfce_key }
              : null;
          set((s) => ({
            nfceCloud: { ...(s.nfceCloud ?? {}), [orderId]: record },
            nfceForced: (s.nfceForced ?? []).filter((id) => id !== orderId),
            orders: mirrored ? s.orders.map((o) => (o.id === orderId ? mirrored : o)) : s.orders,
          }));
          return { ok: true, data: record };
        },

        requestNfceNow: (orderId) => {
          const state = get();
          if (!state.cloud) return fail('Conecte a loja à nuvem para emitir a NFC-e real.');
          const order = state.orders.find((o) => o.id === orderId);
          if (!order) return fail('Comanda não encontrada.');
          const rec = (state.nfceCloud ?? {})[orderId];
          if (rec?.status === 'cancelled' || (rec?.status === 'authorized' && !missingPrintData(rec))) return fail('Esta NFC-e já tem situação final no servidor.');
          // Nota nova só para venda feita com a NFC-e no plano; a que já existe no servidor continua podendo ser consultada e reenviada.
          if (!rec?.status && nfceStatusByPlan(state, order) === 'DISPENSADA') return fail('Esta venda foi feita num plano sem NFC-e.');
          const pending = ordersWithPendingEvents([...state.outbox, ...(state.syncRejected ?? []).map((r) => r.event)]);
          if (pending.has(orderId)) return fail('A conta ainda não terminou de subir para a nuvem (ou tem evento recusado). A NFC-e sai depois disso.');
          if (nfceCallNow({ ...state, nfceForced: [orderId] }, orderId, Date.now()) === null) return fail('Esta comanda não tem NFC-e a emitir.');
          set((s) => ({ nfceForced: [...(s.nfceForced ?? []).filter((id) => id !== orderId), orderId] }));
          return { ok: true, data: undefined };
        },

        ackSyncedEvents: (eventIds) => {
          if (eventIds.length === 0) return;
          const done = new Set(eventIds);
          set((s) => ({
            outbox: s.outbox.filter((e) => !done.has(e.id)),
            syncStatus: { last_success_at: nowISO(), last_error: null, last_error_at: null, blocked_event_id: null },
          }));
        },

        rejectSyncEvents: (rejections) => {
          if (rejections.length === 0) return;
          const byId = new Map(rejections.map((r) => [r.eventId, r]));
          const at = nowISO();
          set((s) => {
            const refused = s.outbox.filter((e) => byId.has(e.id));
            // Entrega já acertada ou cancelada na nuvem: a mudança daqui sai (não fica na lista).
            const dropped = refused.filter((e) => isFinalDeliveryRefusal(e, byId.get(e.id)!.message));
            // Registro do gerente da pendência do acerto recusado: o passo volta à pendência.
            let followUps = s.courierSettleFollowUps;
            for (const e of refused) {
              const back = restoreFollowUpOnRejection({ ...s, courierSettleFollowUps: followUps }, e, byId.get(e.id)!.message);
              if (back) followUps = back;
            }
            // Sangria do acerto recusada pela nuvem (GPT, rodada 12 do PR #54): a autorização e o
            // movimento saem deste aparelho (a nuvem não os tem; o caixa daqui não conta uma saída
            // que a nuvem não aceitou), e o passo volta à pendência acima. Refazer com o gerente
            // registra uma sangria só; nada sai da gaveta sozinho.
            const refusedWithdrawals = refused.filter((e) => e.table === 'audit_logs' && e.payload.action_type === 'CASH_WITHDRAWAL'
              && typeof (e.payload.metadata as Record<string, unknown> | null)?.courier_settlement_id === 'string');
            const logIds = new Set(refusedWithdrawals.map((e) => e.row_id));
            const movementIds = new Set(refusedWithdrawals
              .map((e) => (e.payload.metadata as Record<string, unknown>).movement_id)
              .filter((m): m is string => typeof m === 'string'));
            const isMovement = (e: SyncEvent) => e.table === 'cash_movements' && movementIds.has(e.row_id);
            const duplicate = refusedWithdrawals.find((e) => COURIER_STEP_ALREADY_DONE.test(byId.get(e.id)!.message));
            const notice = duplicate
              ? `${COURIER_WITHDRAWAL_DUPLICATE_NOTICE} (${byId.get(duplicate.id)!.message})`
              : dropped.length > 0 ? `${DELIVERY_REFUSAL_DROPPED} (${byId.get(dropped[0]!.id)!.message})` : null;
            return {
              ...(followUps !== s.courierSettleFollowUps ? { courierSettleFollowUps: followUps } : {}),
              ...(logIds.size > 0
                ? {
                    auditLogs: s.auditLogs.filter((l) => !logIds.has(l.id)),
                    cashMovements: s.cashMovements.filter((m) => !movementIds.has(m.id)),
                  }
                : {}),
              outbox: s.outbox.filter((e) => !byId.has(e.id) && !isMovement(e)),
              syncRejected: [
                ...(s.syncRejected ?? []).filter((r) => !isMovement(r.event)),
                ...refused
                  .filter((e) => !dropped.includes(e) && !logIds.has(e.row_id) && !isMovement(e))
                  .map((event) => ({ event, status: byId.get(event.id)!.status, message: byId.get(event.id)!.message, rejected_at: at })),
              ],
              ...(notice ? { syncStatus: { ...s.syncStatus, last_error: notice, last_error_at: at } } : {}),
            };
          });
        },

        parkLegacyTableReviews: () =>
          set((s) => {
            const parked = s.outbox.filter((e) => e.legacy_table_review);
            if (parked.length === 0) return {};
            const at = nowISO();
            return {
              outbox: s.outbox.filter((e) => !e.legacy_table_review),
              syncRejected: [...(s.syncRejected ?? []), ...parked.map((event) => ({ event, status: 409, message: LEGACY_TABLE_REVIEW_MESSAGE, rejected_at: at }))],
            };
          }),

        retryRejectedSync: (keep = []) =>
          set((s) => {
            const stay = new Set(keep);
            const all = s.syncRejected ?? [];
            // Reenviar é a decisão da pessoa: a mudança antiga da mesa sobe como está (sem a marca).
            const back = all.filter((r) => !stay.has(r.event.id)).map((r) => {
              if (!r.event.legacy_table_review) return r.event;
              const { legacy_table_review: _l, ...ev } = r.event;
              return ev;
            });
            if (back.length === 0) return {};
            // Voltam na frente: são mais antigos que tudo o que entrou na fila depois.
            back.sort((a, b) => a.created_at.localeCompare(b.created_at));
            return { outbox: [...back, ...s.outbox], syncRejected: all.filter((r) => stay.has(r.event.id)) };
          }),

        requeueRejectedEvents: (eventIds) =>
          set((s) => {
            const ids = new Set(eventIds);
            const all = s.syncRejected ?? [];
            const back = all.filter((r) => ids.has(r.event.id)).map((r) => r.event);
            if (back.length === 0) return {};
            back.sort((a, b) => a.created_at.localeCompare(b.created_at));
            return { outbox: [...back, ...s.outbox], syncRejected: all.filter((r) => !ids.has(r.event.id)) };
          }),

        confirmRejectedAuthorization: (eventId, managerPin) => {
          const rejected = (get().syncRejected ?? []).find((r) => r.event.id === eventId);
          if (!rejected) return fail('Evento recusado não encontrado.');
          const ev = rejected.event;
          const p = ev.payload;
          const kegChange = ev.table === 'keg_history' && ev.keg_change != null;
          if (!kegChange && (ev.table !== 'audit_logs' || typeof p.authorized_by_manager_id !== 'string')) {
            return fail('Este evento não espera PIN de gerente.');
          }
          if (!/^[0-9]{4}$/.test(managerPin)) return fail('O PIN tem 4 dígitos.');
          // Vale para a fila antiga (sem PIN) e para PIN trocado em outro aparelho
          // antes de a fila subir. O PIN atual pode ainda não estar neste aparelho
          // (a nuvem não desce a equipe), então quem confere é o servidor, com o
          // bloqueio de 3 erros. Aqui só se recusa o PIN de OUTRO gerente conhecido.
          const local = get().staff.find((u) => u.active && MANAGER_ROLES.includes(u.role) && u.pin_code === managerPin);
          if (local && local.id !== p.authorized_by_manager_id) {
            const who = get().staff.find((u) => u.id === p.authorized_by_manager_id)?.name ?? 'outro gerente';
            return fail(`Esta autorização foi dada por ${who}. Digite o PIN atual dessa pessoa.`);
          }
          set((s) => ({
            syncRejected: (s.syncRejected ?? []).map((r) =>
              r.event.id === eventId ? { ...r, event: { ...r.event, manager_pin: managerPin } } : r,
            ),
          }));
          return { ok: true, data: undefined };
        },

        approveRejectedItemPrice: (eventId, auth) => {
          const rejected = (get().syncRejected ?? []).find((r) => r.event.id === eventId);
          if (!rejected) return fail('Evento recusado não encontrado.');
          const ev = rejected.event;
          if (!isRejectedItemPrice(rejected)) return fail('Este evento não é um item recusado pelo preço.');
          const p = ev.payload;
          const orderId = String(p.order_id);
          const authRes = authorizeManager(auth, { orderId, action: 'PRICE_OVERRIDE' });
          if (!authRes.ok) return authRes;
          const user = currentUser()!;
          const product = get().products.find((x) => x.id === p.product_id);
          const log = buildAudit({
            order_id: orderId,
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            action_type: 'PRICE_OVERRIDE',
            amount_impact: 0,
            reason: auth.reason.trim(),
            metadata: {
              item_id: ev.row_id,
              product_id: p.product_id,
              product_name: product?.name ?? null,
              quantity: p.quantity,
              unit_price: p.unit_price,
              modifiers_unit_price: p.modifiers_unit_price,
              // O servidor prende a autorização ao item inteiro: sabores e adicionais também.
              half_product_ids: Array.isArray(p.half_product_ids) ? p.half_product_ids : [],
              modifier_option_ids: Array.isArray(p.modifier_option_ids) ? p.modifier_option_ids : [],
              server_message: rejected.message,
              waiter_name: user.name,
              manager_name: authRes.data.name,
            },
          });
          set((s) => ({
            auditLogs: [log, ...s.auditLogs],
            syncRejected: (s.syncRejected ?? []).filter((r) => r.event.id !== eventId),
            outbox: [managerAuthEvent(log, auth.managerPin), ev, ...s.outbox],
          }));
          return { ok: true, data: log };
        },

        revertRejectedDiscount: (eventId, managerAuth) => {
          const state = get();
          const rejected = (state.syncRejected ?? []).find((r) => r.event.id === eventId);
          if (!rejected || rejected.event.table !== 'orders' || rejected.event.op !== 'UPDATE') return fail('Conta recusada não encontrada.');
          if (!isTf012Rejection(rejected.message)) return fail('Esta recusa não é de desconto abaixo do reservado ou do já pago.');
          const revertible = revertibleRejectedDiscount(state, rejected);
          if (!revertible) return fail('A versão recusada não é a de uma troca de desconto deste aparelho: nada a desfazer aqui. Chame o gerente.');
          const orderId = rejected.event.row_id;
          const order = state.orders.find((o) => o.id === orderId);
          if (!order) return fail('Conta não encontrada neste aparelho.');
          if (order.status === 'CLOSED') return fail('A conta já foi fechada neste aparelho: chame o gerente para conferir com o cliente.');
          if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
          if (state.cashbackLedger.some((e) => e.order_id === orderId && e.entry_type === 'REDEEM')) {
            return fail('Esta conta usou cashback (que entra no desconto): chame o gerente para conferir.');
          }
          const own = toCents(Number(rejected.event.payload.discount_amount ?? Number.NaN));
          if (!Number.isFinite(own)) return fail('A recusa não traz o desconto desta conta.');
          // O desconto de antes: o da autorização da troca recusada.
          const before = revertible.before;
          // Versões da conta na fila: as que levam este desconto passam ao de antes; as de antes já estão certas.
          // Outro desconto (outra troca depois): o gerente decide.
          const queued = state.outbox.filter((e) => e.table === 'orders' && e.row_id === orderId && e.payload.discount_amount !== undefined);
          if (queued.some((e) => ![own, toCents(before)].includes(toCents(Number(e.payload.discount_amount))))) {
            return fail('Há outra troca de desconto desta conta na fila: chame o gerente.');
          }
          // Volta o desconto (às vezes para cima, se a troca recusada o baixou): sempre com o PIN do gerente.
          const authRes = authorizeManager(managerAuth, { orderId, action: 'DISCOUNT_APPLIED' });
          if (!authRes.ok) return authRes;
          const user = currentUser()!;
          const reverted = applyOrderTotals({ ...order, discount_amount: before }, state.orderItems, state.payments);
          // Registro só deste aparelho: no servidor o desconto nunca mudou (a troca foi recusada).
          const log = buildAudit({
            order_id: orderId,
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            action_type: 'DISCOUNT_APPLIED',
            amount_impact: round2(reverted.total_amount - order.total_amount),
            reason: managerAuth.reason.trim(),
            metadata: {
              table: tableLabel(order.table_id),
              discount_before: own / 100,
              discount_after: before,
              reverts_audit_id: revertible.audit.id,
              server_rejected: rejected.message,
              local_only: true,
              waiter_name: user.name,
              manager_name: authRes.data.name,
            },
          });
          set((s) => ({
            auditLogs: [log, ...s.auditLogs],
            orders: s.orders.map((o) => (o.id === orderId ? reverted : o)),
            syncRejected: (s.syncRejected ?? []).filter((r) => r.event.id !== eventId),
            outbox: [
              ...s.outbox.map((e) => (e.table === 'orders' && e.row_id === orderId && e.payload.discount_amount !== undefined && toCents(Number(e.payload.discount_amount)) === own
                ? { ...e, payload: { ...e.payload, discount_amount: before } }
                : e)),
              syncEvent('orders', 'UPDATE', reverted),
            ],
          }));
          return { ok: true, data: { discount: before } };
        },

        adoptCloudDiscount: (eventId, auth) => {
          const rejected = (get().syncRejected ?? []).find((r) => r.event.id === eventId);
          if (!rejected || rejected.event.table !== 'orders') return fail('Conta recusada não encontrada.');
          const cloud = cloudDiscountOf(rejected.message);
          if (cloud === null) return fail('Esta recusa não é de desconto diferente na nuvem.');
          const orderId = rejected.event.row_id;
          const order = get().orders.find((o) => o.id === orderId);
          if (!order) return fail('Conta não encontrada neste aparelho.');
          // Cobrança começada antes da recusa: o saldo não muda até a resposta da maquininha
          // ser registrada (senão o pagamento aprovado passaria do saldo novo).
          if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
          // A conta recusada leva o desconto da nuvem. As mudanças seguintes dela (que
          // esperavam a recusa) são refeitas em ordem, como o banco as aplica, a partir do
          // desconto já refeito da anterior: quando o aparelho limitou o desconto ao bruto
          // (cancelamento, tirar os 10%), o banco limita o dele ao mesmo bruto, sem levar a
          // diferença do aparelho (com nuvem 5 e aparelho 7, cancelar até bruto 6 fica 5 no
          // banco, não 4); outra mudança leva a mesma diferença, limitada ao bruto.
          let prevOwn = toCents(Number(rejected.event.payload.discount_amount ?? order.discount_amount));
          let prevNew = toCents(cloud);
          const rebase = (own: number, gross: number | null): number => {
            const clamped = gross !== null && own < prevOwn && own === gross;
            let cents = clamped ? Math.min(prevNew, gross) : Math.max(prevNew + own - prevOwn, 0);
            if (gross !== null) cents = Math.min(cents, gross);
            prevOwn = own;
            prevNew = cents;
            return cents;
          };
          // P1-01 da rodada 5 do GPT: troca de desconto autorizada que ficou na fila atrás da
          // recusa. A autorização dela descreve a troca a partir do desconto velho deste
          // aparelho; mudar os valores dela em silêncio reusaria o PIN do gerente para outra
          // troca. O gerente confirma de novo com o PIN: cada troca da fila vira uma
          // autorização nova, do desconto refeito até o valor que o gerente digitou (o desconto
          // manual é o valor final, não uma diferença). A autorização original fica no
          // histórico deste aparelho, e a nova aponta para ela (replaces_audit_id).
          const queuedAuths = get().outbox.filter(
            (e) => e.table === 'audit_logs' && e.payload.order_id === orderId && e.payload.action_type === 'DISCOUNT_APPLIED',
          );
          let manager: StaffUser | null = null;
          if (queuedAuths.length > 0) {
            if (!auth) return fail(CLOUD_DISCOUNT_NEEDS_MANAGER);
            const authRes = authorizeManager(auth, { orderId, action: 'DISCOUNT_APPLIED' });
            if (!authRes.ok) return authRes;
            manager = authRes.data;
          }
          const user = currentUser();
          if (manager && !user) return fail('Sessão expirada. Faça login novamente.');
          const reauthorized: AuditLog[] = [];
          let manualTarget: number | null = null;
          // Achado do Codex em f793339: resgate de cashback na fila atrás da recusa. O banco
          // calcula o valor com a conta dele (teto de 50% do total com o desconto da nuvem) e
          // recusa outro valor; o resgate é refeito com a conta refeita até ali, e a baixa dos
          // créditos deste aparelho acompanha. As versões seguintes da conta levam o valor novo.
          const rejectedPayload = rejected.event.payload as Partial<Order>;
          const own0 = toCents(Number(rejectedPayload.discount_amount ?? order.discount_amount));
          let lastTotal: number | null =
            typeof rejectedPayload.total_amount === 'number' ? toCents(rejectedPayload.total_amount) + own0 - toCents(cloud) : null;
          let lastRemaining: number | null =
            typeof rejectedPayload.remaining_balance === 'number' ? toCents(rejectedPayload.remaining_balance) + own0 - toCents(cloud) : null;
          let ledger = get().cashbackLedger;
          const redeemFixes: { auditId: UUID; amount: number; before: number }[] = [];
          let redeemError: string | null = null;
          const now = new Date();
          // P1-01 da rodada 6 do GPT: os estornos feitos aqui nesta conta (espelho) foram
          // calculados com o resgate e o desconto antigos. São refeitos em ordem, como o banco
          // vai gravá-los: em cada versão da conta, o que o desconto refeito ficar abaixo do
          // cashback ainda usado volta ao cliente. Estorno já aceito pela nuvem fica como está.
          const queueIds = new Set(get().outbox.map((e) => e.id));
          const localRedeem = get().cashbackLedger.find((e) => e.order_id === orderId && e.entry_type === 'REDEEM');
          // P1-01 da rodada 7 do GPT: o resgate está na fila (ou recusado) pelo registro que o
          // evento leva (row_id), não pelo id do evento. Enquanto ele não sobe, o banco não tem o
          // resgate: os estornos só contam a partir do ponto da fila em que ele entra.
          const redeemQueued =
            !!localRedeem &&
            [...get().outbox, ...(get().syncRejected ?? []).map((r) => r.event)].some(
              (e) => e.table === 'cashback_ledger' && e.op === 'INSERT' && e.payload.entry_type === 'REDEEM' && e.row_id === localRedeem.id,
            );
          const refundGroups = new Map<UUID, CashbackLedgerEntry[]>();
          for (const r of get().cashbackLedger) {
            if (r.order_id !== orderId || !isCashbackRefund(r) || !r.source_event_id || !queueIds.has(r.source_event_id)) continue;
            refundGroups.set(r.source_event_id, [...(refundGroups.get(r.source_event_id) ?? []), r]);
          }
          const rebuiltRefundIds = new Set<UUID>();
          const rebuiltLogs: AuditLog[] = [];
          let net: number | null =
            localRedeem && !redeemQueued
              ? toCents(localRedeem.amount) -
                get().cashbackLedger
                  .filter((r) => r.order_id === orderId && isCashbackRefund(r) && !(r.source_event_id && refundGroups.has(r.source_event_id)))
                  .reduce((sum, r) => sum + toCents(r.amount), 0)
              : null;
          let lastCause: AuditLog | null = null;
          const outbox = get().outbox.flatMap((e): SyncEvent[] => {
            if (e.table === 'audit_logs' && e.payload.order_id === orderId && ['ITEM_CANCELED', 'SERVICE_FEE_REMOVED'].includes(String(e.payload.action_type))) {
              lastCause = e.payload as unknown as AuditLog;
            }
            if (e.table === 'cashback_ledger' && e.op === 'INSERT' && e.cashback_redeem && !e.cashback_redeem.legacy_predebited && e.payload.order_id === orderId) {
              const entry = (ledger.find((x) => x.id === e.row_id) ?? e.payload) as CashbackLedgerEntry;
              const old = toCents(Number(entry.amount));
              if (lastTotal === null || lastRemaining === null) {
                redeemError = 'Esta conta tem resgate de cashback na fila e a conta recusada não traz o total. Chame o suporte.';
                return [e];
              }
              const sources = entry.redeem_sources ?? [];
              const reverted = ledger
                .filter((x) => x.id !== entry.id)
                .map((x) => {
                  const back = sources.filter((src) => src.source_id === x.id).reduce((sum, src) => sum + toCents(src.amount), 0);
                  return back ? { ...x, remaining_amount: (toCents(x.remaining_amount) + back) / 100 } : x;
                });
              const amount = cashbackUsable(availableCashback(reverted, entry.customer_id, now), {
                total_amount: lastTotal / 100,
                remaining_balance: lastRemaining / 100,
              });
              const cents = toCents(amount);
              if (cents <= 0) {
                redeemError = 'Com o desconto da nuvem esta conta não tem mais espaço para o cashback resgatado aqui. O desconto da nuvem não é adotado: chame o gerente para conferir a conta com o cliente.';
                return [e];
              }
              let fixed: CashbackLedgerEntry;
              try {
                fixed = { ...entry, amount, redeem_sources: cashbackFifoSources(reverted, entry.customer_id, amount, now) };
                ledger = [...consumeCashbackFifo(reverted, entry.customer_id, amount, now), fixed];
              } catch (err) {
                redeemError = (err as Error).message;
                return [e];
              }
              if (cents !== old) redeemFixes.push({ auditId: e.cashback_redeem.audit_id, amount: cents, before: prevNew });
              net = cents;
              // A versão seguinte da conta leva o resgate antigo no desconto: vale o novo.
              prevOwn += old - cents;
              // P1-02 da rodada 6 do GPT: com a origem refeita (um crédito pode ter vencido e
              // o resgate passar a sair de um estorno de outra conta), a espera da fila também.
              const { depends_on_event_ids: _oldDeps, ...rest } = e;
              void _oldDeps;
              const deps = refundDependencies(ledger, fixed.redeem_sources ?? [], orderId, get().outbox);
              return [{ ...rest, ...(deps.length ? { depends_on_event_ids: deps } : {}), payload: { ...e.payload, amount, redeem_sources: fixed.redeem_sources } }];
            }
            if (manager && queuedAuths.includes(e)) {
              const original = e.payload as unknown as AuditLog;
              const after = toCents(Number(original.metadata?.discount_after));
              manualTarget = after;
              // A nuvem já tem esse desconto: não há troca a autorizar.
              if (after === prevNew) return [];
              const log = buildAudit({
                order_id: orderId,
                performed_by_user_id: user!.id,
                authorized_by_manager_id: manager.id,
                action_type: 'DISCOUNT_APPLIED',
                amount_impact: (prevNew - after) / 100,
                reason: auth!.reason.trim(),
                metadata: {
                  ...(original.metadata ?? {}),
                  discount_before: prevNew / 100,
                  discount_after: after / 100,
                  replaces_audit_id: original.id,
                  original_discount_before: original.metadata?.discount_before ?? null,
                  original_discount_after: original.metadata?.discount_after ?? null,
                  waiter_name: user!.name,
                  manager_name: manager.name,
                },
              });
              reauthorized.push(log);
              return [managerAuthEvent(log, auth!.managerPin)];
            }
            if (e.table !== 'orders' || e.row_id !== orderId || typeof e.payload.discount_amount !== 'number') return [e];
            const p = e.payload as Partial<Order>;
            const gross =
              typeof p.subtotal_items === 'number' && typeof p.service_fee_amount === 'number'
                ? toCents(p.subtotal_items) + toCents(p.service_fee_amount)
                : null;
            const own = toCents(p.discount_amount!);
            const before = prevNew;
            let cents: number;
            if (manualTarget !== null && own === manualTarget) {
              // A versão da conta que leva o desconto que o gerente digitou: vale o valor dele.
              cents = gross !== null ? Math.min(own, gross) : own;
              prevOwn = own;
              prevNew = cents;
              manualTarget = null;
            } else {
              cents = rebase(own, gross);
            }
            if (typeof p.total_amount === 'number') lastTotal = toCents(p.total_amount) + own - cents;
            if (typeof p.remaining_balance === 'number') lastRemaining = toCents(p.remaining_balance) + own - cents;
            if (net !== null) {
              const refundCents = cashbackRefundCents(net, before, cents);
              const group = refundGroups.get(e.id) ?? [];
              const oldCents = group.reduce((sum, r) => sum + toCents(r.amount), 0);
              const oldLogs = get().auditLogs.filter((l) => (l.action_type === 'CASHBACK_REFUNDED' || l.action_type === 'CASHBACK_REFUND_HELD') && group.some((r) => r.id === l.metadata?.refund_id));
              if (group.length && refundCents !== oldCents && group.some((r) => r.entry_type === 'REFUND' && toCents(r.remaining_amount) < toCents(r.amount))) {
                redeemError = 'O cashback devolvido nesta conta já foi usado em outro resgate neste aparelho, e com o desconto da nuvem a devolução muda de valor. O desconto da nuvem não é adotado: chame o gerente para conferir com o cliente.';
              } else if (group.length && refundCents === oldCents) {
                // Mesmo valor: o espelho fica como está.
              } else if (group.length || refundCents > 0) {
                const causeId = oldLogs[0]?.metadata?.cause_audit_id;
                const cause = get().auditLogs.find((l) => l.id === causeId) ?? lastCause;
                ledger = ledger.filter((r) => !group.some((g) => g.id === r.id));
                for (const r of group) rebuiltRefundIds.add(r.id);
                const redeem = ledger.find((r) => r.order_id === orderId && r.entry_type === 'REDEEM');
                if (refundCents > 0 && cause && redeem) {
                  const ts = group[0]?.created_at ?? cause.created_at;
                  const mirror = buildRefundMirror(ledger, redeem, order, before / 100, cents / 100, refundCents, ts, cause);
                  ledger = [...ledger, ...mirror.refunds.map((r) => ({ ...r, source_event_id: e.id }))];
                  rebuiltLogs.push(
                    ...mirror.refundLogs.map((l) => ({
                      ...l,
                      metadata: { ...(l.metadata ?? {}), amount_before_cloud_discount: group.length ? oldCents / 100 : null, replaces_refund_ids: group.map((r) => r.id) },
                    })),
                  );
                }
              }
              net -= refundCents;
            }
            if (e.table === 'orders') lastCause = null;
            return [{ ...e, payload: { ...e.payload, discount_amount: cents / 100 } }];
          });
          if (redeemError) return fail(redeemError);
          const localCents = rebase(toCents(order.discount_amount), toCents(order.subtotal_items) + toCents(order.service_fee_amount));
          const recalculated = applyOrderTotals({ ...order, discount_amount: localCents / 100 }, get().orderItems, get().payments);
          if (toCents(recalculated.total_amount) < toCents(order.paid_amount)) {
            return fail('Com o desconto da nuvem a conta fica abaixo do já pago neste aparelho. Chame o gerente para conferir os pagamentos.');
          }
          // Conta fechada aqui sem internet com o desconto deste aparelho: com o desconto menor
          // da nuvem ficaria fechada com saldo (não dá para cobrar a diferença, e o banco não
          // aceita fechar com saldo). Não adota: o gerente confere com o cliente.
          if (order.status === 'CLOSED' && toCents(recalculated.remaining_balance) > 0) {
            return fail(
              `Esta conta já foi fechada neste aparelho com o desconto daqui. Com o desconto da nuvem ficariam faltando ${formatBRL(recalculated.remaining_balance)}, que não foram cobrados. O desconto da nuvem não é adotado: a conta segue nos recusados para o gerente conferir com o cliente.`,
            );
          }
          set((s) => ({
            orders: s.orders.map((o) => (o.id === orderId ? recalculated : o)),
            outbox: [{ ...rejected.event, payload: { ...rejected.event.payload, discount_amount: cloud } }, ...outbox],
            syncRejected: (s.syncRejected ?? []).filter((r) => r.event.id !== eventId),
            ...(reauthorized.length || redeemFixes.length || rebuiltRefundIds.size || rebuiltLogs.length
              ? {
                  auditLogs: [
                    ...[...reauthorized].reverse(),
                    ...[...rebuiltLogs].reverse(),
                    ...s.auditLogs.filter((l) => !((l.action_type === 'CASHBACK_REFUNDED' || l.action_type === 'CASHBACK_REFUND_HELD') && rebuiltRefundIds.has(String(l.metadata?.refund_id)))).map((l) => {
                      const fix = redeemFixes.find((f) => f.auditId === l.id);
                      if (!fix) return l;
                      return {
                        ...l,
                        amount_impact: -fix.amount / 100,
                        metadata: {
                          ...(l.metadata ?? {}),
                          amount: fix.amount / 100,
                          discount_before: fix.before / 100,
                          discount_after: (fix.before + fix.amount) / 100,
                          amount_before_cloud_discount: l.metadata?.amount ?? null,
                        },
                      };
                    }),
                  ],
                }
              : {}),
            ...(localRedeem
              ? {
                  cashbackLedger: ledger,
                  loyaltyCustomers: s.loyaltyCustomers.map((c) =>
                    ledger.some((x) => x.customer_id === c.id && x.order_id === orderId && x.entry_type === 'REDEEM')
                      ? { ...c, cashback_balance: balanceCashback(ledger, c.id, now) }
                      : c,
                  ),
                }
              : {}),
          }));
          return { ok: true, data: cloud };
        },

        undoRejectedCashbackRedeem: (eventId, cloud) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada.');
          const rejected = (get().syncRejected ?? []).find((r) => r.event.id === eventId);
          if (!rejected || rejected.event.table !== 'cashback_ledger' || !rejected.event.cashback_redeem) return fail('Resgate de cashback recusado não encontrado.');
          const orderId = String(rejected.event.payload.order_id);
          const order = get().orders.find((o) => o.id === orderId);
          if (!order) return fail('Conta não encontrada neste aparelho.');
          // Cobrança começada antes da recusa: o saldo não muda até a resposta da maquininha.
          if (activeCharge(orderId)) return fail(CHARGE_LOCK_ERROR);
          const redeem = get().cashbackLedger.find((e) => e.id === rejected.event.row_id && e.entry_type === 'REDEEM');
          const redeemLog = get().auditLogs.find((l) => l.id === rejected.event.cashback_redeem!.audit_id);
          const amount = toCents(Number(redeem?.amount ?? rejected.event.payload.amount));
          const before = redeemLog ? Number(redeemLog.metadata?.discount_before) : NaN;
          if (!Number.isFinite(before)) return fail('O registro do resgate não traz o desconto de antes. Chame o suporte.');
          // Estornos feitos aqui nesta conta (cancelamento, tirar os 10%) saíram deste resgate,
          // que o banco não concedeu: somem junto. Se já foram usados em outro resgate, não dá.
          const refunds = get().cashbackLedger.filter((e) => e.order_id === orderId && isCashbackRefund(e));
          if (refunds.some((r) => r.entry_type === 'REFUND' && toCents(r.remaining_amount) < toCents(r.amount))) {
            return fail('O cashback devolvido nesta conta já foi usado em outro resgate neste aparelho. Desfaça aquele resgate primeiro ou chame o gerente para conferir com o cliente.');
          }
          // A conta e as versões dela na fila voltam ao desconto sem o cashback, em ordem, como
          // o banco as aplica (o mesmo cálculo de "usar o desconto da nuvem"): quando o aparelho
          // limitou o desconto ao bruto, fica o desconto anterior limitado ao mesmo bruto.
          let prevOwn = toCents(before) + amount;
          let prevNew = toCents(before);
          const rebase = (own: number, gross: number | null): number => {
            const clamped = gross !== null && own < prevOwn && own === gross;
            let cents = clamped ? Math.min(prevNew, gross) : Math.max(prevNew + own - prevOwn, 0);
            if (gross !== null) cents = Math.min(cents, gross);
            prevOwn = own;
            prevNew = cents;
            return cents;
          };
          const outbox = get().outbox.map((e): SyncEvent => {
            if (e.table !== 'orders' || e.row_id !== orderId || typeof e.payload.discount_amount !== 'number') return e;
            const p = e.payload as Partial<Order>;
            const gross =
              typeof p.subtotal_items === 'number' && typeof p.service_fee_amount === 'number' ? toCents(p.subtotal_items) + toCents(p.service_fee_amount) : null;
            const own = toCents(p.discount_amount!);
            const cents = rebase(own, gross);
            return {
              ...e,
              payload: {
                ...e.payload,
                discount_amount: cents / 100,
                ...(typeof p.total_amount === 'number' ? { total_amount: (toCents(p.total_amount) + own - cents) / 100 } : {}),
                ...(typeof p.remaining_balance === 'number' ? { remaining_balance: (toCents(p.remaining_balance) + own - cents) / 100 } : {}),
              },
            };
          });
          const localCents = rebase(toCents(order.discount_amount), toCents(order.subtotal_items) + toCents(order.service_fee_amount));
          const recalculated = applyOrderTotals({ ...order, discount_amount: localCents / 100 }, get().orderItems, get().payments);
          if (order.status === 'CLOSED' && toCents(recalculated.remaining_balance) > 0) {
            return fail(
              `Esta conta já foi fechada neste aparelho com o cashback. Sem ele ficariam faltando ${formatBRL(recalculated.remaining_balance)}, que não foram cobrados. A conta segue nos recusados para o gerente conferir com o cliente.`,
            );
          }
          const refundIds = new Set(refunds.map((r) => r.id));
          const customerId = redeem?.customer_id ?? String(rejected.event.payload.customer_id);
          const ts = nowISO();
          const rest = get().cashbackLedger.filter((e) => e.id !== redeem?.id && !refundIds.has(e.id));
          const sources = redeem?.redeem_sources ?? null;
          const proven = sources !== null && sources.length > 0 && sources.every((src) => src.source_id !== null)
            && sources.reduce((sum, src) => sum + toCents(src.amount), 0) === amount
            && sources.every((src) => rest.some((e) => e.id === src.source_id && e.customer_id === customerId));
          let ledger: CashbackLedgerEntry[];
          let reconciled: Record<string, unknown> = {};
          if (proven) {
            // Resgate desta versão: os créditos voltam ao que eram antes dele, pela lista de origens.
            ledger = rest.map((x) => {
              const back = sources.filter((src) => src.source_id === x.id).reduce((sum, src) => sum + toCents(src.amount), 0);
              return back ? { ...x, remaining_amount: (toCents(x.remaining_amount) + back) / 100 } : x;
            });
          } else {
            // Resgate da versão anterior (P0-01 da rodada 10 do GPT): sem a lista de origens,
            // somar o valor de volta a um crédito qualquer inventa saldo, e deixar como está
            // perde o que foi baixado. O extrato do cliente vem da nuvem, lido agora.
            if (!cloud) {
              return fail('Este resgate é da versão anterior do aparelho e não diz de quais créditos saiu. Para desfazer, o aparelho confere o extrato do cliente na nuvem: conecte à internet e toque de novo.');
            }
            const cloudLedger = cloud.cashbackLedger.filter((e) => e.customer_id === customerId && e.tenant_id === order.tenant_id);
            if (!cloud.loyaltyCustomers.some((c) => c.id === customerId && c.tenant_id === order.tenant_id)) {
              return fail('O cliente deste resgate não foi encontrado na nuvem. Nada foi alterado; chame o gerente para conferir com o cliente.');
            }
            if (cloudLedger.some((e) => e.entry_type === 'REDEEM' && e.order_id === orderId)) {
              return fail('A nuvem já tem um resgate para esta conta. Nada foi alterado; toque em Sincronizar agora e confira a conta.');
            }
            // Baixa que subiu da versão anterior sem o resgate: não há como provar a qual
            // resgate pertence. Nada muda aqui; o recusado fica para o gerente conciliar.
            const orphan = cashbackOrphanCents(cloudLedger, customerId);
            if (orphan > 0) {
              return fail(
                `Na nuvem, ${formatBRL(orphan / 100)} do cashback deste cliente já foram baixados sem resgate (versão anterior do aparelho). Não dá para desfazer sem conferir de qual resgate é: nada foi alterado e a conta segue nos recusados para o gerente conciliar com o cliente.`,
              );
            }
            // Outros resgates do mesmo cliente ainda recusados aqui continuam aplicados neste
            // aparelho: saem de novo do extrato da nuvem (pela lista de origens ou, sem ela,
            // do mais antigo para o mais novo). Qualquer outro lançamento do extrato do cliente
            // ainda não aceito pela nuvem: espera (o extrato da nuvem ainda não o tem).
            const otherRejected = (get().syncRejected ?? []).filter(
              (r) => r.event.id !== eventId && r.event.table === 'cashback_ledger' && r.event.cashback_redeem && r.event.payload.customer_id === customerId,
            );
            const heldOrders = new Set([orderId, ...otherRejected.map((r) => String(r.event.payload.order_id))]);
            const unsettled = [...get().outbox, ...(get().syncRejected ?? []).map((r) => r.event)].some(
              (e) =>
                e.id !== eventId &&
                !otherRejected.some((r) => r.event.id === e.id) &&
                !(e.depends_on_order_id && heldOrders.has(e.depends_on_order_id)) &&
                // Só o extrato conta: o cadastro do cliente (loyalty_customers) não muda saldo,
                // que o banco calcula pelo extrato.
                e.table === 'cashback_ledger' && e.payload.customer_id === customerId,
            );
            if (unsettled) {
              return fail('Há outra operação de cashback deste cliente esperando a nuvem. Nada foi alterado; toque em Sincronizar agora e tente de novo.');
            }
            let fromCloud: CashbackLedgerEntry[] = cloudLedger;
            for (const r of otherRejected) {
              const other = get().cashbackLedger.find((e) => e.id === r.event.row_id && e.entry_type === 'REDEEM');
              const v = toCents(Number(other?.amount ?? r.event.payload.amount));
              const otherSources = other?.redeem_sources ?? null;
              try {
                if (otherSources && otherSources.length > 0 && otherSources.every((src) => src.source_id !== null)) {
                  fromCloud = fromCloud.map((x) => {
                    const out = otherSources.filter((src) => src.source_id === x.id).reduce((sum, src) => sum + toCents(src.amount), 0);
                    if (out > toCents(x.remaining_amount)) throw new Error('crédito');
                    return out ? { ...x, remaining_amount: (toCents(x.remaining_amount) - out) / 100 } : x;
                  });
                  if (otherSources.some((src) => !fromCloud.some((x) => x.id === src.source_id))) throw new Error('crédito');
                } else {
                  fromCloud = consumeCashbackFifo(fromCloud, customerId, v / 100, new Date(other?.created_at ?? ts));
                }
              } catch {
                return fail('Outro resgate recusado deste cliente não fecha com o extrato da nuvem. Nada foi alterado; chame o gerente para conciliar com o cliente.');
              }
              if (other) fromCloud = [...fromCloud, other];
            }
            // Reaplicados acima (os resgates e os estornos locais das outras contas recusadas
            // saem da troca e voltam pelo que foi reaplicado).
            const localOthers = rest.filter((e) => e.customer_id !== customerId);
            const keptOtherRows = rest.filter(
              (e) => e.customer_id === customerId && e.order_id !== null && heldOrders.has(e.order_id) && e.entry_type !== 'REDEEM',
            );
            ledger = [...localOthers, ...fromCloud, ...keptOtherRows];
            reconciled = {
              legacy_redeem: true,
              reconciled_with_cloud_at: ts,
              cloud_orphan_cents: orphan,
              local_balance_before: balanceCashback(get().cashbackLedger, customerId, new Date(ts)),
            };
          }
          set((s) => ({
            orders: s.orders.map((o) => (o.id === orderId ? recalculated : o)),
            outbox,
            syncRejected: (s.syncRejected ?? []).filter((r) => r.event.id !== eventId),
            cashbackLedger: ledger,
            loyaltyCustomers: s.loyaltyCustomers.map((c) => (c.id === customerId ? { ...c, cashback_balance: balanceCashback(ledger, c.id, new Date(ts)) } : c)),
            // O registro do resgate fica no histórico deste aparelho, sem valor e marcado como
            // recusado pela nuvem; os estornos que saíram dele somem com eles.
            auditLogs: s.auditLogs
              .filter((l) => !((l.action_type === 'CASHBACK_REFUNDED' || l.action_type === 'CASHBACK_REFUND_HELD') && refundIds.has(String(l.metadata?.refund_id))))
              .map((l) =>
                l.id === redeemLog!.id
                  ? {
                      ...l,
                      amount_impact: 0,
                      metadata: { ...(l.metadata ?? {}), rejected_by_cloud: rejected.message, undone_at: ts, undone_by_user_id: user.id, ...reconciled },
                    }
                  : l,
              ),
          }));
          return { ok: true, data: amount / 100 };
        },

        openCashSession: (openingFloat) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!CASH_ROLES.includes(user.role)) return fail('Só caixa, gerente ou proprietário abre o caixa.');
          if (!validCashAmount(openingFloat, true)) return fail('Informe o fundo de troco (pode ser R$ 0,00).');
          if (get().cashSessions.some((c) => c.status === 'OPEN')) return fail('Já existe um caixa aberto.');
          const session: CashSession = {
            id: uuid(),
            tenant_id: get().tenant.id,
            opened_by_user_id: user.id,
            opened_at: nowISO(),
            opening_float: round2(openingFloat),
            status: 'OPEN',
            closed_by_user_id: null,
            closed_at: null,
            counted_cash: null,
            expected_cash: null,
            difference: null,
            closing_notes: null,
            closing_authorized_by_manager_id: null,
          };
          let duplicated = false;
          set((s) => {
            // Dois toques seguidos não abrem dois caixas.
            if (s.cashSessions.some((c) => c.status === 'OPEN')) {
              duplicated = true;
              return {};
            }
            return { cashSessions: [session, ...s.cashSessions], outbox: [...s.outbox, syncEvent('cash_sessions', 'INSERT', session)] };
          });
          if (duplicated) return fail('Já existe um caixa aberto.');
          return { ok: true, data: session };
        },

        addCashSupply: (amount, reason) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!CASH_ROLES.includes(user.role)) return fail('Só caixa, gerente ou proprietário movimenta o caixa.');
          const open = get().cashSessions.find((c) => c.status === 'OPEN');
          if (!open) return fail('Abra o caixa primeiro.');
          if (!validCashAmount(amount)) return fail('Informe um valor maior que zero.');
          const why = reason.trim();
          if (why.length < MIN_REASON_LENGTH) return fail(`Informe o motivo (mínimo ${MIN_REASON_LENGTH} caracteres).`);
          const movement: CashMovement = {
            id: uuid(),
            tenant_id: get().tenant.id,
            session_id: open.id,
            type: 'SUPPLY',
            amount: round2(amount),
            reason: why,
            performed_by_user_id: user.id,
            authorized_by_manager_id: null,
            created_at: nowISO(),
          };
          set((s) => ({ cashMovements: [...s.cashMovements, movement], outbox: [...s.outbox, syncEvent('cash_movements', 'INSERT', movement)] }));
          return { ok: true, data: movement };
        },

        addCashWithdrawal: (amount, auth, meta) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!CASH_ROLES.includes(user.role)) return fail('Só caixa, gerente ou proprietário movimenta o caixa.');
          const open = get().cashSessions.find((c) => c.status === 'OPEN');
          if (!open) return fail('Abra o caixa primeiro.');
          if (!validCashAmount(amount)) return fail('Informe um valor maior que zero.');
          const inDrawer = cashSummary(open, get().payments, get().cashMovements).expected;
          if (toCents(amount) > toCents(inDrawer)) return fail(`Não há esse valor na gaveta. Esperado agora: ${formatBRL(inDrawer)}.`);
          const authRes = authorizeManager(auth, { orderId: null, action: 'CASH_WITHDRAWAL' });
          if (!authRes.ok) return authRes;
          const ts = nowISO();
          const movement: CashMovement = {
            id: uuid(),
            tenant_id: get().tenant.id,
            session_id: open.id,
            type: 'WITHDRAWAL',
            amount: round2(amount),
            reason: auth.reason.trim(),
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            created_at: ts,
          };
          const log: AuditLog = {
            id: uuid(),
            tenant_id: get().tenant.id,
            order_id: null,
            performed_by_user_id: user.id,
            authorized_by_manager_id: authRes.data.id,
            action_type: 'CASH_WITHDRAWAL',
            amount_impact: -movement.amount,
            reason: movement.reason,
            whatsapp_alert_sent: false,
            metadata: { movement_id: movement.id, session_id: open.id, ...(meta ? { courier_settlement_id: meta.courier_settlement_id } : {}) },
            created_at: ts,
          };
          set((s) => ({
            cashMovements: [...s.cashMovements, movement],
            auditLogs: [log, ...s.auditLogs],
            // A autorização sobe antes: o banco só aceita a sangria com ela já gravada.
            outbox: [...s.outbox, managerAuthEvent(log, auth.managerPin), syncEvent('cash_movements', 'INSERT', movement)],
          }));
          return { ok: true, data: movement };
        },

        closeCashSession: (countedCash, notes, auth, machineCounted) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!CASH_ROLES.includes(user.role)) return fail('Só caixa, gerente ou proprietário fecha o caixa.');
          const open = get().cashSessions.find((c) => c.status === 'OPEN');
          if (!open) return fail('Não há caixa aberto.');
          if (!validCashAmount(countedCash, true)) return fail('Informe quanto dinheiro foi contado na gaveta.');
          const ts = nowISO();
          const summary = cashSummary(open, get().payments, get().cashMovements, new Date(ts));
          // Maquininha separada: a diferença só avisa (o dinheiro está na conta da maquininha, não na gaveta). Loja com a
          // integrada não manda estes campos.
          const machine = externalSales(open, get().payments, new Date(ts));
          const hasMachine = !hasModule(get(), 'tef') || machine.count > 0;
          const machineValue = machineCounted ?? null;
          if (hasMachine && machineValue !== null && !validCashAmount(machineValue, true)) return fail('Total da maquininha inválido.');
          const diff = closingDifference(countedCash, summary.expected);
          let log: AuditLog | null = null;
          let managerId: UUID | null = null;
          if (diff !== 0) {
            if (!auth) {
              return fail(`${diff < 0 ? 'Faltou' : 'Sobrou'} ${formatBRL(Math.abs(diff))} no caixa. Conte de novo ou chame o gerente para fechar com a diferença.`);
            }
            const authRes = authorizeManager(auth, { orderId: null, action: 'CASH_CLOSE_DIFFERENCE' });
            if (!authRes.ok) return authRes;
            managerId = authRes.data.id;
            log = {
              id: uuid(),
              tenant_id: get().tenant.id,
              order_id: null,
              performed_by_user_id: user.id,
              authorized_by_manager_id: managerId,
              action_type: 'CASH_CLOSE_DIFFERENCE',
              amount_impact: diff,
              reason: auth.reason.trim(),
              // Falta grande no caixa vai para o alerta do proprietário, como os cancelamentos.
              whatsapp_alert_sent: diff < 0,
              metadata: { session_id: open.id, expected_cash: summary.expected, counted_cash: round2(countedCash) },
              created_at: ts,
            };
          }
          const closed: CashSession = {
            ...open,
            status: 'CLOSED',
            closed_by_user_id: user.id,
            closed_at: ts,
            counted_cash: round2(countedCash),
            expected_cash: summary.expected,
            difference: diff,
            closing_notes: notes?.trim() || null,
            closing_authorized_by_manager_id: managerId,
            ...(hasMachine
              ? {
                  machine_counted: machineValue === null ? null : round2(machineValue),
                  machine_expected: machine.amount,
                  machine_difference: machineValue === null ? null : closingDifference(machineValue, machine.amount),
                }
              : {}),
          };
          let stale = false;
          set((s) => {
            if (!s.cashSessions.some((c) => c.id === open.id && c.status === 'OPEN')) {
              stale = true;
              return {};
            }
            return {
              cashSessions: s.cashSessions.map((c) => (c.id === open.id ? closed : c)),
              auditLogs: log ? [log, ...s.auditLogs] : s.auditLogs,
              outbox: [...s.outbox, ...(log ? [managerAuthEvent(log, auth!.managerPin)] : []), syncEvent('cash_sessions', 'UPDATE', closed)],
            };
          });
          if (stale) return fail('Este caixa já foi fechado.');
          return { ok: true, data: closed };
        },

        addReview: (orderId, score, comment, source) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          const order = get().orders.find((o) => o.id === orderId);
          if (!order || order.status !== 'CLOSED') return fail('Só dá para avaliar uma conta já paga.');
          if (!Number.isInteger(score) || score < 1 || score > 5) return fail('Escolha uma nota de 1 a 5.');
          if (get().reviews.some((r) => r.order_id === orderId)) return fail('Esta conta já foi avaliada.');
          const text = comment.trim().slice(0, MAX_REVIEW_COMMENT);
          const review: Review = {
            id: uuid(),
            tenant_id: get().tenant.id,
            order_id: orderId,
            score: score as Review['score'],
            comment: text || null,
            source,
            created_at: nowISO(),
          };
          set((s) => ({ reviews: [review, ...s.reviews], outbox: [...s.outbox, syncEvent('reviews', 'INSERT', review)] }));
          return { ok: true, data: review };
        },

        saveDeliveryZone: (draft) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!isManagerRole(user.role)) return fail('Só gerente ou proprietário cadastra bairros.');
          const err = validateZone(draft);
          if (err) return fail(err);
          const existing = draft.id ? get().deliveryZones.find((z) => z.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Bairro não encontrado.');
          const name = draft.name.trim();
          if (get().deliveryZones.some((z) => z.id !== draft.id && z.name.toLowerCase() === name.toLowerCase())) return fail('Já existe um bairro com esse nome.');
          const row: DeliveryZone = { id: existing?.id ?? uuid(), tenant_id: get().tenant.id, name, fee: round2(draft.fee), eta_minutes: draft.eta_minutes, active: draft.active };
          set((s) => ({
            deliveryZones: existing ? s.deliveryZones.map((z) => (z.id === row.id ? row : z)) : [...s.deliveryZones, row],
            outbox: [...s.outbox, syncEvent('delivery_zones', existing ? 'UPDATE' : 'INSERT', row)],
          }));
          return { ok: true, data: row };
        },

        saveCourier: (draft) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!isManagerRole(user.role)) return fail('Só gerente ou proprietário cadastra entregadores.');
          const err = validateCourier(draft);
          if (err) return fail(err);
          const existing = draft.id ? get().couriers.find((c) => c.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Entregador não encontrado.');
          const row: Courier = {
            id: existing?.id ?? uuid(),
            tenant_id: get().tenant.id,
            name: draft.name.trim(),
            phone: draft.phone ? normalizePhone(draft.phone) : null,
            fee_per_delivery: round2(draft.fee_per_delivery),
            active: draft.active,
          };
          set((s) => ({
            couriers: existing ? s.couriers.map((c) => (c.id === row.id ? row : c)) : [...s.couriers, row],
            outbox: [...s.outbox, syncEvent('couriers', existing ? 'UPDATE' : 'INSERT', row)],
          }));
          return { ok: true, data: row };
        },

        savePointTerminal: (draft, check) => {
          const perm = requirePermission('STORE_SETTINGS');
          if (!perm.ok) return perm;
          if (!get().cloud) return fail('A Point cobra pela nuvem: conecte este aparelho à nuvem (aba Nuvem) antes de cadastrar a maquininha.');
          const name = draft.name.trim();
          if (!name) return fail('Informe o nome da maquininha (ex.: Point Caixa).');
          if (name.length > 50) return fail('Nome da maquininha com no máximo 50 caracteres.');
          const serial = draft.serial_number.trim();
          const existing = draft.id ? get().terminals.find((t) => t.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Maquininha não encontrada.');
          if (existing && existing.acquirer !== 'MERCADO_PAGO') return fail('Só a Point (Mercado Pago) é cadastrada aqui.');
          if (existing && existing.serial_number !== serial) {
            return fail('O ID da maquininha não muda depois do cadastro. Para trocar de aparelho, desative esta e cadastre a nova.');
          }
          if (!MP_TERMINAL_ID.test(serial)) return fail('ID da maquininha inválido: use o ID do Mercado Pago (ex.: NEWLAND_N950__N950NCB801293324).');
          const dup = get().terminals.find((t) => t.id !== existing?.id && t.serial_number.toUpperCase() === serial.toUpperCase());
          if (dup) return fail(`Este ID já está cadastrado em "${dup.name}".`);
          if (draft.active && !existing?.online) {
            const state = pairingState({ serial_number: serial, online: true }, check ?? null);
            if (state !== 'ready') {
              return fail(state === 'unchecked'
                ? 'Antes de ativar, toque em "Conferir no Mercado Pago": a Point só vai para o caixa quando estiver Pronta.'
                : `Não dá para ativar: ${PAIRING_TEXT[state]}`);
            }
          }
          const row: PosTerminal = {
            id: existing?.id ?? uuid(),
            tenant_id: get().tenant.id,
            name,
            serial_number: serial,
            acquirer: 'MERCADO_PAGO',
            mode: 'TEF_POS_WIRELESS',
            online: draft.active,
            battery_level: existing?.battery_level ?? null,
          };
          // Nada mudou: não sobe evento (um PATCH sem campos voltaria vazio e o reenvio gravaria a linha inteira).
          const changed = existing ? pointEditFields(existing, row) : [];
          if (existing && changed.length === 0) return { ok: true, data: existing };
          set((s) => ({
            terminals: existing ? s.terminals.map((t) => (t.id === row.id ? row : t)) : [...s.terminals, row],
            outbox: [
              ...s.outbox,
              existing
                ? { ...syncEvent('pos_terminals', 'UPDATE', row), terminal_edit_fields: changed }
                : syncEvent('pos_terminals', 'INSERT', row),
            ],
          }));
          return { ok: true, data: row };
        },

        saveStoneTerminal: (draft) => {
          const perm = requirePermission('STORE_SETTINGS');
          if (!perm.ok) return perm;
          if (!get().cloud) return fail('A Stone pela nuvem cobra pelo servidor: conecte este aparelho à nuvem (aba Nuvem) antes de cadastrar a maquininha.');
          const name = draft.name.trim();
          if (!name) return fail('Informe o nome da maquininha (ex.: Stone Caixa).');
          if (name.length > 50) return fail('Nome da maquininha com no máximo 50 caracteres.');
          const serial = normalizeStoneSerial(draft.serial_number);
          const existing = draft.id ? get().terminals.find((t) => t.id === draft.id) : undefined;
          if (draft.id && !existing) return fail('Maquininha não encontrada.');
          if (existing && existing.acquirer !== 'STONE') return fail('Só a maquininha Stone é cadastrada aqui.');
          if (existing && existing.serial_number.toUpperCase() !== serial) {
            return fail('O número de série não muda depois do cadastro. Para trocar de aparelho, desative esta e cadastre a nova.');
          }
          if (!STONE_SERIAL.test(serial)) return fail('Número de série inválido: use o número impresso na etiqueta da maquininha (letras e números, 4 a 60).');
          const dup = get().terminals.find((t) => t.id !== existing?.id && t.serial_number.toUpperCase() === serial);
          if (dup) return fail(`Este número de série já está cadastrado em "${dup.name}".`);
          // Ligar no caixa (cadastrar ativa ou religar) só com o driver da nuvem pronto; desativar sempre pode.
          if (draft.active && !existing?.online && !STONE_CLOUD_DRIVER_READY) return fail(STONE_ACTIVATION_BLOCKED);
          const row: PosTerminal = {
            id: existing?.id ?? uuid(),
            tenant_id: get().tenant.id,
            name,
            // O cadastro existente mantém o texto original (a nuvem compara sem diferenciar maiúsculas).
            serial_number: existing?.serial_number ?? serial,
            acquirer: 'STONE',
            mode: 'TEF_POS_WIRELESS',
            online: draft.active,
            battery_level: existing?.battery_level ?? null,
          };
          const changed = existing ? pointEditFields(existing, row) : [];
          if (existing && changed.length === 0) return { ok: true, data: existing };
          set((s) => ({
            terminals: existing ? s.terminals.map((t) => (t.id === row.id ? row : t)) : [...s.terminals, row],
            outbox: [
              ...s.outbox,
              existing
                ? { ...syncEvent('pos_terminals', 'UPDATE', row), terminal_edit_fields: changed }
                : syncEvent('pos_terminals', 'INSERT', row),
            ],
          }));
          return { ok: true, data: row };
        },

        setOwnDeliveryStatus: (deliveryId, status) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!COUNTER_ROLES.includes(user.role)) return fail('Seu perfil não mexe nas entregas.');
          const d = get().ownDeliveries.find((x) => x.id === deliveryId);
          if (!d) return fail('Entrega não encontrada.');
          const order = get().orders.find((o) => o.id === d.order_id);
          if (status === 'READY') {
            if (d.status !== 'PREPARING') return fail('Só entrega em preparo fica pronta.');
            // Paga antes (no caixa) só sai da cozinha depois de paga; paga na entrega já está na cozinha.
            if (!d.pay_on_delivery && order?.status !== 'CLOSED') return fail('Pedido ainda não foi pago no caixa.');
          } else if (d.status !== 'OUT') return fail('Só entrega que saiu pode ser marcada como entregue.');
          const updated: OwnDelivery = { ...d, status, delivered_at: status === 'DELIVERED' ? nowISO() : d.delivered_at };
          set((s) => ({
            ownDeliveries: s.ownDeliveries.map((x) => (x.id === d.id ? updated : x)),
            outbox: [...s.outbox, syncEvent('own_deliveries', 'UPDATE', updated)],
          }));
          return { ok: true, data: updated };
        },

        dispatchOwnDeliveries: (deliveryIds, courierId) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!COUNTER_ROLES.includes(user.role)) return fail('Seu perfil não mexe nas entregas.');
          const courier = get().couriers.find((c) => c.id === courierId && c.active);
          if (!courier) return fail('Escolha o entregador.');
          const ids = [...new Set(deliveryIds)];
          if (ids.length === 0) return fail('Escolha as entregas da rota.');
          const list = ids.map((id) => get().ownDeliveries.find((d) => d.id === id));
          if (list.some((d) => !d || d.status !== 'READY')) return fail('Só entregas prontas saem para entrega.');
          const ts = nowISO();
          const updated = list.map((d) => ({ ...d!, status: 'OUT' as const, courier_id: courier.id, courier_fee: courier.fee_per_delivery, out_at: ts }));
          const byId = new Map(updated.map((d) => [d.id, d]));
          set((s) => ({
            ownDeliveries: s.ownDeliveries.map((d) => byId.get(d.id) ?? d),
            outbox: [...s.outbox, ...updated.map((d) => syncEvent('own_deliveries', 'UPDATE', d))],
          }));
          return { ok: true, data: updated };
        },

        cancelOwnDelivery: (deliveryId, auth) => {
          const d = get().ownDeliveries.find((x) => x.id === deliveryId);
          if (!d) return fail('Entrega não encontrada.');
          if (d.status === 'DELIVERED' || d.status === 'CANCELED') return fail('Entrega já encerrada.');
          const order = get().orders.find((o) => o.id === d.order_id);
          if (order && order.status !== 'CLOSED' && order.status !== 'CANCELED') {
            // Conta em aberto: desfaz a senha (PIN de gerente, itens auditados) e a entrega sai junto.
            const voided = get().voidPickupOrder(d.order_id, auth);
            if (!voided.ok) return voided;
          } else {
            // Conta já paga (ou já desfeita no caixa): só a entrega sai do quadro, com PIN de gerente.
            // O estorno do dinheiro, se houver, é feito à parte no caixa.
            const authRes = authorizeManager(auth, { orderId: d.order_id, action: 'ITEM_CANCELED' });
            if (!authRes.ok) return authRes;
          }
          cancelDeliveryOf(d.order_id);
          return { ok: true, data: undefined };
        },

        settleCourier: (courierId, opts) => {
          // Loja ligada à nuvem: o acerto é feito pela nuvem antes de sair dinheiro da gaveta
          // (settleCourierOnline; auditoria interna, rodada 8 do PR #54).
          if (get().cloud) return fail(COURIER_SETTLE_OFFLINE);
          // Loja da nuvem desconectada: o acerto feito aqui seria recusado pela nuvem ao conectar de
          // novo (só a função grava acerto), com os pagamentos e a sangria já feitos (Codex, rodada 11).
          if (cloudLinkedStore(get())) return fail('Esta loja é da nuvem: conecte de novo à nuvem para acertar com o entregador.');
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!CASH_ROLES.includes(user.role)) return fail('Só caixa, gerente ou proprietário acerta com o entregador.');
          const courier = get().couriers.find((c) => c.id === courierId);
          if (!courier) return fail('Entregador não encontrado.');
          // Entrega de um acerto da nuvem ainda incerto não entra num acerto sem nuvem.
          const inPending = new Set((get().courierSettlePending ?? []).flatMap((p) => p.delivery_ids));
          const own = get().ownDeliveries.filter((d) => d.courier_id === courierId && d.status === 'DELIVERED' && d.settlement_id === null && !inPending.has(d.id));
          if (own.length === 0) return fail('Nenhuma entrega para acertar.');
          const feesCents = own.reduce((a, d) => a + toCents(d.courier_fee ?? 0), 0);
          if (opts.payFromDrawer && feesCents > 0) {
            const open = get().cashSessions.find((c) => c.status === 'OPEN');
            if (!open) return fail('Abra o caixa para pagar o entregador com o dinheiro da gaveta.');
            if (!opts.auth) return fail('Pagar o entregador pelo caixa é sangria: precisa do PIN do gerente.');
          }
          // O PIN da sangria é conferido antes de receber qualquer conta: PIN errado não deixa acerto pela metade.
          const withdrawalAuth = opts.payFromDrawer && feesCents > 0
            ? {
                managerPin: opts.auth!.managerPin,
                reason: opts.auth!.reason.trim().length >= MIN_REASON_LENGTH ? opts.auth!.reason : `Acerto do entregador ${courier.name}`,
              }
            : null;
          if (withdrawalAuth) {
            const pre = authorizeManager(withdrawalAuth, { orderId: null, action: 'CASH_WITHDRAWAL' });
            if (!pre.ok) return pre;
          }
          // 1) O dinheiro que o entregador trouxe vira o pagamento de cada senha paga na entrega.
          // Senha já recebida numa tentativa anterior deste acerto (que parou no meio) não paga de novo,
          // mas o dinheiro dela conta no acerto (pela chave entrega-<id> do pagamento).
          for (const d of own) {
            if (!d.pay_on_delivery) continue;
            const order = get().orders.find((o) => o.id === d.order_id);
            if (!order || order.status !== 'PAYING' || !(order.remaining_balance > 0)) continue;
            const amount = order.remaining_balance;
            const r = get().registerPayment({
              orderId: order.id,
              amount,
              method: 'CASH',
              status: 'APPROVED',
              terminal_id: null,
              acquirer: 'CASH_DESK',
              acquirer_cnpj: null,
              card_brand: null,
              nsu: null,
              authorization_code: null,
              terminal_serial: null,
              idempotency_key: `entrega-${d.id}`,
              item_ids: [],
            });
            if (!r.ok) return fail(`Senha ${order.pickup_number ?? ''}: ${r.error} Acerto parado; as anteriores já foram recebidas.`);
            // O servidor só aceita o dinheiro do entregador (entrega-<id>, sem reserva) com a entrega já DELIVERED
            // lá: o pagamento espera a marcação de entregue que ainda está na fila (ou recusada).
            const deliveredIds = [...get().outbox, ...(get().syncRejected ?? []).map((x) => x.event)]
              .filter((e) => e.table === 'own_deliveries' && e.row_id === d.id && e.payload.status === 'DELIVERED')
              .map((e) => e.id);
            if (deliveredIds.length > 0) {
              const payId = r.data.payment.id;
              set((s) => ({
                outbox: s.outbox.map((e) => (e.table === 'payments' && e.op === 'INSERT' && e.row_id === payId
                  ? { ...e, depends_on_event_ids: [...new Set([...(e.depends_on_event_ids ?? []), ...deliveredIds])] }
                  : e)),
              }));
            }
          }
          const keys = new Set(own.filter((d) => d.pay_on_delivery).map((d) => `entrega-${d.id}`));
          const cashCents = get().payments
            .filter((p) => p.status === 'APPROVED' && p.idempotency_key !== null && keys.has(p.idempotency_key))
            .reduce((a, p) => a + toCents(p.amount), 0);
          // 2) O ganho do entregador sai da gaveta (sangria com PIN de gerente).
          let movementId: UUID | null = null;
          if (opts.payFromDrawer && feesCents > 0) {
            const wd = get().addCashWithdrawal(fromCentsLocal(feesCents), withdrawalAuth!);
            if (!wd.ok) return fail(`${wd.error} As senhas já foram recebidas; pague o entregador e acerte de novo sem a gaveta.`);
            movementId = wd.data.id;
          }
          const settlement: CourierSettlement = {
            id: uuid(),
            tenant_id: get().tenant.id,
            courier_id: courierId,
            deliveries: own.length,
            cash_collected: fromCentsLocal(cashCents),
            courier_fees: fromCentsLocal(feesCents),
            cash_movement_id: movementId,
            settled_by_user_id: user.id,
            created_at: nowISO(),
          };
          const ids = new Set(own.map((d) => d.id));
          const settledRows = own.map((d) => ({ ...d, settlement_id: settlement.id }));
          set((s) => ({
            courierSettlements: [settlement, ...s.courierSettlements],
            ownDeliveries: s.ownDeliveries.map((d) => (ids.has(d.id) ? { ...d, settlement_id: settlement.id } : d)),
            outbox: [...s.outbox, syncEvent('courier_settlements', 'INSERT', settlement), ...settledRows.map((d) => syncEvent('own_deliveries', 'UPDATE', d))],
          }));
          return { ok: true, data: settlement };
        },

        settleCourierOnline: async (courierId, opts) => {
          const cloud = get().cloud;
          const tenantAtStart = get().tenant.id;
          if (!cloud) {
            // Acerto incerto da nuvem só se repete pela nuvem (Codex, rodada 11 do PR #54).
            if (opts.pendingId !== undefined) return fail('Este acerto ficou sem resposta da nuvem: conecte de novo à nuvem para repetir.');
            return get().settleCourier(courierId, opts);
          }
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!CASH_ROLES.includes(user.role)) return fail('Só caixa, gerente ou proprietário acerta com o entregador.');
          const courier = get().couriers.find((c) => c.id === courierId);
          if (courierSettleInFlight.has(courierId)) return fail('O acerto deste entregador já está sendo confirmado pela nuvem. Aguarde.');
          // Acerto sem resposta da nuvem (pode ter sido gravado): é repetido só pela ação dele, com
          // o mesmo id e os mesmos termos, e nunca se mistura com entregas novas. As entregas dele
          // ficam fora de um acerto novo (auditoria interna, rodada 8 do PR #54).
          const pendingList = (get().courierSettlePending ?? []).filter((p) => p.courier_id === courierId);
          const pending = opts.pendingId !== undefined ? pendingList.find((p) => p.id === opts.pendingId) ?? null : null;
          if (opts.pendingId !== undefined && !pending) return fail('Este acerto sem resposta da nuvem já foi resolvido. Confira o quadro da entrega.');
          // A repetição não depende do entregador ainda estar neste aparelho: o nome vem da pendente.
          if (!pending && !courier) return fail('Entregador não encontrado.');
          const courierName = pending ? pending.courier_name : courier!.name;
          const inPending = new Set(pendingList.flatMap((p) => p.delivery_ids));
          let own: OwnDelivery[];
          if (pending) {
            // Entrega do acerto fora deste aparelho: sem ela, o dinheiro dela não seria recebido
            // (GPT, rodada 10 do PR #54). Não chama a nuvem e a pendente fica.
            const found = pending.delivery_ids.map((x) => get().ownDeliveries.find((d) => d.id === x));
            if (found.some((d) => d === undefined)) {
              return fail('Uma das entregas deste acerto não está mais neste aparelho. Sincronize ("Sincronizar agora") e tente de novo.');
            }
            own = found as OwnDelivery[];
          } else {
            own = get().ownDeliveries
              .filter((d) => d.courier_id === courierId && d.status === 'DELIVERED' && d.settlement_id === null && !inPending.has(d.id))
              .sort((a, b) => a.id.localeCompare(b.id));
            if (own.length === 0) return fail('Nenhuma entrega para acertar.');
            // O operador confirma o que viu ao abrir o acerto: entrega nova ou acertada no meio do caminho não entra calada.
            if (opts.deliveryIds && [...new Set(opts.deliveryIds)].sort().join() !== own.map((d) => d.id).join()) {
              return fail('As entregas deste entregador mudaram desde que o acerto foi aberto. Confira os valores e acerte de novo.');
            }
          }
          const deliveryIds = pending ? [...pending.delivery_ids] : own.map((d) => d.id);
          const ownIds = new Set(deliveryIds);
          // Entrega com mudança recusada pela nuvem: a nuvem pode ter outra versão dela.
          if ((get().syncRejected ?? []).some((r) => r.event.table === 'own_deliveries' && ownIds.has(r.event.row_id))) {
            return fail('Há entrega deste entregador com mudança recusada pela nuvem. Resolva em Retaguarda › Nuvem › recusados antes do acerto.');
          }
          // A nuvem só acerta entrega que ela já tem como entregue.
          if (get().outbox.some((e) => e.table === 'own_deliveries' && ownIds.has(e.row_id))) {
            return fail('A nuvem ainda não recebeu todas as entregas deste entregador. Espere a fila de sincronização subir e acerte de novo.');
          }
          // O dinheiro trazido é exatamente o que as contas pagas na entrega devem na nuvem: conta,
          // item ou pagamento ainda na fila deixaria esse valor outro lá, e a nuvem recusaria o
          // acerto (pagamento: GPT, rodada 10 do PR #54).
          const codOrders = new Set(own.filter((d) => d.pay_on_delivery).map((d) => d.order_id));
          const codQueued = get().outbox.find((e) =>
            (e.table === 'orders' && codOrders.has(e.row_id))
            || ((e.table === 'order_items' || e.table === 'payments') && codOrders.has(e.payload.order_id as UUID)));
          if (codQueued) {
            const o = get().orders.find((x) => x.id === (codQueued.table === 'orders' ? codQueued.row_id : codQueued.payload.order_id));
            const which = o?.pickup_number != null ? ` (senha ${o.pickup_number})` : '';
            return fail(`A nuvem ainda não recebeu todas as contas pagas na entrega deste entregador${which}. Espere a fila de sincronização subir e acerte de novo.`);
          }
          const feesCents = pending ? toCents(pending.courier_fees) : own.reduce((a, d) => a + toCents(d.courier_fee ?? 0), 0);
          const open = get().cashSessions.find((c) => c.status === 'OPEN');
          if (opts.payFromDrawer && feesCents > 0) {
            if (!open) return fail('Abra o caixa para pagar o entregador com o dinheiro da gaveta.');
            if (!opts.auth) return fail('Pagar o entregador pelo caixa é sangria: precisa do PIN do gerente.');
          }
          // Ganho pago por fora no próprio acerto: o mesmo PIN de gerente e registro na auditoria da
          // pendência ("pago por fora"); sem eles o ganho não fica dado por pago (GPT, rodada 11 do PR #54).
          if (!opts.payFromDrawer && feesCents > 0 && !opts.auth) {
            return fail('Ganho do entregador pago por fora: precisa do PIN do gerente e do motivo.');
          }
          // Tudo o que pode parar o acerto no meio é conferido antes da nuvem: depois dela, o acerto já vale.
          // Plano do recebimento: o que cada senha paga na entrega recebe do dinheiro trazido. A
          // primeira tentativa o guarda na pendente; a repetição recebe o guardado, e senha cujo saldo
          // mudou entre as tentativas fica na pendência com o erro (finishCourierSettleFollowUp), nunca
          // recebe outro valor nem some calada (rodada 11 do PR #54).
          type PlanItem = NonNullable<CourierSettlePendingEntry['planned']>[number];
          const entregaPays = (deliveryId: UUID) => get().payments.filter((p) => p.idempotency_key === `entrega-${deliveryId}`);
          const checkCollect = (order: Order, deliveryId: UUID): string | null => {
            // Recebimento da entrega não aprovado: a nuvem contaria o dinheiro e aqui ele não entraria.
            if (entregaPays(deliveryId).length > 0) {
              const who = order.pickup_number != null ? `A senha ${order.pickup_number}` : 'Uma senha deste acerto';
              return `${who} tem um recebimento na entrega não aprovado. Resolva no caixa antes do acerto.`;
            }
            const block = chargeBlock(order.id) ?? (activeCharge(order.id) ? CHARGE_LOCK_ERROR : null)
              ?? (get().tray.some((t) => t.order_id === order.id) ? 'Há itens na bandeja não enviados. Envie ou remova antes de cobrar.' : null);
            return block ? `Senha ${order.pickup_number ?? ''}: ${block}` : null;
          };
          const approvedEntrega = (deliveryId: UUID) => entregaPays(deliveryId).some((p) => p.status === 'APPROVED');
          const keys = new Set(own.filter((d) => d.pay_on_delivery).map((d) => `entrega-${d.id}`));
          const alreadyCents = get().payments
            .filter((p) => p.status === 'APPROVED' && p.idempotency_key !== null && keys.has(p.idempotency_key))
            .reduce((a, p) => a + toCents(p.amount), 0);
          let plan: PlanItem[] = [];
          let collectedCents = 0;
          if (pending?.planned) {
            plan = pending.planned.map((m) => ({ ...m }));
            for (const m of plan) {
              const order = get().orders.find((o) => o.id === m.order_id);
              // Conta fora do plano (sumiu, recebida, saldo outro): fica na pendência com o erro.
              if (!order || order.status !== 'PAYING' || toCents(order.remaining_balance) !== toCents(m.amount)) continue;
              // Recebimento da entrega já existe: aprovado, a senha está paga; não aprovado, a nuvem
              // pode já ter o acerto, então a repetição não para aqui e a senha fica na pendência.
              if (entregaPays(m.delivery_id).length > 0) continue;
              const err = checkCollect(order, m.delivery_id);
              if (err) return fail(err);
              collectedCents += toCents(m.amount);
            }
          } else {
            for (const d of own) {
              if (!d.pay_on_delivery) continue;
              const order = get().orders.find((o) => o.id === d.order_id);
              if (!order || order.status !== 'PAYING' || !(order.remaining_balance > 0)) continue;
              if (approvedEntrega(d.id)) continue;
              const err = checkCollect(order, d.id);
              if (err) return fail(err);
              const amount = fromCentsLocal(toCents(order.remaining_balance));
              plan.push({ delivery_id: d.id, order_id: order.id, pickup_number: order.pickup_number ?? null, amount, payment_id: uuid() });
              collectedCents += toCents(amount);
            }
          }
          // A repetição manda o dinheiro da tentativa sem resposta, não o recalculado agora.
          const cashCents = pending ? toCents(pending.cash_collected) : alreadyCents + collectedCents;
          // O operador confirma os valores que viu: pagamento de outro aparelho no meio do caminho
          // muda o saldo sem mudar as entregas, e não entra calado (Codex, rodada 11 do PR #54).
          if (!pending && opts.expected && (toCents(opts.expected.cash) !== collectedCents || toCents(opts.expected.fees) !== feesCents)) {
            return fail(`Os valores deste acerto mudaram desde que ele foi aberto (dinheiro das senhas agora: ${formatBRL(fromCentsLocal(collectedCents))}, ganho: ${formatBRL(fromCentsLocal(feesCents))}). Confira e acerte de novo.`);
          }
          // Pendente antiga (sem plano) cujo dinheiro não bate com os saldos de agora: toda senha paga
          // na entrega sem recebimento aprovado fica na pendência, com o motivo, sem receber sozinha.
          const planMismatch = pending !== null && !pending.planned && alreadyCents + collectedCents !== cashCents;
          if (planMismatch) {
            plan = own.filter((d) => d.pay_on_delivery && !approvedEntrega(d.id)).map((d) => {
              const order = get().orders.find((o) => o.id === d.order_id);
              return { delivery_id: d.id, order_id: d.order_id, pickup_number: order?.pickup_number ?? null, amount: fromCentsLocal(toCents(order?.remaining_balance ?? 0)), payment_id: uuid() };
            });
          }
          const withdrawalAuth = opts.payFromDrawer && feesCents > 0
            ? {
                managerPin: opts.auth!.managerPin,
                reason: opts.auth!.reason.trim().length >= MIN_REASON_LENGTH ? opts.auth!.reason : `Acerto do entregador ${courierName}`,
              }
            : null;
          const outsideAuth = !opts.payFromDrawer && feesCents > 0 ? { managerPin: opts.auth!.managerPin, reason: opts.auth!.reason } : null;
          if (outsideAuth) {
            const pre = authorizeManager(outsideAuth, { orderId: null, action: 'COURIER_PAID_OUTSIDE' });
            if (!pre.ok) return pre;
          }
          if (withdrawalAuth) {
            const inDrawer = cashSummary(open!, get().payments, get().cashMovements).expected;
            if (feesCents > toCents(inDrawer) + collectedCents) {
              return fail(`Não há o ganho do entregador na gaveta. Esperado depois do acerto: ${formatBRL(fromCentsLocal(toCents(inDrawer) + collectedCents))}.`);
            }
            const pre = authorizeManager(withdrawalAuth, { orderId: null, action: 'CASH_WITHDRAWAL' });
            if (!pre.ok) return pre;
          }
          if (typeof navigator !== 'undefined' && navigator.onLine === false) return fail(COURIER_SETTLE_OFFLINE);

          // 1) A nuvem grava o acerto (ou recusa: entrega já acertada em outro aparelho).
          const terms = pending ? pending.terms : JSON.stringify([deliveryIds, feesCents, cashCents]);
          const id = pending ? pending.id : uuid();
          // Com prazo (pedido e corpo da resposta): passado o prazo, conta como "sem resposta" e a pendente fica para
          // repetir com o mesmo id, sem prender o entregador, a troca de loja e o PIN do gerente (Codex no PR #54).
          const fetchFn = withRequestTimeout(opts.fetchFn ?? ((u, init) => fetch(u, init)));
          const dropPending = () => set((s) => ({ courierSettlePending: (s.courierSettlePending ?? []).filter((p) => p.id !== id) }));
          courierSettleInFlight.add(courierId);
          let result: CourierSettleResult;
          try {
            let session = get().cloud ?? cloud;
            if (needsRefresh(session.expires_at)) {
              try {
                const t = await refreshDevice(session.url, session.anon_key, session.refresh_token, fetchFn);
                session = { ...session, ...t };
                const saved = get().setCloudSession(session);
                if (!saved.ok) return fail(saved.error);
              } catch {
                return fail(COURIER_SETTLE_OFFLINE);
              }
            }
            // Antes de mandar: sem resposta, o acerto fica guardado (persistido) para ser repetido igual.
            if (!pending) {
              const entry: CourierSettlePendingEntry = {
                id, courier_id: courierId, courier_name: courierName, delivery_ids: deliveryIds,
                cash_collected: fromCentsLocal(cashCents), courier_fees: fromCentsLocal(feesCents), terms, created_at: nowISO(),
                planned: plan.map((m) => ({ ...m })),
                staff_id: user.id,
              };
              set((s) => ({ courierSettlePending: [...(s.courierSettlePending ?? []), entry] }));
            }
            // Pendente sem o id dos recebimentos (versão anterior): ganha os ids agora, gravados na
            // pendente antes do pedido, para a próxima repetição mandar os mesmos.
            if (pending && plan.some((m) => m.payment_id === undefined)) {
              plan = plan.map((m) => (m.payment_id === undefined ? { ...m, payment_id: uuid() } : m));
              const withIds = new Map(plan.map((m) => [m.delivery_id, m.payment_id!]));
              set((s) => ({
                courierSettlePending: (s.courierSettlePending ?? []).map((p) => (p.id !== id ? p : {
                  ...p,
                  planned: (p.planned ?? plan).map((m) => ({ ...m, payment_id: m.payment_id ?? withIds.get(m.delivery_id) ?? uuid() })),
                })),
              }));
            }
            // A pendente fica gravada no aparelho antes de o pedido sair (auditoria interna, rodada 11).
            // Gravação que falhou (armazenamento cheio ou indisponível): o pedido não sai, porque sem
            // a pendente gravada um acerto feito na nuvem se perderia com o app fechado (GPT, rodada 11).
            if (!(await awaitPersisted())) {
              if (!pending) dropPending();
              return fail('Não foi possível gravar o acerto neste aparelho (armazenamento cheio ou indisponível). O acerto não foi enviado à nuvem e nada saiu da gaveta.');
            }
            result = await settleCourierInCloud(
              { url: session.url, anonKey: session.anon_key, accessToken: session.access_token },
              // A nuvem confere o PIN de quem acertou (GPT, rodada 10 do PR #54). A repetição vai em
              // nome de quem fez a primeira tentativa: a nuvem devolve o acerto gravado antes de
              // conferir o PIN, e só confere o PIN se não houver acerto com este id.
              {
                id, courier_id: courierId, delivery_ids: deliveryIds, cash_collected: fromCentsLocal(cashCents), courier_fees: fromCentsLocal(feesCents),
                staff_id: pending?.staff_id ?? user.id, staff_pin: user.pin_code,
                // O recebimento de cada senha é gravado pela nuvem junto com o acerto (GPT, rodada 11).
                payments: plan.map((m) => ({ delivery_id: m.delivery_id, payment_id: m.payment_id!, amount: m.amount })),
              },
              fetchFn,
            );
          } finally {
            courierSettleInFlight.delete(courierId);
          }
          if (!result.ok) {
            // Recusa da nuvem: definitiva, nada saiu da gaveta. Sem resposta: fica no quadro como
            // "acerto sem resposta da nuvem", para tentar de novo com o mesmo id e os mesmos termos.
            if (result.refused) {
              // A nuvem procura o acerto com este id ANTES de qualquer recusa (rodada 11): recusa na
              // repetição prova que a primeira tentativa não foi gravada, e a pendente sai. A exceção
              // é "outro acerto com este id" (gravado com outros termos): fica, para conferir.
              if (pending && /outro acerto com este id/.test(result.message)) {
                return fail(`A nuvem recusou a repetição do acerto: ${result.message} O acerto continua pendente. Confira o acerto na nuvem antes de mexer no dinheiro.`);
              }
              dropPending();
              return fail(`A nuvem recusou o acerto: ${result.message} Nada saiu da gaveta.`);
            }
            return fail(`${result.message} Nada saiu da gaveta; tente de novo em "Acerto sem resposta da nuvem", no quadro da entrega.`);
          }
          const settlement = result.settlement;
          // A loja não troca com o acerto em andamento (courierSettleBlocksStoreChange); se ainda
          // assim mudou, nada da resposta entra na loja de agora.
          if (get().tenant.id !== tenantAtStart || get().cloud?.tenant_id !== cloud.tenant_id) {
            return fail('A loja deste aparelho mudou durante o acerto. O acerto ficou gravado na nuvem da loja anterior; confira lá.');
          }
          const pay = opts.payFromDrawer && feesCents > 0;

          // 2) O acerto vale: entra aqui como a nuvem gravou, NA MESMA gravação que tira o acerto
          // pendente e cria a pendência com tudo o que ainda falta fazer neste aparelho (cada senha
          // paga na entrega e a sangria). Se o app fechar ou o aparelho reiniciar a qualquer momento
          // daqui para a frente, o quadro mostra "Acerto gravado na nuvem com pendência" para
          // terminar; cada passo é conferido antes de ser refeito (pagamento pela chave
          // `entrega-<id>`, sangria pela autorização que cita o acerto), então nada sai em dobro
          // (GPT, rodada 8 do PR #54). Não sobe de novo (a nuvem já tem o acerto e as entregas
          // marcadas); leitura lida antes do acerto não as devolve para "sem acerto".
          const at = Date.now();
          const NOT_DONE = 'Acerto interrompido antes deste passo.';
          const planned: CourierSettleFollowUp = {
            settlement_id: settlement.id, courier_id: courierId, courier_name: courierName, delivery_ids: deliveryIds,
            cash_collected: settlement.cash_collected, courier_fees: settlement.courier_fees,
            missing_payments: plan.map((m) => ({
              ...m,
              error: planMismatch
                ? `O dinheiro deste acerto (${formatBRL(fromCentsLocal(cashCents))}) não bate com os saldos de agora (${formatBRL(fromCentsLocal(alreadyCents + collectedCents))}): confira no caixa antes de receber.`
                : NOT_DONE,
            })),
            // Pago por fora também fica na pendência até o registro do gerente (GPT, rodada 11 do PR #54).
            missing_withdrawal: feesCents > 0 ? { amount: fromCentsLocal(feesCents), error: NOT_DONE } : null,
            created_at: nowISO(),
          };
          set((s) => ({
            courierSettlePending: (s.courierSettlePending ?? []).filter((p) => p.id !== id),
            courierSettlements: s.courierSettlements.some((x) => x.id === settlement.id) ? s.courierSettlements : [settlement, ...s.courierSettlements],
            ownDeliveries: s.ownDeliveries.map((d) => (ownIds.has(d.id) ? { ...d, settlement_id: settlement.id } : d)),
            courierSettledRecently: [
              ...(s.courierSettledRecently ?? []).filter((x) => at - x.at <= COURIER_SETTLED_KEEP_MS && x.settlement_id !== settlement.id),
              { settlement_id: settlement.id, delivery_ids: deliveryIds, at },
            ],
            courierSettleFollowUps: withFollowUp(s.courierSettleFollowUps, planned),
          }));
          // 3) O dinheiro que o entregador trouxe vira o pagamento de cada senha paga na entrega, e
          // 4) o ganho sai da gaveta (sangria comum, com o PIN de gerente dado agora). Os passos são
          // os mesmos de "terminar a pendência"; o que falhar fica nela, com o erro.
          // Pendente antiga que não bate: nada é recebido sozinho, a pendência mostra o motivo.
          if (planned.missing_payments.length > 0 && !planMismatch) get().finishCourierSettleFollowUp(settlement.id, { kind: 'payments' });
          if (pay) get().finishCourierSettleFollowUp(settlement.id, { kind: 'withdrawal', auth: withdrawalAuth! });
          if (outsideAuth) {
            const r = get().finishCourierSettleFollowUp(settlement.id, { kind: 'paid_outside', auth: outsideAuth });
            if (!r.ok) {
              const f = (get().courierSettleFollowUps ?? []).find((x) => x.settlement_id === settlement.id);
              if (f?.missing_withdrawal) {
                set((s) => ({ courierSettleFollowUps: withFollowUp(s.courierSettleFollowUps, { ...f, missing_withdrawal: { ...f.missing_withdrawal!, error: r.error } }) }));
              }
            }
          }
          const follow = (get().courierSettleFollowUps ?? []).find((x) => x.settlement_id === settlement.id);
          if (follow) {
            return fail(`Acerto gravado na nuvem, com pendência neste aparelho. ${followUpText(follow)} Termine em "Acerto gravado na nuvem com pendência", no quadro da entrega.`);
          }
          return { ok: true, data: get().courierSettlements.find((x) => x.id === settlement.id) ?? settlement };
        },

        finishCourierSettleFollowUp: (settlementId, step) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!CASH_ROLES.includes(user.role)) return fail('Só caixa, gerente ou proprietário acerta com o entregador.');
          const f = (get().courierSettleFollowUps ?? []).find((x) => x.settlement_id === settlementId);
          if (!f) return fail('Esta pendência do acerto já foi terminada.');
          const save = (next: CourierSettleFollowUp): CourierSettleFollowUp | null => {
            set((s) => ({ courierSettleFollowUps: withFollowUp(s.courierSettleFollowUps, next) }));
            return next.missing_payments.length === 0 && next.missing_withdrawal === null ? null : next;
          };
          if (step.kind === 'payments') {
            const still: CourierSettleFollowUp['missing_payments'] = [];
            for (const m of f.missing_payments) {
              // A senha só sai da pendência com o recebimento `entrega-<id>` aprovado no valor do
              // acerto (o que a nuvem gravou como dinheiro trazido). Fora isso fica, com o motivo:
              // nunca recebe outro valor nem some calada (GPT, rodada 10 do PR #54).
              const key = `entrega-${m.delivery_id}`;
              const plannedCents = toCents(m.amount);
              const existing = get().payments.find((p) => p.idempotency_key === key);
              if (existing) {
                if ((get().syncRejected ?? []).some((r) => r.event.table === 'payments' && r.event.row_id === existing.id)) {
                  still.push({ ...m, error: 'A nuvem recusou o recebimento desta senha: confira no caixa e resolva com o gerente.' });
                } else if (existing.status !== 'APPROVED') {
                  still.push({ ...m, error: 'Há um recebimento desta entrega que não está aprovado: confira no caixa.' });
                } else if (toCents(existing.amount) !== plannedCents) {
                  still.push({ ...m, error: `Já há um recebimento desta entrega com outro valor (${formatBRL(existing.amount)}): confira no caixa.` });
                }
                continue;
              }
              const order = get().orders.find((o) => o.id === m.order_id);
              const who = m.pickup_number != null ? `da senha ${m.pickup_number}` : 'desta senha';
              if (!order) {
                still.push({ ...m, error: `A conta ${who} não está neste aparelho: sincronize e tente de novo.` });
                continue;
              }
              if (order.status !== 'PAYING' || !(order.remaining_balance > 0)) {
                still.push({ ...m, error: `A conta ${who} foi recebida, reaberta ou desfeita sem o dinheiro deste acerto: confira no caixa.` });
                continue;
              }
              if (toCents(order.remaining_balance) !== plannedCents) {
                still.push({
                  ...m,
                  error: `O saldo ${who} mudou desde o acerto (acerto: ${formatBRL(m.amount)}, saldo agora: ${formatBRL(order.remaining_balance)}). Confira no caixa antes de receber.`,
                });
                continue;
              }
              const r = get().registerPayment({
                orderId: order.id,
                amount: fromCentsLocal(plannedCents),
                method: 'CASH',
                status: 'APPROVED',
                terminal_id: null,
                acquirer: 'CASH_DESK',
                acquirer_cnpj: null,
                card_brand: null,
                nsu: null,
                authorization_code: null,
                terminal_serial: null,
                idempotency_key: key,
                item_ids: [],
                ...(m.payment_id ? { payment_id: m.payment_id } : {}),
              });
              if (!r.ok) still.push({ ...m, error: r.error });
            }
            const next = save({ ...f, missing_payments: still });
            if (still.length > 0) return fail(followUpText({ ...f, missing_payments: still, missing_withdrawal: null }));
            return { ok: true, data: next };
          }
          if (step.kind === 'payment_resolved') {
            // Senha presa resolvida com o gerente: sai só ela, com registro na auditoria na mesma
            // gravação; a nuvem confere o PIN de novo (tchefood_courier_followup_audit). Nada é
            // recebido aqui (amount_impact 0) (GPT, rodada 10 do PR #54).
            const m = f.missing_payments.find((x) => x.delivery_id === step.delivery_id);
            if (!m) return fail('Esta senha já saiu da pendência do acerto.');
            const authRes = authorizeManager(step.auth, { orderId: null, action: 'COURIER_PAYMENT_RESOLVED' });
            if (!authRes.ok) return authRes;
            const manager = authRes.data;
            const log: AuditLog = { ...buildAudit({
              order_id: null,
              performed_by_user_id: user.id,
              authorized_by_manager_id: manager.id,
              action_type: 'COURIER_PAYMENT_RESOLVED',
              amount_impact: 0,
              reason: step.auth.reason.trim(),
              metadata: {
                courier_settlement_id: settlementId,
                delivery_id: m.delivery_id,
                order_id: m.order_id,
                pickup_number: m.pickup_number,
                amount: m.amount,
                last_error: m.error,
                manager_id: manager.id,
                manager_name: manager.name,
              },
            }), whatsapp_alert_sent: false };
            const next = { ...f, missing_payments: f.missing_payments.filter((x) => x.delivery_id !== m.delivery_id) };
            // Recebimento desta senha recusado pela nuvem (conta recebida em outro aparelho): sai
            // daqui junto, com o pagamento local que a nuvem não tem, para a leitura trazer a conta
            // como está na nuvem e o caixa não somar dinheiro que não entrou (Codex, rodada 11).
            const key = `entrega-${m.delivery_id}`;
            const rejectedPay = (get().syncRejected ?? []).filter((r) => r.event.table === 'payments' && r.event.payload.idempotency_key === key);
            const rejectedIds = new Set(rejectedPay.map((r) => r.event.row_id));
            set((s) => ({
              courierSettleFollowUps: withFollowUp(s.courierSettleFollowUps, next),
              auditLogs: [log, ...s.auditLogs],
              outbox: [...s.outbox, managerAuthEvent(log, step.auth.managerPin)],
              ...(rejectedIds.size > 0
                ? {
                    payments: s.payments.filter((p) => !rejectedIds.has(p.id)),
                    syncRejected: (s.syncRejected ?? []).filter((r) => !(r.event.table === 'payments' && rejectedIds.has(r.event.row_id))),
                  }
                : {}),
            }));
            return { ok: true, data: next.missing_payments.length === 0 && next.missing_withdrawal === null ? null : next };
          }
          if (!f.missing_withdrawal) return fail('A sangria deste acerto já foi resolvida.');
          // Sangria já feita (o app fechou antes de tirar da pendência): não sai de novo, e "pago por
          // fora" não deixa uma sangria registrada que não aconteceu sem avisar.
          if (settlementWithdrawalDone(get(), settlementId, f.missing_withdrawal.amount)) {
            save({ ...f, missing_withdrawal: null });
            return step.kind === 'paid_outside'
              ? fail('A sangria deste acerto já está registrada no caixa (feita antes de o app fechar). Confira a gaveta: se o dinheiro não saiu dela, registre um suprimento do valor.')
              : { ok: true, data: (get().courierSettleFollowUps ?? []).find((x) => x.settlement_id === settlementId) ?? null };
          }
          if (step.kind === 'paid_outside') {
            // Pago por fora: PIN de gerente e motivo, e registro na auditoria junto com a saída da
            // pendência (GPT, rodada 10 do PR #54). Nada sai da gaveta (amount_impact 0).
            const authRes = authorizeManager(step.auth, { orderId: null, action: 'COURIER_PAID_OUTSIDE' });
            if (!authRes.ok) return authRes;
            const manager = authRes.data;
            // A nuvem confere o PIN de novo: o registro sobe por tchefood_courier_followup_audit
            // (db/schema_contas_aparelhos.sql), com o PIN só na fila. Não é alerta de fraude.
            const log: AuditLog = { ...buildAudit({
              order_id: null,
              performed_by_user_id: user.id,
              authorized_by_manager_id: manager.id,
              action_type: 'COURIER_PAID_OUTSIDE',
              amount_impact: 0,
              reason: step.auth.reason.trim(),
              metadata: {
                courier_settlement_id: settlementId,
                courier_id: f.courier_id,
                courier_name: f.courier_name,
                amount: f.missing_withdrawal.amount,
                paid_outside: true,
                manager_id: manager.id,
                manager_name: manager.name,
              },
            }), whatsapp_alert_sent: false };
            const next = { ...f, missing_withdrawal: null };
            set((s) => ({
              courierSettleFollowUps: withFollowUp(s.courierSettleFollowUps, next),
              auditLogs: [log, ...s.auditLogs],
              outbox: [...s.outbox, managerAuthEvent(log, step.auth.managerPin)],
            }));
            return { ok: true, data: next.missing_payments.length === 0 ? null : next };
          }
          const auth = {
            managerPin: step.auth.managerPin,
            reason: step.auth.reason.trim().length >= MIN_REASON_LENGTH ? step.auth.reason : `Acerto do entregador ${f.courier_name}`,
          };
          const wd = get().addCashWithdrawal(f.missing_withdrawal.amount, auth, { courier_settlement_id: settlementId });
          if (!wd.ok) {
            save({ ...f, missing_withdrawal: { ...f.missing_withdrawal, error: wd.error } });
            return fail(`Sangria não feita: ${wd.error}`);
          }
          return { ok: true, data: save({ ...f, missing_withdrawal: null }) };
        },

        setSyncError: (message, blockedEventId) =>
          set((s) => ({
            syncStatus: {
              ...s.syncStatus,
              last_error: message,
              last_error_at: message ? nowISO() : null,
              blocked_event_id: blockedEventId,
            },
          })),

        resetDemo: () => set({ ...initialData(), ...initialDevice(), hydrated: true }),

        restoreDemo: () => {
          if (!isDemoStore(get())) return fail('Esta é uma loja de verdade: os dados de exemplo só voltam na loja de demonstração.');
          get().resetDemo();
          return { ok: true, data: undefined };
        },

        importPurchaseInvoice: (xml, decisions) => {
          const user = currentUser();
          if (!user) return fail('Sessão expirada. Faça login novamente.');
          if (!MANAGER_ROLES.includes(user.role)) return fail('Só gerente ou proprietário pode dar entrada em nota de compra.');
          let plan: PurchaseImportPlan;
          try {
            // O XML é lido de novo aqui: o que entra no estoque é o que está na nota, não o que estava na tela.
            const nfe = parsePurchaseNfeXml(xml);
            const s = get();
            plan = planPurchaseImport(
              {
                tenant: s.tenant,
                categories: s.categories,
                products: s.products,
                suppliers: s.suppliers,
                purchaseInvoices: s.purchaseInvoices,
                supplierProductLinks: s.supplierProductLinks,
                stockMovements: s.stockMovements,
              },
              nfe,
              decisions,
              { userId: user.id, now: nowISO(), newId: uuid, nextProductCode: nextPurchaseProductCode },
            );
          } catch (e) {
            return fail(e instanceof NfeImportError || e instanceof Error ? e.message : 'Falha ao ler o XML.');
          }
          const p = plan;
          let duplicated = false;
          set((s) => {
            // Mesma checagem dentro do set(): duas confirmações seguidas não gravam a nota duas vezes.
            if (s.purchaseInvoices.some((i) => i.tenant_id === p.invoice.tenant_id && i.access_key === p.invoice.access_key)) {
              duplicated = true;
              return {};
            }
            const updatedById = new Map(p.updatedProducts.map((u) => [u.id, u]));
            const linkIds = new Set(p.links.map((l) => l.id));
            const existingLinkIds = new Set(s.supplierProductLinks.map((l) => l.id));
            return {
              suppliers: p.supplierIsNew ? [...s.suppliers, p.supplier] : s.suppliers,
              products: [...s.products.map((prod) => updatedById.get(prod.id) ?? prod), ...p.createdProducts],
              purchaseInvoices: [p.invoice, ...s.purchaseInvoices],
              purchaseInvoiceItems: [...s.purchaseInvoiceItems, ...p.items],
              stockMovements: [...s.stockMovements, ...p.movements],
              supplierProductLinks: [...s.supplierProductLinks.filter((l) => !linkIds.has(l.id)), ...p.links],
              outbox: [
                ...s.outbox,
                ...(p.supplierIsNew ? [syncEvent('suppliers', 'INSERT', p.supplier)] : []),
                ...p.createdProducts.map((prod) => syncEvent('products', 'INSERT', prod)),
                ...p.updatedProducts.map((prod) => syncEvent('products', 'UPDATE', prod)),
                syncEvent('purchase_invoices', 'INSERT', p.invoice),
                ...p.items.map((i) => syncEvent('purchase_invoice_items', 'INSERT', i)),
                ...p.movements.map((m) => syncEvent('stock_movements', 'INSERT', m)),
                ...p.links.map((l) => syncEvent('supplier_product_links', existingLinkIds.has(l.id) ? 'UPDATE' : 'INSERT', l)),
              ],
            };
          });
          if (duplicated) return fail('Esta NF-e já foi importada.');
          return { ok: true, data: p };
        },
      };
    },
    {
      name: STATE_KEY,
      // v2 = Etapa 0 (cadastros e nuvem); v3 = Fase 5 (barril, fichas, balança, cashback);
      // v4 = totem / pedido com senha; v5 = compras por XML (estoque, código de barras);
      // v6 = combos; v7 = nuvem → aparelho (pullStatus);
      // v8 = caixa (abertura, sangria, suprimento, fechamento); v9 = preço conferido pelo servidor;
      // v10 = entrega própria; v11 = avaliações dos clientes; v12 = resgate de cashback pela função do servidor.
      version: 12,
      migrate: (persisted, version) => migratePersisted(persisted, version) as TcheState,
      // Sessão de versões anteriores que ainda esteja no disco não vale: reabrir pede o PIN (PR #88, P1-11).
      merge: (persisted, current) => ({ ...current, ...(persisted as Partial<TcheState>), currentUserId: null }),
      storage: createJSONStorage(() => idbPersistStorage),
      partialize: (s) => {
        // Persistimos dados + estado do aparelho; funções e flag de hidratação ficam de fora.
        // A sessão (`currentUserId`) também fica de fora: reabrir o app pede o PIN de novo (PR #88, P1-11).
        const { hydrated: _h, loginSaving: _ls, loginSaveFailed: _lf, currentUserId: _cu, ...rest } = s;
        const data: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rest)) if (typeof v !== 'function') data[k] = v;
        return data as Partial<TcheState>;
      },
      onRehydrateStorage: () => {
        let opened = false;
        return (_state, error) => {
          if (error) {
            // O persist chama de novo com o erro de um ouvinte depois de uma abertura boa: o estado já é o da loja.
            console.error('[tchefood] falha ao abrir os dados salvos', error);
            if (opened) return;
            // Seguir daqui mostraria a demonstração e a primeira gravação apagaria a loja: `hydrated` fica false, nada
            // mais é gravado e a tela avisa (StorageGuard) (auditoria geral de 22/12/2026, P1-22).
            markLoadFailed(STATE_KEY, error);
            return;
          }
          opened = true;
          clearLoadFailed(STATE_KEY);
          // Estado novo vindo do armazenamento: o relógio monotônico da sessão anterior não vale mais.
          loginLockClock = null;
          // Com o fallback síncrono (localStorage), este callback roda ainda dentro de
          // create(), antes de useTcheStore existir; adiamos para depois da atribuição.
          // Sessão salva antes de cloudTenantId existir: a loja dos dados é a da sessão.
          // Aparelho de uma versão anterior, ligado à nuvem, sem o vínculo gravado: grava agora
          // (GPT, rodada 11 do PR #54).
          queueMicrotask(() =>
            useTcheStore.setState((s) => ({
              hydrated: true,
              cloudTenantId: inferCloudTenantId(s),
              ...(s.cloud && s.cloudLinkedTenantId === undefined ? { cloudLinkedTenantId: s.cloud.tenant_id } : {}),
            })),
          );
        };
      },
    },
  ),
);

// Conexão da loja que o monitor da nuvem (cloudReachability) serve: muda, na mesma hora em que o estado muda, quando a
// loja conectada (url + loja) troca ou o aparelho desconecta e conecta de novo (auditoria #59 r6 P2-01). Renovar o
// token (mesma url e loja, sem passar por "desconectado") não é outra conexão.
const connectionOf = (cloud: CloudSession | null): string | null => (cloud ? `${cloud.url}|${cloud.tenant_id}` : null);
let activeConnection = connectionOf(useTcheStore.getState().cloud);
useTcheStore.subscribe((state) => {
  const next = connectionOf(state.cloud);
  if (next === activeConnection) return;
  activeConnection = next;
  cloudConnectionChanged();
});

/**
 * Quem está no aparelho confirmou, na tela de falha ao abrir, que ele começa do zero: abre de novo. Se nesse meio tempo
 * os dados voltarem a ser lidos, é a loja que abre, não a demonstração.
 */
export async function openAsNewDevice(): Promise<void> {
  confirmNewDevice(STATE_KEY);
  await useTcheStore.persist.rehydrate();
}

/**
 * Grava agora o estado atual no aparelho (IndexedDB) e espera a gravação terminar. O persist
 * grava a cada set() sem esperar; antes de uma chamada à nuvem que não pode se perder (acerto com
 * o entregador), espere esta para o app fechado logo depois não perder o que foi guardado
 * (auditoria interna do PR #54). A transação nova fica atrás das anteriores no IndexedDB.
 * Devolve false se a gravação falhou (nunca lança), também quando o estado só ficou na memória porque o
 * IndexedDB e o localStorage recusaram (o adaptador do persist cai para a memória sem avisar; Codex no PR #54),
 * e quando a leitura de volta, a mesma da reabertura do app, não devolve o que foi gravado (GPT, rodada 18 do PR #54).
 */
export async function awaitPersisted(overrides?: Partial<TcheState>): Promise<boolean> {
  try {
    const o = useTcheStore.persist.getOptions();
    if (!o.storage || !o.name) return false;
    // Instância sem lock de escrita ou hidratação provisória: nada do que se grava aqui conta como gravado.
    if (getStorageStatus() !== 'ok') return false;
    // Outra gravação do persist (a leitura da nuvem a cada 10 s) pode cair entre a gravação e a leitura de volta:
    // tenta de novo com o estado de agora, até 3 vezes.
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = { ...useTcheStore.getState(), ...(overrides ?? {}) } as TcheState;
      const state = o.partialize ? o.partialize(current) : current;
      const value = { state, version: o.version };
      await o.storage.setItem(o.name, value);
      if (storedOnlyInMemory(o.name) || getStorageStatus() !== 'ok') return false;
      // Lê de volta pelo mesmo caminho da reabertura do app: só vale o que volta igual (GPT, rodada 18 do PR #54).
      const back = await o.storage.getItem(o.name);
      if (JSON.stringify(back) === JSON.stringify(value)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function migratePersisted(persisted: unknown, version: number): unknown {
  if (!persisted || typeof persisted !== 'object') return persisted;
  const st = { ...(persisted as Record<string, unknown>) };
  if (version < 2) {
    if (Array.isArray(st.products)) st.products = (st.products as Product[]).map((p) => ({ ...p, active: p.active ?? true }));
    if (Array.isArray(st.tables)) st.tables = (st.tables as DiningTable[]).map((t) => ({ ...t, active: t.active ?? true }));
    st.priceSchedules = Array.isArray(st.priceSchedules) ? st.priceSchedules : [];
    st.rolePermissions = Array.isArray(st.rolePermissions) ? st.rolePermissions : [];
    st.cloud = st.cloud ?? null;
    st.syncStatus = st.syncStatus ?? { last_success_at: null, last_error: null, last_error_at: null, blocked_event_id: null };
  }
  if (version < 3) {
    // Fase 5: colunas novas com valor neutro (nada da loja é apagado) e a mesa técnica do balcão.
    if (Array.isArray(st.products)) {
      st.products = (st.products as Product[]).map((p) => ({ ...p, sold_by_weight: p.sold_by_weight ?? false, tare_weight_grams: p.tare_weight_grams ?? 0, cost_price: p.cost_price ?? 0 }));
    }
    if (Array.isArray(st.modifierOptions)) {
      st.modifierOptions = (st.modifierOptions as ModifierOption[]).map((o) => ({ ...o, volume_ml: o.volume_ml ?? null }));
    }
    if (Array.isArray(st.orderItems)) {
      st.orderItems = (st.orderItems as OrderItem[]).map((i) => ({
        ...i,
        weight_gross_grams: i.weight_gross_grams ?? null,
        weight_tare_grams: i.weight_tare_grams ?? null,
        weight_source: i.weight_source ?? null,
        keg_volume_ml: i.keg_volume_ml ?? null,
      }));
    }
    if (Array.isArray(st.tables)) {
      const tables = (st.tables as DiningTable[]).map((t) => ({ ...t, kind: t.kind ?? 'TABLE' }));
      const tenantId = (st.tenant as Tenant | undefined)?.id ?? tables[0]?.tenant_id;
      if (tenantId && !tables.some((t) => t.kind === 'COUNTER')) tables.push(counterTable(tenantId));
      st.tables = tables;
    }
    for (const key of ['kegTaps', 'kegTapProducts', 'kegHistory', 'eventTickets', 'loyaltyCustomers', 'cashbackLedger'] as const) {
      st[key] = Array.isArray(st[key]) ? st[key] : [];
    }
  }
  let out: Record<string, unknown> = st;
  if (version < 4) {
    // Totem: comandas ganham os campos de senha (null) e a loja ganha a mesa técnica KIOSK.
    out = migrateToKiosk(st as Partial<TcheState>) as Record<string, unknown>;
  }
  if (version < 5) {
    // Compras por XML: produtos ganham estoque e código de barras; listas de compra vazias.
    if (Array.isArray(out.products)) {
      out.products = (out.products as Array<Record<string, unknown>>).map((p) => ({
        ...p,
        cost_price: typeof p.cost_price === 'number' ? p.cost_price : 0,
        stock_quantity: typeof p.stock_quantity === 'number' ? p.stock_quantity : 0,
        barcode: typeof p.barcode === 'string' ? p.barcode : null,
      }));
    }
    for (const key of ['suppliers', 'purchaseInvoices', 'purchaseInvoiceItems', 'stockMovements', 'supplierProductLinks']) {
      if (!Array.isArray(out[key])) out[key] = [];
    }
  }
  if (version < 6) {
    // Combos: nada vira combo sozinho; opções e itens ficam como eram.
    const fill = (key: string, f: (r: Record<string, unknown>) => Record<string, unknown>) => {
      if (Array.isArray(out[key])) out[key] = (out[key] as Array<Record<string, unknown>>).map(f);
    };
    fill('products', (p) => ({ ...p, is_combo: p.is_combo === true }));
    fill('modifierOptions', (o) => ({
      ...o,
      component_product_id: typeof o.component_product_id === 'string' ? o.component_product_id : null,
      component_quantity: typeof o.component_quantity === 'number' ? o.component_quantity : 1,
    }));
    fill('orderItems', (i) => ({ ...i, combo_parent_item_id: typeof i.combo_parent_item_id === 'string' ? i.combo_parent_item_id : null }));
  }
  if (version < 7) {
    out.pullStatus = out.pullStatus ?? EMPTY_PULL_STATUS;
  }
  if (version < 8) {
    // Caixa: listas vazias (a loja abre o primeiro caixa depois da atualização).
    for (const key of ['cashSessions', 'cashMovements']) {
      if (!Array.isArray(out[key])) out[key] = [];
    }
  }
  if (version < 9) {
    // A regra do meio a meio deixa de ser do aparelho e passa a ser da loja.
    const rule = out.halfAndHalfPricing === 'AVERAGE' ? 'AVERAGE' : 'HIGHEST';
    if (out.tenant && typeof out.tenant === 'object') {
      const t = out.tenant as Record<string, unknown>;
      const migrated: Record<string, unknown> = { ...t, half_and_half_pricing: t.half_and_half_pricing === 'AVERAGE' || t.half_and_half_pricing === 'HIGHEST' ? t.half_and_half_pricing : rule };
      out.tenant = migrated;
      // Loja já ligada à nuvem com "média": o banco nasce com "maior preço" e o próximo download
      // trocaria a regra em silêncio. Sobe a regra do aparelho antes.
      if (out.cloud && migrated.half_and_half_pricing === 'AVERAGE' && typeof migrated.id === 'string') {
        const queue = Array.isArray(out.outbox) ? (out.outbox as unknown[]) : [];
        out.outbox = [...queue, syncEvent('tenants', 'UPDATE', migrated as { id: UUID })];
      }
    }
    delete out.halfAndHalfPricing;
    if (Array.isArray(out.orderItems)) {
      out.orderItems = (out.orderItems as Array<Record<string, unknown>>).map((i) => ({
        ...i,
        priced_at: typeof i.priced_at === 'string' ? i.priced_at : null,
        half_product_ids: Array.isArray(i.half_product_ids) ? i.half_product_ids : [],
        modifier_option_ids: Array.isArray(i.modifier_option_ids) ? i.modifier_option_ids : [],
      }));
    }
  }
  if (version < 10) {
    // Entrega própria: a loja cadastra bairros e entregadores depois da atualização.
    for (const key of ['deliveryZones', 'couriers', 'ownDeliveries', 'courierSettlements']) {
      if (!Array.isArray(out[key])) out[key] = [];
    }
  }
  if (version < 11) {
    if (!Array.isArray(out.reviews)) out.reviews = [];
  }
  if (version < 12) {
    const auditLogs = Array.isArray(out.auditLogs) ? (out.auditLogs as AuditLog[]) : [];
    const outbox = Array.isArray(out.outbox) ? (out.outbox as SyncEvent[]) : [];
    const rejected = Array.isArray(out.syncRejected) ? (out.syncRejected as RejectedSyncEvent[]) : [];
    const queued = migrateCashbackRedeemQueue([...rejected.map((r) => r.event), ...outbox], auditLogs);
    const rejectedIds = new Set(rejected.map((r) => r.event.id));
    out.syncRejected = rejected.flatMap((r) => {
      const ev = queued.find((e) => e.id === r.event.id);
      return ev ? [{ ...r, event: ev }] : [];
    });
    out.outbox = queued.filter((e) => !rejectedIds.has(e.id));
  }
  return out;
}

/**
 * Fila gravada antes da v12: o resgate de cashback subia em três partes (audit_log
 * CASHBACK_REDEEMED, baixa dos créditos por UPDATE e o REDEEM). Agora sobe numa chamada
 * (tchefood_register_cashback_redeem), que faz as três no banco. O REDEEM ganha o id do
 * audit_log do resgate; o audit_log e as baixas ainda na fila saem dela (o banco recusaria
 * a baixa direta). Se o audit_log já tinha subido, a função usa o que está gravado; se
 * parte das baixas já tinha subido, a função só conta esse crédito como já baixado com a
 * prova na nuvem (o audit_log deste resgate, desta conta, cliente e valor) e sem dúvida de
 * a qual resgate ele pertence; senão recusa e o gerente concilia (legacy_predebited).
 */
export function migrateCashbackRedeemQueue(events: SyncEvent[], auditLogs: AuditLog[]): SyncEvent[] {
  const redeems = events.filter((e) => e.table === 'cashback_ledger' && e.op === 'INSERT' && e.payload.entry_type === 'REDEEM' && !e.cashback_redeem);
  if (!redeems.length) return events;
  const orderIds = new Set(redeems.map((e) => String(e.payload.order_id)));
  const auditFor = (orderId: string) =>
    events.find((e) => e.table === 'audit_logs' && e.op === 'INSERT' && e.payload.action_type === 'CASHBACK_REDEEMED' && e.payload.order_id === orderId)?.row_id ??
    auditLogs.find((l) => l.action_type === 'CASHBACK_REDEEMED' && l.order_id === orderId)?.id;
  return events.flatMap((e) => {
    if (e.table === 'cashback_ledger' && e.op === 'UPDATE' && e.depends_on_order_id && orderIds.has(e.depends_on_order_id)) return [];
    if (e.table === 'audit_logs' && e.op === 'INSERT' && e.payload.action_type === 'CASHBACK_REDEEMED' && orderIds.has(String(e.payload.order_id))) return [];
    if (redeems.includes(e)) {
      const audit = auditFor(String(e.payload.order_id));
      // As baixas dos créditos subiam ANTES do resgate: se parte delas já subiu, o
      // servidor encontra essa baixa sem resgate do cliente e não a consome de novo.
      return [audit ? { ...e, cashback_redeem: { audit_id: audit, legacy_predebited: true } } : e];
    }
    return [e];
  });
}

/** Mesa técnica da venda de balcão (Ficha Rápida) de uma loja. */
export function counterTable(tenantId: UUID): DiningTable {
  return {
    id: uuid(),
    tenant_id: tenantId,
    number: 900,
    label: 'Balcão / Eventos',
    area: 'Balcão & Eventos',
    capacity: 1,
    status: 'FREE',
    qr_code_token: null,
    current_order_id: null,
    active: true,
    updated_at: nowISO(),
    kind: 'COUNTER',
  };
}

/** Permissão do usuário logado (padrão + exceções da loja). */
export function selectCan(s: TcheState, permission: Permission): boolean {
  const user = s.staff.find((u) => u.id === s.currentUserId && u.active);
  return can(user?.role, permission, s.rolePermissions);
}

// ---------------------------------------------------------------------------
// Seletores puros (reutilizados pelas telas)
// ---------------------------------------------------------------------------
export function selectCurrentUser(s: TcheState): StaffUser | null {
  return s.staff.find((u) => u.id === s.currentUserId) ?? null;
}

export function isManagerRole(role: StaffUser['role'] | undefined): boolean {
  return role === 'MANAGER' || role === 'OWNER';
}

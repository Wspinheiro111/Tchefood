/**
 * HAL — Camada de Abstração de Hardware de pagamento (Stone & PagBank).
 *
 * Todas as cobranças passam por IPaymentTerminalDriver. Os drivers reais
 * (StonePosDriver / PagBankPlugPagDriver) tentam primeiro o hardware/SDK
 * nativo; quando ele não existe, só a loja de demonstração delega a cobrança ao
 * MockTerminalDriver, que renderiza a maquininha interativa na tela e devolve
 * NSU, cAut e bandeira gerados. Loja real sem maquininha não cobra cartão: NSU
 * e autorização nunca são inventados (auditoria geral de 22/12/2026, P0-1).
 */
import { create } from 'zustand';
import type { AcquirerType, OperationMode, PaymentMethod, PosTerminal } from '../../types';
import { uuid } from '../ids';
import {
  IdempotencyRegistry,
  SerialQueue,
  classifyPlugPagResult,
  classifyStoneDeepLink,
  manualReviewMessage,
  missingApprovalProof,
  parseCents,
  terminalUserReference,
  type PlugPagRawResult,
  type StoneDeepLinkRaw,
} from './terminalGuard';
import { UniversalEscPosBuilder } from '../../services/printer/escposBuilder';
import { MercadoPagoPointDriver } from './mercadoPagoPointDriver';
import { ExternalTerminalDriver } from './externalTerminal';
import { getReviewHoldByKey, HOLD_CENTRAL_UNSAVED, onBeforeReviewHoldCleared, reviewHoldClearBlockedByStorage, reviewHoldKey, reviewHoldSaved, reviewHoldsUnsaved, setReviewHold, type ReviewHold } from './reviewHolds';
import {
  decideStoneHoldRelease,
  isStoneLedgerList,
  isStoneLedgerStatus,
  stoneItemNeedsManager,
  stoneResolutionConfirmed,
  stoneVersionOf,
  type StoneLedgerRead,
  type StoneLedgerStatus,
  type StoneReleaseDecision,
  type StoneReleaseReason,
  type StoneVersion,
} from './stoneHoldRelease';

type ReviewHoldInput = Omit<ReviewHold, 'created_at'>;

export const ACQUIRER_CNPJ: Record<'STONE' | 'PAGBANK' | 'MERCADO_PAGO', string> = {
  STONE: '16501555000157',
  PAGBANK: '08561701000101',
  MERCADO_PAGO: '10573521000191', // Mercado Pago Instituição de Pagamento Ltda.
};

export type CardBrand = 'VISA' | 'MASTERCARD' | 'ELO' | 'PIX';

/** Autorização do gerente para encerrar uma cobrança antes do prazo (conferida no servidor). */
export interface ManagerAbort {
  manager_pin: string;
  reason: string;
  /** Auditoria interna 2 (P2-5): o servidor recusou o PIN (403); a cobrança segue até o prazo. Nunca recebe o PIN. */
  onRefused?: (message: string) => void;
}

export interface ChargeRequest {
  request_id: string;
  idempotency_key: string;
  amount: number;
  method: Exclude<PaymentMethod, 'CASH' | 'VOUCHER'>;
  table_label: string;
  order_id: string;
  /** Mensagem extra exibida no visor (ex.: "Cota 2 de 4"). */
  description: string;
  /** Mesa "por item consumido": itens que esta cobrança quita (a Stone nativa os guarda para recuperar depois de reiniciar). */
  item_ids?: string[];
}

export interface TerminalApproved {
  status: 'APPROVED';
  acquirer: AcquirerType;
  /** null só na maquininha separada (EXTERNAL): o comprovante digitado não traz credenciadora, bandeira nem série. */
  acquirer_cnpj: string | null;
  card_brand: CardBrand | null;
  nsu: string;
  /** No Pix da maquininha separada é o código da transação, ou null se o papel não traz. */
  authorization_code: string | null;
  terminal_serial: string | null;
  terminal_id: string | null;
  masked_pan: string | null;
  mode: OperationMode;
  /** Stone nativa: evidência financeira do retorno (ATK/ITK, autorização, valor...; nunca o PAN), para a trava se o registro falhar. */
  evidence?: Record<string, string>;
}

export interface TerminalDeclined {
  status: 'DECLINED';
  acquirer: AcquirerType;
  reason: string;
  terminal_serial: string | null;
  terminal_id: string | null;
  /**
   * Point (Mercado Pago): true só quando a recusa veio do servidor (point-charge respondeu DECLINED). Recusa
   * local (nada foi mandado) não vira pagamento recusado com a chave da cobrança.
   */
  server_confirmed?: true;
}

/**
 * Resultado que não se pode afirmar nem como aprovado nem como recusado
 * (SDK inconsistente, aprovação sem NSU/autorização, queda no meio). Não gera
 * pagamento: o operador confere o extrato da maquininha antes de cobrar de novo.
 */
export interface TerminalManualReview {
  status: 'MANUAL_REVIEW';
  acquirer: AcquirerType;
  reason: string;
  failure_code: string;
  terminal_serial: string | null;
  terminal_id: string | null;
  /** Stone nativa: evidência financeira do retorno (ATK/ITK, autorização, valor...; nunca o PAN), gravada na trava (P1-75-26). */
  evidence?: Record<string, string>;
}

export type TerminalResult = TerminalApproved | TerminalDeclined | TerminalManualReview;

export interface IPaymentTerminalDriver {
  readonly acquirer: AcquirerType;
  readonly mode: OperationMode;
  readonly terminal: PosTerminal | null;
  /**
   * Motivo pelo qual este driver não tem como cobrar agora (nenhuma maquininha de verdade e loja que não é a de
   * demonstração), ou null. A tela pergunta antes de reservar ou travar qualquer coisa: nada foi enviado. Driver
   * que sempre fala com uma maquininha (Point) não implementa.
   */
  chargeUnavailable?(): string | null;
  /** Dispara a cobrança e resolve quando a maquininha aprova/recusa. */
  charge(req: ChargeRequest): Promise<TerminalResult>;
  /** Imprime texto puro na bobina térmica de 58mm (32 colunas). */
  print(lines: string[]): Promise<void>;
  /** Cancela uma cobrança pendente no terminal (Mercado Pago: só com a autorização do gerente). */
  abort(requestId: string, auth?: ManagerAbort): void;
}

// ---------------------------------------------------------------------------
// Barramento entre drivers e o simulador visual
// ---------------------------------------------------------------------------
export type Chassis = 'STONE' | 'PAGBANK';

/** Marca da maquininha em que o app está rodando (ponte do APK); fora dela, Stone. */
export function deviceChassis(): Chassis {
  const w = (typeof window === 'undefined' ? {} : window) as unknown as { StoneBridge?: { pay?: unknown }; PlugPagBridge?: { doPayment?: unknown } };
  return w.PlugPagBridge?.doPayment && !w.StoneBridge?.pay ? 'PAGBANK' : 'STONE';
}

export interface PendingCharge {
  request: ChargeRequest;
  chassis: Chassis;
  mode: OperationMode;
  terminal: PosTerminal | null;
  resolve: (r: TerminalResult) => void;
}

export interface PrintJob {
  id: string;
  title: string;
  lines: string[];
  chassis: Chassis;
  /** Linha em fonte gigante no topo (ex.: nome do item na ficha de evento). */
  headline?: string;
  /** QR Code impresso ao final (DANFE NFC-e). */
  qr?: string;
  /** Linhas após o QR Code. */
  footer?: string[];
}

interface TerminalBus {
  pending: PendingCharge | null;
  printQueue: PrintJob[];
  simulatorOpen: boolean;
  chassis: Chassis;
  setChassis: (c: Chassis) => void;
  openSimulator: (c?: Chassis) => void;
  closeSimulator: () => void;
  submit: (p: PendingCharge) => void;
  finish: (r: TerminalResult) => void;
  enqueuePrint: (job: Omit<PrintJob, 'id'>) => void;
  dismissPrint: (id: string) => void;
}

export const useTerminalBus = create<TerminalBus>((set, get) => ({
  pending: null,
  printQueue: [],
  simulatorOpen: false,
  chassis: deviceChassis(),
  setChassis: (c) => set({ chassis: c }),
  openSimulator: (c) => set({ simulatorOpen: true, ...(c ? { chassis: c } : {}) }),
  closeSimulator: () => {
    const p = get().pending;
    if (p) {
      p.resolve({
        status: 'DECLINED',
        acquirer: p.chassis,
        reason: 'Operação cancelada no terminal',
        terminal_serial: p.terminal?.serial_number ?? `${p.chassis}-EMBEDDED`,
        terminal_id: p.terminal?.id ?? null,
      });
    }
    set({ simulatorOpen: false, pending: null });
  },
  submit: (p) => set({ pending: p, simulatorOpen: true, chassis: p.chassis }),
  finish: (r) => {
    const p = get().pending;
    set({ pending: null });
    p?.resolve(r);
  },
  enqueuePrint: (job) => set({ printQueue: [...get().printQueue, { ...job, id: uuid() }], simulatorOpen: true, chassis: job.chassis }),
  dismissPrint: (id) => set({ printQueue: get().printQueue.filter((j) => j.id !== id) }),
}));

/**
 * Imprime um documento (DANFE, conferência) na bobina física do aparelho quando
 * existe ponte nativa; no navegador, cai no simulador visual.
 *  - SmartPosNative.printInternalEscPos: ESC/POS 58mm com QR Code nativo (GS ( k)
 *  - PlugPagBridge.printText: texto puro; o QR vira a URL de consulta impressa
 *  - StoneBridge.print (DeepLink): devolve 'REQUESTED' = o app de impressão da Stone foi aberto; o DeepLink não devolve
 *    resultado, então falta de papel, tampa aberta ou cancelamento NÃO são detectados. A tela nunca diz "impresso" nesse caso.
 */
export function printDocument(job: Omit<PrintJob, 'id'>): 'NATIVE' | 'REQUESTED' | 'SIMULATOR' {
  const w = window as unknown as {
    SmartPosNative?: { printInternalEscPos?: (b64: string) => string };
    PlugPagBridge?: { printText?: (text: string) => void };
    StoneBridge?: { print?: (linesJson: string) => boolean };
  };
  if (w.SmartPosNative?.printInternalEscPos) {
    const b = new UniversalEscPosBuilder('58MM');
    for (const l of job.lines) b.line(l);
    if (job.qr) b.qrCode(job.qr);
    for (const l of job.footer ?? []) b.line(l);
    b.logo();
    b.cut(false);
    const r = JSON.parse(w.SmartPosNative.printInternalEscPos(b.toBase64())) as { success: boolean; error?: string };
    if (!r.success) throw new Error(r.error ?? 'Falha na impressora interna');
    return 'NATIVE';
  }
  if (w.PlugPagBridge?.printText) {
    w.PlugPagBridge.printText([...job.lines, ...(job.qr ? ['', job.qr, ''] : []), ...(job.footer ?? [])].join('\n'));
    return 'NATIVE';
  }
  if (w.StoneBridge?.print) {
    // DeepLink de impressão da Stone: só texto; o QR vira a URL de consulta impressa. Não devolve confirmação de impressão.
    const lines = [...job.lines, ...(job.qr ? ['', job.qr, ''] : []), ...(job.footer ?? [])];
    if (!w.StoneBridge.print(JSON.stringify(lines))) throw new Error('App de impressão da Stone não encontrado');
    return 'REQUESTED';
  }
  useTerminalBus.getState().enqueuePrint(job);
  return 'SIMULATOR';
}

// ---------------------------------------------------------------------------
// Geradores de metadados (iguais aos formatos das adquirentes)
// ---------------------------------------------------------------------------
function randomDigits(n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 10).toString();
  return s;
}

export function generateNsu(): string {
  return randomDigits(6);
}

export function generateAuthorizationCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

export function randomCardBrand(): Exclude<CardBrand, 'PIX'> {
  const r = Math.random();
  return r < 0.45 ? 'VISA' : r < 0.85 ? 'MASTERCARD' : 'ELO';
}

const BIN_BY_BRAND: Record<Exclude<CardBrand, 'PIX'>, string> = {
  VISA: '4',
  MASTERCARD: '5',
  ELO: '6',
};

export function maskedPan(brand: CardBrand): string | null {
  if (brand === 'PIX') return null;
  return `${BIN_BY_BRAND[brand]}${randomDigits(5)}******${randomDigits(4)}`;
}

// ---------------------------------------------------------------------------
// MockTerminalDriver — simulação visual completa
// ---------------------------------------------------------------------------
export class MockTerminalDriver implements IPaymentTerminalDriver {
  readonly acquirer: AcquirerType;
  constructor(
    readonly chassis: Chassis,
    readonly mode: OperationMode,
    readonly terminal: PosTerminal | null,
    /** Só a loja de demonstração aprova no simulador; sem dizer, não aprova. A impressão na tela vale sempre. */
    private readonly simulateCharge = false,
  ) {
    this.acquirer = chassis;
  }

  chargeUnavailable(): string | null {
    if (this.simulateCharge) return null;
    return this.mode === 'TEF_POS_WIRELESS'
      ? `A maquininha ${this.terminal?.name ?? 'escolhida'} ainda não recebe cobrança por este sistema. Nada foi cobrado.`
      : `Nenhuma maquininha ${this.chassis === 'PAGBANK' ? 'PagBank' : 'Stone'} ligada a este aparelho. Nada foi cobrado.`;
  }

  charge(request: ChargeRequest): Promise<TerminalResult> {
    // Segunda barreira: quem chamar sem perguntar antes também não abre o simulador.
    const unavailable = this.chargeUnavailable();
    if (unavailable) {
      return Promise.resolve({
        status: 'DECLINED', acquirer: this.chassis, reason: unavailable, terminal_serial: this.terminal?.serial_number ?? `${this.chassis}-EMBEDDED`, terminal_id: this.terminal?.id ?? null,
      });
    }
    return new Promise<TerminalResult>((resolve) => {
      useTerminalBus.getState().submit({ request, chassis: this.chassis, mode: this.mode, terminal: this.terminal, resolve });
    });
  }

  async print(lines: string[]): Promise<void> {
    useTerminalBus.getState().enqueuePrint({ title: 'Impressão', lines, chassis: this.chassis });
  }

  abort(_requestId: string): void {
    useTerminalBus.getState().closeSimulator();
  }
}

// ---------------------------------------------------------------------------
// StonePosDriver — TEF POS Sem Fio (Stone Connect) + DeepLink local
// ---------------------------------------------------------------------------
interface StoneBridge {
  /** Abre o app de pagamento da Stone (DeepLink) e devolve o retorno em window.onStoneResult. */
  pay?: (json: string) => void;
  /** Pede a impressão ao app de impressão da Stone (DeepLink). false = nem abriu; true = pedido enviado, sem confirmação de papel. */
  print?: (linesJson: string) => boolean;
  /** Resultados que a ponte guardou e ainda não chegaram a uma cobrança (JSON array); não apaga nada. */
  unresolved?: () => string;
  /** Tira um resultado de unresolved() depois de o app guardá-lo ou o operador conferi-lo (só a versão `rev` que ele conferiu). */
  ack?: (id: string, rev: string) => boolean;
  /** Esta operação (request_id ou chave financeira) já esteve no livro? Só false prova que nunca foi iniciada. */
  known?: (requestId: string, idempotencyKey: string) => boolean;
  /**
   * Encerra a pendência (identificador + chave financeira + versão conferida) antes de a trava e a reserva saírem; `manager`
   * = PIN do gerente conferido (exigido quando o livro não guardou todos os retornos). true = encerrada e gravada.
   */
  settle?: (id: string, idempotencyKey: string, rev: string, note: string, manager: boolean) => boolean;
  /** O que o livro sabe da operação (JSON de StoneLedgerStatus): confirma um encerramento por identidade e versão. */
  status?: (id: string, idempotencyKey: string) => string;
}

/** Sem retorno da Stone depois disso, a cobrança vira revisão manual (a ponte também a marca como perdida). */
export const STONE_RESULT_TIMEOUT_MS = 5 * 60 * 1000;

const stoneIdempotency = new IdempotencyRegistry<ChargeRequest, TerminalResult>(
  (r) => `${r.idempotency_key}|${Math.round(r.amount * 100)}|${r.method}|${r.order_id}`,
);

/**
 * Cobranças nativas da Stone em andamento. A maquininha processa uma por vez, e cada resultado do callback
 * window.onStoneResult é entregue SÓ à cobrança dona dele (o request_id que a ponte tira do order_id devolvido
 * pela Stone), nunca à última que foi iniciada. A idempotência que vale é a do livro da ponte Android
 * (sobrevive a reinício); aqui o registro só devolve o mesmo resultado à mesma tela enquanto ela vive.
 */
const stoneInFlight = new Map<string, (r: StoneDeepLinkRaw) => void>();
/** Cobranças que estão registrando o início no servidor, antes de abrir a maquininha: também ocupam a maquininha. */
const stoneStarting = new Set<string>();

/**
 * Porta de entrada da cobrança nativa em loja ligada à nuvem (auditoria #75, rodada 14, P0-75-38): antes de abrir a
 * maquininha, o servidor registra que a operação desta reserva vai começar. É esse registro que faz a liberação posterior
 * da reserva deixar o valor retido. `needed` responde na hora (sem rede) se há o que registrar; `report` só devolve ok com
 * a confirmação do servidor. Instalada por stoneCentral (que conhece a reserva e a sessão).
 */
export interface StoneStartGate {
  needed: (idempotencyKey: string) => boolean;
  /** `stillValid`: a autorização tem validade; conferida de novo no instante de abrir a maquininha. */
  report: (idempotencyKey: string, requestId: string) => Promise<{ ok: true; stillValid?: () => boolean } | { ok: false; error: string }>;
}
export const STONE_START_GATE_EXPIRED = 'A confirmação do servidor para esta cobrança da Stone perdeu a validade antes de a maquininha abrir. Nada foi enviado; tente de novo.';
let stoneStartGate: StoneStartGate | null = null;
export function setStoneStartGate(gate: StoneStartGate | null): void {
  stoneStartGate = gate;
}
export const STONE_START_GATE_FAILED = 'Não foi possível registrar esta cobrança da Stone no servidor. Nada foi enviado à maquininha; tente de novo.';
/** Chaves financeiras já enviadas à ponte neste processo (chave -> request_id): a mesma operação com outro request_id é repetição. */
const stoneKeys = new Map<string, string>();
/** request_id -> versão (rev) do resultado entregue à tela, para o ack condicional. */
const stoneRevs = new Map<string, string>();
/**
 * request_id -> hora em que o resultado foi entregue à tela. Enquanto a tela finaliza a cobrança (grava o pagamento e dá o
 * ack), a recuperação periódica NÃO disputa a pendência: ela só olha depois do prazo (tela travada ou fechada). P0-75-31.
 */
const stoneFinalizing = new Map<string, number>();
export const STONE_FINALIZING_MS = 60_000;
const finalizingNow = (id: string, nowMs = Date.now()) => {
  const at = stoneFinalizing.get(id);
  return at !== undefined && nowMs - at < STONE_FINALIZING_MS;
};

function installStoneCallback(): void {
  const w = window as unknown as { onStoneResult?: (r: StoneDeepLinkRaw) => boolean };
  // Devolve true só quando uma cobrança em espera recebeu o resultado. Sem correspondência (ex.: depois de um
  // timeout ou abort) devolve false e a ponte mantém o resultado em unresolved(), sem perder a evidência.
  w.onStoneResult = (r) => {
    const id = r.request_id ?? undefined;
    const resolve = id ? stoneInFlight.get(id) : undefined;
    if (!id || !resolve) return false;
    // Versão do resultado que a tela recebeu: o ack só vale para ela (um retorno tardio muda a versão).
    if (r.rev !== undefined && r.rev !== null) stoneRevs.set(id, String(r.rev));
    stoneFinalizing.set(id, Date.now());
    stoneInFlight.delete(id);
    resolve(r);
    return true;
  };
}

/** Item de unresolved(): resultado da Stone que a ponte guardou e nenhuma cobrança em espera recebeu. */
export interface StoneUnresolvedItem extends StoneDeepLinkRaw {
  id: string;
  state: 'result' | 'lost' | 'unmatched' | string;
  /** Versão do resultado: o ack só vale para a versão que o app conferiu. */
  rev?: number | string;
  amount_cents?: number;
  /** Chave da operação financeira, comanda e modalidade pedidas (só em cobranças do livro, não nos retornos sem dono). */
  idempotency_key?: string;
  order_ref?: string;
  transaction_type?: string;
  /** Itens da mesa "por item" que a cobrança quitaria. */
  item_ids?: string[];
  storage_failed?: string;
  /** Retornos diferentes do primeiro para a mesma cobrança (estado "conflict"): nada foi descartado. */
  conflicts?: Array<Record<string, unknown>>;
  /** Retornos distintos que passaram do limite do livro e não ficaram guardados (o ack definitivo é recusado). */
  conflicts_dropped?: number | string;
  /** O livro não guardou todas as impressões digitais: não distingue retransmissão de retorno novo (o ack definitivo é recusado). */
  fingerprints_saturated?: boolean | string;
  /** Serial lido do aparelho pela ponte no momento da leitura. */
  terminal_serial?: string | null;
}

/** Como foi a leitura das pendências da ponte: sem ponte, lida (talvez vazia) ou com erro (não se sabe o que há). */
export type StoneUnresolvedRead =
  | { status: 'no_bridge'; items: [] }
  | { status: 'ok'; items: StoneUnresolvedItem[] }
  | { status: 'error'; items: [] };

export function readStoneUnresolved(): StoneUnresolvedRead {
  const bridge = (window as unknown as { StoneBridge?: StoneBridge }).StoneBridge;
  if (!bridge?.unresolved) return { status: 'no_bridge', items: [] };
  try {
    const parsed = JSON.parse(bridge.unresolved()) as unknown;
    // A lista só vale inteira: cada registro bem formado como a ponte escreve (estado conhecido, revisão inteira, chave
    // financeira quando há dono) e sem identificador repetido. Qualquer outra coisa = livro ilegível (P1-75-37).
    return isStoneLedgerList(parsed) ? { status: 'ok', items: parsed as unknown as StoneUnresolvedItem[] } : { status: 'error', items: [] };
  } catch {
    return { status: 'error', items: [] };
  }
}

/** Lista o que a ponte guardou sem dono ou sem entrega (para conferência do gerente). Nunca apaga. */
export function listStoneUnresolved(): StoneUnresolvedItem[] {
  return readStoneUnresolved().items;
}

/**
 * Só depois de o resultado estar guardado no app (pagamento registrado, recusa registrada ou trava de conferência
 * gravada) ou conferido pelo gerente. Receber o resultado na página NÃO basta: a ponte só o tira de unresolved() aqui.
 * `rev` é a versão que o app conferiu: se um retorno tardio mudou o resultado desde então, a ponte recusa.
 */
export function ackStoneUnresolved(id: string, rev: string | number): boolean {
  const bridge = (window as unknown as { StoneBridge?: StoneBridge }).StoneBridge;
  return bridge?.ack?.(id, String(rev)) === true;
}

/** Versão do livro que a trava mostra agora: a conferência do gerente a captura quando COMEÇA e a carrega até o fim. */
export type StoneExamined = StoneVersion;
export const stoneExaminedOf = stoneVersionOf;

/** A trava não saiu porque a política da Stone recusou (texto para as telas). */
export const STONE_HOLD_KEPT = 'A pendência da Stone mudou ou não foi confirmada na maquininha: confira a versão atual antes de liberar.';

const STONE_REFUSAL_TEXT: Partial<Record<StoneReleaseReason, string>> = {
  no_bridge: 'Esta pendência é da maquininha Stone: só dá para liberar no aplicativo aberto na própria maquininha.',
  ledger_unreadable: 'Não foi possível ler as pendências da maquininha Stone agora. A trava continua: tente de novo.',
  identity_mismatch: 'A pendência da maquininha Stone não confere com esta trava (identificador ou chave do pagamento). A trava continua: chame o suporte.',
  manager_required: 'Esta pendência da Stone perdeu parte dos retornos da maquininha: só o gerente libera, com o PIN, depois de conferir no extrato.',
  cannot_resolve: 'Este aplicativo não consegue encerrar esta pendência na maquininha Stone. A trava continua: atualize o aplicativo.',
  resolution_unconfirmed: 'A maquininha Stone não confirma que esta pendência foi encerrada. A trava continua: chame o suporte.',
  hold_unsaved: 'Este aparelho não conseguiu gravar esta pendência da Stone (armazenamento cheio ou bloqueado). Nada foi encerrado: libere espaço no aparelho e tente de novo, ou chame o suporte.',
  native_open: 'A maquininha Stone ainda não devolveu o resultado desta cobrança. Confira na maquininha e tente de novo em alguns minutos.',
};
let lastStoneRefusal: StoneReleaseReason | null = null;
/** Por que a última saída de trava Stone foi recusada (para a tela dizer o que fazer). */
export function stoneRefusalMessage(): string {
  if (!lastStoneRefusal && reviewHoldClearBlockedByStorage()) return HOLD_CENTRAL_UNSAVED;
  return (lastStoneRefusal && STONE_REFUSAL_TEXT[lastStoneRefusal]) || STONE_HOLD_KEPT;
}
/** A última recusa foi porque a pendência MUDOU no livro (outro retorno da Stone) depois de conferida. */
export function stoneRefusedByNewReturn(): boolean {
  return lastStoneRefusal === 'hold_outdated' || lastStoneRefusal === 'examined_outdated';
}

/** A reserva saiu do servidor e, antes de a trava sair, a Stone enviou outro retorno: não registra mais; confere e estorna. */
export const STONE_RETURN_AFTER_RELEASE = 'A reserva foi liberada e a maquininha Stone enviou outro retorno desta cobrança: confira no extrato da Stone e estorne na maquininha se foi cobrado.';

function readStoneStatus(bridge: StoneBridge | undefined, id: string, key: string): StoneLedgerStatus | null {
  try {
    if (typeof bridge?.status !== 'function') return null;
    const parsed = JSON.parse(bridge.status(id, key)) as unknown;
    return isStoneLedgerStatus(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Guarda de saída de TODA trava Stone: cumpre a decisão da política única (stoneHoldRelease.ts). Aqui ficam só os
 * efeitos: ler a ponte, atualizar a evidência da trava recusada e, quando o livro conhece a pendência, pedir o
 * ENCERRAMENTO nativo daquela versão (settle por identificador, chave e versão) e conferir a CONFIRMAÇÃO (status) antes
 * de aprovar a saída. `dryRun`: só responde se a trava sairia; nada é encerrado na ponte. `prepareOnly` (reviewHolds):
 * encerra de verdade e a trava fica; é o passo que vem ANTES de qualquer liberação no servidor.
 */
onBeforeReviewHoldCleared((h, opts) => {
  if (h.acquirer !== 'STONE') return true;
  let bridge: StoneBridge | undefined;
  let read: StoneUnresolvedRead = { status: 'no_bridge', items: [] };
  try {
    bridge = (window as unknown as { StoneBridge?: StoneBridge }).StoneBridge;
    read = readStoneUnresolved();
  } catch {
    // Sem janela (ambiente sem WebView): não há ponte. A política decide o que isso significa para esta trava.
  }
  const key = h.idempotency_key ?? '';
  const decide = (hold: ReviewHold, r: StoneUnresolvedRead) => decideStoneHoldRelease({
    hold,
    authorized: opts.authorized === true,
    examined: opts.examined ?? null,
    read: r as StoneLedgerRead,
    canSettle: typeof bridge?.settle === 'function' && typeof bridge?.status === 'function',
    status: () => readStoneStatus(bridge, hold.evidence?.ledger_id ?? '', key),
  });
  // A trava NÃO sai. Se o livro mudou, a evidência passa a mostrar a versão nova para outra conferência.
  const refused = (hold: ReviewHold, d: Extract<StoneReleaseDecision, { verdict: 'refuse' }>) => {
    lastStoneRefusal = d.reason;
    if (d.current) setReviewHold({ ...hold, evidence: { ...(hold.evidence ?? {}), ...stoneEvidence(d.current as Partial<StoneUnresolvedItem>) } });
    return false;
  };
  const decision = decide(h, read);
  lastStoneRefusal = null;
  if (decision.verdict === 'allow') return true;
  if (decision.verdict === 'refuse') return refused(h, decision);
  if (opts.dryRun) return true;
  // O encerramento no livro tira a cobrança da recuperação nativa: com a trava só na memória (aparelho sem gravar), um
  // app fechado antes de o pagamento ficar gravado não deixaria rastro nenhum. Primeiro a trava grava (Codex em 87c1b62).
  if (opts.prepareOnly && !reviewHoldSaved(reviewHoldKey(h))) {
    lastStoneRefusal = 'hold_unsaved';
    return false;
  }
  try {
    const note = `Trava ${h.code ?? ''} da comanda ${h.order_id} liberada no caixa${decision.manager ? ' pelo gerente' : ''}, versão ${decision.rev}`;
    bridge?.settle?.(decision.id, key, decision.rev, note, decision.manager);
  } catch {
    // O desfecho é o que o livro confirmar a seguir.
  }
  // Só a confirmação explícita do livro vale: mesma operação, esta versão encerrada, nada depois dela, gravado. O retorno
  // de settle() sozinho (ou uma exceção no meio) não decide.
  if (stoneResolutionConfirmed(readStoneStatus(bridge, decision.id, key), decision.id, key, decision.rev)) return true;
  // Não encerrou: o livro mudou (retorno novo da Stone) ou não gravou. Lê de novo para a trava mostrar a versão atual.
  let again: StoneUnresolvedRead = { status: 'error', items: [] };
  try {
    again = readStoneUnresolved();
  } catch {
    // Fica como ilegível.
  }
  const now = decide(getReviewHoldByKey(reviewHoldKey(h)) ?? h, again);
  if (now.verdict === 'refuse') return refused(getReviewHoldByKey(reviewHoldKey(h)) ?? h, now);
  // O livro não mudou (a pendência continua na mesma versão) e mesmo assim não confirmou: recusou ou não gravou.
  lastStoneRefusal = 'resolution_unconfirmed';
  return false;
});

/**
 * A cobrança `requestId` teve o desfecho gravado no app: a ponte pode tirá-la da lista de pendências. Só com a versão
 * do resultado que a tela recebeu; sem ela (timeout, falha) o ack espera a recuperação, que lê a versão atual.
 * `afterHold`: o desfecho é uma trava de conferência, que só conta se ficou gravada no aparelho (não só na memória).
 */
export function acknowledgeStoneCharge(requestId: string, opts: { afterHold?: boolean } = {}): boolean {
  const rev = stoneRevs.get(requestId);
  if (rev === undefined) return false;
  if (opts.afterHold && reviewHoldsUnsaved()) return false;
  try {
    const ok = ackStoneUnresolved(requestId, rev);
    if (ok) {
      stoneRevs.delete(requestId);
      stoneFinalizing.delete(requestId);
    }
    return ok;
  } catch {
    // Sem ack a cobrança continua pendente na ponte e reaparece na recuperação: seguro.
    return false;
  }
}

/**
 * Ack do desfecho que é um PAGAMENTO (aprovado ou recusado) registrado: só depois de a gravação no aparelho
 * (IndexedDB) terminar de fato. Registrar na memória não basta: se o app fechar antes, o ack já teria tirado a evidência
 * da ponte. `durable` confirma a gravação (awaitPersisted); sem confirmação o ack espera a recuperação (P0 durabilidade).
 */
export async function acknowledgeStoneChargeDurably(requestId: string, durable: () => Promise<boolean>): Promise<boolean> {
  return (await acknowledgeStoneChargeChecked(requestId, durable)).outcome === 'acked';
}

/**
 * Como terminou o ack de um desfecho da Stone. SÓ `acked` (a ponte confirmou a versão exata que a tela recebeu) e
 * `not_stone` (a cobrança não veio do livro da Stone) deixam a cobrança seguir. Qualquer outra coisa mantém a reserva e
 * leva a conta para conferência (P0-75-31): a ausência do item em unresolved() NUNCA prova o ack (a recuperação periódica
 * ou outra tela pode tê-lo retirado depois de uma versão mais nova), e uma ponte que sumiu também não prova nada.
 * - not_durable: o desfecho não ficou gravado no aparelho; o ack nem foi tentado.
 * - refused: a gravação ficou, mas a ponte não confirmou esta versão (retorno conflitante, versão nova, falha ao gravar).
 */
export type StoneAckOutcome = 'acked' | 'not_stone' | 'not_durable' | 'refused';

export const STONE_RESULT_CHANGED = 'STONE_RESULT_CHANGED';
export const STONE_RESULT_CHANGED_MESSAGE = 'A Stone enviou outro retorno para esta cobrança, ou a confirmação do desfecho não ficou gravada. Não cobre de novo e não libere o saldo: confira o comprovante e o extrato da maquininha.';

/** O que a tela pode seguir fazendo depois do ack: só quando a ponte confirmou a versão ou a cobrança não é da Stone. */
export const stoneAckProceeds = (o: StoneAckOutcome): boolean => o === 'acked' || o === 'not_stone';

function stoneLedgerEvidence(requestId: string): Record<string, string> {
  const read = readStoneUnresolved();
  if (read.status !== 'ok') return { ledger_read: read.status };
  const item = read.items.find((i) => i.id === requestId || i.request_id === requestId);
  return item ? stoneEvidence(item) : { ledger_item: 'absent' };
}

export async function acknowledgeStoneChargeChecked(
  requestId: string,
  durable: () => Promise<boolean>,
): Promise<{ outcome: StoneAckOutcome; evidence?: Record<string, string> }> {
  if (!stoneRevs.has(requestId)) return { outcome: 'not_stone' };
  let saved = false;
  try {
    saved = await durable();
  } catch {
    saved = false;
  }
  if (!saved) return { outcome: 'not_durable', evidence: stoneLedgerEvidence(requestId) };
  if (acknowledgeStoneCharge(requestId)) return { outcome: 'acked' };
  return { outcome: 'refused', evidence: stoneLedgerEvidence(requestId) };
}

const EVIDENCE_KEYS = ['atk', 'itk', 'nsu', 'authorization_code', 'brand', 'amount', 'code', 'success', 'reason', 'response_code', 'type', 'installment_count', 'authorization_date_time', 'entry_mode'] as const;

/** Evidência financeira do retorno da Stone, só o que veio (nada inventado) e sem PAN. */
export function stoneEvidence(item: Partial<StoneUnresolvedItem>): Record<string, string> {
  const ev: Record<string, string> = {};
  const pick = (raw: Record<string, unknown>, prefix: string) => {
    for (const k of EVIDENCE_KEYS) {
      const v = raw[k];
      if (v !== undefined && v !== null && String(v) !== '') ev[`${prefix}${k}`] = String(v);
    }
  };
  pick(item as unknown as Record<string, unknown>, '');
  // Retornos conflitantes (P1-75-27): guardados com prefixo, nunca misturados ao primeiro.
  (item.conflicts ?? []).slice(0, 50).forEach((c, i) => pick(c, `conflito${i + 1}_`));
  if (item.state !== undefined) ev.ledger_state = String(item.state);
  if (item.storage_failed) ev.storage_failed = item.storage_failed;
  if (item.conflicts_dropped !== undefined && Number(item.conflicts_dropped) > 0) ev.conflitos_descartados = String(item.conflicts_dropped);
  if (item.fingerprints_saturated === true || item.fingerprints_saturated === 'true') ev.impressoes_saturadas = 'true';
  // Versão do livro que o gerente vai examinar: a resolução excepcional só vale para ela (P0-75-34).
  if (item.id) ev.ledger_id = String(item.id);
  if (item.rev !== undefined && item.rev !== null) ev.ledger_rev = String(item.rev);
  return ev;
}

/** Pagamento já registrado com a chave da operação, só o que a recuperação confere. */
export interface StonePaymentView {
  status: string;
  /** Comanda, adquirente e serial gravados no pagamento: a recuperação confere a identidade, não só o valor (P1-75-25). */
  order_id?: string;
  acquirer?: string;
  terminal_serial?: string | null;
  /** Em reais, como o Payment do app. */
  amount: number;
  method: string;
  nsu: string | null;
  authorization_code: string | null;
}

export interface StoneRecoveryDeps {
  /** Grava a trava de conferência (setReviewHold). */
  hold: (h: ReviewHoldInput) => void;
  /**
   * O pagamento já registrado com esta chave (aprovado ou recusado), ou null. A existência da chave NÃO basta: o retorno
   * recuperado tem de dizer o mesmo (desfecho, valor, modalidade, NSU e autorização), senão vira trava (P0-75-25).
   */
  findPayment?: (idempotencyKey: string) => StonePaymentView | null;
  /** Trava já existente com esta chave: é preservada (itens, data) e só recebe a evidência. */
  existingHold?: (idempotencyKey: string) => ReviewHold | null;
  /** O pagamento/recusa registrado já está gravado no aparelho (awaitPersisted)? Sem isso o ack de pagamento não acontece. */
  durable?: () => Promise<boolean>;
}

/**
 * O pagamento registrado diz EXATAMENTE o que o retorno recuperado diz? Só então o ack automático é seguro. Retorno com
 * conflito, sem resultado ou ambíguo nunca confere: vira trava de conferência.
 */
export function stonePaymentMatches(item: StoneUnresolvedItem, p: StonePaymentView): boolean {
  if (item.state !== 'result' || (item.conflicts ?? []).length > 0 || stoneItemNeedsManager(item)) return false;
  // Identidade da operação original: a mesma comanda, a mesma adquirente e a mesma maquininha (P1-75-25).
  if (p.order_id !== undefined && item.order_ref && p.order_id !== item.order_ref) return false;
  if (p.acquirer !== undefined && p.acquirer !== 'STONE') return false;
  const cents = Number(item.amount_cents);
  const type = (item.transaction_type ?? '').toLowerCase() as 'credit' | 'debit' | 'pix';
  if (!Number.isFinite(cents) || Math.round(p.amount * 100) !== cents || p.method.toLowerCase() !== type) return false;
  const verdict = classifyStoneDeepLink(item, { request_id: item.request_id ?? '', amount_cents: cents, method: type, registered_serial: null });
  if (p.status === 'DECLINED') return verdict.status === 'DECLINED';
  if (p.status === 'APPROVED') {
    // Aprovado: o serial lido da maquininha no retorno e o do pagamento precisam existir e ser o mesmo.
    const returned = (item.terminal_serial ?? '').trim();
    const registered = (p.terminal_serial ?? '').trim();
    if (!returned || !registered || returned !== registered) return false;
    return verdict.status === 'APPROVED' && (p.nsu ?? '') === (verdict.nsu ?? '') && (p.authorization_code ?? '') === (verdict.authorization_code ?? '');
  }
  return false;
}

/**
 * Ao abrir o app (ou voltar ao caixa): cada resultado que a ponte guardou e nenhuma cobrança em espera recebeu
 * (reinício no meio da cobrança, retorno tardio, retorno conflitante, falha ao gravar) vira uma trava de conferência da
 * comanda, pelo mesmo caminho do MANUAL_REVIEW, com a evidência do retorno, e só então recebe o ack da versão conferida.
 * Pagamento já registrado: só some sem trava se conferir em tudo com o retorno (stonePaymentMatches) e estiver gravado
 * no aparelho; qualquer divergência é trava. Retornos sem dono (sem comanda) não têm onde virar trava: são devolvidos
 * para o aviso ao operador. Uma falha numa pendência não interrompe as outras (ela fica na ponte e volta na próxima
 * rodada). `unreadable`: a ponte existe mas a leitura falhou.
 */
export async function recoverStoneUnresolved(
  deps: StoneRecoveryDeps | ((h: ReviewHoldInput) => void),
): Promise<{ recovered: number; orphans: StoneUnresolvedItem[]; unreadable: boolean; failed: number }> {
  const d: StoneRecoveryDeps = typeof deps === 'function' ? { hold: deps } : deps;
  let recovered = 0;
  let failed = 0;
  const orphans: StoneUnresolvedItem[] = [];
  const read = readStoneUnresolved();
  for (const item of read.items) {
    try {
      const requestId = item.request_id ?? '';
      const orderRef = item.order_ref ?? '';
      if (requestId && stoneInFlight.has(requestId)) continue; // a tela ainda espera: não é pendência
      if (requestId && finalizingNow(requestId)) continue; // a tela está finalizando: a recuperação não disputa o ack (P0-75-31)
      const key = item.idempotency_key ?? '';
      const type = (item.transaction_type ?? '').toLowerCase();
      if (!requestId || !orderRef || !key || !item.amount_cents || !['credit', 'debit', 'pix'].includes(type)) {
        orphans.push(item);
        continue;
      }
      const rev = item.rev ?? '';
      const payment = d.findPayment?.(key) ?? null;
      let mismatch: Record<string, string> | null = null;
      if (payment) {
        if (stonePaymentMatches(item, payment)) {
          // O pagamento confere em tudo: só falta o ack, e só depois de gravado no aparelho.
          const saved = d.durable ? await d.durable().catch(() => false) : true;
          if (saved) ackStoneUnresolved(requestId, rev);
          continue;
        }
        mismatch = { payment_status: payment.status, payment_amount: payment.amount.toFixed(2), payment_method: payment.method };
        if (payment.nsu) mismatch.payment_nsu = payment.nsu;
        if (payment.authorization_code) mismatch.payment_authorization_code = payment.authorization_code;
      }
      const code = mismatch && item.state !== 'conflict' ? 'STONE_RECOVERED_PAYMENT_MISMATCH' : `STONE_RECOVERED_${String(item.state).toUpperCase()}`;
      const prev = d.existingHold?.(key) ?? null;
      const { created_at: _createdAt, ...kept } = prev ?? ({} as ReviewHold);
      void _createdAt;
      d.hold({
        ...kept,
        order_id: orderRef,
        amount: prev?.amount ?? item.amount_cents / 100,
        reason: prev?.reason ?? manualReviewMessage('STONE', code),
        code: prev?.code ?? code,
        method: prev?.method ?? (type.toUpperCase() as 'CREDIT' | 'DEBIT' | 'PIX'),
        acquirer: 'STONE',
        terminal_id: prev?.terminal_id ?? null,
        terminal_serial: prev?.terminal_serial ?? item.terminal_serial ?? null,
        idempotency_key: key,
        item_ids: prev?.item_ids ?? (Array.isArray(item.item_ids) && item.item_ids.length > 0 ? item.item_ids : undefined),
        evidence: { ...(prev?.evidence ?? {}), ...stoneEvidence(item), ...(mismatch ?? {}) },
      });
      recovered += 1;
      // Só some da ponte depois de a trava (com a evidência) ficar gravada no aparelho.
      if (!reviewHoldsUnsaved()) ackStoneUnresolved(requestId, rev);
    } catch {
      // Esta pendência falhou (ponte, gravação): continua na ponte e volta na próxima rodada; as outras seguem.
      failed += 1;
    }
  }
  return { recovered, orphans, unreadable: read.status === 'error', failed };
}

export class StonePosDriver implements IPaymentTerminalDriver {
  readonly acquirer: AcquirerType = 'STONE';
  private readonly fallback: MockTerminalDriver;

  constructor(
    readonly mode: OperationMode,
    readonly terminal: PosTerminal | null,
    simulateCharge = false,
  ) {
    this.fallback = new MockTerminalDriver('STONE', mode, terminal, simulateCharge);
  }

  chargeUnavailable(): string | null {
    const bridge = (window as unknown as { StoneBridge?: StoneBridge }).StoneBridge;
    return this.mode === 'SMARTPOS_EMBEDDED' && bridge?.pay ? null : this.fallback.chargeUnavailable();
  }

  /**
   * Pedido que a ponte Android transforma no DeepLink payment-app://pay (a URL é montada no Android, com
   * Uri.Builder, para a codificação ser a do sistema). Valor em centavos; sem parcelamento: à vista.
   */
  static payload(req: ChargeRequest): { request_id: string; idempotency_key: string; order_ref: string; item_ids: string[]; amount_cents: number; transaction_type: 'credit' | 'debit' | 'pix' } {
    return {
      request_id: req.request_id,
      // A chave da operação financeira e a comanda vão para o livro nativo: o mesmo pagamento reenviado com outro
      // request_id (e a recuperação depois de reiniciar) também são reconhecidos lá.
      idempotency_key: req.idempotency_key,
      order_ref: req.order_id,
      item_ids: req.item_ids ?? [],
      amount_cents: Math.round(req.amount * 100),
      transaction_type: req.method === 'CREDIT' ? 'credit' : req.method === 'DEBIT' ? 'debit' : 'pix',
    };
  }

  async charge(req: ChargeRequest): Promise<TerminalResult> {
    const bridge = (window as unknown as { StoneBridge?: StoneBridge }).StoneBridge;
    if (this.mode === 'SMARTPOS_EMBEDDED' && bridge?.pay) {
      const serial = this.terminal?.serial_number ?? 'STONE-EMBEDDED';
      const terminalId = this.terminal?.id ?? null;
      const review = (code: string, raw?: StoneDeepLinkRaw): TerminalManualReview => {
        // Retorno que veio do livro (traz a versão): a trava guarda também o identificador do registro, para a saída dela
        // conferir e encerrar exatamente esta operação nesta versão.
        const fromLedger = raw && raw.rev !== undefined && raw.rev !== null && raw.request_id ? { id: raw.request_id } : {};
        const evidence = raw ? stoneEvidence({ ...(raw as Partial<StoneUnresolvedItem>), ...fromLedger }) : {};
        return {
          status: 'MANUAL_REVIEW', acquirer: 'STONE', reason: manualReviewMessage('STONE', code), failure_code: code, terminal_serial: serial, terminal_id: terminalId,
          ...(Object.keys(evidence).length > 0 ? { evidence } : {}),
        };
      };
      // Outra cobrança espera o retorno: esta nem abre o app de pagamento. MAS só é "nada cobrado" se a operação é
      // realmente nova: uma repetição (mesmo request_id ou mesma chave financeira) de cobrança aprovada ou incerta nunca
      // vira recusa (P0-75-21). Sem provar que nunca foi iniciada, é revisão manual.
      if ((stoneInFlight.size > 0 || stoneStarting.size > 0) && !stoneInFlight.has(req.request_id) && !stoneIdempotency.has(req.request_id)) {
        const keySeenHere = req.idempotency_key !== '' && stoneKeys.has(req.idempotency_key) && stoneKeys.get(req.idempotency_key) !== req.request_id;
        let known = true; // sem resposta da ponte não há prova: tratar como já iniciada
        try {
          if (!keySeenHere && bridge.known) known = bridge.known(req.request_id, req.idempotency_key) !== false;
        } catch {
          known = true;
        }
        if (keySeenHere || known) return review('STONE_REPEATED_REQUEST');
        return {
          status: 'DECLINED',
          acquirer: 'STONE',
          reason: 'Maquininha ocupada com outra cobrança. Aguarde a resposta.',
          terminal_serial: serial,
          terminal_id: terminalId,
        };
      }
      // Mesmo request_id não cobra duas vezes; com outro valor/forma é conflito.
      return stoneIdempotency.run(req.request_id, req, async (): Promise<TerminalResult> => {
        // Loja ligada à nuvem: o servidor registra o início desta operação ANTES de a maquininha abrir. Sem a confirmação,
        // nada é enviado (recusa sem cobrança). Sem o que registrar, segue na hora, como sempre.
        const gate = stoneStartGate;
        if (gate && gate.needed(req.idempotency_key)) {
          stoneStarting.add(req.request_id);
          let started: { ok: true; stillValid?: () => boolean } | { ok: false; error: string };
          try {
            started = await gate.report(req.idempotency_key, req.request_id);
          } catch {
            started = { ok: false, error: STONE_START_GATE_FAILED };
          } finally {
            stoneStarting.delete(req.request_id);
          }
          if (!started.ok) return { status: 'DECLINED', acquirer: 'STONE', reason: started.error, terminal_serial: serial, terminal_id: terminalId };
          // Daqui até bridge.pay o código é síncrono: a validade é conferida no instante do despacho (o aparelho pode
          // ter ficado suspenso entre a resposta e este ponto). Vencida: nada é enviado à Stone.
          let valid = false;
          try {
            valid = started.stillValid ? started.stillValid() : true;
          } catch {
            valid = false;
          }
          if (!valid) return { status: 'DECLINED', acquirer: 'STONE', reason: STONE_START_GATE_EXPIRED, terminal_serial: serial, terminal_id: terminalId };
        }
        installStoneCallback();
        if (req.idempotency_key !== '' && !stoneKeys.has(req.idempotency_key)) stoneKeys.set(req.idempotency_key, req.request_id);
        const payload = StonePosDriver.payload(req);
        const raw = await new Promise<StoneDeepLinkRaw>((resolve) => {
          const timer = setTimeout(() => {
            // Sem retorno: a Stone pode ter cobrado. Revisão manual; o retorno tardio fica em unresolved().
            if (stoneInFlight.delete(req.request_id)) resolve({ request_id: req.request_id, code: 'STONE_RESULT_TIMEOUT' });
          }, STONE_RESULT_TIMEOUT_MS);
          stoneInFlight.set(req.request_id, (r) => {
            clearTimeout(timer);
            resolve(r);
          });
          try {
            bridge.pay?.(JSON.stringify(payload));
          } catch {
            // A ponte caiu depois de talvez abrir o app de pagamento: a cobrança pode ter passado.
            clearTimeout(timer);
            stoneInFlight.delete(req.request_id);
            resolve({ request_id: req.request_id, code: 'BRIDGE_EXCEPTION' });
          }
        });
        // Aprovação só com prova completa; qualquer coisa incerta vira revisão manual (regra do Tchê Vendas).
        if (raw.code === 'STONE_RESULT_TIMEOUT' || raw.code === 'BRIDGE_EXCEPTION' || raw.code === 'ABORTED_BY_OPERATOR') return review(raw.code.startsWith('STONE_') ? raw.code : `STONE_${raw.code}`);
        const verdict = classifyStoneDeepLink(raw, {
          request_id: req.request_id,
          amount_cents: payload.amount_cents,
          method: payload.transaction_type,
          registered_serial: this.terminal?.serial_number ?? null,
        });
        if (verdict.status === 'MANUAL_REVIEW') return review(verdict.code, raw);
        if (verdict.status !== 'APPROVED') {
          return { status: 'DECLINED', acquirer: 'STONE', reason: `${verdict.message ?? 'Recusada'} (${verdict.code})`, terminal_serial: serial, terminal_id: terminalId };
        }
        const brandRaw = (raw.brand ?? '').trim().toUpperCase();
        const brand: CardBrand = req.method === 'PIX' ? 'PIX' : brandRaw.includes('MASTER') ? 'MASTERCARD' : brandRaw.includes('ELO') ? 'ELO' : brandRaw.includes('VISA') ? 'VISA' : (brandRaw as CardBrand);
        return {
          status: 'APPROVED',
          acquirer: 'STONE',
          acquirer_cnpj: ACQUIRER_CNPJ.STONE,
          card_brand: brand,
          nsu: verdict.nsu ?? '',
          authorization_code: verdict.authorization_code ?? '',
          terminal_serial: verdict.terminal_serial ?? serial,
          terminal_id: terminalId,
          masked_pan: null,
          mode: this.mode,
          evidence: stoneEvidence(raw as Partial<StoneUnresolvedItem>),
        };
      }, () => review('IDEMPOTENCY_CONFLICT'));
    }
    // TEF POS Sem Fio: em produção a cobrança vai para a fila do terminal
    // via Stone Connect. Enquanto isso não existe, o terminal físico é simulado
    // na tela pelo MockTerminalDriver, só na loja de demonstração.
    return this.fallback.charge(req);
  }

  async print(lines: string[]): Promise<void> {
    const stone = (window as unknown as { StoneBridge?: StoneBridge }).StoneBridge;
    if (this.mode === 'SMARTPOS_EMBEDDED' && stone?.print) {
      if (!stone.print(JSON.stringify(lines))) throw new Error('App de impressão da Stone não encontrado');
      return;
    }
    // Stone embarcada: bobina interna pela ponte ESC/POS do app Android (SmartPosJsBridge).
    const native = (window as unknown as { SmartPosNative?: { printInternalEscPos?: (b64: string) => string } }).SmartPosNative;
    if (this.mode === 'SMARTPOS_EMBEDDED' && native?.printInternalEscPos) {
      const b = new UniversalEscPosBuilder('58MM');
      for (const l of lines) b.line(l);
      b.logo();
      b.cut(false);
      const r = JSON.parse(native.printInternalEscPos(b.toBase64())) as { success: boolean; error?: string };
      if (!r.success) throw new Error(r.error ?? 'Falha na impressora interna');
      return;
    }
    return this.fallback.print(lines);
  }

  abort(requestId: string): void {
    // Cobrança nativa em andamento: o operador desistiu de esperar, mas a Stone pode ter cobrado. Nunca
    // vira "recusada": vai para revisão manual (confira o extrato da maquininha).
    const pending = stoneInFlight.get(requestId);
    if (pending) {
      stoneInFlight.delete(requestId);
      pending({ code: 'ABORTED_BY_OPERATOR' });
      return;
    }
    this.fallback.abort(requestId);
  }
}

// ---------------------------------------------------------------------------
// PagBankPlugPagDriver — Moderninha Smart via window.PlugPagBridge
// ---------------------------------------------------------------------------
interface PlugPagBridge {
  /** Recebe o JSON de PlugPagPaymentData e devolve o PlugPagTransactionResult cru (ver android/PlugPagJsBridge.java). */
  doPayment?: (json: string) => string;
  isServiceBusy?: () => boolean;
  /** Devolve {"success":bool,"errorCode","message"}. Falha incerta não é reimpressa sozinha. */
  printText?: (text: string) => string | void;
}

export class PagBankPlugPagDriver implements IPaymentTerminalDriver {
  readonly acquirer: AcquirerType = 'PAGBANK';
  private readonly fallback: MockTerminalDriver;

  constructor(
    readonly mode: OperationMode,
    readonly terminal: PosTerminal | null,
    simulateCharge = false,
  ) {
    this.fallback = new MockTerminalDriver('PAGBANK', mode, terminal, simulateCharge);
  }

  chargeUnavailable(): string | null {
    return this.mode === 'SMARTPOS_EMBEDDED' && this.bridge()?.doPayment ? null : this.fallback.chargeUnavailable();
  }

  private bridge(): PlugPagBridge | undefined {
    return (window as unknown as { PlugPagBridge?: PlugPagBridge }).PlugPagBridge;
  }

  async charge(req: ChargeRequest): Promise<TerminalResult> {
    const bridge = this.bridge();
    // A ponte PlugPag cobra no próprio aparelho: só vale no modo SmartPOS embarcado.
    // Em TEF POS Sem Fio a cobrança vai para a maquininha escolhida (simulada só na loja de demonstração).
    if (this.mode !== 'SMARTPOS_EMBEDDED' || !bridge?.doPayment) return this.fallback.charge(req);
    const doPayment = bridge.doPayment.bind(bridge);
    const serial = this.terminal?.serial_number ?? 'PAGBANK-EMBEDDED';
    const terminalId = this.terminal?.id ?? null;
    const review = (code: string): TerminalManualReview => ({
      status: 'MANUAL_REVIEW', acquirer: 'PAGBANK', reason: manualReviewMessage('PAGBANK', code), failure_code: code, terminal_serial: serial, terminal_id: terminalId,
    });
    return plugPagIdempotency.run(req.request_id, req, () =>
      // Uma única operação bloqueante do PlugPag por vez (o SDK não aceita comandos concorrentes).
      plugPagQueue.run(async (): Promise<TerminalResult> => {
        if (bridge.isServiceBusy?.()) {
          return { status: 'DECLINED', acquirer: 'PAGBANK', reason: 'Maquininha ocupada (SERVICE_BUSY). Aguarde e tente de novo.', terminal_serial: serial, terminal_id: terminalId };
        }
        const amountCents = Math.round(req.amount * 100);
        const userReference = terminalUserReference(req.request_id);
        // PlugPagPaymentData: type 1=crédito 2=débito 5=pix; amount em centavos; installmentType 1 = à vista.
        const type = req.method === 'CREDIT' ? 1 : req.method === 'DEBIT' ? 2 : 5;
        let raw: PlugPagRawResult;
        try {
          raw = JSON.parse(doPayment(JSON.stringify({ type, amount: amountCents, installmentType: 1, installments: 1, userReference }))) as PlugPagRawResult;
        } catch {
          // A cobrança pode ter passado antes da exceção: nunca repetir sozinho.
          return review('WRAPPER_EXCEPTION');
        }
        const verdict = classifyPlugPagResult(raw);
        if (verdict.status === 'MANUAL_REVIEW') return review(verdict.code);
        if (verdict.status !== 'APPROVED') {
          const reason = verdict.status === 'BUSY' ? 'Maquininha ocupada' : verdict.status === 'CANCELLED' ? 'Operação cancelada no terminal' : 'Recusada';
          return { status: 'DECLINED', acquirer: 'PAGBANK', reason: `${verdict.message ?? reason} (${verdict.code})`, terminal_serial: serial, terminal_id: terminalId };
        }
        const missing = missingApprovalProof(
          {
            nsu: raw.hostNsu,
            authorization_code: raw.autoCode,
            terminal_serial: raw.terminalSerialNumber ?? serial,
            paid_amount_cents: parseCents(raw.amount),
            reference: raw.userReference ?? null,
          },
          { amount_cents: amountCents, reference: userReference },
        );
        if (missing) return review(missing);
        const brandRaw = (raw.cardBrand ?? '').trim().toUpperCase();
        const brand: CardBrand = req.method === 'PIX' ? 'PIX' : brandRaw.includes('MASTER') ? 'MASTERCARD' : brandRaw.includes('ELO') ? 'ELO' : brandRaw.includes('VISA') ? 'VISA' : (brandRaw as CardBrand);
        return {
          status: 'APPROVED',
          acquirer: 'PAGBANK',
          acquirer_cnpj: ACQUIRER_CNPJ.PAGBANK,
          card_brand: brand,
          nsu: (raw.hostNsu ?? '').trim(),
          authorization_code: (raw.autoCode ?? '').trim(),
          terminal_serial: (raw.terminalSerialNumber ?? serial).trim(),
          terminal_id: terminalId,
          masked_pan: null,
          mode: this.mode,
        };
      }),
      () => review('IDEMPOTENCY_CONFLICT'),
    );
  }

  async print(lines: string[]): Promise<void> {
    const bridge = this.bridge();
    if (bridge?.printText) {
      const printText = bridge.printText.bind(bridge);
      const raw = await plugPagQueue.run(async () => printText(lines.join('\n')));
      if (typeof raw === 'string') {
        let parsed: { success?: boolean; errorCode?: string | null; message?: string | null } = {};
        try {
          parsed = JSON.parse(raw) as typeof parsed;
        } catch {
          parsed = { success: false, errorCode: 'MALFORMED_RESPONSE' };
        }
        if (parsed.success !== true) throw new Error(`${parsed.message ?? 'Falha na impressão'} (${parsed.errorCode ?? 'PRINT_FAILED'})`);
      }
      return;
    }
    return this.fallback.print(lines);
  }

  abort(requestId: string): void {
    this.fallback.abort(requestId);
  }
}

// ---------------------------------------------------------------------------
// Regras comuns (portadas do Tchê Vendas)
// ---------------------------------------------------------------------------
const plugPagQueue = new SerialQueue();
const plugPagIdempotency = new IdempotencyRegistry<ChargeRequest, TerminalResult>(
  (r) => `${r.idempotency_key}|${Math.round(r.amount * 100)}|${r.method}|${r.order_id}`,
);

/** Aprovação vinda de SDK nativo sem NSU/autorização/serial vira revisão manual. */
export function guardApproved(result: TerminalResult, req: ChargeRequest): TerminalResult {
  if (result.status !== 'APPROVED') return result;
  const missing = missingApprovalProof(result, { amount_cents: Math.round(req.amount * 100) });
  if (!missing) return result;
  return {
    status: 'MANUAL_REVIEW',
    acquirer: result.acquirer,
    reason: manualReviewMessage(result.acquirer, missing),
    failure_code: missing,
    terminal_serial: result.terminal_serial,
    terminal_id: result.terminal_id,
  };
}

/**
 * Fábrica: escolhe o driver certo para o terminal/modo selecionado. `demoStore` libera a cobrança no simulador
 * (só a loja de demonstração); sem ele, o que não tem maquininha de verdade não cobra.
 */
export function createDriver(params: { terminal: PosTerminal | null; chassis: Chassis; mode: OperationMode; demoStore: boolean; external?: boolean }): IPaymentTerminalDriver {
  // Loja sem a maquininha integrada no plano: a cobrança é feita na maquininha dela e registrada pelo comprovante.
  if (params.external) return new ExternalTerminalDriver(params.mode);
  const acquirer = params.terminal?.acquirer ?? params.chassis;
  if (acquirer === 'PAGBANK') return new PagBankPlugPagDriver(params.mode, params.terminal, params.demoStore);
  if (acquirer === 'STONE') return new StonePosDriver(params.mode, params.terminal, params.demoStore);
  if (acquirer === 'MERCADO_PAGO') {
    // A Point é comandada pela nuvem (Edge Function point-charge). Import tardio: o módulo da nuvem lê o store.
    return new MercadoPagoPointDriver(params.mode, params.terminal, {
      config: async () => (await import('../sync/useCloudSync')).freshCloudConfig(),
      fetch: (url, init) => fetch(url, init),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      // Relógio monotônico: ajuste da hora do aparelho no meio da cobrança não encurta nem estica os prazos.
      now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
      timer: (ms) => new Promise((r) => setTimeout(r, ms)),
      operator: async () => (await import('../../store/useTcheStore')).useTcheStore.getState().currentUserId,
      // A conta precisa estar no servidor como aqui: espera a sincronização em andamento, sobe a fila e só
      // libera sem nenhum evento da conta pendente ou recusado. O saldo daqui vai para o servidor conferir.
      prepareOrder: async (orderId) => (await import('../sync/useCloudSync')).ensureOrderSynced(orderId),
    });
  }
  return new MockTerminalDriver(params.chassis, params.mode, params.terminal, params.demoStore);
}

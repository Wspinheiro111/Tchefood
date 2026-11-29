/**
 * HAL — Camada de Abstração de Hardware de pagamento (Stone & PagBank).
 *
 * Todas as cobranças passam por IPaymentTerminalDriver. Os drivers reais
 * (StonePosDriver / PagBankPlugPagDriver) tentam primeiro o hardware/SDK
 * nativo; quando ele não existe (navegador comum, demonstração), delegam ao
 * MockTerminalDriver, que renderiza a maquininha interativa na tela e
 * devolve NSU, cAut e bandeira gerados como na adquirente real.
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
import { reviewHoldsUnsaved, type ReviewHold } from './reviewHolds';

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
  acquirer_cnpj: string;
  card_brand: CardBrand;
  nsu: string;
  authorization_code: string;
  terminal_serial: string;
  terminal_id: string | null;
  masked_pan: string | null;
  mode: OperationMode;
}

export interface TerminalDeclined {
  status: 'DECLINED';
  acquirer: AcquirerType;
  reason: string;
  terminal_serial: string;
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
  terminal_serial: string;
  terminal_id: string | null;
}

export type TerminalResult = TerminalApproved | TerminalDeclined | TerminalManualReview;

export interface IPaymentTerminalDriver {
  readonly acquirer: AcquirerType;
  readonly mode: OperationMode;
  readonly terminal: PosTerminal | null;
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
  chassis: 'STONE',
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
 */
export function printDocument(job: Omit<PrintJob, 'id'>): 'NATIVE' | 'SIMULATOR' {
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
    return 'NATIVE';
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
  ) {
    this.acquirer = chassis;
  }

  charge(request: ChargeRequest): Promise<TerminalResult> {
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
  /** Imprime linhas de texto na bobina pelo app de impressão da Stone (DeepLink). false = nem abriu. */
  print?: (linesJson: string) => boolean;
  /** Resultados que a ponte guardou e ainda não chegaram a uma cobrança (JSON array); não apaga nada. */
  unresolved?: () => string;
  /** Tira um resultado de unresolved() depois de o app guardá-lo ou o operador conferi-lo. */
  ack?: (id: string, rev: string) => boolean;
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
/** request_id -> versão (rev) do resultado entregue à tela, para o ack condicional. */
const stoneRevs = new Map<string, string>();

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
    return Array.isArray(parsed) ? { status: 'ok', items: parsed as StoneUnresolvedItem[] } : { status: 'error', items: [] };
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
    if (ok) stoneRevs.delete(requestId);
    return ok;
  } catch {
    // Sem ack a cobrança continua pendente na ponte e reaparece na recuperação: seguro.
    return false;
  }
}

const EVIDENCE_KEYS = ['atk', 'itk', 'nsu', 'authorization_code', 'brand', 'amount', 'code', 'success', 'reason', 'response_code', 'type', 'installment_count', 'authorization_date_time', 'entry_mode'] as const;

/** Evidência financeira do retorno da Stone, só o que veio (nada inventado) e sem PAN. */
export function stoneEvidence(item: StoneUnresolvedItem): Record<string, string> {
  const ev: Record<string, string> = {};
  const raw = item as unknown as Record<string, unknown>;
  for (const k of EVIDENCE_KEYS) {
    const v = raw[k];
    if (v !== undefined && v !== null && String(v) !== '') ev[k] = String(v);
  }
  ev.ledger_state = String(item.state);
  if (item.storage_failed) ev.storage_failed = item.storage_failed;
  return ev;
}

export interface StoneRecoveryDeps {
  /** Grava a trava de conferência (setReviewHold). */
  hold: (h: ReviewHoldInput) => void;
  /** Já existe pagamento registrado com esta chave (aprovado ou recusado)? Então a pendência só precisa do ack. */
  hasPayment?: (idempotencyKey: string) => boolean;
  /** Trava já existente com esta chave: é preservada (itens, data) e só recebe a evidência. */
  existingHold?: (idempotencyKey: string) => ReviewHold | null;
}

/**
 * Ao abrir o app (ou voltar ao caixa): cada resultado que a ponte guardou e nenhuma cobrança em espera recebeu
 * (reinício no meio da cobrança, retorno tardio, falha ao gravar) vira uma trava de conferência da comanda, pelo
 * mesmo caminho do MANUAL_REVIEW, com a evidência do retorno, e só então recebe o ack da versão conferida.
 * Pagamento já registrado com a mesma chave: só ack, sem trava nova. Retornos sem dono (sem comanda) não têm onde
 * virar trava: são devolvidos para o aviso ao operador. `unreadable`: a ponte existe mas a leitura falhou.
 */
export function recoverStoneUnresolved(
  deps: StoneRecoveryDeps | ((h: ReviewHoldInput) => void),
): { recovered: number; orphans: StoneUnresolvedItem[]; unreadable: boolean } {
  const d: StoneRecoveryDeps = typeof deps === 'function' ? { hold: deps } : deps;
  let recovered = 0;
  const orphans: StoneUnresolvedItem[] = [];
  const read = readStoneUnresolved();
  for (const item of read.items) {
    const requestId = item.request_id ?? '';
    const orderRef = item.order_ref ?? '';
    if (requestId && stoneInFlight.has(requestId)) continue; // a tela ainda espera: não é pendência
    const key = item.idempotency_key ?? '';
    const type = (item.transaction_type ?? '').toLowerCase();
    if (!requestId || !orderRef || !key || !item.amount_cents || !['credit', 'debit', 'pix'].includes(type)) {
      orphans.push(item);
      continue;
    }
    const rev = item.rev ?? '';
    if (d.hasPayment?.(key)) {
      // O pagamento já está registrado (o ack é que falhou antes): nada de trava nova nem lançamento novo.
      ackStoneUnresolved(requestId, rev);
      continue;
    }
    const code = `STONE_RECOVERED_${String(item.state).toUpperCase()}`;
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
      evidence: { ...(prev?.evidence ?? {}), ...stoneEvidence(item) },
    });
    // Só some da ponte depois de a trava (com a evidência) ficar gravada no aparelho.
    if (!reviewHoldsUnsaved()) ackStoneUnresolved(requestId, rev);
    recovered += 1;
  }
  return { recovered, orphans, unreadable: read.status === 'error' };
}

export class StonePosDriver implements IPaymentTerminalDriver {
  readonly acquirer: AcquirerType = 'STONE';
  private readonly fallback: MockTerminalDriver;

  constructor(
    readonly mode: OperationMode,
    readonly terminal: PosTerminal | null,
  ) {
    this.fallback = new MockTerminalDriver('STONE', mode, terminal);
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
      const review = (code: string): TerminalManualReview => ({
        status: 'MANUAL_REVIEW', acquirer: 'STONE', reason: manualReviewMessage('STONE', code), failure_code: code, terminal_serial: serial, terminal_id: terminalId,
      });
      // Outra cobrança espera o retorno: esta nem abre o app de pagamento.
      if (stoneInFlight.size > 0 && !stoneInFlight.has(req.request_id)) {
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
        installStoneCallback();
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
        if (verdict.status === 'MANUAL_REVIEW') return review(verdict.code);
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
        };
      }, () => review('IDEMPOTENCY_CONFLICT'));
    }
    // TEF POS Sem Fio: em produção a cobrança vai para a fila do terminal
    // (serial STONE-01/02) via Stone Connect. Sem credenciais, o terminal
    // físico é simulado na tela pelo MockTerminalDriver.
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
  ) {
    this.fallback = new MockTerminalDriver('PAGBANK', mode, terminal);
  }

  private bridge(): PlugPagBridge | undefined {
    return (window as unknown as { PlugPagBridge?: PlugPagBridge }).PlugPagBridge;
  }

  async charge(req: ChargeRequest): Promise<TerminalResult> {
    const bridge = this.bridge();
    // A ponte PlugPag cobra no próprio aparelho: só vale no modo SmartPOS embarcado.
    // Em TEF POS Sem Fio a cobrança vai para a maquininha escolhida (simulada sem credenciais).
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

/** Fábrica: escolhe o driver certo para o terminal/modo selecionado. */
export function createDriver(params: { terminal: PosTerminal | null; chassis: Chassis; mode: OperationMode }): IPaymentTerminalDriver {
  const acquirer = params.terminal?.acquirer ?? params.chassis;
  if (acquirer === 'PAGBANK') return new PagBankPlugPagDriver(params.mode, params.terminal);
  if (acquirer === 'STONE') return new StonePosDriver(params.mode, params.terminal);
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
  return new MockTerminalDriver(params.chassis, params.mode, params.terminal);
}

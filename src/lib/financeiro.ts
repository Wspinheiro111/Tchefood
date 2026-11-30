/**
 * Financeiro, etapa 1: contas a pagar e a receber (Retaguarda › Financeiro).
 * Espelho de db/schema_financeiro.sql. O aparelho só LÊ a tabela fin_titles; criar, dar baixa
 * e cancelar são funções do servidor, que conferem quem é o operador e o PIN do gerente.
 * Sem internet não há lançamento nem baixa: a nuvem confirma antes (igual ao acerto do entregador).
 * Tudo em centavos nas contas; a data é o dia de Brasília (texto AAAA-MM-DD).
 */
import type { UUID } from '../types';
import { cleanCloudMessage } from './sync/courierSettle';
import type { FetchLike, SyncConfig } from './sync/supabaseSync';
import { allocateCents, fromCents, toCents } from './money';

export type FinKind = 'PAYABLE' | 'RECEIVABLE';
export type FinStatus = 'OPEN' | 'PAID' | 'CANCELED';
export type FinMethod = 'CASH' | 'PIX' | 'TRANSFER' | 'BOLETO' | 'CARD' | 'OTHER';
export type PayableCategory = 'SUPPLIES' | 'RENT' | 'PAYROLL' | 'UTILITIES' | 'TAXES' | 'MARKETING' | 'MAINTENANCE' | 'SERVICES' | 'FEES' | 'OTHER';
export type ReceivableCategory = 'HOUSE_ACCOUNT' | 'CORPORATE' | 'EVENT' | 'OTHER';
export type FinCategory = PayableCategory | ReceivableCategory;

export const PAYABLE_CATEGORIES: Record<PayableCategory, string> = {
  SUPPLIES: 'Insumos e mercadoria',
  RENT: 'Aluguel',
  PAYROLL: 'Folha e encargos',
  UTILITIES: 'Água, luz, internet',
  TAXES: 'Impostos',
  MARKETING: 'Marketing',
  MAINTENANCE: 'Manutenção',
  SERVICES: 'Serviços de terceiros',
  FEES: 'Taxas e tarifas',
  OTHER: 'Outras despesas',
};
export const RECEIVABLE_CATEGORIES: Record<ReceivableCategory, string> = {
  HOUSE_ACCOUNT: 'Fiado de cliente',
  CORPORATE: 'Convênio / empresa',
  EVENT: 'Evento / encomenda',
  OTHER: 'Outros recebimentos',
};
export const FIN_METHOD_LABEL: Record<FinMethod, string> = {
  CASH: 'Dinheiro',
  PIX: 'Pix',
  TRANSFER: 'Transferência',
  BOLETO: 'Boleto',
  CARD: 'Cartão',
  OTHER: 'Outra forma',
};

export function categoryLabel(kind: FinKind, category: string): string {
  const table: Record<string, string> = kind === 'PAYABLE' ? PAYABLE_CATEGORIES : RECEIVABLE_CATEGORIES;
  return table[category] ?? category;
}

/** Linha de fin_titles (NUMERIC chega como número no JSON). */
export interface FinTitle {
  id: UUID;
  tenant_id: UUID;
  group_id: UUID;
  kind: FinKind;
  description: string;
  category: FinCategory;
  party_name: string | null;
  supplier_id: UUID | null;
  purchase_invoice_id: UUID | null;
  installment_no: number;
  installments_total: number;
  /** AAAA-MM-DD */
  due_date: string;
  amount: number;
  status: FinStatus;
  paid_on: string | null;
  paid_method: FinMethod | null;
  settled_by_user_id: UUID | null;
  authorized_by_manager_id: UUID | null;
  settled_at: string | null;
  cancel_reason: string | null;
  created_by_user_id: UUID;
  created_at: string;
}

export interface FinInstallment {
  /** AAAA-MM-DD */
  due_date: string;
  amount: number;
}

// ---------------------------------------------------------------------------
// Datas (dia de Brasília, texto AAAA-MM-DD)
// ---------------------------------------------------------------------------
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Dia válido do calendário (recusa 2026-02-30). */
export function isValidDay(day: unknown): day is string {
  if (typeof day !== 'string') return false;
  const m = ISO_DAY.exec(day);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** Hoje em Brasília. */
export function brasiliaToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return parts;
}

/** Soma `months` meses ao dia; mês mais curto trava no último dia (31/01 + 1 mês = 28/02). */
export function addMonths(day: string, months: number): string {
  if (!isValidDay(day)) throw new RangeError(`Dia inválido: ${String(day)}`);
  const m = ISO_DAY.exec(day)!;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const target = mo + months;
  const last = new Date(Date.UTC(y, target + 1, 0)).getUTCDate();
  const out = new Date(Date.UTC(y, target, Math.min(d, last)));
  return out.toISOString().slice(0, 10);
}

/** Soma `days` dias ao dia. */
export function addDays(day: string, days: number): string {
  if (!isValidDay(day)) throw new RangeError(`Dia inválido: ${String(day)}`);
  const m = ISO_DAY.exec(day)!;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days)).toISOString().slice(0, 10);
}

export function formatDay(day: string): string {
  const m = ISO_DAY.exec(day);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : day;
}

// ---------------------------------------------------------------------------
// Parcelas
// ---------------------------------------------------------------------------
export const MAX_INSTALLMENTS = 60;

/**
 * Divide o total em N parcelas iguais em centavos (a diferença de centavos vai para as primeiras,
 * sem perder nem criar um centavo), com vencimento a cada mês (mesmo dia) a partir do primeiro.
 */
export function splitInstallments(total: number, count: number, firstDue: string): FinInstallment[] {
  if (!Number.isFinite(total) || total <= 0) throw new RangeError('O valor precisa ser maior que zero.');
  if (!Number.isInteger(count) || count < 1 || count > MAX_INSTALLMENTS) throw new RangeError(`De 1 a ${MAX_INSTALLMENTS} parcelas.`);
  if (!isValidDay(firstDue)) throw new RangeError('Vencimento inválido.');
  const cents = toCents(total);
  if (cents < count) throw new RangeError('O valor é pequeno demais para tantas parcelas.');
  const parts = allocateCents(cents, Array.from({ length: count }, () => 1));
  return parts.map((c, i) => ({ due_date: addMonths(firstDue, i), amount: fromCents(c) }));
}

/** Soma das parcelas, em reais (por centavos). */
export function installmentsTotal(list: readonly FinInstallment[]): number {
  return fromCents(list.reduce((s, i) => s + toCents(i.amount), 0));
}

// ---------------------------------------------------------------------------
// Situação e resumo
// ---------------------------------------------------------------------------
export type FinSituation = 'PAID' | 'CANCELED' | 'OVERDUE' | 'DUE_TODAY' | 'OPEN';

export function situationOf(t: Pick<FinTitle, 'status' | 'due_date'>, today: string): FinSituation {
  if (t.status === 'PAID') return 'PAID';
  if (t.status === 'CANCELED') return 'CANCELED';
  if (t.due_date < today) return 'OVERDUE';
  if (t.due_date === today) return 'DUE_TODAY';
  return 'OPEN';
}

/** Totais de um tipo de conta, calculados pelo banco sobre todos os títulos da loja (centavos). */
export interface FinSummary {
  /** Dia de Brasília que o servidor usou na conta. */
  today: string;
  /** Em aberto. */
  openCents: number;
  /** Em aberto e vencido. */
  overdueCents: number;
  overdueCount: number;
  /** Vence hoje. */
  todayCents: number;
  /** Vence de amanhã até daqui a 7 dias. */
  nextSevenCents: number;
  /** Pago ou recebido no mês do dia do servidor. */
  settledMonthCents: number;
  /** Marca da lista no servidor: se mudar, outro aparelho mexeu em algum título. */
  rev: string;
}

// ---------------------------------------------------------------------------
// Conferência da linha vinda da nuvem
// ---------------------------------------------------------------------------
const KINDS = ['PAYABLE', 'RECEIVABLE'];
const STATUSES = ['OPEN', 'PAID', 'CANCELED'];
const METHODS = ['CASH', 'PIX', 'TRANSFER', 'BOLETO', 'CARD', 'OTHER'];

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN);

export function parseTitleRow(body: unknown): FinTitle | null {
  if (!body || typeof body !== 'object') return null;
  const r = body as Record<string, unknown>;
  const id = str(r.id);
  const tenant = str(r.tenant_id);
  const group = str(r.group_id);
  const creator = str(r.created_by_user_id);
  const due = str(r.due_date);
  const amount = num(r.amount);
  const no = num(r.installment_no);
  const total = num(r.installments_total);
  if (!id || !tenant || !group || !creator || !due || !isValidDay(due)) return null;
  if (typeof r.kind !== 'string' || !KINDS.includes(r.kind) || typeof r.status !== 'string' || !STATUSES.includes(r.status)) return null;
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(no) || !Number.isInteger(total) || no < 1 || total < no) return null;
  const description = str(r.description);
  const category = str(r.category);
  if (!description || !category) return null;
  const method = typeof r.paid_method === 'string' && METHODS.includes(r.paid_method) ? (r.paid_method as FinMethod) : null;
  const paidOn = str(r.paid_on);
  return {
    id,
    tenant_id: tenant,
    group_id: group,
    kind: r.kind as FinKind,
    description,
    category: category as FinCategory,
    party_name: str(r.party_name),
    supplier_id: str(r.supplier_id),
    purchase_invoice_id: str(r.purchase_invoice_id),
    installment_no: no,
    installments_total: total,
    due_date: due,
    amount,
    status: r.status as FinStatus,
    paid_on: paidOn && isValidDay(paidOn.slice(0, 10)) ? paidOn.slice(0, 10) : null,
    paid_method: method,
    settled_by_user_id: str(r.settled_by_user_id),
    authorized_by_manager_id: str(r.authorized_by_manager_id),
    settled_at: str(r.settled_at),
    cancel_reason: str(r.cancel_reason),
    created_by_user_id: creator,
    created_at: str(r.created_at) ?? '',
  };
}

// ---------------------------------------------------------------------------
// Chamadas à nuvem
// ---------------------------------------------------------------------------
export const FIN_PIN_REFUSED = 'A nuvem recusou o PIN do gerente (ou ele está bloqueado por tentativas). Confira o PIN.';
export const FIN_OFFLINE = 'O financeiro precisa da internet: a nuvem confirma o lançamento e a baixa.';

export type FinResult<T> = { ok: true; value: T } | { ok: false; refused: boolean; message: string; code?: string };

async function call(cfg: SyncConfig, fetchFn: FetchLike, path: string, init: { method: string; body?: unknown }): Promise<FinResult<unknown>> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchFn(`${cfg.url.replace(/\/+$/, '')}/rest/v1/${path}`, {
      method: init.method,
      headers: { apikey: cfg.anonKey, Authorization: `Bearer ${cfg.accessToken}`, 'Content-Type': 'application/json' },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    return { ok: false, refused: false, message: 'Sem resposta da nuvem.' };
  }
  let text: string;
  try {
    text = await res.text();
  } catch {
    return { ok: false, refused: false, message: 'Sem resposta da nuvem.' };
  }
  if (!res.ok) {
    let raw = text;
    let pgCode = '';
    try {
      const b = JSON.parse(text) as { message?: unknown; code?: unknown };
      raw = typeof b.message === 'string' ? b.message : '';
      pgCode = typeof b.code === 'string' && /^[A-Z0-9]{1,12}$/.test(b.code) ? b.code : '';
    } catch {
      // resposta sem JSON: só serve se trouxer o código TCHEFOOD_
    }
    const code = /^\s*(TCHEFOOD_[A-Z_]+):/.exec(raw)?.[1];
    const refused = res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 408 && res.status !== 429;
    if (!refused) return { ok: false, refused, message: `A nuvem não confirmou (erro ${res.status}).` };
    const generic = `Erro ${res.status}${pgCode ? ` (${pgCode})` : ''} da nuvem. Atualize o aplicativo ou fale com o suporte.`;
    return { ok: false, refused, message: (code ? cleanCloudMessage(raw) : '') || generic, ...(code ? { code } : {}) };
  }
  try {
    return { ok: true, value: JSON.parse(text || 'null') };
  } catch {
    return { ok: false, refused: false, message: 'Resposta inválida da nuvem.' };
  }
}

const pinRefused = (body: unknown): boolean =>
  !!body && typeof body === 'object' && (body as { error?: unknown }).error === 'TCHEFOOD_PIN_RECUSADO';

export interface FinCreateInput {
  /** Identificador do lançamento, gerado no aparelho: repetir o mesmo devolve o mesmo. */
  group_id: UUID;
  kind: FinKind;
  description: string;
  category: FinCategory;
  party_name?: string | null;
  supplier_id?: UUID | null;
  purchase_invoice_id?: UUID | null;
  installments: FinInstallment[];
  staff_id: UUID;
  /** PIN do gerente: a nuvem confere e grava quem autorizou. */
  manager_pin: string;
}

export async function createTitles(cfg: SyncConfig, input: FinCreateInput, fetchFn: FetchLike): Promise<FinResult<FinTitle[]>> {
  const r = await call(cfg, fetchFn, 'rpc/tchefood_fin_create', {
    method: 'POST',
    body: {
      p_group_id: input.group_id,
      p_kind: input.kind,
      p_description: input.description,
      p_category: input.category,
      p_party_name: input.party_name ?? null,
      p_supplier_id: input.supplier_id ?? null,
      p_purchase_invoice_id: input.purchase_invoice_id ?? null,
      p_installments: input.installments,
      p_performed_by: input.staff_id,
      p_manager_pin: input.manager_pin,
    },
  });
  if (!r.ok) return r;
  if (pinRefused(r.value)) return { ok: false, refused: true, message: FIN_PIN_REFUSED, code: 'TCHEFOOD_PIN_RECUSADO' };
  const rows = Array.isArray(r.value) ? r.value.map(parseTitleRow) : null;
  if (!rows || rows.length !== input.installments.length || rows.some((x) => x === null || x.group_id !== input.group_id)) {
    return { ok: false, refused: false, message: 'Resposta inválida da nuvem ao lançamento.' };
  }
  return { ok: true, value: rows as FinTitle[] };
}

export interface FinSettleInput {
  title_id: UUID;
  paid_on: string;
  method: FinMethod;
  staff_id: UUID;
  manager_pin: string;
}

export async function settleTitle(cfg: SyncConfig, input: FinSettleInput, fetchFn: FetchLike): Promise<FinResult<FinTitle>> {
  const r = await call(cfg, fetchFn, 'rpc/tchefood_fin_settle', {
    method: 'POST',
    body: { p_title_id: input.title_id, p_paid_on: input.paid_on, p_method: input.method, p_performed_by: input.staff_id, p_manager_pin: input.manager_pin },
  });
  if (!r.ok) return r;
  if (pinRefused(r.value)) return { ok: false, refused: true, message: FIN_PIN_REFUSED, code: 'TCHEFOOD_PIN_RECUSADO' };
  const row = parseTitleRow(r.value);
  if (!row || row.id !== input.title_id || row.status !== 'PAID') return { ok: false, refused: false, message: 'Resposta inválida da nuvem à baixa.' };
  return { ok: true, value: row };
}

export interface FinCancelInput {
  title_id: UUID;
  reason: string;
  staff_id: UUID;
  manager_pin: string;
}

export async function cancelTitle(cfg: SyncConfig, input: FinCancelInput, fetchFn: FetchLike): Promise<FinResult<FinTitle>> {
  const r = await call(cfg, fetchFn, 'rpc/tchefood_fin_cancel', {
    method: 'POST',
    body: { p_title_id: input.title_id, p_reason: input.reason, p_performed_by: input.staff_id, p_manager_pin: input.manager_pin },
  });
  if (!r.ok) return r;
  if (pinRefused(r.value)) return { ok: false, refused: true, message: FIN_PIN_REFUSED, code: 'TCHEFOOD_PIN_RECUSADO' };
  const row = parseTitleRow(r.value);
  if (!row || row.id !== input.title_id || row.status !== 'CANCELED') return { ok: false, refused: false, message: 'Resposta inválida da nuvem ao cancelamento.' };
  return { ok: true, value: row };
}

export type FinFilter = 'OPEN' | 'OVERDUE' | 'PAID' | 'CANCELED' | 'ALL';

/** Posição na lista paginada: devolvida pela nuvem, repassada sem mexer. */
export interface FinCursor {
  rank: number;
  due: string;
  id: string;
}

export interface FinPage {
  /** Dia de Brasília que o servidor usou nos filtros. */
  today: string;
  titles: FinTitle[];
  /** Linhas que a nuvem mandou e o aparelho não entendeu (não aparecem; a tela avisa). */
  skipped: number;
  /** Cursor da próxima página; null quando acabou. */
  next: FinCursor | null;
  /** Marca da lista no mesmo retrato do banco das linhas: só vale junto com o resumo se as duas marcas forem iguais. */
  rev: string;
}

export const FIN_PAGE_SIZE = 50;

/** Quem lê o financeiro: o operador e o PIN de gerente (a nuvem confere; a tabela não é lida direto). */
export interface FinReader {
  staff_id: UUID;
  manager_pin: string;
}

const isDay = (v: unknown): v is string => typeof v === 'string' && isValidDay(v);
const cents = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** Totais do tipo de conta, direto do banco (todos os títulos, não uma página). */
export async function fetchSummary(cfg: SyncConfig, input: FinReader & { kind: FinKind }, fetchFn: FetchLike): Promise<FinResult<FinSummary>> {
  const r = await call(cfg, fetchFn, 'rpc/tchefood_fin_overview', {
    method: 'POST',
    body: { p_performed_by: input.staff_id, p_manager_pin: input.manager_pin, p_kind: input.kind },
  });
  if (!r.ok) return r;
  if (pinRefused(r.value)) return { ok: false, refused: true, message: FIN_PIN_REFUSED, code: 'TCHEFOOD_PIN_RECUSADO' };
  const b = (r.value && typeof r.value === 'object' ? r.value : {}) as Record<string, unknown>;
  const v = {
    openCents: cents(b.open_cents), overdueCents: cents(b.overdue_cents), overdueCount: cents(b.overdue_count),
    todayCents: cents(b.today_cents), nextSevenCents: cents(b.next_seven_cents), settledMonthCents: cents(b.settled_month_cents),
  };
  if (!isDay(b.today) || typeof b.rev !== 'string' || b.rev.length < 1 || Object.values(v).some((x) => x === null)) return { ok: false, refused: false, message: 'Resposta inválida da nuvem ao resumo.' };
  return { ok: true, value: { today: b.today, rev: b.rev, ...(v as Record<keyof typeof v, number>) } };
}

/** Uma página da lista (50 por vez, por cursor): quem tem milhares de títulos vai passando de página. */
export async function listPage(
  cfg: SyncConfig,
  input: FinReader & { kind: FinKind; filter: FinFilter; after: FinCursor | null; limit?: number },
  fetchFn: FetchLike,
): Promise<FinResult<FinPage>> {
  const r = await call(cfg, fetchFn, 'rpc/tchefood_fin_list', {
    method: 'POST',
    body: {
      p_performed_by: input.staff_id, p_manager_pin: input.manager_pin, p_kind: input.kind, p_filter: input.filter,
      p_after: input.after, p_limit: input.limit ?? FIN_PAGE_SIZE,
    },
  });
  if (!r.ok) return r;
  if (pinRefused(r.value)) return { ok: false, refused: true, message: FIN_PIN_REFUSED, code: 'TCHEFOOD_PIN_RECUSADO' };
  const b = (r.value && typeof r.value === 'object' ? r.value : {}) as Record<string, unknown>;
  if (!isDay(b.today) || !Array.isArray(b.rows) || typeof b.rev !== 'string' || b.rev.length < 1) return { ok: false, refused: false, message: 'Resposta inválida da nuvem.' };
  let next: FinCursor | null = null;
  if (b.next !== null && b.next !== undefined) {
    const c = b.next as Record<string, unknown>;
    if (typeof c.rank !== 'number' || !isDay(c.due) || typeof c.id !== 'string') return { ok: false, refused: false, message: 'Resposta inválida da nuvem.' };
    next = { rank: c.rank, due: c.due, id: c.id };
  }
  const rows = b.rows.map(parseTitleRow);
  const titles = rows.filter((x): x is FinTitle => x !== null);
  return { ok: true, value: { today: b.today, titles, skipped: rows.length - titles.length, next, rev: b.rev } };
}

/** Os títulos de um lançamento (group_id): para conferir o que ficou sem resposta antes de lançar de novo. */
export async function findGroup(cfg: SyncConfig, input: FinReader & { group_id: UUID }, fetchFn: FetchLike): Promise<FinResult<FinTitle[]>> {
  const r = await call(cfg, fetchFn, 'rpc/tchefood_fin_group', {
    method: 'POST',
    body: { p_performed_by: input.staff_id, p_manager_pin: input.manager_pin, p_group_id: input.group_id },
  });
  if (!r.ok) return r;
  if (pinRefused(r.value)) return { ok: false, refused: true, message: FIN_PIN_REFUSED, code: 'TCHEFOOD_PIN_RECUSADO' };
  if (!Array.isArray(r.value)) return { ok: false, refused: false, message: 'Resposta inválida da nuvem.' };
  const rows = r.value.map(parseTitleRow);
  if (rows.some((x) => x === null || x.group_id !== input.group_id)) return { ok: false, refused: false, message: 'Resposta inválida da nuvem.' };
  return { ok: true, value: rows as FinTitle[] };
}

export type FinDiscardOutcome = 'DISCARDED' | 'EXISTS';

/** Descarte definitivo no servidor de um lançamento sem resposta: se a gravação original já existe, devolve as parcelas e não descarta. */
export async function discardGroup(cfg: SyncConfig, input: FinReader & { group_id: UUID }, fetchFn: FetchLike): Promise<FinResult<{ outcome: FinDiscardOutcome; rows: FinTitle[] }>> {
  const r = await call(cfg, fetchFn, 'rpc/tchefood_fin_discard', {
    method: 'POST',
    body: { p_performed_by: input.staff_id, p_manager_pin: input.manager_pin, p_group_id: input.group_id },
  });
  if (!r.ok) return r;
  if (pinRefused(r.value)) return { ok: false, refused: true, message: FIN_PIN_REFUSED, code: 'TCHEFOOD_PIN_RECUSADO' };
  const v = r.value as { status?: unknown; rows?: unknown } | null;
  if (!v || typeof v !== 'object' || (v.status !== 'DISCARDED' && v.status !== 'EXISTS') || !Array.isArray(v.rows)) {
    return { ok: false, refused: false, message: 'Resposta inválida da nuvem.' };
  }
  const rows = v.rows.map(parseTitleRow);
  if (rows.some((x) => x === null || x.group_id !== input.group_id) || (v.status === 'EXISTS') !== (rows.length > 0)) {
    return { ok: false, refused: false, message: 'Resposta inválida da nuvem.' };
  }
  return { ok: true, value: { outcome: v.status, rows: rows as FinTitle[] } };
}

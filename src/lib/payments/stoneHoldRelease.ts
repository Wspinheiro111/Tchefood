/**
 * Política ÚNICA de saída de uma trava de conferência da Stone (auditoria #75, rodadas 7 a 10). Função pura: recebe a
 * trava, o que a chamada traz (autorização do gerente e versão conferida), a leitura do livro nativo e o que a ponte
 * oferece; devolve a decisão. Quem executa (drivers.ts) só cumpre a decisão.
 *
 * Quatro perguntas, sempre na mesma ordem:
 *  1. DISPONIBILIDADE: a pendência é nativa (a trava tem evidência do livro, ou o livro lido tem um registro dela)?
 *     Se é, só uma leitura confiável do livro deixa a trava sair: ponte ausente ou livro ilegível = fica.
 *     Trava Stone SEM nada nativo (Stone Connect pela nuvem, demonstração) não depende da ponte.
 *  2. IDENTIDADE: o registro do livro tem de ser o mesmo da trava pelo identificador E pela chave financeira.
 *  3. REVISÃO: a trava tem de mostrar a versão atual do livro, com ou sem opções na chamada; e a versão que o gerente
 *     conferiu (capturada quando a conferência começou) tem de ser essa mesma.
 *  4. AUTORIZAÇÃO: pendência excepcional (retornos descartados ou impressões saturadas) só sai com o gerente e com a
 *     resolução nativa daquela versão; sem o gerente não sai. Sumiu do livro: só vale com a confirmação explícita
 *     (pedido de resolução gravado na trava para aquela versão + o livro ainda conhece a operação).
 */

export interface StoneVersion { ledger_id: string; ledger_rev: string }

/** O mínimo de um registro de unresolved() que a política usa (já validado por isStoneLedgerItem). */
export interface StoneLedgerItem {
  id: string;
  state: string;
  rev: number | string;
  idempotency_key?: string | null;
  conflicts_dropped?: number | string;
  fingerprints_saturated?: boolean | string;
}

export type StoneLedgerRead =
  | { status: 'no_bridge'; items: readonly StoneLedgerItem[] }
  | { status: 'ok'; items: readonly StoneLedgerItem[] }
  | { status: 'error'; items: readonly StoneLedgerItem[] };

export interface StoneReleaseInput {
  hold: { idempotency_key?: string | null; evidence?: Record<string, string> | null };
  /** A liberação passou pelo PIN do gerente. */
  authorized: boolean;
  /** Versão que o gerente conferiu, capturada quando a conferência COMEÇOU. */
  examined: StoneVersion | null;
  read: StoneLedgerRead;
  /** A ponte tem resolve(). */
  canResolve: boolean;
  /** known(id, chave) da ponte: o livro ainda conhece a operação? null = a ponte não respondeu. Só é consultado se preciso. */
  known: () => boolean | null;
}

export type StoneReleaseReason =
  | 'not_native'
  | 'ledger_unreadable'
  | 'no_bridge'
  | 'identity_mismatch'
  | 'hold_outdated'
  | 'examined_missing'
  | 'examined_outdated'
  | 'manager_required'
  | 'cannot_resolve'
  | 'resolution_unconfirmed'
  | 'consistent'
  | 'resolution_confirmed'
  | 'resolve';

export type StoneReleaseDecision =
  | { verdict: 'allow'; reason: StoneReleaseReason }
  /** `current`: registro atual do livro (quando identificado) para a trava passar a mostrar a versão nova. */
  | { verdict: 'refuse'; reason: StoneReleaseReason; current?: StoneLedgerItem }
  /** Só sai depois de a ponte resolver exatamente esta versão. */
  | { verdict: 'resolve'; reason: 'resolve'; id: string; rev: string };

const STATES: ReadonlySet<string> = new Set(['result', 'lost', 'unmatched', 'conflict']);

function positiveInt(v: unknown): boolean {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 1;
  return typeof v === 'string' && /^[1-9]\d{0,15}$/.test(v);
}

function nonNegativeInt(v: unknown): boolean {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0;
  return typeof v === 'string' && /^\d{1,9}$/.test(v);
}

/**
 * Registro de unresolved() bem formado, como a ponte escreve: id, estado conhecido, revisão inteira >= 1 e, em tudo que
 * não é retorno sem dono ("unmatched"), a chave financeira. Qualquer outra coisa torna a lista inteira ilegível.
 */
export function isStoneLedgerItem(v: unknown): v is StoneLedgerItem {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const i = v as Record<string, unknown>;
  const text = (x: unknown) => typeof x === 'string' && x.trim().length > 0;
  if (!text(i.id) || typeof i.state !== 'string' || !STATES.has(i.state)) return false;
  if (!positiveInt(i.rev)) return false;
  const hasKey = i.idempotency_key !== undefined && i.idempotency_key !== null;
  if (i.state !== 'unmatched' && !text(i.idempotency_key)) return false;
  if (hasKey && !text(i.idempotency_key)) return false;
  if (i.conflicts_dropped !== undefined && !nonNegativeInt(i.conflicts_dropped)) return false;
  const sat = i.fingerprints_saturated;
  if (sat !== undefined && typeof sat !== 'boolean' && sat !== 'true' && sat !== 'false') return false;
  return true;
}

/** Lista de unresolved() válida: todos os registros bem formados e nenhum identificador repetido. */
export function isStoneLedgerList(v: unknown): v is StoneLedgerItem[] {
  if (!Array.isArray(v) || !v.every(isStoneLedgerItem)) return false;
  return new Set(v.map((i) => i.id)).size === v.length;
}

/** Evidência que o livro não guardou por inteiro: só o gerente encerra, pela resolução nativa. */
export function stoneItemNeedsManager(i: Pick<StoneLedgerItem, 'conflicts_dropped' | 'fingerprints_saturated'>): boolean {
  return Number(i.conflicts_dropped ?? 0) > 0 || i.fingerprints_saturated === true || i.fingerprints_saturated === 'true';
}

/** A própria trava diz que a pendência é excepcional. */
export function stoneHoldFlagged(hold: { evidence?: Record<string, string> | null }): boolean {
  return Number(hold.evidence?.conflitos_descartados ?? 0) > 0 || hold.evidence?.impressoes_saturadas === 'true';
}

/** A versão do livro que a trava mostra (identificador + revisão), ou null. */
export function stoneVersionOf(hold: { evidence?: Record<string, string> | null }): StoneVersion | null {
  const id = hold.evidence?.ledger_id ?? '';
  const rev = hold.evidence?.ledger_rev ?? '';
  return id && rev ? { ledger_id: id, ledger_rev: rev } : null;
}

export function sameStoneVersion(a: StoneVersion | null | undefined, b: StoneVersion | null | undefined): boolean {
  return !!a && !!b && a.ledger_id === b.ledger_id && a.ledger_rev === b.ledger_rev;
}

/** Marca gravada na trava ANTES de pedir a resolução nativa: prova local de qual versão foi mandada resolver. */
export const STONE_RESOLUTION_MARK = 'resolucao_pedida';
export function stoneResolutionMark(v: StoneVersion): string {
  return `${v.ledger_id}@${v.ledger_rev}`;
}

export function decideStoneHoldRelease(input: StoneReleaseInput): StoneReleaseDecision {
  const { hold, authorized, examined, read, canResolve } = input;
  const key = hold.idempotency_key ?? '';
  const ledgerId = hold.evidence?.ledger_id ?? '';
  const holdVersion = stoneVersionOf(hold);
  const flagged = stoneHoldFlagged(hold);

  // Registros do livro que dizem respeito a esta trava, pelo identificador OU pela chave.
  const related = read.status === 'ok'
    ? read.items.filter((i) => (ledgerId !== '' && i.id === ledgerId) || (key !== '' && i.idempotency_key === key))
    : [];
  const native = ledgerId !== '' || flagged || related.length > 0;

  // 1. Disponibilidade.
  if (!native) {
    // A ponte existe mas o livro não pôde ser lido: não dá para saber se há pendência nativa desta trava.
    if (read.status === 'error') return { verdict: 'refuse', reason: 'ledger_unreadable' };
    return { verdict: 'allow', reason: 'not_native' };
  }
  if (read.status === 'no_bridge') return { verdict: 'refuse', reason: 'no_bridge' };
  if (read.status === 'error') return { verdict: 'refuse', reason: 'ledger_unreadable' };

  // 2. Identidade: um único registro, o mesmo pelo identificador e pela chave.
  if (related.length > 1) return { verdict: 'refuse', reason: 'identity_mismatch' };
  const current = related[0];
  if (current) {
    const idOk = ledgerId === '' || current.id === ledgerId;
    // Retorno sem dono ("unmatched") não tem chave: aí a trava também não pode ter.
    const keyOk = (current.idempotency_key ?? '') === key;
    if (!idOk || !keyOk) return { verdict: 'refuse', reason: 'identity_mismatch' };
  }

  if (current) {
    const now: StoneVersion = { ledger_id: current.id, ledger_rev: String(current.rev) };
    // 3. Revisão: a trava mostra a versão atual do livro? (vale para qualquer chamada, com ou sem opções)
    if (!sameStoneVersion(holdVersion, now)) return { verdict: 'refuse', reason: 'hold_outdated', current };
    if (examined && !sameStoneVersion(examined, now)) return { verdict: 'refuse', reason: 'examined_outdated', current };
    const exceptional = flagged || stoneItemNeedsManager(current);
    // 4. Autorização.
    if (!authorized) {
      return exceptional ? { verdict: 'refuse', reason: 'manager_required', current } : { verdict: 'allow', reason: 'consistent' };
    }
    if (!examined) return { verdict: 'refuse', reason: 'examined_missing', current };
    if (!exceptional) return { verdict: 'allow', reason: 'consistent' };
    if (!canResolve) return { verdict: 'refuse', reason: 'cannot_resolve', current };
    return { verdict: 'resolve', reason: 'resolve', id: current.id, rev: now.ledger_rev };
  }

  // O livro foi lido e não tem mais a pendência desta trava.
  // 3. Revisão: a conferência (quando houve) tem de ser da versão que a trava mostra.
  if (examined && !sameStoneVersion(examined, holdVersion)) return { verdict: 'refuse', reason: 'examined_outdated' };
  if (!flagged) {
    if (authorized && holdVersion && !examined) return { verdict: 'refuse', reason: 'examined_missing' };
    return { verdict: 'allow', reason: 'consistent' };
  }
  // 4. Excepcional que sumiu do livro: ausência sozinha não confirma nada.
  if (!authorized) return { verdict: 'refuse', reason: 'manager_required' };
  if (!examined || !holdVersion) return { verdict: 'refuse', reason: 'examined_missing' };
  const marked = hold.evidence?.[STONE_RESOLUTION_MARK] === stoneResolutionMark(holdVersion);
  if (!marked || input.known() !== true) return { verdict: 'refuse', reason: 'resolution_unconfirmed' };
  return { verdict: 'allow', reason: 'resolution_confirmed' };
}

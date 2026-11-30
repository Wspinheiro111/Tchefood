/**
 * Política ÚNICA de saída de uma trava de conferência da Stone (auditoria #75, rodadas 7 a 12). Função pura: recebe a
 * trava, o que a chamada traz (autorização do gerente e versão conferida), a leitura do livro nativo e o que a ponte
 * oferece; devolve a decisão. Quem executa (drivers.ts) só cumpre a decisão.
 *
 * Cinco perguntas, sempre na mesma ordem:
 *  1. DISPONIBILIDADE: havendo ponte, só uma leitura confiável do livro deixa a trava sair. Sem ponte, só sai a trava
 *     que não tem nada nativo (Stone Connect pela nuvem, demonstração).
 *  2. IDENTIDADE: o registro do livro tem de ser o mesmo da trava pelo identificador E pela chave financeira.
 *  3. REVISÃO: a trava tem de mostrar a versão atual do livro, com ou sem opções na chamada; e a versão que o gerente
 *     conferiu (capturada quando a conferência começou) tem de ser essa mesma.
 *  4. AUTORIZAÇÃO: pendência excepcional (retornos descartados ou impressões saturadas) só sai com o gerente.
 *  5. ENCERRAMENTO NATIVO (rodada 12): toda trava que o livro conhece só sai depois de o livro ENCERRAR aquela versão
 *     (settle por identificador, chave e versão) e CONFIRMAR o encerramento (status: versão encerrada, nada depois dela,
 *     gravado). Ausência da lista de pendências, sozinha, não confirma nada. Cobrança que a Stone ainda não devolveu
 *     ("started") não sai. A liberação da reserva no servidor só é pedida DEPOIS deste passo (ver StuckClaims.tsx).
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

/** Resposta de status(id, chave) da ponte: o que o livro sabe da operação (StoneLedger.Status). */
export interface StoneLedgerStatus {
  found: boolean;
  id?: string;
  idempotency_key?: string;
  state?: string;
  /** Versão atual do registro. */
  rev?: number;
  /** Versão cujo encerramento foi confirmado por settle(); 0 = nenhuma. */
  resolved_rev?: number;
  /** false = a última gravação do livro falhou. */
  durable?: boolean;
}

export interface StoneReleaseInput {
  hold: { idempotency_key?: string | null; evidence?: Record<string, string> | null };
  /** A liberação passou pelo PIN do gerente. */
  authorized: boolean;
  /** Versão que o gerente conferiu, capturada quando a conferência COMEÇOU. */
  examined: StoneVersion | null;
  read: StoneLedgerRead;
  /** A ponte tem settle() e status(). */
  canSettle: boolean;
  /**
   * status(identificador da trava, chave) da ponte, já validado: o que o livro sabe da operação. null = a ponte não
   * respondeu ou respondeu algo malformado. Só é consultado quando a pendência não está na lista lida.
   */
  status: () => StoneLedgerStatus | null;
}

export type StoneReleaseReason =
  /** Só a guarda usa (drivers.ts): a trava não ficou gravada no aparelho, então o livro não é encerrado. */
  | 'hold_unsaved'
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
  | 'native_open'
  | 'resolution_confirmed'
  | 'settle';

export type StoneReleaseDecision =
  | { verdict: 'allow'; reason: 'not_native' | 'resolution_confirmed' }
  /** `current`: registro atual do livro (quando identificado) para a trava passar a mostrar a versão nova. */
  | { verdict: 'refuse'; reason: StoneReleaseReason; current?: StoneLedgerItem }
  /** Só sai depois de a ponte encerrar exatamente esta versão (identificador + chave + versão) e confirmar. */
  | { verdict: 'settle'; reason: 'settle'; id: string; rev: string; manager: boolean };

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

const STATUS_STATES: ReadonlySet<string> = new Set(['started', 'result', 'delivered', 'lost', 'lost_acked', 'unmatched', 'conflict']);

/** Resposta de status() bem formada, como a ponte escreve. Qualquer outra coisa = a ponte não respondeu. */
export function isStoneLedgerStatus(v: unknown): v is StoneLedgerStatus {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const s = v as Record<string, unknown>;
  if (s.found === false) return true;
  if (s.found !== true) return false;
  if (typeof s.id !== 'string' || s.id.trim() === '' || typeof s.idempotency_key !== 'string') return false;
  if (typeof s.state !== 'string' || !STATUS_STATES.has(s.state)) return false;
  if (typeof s.rev !== 'number' || !Number.isSafeInteger(s.rev) || s.rev < 1) return false;
  if (typeof s.resolved_rev !== 'number' || !Number.isSafeInteger(s.resolved_rev) || s.resolved_rev < 0) return false;
  return typeof s.durable === 'boolean';
}

/** O livro CONFIRMA o encerramento desta operação nesta versão: mesma identidade, versão encerrada, nada depois, gravado. */
export function stoneResolutionConfirmed(st: StoneLedgerStatus | null, id: string, key: string, rev: string): boolean {
  if (!st || st.found !== true || st.id !== id || st.idempotency_key !== key) return false;
  if (st.state !== 'delivered' && st.state !== 'lost_acked') return false;
  if (!/^[1-9]\d{0,15}$/.test(rev)) return false;
  return st.resolved_rev === Number(rev) && st.rev === Number(rev) + 1 && st.durable === true;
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

export function decideStoneHoldRelease(input: StoneReleaseInput): StoneReleaseDecision {
  const { hold, authorized, examined, read, canSettle } = input;
  const key = hold.idempotency_key ?? '';
  const ledgerId = hold.evidence?.ledger_id ?? '';
  const holdVersion = stoneVersionOf(hold);
  const flagged = stoneHoldFlagged(hold);

  // 1. Disponibilidade.
  if (read.status === 'no_bridge') {
    // Sem ponte só sai a trava que não tem nada nativo (Stone Connect pela nuvem, demonstração).
    return ledgerId !== '' || flagged ? { verdict: 'refuse', reason: 'no_bridge' } : { verdict: 'allow', reason: 'not_native' };
  }
  if (read.status === 'error') return { verdict: 'refuse', reason: 'ledger_unreadable' };

  // Registros da lista de pendências que dizem respeito a esta trava, pelo identificador OU pela chave.
  const related = read.items.filter((i) => (ledgerId !== '' && i.id === ledgerId) || (key !== '' && i.idempotency_key === key));

  // 2. Identidade: um único registro, o mesmo pelo identificador e pela chave.
  if (related.length > 1) return { verdict: 'refuse', reason: 'identity_mismatch' };
  const current = related[0];
  if (current) {
    const idOk = ledgerId === '' || current.id === ledgerId;
    // Retorno sem dono ("unmatched") não tem chave: aí a trava também não pode ter.
    const keyOk = (current.idempotency_key ?? '') === key;
    if (!idOk || !keyOk) return { verdict: 'refuse', reason: 'identity_mismatch' };
    const now: StoneVersion = { ledger_id: current.id, ledger_rev: String(current.rev) };
    // 3. Revisão: a trava mostra a versão atual do livro? (vale para qualquer chamada, com ou sem opções)
    if (!sameStoneVersion(holdVersion, now)) return { verdict: 'refuse', reason: 'hold_outdated', current };
    if (examined && !sameStoneVersion(examined, now)) return { verdict: 'refuse', reason: 'examined_outdated', current };
    // 4. Autorização.
    if ((flagged || stoneItemNeedsManager(current)) && !authorized) return { verdict: 'refuse', reason: 'manager_required', current };
    if (authorized && !examined) return { verdict: 'refuse', reason: 'examined_missing', current };
    // 5. Encerramento nativo desta versão.
    if (!canSettle) return { verdict: 'refuse', reason: 'cannot_resolve', current };
    return { verdict: 'settle', reason: 'settle', id: current.id, rev: now.ledger_rev, manager: authorized };
  }

  // A pendência não está na lista. A trava não tem com o que perguntar ao livro (sem identificador e sem chave):
  if (ledgerId === '' && key === '') return flagged ? { verdict: 'refuse', reason: 'resolution_unconfirmed' } : { verdict: 'allow', reason: 'not_native' };
  // Ausência da lista não confirma nada: o livro diz o que sabe da operação.
  const st = input.status();
  if (st === null) return { verdict: 'refuse', reason: 'ledger_unreadable' };
  if (!st.found) {
    // O livro não conhece a operação. Trava com evidência nativa: não há como confirmar. Sem nada nativo: não é dele.
    return ledgerId !== '' || flagged ? { verdict: 'refuse', reason: 'resolution_unconfirmed' } : { verdict: 'allow', reason: 'not_native' };
  }
  // 2. Identidade.
  if ((ledgerId !== '' && st.id !== ledgerId) || st.idempotency_key !== key) return { verdict: 'refuse', reason: 'identity_mismatch' };
  // A Stone ainda não devolveu o resultado: a cobrança pode estar em andamento na maquininha.
  if (st.state === 'started') return { verdict: 'refuse', reason: 'native_open' };
  // Estado de pendência fora da lista lida: as duas leituras não batem (o livro mudou entre elas).
  if (st.state !== 'delivered' && st.state !== 'lost_acked') return { verdict: 'refuse', reason: 'ledger_unreadable' };
  // 3. Revisão: o registro saiu da lista pelo ack da versão N; a versão atual dele é N + 1 se nada chegou depois.
  const acked: StoneLedgerItem = { id: st.id ?? '', state: st.state, rev: (st.rev ?? 1) - 1, idempotency_key: key };
  if (!holdVersion || holdVersion.ledger_id !== st.id || Number(holdVersion.ledger_rev) + 1 !== st.rev) {
    return (st.rev ?? 1) >= 2 ? { verdict: 'refuse', reason: 'hold_outdated', current: acked } : { verdict: 'refuse', reason: 'hold_outdated' };
  }
  if (examined && !sameStoneVersion(examined, holdVersion)) return { verdict: 'refuse', reason: 'examined_outdated' };
  // 4. Autorização.
  if (flagged && !authorized) return { verdict: 'refuse', reason: 'manager_required' };
  if (authorized && !examined) return { verdict: 'refuse', reason: 'examined_missing' };
  // 5. Encerramento: já confirmado pelo livro para esta versão, ou a confirmar agora.
  if (stoneResolutionConfirmed(st, holdVersion.ledger_id, key, holdVersion.ledger_rev)) return { verdict: 'allow', reason: 'resolution_confirmed' };
  if (!canSettle) return { verdict: 'refuse', reason: 'cannot_resolve' };
  return { verdict: 'settle', reason: 'settle', id: holdVersion.ledger_id, rev: holdVersion.ledger_rev, manager: authorized };
}

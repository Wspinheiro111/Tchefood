/**
 * Política única de saída da trava de conferência da Stone (auditoria #75, rodada 11): P0-75-34, P1-75-36, P1-75-37 e
 * P2-75-09. Três camadas:
 *  1. matriz completa sobre a função pura `decideStoneHoldRelease` (autorização x versão conferida x disponibilidade da
 *     ponte x identidade x revisão x excepcional), conferida contra um oráculo escrito de outro jeito e contra os
 *     invariantes de segurança;
 *  2. a guarda real, por `clearReviewHold` (o que as telas e a loja chamam), com a ponte simulada;
 *  3. as ações da loja que tiram trava (registro pelo comprovante e estorno confirmado).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decideStoneHoldRelease,
  isStoneLedgerItem,
  isStoneLedgerList,
  STONE_RESOLUTION_MARK,
  type StoneLedgerItem,
  type StoneLedgerRead,
  type StoneReleaseInput,
  type StoneVersion,
} from '../lib/payments/stoneHoldRelease';
import { clearReviewHold, getReviewHold, getReviewHoldByKey, purgeReviewHolds, setReviewHold } from '../lib/payments/reviewHolds';
import { stoneEvidence, stoneRefusalMessage, type StoneUnresolvedItem } from '../lib/payments/drivers';
import { confirmClaimRefunded } from '../lib/payments/claimFlow';
import { useTcheStore } from '../store/useTcheStore';

const g = globalThis as unknown as { window?: Record<string, unknown> };
afterEach(() => { delete g.window; });

// ---------------------------------------------------------------------------------------------------------------------
// 1. Matriz da política pura
// ---------------------------------------------------------------------------------------------------------------------

const ID = 'r9';
const KEY = 'KD';
const REV = 4;

type HoldKind = 'cloud' | 'key_only' | 'versioned' | 'versioned_flagged' | 'flagged_unversioned';
type ItemKind = 'absent' | 'same' | 'newer' | 'other_key' | 'other_id_same_key' | 'duplicate';
type ReadKind = 'no_bridge' | 'error' | 'ok';
type ExaminedKind = 'none' | 'equal' | 'stale';
type MarkKind = 'none' | 'right' | 'other_rev';

interface Case {
  hold: HoldKind;
  read: ReadKind;
  item: ItemKind;
  itemExceptional: boolean;
  authorized: boolean;
  examined: ExaminedKind;
  canResolve: boolean;
  mark: MarkKind;
  known: boolean | null;
}

function buildHold(c: Case): StoneReleaseInput['hold'] {
  const mark: Record<string, string> = c.mark === 'right' ? { [STONE_RESOLUTION_MARK]: `${ID}@${REV}` } : c.mark === 'other_rev' ? { [STONE_RESOLUTION_MARK]: `${ID}@${REV - 1}` } : {};
  switch (c.hold) {
    case 'cloud': return { idempotency_key: KEY, evidence: { atk: '1', ...mark } };
    case 'key_only': return { idempotency_key: KEY, evidence: { ...mark } };
    case 'versioned': return { idempotency_key: KEY, evidence: { ledger_id: ID, ledger_rev: String(REV), ...mark } };
    case 'versioned_flagged': return { idempotency_key: KEY, evidence: { ledger_id: ID, ledger_rev: String(REV), conflitos_descartados: '2', ...mark } };
    case 'flagged_unversioned': return { idempotency_key: KEY, evidence: { impressoes_saturadas: 'true', ...mark } };
  }
}

function buildItems(c: Case): StoneLedgerItem[] {
  const extra = c.itemExceptional ? { conflicts_dropped: 1 } : {};
  const one = (id: string, key: string, rev: number): StoneLedgerItem => ({ id, state: 'conflict', rev, idempotency_key: key, ...extra });
  const unrelated = one('outro', 'OUTRA', 9);
  switch (c.item) {
    case 'absent': return [unrelated];
    case 'same': return [unrelated, one(ID, KEY, REV)];
    case 'newer': return [one(ID, KEY, REV + 1)];
    case 'other_key': return [one(ID, 'TROCADA', REV)];
    case 'other_id_same_key': return [one('r-novo', KEY, REV)];
    case 'duplicate': return [one(ID, 'TROCADA', REV), one('r-novo', KEY, REV)];
  }
}

function buildInput(c: Case): StoneReleaseInput {
  const items = c.read === 'ok' ? buildItems(c) : [];
  const examined: StoneVersion | null = c.examined === 'none' ? null : { ledger_id: ID, ledger_rev: String(c.examined === 'equal' ? REV : REV - 1) };
  return { hold: buildHold(c), authorized: c.authorized, examined, read: { status: c.read, items } as StoneLedgerRead, canResolve: c.canResolve, known: () => c.known };
}

/**
 * Oráculo: a mesma regra, escrita como lista de recusas em ordem (de propósito sem reaproveitar nada da implementação).
 * Devolve 'allow', 'resolve' ou 'refuse'.
 */
function oracle(c: Case): 'allow' | 'resolve' | 'refuse' {
  const holdHasId = c.hold === 'versioned' || c.hold === 'versioned_flagged';
  const holdFlagged = c.hold === 'versioned_flagged' || c.hold === 'flagged_unversioned';
  const readOk = c.read === 'ok';
  // Registros relacionados no livro lido (pelo identificador da trava ou pela chave).
  const relatedById = readOk && holdHasId && ['same', 'newer', 'other_key', 'duplicate'].includes(c.item);
  const relatedByKey = readOk && ['same', 'newer', 'other_id_same_key', 'duplicate'].includes(c.item);
  const native = holdHasId || holdFlagged || relatedById || relatedByKey;
  if (!native) return c.read === 'error' ? 'refuse' : 'allow';
  if (!readOk) return 'refuse';
  const related = relatedById || relatedByKey;
  if (c.item === 'duplicate' && holdHasId) return 'refuse'; // dois registros para a mesma trava
  if (related) {
    // Identidade: mesmo identificador (quando a trava tem um) E mesma chave.
    if (c.item === 'other_key') return 'refuse';
    if (c.item === 'other_id_same_key' && holdHasId) return 'refuse';
    // Daqui em diante o registro é: same, newer, ou (trava sem identificador) other_id_same_key/duplicate pela chave.
    const itemId = c.item === 'other_id_same_key' || c.item === 'duplicate' ? 'r-novo' : ID;
    const itemRev = c.item === 'newer' ? REV + 1 : REV;
    const holdShowsIt = holdHasId && itemId === ID && itemRev === REV;
    if (!holdShowsIt) return 'refuse';
    if (c.examined === 'stale') return 'refuse';
    const exceptional = holdFlagged || c.itemExceptional;
    if (!c.authorized) return exceptional ? 'refuse' : 'allow';
    if (c.examined !== 'equal') return 'refuse';
    if (!exceptional) return 'allow';
    return c.canResolve ? 'resolve' : 'refuse';
  }
  // Livro lido sem a pendência desta trava.
  if (c.examined === 'stale') return 'refuse';
  if (c.examined === 'equal' && !holdHasId) return 'refuse'; // conferiu uma versão que a trava não mostra
  if (!holdFlagged) return c.authorized && holdHasId && c.examined !== 'equal' ? 'refuse' : 'allow';
  if (!c.authorized || !holdHasId || c.examined !== 'equal') return 'refuse';
  return c.mark === 'right' && c.known === true ? 'allow' : 'refuse';
}

const HOLDS: HoldKind[] = ['cloud', 'key_only', 'versioned', 'versioned_flagged', 'flagged_unversioned'];
const READS: ReadKind[] = ['no_bridge', 'error', 'ok'];
const ITEMS: ItemKind[] = ['absent', 'same', 'newer', 'other_key', 'other_id_same_key', 'duplicate'];
const EXAMINED: ExaminedKind[] = ['none', 'equal', 'stale'];
const MARKS: MarkKind[] = ['none', 'right', 'other_rev'];
const KNOWN: Array<boolean | null> = [true, false, null];
const BOOL = [false, true];

function allCases(): Case[] {
  const out: Case[] = [];
  for (const hold of HOLDS) for (const read of READS) for (const item of read === 'ok' ? ITEMS : (['absent'] as ItemKind[]))
    for (const itemExceptional of item === 'absent' ? [false] : BOOL) for (const authorized of BOOL) for (const examined of EXAMINED)
      for (const canResolve of BOOL) for (const mark of MARKS) for (const known of KNOWN) {
        out.push({ hold, read, item, itemExceptional, authorized, examined, canResolve, mark, known });
      }
  return out;
}

const label = (c: Case) => `${c.hold} | livro ${c.read}/${c.item}${c.itemExceptional ? '+excepcional' : ''} | ${c.authorized ? 'gerente' : 'sem gerente'} | conferida ${c.examined} | resolve ${c.canResolve} | marca ${c.mark} | known ${c.known}`;

describe('política única: matriz completa de combinações', () => {
  const cases = allCases();

  it('a matriz cobre todas as dimensões', () => {
    expect(cases.length).toBe(5 * (2 + 1 + 5 * 2) * 2 * 3 * 2 * 3 * 3);
  });

  it('toda combinação dá exatamente o veredito do oráculo', () => {
    const wrong: string[] = [];
    for (const c of cases) {
      const d = decideStoneHoldRelease(buildInput(c));
      if (d.verdict !== oracle(c)) wrong.push(`${label(c)} => ${d.verdict}/${d.reason}, esperado ${oracle(c)}`);
    }
    expect(wrong).toEqual([]);
  });

  // Invariantes de segurança, cada um conferido em TODA a matriz (independentes do oráculo).
  const verdict = (c: Case) => decideStoneHoldRelease(buildInput(c));
  const holdNative = (c: Case) => c.hold !== 'cloud' && c.hold !== 'key_only';
  const holdFlagged = (c: Case) => c.hold === 'versioned_flagged' || c.hold === 'flagged_unversioned';
  const every = (name: string, applies: (c: Case) => boolean, holds: (c: Case, v: ReturnType<typeof verdict>) => boolean) =>
    it(name, () => {
      const subset = cases.filter(applies);
      expect(subset.length).toBeGreaterThan(0);
      expect(subset.filter((c) => !holds(c, verdict(c))).map(label)).toEqual([]);
    });

  every('DISPONIBILIDADE (P1-75-36): trava com evidência nativa nunca sai sem o livro lido (ponte ausente ou ilegível)',
    (c) => holdNative(c) && c.read !== 'ok', (_c, v) => v.verdict === 'refuse');
  every('DISPONIBILIDADE: Stone Connect pela nuvem (sem nada nativo) sai sem a ponte e com o livro lido sem registro dela',
    (c) => c.hold === 'cloud' && (c.read === 'no_bridge' || (c.read === 'ok' && (c.item === 'absent' || c.item === 'other_key'))) && c.examined === 'none',
    (_c, v) => v.verdict === 'allow' && v.reason === 'not_native');
  every('DISPONIBILIDADE: ponte presente com livro ilegível segura até a trava sem evidência nativa (não dá para saber)',
    (c) => c.read === 'error', (_c, v) => v.verdict === 'refuse' && v.reason === 'ledger_unreadable');
  every('IDENTIDADE (P1-75-37): mesmo identificador com outra chave financeira nunca sai',
    (c) => c.read === 'ok' && c.item === 'other_key' && (c.hold === 'versioned' || c.hold === 'versioned_flagged'), (_c, v) => v.verdict === 'refuse' && v.reason === 'identity_mismatch');
  every('IDENTIDADE: mesma chave em outro identificador, ou dois registros para a trava, nunca sai',
    (c) => c.read === 'ok' && (c.item === 'other_id_same_key' || c.item === 'duplicate') && (c.hold === 'versioned' || c.hold === 'versioned_flagged'), (_c, v) => v.verdict === 'refuse' && v.reason === 'identity_mismatch');
  every('REVISÃO (P0-75-34): livro numa versão que a trava não mostra nunca sai, COM OU SEM opções na chamada',
    (c) => c.read === 'ok' && c.item === 'newer', (_c, v) => v.verdict === 'refuse' && (v.reason === 'hold_outdated' || v.reason === 'identity_mismatch'));
  every('REVISÃO (P0-75-34): trava sem versão com registro no livro (achado pela chave) nunca sai',
    (c) => c.read === 'ok' && (c.hold === 'key_only' || c.hold === 'cloud' || c.hold === 'flagged_unversioned') && ['same', 'newer', 'other_id_same_key', 'duplicate'].includes(c.item),
    (_c, v) => v.verdict === 'refuse');
  every('REVISÃO: versão conferida diferente da atual nunca vale, em nenhuma trava nativa',
    (c) => c.examined === 'stale' && (holdNative(c) || (c.read === 'ok' && c.item !== 'absent' && c.item !== 'other_key')), (_c, v) => v.verdict === 'refuse');
  every('AUTORIZAÇÃO (P1-75-36): pendência excepcional nunca sai sem o gerente',
    (c) => !c.authorized && (holdFlagged(c) || (c.read === 'ok' && c.itemExceptional && c.item !== 'absent' && c.item !== 'other_key') ), (_c, v) => v.verdict === 'refuse');
  every('AUTORIZAÇÃO: com o gerente e o registro no livro, sem a versão conferida não sai',
    (c) => c.authorized && c.examined === 'none' && c.read === 'ok' && c.item === 'same' && holdNative(c), (_c, v) => v.verdict === 'refuse');
  every('RESOLUÇÃO: só se pede à ponte com gerente, versão conferida = trava = livro, excepcional e resolve() disponível; e sempre a versão do livro',
    (c) => verdict(c).verdict === 'resolve',
    (c, v) => c.authorized && c.examined === 'equal' && c.item === 'same' && c.canResolve && (holdFlagged(c) || c.itemExceptional) && (c.hold === 'versioned' || c.hold === 'versioned_flagged')
      && v.verdict === 'resolve' && v.id === ID && v.rev === String(REV));
  every('RESOLUÇÃO (P1-75-37): excepcional que sumiu do livro só sai com gerente, versão conferida, pedido marcado para ESSA versão e known() === true',
    (c) => holdFlagged(c) && c.read === 'ok' && c.item === 'absent',
    (c, v) => (v.verdict === 'allow') === (c.hold === 'versioned_flagged' && c.authorized && c.examined === 'equal' && c.mark === 'right' && c.known === true) && v.verdict !== 'resolve');
  every('VIDA: pendência comum, trava na versão do livro, sem gerente (liberação do sistema ou do operador): sai',
    (c) => c.hold === 'versioned' && c.read === 'ok' && c.item === 'same' && !c.itemExceptional && !c.authorized && c.examined !== 'stale', (_c, v) => v.verdict === 'allow');
  every('VIDA: pendência comum com gerente e versão conferida igual: sai sem chamar a ponte',
    (c) => c.hold === 'versioned' && c.read === 'ok' && c.item === 'same' && !c.itemExceptional && c.authorized && c.examined === 'equal', (_c, v) => v.verdict === 'allow');
  every('VIDA: pendência comum que a recuperação já encerrou (livro lido, sem o registro): sai',
    (c) => c.hold === 'versioned' && c.read === 'ok' && c.item === 'absent' && (c.examined === 'equal' || (c.examined === 'none' && !c.authorized)), (_c, v) => v.verdict === 'allow');

  it('recusa por versão devolve o registro atual (a trava passa a mostrar a versão nova)', () => {
    const d = decideStoneHoldRelease(buildInput({ hold: 'versioned', read: 'ok', item: 'newer', itemExceptional: false, authorized: false, examined: 'none', canResolve: true, mark: 'none', known: null }));
    expect(d).toMatchObject({ verdict: 'refuse', reason: 'hold_outdated', current: { id: ID, rev: REV + 1 } });
  });

  it('known() só é consultado quando decide (excepcional ausente, com tudo o mais certo)', () => {
    let asked = 0;
    const base = buildInput({ hold: 'versioned_flagged', read: 'ok', item: 'same', itemExceptional: true, authorized: true, examined: 'equal', canResolve: true, mark: 'right', known: true });
    decideStoneHoldRelease({ ...base, known: () => { asked++; return true; } });
    expect(asked).toBe(0);
  });
});

describe('P1-75-37: registro do livro só vale bem formado', () => {
  const ok = { id: 'a', state: 'conflict', rev: 2, idempotency_key: 'K' };
  it.each([
    ['bem formado', ok, true],
    ['revisão em texto inteiro', { ...ok, rev: '7' }, true],
    ['retorno sem dono (unmatched) sem chave', { id: 'a', state: 'unmatched', rev: 1 }, true],
    ['sem chave fora de unmatched', { id: 'a', state: 'conflict', rev: 2 }, false],
    ['chave vazia', { ...ok, idempotency_key: ' ' }, false],
    ['chave vazia em unmatched', { id: 'a', state: 'unmatched', rev: 1, idempotency_key: '' }, false],
    ['sem revisão', { id: 'a', state: 'conflict', idempotency_key: 'K' }, false],
    ['revisão zero', { ...ok, rev: 0 }, false],
    ['revisão negativa', { ...ok, rev: -1 }, false],
    ['revisão fracionária', { ...ok, rev: 1.5 }, false],
    ['revisão não numérica', { ...ok, rev: 'x' }, false],
    ['revisão com zero à esquerda', { ...ok, rev: '04' }, false],
    ['sem identificador', { state: 'conflict', rev: 2, idempotency_key: 'K' }, false],
    ['estado desconhecido', { ...ok, state: 'acked' }, false],
    ['conflitos descartados inválidos', { ...ok, conflicts_dropped: 'muitos' }, false],
    ['conflitos descartados negativos', { ...ok, conflicts_dropped: -1 }, false],
    ['impressões saturadas inválidas', { ...ok, fingerprints_saturated: 'sim' }, false],
    ['objeto vazio', {}, false],
    ['lista no lugar do registro', [], false],
    ['nulo', null, false],
  ])('%s', (_name, value, expected) => {
    expect(isStoneLedgerItem(value)).toBe(expected);
  });
  it('lista: um registro malformado ou identificador repetido torna a lista inteira ilegível', () => {
    expect(isStoneLedgerList([ok, { ...ok, id: 'b' }])).toBe(true);
    expect(isStoneLedgerList([])).toBe(true);
    expect(isStoneLedgerList([ok, {}])).toBe(false);
    expect(isStoneLedgerList([ok, { ...ok }])).toBe(false);
    expect(isStoneLedgerList({})).toBe(false);
    expect(isStoneLedgerList('[]')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. A guarda real, por clearReviewHold
// ---------------------------------------------------------------------------------------------------------------------

const ORDER = 'o-r11';
const holdBase = { order_id: ORDER, amount: 1, reason: 'x', code: 'STONE_RECOVERED_CONFLICT', method: 'CREDIT' as const, acquirer: 'STONE' as const, terminal_id: null, terminal_serial: null, idempotency_key: KEY, item_ids: [] };
const ledgerItem = (rev: number, extra: Record<string, unknown> = {}) => ({ id: ID, request_id: ID, state: 'conflict', rev, idempotency_key: KEY, ...extra });
const evidenceOf = (it: Record<string, unknown>) => stoneEvidence(it as unknown as Partial<StoneUnresolvedItem>);
const ex = (rev: number): StoneVersion => ({ ledger_id: ID, ledger_rev: String(rev) });
const DROPPED = { conflicts_dropped: 3 };

interface Fake {
  ledger: unknown[];
  raw?: string;
  resolveCalls: string[];
  knownCalls: string[];
  known: boolean | (() => boolean);
  resolve: (id: string, rev: string) => boolean;
  /** O que a trava tinha gravado no instante em que a ponte foi chamada para resolver. */
  markAtResolve: string | undefined;
}

function fakeBridge(init: Partial<Fake> = {}, methods: { resolve?: boolean; known?: boolean } = {}): Fake {
  const f: Fake = { ledger: [], resolveCalls: [], knownCalls: [], known: true, resolve: () => true, markAtResolve: undefined, ...init };
  const bridge: Record<string, unknown> = { unresolved: () => f.raw ?? JSON.stringify(f.ledger) };
  if (methods.resolve !== false) {
    bridge.resolve = (id: string, rev: string) => {
      f.resolveCalls.push(`${id}@${rev}`);
      f.markAtResolve = getReviewHoldByKey(KEY)?.evidence?.[STONE_RESOLUTION_MARK];
      return f.resolve(id, rev);
    };
  }
  if (methods.known !== false) {
    bridge.known = (id: string, key: string) => {
      f.knownCalls.push(`${id}|${key}`);
      return typeof f.known === 'function' ? f.known() : f.known;
    };
  }
  g.window = { StoneBridge: bridge };
  return f;
}

describe('guarda da trava Stone por clearReviewHold', () => {
  afterEach(() => purgeReviewHolds(ORDER));

  describe('P0-75-34: revisão conferida em toda chamada, com ou sem opções', () => {
    it('chamada genérica (sem opções), pendência comum: livro na 5 e trava na 4 => NÃO sai e passa a mostrar a 5', () => {
      fakeBridge({ ledger: [ledgerItem(5)] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '5' });
    });

    it('chamada genérica sem chave (todas as travas da comanda) segue a mesma regra', () => {
      fakeBridge({ ledger: [ledgerItem(5)] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER)).toBe(false);
      expect(getReviewHold(ORDER)).not.toBeNull();
    });

    it('trava SEM ledger_rev (só a chave) com registro no livro: não sai; recebe a versão do livro e aí vale a regra normal', () => {
      fakeBridge({ ledger: [ledgerItem(5)] });
      setReviewHold({ ...holdBase, evidence: { atk: '1' } });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true })).toBe(false); // refez a leitura: trava agora na 5, mas sem versão conferida
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '5', atk: '1' });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(5) })).toBe(true);
    });

    it('trava sem evidência nenhuma (evidence ausente) com registro excepcional no livro: não sai sem o gerente', () => {
      const f = fakeBridge({ ledger: [ledgerItem(2, DROPPED)] });
      setReviewHold({ ...holdBase });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY)).toBe(false); // já na versão 2, mas excepcional
      expect(stoneRefusalMessage()).toMatch(/só o gerente libera/);
      expect(f.resolveCalls).toHaveLength(0);
    });

    it('versão conferida antiga não vale nem na chamada sem autorização', () => {
      fakeBridge({ ledger: [ledgerItem(5)] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(5)) });
      expect(clearReviewHold(ORDER, KEY, { examined: ex(4) })).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { examined: ex(5) })).toBe(true);
    });
  });

  describe('P1-75-36: disponibilidade da ponte', () => {
    it('pendência nativa COMUM e a ponte sumiu: a trava fica (genérica e com gerente)', () => {
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      g.window = {};
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/própria maquininha/);
      delete g.window; // nem janela (fora do WebView)
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(getReviewHoldByKey(KEY)).not.toBeNull();
    });

    it('a ponte some DURANTE a conferência (existia quando o gerente começou): a trava fica', () => {
      fakeBridge({ ledger: [ledgerItem(4)] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4), dryRun: true })).toBe(true);
      g.window = {};
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
    });

    it.each([
      ['texto que não é JSON', 'lixo'],
      ['objeto no lugar da lista', '{}'],
      ['registro vazio', '[{}]'],
      ['registro sem revisão', JSON.stringify([{ id: ID, state: 'conflict', idempotency_key: KEY }])],
      ['registro sem chave', JSON.stringify([{ id: ID, state: 'conflict', rev: 4 }])],
      ['revisão zero', JSON.stringify([ledgerItem(0)])],
      ['estado desconhecido', JSON.stringify([{ ...ledgerItem(4), state: 'novo' }])],
      ['identificador repetido', JSON.stringify([ledgerItem(4), ledgerItem(4)])],
      ['um registro bom e outro malformado', JSON.stringify([ledgerItem(4), { id: 'x' }])],
    ])('leitura inválida (%s): pendência nativa comum NÃO sai, nem com gerente', (_name, raw) => {
      const f = fakeBridge({ raw });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.resolveCalls).toHaveLength(0);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '4' });
    });

    it('unresolved() que lança: a trava nativa fica', () => {
      g.window = { StoneBridge: { unresolved: () => { throw new Error('ponte caiu'); }, resolve: () => true } };
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
    });

    describe('Stone Connect pela nuvem (trava Stone sem nada nativo) NÃO depende da ponte', () => {
      const cloudHold = { ...holdBase, code: 'WRAPPER_EXCEPTION', idempotency_key: 'K-NUVEM', evidence: { order_id_pagarme: 'or_1' } };
      it('sem ponte e sem janela: sai', () => {
        setReviewHold(cloudHold);
        expect(clearReviewHold(ORDER, 'K-NUVEM')).toBe(true);
        setReviewHold(cloudHold);
        g.window = {};
        expect(clearReviewHold(ORDER, 'K-NUVEM', { authorized: true })).toBe(true);
      });
      it('com a ponte e o livro sem registro dela: sai, sem chamar resolve nem known', () => {
        const f = fakeBridge({ ledger: [{ id: 'outro', state: 'result', rev: 1, idempotency_key: 'OUTRA' }] });
        setReviewHold(cloudHold);
        expect(clearReviewHold(ORDER, 'K-NUVEM')).toBe(true);
        expect(f.resolveCalls).toHaveLength(0);
        expect(f.knownCalls).toHaveLength(0);
      });
      it('trava sem evidência e sem chave também sai sem a ponte', () => {
        setReviewHold({ ...holdBase, idempotency_key: undefined, evidence: undefined });
        expect(clearReviewHold(ORDER)).toBe(true);
      });
      it('trava de outra adquirente nunca consulta a ponte', () => {
        const f = fakeBridge({ raw: 'lixo' });
        setReviewHold({ ...holdBase, acquirer: 'PAGBANK', evidence: { ledger_id: ID, ledger_rev: '4' } });
        expect(clearReviewHold(ORDER, KEY)).toBe(true);
        expect(f.knownCalls).toHaveLength(0);
      });
    });
  });

  describe('P1-75-37: identidade e confirmação explícita da resolução', () => {
    it('mesmo identificador com outra chave financeira: não sai e a ponte não é chamada', () => {
      const f = fakeBridge({ ledger: [{ ...ledgerItem(4, DROPPED), idempotency_key: 'TROCADA' }] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/não confere com esta trava/);
      expect(f.resolveCalls).toHaveLength(0);
      // A evidência da trava NÃO é trocada pela do registro de outra operação.
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '4' });
    });

    it('mesma chave em outro identificador: não sai', () => {
      const f = fakeBridge({ ledger: [{ ...ledgerItem(4, DROPPED), id: 'r-novo', request_id: 'r-novo' }] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.resolveCalls).toHaveLength(0);
    });

    it('excepcional que SUMIU do livro, sem pedido de resolução marcado: ausência não confirma nada, a trava fica', () => {
      const f = fakeBridge({ ledger: [], known: true });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/só o gerente libera/);
      expect(f.resolveCalls).toHaveLength(0);
      expect(getReviewHoldByKey(KEY)).not.toBeNull();
    });

    it.each([
      ['o livro não conhece mais a operação (known false)', { known: false }, {}],
      ['a ponte não tem known()', {}, { known: false }],
      ['known() lança', { known: () => { throw new Error('x'); } }, {}],
    ])('excepcional ausente com o pedido marcado, mas %s: a trava fica', (_name, init, methods) => {
      fakeBridge({ ledger: [], ...(init as Partial<Fake>) }, methods);
      setReviewHold({ ...holdBase, evidence: { ...evidenceOf(ledgerItem(4, DROPPED)), [STONE_RESOLUTION_MARK]: `${ID}@4` } });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/não confirma que esta pendência foi encerrada/);
    });

    it('excepcional ausente com pedido marcado para OUTRA versão: a trava fica', () => {
      fakeBridge({ ledger: [], known: true });
      setReviewHold({ ...holdBase, evidence: { ...evidenceOf(ledgerItem(4, DROPPED)), [STONE_RESOLUTION_MARK]: `${ID}@3` } });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
    });

    it('excepcional ausente, pedido marcado para a versão conferida e o livro ainda conhece a operação: sai (só com o gerente)', () => {
      const f = fakeBridge({ ledger: [], known: true });
      setReviewHold({ ...holdBase, evidence: { ...evidenceOf(ledgerItem(4, DROPPED)), [STONE_RESOLUTION_MARK]: `${ID}@4` } });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true })).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(3) })).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(true);
      expect(f.knownCalls).toEqual([`${ID}|${KEY}`]);
      expect(f.resolveCalls).toHaveLength(0);
      expect(getReviewHoldByKey(KEY)).toBeNull();
    });
  });

  describe('resolução nativa: pedido marcado antes, só a versão conferida', () => {
    it('o pedido fica gravado na trava ANTES de a ponte resolver; resolveu: a trava sai', () => {
      const f = fakeBridge({ ledger: [ledgerItem(4, DROPPED)] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(true);
      expect(f.resolveCalls).toEqual([`${ID}@4`]);
      expect(f.markAtResolve).toBe(`${ID}@4`);
      expect(getReviewHoldByKey(KEY)).toBeNull();
    });

    it('a ponte recusa (false): a trava fica e o pedido NÃO fica marcado (nada foi resolvido)', () => {
      const f = fakeBridge({ ledger: [ledgerItem(4, DROPPED)], resolve: () => false });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.markAtResolve).toBe(`${ID}@4`);
      expect(getReviewHoldByKey(KEY)?.evidence?.[STONE_RESOLUTION_MARK]).toBeUndefined();
      // E a recusa não vira "resolução confirmada" se o registro sumir depois.
      f.ledger = [];
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
    });

    it('a ponte lança no meio (desfecho desconhecido): a trava fica; se o livro mostra que resolveu, a próxima tentativa sai', () => {
      const f = fakeBridge({ ledger: [ledgerItem(4, DROPPED)], resolve: () => { throw new Error('caiu'); } });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(getReviewHoldByKey(KEY)?.evidence?.[STONE_RESOLUTION_MARK]).toBe(`${ID}@4`);
      // O registro continua no livro: nova tentativa pede a resolução de novo (não confia na marca).
      f.resolve = () => true;
      f.ledger = [ledgerItem(4, DROPPED)];
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4), dryRun: true })).toBe(true);
      expect(f.resolveCalls).toHaveLength(1);
      // O registro saiu do livro (a resolução tinha sido gravada) e a operação é conhecida: confirmação explícita.
      f.ledger = [];
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(true);
    });

    it('ponte sem resolve(): a excepcional fica', () => {
      fakeBridge({ ledger: [ledgerItem(4, DROPPED)] }, { resolve: false });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/atualize o aplicativo/);
    });

    it('dryRun só pergunta: não resolve, não marca, não remove; mas a recusa por versão atualiza a evidência', () => {
      const f = fakeBridge({ ledger: [ledgerItem(4, DROPPED)] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4), dryRun: true })).toBe(true);
      expect(f.resolveCalls).toHaveLength(0);
      expect(getReviewHoldByKey(KEY)?.evidence?.[STONE_RESOLUTION_MARK]).toBeUndefined();
      f.ledger = [ledgerItem(5, DROPPED)];
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4), dryRun: true })).toBe(false);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '5' });
    });

    it('prepareOnly resolve de verdade e mantém a trava; a saída seguinte, com as mesmas opções, é confirmada pelo livro', () => {
      const f = fakeBridge({ ledger: [ledgerItem(4, DROPPED)] });
      f.resolve = () => { f.ledger = []; return true; }; // a ponte encerra: o registro sai de unresolved() e continua conhecido
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      const release = { authorized: true, examined: ex(4) };
      expect(clearReviewHold(ORDER, KEY, { ...release, prepareOnly: true })).toBe(true);
      expect(f.resolveCalls).toEqual([`${ID}@4`]);
      expect(getReviewHoldByKey(KEY)?.evidence?.[STONE_RESOLUTION_MARK]).toBe(`${ID}@4`);
      expect(clearReviewHold(ORDER, KEY)).toBe(false); // sem o gerente continua presa
      expect(clearReviewHold(ORDER, KEY, release)).toBe(true);
      expect(f.resolveCalls).toHaveLength(1);
      expect(getReviewHoldByKey(KEY)).toBeNull();
    });

    it('prepareOnly recusado (livro mudou): nada é resolvido', () => {
      const f = fakeBridge({ ledger: [ledgerItem(5, DROPPED)] });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4), prepareOnly: true })).toBe(false);
      expect(f.resolveCalls).toHaveLength(0);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Ações da loja que tiram trava
// ---------------------------------------------------------------------------------------------------------------------

const st = () => useTcheStore.getState();
const MANAGER = { managerPin: '9999', reason: 'Maquininha aprovou, conferido no comprovante' };
const RECEIPT = { nsu: '004512', authorization_code: 'a1b2c3', card_brand: 'VISA' };

function openTable(): string {
  expect(st().login('1111').ok).toBe(true);
  const r = st().openTable(st().tables.find((t) => t.number === 1)!.id, 2, null);
  if (!r.ok) throw new Error(r.error);
  const p = st().products.find((x) => x.code === '101')!;
  const t = st().addToTray({
    order_id: r.data.id, product_id: p.id, half_product_ids: [], quantity: 1, unit_price: p.price, modifiers: [], modifiers_unit_price: 0,
    meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null, quick_tags: [], free_notes: '', sector: p.sector,
  });
  if (!t.ok) throw new Error(t.error);
  st().dispatchTray(r.data.id);
  expect(st().startCheckout(r.data.id).ok).toBe(true);
  return r.data.id;
}

describe('registro pelo comprovante (confirmReviewedCharge) com pendência nativa da Stone', () => {
  let orderId = '';
  const approvedPayments = () => st().payments.filter((p) => p.order_id === orderId && p.status === 'APPROVED');
  const nativeHold = (it: Record<string, unknown>) => setReviewHold({
    order_id: orderId, amount: st().orders.find((o) => o.id === orderId)!.remaining_balance, reason: 'x', code: 'STONE_RECOVERED_CONFLICT', method: 'CREDIT',
    acquirer: 'STONE', terminal_id: null, terminal_serial: 'STONE-01', idempotency_key: KEY, evidence: evidenceOf(it),
  });
  beforeEach(() => { st().resetDemo(); orderId = openTable(); });
  afterEach(() => purgeReviewHolds(orderId));

  it('excepcional: a ponte resolve a versão conferida ANTES de o pagamento ser registrado, e a trava sai', () => {
    const f = fakeBridge({ ledger: [ledgerItem(4, DROPPED)] });
    let paymentsAtResolve = -1;
    f.resolve = () => { paymentsAtResolve = approvedPayments().length; f.ledger = []; return true; };
    nativeHold(ledgerItem(4, DROPPED));
    const r = st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER);
    expect(r.ok).toBe(true);
    expect(f.resolveCalls).toEqual([`${ID}@4`]);
    expect(paymentsAtResolve).toBe(0);
    expect(approvedPayments()).toHaveLength(1);
    expect(getReviewHoldByKey(KEY)).toBeNull();
    expect(r.ok && r.data.reviewHoldKept).toBeUndefined();
  });

  it.each([
    ['sem a versão conferida', undefined, [ledgerItem(4, DROPPED)]],
    ['com a versão conferida antiga (o livro foi para a 5)', ex(4), [ledgerItem(5, DROPPED)]],
  ])('%s: NADA é registrado, a ponte não é chamada e a trava fica', (_name, examined, ledger) => {
    const f = fakeBridge({ ledger });
    nativeHold(ledgerItem(4, DROPPED));
    const r = st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined }, MANAGER);
    expect(r.ok).toBe(false);
    expect(approvedPayments()).toHaveLength(0);
    expect(f.resolveCalls).toHaveLength(0);
    expect(getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('a ponte recusa a resolução: nada é registrado', () => {
    fakeBridge({ ledger: [ledgerItem(4, DROPPED)], resolve: () => false });
    nativeHold(ledgerItem(4, DROPPED));
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER).ok).toBe(false);
    expect(approvedPayments()).toHaveLength(0);
  });

  it('ponte ausente com pendência nativa comum: nada é registrado', () => {
    nativeHold(ledgerItem(4));
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER).ok).toBe(false);
    expect(approvedPayments()).toHaveLength(0);
    expect(getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('PIN errado: a ponte não é chamada', () => {
    const f = fakeBridge({ ledger: [ledgerItem(4, DROPPED)] });
    nativeHold(ledgerItem(4, DROPPED));
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, { ...MANAGER, managerPin: '0000' }).ok).toBe(false);
    expect(f.resolveCalls).toHaveLength(0);
  });

  it('o livro muda entre a preparação e a saída: o pagamento fica registrado e a ação avisa que a trava continua', () => {
    const f = fakeBridge({ ledger: [ledgerItem(4)] });
    nativeHold(ledgerItem(4));
    let reads = 0;
    (g.window!.StoneBridge as Record<string, unknown>).unresolved = () => JSON.stringify(++reads === 1 ? [ledgerItem(4)] : [ledgerItem(5)]);
    const r = st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER);
    expect(r.ok && r.data.reviewHoldKept).toBe(true);
    expect(approvedPayments()).toHaveLength(1);
    expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '5' });
    expect(f.resolveCalls).toHaveLength(0);
  });

  it('trava Stone sem nada nativo (Stone Connect, demonstração) continua registrando sem a ponte e sem versão', () => {
    setReviewHold({ order_id: orderId, amount: st().orders.find((o) => o.id === orderId)!.remaining_balance, reason: 'x', code: 'WRAPPER_EXCEPTION', method: 'CREDIT', acquirer: 'STONE', terminal_id: null, terminal_serial: 'STONE-01', idempotency_key: KEY });
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY }, MANAGER).ok).toBe(true);
    expect(getReviewHoldByKey(KEY)).toBeNull();
  });
});

describe('estorno confirmado (confirmClaimRefunded / resolveRefundedClaimHold) com pendência nativa da Stone', () => {
  let orderId = '';
  const refundHold = (it: Record<string, unknown>) => setReviewHold({
    order_id: orderId, amount: 10, reason: 'x', code: 'CLAIM_RELEASED', method: 'CREDIT', acquirer: 'STONE', terminal_id: null, terminal_serial: 'STONE-01',
    idempotency_key: KEY, evidence: evidenceOf(it),
  });
  const AUTH = { managerPin: '9999', reason: 'Estornado na maquininha Stone' };
  beforeEach(() => { st().resetDemo(); orderId = openTable(); });
  afterEach(() => purgeReviewHolds(orderId));

  it('excepcional, versão conferida igual: resolve na ponte e a trava sai', async () => {
    const f = fakeBridge({ ledger: [ledgerItem(4, DROPPED)] });
    f.resolve = () => { f.ledger = []; return true; };
    const hold = refundHold(ledgerItem(4, DROPPED));
    const r = await confirmClaimRefunded(hold, AUTH);
    expect(r.ok).toBe(true);
    expect(f.resolveCalls).toEqual([`${ID}@4`]);
    expect(getReviewHoldByKey(KEY)).toBeNull();
  });

  it('o livro foi para a 5 depois de a tela mostrar a 4: nada é registrado, a trava fica na 5', async () => {
    const f = fakeBridge({ ledger: [ledgerItem(5, DROPPED)] });
    const hold = refundHold(ledgerItem(4, DROPPED));
    const logs = st().auditLogs.length;
    const r = await confirmClaimRefunded(hold, AUTH);
    expect(r.ok).toBe(false);
    expect(st().auditLogs.length).toBe(logs);
    expect(f.resolveCalls).toHaveLength(0);
    expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '5' });
  });

  it('chamada direta da loja sem a versão conferida: recusada antes do registro', () => {
    fakeBridge({ ledger: [ledgerItem(4, DROPPED)] });
    refundHold(ledgerItem(4, DROPPED));
    const logs = st().auditLogs.length;
    expect(st().resolveRefundedClaimHold(orderId, AUTH, KEY).ok).toBe(false);
    expect(st().auditLogs.length).toBe(logs);
    expect(getReviewHoldByKey(KEY)).not.toBeNull();
  });
});

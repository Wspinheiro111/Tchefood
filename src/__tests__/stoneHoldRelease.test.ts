/**
 * Política única de saída da trava de conferência da Stone (auditoria #75, rodadas 11 e 12): P0-75-34, P1-75-36,
 * P1-75-37, P0-75-38 e P2-75-09. Três camadas:
 *  1. matriz completa sobre a função pura `decideStoneHoldRelease` (trava x leitura do livro x registro na lista x
 *     resposta de status() x autorização x versão conferida x ponte com settle/status), conferida contra um oráculo
 *     escrito de outro jeito e contra os invariantes de segurança;
 *  2. a guarda real, por `clearReviewHold` (o que as telas e a loja chamam), com um livro nativo simulado que guarda
 *     estado (stoneFakeLedger.ts): encerramento por identidade e versão, confirmação explícita, retorno tardio da Stone
 *     em cada instante e falha de gravação;
 *  3. as ações da loja que tiram trava (registro pelo comprovante e estorno confirmado).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A gravação do estado no aparelho (awaitPersisted): neste ambiente não há IndexedDB e o adaptador guarda na memória.
// `persisted.ok = false` faz a gravação contar como NÃO feita (só na memória), como no aparelho sem espaço.
const persisted = vi.hoisted(() => ({ ok: true }));
vi.mock('../lib/idbStorage', async (orig) => ({ ...(await orig<typeof import('../lib/idbStorage')>()), storedOnlyInMemory: () => !persisted.ok }));
import {
  decideStoneHoldRelease,
  isStoneLedgerItem,
  isStoneLedgerList,
  isStoneLedgerStatus,
  stoneResolutionConfirmed,
  type StoneLedgerItem,
  type StoneLedgerRead,
  type StoneLedgerStatus,
  type StoneReleaseInput,
  type StoneVersion,
} from '../lib/payments/stoneHoldRelease';
import { clearReviewHold, getReviewHold, getReviewHoldByKey, purgeReviewHolds, setReviewHold } from '../lib/payments/reviewHolds';
import { stoneEvidence, stoneRefusalMessage, stoneRefusedByNewReturn, type StoneUnresolvedItem } from '../lib/payments/drivers';
import { confirmClaimRefunded } from '../lib/payments/claimFlow';
import { useTcheStore } from '../store/useTcheStore';
import { FakeStoneLedger, type FakeEntry } from './stoneFakeLedger';

const g = globalThis as unknown as { window?: Record<string, unknown> };
afterEach(() => { delete g.window; });

// ---------------------------------------------------------------------------------------------------------------------
// 1. Matriz da política pura
// ---------------------------------------------------------------------------------------------------------------------

const ID = 'r9';
const KEY = 'KD';
const REV = 4;

type HoldKind = 'bare' | 'cloud' | 'key_only' | 'versioned' | 'versioned_flagged' | 'flagged_unversioned';
type ItemKind = 'absent' | 'same' | 'newer' | 'other_key' | 'other_id_same_key' | 'duplicate';
type ReadKind = 'no_bridge' | 'error' | 'ok';
type ExaminedKind = 'none' | 'equal' | 'stale';
type StatusKind = 'null' | 'not_found' | 'started' | 'acked_next' | 'acked_resolved' | 'acked_resolved_undurable' | 'acked_later' | 'other_key' | 'other_id' | 'pending_unlisted';

interface Case {
  hold: HoldKind;
  read: ReadKind;
  item: ItemKind;
  itemExceptional: boolean;
  status: StatusKind;
  authorized: boolean;
  examined: ExaminedKind;
  canSettle: boolean;
}

function buildHold(c: Case): StoneReleaseInput['hold'] {
  switch (c.hold) {
    case 'bare': return {};
    case 'cloud': return { idempotency_key: KEY, evidence: { atk: '1' } };
    case 'key_only': return { idempotency_key: KEY, evidence: {} };
    case 'versioned': return { idempotency_key: KEY, evidence: { ledger_id: ID, ledger_rev: String(REV) } };
    case 'versioned_flagged': return { idempotency_key: KEY, evidence: { ledger_id: ID, ledger_rev: String(REV), conflitos_descartados: '2' } };
    case 'flagged_unversioned': return { idempotency_key: KEY, evidence: { impressoes_saturadas: 'true' } };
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

function buildStatus(kind: StatusKind): StoneLedgerStatus | null {
  const s = (over: Partial<StoneLedgerStatus>): StoneLedgerStatus => ({ found: true, id: ID, idempotency_key: KEY, state: 'delivered', rev: REV + 1, resolved_rev: 0, durable: true, ...over });
  switch (kind) {
    case 'null': return null;
    case 'not_found': return { found: false };
    case 'started': return s({ state: 'started', rev: 1 });
    case 'acked_next': return s({}); // saiu da lista pelo ack da versão conferida; ninguém encerrou
    case 'acked_resolved': return s({ resolved_rev: REV });
    case 'acked_resolved_undurable': return s({ resolved_rev: REV, durable: false });
    case 'acked_later': return s({ rev: REV + 3, resolved_rev: REV + 2 }); // chegou retorno depois e outra versão foi encerrada
    case 'other_key': return s({ idempotency_key: 'TROCADA', resolved_rev: REV });
    case 'other_id': return s({ id: 'r-novo', resolved_rev: REV });
    case 'pending_unlisted': return s({ state: 'conflict', rev: REV });
  }
}

function buildInput(c: Case, onStatus?: () => void): StoneReleaseInput {
  const items = c.read === 'ok' ? buildItems(c) : [];
  const examined: StoneVersion | null = c.examined === 'none' ? null : { ledger_id: ID, ledger_rev: String(c.examined === 'equal' ? REV : REV - 1) };
  return {
    hold: buildHold(c), authorized: c.authorized, examined, read: { status: c.read, items } as StoneLedgerRead, canSettle: c.canSettle,
    status: () => { onStatus?.(); return buildStatus(c.status); },
  };
}

/**
 * Oráculo: a mesma regra, escrita como lista de recusas em ordem (de propósito sem reaproveitar nada da implementação).
 * Devolve 'allow', 'settle' ou 'refuse'.
 */
function oracle(c: Case): 'allow' | 'settle' | 'refuse' {
  const holdHasKey = c.hold !== 'bare';
  const holdHasVersion = c.hold === 'versioned' || c.hold === 'versioned_flagged';
  const holdFlagged = c.hold === 'versioned_flagged' || c.hold === 'flagged_unversioned';
  if (c.read === 'no_bridge') return holdHasVersion || holdFlagged ? 'refuse' : 'allow';
  if (c.read === 'error') return 'refuse';
  // Registros da lista que tocam a trava: pelo identificador que ela mostra ou pela chave financeira.
  const listed: Array<{ id: string; key: string; rev: number }> =
    c.item === 'same' ? [{ id: ID, key: KEY, rev: REV }]
      : c.item === 'newer' ? [{ id: ID, key: KEY, rev: REV + 1 }]
        : c.item === 'other_key' ? [{ id: ID, key: 'TROCADA', rev: REV }]
          : c.item === 'other_id_same_key' ? [{ id: 'r-novo', key: KEY, rev: REV }]
            : c.item === 'duplicate' ? [{ id: ID, key: 'TROCADA', rev: REV }, { id: 'r-novo', key: KEY, rev: REV }]
              : [];
  const touching = listed.filter((e) => (holdHasVersion && e.id === ID) || (holdHasKey && e.key === KEY));
  if (touching.length > 1) return 'refuse';
  const e = touching[0];
  if (e) {
    if (e.key !== KEY) return 'refuse'; // mesmo identificador, outra operação
    if (!holdHasVersion) return 'refuse'; // a trava não mostra versão nenhuma do livro
    if (e.id !== ID) return 'refuse';
    if (e.rev !== REV) return 'refuse';
    if (c.examined === 'stale') return 'refuse';
    if ((holdFlagged || c.itemExceptional) && !c.authorized) return 'refuse';
    if (c.authorized && c.examined !== 'equal') return 'refuse';
    return c.canSettle ? 'settle' : 'refuse';
  }
  // Nada na lista. Trava sem chave e sem identificador: não há o que perguntar ao livro.
  if (!holdHasKey) return 'allow';
  switch (c.status) {
    case 'null': return 'refuse';
    case 'not_found': return holdHasVersion || holdFlagged ? 'refuse' : 'allow';
    case 'other_key': return 'refuse';
    case 'other_id': return 'refuse'; // com identificador: outra operação; sem: a trava não mostra a versão
    case 'started': return 'refuse';
    case 'pending_unlisted': return 'refuse';
    default: break;
  }
  // O livro conhece a operação e ela saiu da lista pelo ack.
  if (!holdHasVersion) return 'refuse';
  if (c.status === 'acked_later') return 'refuse';
  if (c.examined === 'stale') return 'refuse';
  if (holdFlagged && !c.authorized) return 'refuse';
  if (c.authorized && c.examined !== 'equal') return 'refuse';
  if (c.status === 'acked_resolved') return 'allow';
  return c.canSettle ? 'settle' : 'refuse';
}

const HOLDS: HoldKind[] = ['bare', 'cloud', 'key_only', 'versioned', 'versioned_flagged', 'flagged_unversioned'];
const READS: ReadKind[] = ['no_bridge', 'error', 'ok'];
const ITEMS: ItemKind[] = ['absent', 'same', 'newer', 'other_key', 'other_id_same_key', 'duplicate'];
const EXAMINED: ExaminedKind[] = ['none', 'equal', 'stale'];
const STATUSES: StatusKind[] = ['null', 'not_found', 'started', 'acked_next', 'acked_resolved', 'acked_resolved_undurable', 'acked_later', 'other_key', 'other_id', 'pending_unlisted'];
const BOOL = [false, true];

function allCases(): Case[] {
  const out: Case[] = [];
  for (const hold of HOLDS) for (const read of READS) for (const item of read === 'ok' ? ITEMS : (['absent'] as ItemKind[]))
    for (const itemExceptional of item === 'absent' ? [false] : BOOL) for (const status of read === 'ok' ? STATUSES : (['null'] as StatusKind[]))
      for (const authorized of BOOL) for (const examined of EXAMINED) for (const canSettle of BOOL) {
        out.push({ hold, read, item, itemExceptional, status, authorized, examined, canSettle });
      }
  return out;
}

const label = (c: Case) => `${c.hold} | livro ${c.read}/${c.item}${c.itemExceptional ? '+excepcional' : ''} | status ${c.status} | ${c.authorized ? 'gerente' : 'sem gerente'} | conferida ${c.examined} | settle ${c.canSettle}`;

describe('política única: matriz completa de combinações', () => {
  const cases = allCases();

  it('a matriz cobre todas as dimensões', () => {
    expect(cases.length).toBe(6 * (2 + (1 + 5 * 2) * 10) * 2 * 3 * 2);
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
  const versioned = (c: Case) => c.hold === 'versioned' || c.hold === 'versioned_flagged';
  const holdFlagged = (c: Case) => c.hold === 'versioned_flagged' || c.hold === 'flagged_unversioned';
  const holdNative = (c: Case) => versioned(c) || holdFlagged(c);
  /** Algum registro da lista toca a trava (pelo identificador que ela mostra ou pela chave). */
  const listedTouches = (c: Case) => c.read === 'ok' && c.hold !== 'bare' && (['same', 'newer', 'other_id_same_key', 'duplicate'].includes(c.item) || (c.item === 'other_key' && versioned(c)));
  const every = (name: string, applies: (c: Case) => boolean, holds: (c: Case, v: ReturnType<typeof verdict>) => boolean) =>
    it(name, () => {
      const subset = cases.filter(applies);
      expect(subset.length).toBeGreaterThan(0);
      expect(subset.filter((c) => !holds(c, verdict(c))).map(label)).toEqual([]);
    });

  every('DISPONIBILIDADE (P1-75-36): trava com evidência nativa nunca sai sem o livro lido (ponte ausente ou ilegível)',
    (c) => holdNative(c) && c.read !== 'ok', (_c, v) => v.verdict === 'refuse');
  every('DISPONIBILIDADE: Stone Connect pela nuvem (sem nada nativo) sai sem a ponte, e com a ponte quando o livro diz que não conhece a operação',
    (c) => (c.hold === 'cloud' || c.hold === 'key_only') && (c.read === 'no_bridge' || (c.read === 'ok' && !listedTouches(c) && c.status === 'not_found')),
    (_c, v) => v.verdict === 'allow' && v.reason === 'not_native');
  every('DISPONIBILIDADE: ponte presente com livro ilegível segura até a trava sem evidência nativa (não dá para saber)',
    (c) => c.read === 'error', (_c, v) => v.verdict === 'refuse' && v.reason === 'ledger_unreadable');
  every('IDENTIDADE (P1-75-37): mesmo identificador com outra chave financeira nunca sai, na lista ou no status',
    (c) => c.read === 'ok' && versioned(c) && (c.item === 'other_key' || (c.item === 'absent' && c.status === 'other_key')), (_c, v) => v.verdict === 'refuse' && v.reason === 'identity_mismatch');
  every('IDENTIDADE: mesma chave em outro identificador, ou dois registros para a trava, nunca sai',
    (c) => c.read === 'ok' && versioned(c) && (c.item === 'other_id_same_key' || c.item === 'duplicate' || (c.item === 'absent' && c.status === 'other_id')), (_c, v) => v.verdict === 'refuse' && v.reason === 'identity_mismatch');
  every('REVISÃO (P0-75-34): livro numa versão que a trava não mostra nunca sai, COM OU SEM opções na chamada',
    (c) => c.read === 'ok' && c.hold !== 'bare' && (c.item === 'newer' || (c.item === 'absent' && c.status === 'acked_later')), (_c, v) => v.verdict === 'refuse');
  every('REVISÃO (P0-75-34): trava sem versão com registro no livro (lista ou status) nunca sai nem encerra',
    (c) => c.read === 'ok' && !versioned(c) && c.hold !== 'bare' && (listedTouches(c) || !['not_found'].includes(c.status)),
    (_c, v) => v.verdict === 'refuse');
  every('REVISÃO: versão conferida diferente da atual nunca vale quando o livro conhece a operação',
    (c) => c.examined === 'stale' && c.read === 'ok' && c.hold !== 'bare' && (listedTouches(c) || c.status !== 'not_found'), (_c, v) => v.verdict === 'refuse');
  every('AUTORIZAÇÃO (P1-75-36): pendência excepcional nunca sai nem encerra sem o gerente',
    (c) => !c.authorized && (holdFlagged(c) || (c.itemExceptional && listedTouches(c))), (_c, v) => v.verdict === 'refuse');
  every('AUTORIZAÇÃO: com o gerente, sem a versão conferida igual à do livro nada sai nem encerra quando o livro conhece a operação',
    (c) => c.authorized && c.examined !== 'equal' && c.read === 'ok' && c.hold !== 'bare' && (listedTouches(c) || c.status !== 'not_found'), (_c, v) => v.verdict === 'refuse');
  every('ENCERRAMENTO (P0-75-38): todo pedido de encerramento é da operação da trava, na versão que a trava mostra, e diz se foi o gerente',
    (c) => verdict(c).verdict === 'settle',
    (c, v) => v.verdict === 'settle' && v.id === ID && v.rev === String(REV) && v.manager === c.authorized && c.canSettle && versioned(c) && c.read === 'ok' && c.examined !== 'stale');
  every('ENCERRAMENTO (P0-75-38): pendência AINDA NA LISTA nunca sai direto; só pelo encerramento nativo',
    (c) => listedTouches(c), (_c, v) => v.verdict !== 'allow');
  every('CONFIRMAÇÃO (P1-75-37): operação conhecida do livro só sai com a confirmação explícita daquela versão (encerrada, nada depois, gravada)',
    (c) => verdict(c).verdict === 'allow' && verdict(c).reason === 'resolution_confirmed',
    (c) => c.read === 'ok' && versioned(c) && !listedTouches(c) && c.status === 'acked_resolved');
  every('CONFIRMAÇÃO (P1-75-37): ausência da lista com o livro conhecendo a operação SEM encerramento confirmado nunca libera',
    (c) => c.read === 'ok' && c.hold !== 'bare' && !listedTouches(c) && !['not_found', 'acked_resolved'].includes(c.status), (_c, v) => v.verdict !== 'allow');
  every('CONFIRMAÇÃO: encerramento não gravado (durable falso) não libera; pede o encerramento de novo',
    (c) => c.read === 'ok' && versioned(c) && !listedTouches(c) && c.status === 'acked_resolved_undurable', (_c, v) => v.verdict !== 'allow');
  every('CONFIRMAÇÃO: trava com evidência nativa cuja operação o livro não conhece mais nunca sai',
    (c) => c.read === 'ok' && holdNative(c) && !listedTouches(c) && c.status === 'not_found', (_c, v) => v.verdict === 'refuse' && v.reason === 'resolution_unconfirmed');
  every('COBRANÇA ABERTA: operação que a Stone ainda não devolveu ("started") nunca sai nem encerra',
    (c) => c.read === 'ok' && c.hold !== 'bare' && !listedTouches(c) && c.status === 'started', (_c, v) => v.verdict === 'refuse' && (v.reason === 'native_open' || v.reason === 'identity_mismatch'));
  every('VIDA: pendência comum na lista, trava na versão do livro, sem gerente: encerra na maquininha e sai',
    (c) => c.hold === 'versioned' && c.read === 'ok' && c.item === 'same' && !c.itemExceptional && !c.authorized && c.examined !== 'stale' && c.canSettle, (_c, v) => v.verdict === 'settle');
  every('VIDA: pendência que a recuperação já tirou da lista (ack da versão da trava): encerra essa versão',
    (c) => c.hold === 'versioned' && c.read === 'ok' && c.item === 'absent' && c.status === 'acked_next' && c.canSettle && (c.examined === 'equal' || (c.examined === 'none' && !c.authorized)), (_c, v) => v.verdict === 'settle');
  every('VIDA: encerramento já confirmado pelo livro: sai sem pedir de novo, mesmo em aplicativo sem settle()',
    (c) => c.hold === 'versioned' && c.read === 'ok' && c.item === 'absent' && c.status === 'acked_resolved' && (c.examined === 'equal' || (c.examined === 'none' && !c.authorized)), (_c, v) => v.verdict === 'allow');

  it('status() não é consultado quando a pendência está na lista, nem sem ponte, nem com o livro ilegível', () => {
    const asked: string[] = [];
    for (const c of cases) {
      if (!(listedTouches(c) || c.read !== 'ok' || c.hold === 'bare')) continue;
      decideStoneHoldRelease(buildInput(c, () => asked.push(label(c))));
    }
    expect(asked).toEqual([]);
  });

  it('recusa por versão devolve o registro atual (a trava passa a mostrar a versão nova)', () => {
    const base: Case = { hold: 'versioned', read: 'ok', item: 'newer', itemExceptional: false, status: 'null', authorized: false, examined: 'none', canSettle: true };
    expect(decideStoneHoldRelease(buildInput(base))).toMatchObject({ verdict: 'refuse', reason: 'hold_outdated', current: { id: ID, rev: REV + 1 } });
    // Trava só com a chave e o livro já deu o ack: a trava recebe a versão que o ack encerrou (a atual menos um).
    expect(decideStoneHoldRelease(buildInput({ ...base, hold: 'key_only', item: 'absent', status: 'acked_next' }))).toMatchObject({ verdict: 'refuse', reason: 'hold_outdated', current: { id: ID, rev: REV } });
  });
});

describe('P1-75-37: resposta de status() só vale bem formada, e a confirmação é pela identidade e pela versão', () => {
  const ok = { found: true, id: ID, idempotency_key: KEY, state: 'delivered', rev: 5, resolved_rev: 4, durable: true };
  it.each([
    ['bem formada', ok, true],
    ['operação desconhecida', { found: false }, true],
    ['chave vazia (retorno sem dono)', { ...ok, idempotency_key: '' }, true],
    ['sem found', { id: ID }, false],
    ['found em texto', { ...ok, found: 'true' }, false],
    ['sem identificador', { ...ok, id: '' }, false],
    ['sem chave', { ...ok, idempotency_key: undefined }, false],
    ['estado desconhecido', { ...ok, state: 'acked' }, false],
    ['versão em texto', { ...ok, rev: '5' }, false],
    ['versão zero', { ...ok, rev: 0 }, false],
    ['versão encerrada negativa', { ...ok, resolved_rev: -1 }, false],
    ['versão encerrada ausente', { ...ok, resolved_rev: undefined }, false],
    ['durable ausente', { ...ok, durable: undefined }, false],
    ['durable em texto', { ...ok, durable: 'true' }, false],
    ['lista', [], false],
    ['nulo', null, false],
  ])('%s', (_name, value, expected) => {
    expect(isStoneLedgerStatus(value)).toBe(expected);
  });

  it.each([
    ['tudo certo', ok, true],
    ['outra versão encerrada', { ...ok, resolved_rev: 3 }, false],
    ['nenhuma versão encerrada (só o ack)', { ...ok, resolved_rev: 0 }, false],
    ['chegou retorno depois (versão atual além da seguinte)', { ...ok, rev: 6 }, false],
    ['voltou a ser pendência', { ...ok, state: 'conflict' }, false],
    ['cobrança aberta', { ...ok, state: 'started' }, false],
    ['não gravado', { ...ok, durable: false }, false],
    ['outro identificador', { ...ok, id: 'r-novo' }, false],
    ['outra chave', { ...ok, idempotency_key: 'TROCADA' }, false],
    ['desconhecida', { found: false }, false],
    ['sem resposta', null, false],
  ])('confirmação: %s', (_name, value, expected) => {
    expect(stoneResolutionConfirmed(value as StoneLedgerStatus | null, ID, KEY, '4')).toBe(expected);
  });
  it('confirmação: versão pedida malformada nunca confirma', () => {
    expect(stoneResolutionConfirmed(ok, ID, KEY, '')).toBe(false);
    expect(stoneResolutionConfirmed(ok, ID, KEY, '04')).toBe(false);
    expect(stoneResolutionConfirmed({ ...ok, state: 'lost_acked' }, ID, KEY, '4')).toBe(true);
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
// 2. A guarda real, por clearReviewHold, contra o livro simulado
// ---------------------------------------------------------------------------------------------------------------------

const ORDER = 'o-r12';
const holdBase = { order_id: ORDER, amount: 1, reason: 'x', code: 'STONE_RECOVERED_CONFLICT', method: 'CREDIT' as const, acquirer: 'STONE' as const, terminal_id: null, terminal_serial: null, idempotency_key: KEY, item_ids: [] };
const ledgerItem = (rev: number, extra: Record<string, unknown> = {}) => ({ id: ID, request_id: ID, state: 'conflict', rev, idempotency_key: KEY, ...extra });
const evidenceOf = (it: Record<string, unknown>) => stoneEvidence(it as unknown as Partial<StoneUnresolvedItem>);
const ex = (rev: number): StoneVersion => ({ ledger_id: ID, ledger_rev: String(rev) });
const DROPPED = { conflicts_dropped: 3 };

/** Livro simulado com a pendência da trava (conflito na versão 4, salvo o que `entry` trocar), instalado em window.StoneBridge. */
function book(entry: Partial<FakeEntry> = {}, without: Array<'settle' | 'status' | 'ack'> = []): FakeStoneLedger {
  const f = new FakeStoneLedger();
  f.put({ id: ID, key: KEY, state: 'conflict', rev: REV, ...entry });
  g.window = { StoneBridge: f.bridge(without) };
  return f;
}
const settled = (f: FakeStoneLedger) => f.settleCalls.map((c) => c.split(':').slice(0, 2).join(':'));

describe('guarda da trava Stone por clearReviewHold', () => {
  afterEach(() => purgeReviewHolds(ORDER));

  describe('P0-75-38 / P1-75-37: a trava só sai depois de o livro ENCERRAR e CONFIRMAR a versão conferida', () => {
    it('pendência comum, chamada genérica: encerra por identificador + chave + versão (sem gerente), confirma e a trava sai', () => {
      const f = book();
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(true);
      expect(settled(f)).toEqual([`${ID}|${KEY}@4:caixa`]);
      expect(f.settleCalls[0]).toMatch(/Trava STONE_RECOVERED_CONFLICT da comanda o-r12 liberada no caixa, versão 4$/);
      expect(f.get(ID)).toMatchObject({ state: 'delivered', rev: 5, resolvedRev: 4 });
      expect(getReviewHoldByKey(KEY)).toBeNull();
    });

    it('pendência excepcional com o gerente: o encerramento vai marcado como do gerente', () => {
      const f = book({ dropped: 3 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(true);
      expect(settled(f)).toEqual([`${ID}|${KEY}@4:gerente`]);
      expect(f.settleCalls[0]).toMatch(/liberada no caixa pelo gerente, versão 4$/);
    });

    it('a Stone devolve outro retorno NO INSTANTE do encerramento: o livro recusa, a trava fica e passa a mostrar a versão nova', () => {
      const f = book();
      f.beforeSettle = () => f.lateReturn(ID);
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY, { prepareOnly: true })).toBe(false);
      expect(stoneRefusedByNewReturn()).toBe(true);
      expect(f.get(ID)).toMatchObject({ state: 'conflict', rev: 5, resolvedRev: 0 });
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '5' });
    });

    it('a Stone devolve outro retorno LOGO DEPOIS do encerramento (antes da confirmação): a confirmação falha e a trava fica', () => {
      const f = book();
      f.afterSettle = () => f.lateReturn(ID);
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY, { prepareOnly: true })).toBe(false);
      expect(f.settleCalls).toHaveLength(1);
      expect(stoneRefusedByNewReturn()).toBe(true);
      // O retorno novo virou a versão 6 (4 conferida, 5 do encerramento, 6 do retorno): é essa que a trava mostra agora.
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '6' });
    });

    it('retorno da Stone ENTRE o encerramento (prepareOnly) e a saída final: a saída é recusada e a trava mostra a versão nova', () => {
      const f = book();
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY, { examined: ex(4), prepareOnly: true })).toBe(true);
      expect(getReviewHoldByKey(KEY)).not.toBeNull(); // prepareOnly: a trava fica
      f.lateReturn(ID); // a aprovação tardia chega enquanto o servidor responde
      expect(clearReviewHold(ORDER, KEY, { examined: ex(4) })).toBe(false);
      expect(stoneRefusedByNewReturn()).toBe(true);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '6' });
      expect(f.settleCalls).toHaveLength(1); // a versão nova NÃO é encerrada sozinha
    });

    it('sem retorno novo, a saída final depois do prepareOnly é confirmada pelo livro, sem encerrar de novo', () => {
      const f = book({ dropped: 3 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      const release = { authorized: true, examined: ex(4) };
      expect(clearReviewHold(ORDER, KEY, { ...release, prepareOnly: true })).toBe(true);
      expect(clearReviewHold(ORDER, KEY)).toBe(false); // excepcional: sem o gerente continua presa, mesmo encerrada
      expect(stoneRefusalMessage()).toMatch(/só o gerente libera/);
      expect(clearReviewHold(ORDER, KEY, release)).toBe(true);
      expect(f.settleCalls).toHaveLength(1);
      expect(getReviewHoldByKey(KEY)).toBeNull();
    });

    it('settle() responde true mas o livro NÃO confirma (ponte com defeito): a resposta sozinha não vale, a trava fica', () => {
      const f = book();
      f.settleLies = true;
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(f.settleCalls).toHaveLength(1);
      expect(getReviewHoldByKey(KEY)).not.toBeNull();
    });

    it('settle() lança depois de encerrar (desfecho desconhecido): vale o que o livro confirma', () => {
      const f = book();
      f.settleThrows = true;
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(true);
      expect(f.get(ID)).toMatchObject({ state: 'delivered', resolvedRev: 4 });
    });

    it('P2-75-09 falha de gravação no encerramento: o livro recusa, nada muda nele, a trava fica; gravando de novo, sai', () => {
      const f = book();
      f.saveFails = true;
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(f.get(ID)).toMatchObject({ state: 'conflict', rev: 4, resolvedRev: 0 });
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '4' });
      f.saveFails = false;
      expect(clearReviewHold(ORDER, KEY)).toBe(true);
    });

    it('status() responde encerrado mas NÃO gravado: não confirma; a trava fica', () => {
      const f = book({ state: 'delivered', rev: 5, ackRev: 4, resolvedRev: 4 });
      f.saveFails = true;
      f.unsaved = true;
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(f.settleCalls).toHaveLength(1); // pediu de novo; o livro não gravou
      expect(stoneRefusalMessage()).toMatch(/não confirma que esta pendência foi encerrada|mudou ou não foi confirmada/);
    });

    it.each([
      ['texto que não é JSON', 'lixo'],
      ['objeto sem found', '{}'],
      ['versão em texto', JSON.stringify({ found: true, id: ID, idempotency_key: KEY, state: 'delivered', rev: '5', resolved_rev: 4, durable: true })],
    ])('status() malformado (%s) depois de encerrar: não confirma, a trava fica', (_name, raw) => {
      const f = book();
      f.rawStatus = raw;
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(getReviewHoldByKey(KEY)).not.toBeNull();
    });

    it('status() que lança: não confirma, a trava fica', () => {
      const f = book();
      f.rawStatus = () => { throw new Error('ponte caiu'); };
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
    });

    it.each([['settle'], ['status']] as const)('aplicativo sem %s(): nada é encerrado e a trava fica', (method) => {
      const f = book({}, [method]);
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/atualize o aplicativo/);
      expect(f.settleCalls).toHaveLength(0);
    });

    it('dryRun só pergunta: nada é encerrado; a recusa por versão atualiza a evidência', () => {
      const f = book({ dropped: 3 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4), dryRun: true })).toBe(true);
      expect(f.settleCalls).toHaveLength(0);
      expect(f.get(ID)).toMatchObject({ state: 'conflict', rev: 4 });
      f.lateReturn(ID);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4), dryRun: true })).toBe(false);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '5' });
    });
  });

  describe('P1-75-37: operação conhecida do livro sem encerramento confirmado não libera', () => {
    it('a recuperação já deu o ack da versão da trava (saiu da lista): a saída ENCERRA essa versão antes; não confia na ausência', () => {
      const f = book();
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(f.ack(ID, '4')).toBe(true);
      expect(JSON.parse(f.unresolved())).toEqual([]);
      expect(clearReviewHold(ORDER, KEY)).toBe(true);
      expect(settled(f)).toEqual([`${ID}|${KEY}@4:caixa`]);
      expect(f.get(ID)).toMatchObject({ resolvedRev: 4 });
    });

    it('ack da versão 4, depois OUTRO retorno e ack da 6 (livro sem pendência): a trava da 4 não sai; passa a mostrar a 6', () => {
      const f = book();
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      f.ack(ID, '4');
      f.lateReturn(ID); // versão 6, conflito
      f.ack(ID, '6'); // outra tela gravou o desfecho da 6
      expect(JSON.parse(f.unresolved())).toEqual([]);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '6' });
      // Nova conferência, na versão 6: aí encerra.
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(6) })).toBe(true);
      expect(settled(f)).toEqual([`${ID}|${KEY}@6:gerente`]);
    });

    it('excepcional que SUMIU do livro (operação desconhecida): ausência não confirma nada, a trava fica', () => {
      const f = book();
      f.entries = [];
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/não confirma que esta pendência foi encerrada/);
      expect(f.settleCalls).toHaveLength(0);
      expect(getReviewHoldByKey(KEY)).not.toBeNull();
    });

    it('pendência comum com evidência nativa cuja operação o livro não conhece: também fica (antes saía)', () => {
      const f = book();
      f.entries = [];
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
    });

    it('cobrança que a Stone ainda não devolveu ("started"), trava criada sem versão (operador desistiu / ponte lançou): não sai', () => {
      const f = book({ state: 'started', rev: 1 });
      setReviewHold({ ...holdBase, code: 'WRAPPER_EXCEPTION', evidence: { ledger_id: ID } });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/ainda não devolveu o resultado/);
      expect(clearReviewHold(ORDER, KEY, { authorized: true })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
      // A Stone devolve (aprovação tardia): vira pendência na lista; a trava recebe a versão e só então pode ser conferida.
      f.lateReturn(ID);
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '2' });
    });

    it('a mesma cobrança aberta achada só pela chave (trava sem identificador): não sai', () => {
      book({ state: 'started', rev: 1 });
      setReviewHold({ ...holdBase, code: 'TIMEOUT', evidence: { atk: '' } });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/ainda não devolveu o resultado/);
    });

    it('mesmo identificador com outra chave financeira: não sai e nada é encerrado', () => {
      const f = book({ key: 'TROCADA', dropped: 3 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(stoneRefusalMessage()).toMatch(/não confere com esta trava/);
      expect(f.settleCalls).toHaveLength(0);
      // A evidência da trava NÃO é trocada pela do registro de outra operação.
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '4' });
    });

    it('mesma chave em outro identificador: não sai', () => {
      const f = book();
      f.entries = [];
      f.put({ id: 'r-novo', key: KEY, state: 'conflict', rev: 4, dropped: 3 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
    });

    it('o livro recusa o encerramento por identidade (chave trocada entre a leitura e o encerramento): a trava fica', () => {
      const f = book();
      f.beforeSettle = () => { f.get(ID)!.key = 'TROCADA'; };
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(f.get(ID)).toMatchObject({ state: 'conflict', resolvedRev: 0 });
    });
  });

  describe('P0-75-34: revisão conferida em toda chamada, com ou sem opções', () => {
    it('chamada genérica (sem opções), pendência comum: livro na 5 e trava na 4 => NÃO sai e passa a mostrar a 5', () => {
      const f = book({ rev: 5 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '5' });
    });

    it('chamada genérica sem chave (todas as travas da comanda) segue a mesma regra', () => {
      book({ rev: 5 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER)).toBe(false);
      expect(getReviewHold(ORDER)).not.toBeNull();
    });

    it('trava SEM ledger_rev (só a chave) com registro no livro: não sai; recebe a versão do livro e aí vale a regra normal', () => {
      const f = book({ rev: 5 });
      setReviewHold({ ...holdBase, evidence: { atk: '1' } });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true })).toBe(false); // trava agora na 5, mas sem versão conferida
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '5', atk: '1' });
      expect(f.settleCalls).toHaveLength(0);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(5) })).toBe(true);
    });

    it('trava só com a chave e o livro JÁ deu o ack (fora da lista): não sai na primeira; recebe a versão do ack e sai na segunda', () => {
      const f = book({ state: 'delivered', rev: 5, ackRev: 4 });
      setReviewHold({ ...holdBase, evidence: { atk: '1' } });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '4' });
      expect(clearReviewHold(ORDER, KEY)).toBe(true);
      expect(settled(f)).toEqual([`${ID}|${KEY}@4:caixa`]);
    });

    it('trava sem evidência nenhuma com registro excepcional no livro: não sai sem o gerente', () => {
      const f = book({ rev: 2, dropped: 3 });
      setReviewHold({ ...holdBase });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY)).toBe(false); // já na versão 2, mas excepcional
      expect(stoneRefusalMessage()).toMatch(/só o gerente libera/);
      expect(f.settleCalls).toHaveLength(0);
    });

    it('versão conferida antiga não vale nem na chamada sem autorização', () => {
      book({ rev: 5 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(5)) });
      expect(clearReviewHold(ORDER, KEY, { examined: ex(4) })).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { examined: ex(5) })).toBe(true);
    });

    it('autorizada sem a versão conferida: nada é encerrado', () => {
      const f = book({ dropped: 3 });
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4, DROPPED)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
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
      book();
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
      const f = book();
      f.rawUnresolved = raw;
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY)).toBe(false);
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
      expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '4' });
    });

    it('unresolved() que lança: a trava nativa fica', () => {
      const f = book();
      (g.window!.StoneBridge as Record<string, unknown>).unresolved = () => { throw new Error('ponte caiu'); };
      setReviewHold({ ...holdBase, evidence: evidenceOf(ledgerItem(4)) });
      expect(clearReviewHold(ORDER, KEY, { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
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
      it('com a ponte e o livro dizendo que não conhece a operação: sai, sem encerrar nada', () => {
        const f = book();
        setReviewHold(cloudHold);
        expect(clearReviewHold(ORDER, 'K-NUVEM')).toBe(true);
        expect(f.settleCalls).toHaveLength(0);
        expect(f.statusCalls).toEqual(['|K-NUVEM']);
      });
      it('com a ponte e status() sem resposta: não dá para saber, a trava fica', () => {
        const f = book();
        f.rawStatus = 'lixo';
        setReviewHold(cloudHold);
        expect(clearReviewHold(ORDER, 'K-NUVEM')).toBe(false);
      });
      it('trava sem evidência e sem chave também sai sem a ponte, e com ela sem consultar nada', () => {
        setReviewHold({ ...holdBase, idempotency_key: undefined, evidence: undefined });
        expect(clearReviewHold(ORDER)).toBe(true);
        const f = book();
        setReviewHold({ ...holdBase, idempotency_key: undefined, evidence: undefined });
        expect(clearReviewHold(ORDER)).toBe(true);
        expect(f.statusCalls).toHaveLength(0);
      });
      it('trava de outra adquirente nunca consulta a ponte', () => {
        const f = book();
        f.rawUnresolved = 'lixo';
        setReviewHold({ ...holdBase, acquirer: 'PAGBANK', evidence: { ledger_id: ID, ledger_rev: '4' } });
        expect(clearReviewHold(ORDER, KEY)).toBe(true);
        expect(f.statusCalls).toHaveLength(0);
        expect(f.settleCalls).toHaveLength(0);
      });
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

/** Roda `fn` logo depois da N-ésima consulta status() da ponte (o instante entre a confirmação e o passo seguinte). */
function afterStatusCall(n: number, fn: () => void): void {
  const bridge = g.window!.StoneBridge as Record<string, (...a: string[]) => string>;
  const orig = bridge.status!;
  let count = 0;
  bridge.status = (...a: string[]) => {
    const out = orig(...a);
    if (++count === n) fn();
    return out;
  };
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

  it('excepcional: o livro encerra a versão conferida ANTES de o pagamento ser registrado; a trava só sai com o pagamento GRAVADO no aparelho', async () => {
    const f = book({ dropped: 3 });
    let paymentsAtSettle = -1;
    f.afterSettle = () => { paymentsAtSettle = approvedPayments().length; };
    nativeHold(ledgerItem(4, DROPPED));
    const r = st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER);
    expect(r.ok).toBe(true);
    expect(settled(f)).toEqual([`${ID}|${KEY}@4:gerente`]);
    expect(paymentsAtSettle).toBe(0);
    expect(approvedPayments()).toHaveLength(1);
    // O livro já encerrou e não devolve mais a cobrança: até a gravação ser confirmada, a trava é o que protege a conta.
    expect(getReviewHoldByKey(KEY)).not.toBeNull();
    expect(r.ok && r.data.reviewHoldKept).toBeUndefined();
    expect(await (r.ok ? r.data.reviewHoldSettled : undefined)).toBe('cleared');
    expect(getReviewHoldByKey(KEY)).toBeNull();
  });

  it('o pagamento NÃO fica gravado no aparelho (armazenamento recusou): a trava continua e a ação diz por quê', async () => {
    book();
    nativeHold(ledgerItem(4));
    persisted.ok = false;
    try {
      const r = st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER);
      expect(r.ok).toBe(true);
      expect(await (r.ok ? r.data.reviewHoldSettled : undefined)).toBe('not_saved');
      expect(approvedPayments()).toHaveLength(1);
      expect(getReviewHoldByKey(KEY)).not.toBeNull();
    } finally {
      persisted.ok = true;
    }
  });

  it('recusa já registrada com a chave e a Stone mandou aprovação depois (Codex em 87c1b62): o registro pelo comprovante é recusado ANTES de encerrar o livro, com a orientação de estornar', () => {
    const f = book();
    const amount = st().orders.find((o) => o.id === orderId)!.remaining_balance;
    expect(st().registerPayment({
      orderId, amount, method: 'CREDIT', status: 'DECLINED', terminal_id: null, acquirer: 'STONE', acquirer_cnpj: null, card_brand: null,
      nsu: null, authorization_code: null, terminal_serial: 'STONE-01', idempotency_key: KEY, item_ids: [],
    }).ok).toBe(true);
    nativeHold(ledgerItem(4));
    const r = st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/já tem um pagamento registrado.*estorne na maquininha/) });
    // Nada foi encerrado no livro nem registrado; a trava continua para o estorno.
    expect(f.settleCalls).toHaveLength(0);
    expect(f.get(ID)).toMatchObject({ rev: 4, resolvedRev: 0 });
    expect(approvedPayments()).toHaveLength(0);
    expect(getReviewHoldByKey(KEY)).not.toBeNull();
    // Codex em 9a359ff: a trava vira de estorno (a tela mostra "Estornei / devolvi"), com a evidência do livro preservada,
    // e o gerente confirma o estorno aqui: o livro encerra a versão conferida e a trava sai. Nenhum pagamento é criado.
    expect(getReviewHoldByKey(KEY)).toMatchObject({ code: 'CLAIM_RELEASED', evidence: { ledger_id: ID, ledger_rev: '4' } });
    const done = st().resolveRefundedClaimHold(orderId, { managerPin: MANAGER.managerPin, reason: 'Estornado na maquininha Stone' }, KEY, undefined, ex(4));
    expect(done.ok, done.ok ? '' : done.error).toBe(true);
    expect(settled(f)).toEqual([`${ID}|${KEY}@4:gerente`]);
    expect(getReviewHoldByKey(KEY)).toBeNull();
    expect(approvedPayments()).toHaveLength(0);
  });

  it('pendência comum: o registro pelo comprovante também encerra a versão conferida no livro antes de registrar', () => {
    const f = book();
    nativeHold(ledgerItem(4));
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER).ok).toBe(true);
    expect(settled(f)).toEqual([`${ID}|${KEY}@4:gerente`]);
    expect(f.get(ID)).toMatchObject({ state: 'delivered', resolvedRev: 4 });
    expect(approvedPayments()).toHaveLength(1);
  });

  it.each([
    ['sem a versão conferida', undefined, 4],
    ['com a versão conferida antiga (o livro foi para a 5)', ex(4), 5],
  ])('%s: NADA é registrado, nada é encerrado e a trava fica', (_name, examined, rev) => {
    const f = book({ rev, dropped: 3 });
    nativeHold(ledgerItem(4, DROPPED));
    const r = st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined }, MANAGER);
    expect(r.ok).toBe(false);
    expect(approvedPayments()).toHaveLength(0);
    expect(f.settleCalls).toHaveLength(0);
    expect(getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('a Stone devolve outro retorno no instante do encerramento: nada é registrado', () => {
    const f = book({ dropped: 3 });
    f.beforeSettle = () => f.lateReturn(ID);
    nativeHold(ledgerItem(4, DROPPED));
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER).ok).toBe(false);
    expect(approvedPayments()).toHaveLength(0);
    expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '5' });
  });

  it('o livro não grava o encerramento: nada é registrado', () => {
    const f = book({ dropped: 3 });
    f.saveFails = true;
    nativeHold(ledgerItem(4, DROPPED));
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER).ok).toBe(false);
    expect(approvedPayments()).toHaveLength(0);
    expect(f.get(ID)).toMatchObject({ state: 'conflict', rev: 4 });
  });

  it('ponte ausente com pendência nativa comum: nada é registrado', () => {
    nativeHold(ledgerItem(4));
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER).ok).toBe(false);
    expect(approvedPayments()).toHaveLength(0);
    expect(getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('PIN errado: nada é encerrado na maquininha', () => {
    const f = book({ dropped: 3 });
    nativeHold(ledgerItem(4, DROPPED));
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, { ...MANAGER, managerPin: '0000' }).ok).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
  });

  it('outro retorno chega entre o encerramento e a saída: o pagamento fica registrado e a ação avisa que a trava continua, na versão nova', async () => {
    const f = book();
    nativeHold(ledgerItem(4));
    afterStatusCall(1, () => f.lateReturn(ID)); // logo depois de o livro confirmar o encerramento
    const r = st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY, examined: ex(4) }, MANAGER);
    expect(await (r.ok ? r.data.reviewHoldSettled : undefined)).toBe('refused');
    expect(approvedPayments()).toHaveLength(1);
    expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '6' });
    expect(f.settleCalls).toHaveLength(1);
  });

  it('trava Stone sem nada nativo (Stone Connect, demonstração) continua registrando sem a ponte e sem versão', () => {
    setReviewHold({ order_id: orderId, amount: st().orders.find((o) => o.id === orderId)!.remaining_balance, reason: 'x', code: 'WRAPPER_EXCEPTION', method: 'CREDIT', acquirer: 'STONE', terminal_id: null, terminal_serial: 'STONE-01', idempotency_key: KEY });
    expect(st().confirmReviewedCharge({ orderId, ...RECEIPT, holdKey: KEY }, MANAGER).ok).toBe(true);
    expect(getReviewHoldByKey(KEY)).toBeNull(); // sem pendência nativa encerrada: sai na hora, como antes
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

  it('excepcional, versão conferida igual: encerra no livro e a trava sai', async () => {
    const f = book({ dropped: 3 });
    const hold = refundHold(ledgerItem(4, DROPPED));
    const r = await confirmClaimRefunded(hold, AUTH);
    expect(r.ok).toBe(true);
    expect(settled(f)).toEqual([`${ID}|${KEY}@4:gerente`]);
    expect(getReviewHoldByKey(KEY)).toBeNull();
  });

  it('o livro foi para a 5 depois de a tela mostrar a 4: nada é registrado, a trava fica na 5', async () => {
    const f = book({ rev: 5, dropped: 3 });
    const hold = refundHold(ledgerItem(4, DROPPED));
    const logs = st().auditLogs.length;
    const r = await confirmClaimRefunded(hold, AUTH);
    expect(r.ok).toBe(false);
    expect(st().auditLogs.length).toBe(logs);
    expect(f.settleCalls).toHaveLength(0);
    expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '5' });
  });

  it('outro retorno no instante do encerramento: o estorno NÃO é registrado e a trava passa a mostrar a versão nova', async () => {
    const f = book();
    f.beforeSettle = () => f.lateReturn(ID);
    const hold = refundHold(ledgerItem(4));
    const logs = st().auditLogs.length;
    expect((await confirmClaimRefunded(hold, AUTH)).ok).toBe(false);
    expect(st().auditLogs.length).toBe(logs);
    expect(getReviewHoldByKey(KEY)?.evidence).toMatchObject({ ledger_rev: '5' });
  });

  it('chamada direta da loja sem a versão conferida: recusada antes do registro', () => {
    book({ dropped: 3 });
    refundHold(ledgerItem(4, DROPPED));
    const logs = st().auditLogs.length;
    expect(st().resolveRefundedClaimHold(orderId, AUTH, KEY).ok).toBe(false);
    expect(st().auditLogs.length).toBe(logs);
    expect(getReviewHoldByKey(KEY)).not.toBeNull();
  });
});

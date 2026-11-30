// @vitest-environment jsdom
/**
 * Auditoria #75, rodadas 13 e 14 (P0-75-38, P0-75-40): o que o aparelho relata ao servidor do livro nativo da Stone, o
 * registro antes de abrir a maquininha e a liberação do valor retido pelo gerente (stoneCentral.ts).
 * O servidor é o simulado (stoneFakeCentral.ts) ou uma resposta crua; as regras de verdade estão no banco real
 * (db/tests/stoneRetorno.pg.test.ts e src/__tests__/e2eFlows.pg.test.tsx).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeStoneCentral } from './stoneFakeCentral';
import { FakeStoneLedger } from './stoneFakeLedger';
import type { ClaimDeps } from '../lib/payments/paymentClaim';

const { useTcheStore } = await import('../store/useTcheStore');
const holds = await import('../lib/payments/reviewHolds');
const ledger = await import('../lib/payments/claimLedger');
const { stoneEvidence, StonePosDriver, STONE_START_GATE_EXPIRED } = await import('../lib/payments/drivers');
const {
  listStoneRetained, releaseStoneRisk, reportStoneNative, reportStoneSettled, authorizeStoneStart, stoneCentralTarget, stoneStartNeeded, syncStoneCentral,
  STONE_CENTRAL_PENDING, STONE_CENTRAL_REFUND_REQUIRED, STONE_RETURN_COVERED, STONE_RETURN_NOT_COVERED, STONE_RISK_PENDING, STONE_RISK_STALE, STONE_START_UNAVAILABLE,
  STONE_RISK_IN_TRANSIT, STONE_START_EXPIRED, STONE_START_VALID_MS,
} = await import('../lib/payments/stoneCentral');

const ORDER = 'o-central';
const KEY = 'k-central';
const ID = 'r9';
const TOKEN = 'cd'.repeat(32);
const cfg = { url: 'https://x.supabase.co/', anonKey: 'anon', accessToken: 'jwt' };
let central: FakeStoneCentral;

/** O servidor simulado atrás do fetch (PostgREST): 200 com o JSON, 400 com o SQLSTATE, 503 sem resposta. */
function deps(raw?: (body: Record<string, unknown>) => { status: number; text: string }): ClaimDeps {
  return {
    config: async () => cfg,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
      const fn = url.split('/rpc/')[1] ?? '';
      if (!['tchefood_report_stone_native', 'tchefood_authorize_stone_start', 'tchefood_release_stone_risk', 'tchefood_list_stone_retained'].includes(fn)) return { ok: false, status: 404, text: async () => '{}' };
      if (raw) {
        const r = raw(body);
        return { ok: r.status < 300, status: r.status, text: async () => r.text };
      }
      const out = fn === 'tchefood_release_stone_risk' ? central.risk(body) : fn === 'tchefood_authorize_stone_start' ? central.start(body) : central.rpc(body);
      if (out.kind === 'offline') return { ok: false, status: 503, text: async () => '' };
      if (out.kind === 'refused') return { ok: false, status: 400, text: async () => JSON.stringify({ code: out.code, message: out.message, details: out.details ?? null }) };
      return { ok: true, status: 200, text: async () => out.text };
    },
    prepareOrder: async () => ({ ok: true, balance_cents: 15000 }),
    staff: async () => 'staff-1',
    timer: () => new Promise<void>(() => undefined),
  } as ClaimDeps;
}
const item = (rev: number) => ({ id: ID, request_id: ID, state: 'conflict', rev, idempotency_key: KEY });
function nativeHold(rev = 4, over: Record<string, unknown> = {}) {
  return holds.setReviewHold({ order_id: ORDER, amount: 150, reason: 'x', code: 'TIMEOUT', method: 'CREDIT', acquirer: 'STONE', idempotency_key: KEY, item_ids: [], evidence: stoneEvidence(item(rev) as never), ...over });
}
const hold = () => holds.getReviewHoldByKey(KEY);

beforeEach(() => {
  localStorage.clear();
  ledger.resetClaimLedger();
  useTcheStore.setState({ cloud: { url: 'x' } } as never);
  ledger.beginLocalClaim(KEY, ORDER, TOKEN);
  ledger.detachLocalClaim(KEY);
  central = new FakeStoneCentral();
});
afterEach(() => {
  holds.purgeReviewHolds(ORDER);
  useTcheStore.setState({ cloud: null } as never);
});

describe('o que há para relatar (stoneCentralTarget)', () => {
  it('trava da Stone com chave, versão do livro e o segredo da reserva, em aparelho ligado à nuvem', () => {
    expect(stoneCentralTarget(nativeHold())).toEqual({ key: KEY, token: TOKEN, nativeId: ID, rev: 4 });
  });
  it('sem o que relatar: outra adquirente, sem versão do livro (Stone pela nuvem), sem o segredo, sem nuvem', () => {
    expect(stoneCentralTarget(nativeHold(4, { acquirer: 'PAGBANK' }))).toBeNull();
    expect(stoneCentralTarget(nativeHold(4, { evidence: { nsu: '1' } }))).toBeNull();
    // Aparelho que nunca teve esta reserva (ou perdeu o armazenamento): sem o segredo.
    ledger.resetClaimLedger();
    expect(stoneCentralTarget(nativeHold())).toBeNull();
    // Com o segredo já guardado na trava, o registro local da reserva não faz falta.
    expect(stoneCentralTarget(nativeHold(4, { central: { token: TOKEN, native_id: ID, seen: 4, settled: 4 } }))).toMatchObject({ token: TOKEN });
    useTcheStore.setState({ cloud: null } as never);
    expect(stoneCentralTarget(hold()!)).toBeNull();
  });
});

describe('relato da versão pendente (syncStoneCentral)', () => {
  it('relata uma vez a versão que a trava mostra; guarda o segredo e o que foi relatado; não repete', async () => {
    nativeHold();
    expect(await syncStoneCentral(deps())).toEqual({ reported: 1, uncovered: [] });
    expect(central.log).toEqual(['report 4/0']);
    expect(central.row).toMatchObject({ native: ID, seen: 4, settled: 0 });
    expect(hold()).toMatchObject({ code: 'TIMEOUT', central: { token: TOKEN, native_id: ID, seen: 4, settled: 0 } });
    expect(await syncStoneCentral(deps())).toEqual({ reported: 0, uncovered: [] });
    expect(central.log).toHaveLength(1);
    // Com o retorno pendente relatado, a liberação no servidor é recusada (por qualquer aparelho).
    expect(central.release()).toEqual({ ok: false, code: 'TF014' });
  });

  it('sem resposta: nada fica marcado e a rodada seguinte tenta de novo', async () => {
    nativeHold();
    central.offline = true;
    expect((await syncStoneCentral(deps())).reported).toBe(0);
    expect(hold()?.central?.seen ?? 0).toBe(0);
    central.offline = false;
    expect((await syncStoneCentral(deps())).reported).toBe(1);
    expect(central.log).toEqual(['report 4/0', 'report 4/0']);
  });

  it('recusa definitiva: não insiste nesta versão; versão nova do livro é relatada', async () => {
    nativeHold();
    central.refuse = 'TF004';
    await syncStoneCentral(deps());
    await syncStoneCentral(deps());
    expect(central.log).toEqual(['report 4/0']);
    expect(hold()?.central).toMatchObject({ refused: 4 });
    central.refuse = null;
    // A recuperação regrava a trava com a versão nova (objeto novo, sem o campo central): o relato guardado não se perde.
    nativeHold(6);
    expect(hold()?.central).toMatchObject({ token: TOKEN, refused: 4 });
    expect((await syncStoneCentral(deps())).reported).toBe(1);
    expect(central.log).toEqual(['report 4/0', 'report 6/0']);
  });

  it('reserva já liberada e o valor retido (ou o saldo livre): a trava passa a pedir o estorno e o valor continua reservado', async () => {
    central.status = 'released';
    central.retained = true;
    central.row = { native: ID, seen: 4, settled: 4, after: false, covered: false };
    nativeHold(6, { central: { token: TOKEN, native_id: ID, seen: 4, settled: 4 } });
    ledger.endLocalClaim(KEY);
    expect(await syncStoneCentral(deps())).toMatchObject({ reported: 1, uncovered: [] });
    expect(hold()).toMatchObject({ code: 'CLAIM_RELEASED', reason: STONE_RETURN_COVERED, central: { seen: 6, settled: 4, covered: true } });
    expect(central.reserved()).toBe(true);
  });

  it('reserva já liberada e o saldo já usado por outro pagamento: fica NÃO coberto e volta na lista para a tela avisar', async () => {
    central.status = 'released';
    central.free = false;
    central.row = { native: ID, seen: 4, settled: 4, after: false, covered: false };
    nativeHold(6, { code: 'PAYMENT_REJECTED', central: { token: TOKEN, native_id: ID, seen: 4, settled: 4 } });
    const out = await syncStoneCentral(deps());
    expect(out.uncovered.map((h) => h.idempotency_key)).toEqual([KEY]);
    // PAYMENT_REJECTED já tem o caminho do estorno: o código não muda.
    expect(hold()).toMatchObject({ code: 'PAYMENT_REJECTED', reason: STONE_RETURN_NOT_COVERED, central: { covered: false } });
    expect(central.reserved()).toBe(false);
  });

  it('reserva que o servidor não tem (TF005): não há o que proteger; não insiste', async () => {
    nativeHold();
    central.status = null;
    await syncStoneCentral(deps());
    await syncStoneCentral(deps());
    expect(central.log).toEqual(['report 4/0']);
  });
});

describe('retorno depois de a trava já ter saído (Codex em f121fe0)', () => {
  /** A saída completa de "não foi cobrado": relato, liberação (apaga o registro local da reserva), trava removida, e o gerente libera o valor retido. */
  async function leave() {
    const before = nativeHold(4);
    expect(await reportStoneSettled(before, deps())).toEqual({ ok: true });
    expect(central.release()).toEqual({ ok: true });
    ledger.endLocalClaim(KEY);
    const withSecret = hold()!;
    holds.purgeReviewHolds(ORDER);
    expect(hold()).toBeNull();
    expect(withSecret.central).toMatchObject({ token: TOKEN, seen: 4, settled: 4 });
    // Rodada 14: a trava sair não devolve o valor. Só a liberação de risco do gerente (ou o estorno da versão).
    expect(central.reserved()).toBe(true);
    expect(await releaseStoneRisk(KEY, ID, 4, '8642', 'conferido no extrato da Stone', deps())).toMatchObject({ ok: true });
    expect(central.reserved()).toBe(false);
  }
  it('a recuperação recria a trava sem o segredo: o relato do retorno novo ainda vai e o valor volta a ficar reservado', async () => {
    await leave();
    // A recuperação do livro não conhece o segredo da reserva.
    nativeHold(6);
    expect(stoneCentralTarget(hold()!)).toEqual({ key: KEY, token: TOKEN, nativeId: ID, rev: 6 });
    expect(await syncStoneCentral(deps())).toMatchObject({ reported: 1, uncovered: [] });
    expect(central.log.at(-1)).toBe('report 6/0');
    expect(central.reserved()).toBe(true);
    expect(hold()).toMatchObject({ code: 'CLAIM_RELEASED', reason: STONE_RETURN_COVERED, central: { token: TOKEN, seen: 6, settled: 4, covered: true } });
  });
  it('vale depois de reiniciar o app (o segredo fica gravado, não só na memória) e com o saldo já usado avisa a tela', async () => {
    await leave();
    central.free = false;
    // Gravado no aparelho, fora da trava, sem a marca de recusa da versão antiga.
    expect(JSON.parse(localStorage.getItem(`tchefood.stoneCentralRetired.v1:${KEY}`)!).central).toEqual({ token: TOKEN, native_id: ID, seen: 4, settled: 4 });
    nativeHold(6);
    const out = await syncStoneCentral(deps());
    expect(out.uncovered.map((h) => h.idempotency_key)).toEqual([KEY]);
    expect(hold()).toMatchObject({ code: 'CLAIM_RELEASED', reason: STONE_RETURN_NOT_COVERED });
  });
  it('a saída pela tela (clearReviewHold) guarda o que a trava tinha na hora; se o aparelho não grava, a trava NÃO sai (Codex em dd959a2)', async () => {
    const { stoneRefusalMessage } = await import('../lib/payments/drivers');
    nativeHold(4, { evidence: { nsu: '1' }, central: { token: TOKEN, native_id: ID, seen: 4, settled: 4, refused: 4 } });
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error('cheio');
    };
    try {
      // Só a simulação não é barrada; a saída de verdade é.
      expect(holds.clearReviewHold(ORDER, KEY, { authorized: true, dryRun: true })).toBe(true);
      expect(holds.clearReviewHold(ORDER, KEY, { authorized: true })).toBe(false);
      expect(holds.reviewHoldClearBlockedByStorage()).toBe(true);
      expect(stoneRefusalMessage()).toBe(holds.HOLD_CENTRAL_UNSAVED);
    } finally {
      Storage.prototype.setItem = set;
    }
    // A trava continua gravada, com o segredo: reiniciar o app não perde nada.
    expect(JSON.parse(localStorage.getItem(`tchefood.paymentReviewHolds.v3:${KEY}`)!).central.token).toBe(TOKEN);
    expect(localStorage.getItem(`tchefood.stoneCentralRetired.v1:${KEY}`)).toBeNull();
    // Com o aparelho gravando de novo, a saída vale e o segredo fica guardado fora da trava.
    expect(holds.clearReviewHold(ORDER, KEY, { authorized: true })).toBe(true);
    expect(holds.reviewHoldClearBlockedByStorage()).toBe(false);
    expect(hold()).toBeNull();
    expect(JSON.parse(localStorage.getItem(`tchefood.stoneCentralRetired.v1:${KEY}`)!).central).toEqual({ token: TOKEN, native_id: ID, seen: 4, settled: 4 });
    expect(nativeHold(6).central).toEqual({ token: TOKEN, native_id: ID, seen: 4, settled: 4 });
  });
  it('trava sem relato da Stone sai como antes, mesmo com o aparelho sem gravar', () => {
    nativeHold(4, { evidence: { nsu: '1' }, acquirer: 'PAGBANK' });
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error('cheio');
    };
    try {
      expect(holds.clearReviewHold(ORDER, KEY, { authorized: true })).toBe(true);
    } finally {
      Storage.prototype.setItem = set;
    }
    expect(hold()).toBeNull();
  });
  it('recusa comum (reserva liberada sem trava) e aprovação contraditória depois: o valor já estava retido pelo registro do início, e o segredo da reserva terminada ainda serve (Codex em 23868da)', async () => {
    // Rodada 14: antes de abrir a maquininha o servidor soube da operação. A recusa comum libera a reserva e o registro
    // local é apagado; nunca houve trava. O valor fica retido.
    expect(await authorizeStoneStart(KEY, ID, deps())).toMatchObject({ ok: true });
    expect(central.release()).toEqual({ ok: true });
    ledger.endLocalClaim(KEY);
    expect(ledger.localClaim(KEY)).toBeNull();
    expect(central.reserved()).toBe(true);
    // A recuperação do livro cria a trava da aprovação que chegou depois.
    nativeHold(2);
    expect(hold()!.central).toBeUndefined();
    expect(stoneCentralTarget(hold()!)).toEqual({ key: KEY, token: TOKEN, nativeId: ID, rev: 2 });
    expect(await syncStoneCentral(deps())).toMatchObject({ reported: 1, uncovered: [] });
    expect(central.log.at(-1)).toBe('report 2/0');
    expect(central.reserved()).toBe(true);
    expect(hold()).toMatchObject({ code: 'CLAIM_RELEASED', reason: STONE_RETURN_COVERED, central: { token: TOKEN, seen: 2, settled: 0, covered: true } });
  });
  it('o segredo da reserva terminada fica gravado (vale depois de reiniciar), também quando a liberação ficou pendente; chave desconhecida não tem segredo', () => {
    ledger.endLocalClaim(KEY);
    expect(JSON.parse(localStorage.getItem(`tchefood.claimEndedToken.v1:${KEY}`)!).token).toBe(TOKEN);
    ledger.addPendingRelease({ key: 'k-pend', order_id: ORDER, reason: 'x', created_at: new Date().toISOString(), last_error: null, release_token: 'ef'.repeat(32) } as never);
    ledger.removePendingRelease('k-pend');
    expect(ledger.endedClaimToken('k-pend')).toBe('ef'.repeat(32));
    expect(ledger.endedClaimToken('k-nada')).toBeNull();
  });
  it('só o segredo de trava que tinha relato é guardado; outra chave não o recebe', async () => {
    await leave();
    holds.setReviewHold({ order_id: ORDER, amount: 150, reason: 'x', code: 'TIMEOUT', method: 'CREDIT', acquirer: 'STONE', idempotency_key: 'k-outra', item_ids: [], evidence: stoneEvidence({ ...item(2), idempotency_key: 'k-outra' } as never) });
    expect(holds.getReviewHoldByKey('k-outra')!.central).toBeUndefined();
    expect(stoneCentralTarget(holds.getReviewHoldByKey('k-outra')!)).toBeNull();
  });
});

describe('trava que não ficou gravada no aparelho (Codex em 87c1b62)', () => {
  afterEach(() => {
    delete (window as unknown as { StoneBridge?: unknown }).StoneBridge;
  });
  it('armazenamento cheio: o livro da Stone NÃO é encerrado (prepareOnly) enquanto a trava estiver só na memória', async () => {
    const { stoneRefusalMessage, stoneRefusedByNewReturn } = await import('../lib/payments/drivers');
    const f = new FakeStoneLedger();
    f.put({ id: ID, key: KEY, state: 'conflict', rev: 4 });
    (window as unknown as { StoneBridge?: unknown }).StoneBridge = f.bridge([]);
    const examined = { ledger_id: ID, ledger_rev: '4' };
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error('cheio');
    };
    try {
      nativeHold(4);
      expect(holds.reviewHoldsUnsaved()).toBe(true);
      // A simulação responde como sempre; o encerramento de verdade é recusado e nada muda no livro.
      expect(holds.clearReviewHold(ORDER, KEY, { examined, dryRun: true })).toBe(true);
      expect(holds.clearReviewHold(ORDER, KEY, { examined, prepareOnly: true })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
      expect(stoneRefusalMessage()).toMatch(/não conseguiu gravar/);
      expect(stoneRefusedByNewReturn()).toBe(false);
      expect(f.get(ID)).toMatchObject({ rev: 4, resolvedRev: 0 });
    } finally {
      Storage.prototype.setItem = set;
    }
    // O aparelho voltou a gravar: a trava é gravada na nova tentativa e o encerramento segue.
    expect(holds.clearReviewHold(ORDER, KEY, { examined, prepareOnly: true })).toBe(true);
    expect(localStorage.getItem(`tchefood.paymentReviewHolds.v3:${KEY}`)).not.toBeNull();
    expect(f.settleCalls).toHaveLength(1);
  });
});

describe('relato do encerramento antes da liberação (reportStoneSettled)', () => {
  it('guarda o segredo na trava ANTES da chamada e só responde ok com a confirmação do servidor', async () => {
    const h = nativeHold();
    central.offline = true;
    const off = await reportStoneSettled(h, deps());
    expect(off.ok).toBe(false);
    expect(hold()?.central).toMatchObject({ token: TOKEN, seen: 0, settled: 0 });
    central.offline = false;
    expect(await reportStoneSettled(h, deps())).toEqual({ ok: true });
    expect(hold()?.central).toMatchObject({ seen: 4, settled: 4 });
    expect(central.release()).toEqual({ ok: true });
    // Liberada, e o valor continua retido: relatar de novo o encerramento local não o devolve.
    expect(central.reserved()).toBe(true);
    expect(await reportStoneSettled(hold()!, deps())).toEqual({ ok: true });
    expect(central.log).toEqual(['report 4/4', 'report 4/4', 'release', 'report 4/4']);
    expect(central.reserved()).toBe(true);
  });

  it('o servidor já sabe de uma versão mais nova pendente: a saída desta versão não vale', async () => {
    central.row = { native: ID, seen: 6, settled: 0, after: false, covered: false };
    expect(await reportStoneSettled(nativeHold(), deps())).toEqual({ ok: false, error: STONE_CENTRAL_PENDING });
  });

  it('depois da liberação, sem o estorno DESTA versão registrado: recusado (refund_required), mesmo com o estorno de uma versão anterior; com ele, aceito (P0-75-40)', async () => {
    central.status = 'released';
    central.retained = true;
    central.row = { native: ID, seen: 6, settled: 4, after: true, covered: true };
    const h = nativeHold(6, { central: { token: TOKEN, native_id: ID, seen: 6, settled: 4, covered: true } });
    expect(await reportStoneSettled(h, deps())).toEqual({ ok: false, error: STONE_CENTRAL_REFUND_REQUIRED });
    central.attested = [`${ID}@4`];
    expect(await reportStoneSettled(h, deps())).toEqual({ ok: false, error: STONE_CENTRAL_REFUND_REQUIRED });
    expect(central.reserved()).toBe(true);
    central.attested.push(`${ID}@6`);
    expect(await reportStoneSettled(h, deps())).toEqual({ ok: true });
    expect(central.reserved()).toBe(false);
  });

  it('trava sem o que relatar, ou reserva que o servidor não tem: segue como antes (ok), sem inventar proteção', async () => {
    ledger.resetClaimLedger();
    expect(await reportStoneSettled(nativeHold(), deps())).toEqual({ ok: true });
    expect(central.log).toEqual([]);
    ledger.beginLocalClaim(KEY, ORDER, TOKEN);
    central.status = null;
    expect(await reportStoneSettled(nativeHold(), deps())).toEqual({ ok: true });
  });

});

describe('rodadas 14 e 15: a maquininha só abre com a reserva ABERTA provada pelo servidor (authorizeStoneStart e a porta da cobrança)', () => {
  const REQ = { request_id: ID, idempotency_key: KEY, order_id: ORDER, amount: 150, method: 'CREDIT' as const, item_ids: [] };
  let paid: string[];
  let n = 0;
  beforeEach(() => {
    paid = [];
    (window as unknown as { StoneBridge?: unknown }).StoneBridge = { pay: (json: string) => void paid.push(json), known: () => false };
  });
  afterEach(async () => {
    delete (window as unknown as { StoneBridge?: unknown }).StoneBridge;
    const { setStoneStartGate } = await import('../lib/payments/drivers');
    setStoneStartGate({ needed: stoneStartNeeded, report: (key, requestId) => authorizeStoneStart(key, requestId) });
  });
  /**
   * A cobrança de verdade (StonePosDriver) com a porta de verdade (authorizeStoneStart) falando com o servidor simulado
   * (ou com a resposta crua `raw`). Devolve o resultado quando a maquininha NÃO abriu; se abriu, encerra a espera.
   */
  async function charge(raw?: Parameters<typeof deps>[0], key = KEY) {
    const { setStoneStartGate } = await import('../lib/payments/drivers');
    setStoneStartGate({ needed: stoneStartNeeded, report: (k, requestId) => authorizeStoneStart(k, requestId, deps(raw)) });
    n += 1;
    const id = `gate-${n}`;
    const pending = new StonePosDriver('SMARTPOS_EMBEDDED', null).charge({ ...REQ, request_id: id, idempotency_key: key } as never);
    const first = await Promise.race([pending, new Promise<'aberta'>((r) => setTimeout(() => r('aberta'), 30))]);
    if (first === 'aberta') {
      (window as unknown as { onStoneResult: (r: unknown) => boolean }).onStoneResult({ request_id: id, success: 'false', code: '-6', reason: '1016', message: 'Não autorizada' });
      await pending;
    }
    return { id, first };
  }

  it('reserva aberta: o servidor grava a operação nativa e SÓ ENTÃO a maquininha abre; a liberação depois disso deixa o valor retido', async () => {
    expect(stoneStartNeeded(KEY)).toBe(true);
    const { id, first } = await charge();
    expect(first).toBe('aberta');
    expect(central.log).toEqual([`start ${id}`]);
    expect(central.tokens).toEqual([TOKEN]);
    expect(central.row).toMatchObject({ native: id, seen: 0, settled: 0 });
    expect(paid).toHaveLength(1);
    expect(JSON.parse(paid[0]!)).toMatchObject({ request_id: id, idempotency_key: KEY });
    expect(central.release()).toEqual({ ok: true });
    expect(central.reserved()).toBe(true);
  });

  // P0-75-38 residual (GPT, rodada 14): cada linha permitia abrir a maquininha no 5d64c76.
  it.each<[string, () => void]>([
    ['reserva LIBERADA no servidor', () => { central.status = 'released'; }],
    ['reserva CONSUMIDA (já virou pagamento)', () => { central.status = 'consumed'; }],
    ['reserva que o servidor NÃO tem (o antigo "skip")', () => { central.status = null; }],
    ['loja na nuvem SEM o segredo local da reserva', () => { ledger.resetClaimLedger(); }],
    ['outra operação nativa já ligada à reserva', () => { central.row = { native: 'outra', seen: 0, settled: 0, after: false, covered: false }; }],
    ['segredo recusado pelo servidor (TF004)', () => { central.refuse = 'TF004'; }],
    ['servidor sem resposta nas duas tentativas', () => { central.offline = true; }],
  ])('%s: bridge.pay NÃO é chamado e a resposta é recusa sem cobrança', async (_name, arrange) => {
    arrange();
    const { first } = await charge();
    expect(first).toMatchObject({ status: 'DECLINED', acquirer: 'STONE', reason: STONE_START_UNAVAILABLE });
    expect(paid).toEqual([]);
  });

  it('sem chave de pagamento em loja na nuvem: recusa, sem chamar o servidor nem a maquininha', async () => {
    const { first } = await charge(undefined, '');
    expect(first).toMatchObject({ status: 'DECLINED', reason: STONE_START_UNAVAILABLE });
    expect(central.log).toEqual([]);
    expect(paid).toEqual([]);
  });

  it('resposta 2xx que NÃO prova a reserva aberta desta operação: recusa (released, consumed, outra chave, outra operação, started falso, corpo vazio, HTML)', async () => {
    const good = (id: string) => ({ idempotency_key: KEY, claim_status: 'open', native_id: id, started: true });
    const bodies: Array<(id: string) => string> = [
      (id) => JSON.stringify({ ...good(id), claim_status: 'released' }),
      (id) => JSON.stringify({ ...good(id), claim_status: 'consumed' }),
      (id) => JSON.stringify({ ...good(id), idempotency_key: 'k-outra' }),
      (id) => JSON.stringify({ ...good(id), native_id: 'outra' }),
      (id) => JSON.stringify({ ...good(id), started: false }),
      (id) => JSON.stringify({ idempotency_key: KEY, claim_status: 'open', seen_rev: 0, settled_rev: 0, pending: false, retained: false, native_id: id }),
      () => 'null', () => '', () => '<html>portal</html>', () => '"ok"', () => '[]',
    ];
    for (const body of bodies) {
      const { first } = await charge((b) => ({ status: 200, text: body(String(b.p_native_id)) }));
      expect(first, body('x')).toMatchObject({ status: 'DECLINED', reason: STONE_START_UNAVAILABLE });
    }
    expect(paid).toEqual([]);
    // A mesma resposta, completa, abre.
    const ok = await charge((b) => ({ status: 200, text: JSON.stringify(good(String(b.p_native_id))) }));
    expect(ok.first).toBe('aberta');
    expect(paid).toHaveLength(1);
  });

  it('sem resposta: uma nova tentativa (idempotente); recusa do servidor não é repetida; identificador inválido nem sai', async () => {
    central.offline = true;
    expect(await authorizeStoneStart(KEY, ID, deps())).toEqual({ ok: false, error: STONE_START_UNAVAILABLE });
    expect(central.log).toEqual([`start ${ID}`, `start ${ID}`]);
    central.offline = false;
    central.status = 'released';
    expect(await authorizeStoneStart(KEY, ID, deps())).toEqual({ ok: false, error: STONE_START_UNAVAILABLE });
    expect(central.log).toHaveLength(3);
    expect(await authorizeStoneStart(KEY, 'tem espaço', deps())).toEqual({ ok: false, error: STONE_START_UNAVAILABLE });
    expect(central.log).toHaveLength(3);
    expect(await authorizeStoneStart(KEY, ID, { ...deps(), staff: async () => null })).toEqual({ ok: false, error: STONE_START_UNAVAILABLE });
    expect(await authorizeStoneStart(KEY, ID, { ...deps(), config: async () => null })).toEqual({ ok: false, error: STONE_START_UNAVAILABLE });
  });

  it('modo local legítimo (aparelho sem nuvem): não há o que autorizar, a maquininha abre e o servidor não é chamado', async () => {
    useTcheStore.setState({ cloud: null } as never);
    expect(stoneStartNeeded(KEY)).toBe(false);
    expect(await authorizeStoneStart(KEY, ID, deps())).toEqual({ ok: true });
    const { first } = await charge();
    expect(first).toBe('aberta');
    expect(central.log).toEqual([]);
    expect(paid).toHaveLength(1);
  });

  it('o relato de recuperação continua aceitando reserva liberada (retorno tardio), e NÃO serve de autorização de início', async () => {
    central.status = 'released';
    expect(await reportStoneNative(KEY, TOKEN, ID, 2, 0, deps())).toMatchObject({ ok: true, claimStatus: 'released', pending: true });
    const { first } = await charge();
    expect(first).toMatchObject({ status: 'DECLINED', reason: STONE_START_UNAVAILABLE });
    expect(paid).toEqual([]);
  });
});

describe('rodada 16: autorização de início atrasada não abre a maquininha depois da liberação manual de risco (P0-75-38 residual)', () => {
  const REQ = { request_id: ID, idempotency_key: KEY, order_id: ORDER, amount: 150, method: 'CREDIT' as const, item_ids: [] };
  const REASON = 'extrato da Stone conferido, sem cobrança';
  let paid: string[];
  /** O relógio do aparelho A (parede e monotônico) e o do servidor andam juntos nos testes, salvo quando o teste separa. */
  let wall = 1_000_000;
  let mono = 5_000;
  let n = 0;
  const clock = { wall: () => wall, mono: () => mono };
  const pass = (ms: number) => { wall += ms; mono += ms; central.nowMs += ms; };
  beforeEach(() => {
    paid = [];
    wall = 1_000_000;
    mono = 5_000;
    (window as unknown as { StoneBridge?: unknown }).StoneBridge = { pay: (json: string) => void paid.push(json), known: () => false };
  });
  afterEach(async () => {
    delete (window as unknown as { StoneBridge?: unknown }).StoneBridge;
    const { setStoneStartGate } = await import('../lib/payments/drivers');
    setStoneStartGate({ needed: stoneStartNeeded, report: (key, requestId) => authorizeStoneStart(key, requestId) });
  });
  /**
   * A cobrança de verdade no aparelho A, com a autorização de verdade; a RESPOSTA do servidor fica presa até `deliver()`.
   * O servidor (simulado) já processou o pedido: a operação está gravada e autorizada.
   */
  async function delayedCharge() {
    const { setStoneStartGate } = await import('../lib/payments/drivers');
    const base = deps();
    let deliver: () => void = () => undefined;
    const held = new Promise<void>((r) => { deliver = r; });
    const slow = { ...base, fetch: async (url: string, init: never) => { const out = await base.fetch(url, init); await held; return out; } } as ClaimDeps;
    setStoneStartGate({ needed: stoneStartNeeded, report: (k, requestId) => authorizeStoneStart(k, requestId, slow, clock) });
    n += 1;
    const id = `late-${n}`;
    const pending = new StonePosDriver('SMARTPOS_EMBEDDED', null).charge({ ...REQ, request_id: id } as never);
    await new Promise((r) => setTimeout(r, 5));
    expect(central.log).toEqual([`start ${id}`]);
    const settle = async () => {
      deliver();
      const first = await Promise.race([pending, new Promise<'aberta'>((r) => setTimeout(() => r('aberta'), 30))]);
      if (first === 'aberta') {
        (window as unknown as { onStoneResult: (r: unknown) => boolean }).onStoneResult({ request_id: id, success: 'false', code: '-6', reason: '1016', message: 'Não autorizada' });
        await pending;
      }
      return first;
    };
    return { id, settle };
  }

  it('o cenário do auditor: resposta positiva presa, reserva liberada, gerente libera o risco, o aparelho B cobra, a resposta antiga chega ao A: bridge.pay NÃO é chamado', async () => {
    const { id, settle } = await delayedCharge();
    // A reserva é liberada com a resposta ainda em trânsito: o valor fica retido (a operação já está gravada).
    expect(central.release()).toEqual({ ok: true });
    expect(central.reserved()).toBe(true);
    // O gerente confere o extrato (sem cobrança) e tenta liberar na hora: o servidor segura, a maquininha ainda pode abrir.
    expect(await releaseStoneRisk(KEY, id, 0, '8642', REASON, deps())).toEqual({ ok: false, error: STONE_RISK_IN_TRANSIT });
    expect(central.reserved()).toBe(true);
    pass(FakeStoneCentral.START_HOLD_MS - 1);
    expect(await releaseStoneRisk(KEY, id, 0, '8642', REASON, deps())).toEqual({ ok: false, error: STONE_RISK_IN_TRANSIT });
    // Passado o prazo do servidor, a liberação vale e o aparelho B tem o saldo.
    pass(1);
    expect(await releaseStoneRisk(KEY, id, 0, '8642', REASON, deps())).toMatchObject({ ok: true });
    expect(central.reserved()).toBe(false);
    // A resposta antiga chega ao aparelho A: venceu. Nada é enviado à Stone.
    const first = await settle();
    expect(first).toMatchObject({ status: 'DECLINED', acquirer: 'STONE', reason: STONE_START_EXPIRED });
    expect(paid).toEqual([]);
  });

  it('o prazo do aparelho termina ANTES do prazo do servidor: enquanto a autorização ainda abre a maquininha, o gerente não tira a retenção', async () => {
    expect(STONE_START_VALID_MS).toBeLessThan(FakeStoneCentral.START_HOLD_MS / 2);
    const { id, settle } = await delayedCharge();
    expect(central.release()).toEqual({ ok: true });
    pass(STONE_START_VALID_MS - 1);
    expect(await releaseStoneRisk(KEY, id, 0, '8642', REASON, deps())).toEqual({ ok: false, error: STONE_RISK_IN_TRANSIT });
    // A resposta chega dentro da validade: a maquininha abre, com o valor AINDA retido no servidor (o aparelho B não cobra).
    expect(await settle()).toBe('aberta');
    expect(paid).toHaveLength(1);
    expect(central.reserved()).toBe(true);
  });

  it('no limite da validade (20 s) a autorização já não vale; um instante antes, vale', async () => {
    const a = await delayedCharge();
    pass(STONE_START_VALID_MS);
    expect(await a.settle()).toMatchObject({ status: 'DECLINED', reason: STONE_START_EXPIRED });
    expect(paid).toEqual([]);
    central = new FakeStoneCentral();
    const b = await delayedCharge();
    pass(STONE_START_VALID_MS - 1);
    expect(await b.settle()).toBe('aberta');
    expect(paid).toHaveLength(1);
  });

  it('vale o MAIOR tempo decorrido: aparelho suspenso (o monotônico parou), relógio de parede atrasado, relógio quebrado', async () => {
    const a = await delayedCharge();
    wall += 60_000; // suspenso: só o relógio de parede andou
    expect(await a.settle()).toMatchObject({ status: 'DECLINED', reason: STONE_START_EXPIRED });
    central = new FakeStoneCentral();
    const b = await delayedCharge();
    wall -= 3_600_000; // a hora do aparelho foi acertada para trás
    mono += 60_000;
    expect(await b.settle()).toMatchObject({ status: 'DECLINED', reason: STONE_START_EXPIRED });
    central = new FakeStoneCentral();
    const c = await delayedCharge();
    wall = Number.NaN;
    expect(await c.settle()).toMatchObject({ status: 'DECLINED', reason: STONE_START_EXPIRED });
    expect(paid).toEqual([]);
  });

  it('nova tentativa depois de falta de resposta: a validade conta do pedido que foi respondido', async () => {
    let calls = 0;
    const base = deps();
    const flaky = { ...base, fetch: async (url: string, init: never) => {
      calls += 1;
      if (calls === 1) { pass(STONE_START_VALID_MS + 5_000); return { ok: false, status: 503, text: async () => '' }; }
      return base.fetch(url, init);
    } } as ClaimDeps;
    const r = await authorizeStoneStart(KEY, ID, flaky, clock);
    expect(r).toMatchObject({ ok: true });
    expect((r as { stillValid: () => boolean }).stillValid()).toBe(true);
    pass(STONE_START_VALID_MS);
    expect((r as { stillValid: () => boolean }).stillValid()).toBe(false);
  });

  it('a porta confere a validade de novo no instante de abrir: autorização que venceu entre a resposta e o despacho não abre', async () => {
    const { setStoneStartGate } = await import('../lib/payments/drivers');
    for (const stillValid of [() => false, () => { throw new Error('relógio'); }]) {
      setStoneStartGate({ needed: () => true, report: async () => ({ ok: true, stillValid }) });
      n += 1;
      const r = await new StonePosDriver('SMARTPOS_EMBEDDED', null).charge({ ...REQ, request_id: `gate-exp-${n}` } as never);
      expect(r).toMatchObject({ status: 'DECLINED', acquirer: 'STONE', reason: STONE_START_GATE_EXPIRED });
    }
    expect(paid).toEqual([]);
  });

  it('cobrança JÁ despachada que retorna depois da liberação de risco continua sendo o retorno tardio de sempre (decisão do dono, sem mudança)', async () => {
    const { id, settle } = await delayedCharge();
    expect(await settle()).toBe('aberta');
    expect(central.release()).toEqual({ ok: true });
    pass(FakeStoneCentral.START_HOLD_MS);
    expect(await releaseStoneRisk(KEY, id, 0, '8642', REASON, deps())).toMatchObject({ ok: true });
    expect(central.reserved()).toBe(false);
    // O retorno tardio volta a reter o valor enquanto o saldo estiver livre.
    expect(await reportStoneNative(KEY, TOKEN, id, 2, 0, deps())).toMatchObject({ ok: true, pending: true, retained: true, covered: true });
  });
});

describe('rodada 14: liberação manual de risco e lista de valores retidos', () => {
  it('releaseStoneRisk: PIN e motivo conferidos no servidor; retorno pendente, versão antiga e PIN errado têm mensagem própria', async () => {
    central.status = 'released';
    central.retained = true;
    central.row = { native: ID, seen: 4, settled: 4, after: false, covered: false };
    expect(await releaseStoneRisk(KEY, ID, 4, '8642', 'curto', deps())).toMatchObject({ ok: false });
    expect(await releaseStoneRisk(KEY, ID, 4, 'abc', 'conferido no extrato da Stone', deps())).toMatchObject({ ok: false, pin: true });
    expect(central.log).toEqual([]);
    expect(await releaseStoneRisk(KEY, ID, 4, '0000', 'conferido no extrato da Stone', deps())).toMatchObject({ ok: false, pin: true });
    expect(await releaseStoneRisk(KEY, ID, 2, '8642', 'conferido no extrato da Stone', deps())).toEqual({ ok: false, error: STONE_RISK_STALE });
    expect(central.reserved()).toBe(true);
    const ok = await releaseStoneRisk(KEY, ID, 4, '8642', 'conferido no extrato da Stone', deps());
    expect(ok).toMatchObject({ ok: true });
    expect(central.reserved()).toBe(false);
    // Reenvio: o mesmo registro.
    expect(await releaseStoneRisk(KEY, ID, 4, '8642', 'conferido no extrato da Stone', deps())).toEqual(ok);
    central.row = { native: ID, seen: 6, settled: 4, after: true, covered: true };
    expect(await releaseStoneRisk(KEY, ID, 6, '8642', 'conferido no extrato da Stone', deps())).toEqual({ ok: false, error: STONE_RISK_PENDING });
    central.offline = true;
    expect(await releaseStoneRisk(KEY, ID, 6, '8642', 'conferido no extrato da Stone', deps())).toMatchObject({ ok: false });
    // 2xx que não prova nada não vira "liberado".
    expect(await releaseStoneRisk(KEY, ID, 4, '8642', 'conferido no extrato da Stone', deps(() => ({ status: 200, text: '<html>' })))).toMatchObject({ ok: false });
    expect(await releaseStoneRisk(KEY, ID, 4, '8642', 'conferido no extrato da Stone', deps(() => ({ status: 200, text: '"ok"' })))).toMatchObject({ ok: false });
  });

  it('listStoneRetained: lê a lista do servidor; resposta que não prova nada é "sem leitura" (null), nunca lista vazia', async () => {
    const row = { idempotency_key: KEY, order_id: ORDER, amount_cents: 15000, method: 'CREDIT', native_id: ID, seen_rev: 0, settled_rev: 0, pending: false, retained: true, retained_at: 'x', after_release: false, covered: false, overdue: true };
    expect(await listStoneRetained(null, deps(() => ({ status: 200, text: JSON.stringify([row]) })))).toEqual([
      { key: KEY, orderId: ORDER, amountCents: 15000, method: 'CREDIT', nativeId: ID, rev: 0, pending: false, retained: true, overdue: true, covered: false, afterRelease: false },
    ]);
    expect(await listStoneRetained(null, deps(() => ({ status: 200, text: '[]' })))).toEqual([]);
    // Codex em 5d64c76: a conta vai no pedido (o servidor filtra antes do limite de 200). Identificador que não é UUID não vai.
    const sent: unknown[] = [];
    const spy = (b: Record<string, unknown>) => { sent.push(b); return { status: 200, text: '[]' }; };
    await listStoneRetained('11111111-2222-4333-8444-555555555555', deps(spy));
    await listStoneRetained('o-local', deps(spy));
    await listStoneRetained(null, deps(spy));
    expect(sent).toEqual([{ p_order: '11111111-2222-4333-8444-555555555555' }, {}, {}]);
    for (const text of ['', '<html>', '{}', 'null', JSON.stringify([{ ...row, seen_rev: '0' }]), JSON.stringify([{ ...row, native_id: null }])]) {
      expect(await listStoneRetained(null, deps(() => ({ status: 200, text }))), text).toBeNull();
    }
    expect(await listStoneRetained(null, deps(() => ({ status: 503, text: '' })))).toBeNull();
    expect(await listStoneRetained(null, { ...deps(), config: async () => null })).toBeNull();
  });
});

describe('resposta do servidor (reportStoneNative)', () => {
  const call = (raw: (b: Record<string, unknown>) => { status: number; text: string }) => reportStoneNative(KEY, TOKEN, ID, 4, 4, deps(raw));
  const good = { idempotency_key: KEY, claim_status: 'open', seen_rev: 4, settled_rev: 4, pending: false, retained: false, after_release: false, covered: false };

  it('manda a chave, o operador, o segredo, o identificador nativo e as versões', async () => {
    let sent: Record<string, unknown> = {};
    const r = await call((b) => { sent = b; return { status: 200, text: JSON.stringify(good) }; });
    expect(sent).toEqual({ p_key: KEY, p_staff: 'staff-1', p_release_token: TOKEN, p_native_id: ID, p_seen_rev: 4, p_settled_rev: 4 });
    expect(r).toEqual({ ok: true, claimStatus: 'open', seen: 4, settled: 4, pending: false, retained: false, afterRelease: false, covered: false });
  });

  it('2xx que não prova nada (vazio, HTML de portal, outra chave, campos errados): sem resposta, tenta de novo', async () => {
    for (const text of ['', '<html>portal</html>', 'null', JSON.stringify({ ...good, idempotency_key: 'outra' }), JSON.stringify({ ...good, seen_rev: '4' }), JSON.stringify({ ...good, pending: 'false' })]) {
      expect(await call(() => ({ status: 200, text })), text).toMatchObject({ ok: false, transient: true });
    }
  });

  it('5xx, 401 e recusa sem SQLSTATE: sem resposta; TF005 e TF007 de reserva que não é Stone: nada a proteger; refund_required à parte', async () => {
    expect(await call(() => ({ status: 503, text: '' }))).toMatchObject({ ok: false, transient: true });
    expect(await call(() => ({ status: 401, text: '{}' }))).toMatchObject({ ok: false, transient: true });
    expect(await call(() => ({ status: 400, text: '<html>' }))).toMatchObject({ ok: false, transient: true });
    expect(await call(() => ({ status: 400, text: '{"code":"TF005","message":"x"}' }))).toMatchObject({ ok: false, skip: true, transient: false });
    expect(await call(() => ({ status: 400, text: '{"code":"TF007","message":"x"}' }))).toMatchObject({ ok: false, skip: true });
    expect(await call(() => ({ status: 400, text: '{"code":"TF007","message":"x","details":"refund_required rev=4"}' }))).toEqual({ ok: false, transient: false, refundRequired: true, error: STONE_CENTRAL_REFUND_REQUIRED });
    expect(await call(() => ({ status: 400, text: '{"code":"TF004","message":"x"}' }))).toMatchObject({ ok: false, transient: false });
    expect(await reportStoneNative(KEY, TOKEN, ID, 4, 4, { ...deps(), staff: async () => null })).toMatchObject({ ok: false, transient: true });
    expect(await reportStoneNative(KEY, TOKEN, ID, 4, 4, { ...deps(), config: async () => null })).toMatchObject({ ok: false, transient: true });
  });
});

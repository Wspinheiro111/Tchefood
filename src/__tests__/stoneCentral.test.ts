// @vitest-environment jsdom
/**
 * Auditoria #75, rodada 13 (P0-75-38): o que o aparelho relata ao servidor do livro nativo da Stone (stoneCentral.ts).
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
const { stoneEvidence } = await import('../lib/payments/drivers');
const {
  confirmStoneCentral, reportStoneNative, reportStoneSettled, stoneCentralTarget, syncStoneCentral,
  STONE_CENTRAL_PENDING, STONE_CENTRAL_REFUND_REQUIRED, STONE_RETURN_COVERED, STONE_RETURN_NOT_COVERED,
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
      if (!url.endsWith('/rpc/tchefood_report_stone_native')) return { ok: false, status: 404, text: async () => '{}' };
      if (raw) {
        const r = raw(body);
        return { ok: r.status < 300, status: r.status, text: async () => r.text };
      }
      const out = central.rpc(body);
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

  it('reserva já liberada e o saldo protegido ou livre: a trava passa a pedir o estorno e o valor volta a ficar reservado', async () => {
    central.status = 'released';
    central.protected = true;
    central.row = { native: ID, seen: 4, settled: 4, after: false, covered: false };
    nativeHold(6, { central: { token: TOKEN, native_id: ID, seen: 4, settled: 4 } });
    ledger.endLocalClaim(KEY);
    expect(await syncStoneCentral(deps())).toMatchObject({ reported: 1, uncovered: [] });
    expect(hold()).toMatchObject({ code: 'CLAIM_RELEASED', reason: STONE_RETURN_COVERED, central: { seen: 6, settled: 4, covered: true } });
    expect(central.reserved()).toBe(true);
    central.protected = false; // o prazo acaba: o retorno coberto continua reservando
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
  /** A saída completa de "não foi cobrado": relato, liberação (apaga o registro local da reserva), trava removida, confirmação. */
  async function leave() {
    const before = nativeHold(4);
    expect(await reportStoneSettled(before, deps())).toEqual({ ok: true });
    expect(central.release()).toEqual({ ok: true });
    ledger.endLocalClaim(KEY);
    const withSecret = hold()!;
    holds.purgeReviewHolds(ORDER);
    expect(hold()).toBeNull();
    await confirmStoneCentral(withSecret, deps());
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
  it('recusa comum (reserva liberada sem trava nem relato) e aprovação contraditória depois: o segredo da reserva terminada ainda serve (Codex em 23868da)', async () => {
    // A recusa comum: a reserva sai do servidor e o registro local é apagado; nunca houve trava.
    expect(central.release()).toEqual({ ok: true });
    ledger.endLocalClaim(KEY);
    expect(ledger.localClaim(KEY)).toBeNull();
    expect(central.reserved()).toBe(false);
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

describe('relato do encerramento antes da liberação (reportStoneSettled) e confirmação depois (confirmStoneCentral)', () => {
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
    expect(central.reserved()).toBe(true); // liberada, mas protegida
    await confirmStoneCentral(hold(), deps());
    expect(central.log).toEqual(['report 4/4', 'report 4/4', 'release', 'confirm 4/4']);
    expect(central.reserved()).toBe(false);
  });

  it('o servidor já sabe de uma versão mais nova pendente: a saída desta versão não vale', async () => {
    central.row = { native: ID, seen: 6, settled: 0, after: false, covered: false };
    expect(await reportStoneSettled(nativeHold(), deps())).toEqual({ ok: false, error: STONE_CENTRAL_PENDING });
  });

  it('depois da liberação, sem o estorno registrado: recusado (refund_required); com ele, aceito', async () => {
    central.status = 'released';
    central.row = { native: ID, seen: 6, settled: 4, after: true, covered: true };
    const h = nativeHold(6, { central: { token: TOKEN, native_id: ID, seen: 6, settled: 4, covered: true } });
    expect(await reportStoneSettled(h, deps())).toEqual({ ok: false, error: STONE_CENTRAL_REFUND_REQUIRED });
    central.refunded = true;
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

  it('a confirmação só vai com tudo encerrado; trava sem relato não confirma nada', async () => {
    await confirmStoneCentral(nativeHold(), deps());
    await confirmStoneCentral(nativeHold(6, { central: { token: TOKEN, native_id: ID, seen: 6, settled: 4 } }), deps());
    await confirmStoneCentral(null, deps());
    expect(central.log).toEqual([]);
  });
});

describe('resposta do servidor (reportStoneNative)', () => {
  const call = (raw: (b: Record<string, unknown>) => { status: number; text: string }) => reportStoneNative(KEY, TOKEN, ID, 4, 4, false, deps(raw));
  const good = { idempotency_key: KEY, claim_status: 'open', seen_rev: 4, settled_rev: 4, pending: false, protected: false, after_release: false, covered: false };

  it('manda a chave, o operador, o segredo, o identificador nativo e as versões', async () => {
    let sent: Record<string, unknown> = {};
    const r = await call((b) => { sent = b; return { status: 200, text: JSON.stringify(good) }; });
    expect(sent).toEqual({ p_key: KEY, p_staff: 'staff-1', p_release_token: TOKEN, p_native_id: ID, p_seen_rev: 4, p_settled_rev: 4, p_confirm: false });
    expect(r).toEqual({ ok: true, claimStatus: 'open', seen: 4, settled: 4, pending: false, protected: false, afterRelease: false, covered: false });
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
    expect(await call(() => ({ status: 400, text: '{"code":"TF007","message":"x","details":"refund_required"}' }))).toEqual({ ok: false, transient: false, refundRequired: true, error: STONE_CENTRAL_REFUND_REQUIRED });
    expect(await call(() => ({ status: 400, text: '{"code":"TF004","message":"x"}' }))).toMatchObject({ ok: false, transient: false });
    expect(await reportStoneNative(KEY, TOKEN, ID, 4, 4, false, { ...deps(), staff: async () => null })).toMatchObject({ ok: false, transient: true });
    expect(await reportStoneNative(KEY, TOKEN, ID, 4, 4, false, { ...deps(), config: async () => null })).toMatchObject({ ok: false, transient: true });
  });
});

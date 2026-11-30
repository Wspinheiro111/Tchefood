import { afterEach, describe, expect, it } from 'vitest';
import { FakeStoneLedger, type FakeEntry } from './stoneFakeLedger';
import { setReviewHold, clearReviewHold, getReviewHold, purgeReviewHolds } from '../lib/payments/reviewHolds';
import { acknowledgeStoneChargeChecked, stonePaymentMatches, StonePosDriver, stoneEvidence, type ChargeRequest, type StoneUnresolvedItem } from '../lib/payments/drivers';
import type { StoneDeepLinkRaw } from '../lib/payments/terminalGuard';

const g = globalThis as unknown as { window?: Record<string, unknown> };
afterEach(() => { delete g.window; });

let n = 0;
const base = { idempotency_key: 'k', method: 'DEBIT' as const, table_label: 'Mesa 1', description: 'x', order_id: 'o' };
const raw = (id: string, extra: Partial<StoneDeepLinkRaw> = {}): StoneDeepLinkRaw => ({
  request_id: id, order_matched: 'true', code: '0', success: 'true', amount: '100', atk: '1', nsu: '123456', authorization_code: '187607',
  brand: 'MASTERCARD', type: 'debit', terminal_serial: 'S1', ...extra,
});

/** Entrega um desfecho à cobrança e devolve o id (a ponte guarda a versão que a tela recebeu). */
async function charged(extra: Partial<StoneDeepLinkRaw> = {}) {
  const id = `ack-${++n}`;
  const acks: string[] = [];
  let ledger: Array<Record<string, unknown>> = [];
  g.window = { StoneBridge: { pay: () => undefined, known: () => false, unresolved: () => JSON.stringify(ledger), ack: (i: string, rev: string) => { acks.push(`${i}@${rev}`); return ack(i, rev); } } };
  let ack: (i: string, rev: string) => boolean = () => true;
  const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
  const req: ChargeRequest = { ...base, request_id: id, amount: 1 };
  const p = d.charge(req);
  (g.window.onStoneResult as (r: unknown) => boolean)({ ...raw(id, extra), rev: 1 });
  const result = await p;
  return { id, acks, result, setLedger: (l: Array<Record<string, unknown>>) => { ledger = l; }, setAck: (f: (i: string, rev: string) => boolean) => { ack = f; } };
}

describe('P0-75-31: ack recusado por retorno conflitante não libera a cobrança', () => {
  it('ack aceito e gravado: acked', async () => {
    const c = await charged();
    expect((await acknowledgeStoneChargeChecked(c.id, async () => true)).outcome).toBe('acked');
  });

  it('a ponte recusa o ack porque chegou outro retorno: refused, com a evidência dos dois retornos', async () => {
    const c = await charged();
    c.setAck(() => false);
    c.setLedger([{ id: c.id, request_id: c.id, idempotency_key: 'k', state: 'conflict', rev: 2, atk: '1', conflicts: [{ atk: '9', amount: '200' }] }]);
    const r = await acknowledgeStoneChargeChecked(c.id, async () => true);
    expect(r.outcome).toBe('refused');
    expect(r.evidence).toMatchObject({ atk: '1', conflito1_atk: '9', conflito1_amount: '200', ledger_state: 'conflict' });
  });

  it('versão nova no livro (rev mudou) também é recusa', async () => {
    const c = await charged();
    c.setAck(() => false);
    c.setLedger([{ id: c.id, request_id: c.id, idempotency_key: 'k', state: 'result', rev: 5 }]);
    expect((await acknowledgeStoneChargeChecked(c.id, async () => true)).outcome).toBe('refused');
  });

  it('livro ilegível depois do ack negado: refused (não se sabe o que há)', async () => {
    const c = await charged();
    c.setAck(() => false);
    (g.window!.StoneBridge as Record<string, unknown>).unresolved = () => 'lixo';
    expect((await acknowledgeStoneChargeChecked(c.id, async () => true)).outcome).toBe('refused');
  });

  it('desfecho ainda não gravado no aparelho: not_durable (a recuperação confere depois)', async () => {
    const c = await charged();
    c.setLedger([{ id: c.id, request_id: c.id, idempotency_key: 'k', state: 'result', rev: 1 }]);
    expect((await acknowledgeStoneChargeChecked(c.id, async () => false)).outcome).toBe('not_durable');
  });

  it('ack recusado e o item sumiu da lista (outra rotina o retirou): refused, nunca acked (P0-75-31)', async () => {
    const c = await charged();
    c.setAck(() => false);
    c.setLedger([]);
    const r = await acknowledgeStoneChargeChecked(c.id, async () => true);
    expect(r.outcome).toBe('refused');
    expect(r.evidence).toMatchObject({ ledger_item: 'absent' });
  });

  it('ack recusado e a ponte sumiu: refused (no_bridge)', async () => {
    const c = await charged();
    c.setAck(() => false);
    (g.window!.StoneBridge as Record<string, unknown>).unresolved = undefined;
    const r = await acknowledgeStoneChargeChecked(c.id, async () => true);
    expect(r.outcome).toBe('refused');
    expect(r.evidence).toMatchObject({ ledger_read: 'no_bridge' });
  });

  it('cobrança que não veio da Stone: not_stone', async () => {
    expect((await acknowledgeStoneChargeChecked('nao-existe', async () => true)).outcome).toBe('not_stone');
  });
});

describe('P1-75-27: até 50 retornos distintos entram na evidência', () => {
  it('evidência carrega todos os conflitos e o número descartado', () => {
    const conflicts = Array.from({ length: 50 }, (_, i) => ({ atk: `c${i}` }));
    const ev = stoneEvidence({ state: 'conflict', atk: '0', conflicts, conflicts_dropped: 3 });
    expect(ev.conflito50_atk).toBe('c49');
    expect(ev.conflitos_descartados).toBe('3');
  });
});

describe('P1-75-25: a recuperação confere comanda, adquirente e maquininha', () => {
  const item: StoneUnresolvedItem = { id: 'r', request_id: 'r', state: 'result', order_ref: 'o1', idempotency_key: 'k', transaction_type: 'debit', amount_cents: 100, ...raw('r'), rev: 1 };
  const pay = { status: 'APPROVED', amount: 1, method: 'DEBIT', nsu: '123456', authorization_code: '187607', order_id: 'o1', acquirer: 'STONE', terminal_serial: 'S1' };
  it('tudo igual confere', () => expect(stonePaymentMatches(item, pay)).toBe(true));
  it('outra comanda não confere', () => expect(stonePaymentMatches(item, { ...pay, order_id: 'o2' })).toBe(false));
  it('outra adquirente não confere', () => expect(stonePaymentMatches(item, { ...pay, acquirer: 'MERCADO_PAGO' })).toBe(false));
  it('outra maquininha não confere', () => expect(stonePaymentMatches(item, { ...pay, terminal_serial: 'S2' })).toBe(false));
  it('pagamento sem serial não confere', () => expect(stonePaymentMatches(item, { ...pay, terminal_serial: null })).toBe(false));
  it('conflitos descartados nunca conferem', () => expect(stonePaymentMatches({ ...item, conflicts_dropped: 1 }, pay)).toBe(false));
});

describe('P0-75-34 / P1-75-36 / P2-75-09: nenhuma autorização encerra pendência cuja evidência mudou depois da conferência', () => {
  const holdBase = { order_id: 'o-d', amount: 1, reason: 'x', code: 'STONE_RECOVERED_CONFLICT', method: 'CREDIT' as const, acquirer: 'STONE' as const, terminal_id: null, terminal_serial: null, idempotency_key: 'KD', item_ids: [] };
  const item = (rev: number, extra: Record<string, unknown> = { conflicts_dropped: 3 }) => ({ id: 'r9', request_id: 'r9', state: 'conflict', rev, idempotency_key: 'KD', ...extra });
  const evidenceAt = (rev: number, extra?: Record<string, unknown>) => stoneEvidence(item(rev, extra) as unknown as Partial<StoneUnresolvedItem>);
  const ex = (rev: number) => ({ ledger_id: 'r9', ledger_rev: String(rev) });
  /** Livro simulado (stoneFakeLedger.ts) com a pendência r9/KD em conflito na versão `rev`; `entry` troca o resto. */
  function bridge(rev: number, entry: Partial<FakeEntry> = { dropped: 3 }): FakeStoneLedger {
    const f = new FakeStoneLedger();
    f.put({ id: 'r9', key: 'KD', state: 'conflict', rev, ...entry });
    g.window = { StoneBridge: f.bridge() };
    return f;
  }
  afterEach(() => purgeReviewHolds('o-d'));

  it('a evidência da trava guarda o identificador e a versão do livro', () => {
    expect(evidenceAt(4)).toMatchObject({ ledger_id: 'r9', ledger_rev: '4', conflitos_descartados: '3' });
  });

  it('autorizada, com a versão conferida igual à do livro: o livro encerra exatamente essa versão (com a chave, como gerente) e a trava sai', () => {
    const f = bridge(4);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(true);
    expect(f.settleCalls).toHaveLength(1);
    expect(f.settleCalls[0]).toMatch(/^r9\|KD@4:gerente:Trava STONE_RECOVERED_CONFLICT da comanda o-d liberada no caixa pelo gerente/);
    expect(getReviewHold('o-d')).toBeNull();
  });

  it('o livro foi para a versão 5 depois da conferência da 4: nada é encerrado, a trava fica e passa a mostrar a 5', () => {
    const f = bridge(5);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
    expect(getReviewHold('o-d')?.evidence).toMatchObject({ ledger_id: 'r9', ledger_rev: '5' });
  });

  it('a recuperação atualizou a PRÓPRIA trava para a versão 5 durante a conferência da 4: a autorização antiga é recusada', () => {
    const f = bridge(5);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    const examined = ex(4); // capturada quando a conferência começou
    setReviewHold({ ...holdBase, evidence: evidenceAt(5) }); // recuperação periódica
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined })).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
    expect(getReviewHold('o-d')).not.toBeNull();
    // Uma nova conferência, começada na versão 5, vale.
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(5) })).toBe(true);
    expect(f.settleCalls[0]).toMatch(/^r9\|KD@5:gerente:/);
  });

  it('autorizada mas sem a versão conferida: nada é encerrado e a trava fica', () => {
    const f = bridge(4);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    expect(clearReviewHold('o-d', 'KD', { authorized: true })).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
  });

  it('ponte ausente: trava preservada (indeterminado não é "pode sair")', () => {
    g.window = {};
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    expect(getReviewHold('o-d')).not.toBeNull();
  });

  it('ponte sem settle/status, lista ilegível, exceção ou recusa do livro: trava preservada', () => {
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    g.window = { StoneBridge: { unresolved: () => JSON.stringify([item(4)]) } };
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    let f = bridge(4);
    f.rawUnresolved = 'lixo';
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
    // settle() lança sem ter encerrado nada: a consulta não confirma.
    f = bridge(4);
    (g.window!.StoneBridge as Record<string, unknown>).settle = () => { throw new Error('boom'); };
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    // O livro recusa (não gravou).
    f = bridge(4);
    f.saveFails = true;
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    expect(f.settleCalls).toHaveLength(1);
    expect(getReviewHold('o-d')?.code).toBe('STONE_RECOVERED_CONFLICT');
  });

  // Rodadas 11 e 12 (P1-75-37): ausência do livro NÃO confirma nada. A confirmação explícita (settle + status) está em
  // stoneHoldRelease.test.ts.
  it('pendência excepcional que já não existe no livro lido, sem confirmação do encerramento: a trava fica', () => {
    const f = bridge(4);
    f.entries = [];
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
    expect(getReviewHold('o-d')).not.toBeNull();
  });

  it('liberação genérica, sem autorização do gerente: a trava EXCEPCIONAL continua e nada é encerrado (P1-75-36)', () => {
    const f = bridge(4);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    expect(clearReviewHold('o-d', 'KD')).toBe(false);
    expect(clearReviewHold('o-d', 'KD', { examined: ex(4) })).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
    expect(getReviewHold('o-d')).not.toBeNull();
  });

  describe('conflito COMUM (sem descarte nem saturação): a versão conferida vale do mesmo jeito (P0-75-34)', () => {
    const plainEv = (rev: number) => evidenceAt(rev, {});
    it('conferiu a 4, a trava foi atualizada para a 5: a autorização antiga NÃO libera', () => {
      const f = bridge(5, {});
      setReviewHold({ ...holdBase, evidence: plainEv(5) });
      expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
      expect(getReviewHold('o-d')).not.toBeNull();
    });
    it('a recuperação já deu o ack da 5 (livro sem a pendência) e a conferência era da 4: a trava fica', () => {
      const f = bridge(5, {});
      expect(f.ack('r9', '5')).toBe(true);
      setReviewHold({ ...holdBase, evidence: plainEv(5) });
      expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
      expect(f.settleCalls).toHaveLength(0);
    });
    it('a trava ainda mostra a 4 mas o livro já está na 5: recusa e passa a mostrar a 5', () => {
      bridge(5, {});
      setReviewHold({ ...holdBase, evidence: plainEv(4) });
      expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
      expect(getReviewHold('o-d')?.evidence).toMatchObject({ ledger_rev: '5' });
    });
    it('sem a versão conferida a autorização não vale', () => {
      bridge(4, {});
      setReviewHold({ ...holdBase, evidence: plainEv(4) });
      expect(clearReviewHold('o-d', 'KD', { authorized: true })).toBe(false);
    });
    it('livro ilegível com autorização: a trava fica', () => {
      g.window = { StoneBridge: { unresolved: () => '[{}]' } };
      setReviewHold({ ...holdBase, evidence: plainEv(4) });
      expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    });
    it('autorização válida e versão correspondente: o livro encerra essa versão e a trava sai', () => {
      const f = bridge(4, {});
      setReviewHold({ ...holdBase, evidence: plainEv(4) });
      expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(true);
      expect(f.get('r9')).toMatchObject({ state: 'delivered', resolvedRev: 4 });
    });
  });

  it('lista nativa estruturalmente inválida ([{}]) ou livro sem a pendência com versão local desatualizada: a trava excepcional fica (P1-75-37)', () => {
    let f = bridge(4);
    f.rawUnresolved = '[{}]';
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
    f = bridge(5);
    f.entries = [];
    setReviewHold({ ...holdBase, evidence: evidenceAt(5) });
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(4) })).toBe(false);
    expect(f.settleCalls).toHaveLength(0);
    expect(getReviewHold('o-d')).not.toBeNull();
  });

  it('trava cuja operação o livro não conhece e sem evidência nativa (Stone Connect pela nuvem): sai sem encerrar nada', () => {
    const f = bridge(4);
    setReviewHold({ ...holdBase, idempotency_key: 'KE', evidence: { atk: '1' } });
    expect(clearReviewHold('o-d', 'KE', { authorized: true })).toBe(true);
    expect(f.settleCalls).toHaveLength(0);
  });

  it('impressões saturadas seguem a mesma regra (versão conferida)', () => {
    const sat = (rev: number) => ({ id: 'r9', request_id: 'r9', state: 'conflict', rev, idempotency_key: 'KD', fingerprints_saturated: true });
    const f = bridge(8, { saturated: true });
    const ev = stoneEvidence(sat(7) as unknown as Partial<StoneUnresolvedItem>);
    expect(ev).toMatchObject({ impressoes_saturadas: 'true', ledger_rev: '7' });
    setReviewHold({ ...holdBase, evidence: ev });
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(7) })).toBe(false); // livro já na 8
    expect(f.settleCalls).toHaveLength(0);
    expect(clearReviewHold('o-d', 'KD', { authorized: true, examined: ex(8) })).toBe(true);
    expect(f.settleCalls.map((c) => c.split(':')[0])).toEqual(['r9|KD@8']);
    expect(stonePaymentMatches({ id: 'r', request_id: 'r', state: 'result', fingerprints_saturated: true } as StoneUnresolvedItem, { status: 'APPROVED', amount: 1, method: 'DEBIT', nsu: '1', authorization_code: '1', order_id: 'o1', acquirer: 'STONE', terminal_serial: 'S1' })).toBe(false);
  });
});

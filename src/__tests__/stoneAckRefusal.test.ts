import { afterEach, describe, expect, it } from 'vitest';
import { setReviewHold, clearReviewHold, getReviewHold } from '../lib/payments/reviewHolds';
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
    c.setLedger([{ id: c.id, request_id: c.id, state: 'conflict', rev: 2, atk: '1', conflicts: [{ atk: '9', amount: '200' }] }]);
    const r = await acknowledgeStoneChargeChecked(c.id, async () => true);
    expect(r.outcome).toBe('refused');
    expect(r.evidence).toMatchObject({ atk: '1', conflito1_atk: '9', conflito1_amount: '200', ledger_state: 'conflict' });
  });

  it('versão nova no livro (rev mudou) também é recusa', async () => {
    const c = await charged();
    c.setAck(() => false);
    c.setLedger([{ id: c.id, request_id: c.id, state: 'result', rev: 5 }]);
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
    c.setLedger([{ id: c.id, request_id: c.id, state: 'result', rev: 1 }]);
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

describe('P0-75-34 / P2-75-09: resolução excepcional só da versão que o gerente conferiu, e só com autorização', () => {
  const holdBase = { order_id: 'o-d', amount: 1, reason: 'x', code: 'STONE_RECOVERED_CONFLICT', method: 'CREDIT' as const, acquirer: 'STONE' as const, terminal_id: null, terminal_serial: null, idempotency_key: 'KD', item_ids: [] };
  const item = (rev: number) => ({ id: 'r9', request_id: 'r9', state: 'conflict', rev, idempotency_key: 'KD', conflicts_dropped: 3 });
  function bridge(rev: () => number, resolveOk = true) {
    const calls: string[] = [];
    g.window = { StoneBridge: { unresolved: () => JSON.stringify([item(rev())]), resolve: (id: string, r: string, note: string) => { calls.push(`${id}@${r}:${note}`); return resolveOk; } } };
    return calls;
  }
  const evidenceAt = (rev: number) => stoneEvidence(item(rev) as unknown as Partial<StoneUnresolvedItem>);

  it('a evidência da trava guarda o identificador e a versão do livro que o gerente vai conferir', () => {
    expect(evidenceAt(4)).toMatchObject({ ledger_id: 'r9', ledger_rev: '4', conflitos_descartados: '3' });
  });

  it('liberação autorizada da mesma versão: a ponte resolve exatamente a versão conferida', () => {
    const calls = bridge(() => 4);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    clearReviewHold('o-d', 'KD', { authorized: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^r9@4:Gerente liberou a trava/);
    expect(getReviewHold('o-d')).toBeNull();
  });

  it('o livro foi para a versão 5 depois da conferência da 4: a ponte NÃO é chamada e a trava volta com a evidência nova', () => {
    const calls = bridge(() => 5);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    clearReviewHold('o-d', 'KD', { authorized: true });
    expect(calls).toHaveLength(0);
    const back = getReviewHold('o-d');
    expect(back?.evidence).toMatchObject({ ledger_id: 'r9', ledger_rev: '5' });
    clearReviewHold('o-d');
  });

  it('a ponte recusa a resolução: a trava NÃO sai de vez', () => {
    const calls = bridge(() => 4, false);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    clearReviewHold('o-d', 'KD', { authorized: true });
    expect(calls).toHaveLength(1);
    expect(getReviewHold('o-d')?.code).toBe('STONE_RECOVERED_CONFLICT');
    clearReviewHold('o-d');
  });

  it('liberação genérica, sem autorização do gerente: nenhuma resolução excepcional', () => {
    const calls = bridge(() => 4);
    setReviewHold({ ...holdBase, evidence: evidenceAt(4) });
    clearReviewHold('o-d', 'KD');
    expect(calls).toHaveLength(0);
  });

  it('trava antiga, sem identificador e versão na evidência: não resolve e volta com a versão atual para conferir', () => {
    const calls = bridge(() => 4);
    setReviewHold({ ...holdBase, evidence: { conflitos_descartados: '3' } });
    clearReviewHold('o-d', 'KD', { authorized: true });
    expect(calls).toHaveLength(0);
    expect(getReviewHold('o-d')?.evidence).toMatchObject({ ledger_rev: '4' });
    clearReviewHold('o-d');
  });

  it('trava sem retornos descartados nem impressões saturadas nunca aciona a ponte', () => {
    const calls = bridge(() => 4);
    setReviewHold({ ...holdBase, idempotency_key: 'KE', evidence: { atk: '1' } });
    clearReviewHold('o-d', 'KE', { authorized: true });
    expect(calls).toHaveLength(0);
  });

  it('impressões saturadas também exigem a resolução do gerente e a versão conferida', () => {
    const calls: string[] = [];
    g.window = { StoneBridge: { unresolved: () => JSON.stringify([{ id: 'r9', request_id: 'r9', state: 'conflict', rev: 7, idempotency_key: 'KD', fingerprints_saturated: true }]), resolve: (id: string, r: string) => { calls.push(`${id}@${r}`); return true; } } };
    const ev = stoneEvidence({ id: 'r9', state: 'conflict', rev: 7, fingerprints_saturated: true });
    expect(ev).toMatchObject({ impressoes_saturadas: 'true', ledger_rev: '7' });
    setReviewHold({ ...holdBase, evidence: ev });
    clearReviewHold('o-d', 'KD', { authorized: true });
    expect(calls).toEqual(['r9@7']);
    expect(stonePaymentMatches({ id: 'r', request_id: 'r', state: 'result', fingerprints_saturated: true } as StoneUnresolvedItem, { status: 'APPROVED', amount: 1, method: 'DEBIT', nsu: '1', authorization_code: '1', order_id: 'o1', acquirer: 'STONE', terminal_serial: 'S1' })).toBe(false);
  });
});

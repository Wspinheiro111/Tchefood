import { afterEach, describe, expect, it } from 'vitest';
import { setReviewHold, clearReviewHold } from '../lib/payments/reviewHolds';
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

describe('P1-75-27: liberar a trava com retornos descartados encerra a pendência na ponte', () => {
  it('chama resolve da ponte com a versão e uma nota; trava sem descartados não chama', () => {
    const calls: string[] = [];
    g.window = { StoneBridge: { unresolved: () => JSON.stringify([{ id: 'r9', request_id: 'r9', state: 'conflict', rev: 4, idempotency_key: 'KD', conflicts_dropped: 3 }]), resolve: (id: string, rev: string, note: string) => { calls.push(`${id}@${rev}:${note}`); return true; } } };
    const base = { order_id: 'o-d', amount: 1, reason: 'x', code: 'STONE_RECOVERED_CONFLICT', method: 'CREDIT' as const, acquirer: 'STONE' as const, terminal_id: null, terminal_serial: null, idempotency_key: 'KD', item_ids: [] };
    setReviewHold({ ...base, evidence: { conflitos_descartados: '3' } });
    clearReviewHold('o-d', 'KD');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^r9@4:Gerente liberou a trava/);
    setReviewHold({ ...base, idempotency_key: 'KE', evidence: { atk: '1' } });
    clearReviewHold('o-d', 'KE');
    expect(calls).toHaveLength(1);
  });
});

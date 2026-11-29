import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTcheStore, type PickupLine } from '../store/useTcheStore';
import { chargePickupOrder } from '../lib/pickupCharge';
import { clearReviewHold, getReviewHold } from '../lib/payments/reviewHolds';

// P0-75-31 / P2-75-09: a venda de retirada (senha) com a Stone não libera a cobrança quando o ack é recusado por conflito.
const st = () => useTcheStore.getState();
const g = globalThis as unknown as { window?: Record<string, unknown> };
const line = (code: string): PickupLine => ({ product_id: st().products.find((p) => p.code === code)!.id, quantity: 1, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' });

function bridge(kind: 'approved' | 'declined', ackOk: boolean) {
  const acks: string[] = [];
  let rid = '';
  let amountCents = 0;
  g.window = {
    StoneBridge: {
      known: () => false,
      pay: (json: string) => {
        const p = JSON.parse(json) as { request_id: string; amount_cents: number };
        rid = p.request_id; amountCents = p.amount_cents;
        setTimeout(() => {
          const ok = { request_id: rid, order_matched: 'true', rev: 1, code: '0', success: 'true', amount: String(amountCents), atk: '9', nsu: '123456', authorization_code: '187607', brand: 'VISA', type: 'credit', installment_count: '1', terminal_serial: 'S1' };
          const no = { request_id: rid, order_matched: 'true', rev: 1, success: 'false', reason: '1016', response_code: '-6', code: '-6' };
          (g.window!.onStoneResult as (r: unknown) => boolean)(kind === 'approved' ? ok : no);
        }, 0);
      },
      ack: (id: string, rev: string) => { acks.push(`${id}@${rev}`); return ackOk; },
      unresolved: () => JSON.stringify(ackOk ? [] : [{ id: rid, request_id: rid, state: 'conflict', rev: 2, conflicts: [{ atk: 'OUTRO', amount: '1' }] }]),
    },
  };
  return acks;
}

beforeEach(() => { st().resetDemo(); expect(st().login('4444').ok).toBe(true); });
afterEach(() => { delete g.window; });

async function newOrder() {
  const r = st().createPickupOrder({ lines: [line('301')], fulfillment: 'TAKEOUT', customerName: 'Ana' });
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

describe('retirada: ack da Stone recusado', () => {
  it('aprovado e ack aceito: venda fecha normalmente', async () => {
    const o = await newOrder();
    bridge('approved', true);
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('APPROVED');
    expect(getReviewHold(o.id)).toBeNull();
  });

  it('aprovado, mas a ponte recusa o ack por retorno conflitante: trava a conta, com a evidência', async () => {
    const o = await newOrder();
    bridge('approved', false);
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('MANUAL_REVIEW');
    const hold = getReviewHold(o.id);
    expect(hold?.code).toBe('STONE_RESULT_CHANGED');
    expect(hold?.evidence).toMatchObject({ conflito1_atk: 'OUTRO' });
    clearReviewHold(o.id);
  });

  it('recusada, mas a ponte recusa o ack por retorno conflitante: NÃO libera, trava a conta', async () => {
    const o = await newOrder();
    bridge('declined', false);
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('MANUAL_REVIEW');
    expect(getReviewHold(o.id)?.code).toBe('STONE_RESULT_CHANGED');
    clearReviewHold(o.id);
  });

  it('recusada e ack aceito: recusa normal, sem trava', async () => {
    const o = await newOrder();
    bridge('declined', true);
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('DECLINED');
    expect(getReviewHold(o.id)).toBeNull();
  });
});

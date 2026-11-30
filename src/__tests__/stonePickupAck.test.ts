import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Sem IndexedDB neste ambiente: o desfecho "gravado no aparelho" é simulado (a falha de gravação tem teste próprio).
const persisted = { ok: true };
vi.mock('../store/useTcheStore', async (orig) => ({
  ...(await orig<typeof import('../store/useTcheStore')>()),
  awaitPersisted: async () => persisted.ok,
}));

// A reserva financeira (claim) é observada: nos desfechos travados NUNCA se libera (noCharge) a reserva da cobrança.
const claimCalls = { noCharge: 0, settle: 0 };
vi.mock('../lib/payments/claimFlow', async (orig) => {
  const real = await orig<typeof import('../lib/payments/claimFlow')>();
  return {
    ...real,
    startPaymentClaim: async (...a: Parameters<typeof real.startPaymentClaim>) => {
      const r = await real.startPaymentClaim(...a);
      if (!r.ok) return r;
      const h = r.handle;
      return { ...r, handle: { ...h, noCharge: (w: string) => { claimCalls.noCharge++; h.noCharge(w); }, settle: () => { claimCalls.settle++; h.settle(); } } };
    },
  };
});

import { useTcheStore, type PickupLine } from '../store/useTcheStore';
import { chargePickupOrder } from '../lib/pickupCharge';
import { purgeReviewHolds, getReviewHold } from '../lib/payments/reviewHolds';
import { recoverStoneUnresolved } from '../lib/payments/drivers';

// P0-75-31 / P2-75-09: a venda de retirada (senha) com a Stone não libera a cobrança quando o ack é recusado por conflito.
const st = () => useTcheStore.getState();
const g = globalThis as unknown as { window?: Record<string, unknown> };
const line = (code: string): PickupLine => ({ product_id: st().products.find((p) => p.code === code)!.id, quantity: 1, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' });

function bridge(kind: 'approved' | 'declined', ackOk: boolean, ledger?: () => unknown[]) {
  const acks: string[] = [];
  let rid = '';
  let amountCents = 0;
  let idem = '';
  g.window = {
    StoneBridge: {
      known: () => false,
      pay: (json: string) => {
        const p = JSON.parse(json) as { request_id: string; amount_cents: number; idempotency_key: string };
        rid = p.request_id; amountCents = p.amount_cents; idem = p.idempotency_key;
        setTimeout(() => {
          const ok = { request_id: rid, order_matched: 'true', rev: 1, code: '0', success: 'true', amount: String(amountCents), atk: '9', nsu: '123456', authorization_code: '187607', brand: 'VISA', type: 'credit', installment_count: '1', terminal_serial: 'S1' };
          const no = { request_id: rid, order_matched: 'true', rev: 1, success: 'false', reason: '1016', response_code: '-6', code: '-6' };
          (g.window!.onStoneResult as (r: unknown) => boolean)(kind === 'approved' ? ok : no);
        }, 0);
      },
      ack: (id: string, rev: string) => { acks.push(`${id}@${rev}`); return ackOk; },
      unresolved: () => ledger ? JSON.stringify(ledger()) : JSON.stringify(ackOk ? [] : [{ id: rid, request_id: rid, idempotency_key: idem, state: 'conflict', rev: 2, conflicts: [{ atk: 'OUTRO', amount: '1' }] }]),
    },
  };
  return acks;
}

beforeEach(() => { claimCalls.noCharge = 0; claimCalls.settle = 0; persisted.ok = true; st().resetDemo(); expect(st().login('4444').ok).toBe(true); });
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
    expect(claimCalls.noCharge).toBe(0); // a reserva da cobrança não foi liberada
    const hold = getReviewHold(o.id);
    expect(hold?.code).toBe('STONE_RESULT_CHANGED');
    expect(hold?.evidence).toMatchObject({ conflito1_atk: 'OUTRO' });
    purgeReviewHolds(o.id);
  });

  it('recusada, mas a ponte recusa o ack por retorno conflitante: NÃO libera, trava a conta', async () => {
    const o = await newOrder();
    bridge('declined', false);
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('MANUAL_REVIEW');
    expect(claimCalls.noCharge).toBe(0); // a reserva da cobrança não foi liberada
    expect(getReviewHold(o.id)?.code).toBe('STONE_RESULT_CHANGED');
    purgeReviewHolds(o.id);
  });

  it('recusada e ack aceito: recusa normal, sem trava', async () => {
    const o = await newOrder();
    bridge('declined', true);
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('DECLINED');
    expect(getReviewHold(o.id)).toBeNull();
  });

  // P0-75-31 residual: item ausente da lista NÃO prova o ack (a recuperação periódica pode tê-lo retirado de uma versão nova).
  it('ack recusado e o item já não está na lista (retirado pela recuperação): NÃO libera, trava a conta', async () => {
    const o = await newOrder();
    bridge('declined', false, () => []);
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('MANUAL_REVIEW');
    expect(claimCalls.noCharge).toBe(0); // a reserva da cobrança não foi liberada
    expect(getReviewHold(o.id)?.code).toBe('STONE_RESULT_CHANGED');
    purgeReviewHolds(o.id);
  });

  it('ack recusado e a ponte sumiu: NÃO libera, trava a conta', async () => {
    const o = await newOrder();
    bridge('approved', false);
    (g.window!.StoneBridge as Record<string, unknown>).unresolved = undefined;
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('MANUAL_REVIEW');
    expect(claimCalls.noCharge).toBe(0); // a reserva da cobrança não foi liberada
    expect(getReviewHold(o.id)?.evidence).toMatchObject({ ledger_read: 'no_bridge' });
    purgeReviewHolds(o.id);
  });

  it('desfecho que não ficou gravado no aparelho: recusa NÃO libera a reserva', async () => {
    const o = await newOrder();
    bridge('declined', true);
    persisted.ok = false;
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    expect(r.status).toBe('MANUAL_REVIEW');
    expect(claimCalls.noCharge).toBe(0); // a reserva da cobrança não foi liberada
    expect(getReviewHold(o.id)?.code).toBe('STONE_RESULT_CHANGED');
    purgeReviewHolds(o.id);
  });

  it('a recuperação periódica não disputa a cobrança que a tela está finalizando', async () => {
    const o = await newOrder();
    let rev2Acked = 0;
    let rid = '';
    bridge('declined', true);
    const b = g.window!.StoneBridge as Record<string, (...a: unknown[]) => unknown>;
    const basePay = b.pay!;
    b.pay = (json: unknown) => { rid = (JSON.parse(String(json)) as { request_id: string }).request_id; basePay(json); };
    b.ack = (id: unknown, rev: unknown) => { void id; void rev; return false; };
    b.unresolved = () => JSON.stringify([{ id: rid, request_id: rid, state: 'conflict', rev: 3, order_ref: o.id, idempotency_key: 'K', transaction_type: 'credit', amount_cents: 100, conflicts: [{ atk: 'X' }] }]);
    const holds: unknown[] = [];
    const racing = (async () => {
      // Enquanto a tela finaliza (depois da entrega do resultado), a recuperação roda.
      await new Promise((r) => setTimeout(r, 5));
      await recoverStoneUnresolved({ hold: (h) => holds.push(h), durable: async () => true, findPayment: () => null });
      rev2Acked++;
    })();
    const r = await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false });
    await racing;
    expect(rev2Acked).toBe(1);
    expect(holds).toHaveLength(0); // a recuperação não criou trava nem deu ack enquanto a tela finalizava
    expect(r.status).toBe('MANUAL_REVIEW'); // e a tela, com o ack recusado, também não liberou
    purgeReviewHolds(o.id);
  });
});

// P2-75-09: o checkout (sem teste de render) tem a mesma regra da retirada: com ack não confirmado, o bloco devolve
// ANTES de qualquer noCharge. Guarda estrutural sobre o código da tela, até existir teste de render.
describe('checkout: ack recusado nunca libera a reserva (guarda estrutural)', () => {
  it('a recusa só chama noCharge depois do bloco que devolve MANUAL_REVIEW quando o ack não prossegue', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../screens/CheckoutScreen.tsx', import.meta.url), 'utf8');
    const guard = src.indexOf('if (!stoneAckProceeds(declinedAck.outcome)) {');
    const release = src.indexOf('noCharge(`Maquininha recusou');
    expect(guard).toBeGreaterThan(0);
    expect(release).toBeGreaterThan(guard);
    const block = src.slice(guard, release);
    expect(block).toMatch(/setReviewHold\(/);
    expect(block).toMatch(/settleClaim\(\);[\s\S]*return;/);
    expect(block).toMatch(/STONE_RESULT_CHANGED/);
    expect(block).not.toMatch(/noCharge\(/);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

// P0-75-20 / Codex P1: o ack só vale com a trava gravada de verdade no aparelho.
const state = { unsaved: false };
vi.mock('../lib/payments/reviewHolds', async (orig) => ({
  ...(await orig<typeof import('../lib/payments/reviewHolds')>()),
  reviewHoldsUnsaved: () => state.unsaved,
}));

import { recoverStoneUnresolved } from '../lib/payments/drivers';

const g = globalThis as unknown as { window?: Record<string, unknown> };
afterEach(() => { delete g.window; state.unsaved = false; });

const item = { id: 'd1', state: 'result', request_id: 'd1', order_ref: 'ord', idempotency_key: 'KD', transaction_type: 'credit', amount_cents: 5000, rev: 2 };

describe('recuperação da Stone só confirma depois de a trava ficar gravada', () => {
  it('trava só em memória (armazenamento cheio ou bloqueado): sem ack, a pendência continua e reaparece', async () => {
    const acked: string[] = [];
    g.window = { StoneBridge: { unresolved: () => JSON.stringify([item]), ack: (id: string, rev: string) => { acked.push(`${id}@${rev}`); return true; } } };
    state.unsaved = true;
    const holds: unknown[] = [];
    expect((await recoverStoneUnresolved((h) => holds.push(h))).recovered).toBe(1);
    expect(holds).toHaveLength(1);
    expect(acked).toEqual([]); // ainda não gravou: nada de ack
    state.unsaved = false; // o armazenamento voltou: a próxima verificação grava e confirma
    await recoverStoneUnresolved((h) => holds.push(h));
    expect(acked).toEqual(['d1@2']);
  });
});

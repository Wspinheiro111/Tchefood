import { describe, expect, it } from 'vitest';
import { brandFromScheme, replyFor, validKey, validateCharge, validateCancel, validateReconcile, ChargeInputError, type StoneChargeRow } from '../stone-charge/charge';

const UUID = 'f0f0f0f0-0000-4000-8000-000000000001';
const base: StoneChargeRow = {
  id: UUID, tenant_id: UUID, idempotency_key: 'k1', order_id: UUID, terminal_id: UUID, external_terminal_id: 'STONE-01', method: 'CREDIT', amount_cents: 1000,
  status: 'creating', external_order_id: null, external_charge_id: null, nsu: null, authorization_code: null, card_brand: null, paid_amount_cents: null,
  raw_status: null, raw_status_detail: null, created_by: UUID, dispatched_at: null, cancel_reason: null, cancel_requested_by: null, cancel_requested_at: null, closed_at: null, created_at: '2026-11-29T00:00:00Z',
};

describe('stone-charge: regras puras', () => {
  it('bandeira só das que o app conhece', () => {
    expect(brandFromScheme('Visa')).toBe('VISA');
    expect(brandFromScheme(' MASTER ')).toBe('MASTERCARD');
    expect(brandFromScheme('mastercard')).toBe('MASTERCARD');
    expect(brandFromScheme('elo')).toBe('ELO');
    for (const other of ['amex', 'hipercard', '', null, undefined]) expect(brandFromScheme(other as string | null)).toBeNull();
  });

  it('chave: até 50 caracteres, sem o sufixo de encerramento', () => {
    expect(validKey('abc-123_X')).toBe(true);
    expect(validKey('a'.repeat(50))).toBe(true);
    for (const bad of ['', 'a'.repeat(51), 'a b', 'x-cancel', 'x-cancel-2', 7, null]) expect(validKey(bad)).toBe(false);
  });

  it('validação da criação: valor em centavos inteiros, forma crédito/débito, operador uuid', () => {
    const ok = { idempotency_key: 'k1', order_id: UUID, amount_cents: 1000, method: 'CREDIT', staff_id: UUID };
    expect(validateCharge(ok)).toMatchObject({ amount_cents: 1000, method: 'CREDIT' });
    for (const bad of [{ amount_cents: 10.5 }, { amount_cents: 0 }, { amount_cents: -1 }, { amount_cents: 10_000_001 }, { method: 'PIX' }, { method: 'credit' }, { order_id: 'x' }, { staff_id: 'x' }, { idempotency_key: 'a b' }]) {
      expect(() => validateCharge({ ...ok, ...bad } as never)).toThrow(ChargeInputError);
    }
  });

  it('encerramento e conferência exigem o que o banco confere', () => {
    expect(validateCancel({ reason: 'timeout' })).toEqual({ reason: 'timeout', staff_id: null });
    expect(() => validateCancel({ reason: 'operator' })).toThrow(ChargeInputError);
    expect(() => validateCancel({ reason: 'outro' })).toThrow(ChargeInputError);
    const rec = { idempotency_key: 'k1', staff_id: UUID, manager_pin: '1234', reason_text: 'conferido no portal' };
    expect(validateReconcile(rec)).toMatchObject({ manager_pin: '1234' });
    expect(() => validateReconcile({ ...rec, manager_pin: 'abc' })).toThrow(ChargeInputError);
    expect(() => validateReconcile({ ...rec, reason_text: 'curto' })).toThrow(ChargeInputError);
    expect(() => validateReconcile({ ...rec, staff_id: 'x' })).toThrow(ChargeInputError);
  });

  it('resposta ao aparelho: aprovada só com comprovante; incompleta nunca vira APPROVED', () => {
    expect(replyFor({ ...base, status: 'creating' })).toMatchObject({ status: 'PENDING', awaiting_send: true });
    expect(replyFor({ ...base, status: 'pending', external_order_id: 'or_1' })).toMatchObject({ status: 'PENDING' });
    const full = { ...base, status: 'approved' as const, external_order_id: 'or_1', nsu: 'N1', authorization_code: 'A1', card_brand: 'VISA' as const };
    expect(replyFor(full)).toMatchObject({ status: 'APPROVED', nsu: 'N1', terminal_serial: 'STONE-01', amount_cents: 1000, last_four: null });
    expect(replyFor({ ...full, nsu: null })).toMatchObject({ status: 'MANUAL_REVIEW', code: 'APPROVED_ROW_INCOMPLETE' });
    expect(replyFor({ ...base, status: 'rejected', raw_status: 'create_failed:terminal_busy' })).toMatchObject({ status: 'DECLINED' });
    expect(replyFor({ ...base, status: 'refunded' })).toMatchObject({ status: 'DECLINED', code: 'REFUNDED' });
    expect(replyFor({ ...base, status: 'manual_review', raw_status_detail: 'DISPATCH_UNKNOWN' })).toMatchObject({ status: 'MANUAL_REVIEW', code: 'DISPATCH_UNKNOWN' });
  });
});

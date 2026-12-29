import { describe, expect, it, vi } from 'vitest';
import { RECEIPT_CASES, type Paper } from '../../db/tests/receiptCases';
import { checkExternalReceipt, cleanReceiptNumber, EMPTY_RECEIPT, externalReceiptUsedHere, externalReceiptUsedOnServer, readTypedReceipt, receiptKey, receiptUsedMessage } from '../lib/payments/externalReceipt';
import type { ClaimDeps } from '../lib/payments/paymentClaim';
import type { Payment } from '../types';

const NOW = Date.parse('2026-12-24T15:00:00Z');
const paid = (over: Partial<Payment> = {}) =>
  ({ id: 'p1', order_id: 'o1', amount: 48.5, method: 'CREDIT', status: 'APPROVED', acquirer: 'EXTERNAL', nsu: '001234', authorization_code: 'A1B2C3', idempotency_key: 'k1', created_at: '2026-12-24T14:00:00Z', ...over }) as unknown as Payment;
const card = { method: 'CREDIT' as const, amount: 48.5, nsu: '001234', authorization_code: 'A1B2C3', idempotency_key: 'k2' };

describe('números do comprovante da maquininha separada', () => {
  it('guarda só letras maiúsculas e números, como estão no papel', () => {
    expect(cleanReceiptNumber(' 00.12-34 ab ')).toBe('001234AB');
    expect(receiptKey('001234')).toBe('1234');
    expect(receiptKey(null)).toBe('');
  });

  it('cartão: exige NSU e autorização', () => {
    expect(checkExternalReceipt('CREDIT', { nsu: '001234', authorization_code: 'a1b2c3' })).toEqual({ ok: true, nsu: '001234', authorization_code: 'A1B2C3' });
    expect(checkExternalReceipt('DEBIT', { nsu: '001234', authorization_code: '' })).toMatchObject({ ok: false });
    expect(checkExternalReceipt('DEBIT', { nsu: '001234' })).toMatchObject({ ok: false });
    for (const nsu of ['', '123', '0000', '1111111', '9'.repeat(37), '12'.repeat(19)]) expect(checkExternalReceipt('CREDIT', { nsu, authorization_code: 'A1B2C3' }).ok, nsu).toBe(false);
    for (const authorization_code of ['A1B', 'AAAA', '1234567890123']) expect(checkExternalReceipt('CREDIT', { nsu: '001234', authorization_code }).ok, authorization_code).toBe(false);
  });

  it('Pix: o NSU é só números e vai sempre; o código da transação tem campo próprio', () => {
    const id = 'E18236120202612241400S0123456789';
    expect(checkExternalReceipt('PIX', { nsu: '004512', authorization_code: id })).toEqual({ ok: true, nsu: '004512', authorization_code: id });
    expect(checkExternalReceipt('PIX', { nsu: '004512', authorization_code: '' })).toEqual({ ok: true, nsu: '004512', authorization_code: null });
    // O código no campo do NSU, NSU curto, comprido, repetido ou com letra.
    for (const nsu of [id, '', '123', '000000', '1'.repeat(3) + '2'.repeat(17), '12A456']) expect(checkExternalReceipt('PIX', { nsu }), nsu).toMatchObject({ ok: false, error: expect.stringMatching(/NSU do Pix/) });
    // Código curto demais, só zeros à esquerda para completar, comprido demais, ou o próprio NSU.
    for (const code of ['123456789', '0000001234', 'E1' + '23'.repeat(18)]) expect(checkExternalReceipt('PIX', { nsu: '004512', authorization_code: code }), code).toMatchObject({ ok: false, error: expect.stringMatching(/Código da transação/) });
    expect(checkExternalReceipt('PIX', { nsu: '1234567890', authorization_code: '001234567890' }).ok).toBe(false);
  });
});

describe('o que foi digitado do papel', () => {
  const typed = { ...EMPTY_RECEIPT, amount: '100,00', nsu: '001234', code: 'A1B2C3' };
  it('o valor é comparado em centavos com o da cobrança', () => {
    expect(readTypedReceipt('CREDIT', typed, 100)).toEqual({ ok: true, amount: 100, nsu: '001234', authorization_code: 'A1B2C3' });
    for (const [amount, charged] of [['0,30', 0.1 + 0.2], ['R$ 1.234,56', 1234.56], ['100', 100], ['100.00', 100]] as const) expect(readTypedReceipt('CREDIT', { ...typed, amount }, charged).ok, amount).toBe(true);
    expect(readTypedReceipt('CREDIT', { ...typed, amount: '10,00' }, 100)).toMatchObject({ ok: false, otherAmount: 10 });
    expect(readTypedReceipt('CREDIT', { ...typed, amount: '99,99' }, 100)).toMatchObject({ ok: false, otherAmount: 99.99 });
    expect(readTypedReceipt('CREDIT', { ...typed, amount: '100,01' }, 100)).toMatchObject({ ok: false, otherAmount: 100.01 });
    // Sem valor ou texto que não é dinheiro: pede de novo, sem dizer que o papel mostra outro valor.
    for (const amount of ['', '  ', 'cem', '10,000', '-100']) {
      const r = readTypedReceipt('CREDIT', { ...typed, amount }, 100);
      expect(r.ok, amount).toBe(false);
      expect(r, amount).not.toHaveProperty('otherAmount');
    }
  });
  it('Pix sem o código: só com a pessoa dizendo que o papel não mostra', () => {
    expect(readTypedReceipt('PIX', { ...typed, code: '' }, 100)).toMatchObject({ ok: false, error: expect.stringMatching(/não mostra esse código/) });
    expect(readTypedReceipt('PIX', { ...typed, code: '', noCode: true }, 100)).toMatchObject({ ok: true, authorization_code: null });
  });
  it('número comprido demais é recusado inteiro, nunca cortado até caber', () => {
    expect(readTypedReceipt('CREDIT', { ...typed, code: 'A1B2C3D4E5F6G7' }, 100)).toMatchObject({ ok: false, error: expect.stringMatching(/autorização inválido/) });
    expect(readTypedReceipt('CREDIT', { ...typed, nsu: '12'.repeat(19) }, 100)).toMatchObject({ ok: false, error: expect.stringMatching(/NSU inválido/) });
  });
});

describe('o mesmo comprovante não paga duas contas (neste aparelho)', () => {
  it('cartão: NSU e autorização iguais, com ou sem zeros à esquerda e em qualquer dia', () => {
    expect(externalReceiptUsedHere([paid()], { ...card, nsu: '1234' }, NOW)).toEqual({ amount: 48.5, paid_at: '2026-12-24T14:00:00Z' });
    expect(externalReceiptUsedHere([paid({ created_at: '2026-10-01T14:00:00Z' })], card, NOW)).not.toBeNull();
    expect(externalReceiptUsedHere([paid({ status: 'REFUNDED' })], card, NOW)).not.toBeNull();
  });

  it('não confunde: outra maquininha com o mesmo NSU, recusado, integrada, e o próprio pagamento reenviado', () => {
    expect(externalReceiptUsedHere([paid()], { ...card, authorization_code: 'Z9Y8X7' }, NOW)).toBeNull();
    expect(externalReceiptUsedHere([paid({ status: 'DECLINED' })], card, NOW)).toBeNull();
    expect(externalReceiptUsedHere([paid({ acquirer: 'STONE' })], card, NOW)).toBeNull();
    expect(externalReceiptUsedHere([paid()], { ...card, idempotency_key: 'k1' }, NOW)).toBeNull();
  });

  it.each(RECEIPT_CASES)('$name', ({ a, b, days, used }) => {
    const second = (first: Paper, then: Paper) => externalReceiptUsedHere(
      [paid({ method: first.method, nsu: first.nsu, authorization_code: first.code, amount: first.amount ?? 10, created_at: new Date(NOW - days * 86_400_000 - 60_000).toISOString() })],
      { method: then.method, nsu: then.nsu, authorization_code: then.code, amount: then.amount ?? 10, idempotency_key: 'k2' }, NOW) !== null;
    expect([second(a, b), second(b, a)]).toEqual(used);
  });

  it('a mensagem diz o valor e a hora de Brasília da conta que usou o número', () => {
    const t = receiptUsedMessage({ amount: 48.5, paid_at: '2026-12-24T14:00:00Z' }, 'CREDIT');
    expect(t.replace(/\u00a0/g, ' ')).toContain('já pagou uma conta de R$ 48,50 de 24/12, 11:00');
    expect(receiptUsedMessage({ amount: 1, paid_at: '' }, 'PIX')).toMatch(/digite também o código da transação/);
  });
});

describe('pergunta ao servidor', () => {
  const deps = (over: Partial<ClaimDeps> = {}): ClaimDeps => ({
    config: async () => ({ url: 'https://x.supabase.co', anonKey: 'anon', accessToken: 'jwt' }) as never,
    fetch: vi.fn(async () => new Response(JSON.stringify({ used: true, amount: '32.00', paid_at: '2026-12-20T10:00:00Z' }), { status: 200 })) as never,
    prepareOrder: vi.fn() as never,
    staff: async () => null,
    timer: () => new Promise(() => undefined),
    ...over,
  });

  it('manda a chave e os números, e devolve a conta que já usou', async () => {
    const d = deps();
    expect(await externalReceiptUsedOnServer(card, d)).toEqual({ amount: 32, paid_at: '2026-12-20T10:00:00Z' });
    const [url, init] = (d.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { body: string }];
    expect(url).toContain('/rpc/tchefood_external_receipt_check');
    expect(JSON.parse(init.body)).toEqual({ p_key: 'k2', p_method: 'CREDIT', p_nsu: '001234', p_authorization: 'A1B2C3', p_amount: 48.5 });
  });

  it('não usado, sem sessão, sem internet, erro do servidor ou sessão demorada: segue (null)', async () => {
    const reply = (body: string, status = 200) => deps({ fetch: (async () => new Response(body, { status })) as never });
    expect(await externalReceiptUsedOnServer(card, reply('{"used":false}'))).toBeNull();
    expect(await externalReceiptUsedOnServer(card, reply('{"code":"42883","message":"function does not exist"}', 404))).toBeNull();
    expect(await externalReceiptUsedOnServer(card, reply('', 503))).toBeNull();
    expect(await externalReceiptUsedOnServer(card, deps({ config: async () => null }))).toBeNull();
    expect(await externalReceiptUsedOnServer(card, deps({ fetch: (async () => { throw new TypeError('Failed to fetch'); }) as never }))).toBeNull();
    expect(await externalReceiptUsedOnServer(card, deps({ config: () => new Promise(() => undefined), timer: async () => undefined }))).toBeNull();
  });
});

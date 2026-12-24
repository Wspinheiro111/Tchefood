import { describe, expect, it, vi } from 'vitest';
import { checkExternalReceipt, cleanReceiptNumber, externalReceiptUsedHere, externalReceiptUsedOnServer, receiptKey, receiptUsedMessage } from '../lib/payments/externalReceipt';
import type { ClaimDeps } from '../lib/payments/paymentClaim';
import type { Payment } from '../types';

const NOW = Date.parse('2026-12-24T15:00:00Z');
const paid = (over: Partial<Payment> = {}) =>
  ({ id: 'p1', order_id: 'o1', amount: 48.5, method: 'CREDIT', status: 'APPROVED', acquirer: 'EXTERNAL', nsu: '001234', authorization_code: 'A1B2C3', idempotency_key: 'k1', created_at: '2026-12-24T14:00:00Z', ...over }) as unknown as Payment;
const card = { method: 'CREDIT' as const, nsu: '001234', authorization_code: 'A1B2C3', idempotency_key: 'k2' };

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

  it('Pix: um número só, de 6 a 36, e a autorização digitada antes não vai junto', () => {
    const e2e = 'E18236120202612241400S0123456789';
    expect(checkExternalReceipt('PIX', { nsu: e2e, authorization_code: 'A1B2C3' })).toEqual({ ok: true, nsu: e2e, authorization_code: null });
    expect(checkExternalReceipt('PIX', { nsu: '12345' }).ok).toBe(false);
    expect(checkExternalReceipt('PIX', { nsu: '000000' }).ok).toBe(false);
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

  it('Pix: número curto pode voltar depois de 24 h; o código da transação, nunca', () => {
    const pix = { method: 'PIX' as const, nsu: '004512', authorization_code: null, idempotency_key: 'k2' };
    const at = (h: number, nsu = '004512') => paid({ method: 'PIX', nsu, authorization_code: null, created_at: new Date(NOW - h * 3_600_000).toISOString() });
    expect(externalReceiptUsedHere([at(23)], pix, NOW)).not.toBeNull();
    expect(externalReceiptUsedHere([at(25)], pix, NOW)).toBeNull();
    const id = 'E18236120202612241400S0123456789';
    expect(externalReceiptUsedHere([at(24 * 90, id)], { ...pix, nsu: id }, NOW)).not.toBeNull();
  });

  it('a mensagem diz o valor e a hora de Brasília da conta que usou o número', () => {
    const t = receiptUsedMessage({ amount: 48.5, paid_at: '2026-12-24T14:00:00Z' }, 'CREDIT');
    expect(t.replace(/\u00a0/g, ' ')).toContain('já pagou uma conta de R$ 48,50 de 24/12, 11:00');
    expect(receiptUsedMessage({ amount: 1, paid_at: '' }, 'PIX')).toMatch(/código da transação \(ID\)/);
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
    expect(JSON.parse(init.body)).toEqual({ p_key: 'k2', p_method: 'CREDIT', p_nsu: '001234', p_authorization: 'A1B2C3' });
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

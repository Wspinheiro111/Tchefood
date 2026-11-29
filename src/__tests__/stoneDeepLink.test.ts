import { afterEach, describe, expect, it } from 'vitest';
import { StonePosDriver, type ChargeRequest } from '../lib/payments/drivers';
import { classifyStoneDeepLink, type StoneDeepLinkRaw } from '../lib/payments/terminalGuard';

const g = globalThis as unknown as { window?: Record<string, unknown> };
afterEach(() => { delete g.window; });

// Retorno de sucesso no formato da doc da Stone (débito de R$ 1,00).
const ok: StoneDeepLinkRaw = {
  code: '0', amount: '100', atk: '37820073187607', itk: 'PB0419AL60480-1.17.7-2278-0003', authorization_code: '187607',
  brand: 'MASTERCARD', installment_count: '0', pan: '627303****2166', type: 'Débito', entry_mode: 'ICC', terminal_serial: 'S1',
};
const expected = { amount_cents: 100 };

describe('classifyStoneDeepLink', () => {
  it('sem campo nsu explícito, aprovação vai para revisão manual (ATK não vale como NSU por padrão)', () => {
    expect(classifyStoneDeepLink(ok, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'APPROVED_WITHOUT_NSU' });
  });

  it('com a política atkAsNsu ligada, o ATK é o NSU', () => {
    expect(classifyStoneDeepLink(ok, expected, { atkAsNsu: true })).toMatchObject({ status: 'APPROVED', nsu: '37820073187607', authorization_code: '187607', terminal_serial: 'S1' });
  });

  it('um campo nsu explícito vale sempre', () => {
    expect(classifyStoneDeepLink({ ...ok, nsu: '123456' }, expected)).toMatchObject({ status: 'APPROVED', nsu: '123456' });
  });

  it('exige autorização, valor igual e serial', () => {
    const p = { atkAsNsu: true };
    expect(classifyStoneDeepLink({ ...ok, authorization_code: '' }, expected, p).code).toBe('APPROVED_WITHOUT_AUTHORIZATION');
    expect(classifyStoneDeepLink({ ...ok, amount: '101' }, expected, p).code).toBe('PAID_AMOUNT_MISMATCH');
    expect(classifyStoneDeepLink({ ...ok, amount: undefined }, expected, p).code).toBe('APPROVED_WITHOUT_AMOUNT');
    expect(classifyStoneDeepLink({ ...ok, terminal_serial: '' }, expected, p).code).toBe('APPROVED_WITHOUT_TERMINAL');
    expect(classifyStoneDeepLink({ ...ok, terminal_serial: '' }, { ...expected, registered_serial: 'CAD-9' }, p)).toMatchObject({ status: 'APPROVED', terminal_serial: 'CAD-9' });
  });

  it('só a recusa explícita (-6 / 1016) é recusa; o resto é revisão manual', () => {
    expect(classifyStoneDeepLink({ success: 'false', reason: '1016', response_code: '-6', code: '-6', message: 'Não autorizada' }, expected)).toMatchObject({ status: 'DECLINED', code: '1016' });
    expect(classifyStoneDeepLink({ code: '2', message: 'Usuário encerrou o aplicativo' }, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_2' });
    expect(classifyStoneDeepLink({}, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_UNKNOWN_RESULT' });
    // A ponte nem abriu o app da Stone: nada foi cobrado.
    expect(classifyStoneDeepLink({ code: 'TF_APP_NOT_FOUND', message: 'sem app' }, expected)).toMatchObject({ status: 'DECLINED', code: 'TF_APP_NOT_FOUND' });
    // code=0 com success=false é contradição: não aprova.
    expect(classifyStoneDeepLink({ ...ok, success: 'false' }, expected, { atkAsNsu: true }).status).toBe('MANUAL_REVIEW');
  });
});

describe('StonePosDriver nativo', () => {
  const base = { idempotency_key: 'k', method: 'DEBIT' as const, table_label: 'Mesa 1', description: 'x' };
  const req = (id: string, amount = 1): ChargeRequest => ({ ...base, request_id: id, amount, order_id: 'o' });
  const withBridge = () => {
    const sent: Array<{ request_id: string; amount_cents: number; transaction_type: string }> = [];
    g.window = { StoneBridge: { pay: (json: string) => sent.push(JSON.parse(json)) } };
    return sent;
  };
  const deliver = (r: StoneDeepLinkRaw) => (g.window!.onStoneResult as (r: unknown) => boolean)(r);

  it('manda centavos e tipo ao app Android e entrega cada resultado à cobrança de origem', async () => {
    const sent = withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p1 = d.charge(req('r1', 1));
    const busy = await d.charge(req('r2', 2));
    expect(busy.status).toBe('DECLINED');
    expect(sent).toEqual([{ request_id: 'r1', amount_cents: 100, transaction_type: 'debit' }]);
    expect(deliver({ request_id: 'outra', code: '0' })).toBe(false); // sem cobrança correspondente: não confirmado
    expect(deliver({ ...ok, request_id: 'r1', nsu: '123456' })).toBe(true);
    await expect(p1).resolves.toMatchObject({ status: 'APPROVED', acquirer: 'STONE', nsu: '123456', authorization_code: '187607', card_brand: 'MASTERCARD' });
  });

  it('aprovação sem NSU vira revisão manual e nunca é cobrada de novo com o mesmo request_id', async () => {
    const sent = withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r3'));
    deliver({ ...ok, request_id: 'r3' });
    const r = await p;
    expect(r).toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'APPROVED_WITHOUT_NSU' });
    await expect(d.charge(req('r3'))).resolves.toEqual(r);
    expect(sent).toHaveLength(1);
    await expect(d.charge(req('r3', 5))).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'IDEMPOTENCY_CONFLICT' });
    expect(sent).toHaveLength(1);
  });

  it('exceção da ponte vira revisão manual', async () => {
    g.window = { StoneBridge: { pay: () => { throw new Error('x'); } } };
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    await expect(d.charge(req('r4'))).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'STONE_BRIDGE_EXCEPTION' });
  });

  it('abort de cobrança em andamento vira revisão manual, nunca recusa', async () => {
    withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r5'));
    d.abort('r5');
    await expect(p).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'STONE_ABORTED_BY_OPERATOR' });
    // resultado que chega depois do abort não tem quem o espere: false, para a ponte guardá-lo
    expect(deliver({ ...ok, request_id: 'r5', nsu: '1' })).toBe(false);
    // a maquininha fica livre para a próxima cobrança
    const p2 = d.charge(req('r6'));
    deliver({ ...ok, request_id: 'r6', nsu: '123456' });
    await expect(p2).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('imprime pela ponte da Stone quando ela existe', async () => {
    const printed: string[] = [];
    g.window = { StoneBridge: { print: (j: string) => { printed.push(j); return true; } } };
    await new StonePosDriver('SMARTPOS_EMBEDDED', null).print(['a', 'b']);
    expect(printed).toEqual(['["a","b"]']);
    g.window = { StoneBridge: { print: () => false } };
    await expect(new StonePosDriver('SMARTPOS_EMBEDDED', null).print(['a'])).rejects.toThrow();
  });
});

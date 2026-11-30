import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ackStoneUnresolved, acknowledgeStoneCharge, listStoneUnresolved, readStoneUnresolved, recoverStoneUnresolved, stonePaymentMatches, STONE_RESULT_TIMEOUT_MS, StonePosDriver, type ChargeRequest } from '../lib/payments/drivers';
import { classifyStoneDeepLink, type StoneDeepLinkRaw, type StoneExpected } from '../lib/payments/terminalGuard';

const g = globalThis as unknown as { window?: Record<string, unknown> };
afterEach(() => { delete g.window; vi.useRealTimers(); });

// Retorno de sucesso no formato da doc da Stone (débito de R$ 1,00), já casado pela ponte com a cobrança r1.
const ok: StoneDeepLinkRaw = {
  request_id: 'r1', order_matched: 'true', code: '0', success: 'true', amount: '100', atk: '37820073187607', itk: 'PB0419AL60480-1.17.7-2278-0003',
  authorization_code: '187607', brand: 'MASTERCARD', installment_count: '0', pan: '627303****2166', type: 'debit', entry_mode: 'ICC', terminal_serial: 'S1',
};
const expected: StoneExpected = { request_id: 'r1', amount_cents: 100, method: 'debit' };
const withNsu = { ...ok, nsu: '123456' };

describe('classifyStoneDeepLink', () => {
  it('sem campo nsu explícito, aprovação vai para revisão manual (ATK não vale como NSU por padrão)', () => {
    expect(classifyStoneDeepLink(ok, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'APPROVED_WITHOUT_NSU' });
  });

  it('com a política atkAsNsu ligada, o ATK é o NSU', () => {
    expect(classifyStoneDeepLink(ok, expected, { atkAsNsu: true })).toMatchObject({ status: 'APPROVED', nsu: '37820073187607', authorization_code: '187607', terminal_serial: 'S1' });
  });

  it('um campo nsu explícito vale sempre', () => {
    expect(classifyStoneDeepLink(withNsu, expected)).toMatchObject({ status: 'APPROVED', nsu: '123456' });
  });

  it('exige autorização, valor igual e serial', () => {
    const p = { atkAsNsu: true };
    expect(classifyStoneDeepLink({ ...ok, authorization_code: '' }, expected, p).code).toBe('APPROVED_WITHOUT_AUTHORIZATION');
    expect(classifyStoneDeepLink({ ...ok, amount: '101' }, expected, p).code).toBe('PAID_AMOUNT_MISMATCH');
    expect(classifyStoneDeepLink({ ...ok, amount: undefined }, expected, p).code).toBe('APPROVED_WITHOUT_AMOUNT');
    expect(classifyStoneDeepLink({ ...ok, terminal_serial: '' }, expected, p).code).toBe('APPROVED_WITHOUT_TERMINAL');
    // P1-75-17: o serial cadastrado não substitui o que a ponte leu do aparelho.
    expect(classifyStoneDeepLink({ ...ok, terminal_serial: '' }, { ...expected, registered_serial: 'CAD-9' }, p)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'APPROVED_WITHOUT_TERMINAL' });
  });

  // P0-75-01: o resultado só vale para a cobrança que o livro da ponte casou pelo order_id.
  it('resultado sem order_matched, ou de outra cobrança, nunca aprova nem recusa', () => {
    const p = { atkAsNsu: true };
    expect(classifyStoneDeepLink({ ...ok, order_matched: undefined }, expected, p)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_UNMATCHED_RESULT' });
    expect(classifyStoneDeepLink({ ...ok, order_matched: 'false' }, expected, p).code).toBe('STONE_UNMATCHED_RESULT');
    expect(classifyStoneDeepLink({ ...ok, request_id: 'r2' }, expected, p)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_RESULT_FOR_OTHER_CHARGE' });
    expect(classifyStoneDeepLink({ ...ok, request_id: undefined }, expected, p).code).toBe('STONE_RESULT_FOR_OTHER_CHARGE');
    // recusa sem dono também não recusa a cobrança de ninguém
    expect(classifyStoneDeepLink({ request_id: 'r1', success: 'false', reason: '1016', response_code: '-6', code: '-6' }, expected).code).toBe('STONE_UNMATCHED_RESULT');
  });

  // P1-75-06: recusa só quando tudo concorda; reason=1016 sozinho ou recusa com sinais de aprovação é contradição.
  it('só a recusa coerente do autorizador (code -6, success=false, sem ATK/autorização) é recusa', () => {
    const decline = { request_id: 'r1', order_matched: 'true', success: 'false', reason: '1016', response_code: '-6', code: '-6', message: 'Não autorizada' };
    expect(classifyStoneDeepLink(decline, expected)).toMatchObject({ status: 'DECLINED', code: '1016' });
    expect(classifyStoneDeepLink({ ...decline, success: undefined }, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_CONTRADICTORY_RESULT' });
    expect(classifyStoneDeepLink({ ...decline, code: undefined, response_code: undefined }, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_CONTRADICTORY_RESULT' });
    expect(classifyStoneDeepLink({ ...decline, atk: '123' }, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_CONTRADICTORY_RESULT' });
    expect(classifyStoneDeepLink({ ...decline, authorization_code: '1' }, expected).status).toBe('MANUAL_REVIEW');
    expect(classifyStoneDeepLink({ request_id: 'r1', order_matched: 'true', code: '2', message: 'Usuário encerrou o aplicativo' }, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_2' });
    expect(classifyStoneDeepLink({ request_id: 'r1', order_matched: 'true' }, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_UNKNOWN_RESULT' });
  });

  it('code 0 com qualquer sinal de falha é contradição, não aprovação', () => {
    const p = { atkAsNsu: true };
    for (const patch of [{ success: 'false' }, { success: 'nao' }, { reason: '1016' }, { response_code: '-6' }]) {
      expect(classifyStoneDeepLink({ ...ok, ...patch }, expected, p)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_CONTRADICTORY_RESULT' });
    }
    expect(classifyStoneDeepLink({ ...ok, reason: '0', response_code: '0' }, expected, p).status).toBe('APPROVED');
  });

  // P1-75-07: modalidade, parcelas e serial devolvidos têm de bater com o pedido e o cadastro.
  it('confere modalidade, parcelas e serial', () => {
    const p = { atkAsNsu: true };
    expect(classifyStoneDeepLink({ ...ok, type: 'credit' }, expected, p)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_TYPE_MISMATCH' });
    expect(classifyStoneDeepLink({ ...ok, type: undefined }, expected, p).code).toBe('APPROVED_WITHOUT_TYPE');
    expect(classifyStoneDeepLink({ ...ok, type: 'DEBIT' }, expected, p).status).toBe('APPROVED');
    expect(classifyStoneDeepLink({ ...ok, installment_count: '3', type: 'credit' }, { ...expected, method: 'credit' }, p).code).toBe('STONE_INSTALLMENT_MISMATCH');
    expect(classifyStoneDeepLink({ ...ok, installment_count: '1', type: 'credit' }, { ...expected, method: 'credit' }, p).status).toBe('APPROVED');
    // P2-75-19: crédito sem informação de parcelas não prova que foi à vista.
    expect(classifyStoneDeepLink({ ...ok, installment_count: undefined, type: 'credit' }, { ...expected, method: 'credit' }, p)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_INSTALLMENTS_MISSING' });
    expect(classifyStoneDeepLink({ ...ok, installment_count: undefined }, expected, p).status).toBe('APPROVED'); // débito sem parcelas
    expect(classifyStoneDeepLink(ok, { ...expected, registered_serial: 'OUTRO' }, p)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_SERIAL_MISMATCH' });
    expect(classifyStoneDeepLink(ok, { ...expected, registered_serial: 'S1' }, p).status).toBe('APPROVED');
  });

  it('recusa com response_code diferente de -6 é contradição (P1-75-16)', () => {
    const decline = { request_id: 'r1', order_matched: 'true', success: 'false', code: '-6', response_code: '00' };
    expect(classifyStoneDeepLink(decline, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_CONTRADICTORY_RESULT' });
    expect(classifyStoneDeepLink({ ...decline, response_code: '-6' }, expected).status).toBe('DECLINED');
  });

  it('code TF_* vindo no retorno da Stone nunca é falha local da ponte', () => {
    const forged = { request_id: 'r1', order_matched: 'true', code: 'TF_APP_NOT_FOUND' };
    expect(classifyStoneDeepLink(forged, expected)).toMatchObject({ status: 'MANUAL_REVIEW', code: 'STONE_FORGED_LOCAL_CODE' });
    expect(classifyStoneDeepLink({ request_id: 'r1', code: 'TF_APP_NOT_FOUND' }, expected).code).toBe('STONE_UNMATCHED_RESULT');
  });

  it('falhas locais da ponte: sem app aberto recusa; pode ter aberto ou repetida, revisão manual', () => {
    const local = (code: string) => classifyStoneDeepLink({ request_id: 'r1', code, bridge_local: 'true' }, expected);
    for (const c of ['TF_APP_NOT_FOUND', 'TF_INVALID_REQUEST', 'TF_BUSY', 'TF_STORAGE', 'TF_UNTRUSTED_APP']) expect(local(c)).toMatchObject({ status: 'DECLINED', code: c });
    for (const c of ['TF_REPEATED_REQUEST', 'TF_OPEN_FAILED', 'TF_ALGO_NOVO']) expect(local(c)).toMatchObject({ status: 'MANUAL_REVIEW', code: c });
  });
});

describe('StonePosDriver nativo', () => {
  const base = { idempotency_key: 'k', method: 'DEBIT' as const, table_label: 'Mesa 1', description: 'x' };
  let n = 0;
  let sfx = '';
  beforeEach(() => { sfx = `-t${++n}`; });
  const req = (id: string, amount = 1): ChargeRequest => ({ ...base, request_id: id + sfx, amount, order_id: 'o' });
  const withBridge = () => {
    const sent: Array<{ request_id: string; idempotency_key: string; order_ref: string; amount_cents: number; transaction_type: string }> = [];
    g.window = { StoneBridge: { pay: (json: string) => sent.push(JSON.parse(json)), known: () => false } };
    return sent;
  };
  const deliver = (r: StoneDeepLinkRaw) => (g.window!.onStoneResult as (r: unknown) => boolean)(r);
  const result = (id: string, extra: Partial<StoneDeepLinkRaw> = {}): StoneDeepLinkRaw => ({ ...withNsu, request_id: id + sfx, ...extra });

  it('manda centavos e tipo ao app Android e entrega cada resultado à cobrança de origem', async () => {
    const sent = withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p1 = d.charge(req('r1', 1));
    // Operação realmente nova (outra chave) com a maquininha ocupada: nada foi iniciado, é recusa local.
    const busy = await d.charge({ ...req('r2', 2), idempotency_key: 'k-outra' });
    expect(busy.status).toBe('DECLINED');
    expect(sent).toEqual([{ request_id: 'r1' + sfx, idempotency_key: 'k', order_ref: 'o', item_ids: [], amount_cents: 100, transaction_type: 'debit' }]);
    expect(deliver({ request_id: 'outra' + sfx, code: '0' })).toBe(false); // sem cobrança correspondente: não confirmado
    expect(deliver(result('r1'))).toBe(true);
    await expect(p1).resolves.toMatchObject({ status: 'APPROVED', acquirer: 'STONE', nsu: '123456', authorization_code: '187607', card_brand: 'MASTERCARD' });
  });

  // P0-75-01: nada de "única cobrança em andamento" como dono de um resultado sem request_id.
  it('resultado sem request_id nunca é entregue, mesmo com uma só cobrança esperando', async () => {
    withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r1'));
    expect(deliver({ ...withNsu, request_id: undefined })).toBe(false);
    expect(deliver({ ...withNsu, request_id: null })).toBe(false);
    expect(deliver(result('r1'))).toBe(true);
    await expect(p).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('duas cobranças do mesmo valor, em sequência: o retorno tardio da primeira não aprova a segunda', async () => {
    withBridge();
    vi.useFakeTimers();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p1 = d.charge(req('A'));
    await vi.advanceTimersByTimeAsync(STONE_RESULT_TIMEOUT_MS);
    await expect(p1).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'STONE_RESULT_TIMEOUT' });
    const p2 = d.charge(req('B'));
    // retorno atrasado de A (a ponte o rotula com request_id A): ninguém em espera é A
    expect(deliver(result('A'))).toBe(false);
    // e um retorno rotulado A nunca aprova B, nem se chegar a ser entregue por engano
    expect(classifyStoneDeepLink(result('A'), { request_id: 'B' + sfx, amount_cents: 100, method: 'debit' }).code).toBe('STONE_RESULT_FOR_OTHER_CHARGE');
    expect(deliver(result('B'))).toBe(true);
    await expect(p2).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('retorno repetido não aprova duas vezes', async () => {
    withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r1'));
    expect(deliver(result('r1'))).toBe(true);
    await p;
    expect(deliver(result('r1'))).toBe(false);
  });

  it('aprovação sem NSU vira revisão manual e nunca é cobrada de novo com o mesmo request_id', async () => {
    const sent = withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r3'));
    deliver({ ...ok, request_id: 'r3' + sfx });
    const r = await p;
    expect(r).toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'APPROVED_WITHOUT_NSU' });
    await expect(d.charge(req('r3'))).resolves.toEqual(r);
    expect(sent).toHaveLength(1);
    await expect(d.charge(req('r3', 5))).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'IDEMPOTENCY_CONFLICT' });
    expect(sent).toHaveLength(1);
  });

  // P1-75-05: sem retorno a tela não fica esperando para sempre.
  it('sem retorno depois do prazo vira revisão manual; o retorno tardio não é perdido nem aprova', async () => {
    withBridge();
    vi.useFakeTimers();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r1'));
    await vi.advanceTimersByTimeAsync(STONE_RESULT_TIMEOUT_MS - 1);
    let settled = false;
    void p.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'STONE_RESULT_TIMEOUT' });
    expect(deliver(result('r1'))).toBe(false); // a ponte guarda em unresolved()
    // a maquininha fica livre
    const p2 = d.charge(req('r2'));
    expect(deliver(result('r2'))).toBe(true);
    await expect(p2).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('resultado que chega a tempo cancela o prazo', async () => {
    withBridge();
    vi.useFakeTimers();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r1'));
    deliver(result('r1'));
    await expect(p).resolves.toMatchObject({ status: 'APPROVED' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('exceção da ponte vira revisão manual', async () => {
    g.window = { StoneBridge: { pay: () => { throw new Error('x'); } } };
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    await expect(d.charge(req('r4'))).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'STONE_BRIDGE_EXCEPTION' });
  });

  it('cobrança repetida detectada pela ponte (reinício do app) vira revisão manual, nunca nova cobrança', async () => {
    g.window = { StoneBridge: { pay: (json: string) => { const r = JSON.parse(json) as { request_id: string }; setTimeout(() => (g.window!.onStoneResult as (x: unknown) => boolean)({ request_id: r.request_id, code: 'TF_REPEATED_REQUEST', bridge_local: 'true' }), 0); } } };
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    await expect(d.charge(req('r1'))).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'TF_REPEATED_REQUEST' });
  });

  // Rodada 12 (P0-75-38 / P1-75-37): a trava criada pela tela guarda a identidade e a versão do registro do livro, para a
  // saída dela encerrar exatamente esta operação nesta versão.
  it('retorno incerto que veio do livro (traz a versão): a revisão manual guarda o identificador e a versão do registro', async () => {
    withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r7'));
    deliver(result('r7', { nsu: '', rev: 3 } as Partial<StoneDeepLinkRaw>));
    const out = await p;
    expect(out).toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'APPROVED_WITHOUT_NSU' });
    expect((out as { evidence?: Record<string, string> }).evidence).toMatchObject({ ledger_id: 'r7' + sfx, ledger_rev: '3' });
  });

  it('retorno sem versão (não veio do livro): a revisão manual não inventa identificador do livro', async () => {
    withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r8'));
    deliver(result('r8', { nsu: '' }));
    const out = await p;
    expect(out).toMatchObject({ status: 'MANUAL_REVIEW' });
    expect((out as { evidence?: Record<string, string> }).evidence?.ledger_id).toBeUndefined();
  });

  // P1-75-39: a gravação falhou antes de o app da Stone abrir (markOpened): nada foi cobrado, é recusa, sem trava.
  it('falha de gravação antes de abrir o app da Stone (TF_STORAGE): recusa local, nunca revisão manual', async () => {
    g.window = { StoneBridge: { pay: (json: string) => { const r = JSON.parse(json) as { request_id: string }; setTimeout(() => (g.window!.onStoneResult as (x: unknown) => boolean)({ request_id: r.request_id, code: 'TF_STORAGE', bridge_local: 'true' }), 0); } } };
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const out = await d.charge(req('r9'));
    expect(out).toMatchObject({ status: 'DECLINED' });
    // A maquininha fica livre: a próxima cobrança abre normalmente.
    const sent = withBridge();
    const p2 = d.charge({ ...req('r10'), idempotency_key: 'k-nova' });
    expect(sent).toHaveLength(1);
    deliver(result('r10'));
    await expect(p2).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('abort de cobrança em andamento vira revisão manual, nunca recusa', async () => {
    withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r5'));
    d.abort('r5' + sfx);
    await expect(p).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'STONE_ABORTED_BY_OPERATOR' });
    // resultado que chega depois do abort não tem quem o espere: false, para a ponte guardá-lo
    expect(deliver(result('r5', { nsu: '1' }))).toBe(false);
    // a maquininha fica livre para a próxima cobrança
    const p2 = d.charge(req('r6'));
    deliver(result('r6'));
    await expect(p2).resolves.toMatchObject({ status: 'APPROVED' });
  });

  // P0-75-03: o que a ponte guardou continua visível até alguém confirmar.
  it('lista e confirma (ack) os resultados guardados pela ponte, sem apagar sozinho', async () => {
    const acked: string[] = [];
    g.window = { StoneBridge: { unresolved: () => JSON.stringify([{ id: 'u-1', state: 'unmatched', rev: 1, code: '0', amount: '100' }]), ack: (id: string, rev: string) => { acked.push(`${id}@${rev}`); return true; } } };
    expect(listStoneUnresolved()).toEqual([{ id: 'u-1', state: 'unmatched', rev: 1, code: '0', amount: '100' }]);
    expect(listStoneUnresolved()).toHaveLength(1);
    expect(acked).toEqual([]);
    expect(ackStoneUnresolved('u-1', 3)).toBe(true);
    expect(acked).toEqual(['u-1@3']);
    g.window = {};
    expect(listStoneUnresolved()).toEqual([]);
    expect(ackStoneUnresolved('u-1', 3)).toBe(false);
    g.window = { StoneBridge: { unresolved: () => 'lixo' } };
    expect(listStoneUnresolved()).toEqual([]);
    // P2-75-24: falha de leitura não se confunde com "sem pendências".
    expect(readStoneUnresolved().status).toBe('error');
    g.window = { StoneBridge: { unresolved: () => { throw new Error('x'); } } };
    expect(readStoneUnresolved().status).toBe('error');
    expect((await recoverStoneUnresolved(() => undefined)).unreadable).toBe(true);
    g.window = { StoneBridge: { unresolved: () => '[]' } };
    expect(readStoneUnresolved().status).toBe('ok');
    expect((await recoverStoneUnresolved(() => undefined)).unreadable).toBe(false);
    g.window = {};
    expect(readStoneUnresolved().status).toBe('no_bridge');
  });

  // P0-75-11 / P1-75-18: receber na página não tira da lista; só o ack depois de gravar. Ao reabrir, vira trava.
  it('recupera como trava de conferência o que a ponte guardou e só então confirma', async () => {
    const acked: string[] = [];
    const items = [
      { id: 'q1', state: 'result', request_id: 'q1', order_ref: 'ord-1', idempotency_key: 'K1', transaction_type: 'credit', amount_cents: 15000, terminal_serial: 'S1', rev: 4, atk: 'ATK1', nsu: '77', authorization_code: 'AB12', amount: '15100', item_ids: ['i1', 'i2'] },
      { id: 'q2', state: 'lost', request_id: 'q2', order_ref: 'ord-2', idempotency_key: 'K2', transaction_type: 'pix', amount_cents: 500, rev: 2 },
      { id: 'u-9', state: 'unmatched', rev: 1, code: '0', amount: '100' },
    ];
    g.window = { StoneBridge: { unresolved: () => JSON.stringify(items), ack: (id: string, rev: string) => { acked.push(`${id}@${rev}`); return true; } } };
    const holds: Array<Record<string, unknown>> = [];
    const out = await recoverStoneUnresolved((h) => holds.push(h as unknown as Record<string, unknown>));
    expect(out.recovered).toBe(2);
    expect(out.orphans.map((o) => o.id)).toEqual(['u-9']);
    expect(holds[0]).toMatchObject({ order_id: 'ord-1', amount: 150, method: 'CREDIT', acquirer: 'STONE', idempotency_key: 'K1', code: 'STONE_RECOVERED_RESULT', terminal_serial: 'S1', item_ids: ['i1', 'i2'] });
    // P1-75-23: a evidência do retorno vai junto (sem PAN, só o que veio).
    expect(holds[0]!.evidence).toMatchObject({ atk: 'ATK1', nsu: '77', authorization_code: 'AB12', amount: '15100', ledger_state: 'result' });
    expect(Object.keys(holds[0]!.evidence as object)).not.toContain('pan');
    expect(holds[1]).toMatchObject({ order_id: 'ord-2', amount: 5, method: 'PIX', code: 'STONE_RECOVERED_LOST' });
    expect(acked).toEqual(['q1@4', 'q2@2']); // ack da versão lida; o retorno sem comanda NÃO é confirmado
    expect(acknowledgeStoneCharge('x')).toBe(false); // sem versão entregue à tela, nada é confirmado
  });

  // P1-75-22 + P0-75-25: o pagamento registrado só dispensa a trava se confere em TUDO com o retorno recuperado.
  describe('pagamento já registrado com a mesma chave', () => {
    const approvedRaw = { id: 'p1', state: 'result', request_id: 'p1', order_matched: 'true', order_ref: 'ord-1', idempotency_key: 'KPAID', transaction_type: 'debit', amount_cents: 20000, rev: 3, code: '0', success: 'true', amount: '20000', atk: 'A1', nsu: '555', authorization_code: 'AUT1', type: 'debit', terminal_serial: 'S1' };
    const declinedRaw = { id: 'p1', state: 'result', request_id: 'p1', order_matched: 'true', order_ref: 'ord-1', idempotency_key: 'KPAID', transaction_type: 'debit', amount_cents: 20000, rev: 3, code: '-6', success: 'false', reason: '1016', response_code: '-6' };
    const run = async (item: Record<string, unknown>, payment: { status: string; amount: number; method: string; nsu: string | null; authorization_code: string | null; order_id?: string; acquirer?: string; terminal_serial?: string | null } | null) => {
      const acked: string[] = [];
      g.window = { StoneBridge: { unresolved: () => JSON.stringify([item]), ack: (id: string, rev: string) => { acked.push(`${id}@${rev}`); return true; } } };
      const holds: Array<Record<string, unknown>> = [];
      const out = await recoverStoneUnresolved({ hold: (h) => holds.push(h as unknown as Record<string, unknown>), findPayment: () => payment, durable: async () => true });
      return { acked, holds, out };
    };
    const paid = { status: 'APPROVED', amount: 200, method: 'DEBIT', nsu: '555', authorization_code: 'AUT1', order_id: 'ord-1', acquirer: 'STONE', terminal_serial: 'S1' };

    it('aprovado e igual em tudo: só o ack, sem trava', async () => {
      const r = await run(approvedRaw, paid);
      expect(r.holds).toEqual([]);
      expect(r.acked).toEqual(['p1@3']);
    });
    it('pagamento recusado, retorno aprovado (mesma chave e valor): trava, sem ack automático da aprovação', async () => {
      const r = await run(approvedRaw, { ...paid, status: 'DECLINED', nsu: null, authorization_code: null });
      expect(r.holds[0]).toMatchObject({ code: 'STONE_RECOVERED_PAYMENT_MISMATCH', idempotency_key: 'KPAID' });
      expect(r.holds[0]!.evidence).toMatchObject({ nsu: '555', authorization_code: 'AUT1', payment_status: 'DECLINED' });
    });
    it('aprovado com valor divergente: trava', async () => {
      expect((await run(approvedRaw, { ...paid, amount: 150 })).holds[0]).toMatchObject({ code: 'STONE_RECOVERED_PAYMENT_MISMATCH' });
    });
    it('aprovado com outra autorização ou outro NSU: trava', async () => {
      expect((await run(approvedRaw, { ...paid, authorization_code: 'OUTRA' })).holds).toHaveLength(1);
      expect((await run(approvedRaw, { ...paid, nsu: '999' })).holds).toHaveLength(1);
    });
    it('recusa registrada e retorno recusado igual: só o ack; recusa registrada e retorno incerto: trava', async () => {
      const dec = { status: 'DECLINED', amount: 200, method: 'DEBIT', nsu: null, authorization_code: null };
      expect((await run(declinedRaw, dec)).holds).toEqual([]);
      expect((await run({ ...declinedRaw, code: '2', success: undefined, reason: undefined, response_code: undefined }, dec)).holds).toHaveLength(1);
    });
    it('retorno conflitante nunca confere, mesmo com o pagamento igual ao primeiro', async () => {
      const r = await run({ ...approvedRaw, state: 'conflict', conflicts: [{ atk: 'B2', authorization_code: 'AUT2' }] }, paid);
      expect(r.holds[0]).toMatchObject({ code: 'STONE_RECOVERED_CONFLICT' });
      expect(r.holds[0]!.evidence).toMatchObject({ conflito1_atk: 'B2', conflito1_authorization_code: 'AUT2' });
    });
    it('sem confirmação de gravação no aparelho, o ack do pagamento espera', async () => {
      const acked: string[] = [];
      g.window = { StoneBridge: { unresolved: () => JSON.stringify([approvedRaw]), ack: (id: string, rev: string) => { acked.push(`${id}@${rev}`); return true; } } };
      await recoverStoneUnresolved({ hold: () => undefined, findPayment: () => paid, durable: async () => false });
      expect(acked).toEqual([]);
    });
    it('stonePaymentMatches não aceita pendência sem resultado', () => {
      expect(stonePaymentMatches({ ...approvedRaw, state: 'lost' } as never, paid)).toBe(false);
    });
  });

  it('a falha do ack de uma pendência não interrompe as outras, e ela continua recuperável', async () => {
    const mk = (n: number) => ({ id: `m${n}`, state: 'lost', request_id: `m${n}`, order_ref: `o${n}`, idempotency_key: `K${n}`, transaction_type: 'credit', amount_cents: 100, rev: n });
    const acked: string[] = [];
    g.window = { StoneBridge: { unresolved: () => JSON.stringify([mk(1), mk(2), mk(3)]), ack: (id: string, rev: string) => { if (id === 'm1') throw new Error('ponte caiu'); acked.push(`${id}@${rev}`); return true; } } };
    const holds: unknown[] = [];
    const out = await recoverStoneUnresolved((h) => holds.push(h));
    expect(holds).toHaveLength(3); // as três travas gravadas; a primeira só ficou sem ack
    expect(acked).toEqual(['m2@2', 'm3@3']);
    expect(out.failed).toBe(1);
  });

  // P0-75-21: repetição nunca vira recusa, mesmo com a maquininha ocupada.
  describe('maquininha ocupada', () => {
    it('mesmo request_id reenviado devolve o mesmo resultado (não vira recusa)', async () => {
      withBridge();
      const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
      const a = d.charge(req('A'));
      const b = d.charge(req('B'));
      deliver(result('A'));
      await a;
      // A já terminou e B espera: A reenviada devolve o resultado dela, não DECLINED.
      await expect(d.charge(req('A'))).resolves.toMatchObject({ status: 'APPROVED' });
      deliver(result('B'));
      await b;
    });
    it('outro request_id com a mesma chave financeira: revisão manual, nunca recusa', async () => {
      const sent = withBridge();
      const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
      const a = d.charge({ ...req('A'), idempotency_key: 'KREP' });
      const rep = await d.charge({ ...req('C'), idempotency_key: 'KREP' });
      expect(rep).toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'STONE_REPEATED_REQUEST' });
      expect(sent).toHaveLength(1);
      deliver(result('A'));
      await a;
    });
    it('sem prova de que a operação é nova (ponte sem known() ou com exceção): revisão manual', async () => {
      g.window = { StoneBridge: { pay: () => undefined } };
      const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
      const a = d.charge({ ...req('A'), idempotency_key: 'K1' });
      await expect(d.charge({ ...req('B'), idempotency_key: 'K2' })).resolves.toMatchObject({ status: 'MANUAL_REVIEW' });
      (g.window!.StoneBridge as Record<string, unknown>).known = () => { throw new Error('x'); };
      await expect(d.charge({ ...req('B2'), idempotency_key: 'K3' })).resolves.toMatchObject({ status: 'MANUAL_REVIEW' });
      deliver(result('A'));
      await a;
    });
    it('a ponte já conhece a operação (reinício): revisão manual', async () => {
      g.window = { StoneBridge: { pay: () => undefined, known: (_r: string, k: string) => k === 'KJA' } };
      const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
      const a = d.charge({ ...req('A'), idempotency_key: 'K1' });
      await expect(d.charge({ ...req('Z'), idempotency_key: 'KJA' })).resolves.toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'STONE_REPEATED_REQUEST' });
      await expect(d.charge({ ...req('Y'), idempotency_key: 'KNOVA' })).resolves.toMatchObject({ status: 'DECLINED' });
      deliver(result('A'));
      await a;
    });
  });

  // P1-75-26: a evidência vai no próprio resultado de revisão manual.
  it('aprovação sem NSU carrega a evidência (ATK, autorização, valor, sem PAN) no resultado', async () => {
    withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('EV'));
    deliver({ ...ok, request_id: 'EV' + sfx });
    const r = await p;
    expect(r).toMatchObject({ status: 'MANUAL_REVIEW', failure_code: 'APPROVED_WITHOUT_NSU' });
    const ev = (r as { evidence?: Record<string, string> }).evidence!;
    expect(ev).toMatchObject({ atk: '37820073187607', authorization_code: '187607', amount: '100' });
    expect(Object.keys(ev)).not.toContain('pan');
  });

  // Codex P2: retorno tardio não apaga o contexto (itens, data, motivo) de uma trava que o checkout já gravou.
  it('trava já existente da mesma chave é preservada e só ganha a evidência', async () => {
    const items = [{ id: 'e1', state: 'result', request_id: 'e1', order_ref: 'ord-1', idempotency_key: 'KEX', transaction_type: 'credit', amount_cents: 2000, rev: 5, atk: 'LATE' }];
    g.window = { StoneBridge: { unresolved: () => JSON.stringify(items), ack: () => true } };
    const holds: Array<Record<string, unknown>> = [];
    const existing = { order_id: 'ord-1', amount: 20, reason: 'Sem resposta da Stone', code: 'STONE_RESULT_TIMEOUT', created_at: '2026-01-01T00:00:00Z', method: 'CREDIT' as const, acquirer: 'STONE' as const, terminal_id: 't1', terminal_serial: 'S', idempotency_key: 'KEX', item_ids: ['a', 'b'] };
    await recoverStoneUnresolved({ hold: (h) => holds.push(h as unknown as Record<string, unknown>), existingHold: () => existing });
    expect(holds[0]).toMatchObject({ code: 'STONE_RESULT_TIMEOUT', item_ids: ['a', 'b'], terminal_id: 't1', reason: 'Sem resposta da Stone' });
    expect(holds[0]!.evidence).toMatchObject({ atk: 'LATE' });
  });

  // P0-75-20: o ack da tela leva a versão do resultado que ela recebeu.
  it('o ack da cobrança usa a versão (rev) do resultado entregue à tela', async () => {
    const acks: string[] = [];
    withBridge();
    (g.window!.StoneBridge as Record<string, unknown>).ack = (id: string, rev: string) => { acks.push(`${id}@${rev}`); return true; };
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('rv1'));
    deliver({ ...result('rv1'), rev: 7 });
    await p;
    expect(acknowledgeStoneCharge('rv1' + sfx)).toBe(true);
    expect(acks).toEqual([`rv1${sfx}@7`]);
    expect(acknowledgeStoneCharge('rv1' + sfx)).toBe(false); // versão já usada
  });

  it('recuperação não confunde com pendência a cobrança que a tela ainda espera', async () => {
    withBridge();
    const d = new StonePosDriver('SMARTPOS_EMBEDDED', null);
    const p = d.charge(req('r1'));
    const sentId = 'r1' + sfx;
    const w = g.window as Record<string, unknown>;
    (w.StoneBridge as Record<string, unknown>).unresolved = () => JSON.stringify([{ id: sentId, state: 'result', request_id: sentId, order_ref: 'o', idempotency_key: 'k', transaction_type: 'debit', amount_cents: 100 }]);
    const holds: unknown[] = [];
    expect((await recoverStoneUnresolved((h) => holds.push(h))).recovered).toBe(0);
    deliver(result('r1'));
    await p;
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

describe('printDocument na Stone (Codex P2)', () => {
  it('imprime DANFE/conferência pela ponte da Stone, com QR e rodapé', async () => {
    const { printDocument } = await import('../lib/payments/drivers');
    const print = vi.fn(() => true);
    g.window = { StoneBridge: { print } };
    const r = printDocument({ title: 'T', lines: ['a'], qr: 'http://qr', footer: ['f'], chassis: 'STONE' });
    expect(r).toBe('REQUESTED');
    expect(JSON.parse((print.mock.calls[0] as unknown as [string])[0])).toEqual(['a', '', 'http://qr', '', 'f']);
    print.mockReturnValue(false);
    expect(() => printDocument({ title: 'T', lines: ['a'], chassis: 'STONE' })).toThrow();
  });
});

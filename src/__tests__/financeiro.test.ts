// @vitest-environment jsdom
/**
 * Financeiro, etapa 1 (src/lib/financeiro.ts): parcelas em centavos, vencimento no fim do mês,
 * situação, conferência da linha da nuvem e as respostas das funções do servidor.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  addDays, addMonths, brasiliaToday, cancelTitle, createTitles, FIN_PIN_REFUSED, fetchSummary, findGroup, installmentsTotal, isValidDay, listPage,
  parseTitleRow, settleTitle, situationOf, splitInstallments, type FinTitle,
} from '../lib/financeiro';
import { clearPending, loadAllPending, loadPending, savePending, type FinPendingIntent } from '../lib/finPending';
import type { FetchLike } from '../lib/sync/supabaseSync';

const CFG = { url: 'https://x.supabase.co/', anonKey: 'anon', accessToken: 'jwt' };
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const row = (over: Partial<FinTitle> = {}): FinTitle => ({
  id: U(1), tenant_id: U(9), group_id: U(2), kind: 'PAYABLE', description: 'Aluguel', category: 'RENT', party_name: null,
  supplier_id: null, purchase_invoice_id: null, installment_no: 1, installments_total: 1, due_date: '2026-12-10', amount: 100,
  status: 'OPEN', paid_on: null, paid_method: null, settled_by_user_id: null, authorized_by_manager_id: null, settled_at: null,
  cancel_reason: null, created_by_user_id: U(3), created_at: '2026-11-30T12:00:00Z', ...over,
});

const READER = { staff_id: U(3), manager_pin: '8642' };
const reply = (status: number, body: unknown): FetchLike => async () => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

describe('datas e parcelas', () => {
  it('conta só dia que existe no calendário', () => {
    expect(isValidDay('2026-02-28')).toBe(true);
    expect(isValidDay('2026-02-30')).toBe(false);
    expect(isValidDay('2024-02-29')).toBe(true);
    expect(isValidDay('2026-2-1')).toBe(false);
    expect(isValidDay(20261210)).toBe(false);
  });

  it('mês mais curto trava no último dia, sem acumular o recuo', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-01-31', 2)).toBe('2026-03-31');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15');
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
  });

  it('divide em centavos sem perder nem criar um centavo', () => {
    const p = splitInstallments(100, 3, '2026-12-10');
    expect(p.map((x) => x.amount)).toEqual([33.34, 33.33, 33.33]);
    expect(installmentsTotal(p)).toBe(100);
    for (const [total, n] of [[0.1, 7], [1234.56, 12], [999.99, 60], [10, 1]] as const) {
      const parts = splitInstallments(total, n, '2026-12-10');
      expect(parts).toHaveLength(n);
      expect(installmentsTotal(parts)).toBe(total);
    }
  });

  it('recusa valor, quantidade e vencimento inválidos', () => {
    expect(() => splitInstallments(0, 1, '2026-12-10')).toThrow();
    expect(() => splitInstallments(-5, 1, '2026-12-10')).toThrow();
    expect(() => splitInstallments(10, 0, '2026-12-10')).toThrow();
    expect(() => splitInstallments(10, 61, '2026-12-10')).toThrow();
    expect(() => splitInstallments(10, 1.5, '2026-12-10')).toThrow();
    expect(() => splitInstallments(0.05, 10, '2026-12-10')).toThrow(/pequeno/);
    expect(() => splitInstallments(10, 2, '2026-02-30')).toThrow();
  });

  it('hoje é o dia de Brasília, não o de Greenwich', () => {
    expect(brasiliaToday(new Date('2026-12-01T02:00:00Z'))).toBe('2026-11-30');
    expect(brasiliaToday(new Date('2026-12-01T03:00:00Z'))).toBe('2026-12-01');
  });
});

describe('situação e resumo', () => {
  it('vencida, vence hoje, em aberto, baixada, cancelada', () => {
    expect(situationOf(row({ due_date: '2026-11-29' }), '2026-11-30')).toBe('OVERDUE');
    expect(situationOf(row({ due_date: '2026-11-30' }), '2026-11-30')).toBe('DUE_TODAY');
    expect(situationOf(row({ due_date: '2026-12-01' }), '2026-11-30')).toBe('OPEN');
    expect(situationOf(row({ status: 'PAID', due_date: '2026-01-01' }), '2026-11-30')).toBe('PAID');
    expect(situationOf(row({ status: 'CANCELED', due_date: '2026-01-01' }), '2026-11-30')).toBe('CANCELED');
  });
});

describe('linha da nuvem', () => {
  it('aceita a linha completa, com NUMERIC em texto', () => {
    const parsed = parseTitleRow({ ...row(), amount: '12.50', paid_on: '2026-11-29' });
    expect(parsed?.amount).toBe(12.5);
    expect(parsed?.paid_on).toBe('2026-11-29');
  });

  it('recusa linha com valor, tipo, situação ou data fora do contrato', () => {
    for (const bad of [{ amount: 0 }, { amount: -1 }, { amount: null }, { amount: 'abc' }, { kind: 'X' }, { status: 'LATE' }, { due_date: '2026-02-30' }, { installment_no: 3, installments_total: 2 }, { id: '' }, { description: '' }]) {
      expect(parseTitleRow({ ...row(), ...bad }), JSON.stringify(bad)).toBeNull();
    }
    expect(parseTitleRow(null)).toBeNull();
    expect(parseTitleRow('x')).toBeNull();
  });
});

describe('chamadas à nuvem', () => {
  it('cria: manda os nomes de argumento da função e confere a resposta', async () => {
    let sent: { url: string; body: Record<string, unknown> } | null = null;
    const f: FetchLike = async (url, init) => {
      sent = { url, body: JSON.parse(init.body ?? '{}') };
      return { ok: true, status: 200, text: async () => JSON.stringify([row({ group_id: U(2) })]) };
    };
    const r = await createTitles(CFG, { group_id: U(2), kind: 'PAYABLE', description: 'Aluguel', category: 'RENT', installments: [{ due_date: '2026-12-10', amount: 100 }], staff_id: U(3), manager_pin: '8642' }, f);
    expect(r.ok).toBe(true);
    expect(sent!.url).toBe('https://x.supabase.co/rest/v1/rpc/tchefood_fin_create');
    expect(Object.keys(sent!.body).sort()).toEqual(['p_category', 'p_description', 'p_group_id', 'p_installments', 'p_kind', 'p_manager_pin', 'p_party_name', 'p_performed_by', 'p_purchase_invoice_id', 'p_supplier_id']);
  });

  it('resposta com número de parcelas diferente do pedido não vale', async () => {
    const r = await createTitles(CFG, { group_id: U(2), kind: 'PAYABLE', description: 'Aluguel', category: 'RENT', installments: [{ due_date: '2026-12-10', amount: 50 }, { due_date: '2027-01-10', amount: 50 }], staff_id: U(3), manager_pin: '8642' }, reply(200, [row()]));
    expect(r).toMatchObject({ ok: false, refused: false });
  });

  it('PIN recusado é definitivo e não vaza nada além do aviso', async () => {
    const r = await settleTitle(CFG, { title_id: U(1), paid_on: '2026-11-30', method: 'PIX', staff_id: U(3), manager_pin: '0000' }, reply(200, { error: 'TCHEFOOD_PIN_RECUSADO' }));
    expect(r).toEqual({ ok: false, refused: true, message: FIN_PIN_REFUSED, code: 'TCHEFOOD_PIN_RECUSADO' });
  });

  it('lançar com PIN recusado não devolve parcelas', async () => {
    const r = await createTitles(CFG, { group_id: U(2), kind: 'PAYABLE', description: 'Aluguel', category: 'RENT', installments: [{ due_date: '2026-12-10', amount: 100 }], staff_id: U(3), manager_pin: '0000' }, reply(200, { error: 'TCHEFOOD_PIN_RECUSADO' }));
    expect(r).toMatchObject({ ok: false, refused: true, code: 'TCHEFOOD_PIN_RECUSADO' });
  });

  it('baixa só vale com o mesmo título e a situação baixada', async () => {
    expect((await settleTitle(CFG, { title_id: U(1), paid_on: '2026-11-30', method: 'PIX', staff_id: U(3), manager_pin: '1' }, reply(200, row({ status: 'OPEN' })))).ok).toBe(false);
    expect((await settleTitle(CFG, { title_id: U(1), paid_on: '2026-11-30', method: 'PIX', staff_id: U(3), manager_pin: '1' }, reply(200, row({ id: U(5), status: 'PAID', paid_on: '2026-11-30', paid_method: 'PIX' })))).ok).toBe(false);
    expect((await settleTitle(CFG, { title_id: U(1), paid_on: '2026-11-30', method: 'PIX', staff_id: U(3), manager_pin: '1' }, reply(200, row({ status: 'PAID', paid_on: '2026-11-30', paid_method: 'PIX' })))).ok).toBe(true);
  });

  it('cancelamento só vale com o título cancelado', async () => {
    expect((await cancelTitle(CFG, { title_id: U(1), reason: 'duplicado', staff_id: U(3), manager_pin: '1' }, reply(200, row({ status: 'PAID', paid_on: '2026-11-30', paid_method: 'PIX' })))).ok).toBe(false);
    expect((await cancelTitle(CFG, { title_id: U(1), reason: 'duplicado', staff_id: U(3), manager_pin: '1' }, reply(200, row({ status: 'CANCELED', cancel_reason: 'duplicado' })))).ok).toBe(true);
  });

  it('recusa do banco (4xx) mostra o texto limpo; 5xx e queda de rede ficam como "sem confirmação"', async () => {
    const refused = await settleTitle(CFG, { title_id: U(1), paid_on: '2026-11-30', method: 'PIX', staff_id: U(3), manager_pin: '1' }, reply(400, { code: 'P0001', message: `TCHEFOOD_FINANCEIRO: título ${U(1)} já foi baixado.` }));
    expect(refused).toMatchObject({ ok: false, refused: true, code: 'TCHEFOOD_FINANCEIRO' });
    expect(!refused.ok && refused.message).toBe('Título já foi baixado.');
    const generic = await settleTitle(CFG, { title_id: U(1), paid_on: '2026-11-30', method: 'PIX', staff_id: U(3), manager_pin: '1' }, reply(400, { code: '42501', message: 'permission denied for table fin_titles' }));
    expect(!generic.ok && generic.message).toMatch(/Erro 400 \(42501\)/);
    expect(!generic.ok && generic.message).not.toMatch(/permission/);
    expect(await settleTitle(CFG, { title_id: U(1), paid_on: '2026-11-30', method: 'PIX', staff_id: U(3), manager_pin: '1' }, reply(503, 'x'))).toMatchObject({ ok: false, refused: false });
    expect(await settleTitle(CFG, { title_id: U(1), paid_on: '2026-11-30', method: 'PIX', staff_id: U(3), manager_pin: '1' }, reply(401, { message: 'JWT expired' }))).toMatchObject({ ok: false, refused: false });
    const down: FetchLike = async () => { throw new Error('Failed to fetch'); };
    expect(await listPage(CFG, { ...READER, kind: 'PAYABLE', filter: 'OPEN', after: null }, down)).toEqual({ ok: false, refused: false, message: 'Sem resposta da nuvem.' });
  });

  it('o resumo vem do banco e só vale com os seis totais em centavos', async () => {
    const ok = { today: '2026-11-30', open_cents: 100, overdue_cents: 10, overdue_count: 1, today_cents: 20, next_seven_cents: 30, settled_month_cents: 40, rev: 'abc' };
    expect(await fetchSummary(CFG, { ...READER, kind: 'PAYABLE' }, reply(200, ok))).toEqual({
      ok: true, value: { today: '2026-11-30', openCents: 100, overdueCents: 10, overdueCount: 1, todayCents: 20, nextSevenCents: 30, settledMonthCents: 40, rev: 'abc' },
    });
    for (const bad of [{ open_cents: null }, { open_cents: 1.5 }, { overdue_count: -1 }, { today: '2026-02-30' }, { settled_month_cents: '40' }, { rev: '' }, { rev: null }]) {
      expect(await fetchSummary(CFG, { ...READER, kind: 'PAYABLE' }, reply(200, { ...ok, ...bad })), JSON.stringify(bad)).toMatchObject({ ok: false, refused: false });
    }
    expect(await fetchSummary(CFG, { ...READER, kind: 'PAYABLE' }, reply(200, { error: 'TCHEFOOD_PIN_RECUSADO' }))).toMatchObject({ ok: false, refused: true, code: 'TCHEFOOD_PIN_RECUSADO' });
  });

  it('a lista vem por cursor, conta o que não entendeu e repassa o cursor sem mexer', async () => {
    const page = { today: '2026-11-30', rev: 'r1', rows: [row(), { id: 'x' }], next: { rank: 0, due: '2026-12-10', id: U(1) } };
    const sent: Array<Record<string, unknown>> = [];
    const spy: FetchLike = async (url, init) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return reply(200, page)(url, init);
    };
    const r = await listPage(CFG, { ...READER, kind: 'PAYABLE', filter: 'OVERDUE', after: { rank: 0, due: '2026-12-01', id: U(5) } }, spy);
    expect(r).toEqual({ ok: true, value: { today: '2026-11-30', titles: [row()], skipped: 1, next: { rank: 0, due: '2026-12-10', id: U(1) }, rev: 'r1' } });
    expect(sent[0]).toMatchObject({ p_kind: 'PAYABLE', p_filter: 'OVERDUE', p_limit: 50, p_after: { rank: 0, due: '2026-12-01', id: U(5) }, p_performed_by: READER.staff_id, p_manager_pin: READER.manager_pin });
    expect(await listPage(CFG, { ...READER, kind: 'PAYABLE', filter: 'ALL', after: null }, reply(200, { ...page, next: null }))).toMatchObject({ ok: true, value: { next: null } });
    for (const bad of [{ rows: 'x' }, { rev: '' }, { rev: null }, { today: 'ontem' }, { next: { rank: 'a', due: '2026-12-10', id: U(1) } }, { next: { rank: 0, due: '2026-13-10', id: U(1) } }]) {
      expect(await listPage(CFG, { ...READER, kind: 'PAYABLE', filter: 'ALL', after: null }, reply(200, { ...page, ...bad })), JSON.stringify(bad)).toMatchObject({ ok: false, refused: false });
    }
  });

  it('a conferência do lançamento só aceita linhas do mesmo group_id', async () => {
    expect(await findGroup(CFG, { ...READER, group_id: U(2) }, reply(200, []))).toEqual({ ok: true, value: [] });
    const found = await findGroup(CFG, { ...READER, group_id: U(2) }, reply(200, [row()]));
    expect(found.ok && found.value.map((t) => t.id)).toEqual([U(1)]);
    expect(await findGroup(CFG, { ...READER, group_id: U(7) }, reply(200, [row()]))).toMatchObject({ ok: false, refused: false });
    expect(await findGroup(CFG, { ...READER, group_id: U(2) }, reply(200, [{ id: 'x' }]))).toMatchObject({ ok: false, refused: false });
  });
});

describe('lançamento sem resposta guardado no aparelho', () => {
  const intent = (over: Partial<FinPendingIntent> = {}): FinPendingIntent => ({
    v: 1, tenant_id: U(9), staff_id: U(3), group_id: U(2), kind: 'PAYABLE', description: 'Aluguel', category: 'RENT', party_name: null,
    supplier_id: null, installments: [{ due_date: '2026-12-10', amount: 100 }], saved_at: '2026-11-30T12:00:00Z', ...over,
  });

  it('grava, lê de volta e limpa; não guarda PIN', () => {
    localStorage.clear();
    expect(savePending(intent())).toBe(true);
    expect(loadPending(U(9))).toEqual(intent());
    expect(JSON.stringify(Object.values(localStorage))).not.toMatch(/pin/i);
    expect(loadPending(U(8))).toBeNull(); // outra loja não vê
    clearPending(U(9), intent().group_id);
    expect(loadPending(U(9))).toBeNull();
  });

  it('duas abas intercaladas: cada lançamento tem a sua chave, nenhum some nem é sobrescrito', () => {
    localStorage.clear();
    const a = intent({ saved_at: '2026-11-30T12:00:00Z' });
    const b = intent({ group_id: U(77), saved_at: '2026-11-30T12:00:01Z', description: 'Outra conta' });
    // Intercalação forçada: as duas abas "leem vazio" antes de gravar; como gravar é uma operação só sobre a chave de cada uma, as duas ficam.
    expect(loadPending(U(9))).toBeNull();
    expect(loadPending(U(9))).toBeNull();
    expect(savePending(a)).toBe(true);
    expect(savePending(b)).toBe(true);
    expect(loadAllPending(U(9)).map((x) => x.group_id)).toEqual([a.group_id, b.group_id]);
    // A aba B resolve o dela: só a chave dela sai; a pendência da aba A continua.
    clearPending(U(9), b.group_id);
    expect(loadAllPending(U(9)).map((x) => x.group_id)).toEqual([a.group_id]);
    clearPending(U(9), b.group_id); // limpar duas vezes não mexe na do outro
    expect(loadPending(U(9))?.group_id).toBe(a.group_id);
    expect(savePending(a)).toBe(true); // o mesmo lançamento pode regravar
    clearPending(U(9), a.group_id);
    expect(loadPending(U(9))).toBeNull();
    // Nenhum PIN no armazenamento.
    savePending(a);
    expect(JSON.stringify(Object.values(localStorage))).not.toMatch(/pin/i);
  });

  it('o armazenamento de uma loja não aparece para outra', () => {
    localStorage.clear();
    savePending(intent());
    expect(loadAllPending(U(8))).toEqual([]);
  });

  it('dado estragado ou de outra versão vira "nada pendente", sem quebrar a tela', () => {
    for (const bad of ['', '{', 'null', '[]', JSON.stringify({ ...intent(), v: 2 }), JSON.stringify({ ...intent(), kind: 'X' }), JSON.stringify({ ...intent(), installments: [] }),
      JSON.stringify({ ...intent(), installments: [{ due_date: '2026-02-30', amount: 10 }] }), JSON.stringify({ ...intent(), installments: [{ due_date: '2026-12-10', amount: 'x' }] }),
      JSON.stringify({ ...intent(), tenant_id: U(1) })]) {
      localStorage.clear();
      localStorage.setItem(`tchefood.fin.pending.${U(9)}.${intent().group_id}`, bad);
      expect(loadPending(U(9)), bad).toBeNull();
    }
  });

  it('sem armazenamento do navegador, salvar devolve false (a tela avisa e não envia)', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('cheio'); });
    expect(savePending(intent())).toBe(false);
    spy.mockRestore();
  });
});

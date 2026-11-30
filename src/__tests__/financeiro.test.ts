/**
 * Financeiro, etapa 1 (src/lib/financeiro.ts): parcelas em centavos, vencimento no fim do mês,
 * situação e resumo, conferência da linha da nuvem e as respostas das funções do servidor.
 */
import { describe, expect, it } from 'vitest';
import {
  addDays, addMonths, brasiliaToday, cancelTitle, createTitles, FIN_PIN_REFUSED, installmentsTotal, isValidDay, listTitles,
  parseTitleRow, settleTitle, situationOf, sortTitles, splitInstallments, summarize, type FinTitle,
} from '../lib/financeiro';
import type { FetchLike } from '../lib/sync/supabaseSync';

const CFG = { url: 'https://x.supabase.co/', anonKey: 'anon', accessToken: 'jwt' };
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const row = (over: Partial<FinTitle> = {}): FinTitle => ({
  id: U(1), tenant_id: U(9), group_id: U(2), kind: 'PAYABLE', description: 'Aluguel', category: 'RENT', party_name: null,
  supplier_id: null, purchase_invoice_id: null, installment_no: 1, installments_total: 1, due_date: '2026-12-10', amount: 100,
  status: 'OPEN', paid_on: null, paid_method: null, settled_by_user_id: null, authorized_by_manager_id: null, settled_at: null,
  cancel_reason: null, created_by_user_id: U(3), created_at: '2026-11-30T12:00:00Z', ...over,
});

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

  it('soma por tipo, só o que está em aberto, e o pago do mês', () => {
    const list = [
      row({ id: U(1), amount: 10.1, due_date: '2026-11-20' }),
      row({ id: U(2), amount: 20.2, due_date: '2026-11-30' }),
      row({ id: U(3), amount: 30.3, due_date: '2026-12-07' }),
      row({ id: U(4), amount: 40.4, due_date: '2026-12-08' }),
      row({ id: U(5), amount: 50, status: 'PAID', paid_on: '2026-11-02', paid_method: 'PIX' }),
      row({ id: U(6), amount: 60, status: 'PAID', paid_on: '2026-10-31', paid_method: 'PIX' }),
      row({ id: U(7), amount: 70, status: 'CANCELED' }),
      row({ id: U(8), amount: 80, kind: 'RECEIVABLE', category: 'OTHER', due_date: '2026-11-20' }),
    ];
    const s = summarize(list, 'PAYABLE', '2026-11-30');
    expect(s).toEqual({ openCents: 10100, overdueCents: 1010, overdueCount: 1, todayCents: 2020, nextSevenCents: 3030, settledMonthCents: 5000 });
    expect(summarize(list, 'RECEIVABLE', '2026-11-30').openCents).toBe(8000);
  });

  it('ordena abertos por vencimento, depois baixados e cancelados', () => {
    const sorted = sortTitles([
      row({ id: U(1), status: 'CANCELED' }), row({ id: U(2), due_date: '2026-12-20' }), row({ id: U(3), status: 'PAID', paid_on: '2026-11-01', paid_method: 'PIX' }), row({ id: U(4), due_date: '2026-12-01' }),
    ]);
    expect(sorted.map((t) => t.id)).toEqual([U(4), U(2), U(3), U(1)]);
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
    expect(await listTitles(CFG, down)).toEqual({ ok: false, refused: false, message: 'Sem resposta da nuvem.' });
  });

  it('a lista conta o que não entendeu, junta as páginas mesmo com teto menor do servidor e avisa do limite', async () => {
    const paged = (all: unknown[], cap: number, calls: string[] = []): FetchLike => async (url) => {
      calls.push(String(url));
      const u = new URL(String(url));
      const offset = Number(u.searchParams.get('offset') ?? 0);
      const limit = Math.min(Number(u.searchParams.get('limit') ?? 0), cap);
      return { ok: true, status: 200, text: async () => JSON.stringify(all.slice(offset, offset + limit)) };
    };
    const r = await listTitles(CFG, paged([row(), { id: 'x' }], 1000));
    expect(r).toEqual({ ok: true, value: { titles: [row()], skipped: 1, truncated: false } });
    const some = Array.from({ length: 1350 }, (_, i) => ({ ...row(), id: U(100 + i), group_id: U(100 + i) }));
    const calls: string[] = [];
    const capped = await listTitles(CFG, paged(some, 500, calls));
    expect(capped.ok && capped.value.titles.length).toBe(1350);
    expect(capped.ok && capped.value.truncated).toBe(false);
    expect(calls.every((c) => c.includes('order=due_date,installment_no,id'))).toBe(true);
    const many = Array.from({ length: 2500 }, (_, i) => ({ ...row(), id: U(100 + i), group_id: U(100 + i) }));
    const big = await listTitles(CFG, paged(many, 1000));
    expect(big.ok && big.value.truncated).toBe(true);
  });
});

// @vitest-environment jsdom
/**
 * Tela Retaguarda › Financeiro: só dono e gerente; sem nuvem não lança; lista e resumo do que a nuvem devolve;
 * baixa e cancelamento pedem o PIN; lançamento parcelado manda as parcelas certas.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBackOfficeTabs } from '../screens/BackOffice';
import { Financeiro } from '../screens/Financeiro';
import { useTcheStore } from '../store/useTcheStore';
import type { StaffUser } from '../types';

const calls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
let titles: Array<Record<string, unknown>> = [];
let freshNull = false;
let freshGate: Promise<void> | null = null;
let nextReply: (url: string, body: Record<string, unknown> | null) => { status: number; body: unknown } | null = () => null;

vi.mock('../lib/sync/useCloudSync', async (orig) => ({
  ...(await orig<typeof import('../lib/sync/useCloudSync')>()),
  freshCloudConfig: async () => {
    const g = freshGate;
    if (g) { freshGate = null; await g; }
    if (freshNull) return null;
    return { url: 'https://x.supabase.co', anonKey: 'anon', accessToken: 'jwt' };
  },
}));

const staff = [
  { id: 'own', name: 'Dono', role: 'OWNER', active: true, pin_code: '8888' },
  { id: 'cx', name: 'Caixa', role: 'CASHIER', active: true, pin_code: '5555' },
] as unknown as StaffUser[];

const T = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const title = (over: Record<string, unknown> = {}) => ({
  id: T(1), tenant_id: T(9), group_id: T(2), kind: 'PAYABLE', description: 'Aluguel de dezembro', category: 'RENT', party_name: 'Imobiliária', supplier_id: null,
  purchase_invoice_id: null, installment_no: 1, installments_total: 1, due_date: '2026-12-10', amount: 3500, status: 'OPEN', paid_on: null, paid_method: null,
  settled_by_user_id: null, authorized_by_manager_id: null, settled_at: null, cancel_reason: null, created_by_user_id: T(3), created_at: '2026-11-30T12:00:00Z', ...over,
});

const OWNER_PIN = '8888';
let serverToday = '2026-11-30';
let listRevOverride: string | null = null;

/** O banco de mentira: confere o PIN, calcula o resumo e pagina a lista como as funções do servidor. */
function server(url: string, body: Record<string, unknown> | null): { status: number; body: unknown } | null {
  if (body && url.includes('tchefood_fin_create')) {
    const inst = body.p_installments as Array<{ due_date: string; amount: number }>;
    const made = inst.map((p, i) => title({ id: T(700 + i), group_id: body.p_group_id, kind: body.p_kind, description: body.p_description, category: body.p_category, installment_no: i + 1, installments_total: inst.length, due_date: p.due_date, amount: p.amount }));
    titles = [...titles, ...made];
    return { status: 200, body: made };
  }
  if (body && url.includes('tchefood_fin_discard')) {
    if (body.p_manager_pin !== OWNER_PIN) return { status: 200, body: { error: 'TCHEFOOD_PIN_RECUSADO' } };
    const found = titles.filter((t) => t.group_id === body.p_group_id);
    return { status: 200, body: found.length > 0 ? { status: 'EXISTS', rows: found } : { status: 'DISCARDED', rows: [] } };
  }
  if (!body || !/tchefood_fin_(overview|list|group)/.test(url)) return null;
  if (body.p_manager_pin !== OWNER_PIN) return { status: 200, body: { error: 'TCHEFOOD_PIN_RECUSADO' } };
  const rank = (t: Record<string, unknown>) => (t.status === 'OPEN' ? 0 : t.status === 'PAID' ? 1 : 2);
  if (url.includes('tchefood_fin_group')) return { status: 200, body: titles.filter((t) => t.group_id === body.p_group_id) };
  const ofKind = titles.filter((t) => t.kind === body.p_kind);
  // Mesma semântica do banco (tchefood_fin_rev): dia + quantidade de títulos + pagos + cancelados.
  const rev = () => `${serverToday}|${ofKind.length}|${ofKind.filter((t) => t.status === 'PAID').length}|${ofKind.filter((t) => t.status === 'CANCELED').length}`;
  if (url.includes('tchefood_fin_overview')) {
    const c = (rows: Array<Record<string, unknown>>) => rows.reduce((n, t) => n + Math.round(Number(t.amount) * 100), 0);
    const open = ofKind.filter((t) => t.status === 'OPEN');
    const due = (t: Record<string, unknown>) => String(t.due_date);
    return { status: 200, body: {
      today: serverToday, open_cents: c(open), overdue_cents: c(open.filter((t) => due(t) < serverToday)), overdue_count: open.filter((t) => due(t) < serverToday).length,
      today_cents: c(open.filter((t) => due(t) === serverToday)), next_seven_cents: 0, settled_month_cents: 0,
      rev: rev(),
    } };
  }
  const filter = String(body.p_filter);
  const rows = ofKind
    .filter((t) => filter === 'ALL' || (filter === 'OPEN' ? t.status === 'OPEN' : filter === 'OVERDUE' ? t.status === 'OPEN' && String(t.due_date) < serverToday : t.status === filter))
    .sort((x, y) => rank(x) - rank(y) || String(x.due_date).localeCompare(String(y.due_date)) || String(x.id).localeCompare(String(y.id)));
  const after = body.p_after as { id: string } | null;
  const start = after ? rows.findIndex((t) => t.id === after.id) + 1 : 0;
  const limit = Number(body.p_limit);
  const page = rows.slice(start, start + limit);
  const last = page[page.length - 1];
  return { status: 200, body: { today: serverToday, rev: listRevOverride ?? rev(), rows: page, next: start + limit < rows.length && last ? { rank: rank(last), due: last.due_date, id: last.id } : null } };
}

beforeEach(() => {
  calls.length = 0;
  nextReply = () => null;
  serverToday = '2026-11-30';
  listRevOverride = null;
  localStorage.clear();
  titles = [title(), title({ id: T(4), group_id: T(5), description: 'Conta de luz', due_date: '2026-11-20', amount: 400.5 })];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T12:00:00-03:00'));
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, body });
    const r = nextReply(url, body) ?? server(url, body) ?? { status: 200, body: null };
    return { ok: r.status < 300, status: r.status, text: async () => JSON.stringify(r.body) };
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(userId: string, cloud = true) {
  act(() => {
    useTcheStore.setState({
      staff,
      currentUserId: userId,
      suppliers: [],
      cloud: cloud ? ({ url: 'https://x.supabase.co', anon_key: 'anon', email: 'a@b.c', access_token: 'jwt', refresh_token: 'r', expires_at: 9_999_999_999, tenant_id: useTcheStore.getState().tenant.id } as never) : null,
    } as never);
  });
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await act(async () => { await Promise.resolve(); });
};
const pinKeys = async (pin: string) => {
  for (const d of pin) fireEvent.click(screen.getByRole('button', { name: d }));
};
async function openFinanceiro() {
  setup('own');
  render(<Financeiro />);
  await pinKeys(OWNER_PIN);
  await waitFor(() => expect(screen.getByText('Aluguel de dezembro')).toBeTruthy());
}
const pendingKeys = () => Object.keys(localStorage).filter((k) => k.startsWith('tchefood.fin.pending.'));
const pendingStored = () => pendingKeys().map((k) => localStorage.getItem(k)).join('');
const readCalls = () => calls.filter((c) => /tchefood_fin_(overview|list|group)/.test(c.url));
const discardCalls = () => calls.filter((c) => c.url.includes('tchefood_fin_discard'));
const createCalls = () => calls.filter((c) => c.url.includes('tchefood_fin_create'));

describe('Financeiro (tela)', () => {
  it('a aba só aparece para dono e gerente', () => {
    setup('cx');
    expect(renderHook(() => useBackOfficeTabs()).result.current.some((t) => t.key === 'financeiro')).toBe(false);
    setup('own');
    expect(renderHook(() => useBackOfficeTabs()).result.current.some((t) => t.key === 'financeiro')).toBe(true);
  });

  it('o caixa que chegasse à tela não vê nada e, esperando as promessas, nenhuma chamada sai', async () => {
    setup('cx');
    render(<Financeiro />);
    expect(screen.getByText(/só do gerente e do proprietário/)).toBeTruthy();
    await flush();
    expect(calls).toHaveLength(0);
    expect(pendingKeys()).toHaveLength(0);
  });

  it('sem nuvem avisa e não chama nada', async () => {
    setup('own', false);
    render(<Financeiro />);
    expect(screen.getByText(/precisa da internet/)).toBeTruthy();
    await flush();
    expect(calls).toHaveLength(0);
  });

  it('nada é consultado antes do PIN do gerente; PIN errado é recusado e o certo abre a lista com o PIN enviado', async () => {
    setup('own');
    render(<Financeiro />);
    await flush();
    expect(calls).toHaveLength(0);
    expect(screen.getByRole('group', { name: 'PIN do gerente' })).toBeTruthy();
    await pinKeys('0000');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/recusou o PIN/));
    expect(screen.queryByText('Aluguel de dezembro')).toBeNull();
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Aluguel de dezembro')).toBeTruthy());
    expect(readCalls().every((c) => c.body!.p_performed_by === 'own')).toBe(true);
    expect(readCalls().filter((c) => c.body!.p_manager_pin === OWNER_PIN).length).toBeGreaterThanOrEqual(2);
  });

  it('mostra o resumo calculado pela nuvem e a lista com a situação de cada conta', async () => {
    await openFinanceiro();
    expect(screen.getByText('Conta de luz')).toBeTruthy();
    expect(screen.getByText('Vencida')).toBeTruthy();
    const summary = screen.getByLabelText('Resumo');
    expect(summary.textContent).toMatch(/3\.900,50/);
    expect(summary.textContent).toMatch(/400,50/);
  });

  it('a lista anda por páginas (carregar mais) sem repetir conta, e o resumo não depende da página', async () => {
    titles = Array.from({ length: 120 }, (_, i) => title({ id: T(100 + i), group_id: T(300 + i), description: `Conta ${String(i).padStart(3, '0')}`, due_date: '2027-01-15', amount: 10 }));
    setup('own');
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Conta 000')).toBeTruthy());
    expect(screen.queryByText('Conta 050')).toBeNull();
    expect(screen.getByLabelText('Resumo').textContent).toMatch(/1\.200,00/); // as 120 contas, não só as 50 da página
    fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
    await waitFor(() => expect(screen.getByText('Conta 050')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
    await waitFor(() => expect(screen.getByText('Conta 119')).toBeTruthy());
    expect(screen.getAllByText(/^Conta \d{3}$/)).toHaveLength(120);
    expect(screen.queryByRole('button', { name: /Carregar mais/ })).toBeNull();
    const pages = calls.filter((c) => c.url.includes('tchefood_fin_list'));
    expect(pages.map((c) => (c.body!.p_after as { id: string } | null)?.id ?? null)).toEqual([null, T(149), T(199)]);
  });

  it('só a aba "a pagar" lista contas a pagar; "a receber" fica vazia', async () => {
    await openFinanceiro();
    fireEvent.click(screen.getByRole('tab', { name: 'A receber' }));
    await waitFor(() => expect(screen.queryByText('Aluguel de dezembro')).toBeNull());
    expect(screen.getByText(/Nenhuma conta a receber/)).toBeTruthy();
  });

  it('baixa: PIN errado mostra a recusa e a conta continua em aberto; PIN certo baixa e recarrega', async () => {
    await openFinanceiro();
    fireEvent.click(screen.getAllByRole('button', { name: /Pagar/ })[0]!);
    nextReply = (url) => (url.includes('tchefood_fin_settle') ? { status: 200, body: { error: 'TCHEFOOD_PIN_RECUSADO' } } : null);
    await pinKeys('0000');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/recusou o PIN/));
    const sent = calls.find((c) => c.url.includes('tchefood_fin_settle'))!;
    expect(sent.body).toMatchObject({ p_title_id: T(4), p_method: 'PIX', p_performed_by: 'own', p_manager_pin: '0000' });

    const paid = title({ id: T(4), group_id: T(5), description: 'Conta de luz', due_date: '2026-11-20', amount: 400.5, status: 'PAID', paid_on: '2026-11-30', paid_method: 'PIX', settled_by_user_id: 'own', authorized_by_manager_id: 'own', settled_at: '2026-11-30T15:00:00Z' });
    nextReply = (url) => (url.includes('tchefood_fin_settle') ? { status: 200, body: paid } : null);
    titles = [title(), paid];
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.filter((c) => c.url.includes('tchefood_fin_settle'))).toHaveLength(2);
  });

  async function fillNewTitle() {
    fireEvent.click(screen.getByRole('button', { name: /Novo lançamento/ }));
    fireEvent.change(screen.getByLabelText(/Descrição/), { target: { value: 'Compra de carne' } });
    fireEvent.change(screen.getByLabelText(/Valor total/), { target: { value: '1.000,00' } });
    fireEvent.change(screen.getByLabelText(/Parcelas \(1 a 60\)/), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText(/Primeiro vencimento/), { target: { value: '2026-12-31' } });
    expect(screen.getByLabelText('Parcelas').textContent).toMatch(/333,34/);
  }

  it('lança uma conta em 3 parcelas com as parcelas certas', async () => {
    await openFinanceiro();
    await fillNewTitle();
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0]!.body!.p_installments).toEqual([
      { due_date: '2026-12-31', amount: 333.34 },
      { due_date: '2027-01-31', amount: 333.33 },
      { due_date: '2027-02-28', amount: 333.33 },
    ]);
    expect(createCalls()[0]!.body).toMatchObject({ p_kind: 'PAYABLE', p_category: 'SUPPLIES', p_performed_by: 'own', p_manager_pin: OWNER_PIN });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(pendingKeys()).toHaveLength(0); // gravou: nada ficou pendente
  });

  it('outra aba grava uma pendência enquanto a sessão renova: o envio mantém o próprio identificador e não mexe na pendência alheia', async () => {
    await openFinanceiro();
    const tenant = useTcheStore.getState().tenant.id;
    await fillNewTitle();
    let release: () => void = () => undefined;
    freshGate = new Promise<void>((r) => { release = r; });
    await pinKeys(OWNER_PIN);
    const B = { v: 1, tenant_id: tenant, staff_id: 'own', group_id: T(952), kind: 'PAYABLE', description: 'Pendência B', category: 'RENT', party_name: null, supplier_id: null, installments: [{ due_date: '2026-12-10', amount: 50 }], saved_at: '2026-11-30T12:00:01Z' };
    const kB = `tchefood.fin.pending.${tenant}.${B.group_id}`;
    localStorage.setItem(kB, JSON.stringify(B));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: kB })); });
    freshGate = null;
    release();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0]!.body!.p_group_id).not.toBe(T(952));
    expect(createCalls()[0]!.body!.p_description).toBe('Compra de carne');
    expect(localStorage.getItem(kB)).not.toBeNull(); // a pendência da outra aba continua intacta
  });

  it('lançamento sem resposta fica guardado (sem o PIN), trava o novo e sobrevive a fechar e reabrir; repetir usa o mesmo identificador', async () => {
    await openFinanceiro();
    await fillNewTitle();
    nextReply = (url) => (url.includes('tchefood_fin_create') ? { status: 503, body: 'x' } : null);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText(/ficou sem resposta da nuvem/)).toBeTruthy());
    expect(screen.queryByRole('dialog')).toBeNull();
    const first = createCalls()[0]!.body!;
    const stored = pendingStored();
    expect(pendingKeys()).toHaveLength(1);
    expect(stored).toContain(String(first.p_group_id));
    expect(stored).not.toContain(OWNER_PIN);
    expect(stored).not.toMatch(/pin/i);
    expect((screen.getByRole('button', { name: /Novo lançamento/ }) as HTMLButtonElement).disabled).toBe(true);

    // Fecha a tela e abre de novo (o aparelho foi recarregado): a pendência continua e o novo lançamento segue travado.
    cleanup();
    nextReply = () => null;
    setup('own');
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText(/ficou sem resposta da nuvem/)).toBeTruthy());
    expect((screen.getByRole('button', { name: /Novo lançamento/ }) as HTMLButtonElement).disabled).toBe(true);

    // A nuvem não tem o lançamento: repete com o PIN, com o mesmo identificador e as mesmas parcelas.
    fireEvent.click(screen.getByRole('button', { name: 'Conferir na nuvem' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Repetir o lançamento' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Repetir o lançamento' }));
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(createCalls()).toHaveLength(2));
    expect(createCalls()[1]!.body!.p_group_id).toBe(first.p_group_id);
    expect(createCalls()[1]!.body!.p_installments).toEqual(first.p_installments);
    await waitFor(() => expect(screen.queryByText(/ficou sem resposta da nuvem/)).toBeNull());
    expect(pendingKeys()).toHaveLength(0);
  });

  it('se a nuvem já gravou o lançamento que ficou sem resposta, conferir resolve sem lançar de novo', async () => {
    await openFinanceiro();
    await fillNewTitle();
    nextReply = (url) => (url.includes('tchefood_fin_create') ? { status: 0 + 503, body: 'x' } : null);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText(/ficou sem resposta da nuvem/)).toBeTruthy());
    const group = String(createCalls()[0]!.body!.p_group_id);
    // A gravação tinha dado certo no servidor: a conferência acha as parcelas.
    nextReply = () => null;
    titles = [...titles, ...[1, 2, 3].map((n) => title({ id: T(500 + n), group_id: group, description: 'Compra de carne', installment_no: n, installments_total: 3 }))];
    fireEvent.click(screen.getByRole('button', { name: 'Conferir na nuvem' }));
    await waitFor(() => expect(screen.queryByText(/ficou sem resposta da nuvem/)).toBeNull());
    expect(createCalls()).toHaveLength(1);
    expect(pendingKeys()).toHaveLength(0);
    expect((screen.getByRole('button', { name: /Novo lançamento/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('descartar o pendente só aparece depois de conferir e a nuvem não ter o lançamento', async () => {
    await openFinanceiro();
    await fillNewTitle();
    nextReply = (url) => (url.includes('tchefood_fin_create') ? { status: 503, body: 'x' } : null);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText(/ficou sem resposta da nuvem/)).toBeTruthy());
    nextReply = () => null;
    expect(screen.queryByRole('button', { name: 'Descartar' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Conferir na nuvem' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Descartar' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    await waitFor(() => expect(screen.queryByText(/ficou sem resposta da nuvem/)).toBeNull());
    expect(pendingKeys()).toHaveLength(0);
    // O descarte é definitivo no servidor: a nuvem foi avisada com o identificador do lançamento.
    expect(discardCalls()).toHaveLength(1);
    expect(discardCalls()[0]!.body!.p_group_id).toBe(createCalls()[0]!.body!.p_group_id);
  });

  it('descartar sem a nuvem confirmar mantém a pendência; se a gravação já terminou, não descarta', async () => {
    await openFinanceiro();
    await fillNewTitle();
    nextReply = (url) => (url.includes('tchefood_fin_create') ? { status: 503, body: 'x' } : null);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText(/ficou sem resposta da nuvem/)).toBeTruthy());
    nextReply = () => null;
    fireEvent.click(screen.getByRole('button', { name: 'Conferir na nuvem' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Descartar' })).toBeTruthy());
    // A nuvem não responde ao descarte: a pendência fica.
    nextReply = (url) => (url.includes('tchefood_fin_discard') ? { status: 503, body: 'x' } : null);
    fireEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(pendingKeys()).toHaveLength(1);
    // A gravação original terminou depois da conferência: o servidor devolve as parcelas e nada é descartado.
    const group = String(createCalls()[0]!.body!.p_group_id);
    titles = [...titles, title({ id: T(900), group_id: group, description: 'Compra de carne' })];
    nextReply = () => null;
    fireEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    await waitFor(() => expect(screen.queryByText(/ficou sem resposta da nuvem/)).toBeNull());
    expect(pendingKeys()).toHaveLength(0);
    expect(createCalls()).toHaveLength(1);
  });

  const manyOpen = () => Array.from({ length: 120 }, (_, i) => title({ id: T(100 + i), group_id: T(300 + i), description: `Conta ${String(i).padStart(3, '0')}`, due_date: '2026-11-10', amount: 10 }));
  const settledElsewhere = (id: string, status: 'PAID' | 'CANCELED') => {
    titles = titles.map((t) => (t.id === id
      ? { ...t, status, paid_on: status === 'PAID' ? '2026-11-30' : null, paid_method: status === 'PAID' ? 'PIX' : null, cancel_reason: status === 'CANCELED' ? 'cancelada no outro aparelho' : null,
          settled_by_user_id: T(3), authorized_by_manager_id: T(3), settled_at: '2026-11-30T15:00:00Z' }
      : t));
  };

  for (const [filter, change] of [['Em aberto', 'PAID'], ['Em aberto', 'CANCELED'], ['Vencidas', 'PAID'], ['Vencidas', 'CANCELED'], ['Todas', 'PAID'], ['Todas', 'CANCELED']] as const) {
    it(`dois aparelhos: conta ${change === 'PAID' ? 'baixada' : 'cancelada'} no outro aparelho não fica aberta ao carregar mais (filtro ${filter})`, async () => {
      titles = manyOpen();
      setup('own');
      render(<Financeiro />);
      await pinKeys(OWNER_PIN);
      await waitFor(() => expect(screen.getByText('Conta 000')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: filter }));
      await waitFor(() => expect(screen.getByRole('button', { name: filter }).getAttribute('aria-pressed')).toBe('true'));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Cancelar Conta 000' })).toBeTruthy());
      // O outro aparelho mexe numa conta já carregada aqui.
      settledElsewhere(T(100), change);
      fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
      await waitFor(() => expect(screen.getByText(/mudaram em outro aparelho/)).toBeTruthy());
      // A lista foi refeita pelo servidor: a conta não aparece aberta (sem Pagar nem Cancelar) e nunca aparece duplicada.
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancelar Conta 000' })).toBeNull());
      expect(screen.queryAllByText('Conta 000').length).toBeLessThanOrEqual(1);
      expect(screen.getByLabelText('Resumo').textContent).toMatch(/1\.190,00/);
    });
  }

  it('falha só no resumo ao carregar mais: não junta a página nem mostra total velho como atual', async () => {
    titles = manyOpen();
    setup('own');
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Conta 000')).toBeTruthy());
    expect(screen.getByLabelText('Resumo').textContent).toMatch(/1\.200,00/);
    nextReply = (url) => (url.includes('tchefood_fin_overview') ? { status: 503, body: 'x' } : null);
    fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/conferir se as contas mudaram/));
    expect(screen.queryByText('Conta 050')).toBeNull();
    expect(screen.getByLabelText('Resumo').textContent).not.toMatch(/1\.200,00/);
    // Outro aparelho baixa uma conta já carregada; ao tentar de novo sem a marca anterior, a lista é refeita (não junta página velha).
    settledElsewhere(T(100), 'PAID');
    nextReply = () => null;
    fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
    await waitFor(() => expect(screen.getByLabelText('Resumo').textContent).toMatch(/1\.190,00/));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancelar Conta 000' })).toBeNull());
    expect(screen.queryByText('Conta 051')).toBeNull(); // voltou à primeira página
    // Atualizar também refaz tudo.
    fireEvent.click(screen.getByRole('button', { name: 'Atualizar' }));
    await waitFor(() => expect(screen.getByLabelText('Resumo').textContent).toMatch(/1\.190,00/));
  });

  it('lista e resumo de versões diferentes (outro aparelho mexeu no meio da leitura): lê de novo até as marcas baterem', async () => {
    titles = manyOpen();
    setup('own');
    // A primeira leitura da lista vem com uma marca velha; a segunda, já certa.
    listRevOverride = 'marca-velha';
    let listCalls = 0;
    const base = nextReply;
    nextReply = (url, body) => {
      if (url.includes('tchefood_fin_list')) { listCalls += 1; if (listCalls >= 2) listRevOverride = null; }
      return base(url, body);
    };
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Conta 000')).toBeTruthy());
    expect(listCalls).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('marcas que nunca batem: não mostra par inconsistente, avisa para atualizar', async () => {
    titles = manyOpen();
    setup('own');
    listRevOverride = 'marca-velha';
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/mudando em outro aparelho/));
    expect(screen.queryByText('Conta 000')).toBeNull();
  });

  it('mudança em outro aparelho e o recarregamento falha (503): sem aviso de atualizado e sem resumo velho como atual', async () => {
    titles = manyOpen();
    setup('own');
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Conta 000')).toBeTruthy());
    expect(screen.getByLabelText('Resumo').textContent).toMatch(/1\.200,00/);
    settledElsewhere(T(100), 'PAID');
    // Só a próxima página responde; o recarregamento completo (primeira página) falha com 503.
    nextReply = (url, body) => (url.includes('tchefood_fin_list') && !body!.p_after ? { status: 503, body: 'x' } : null);
    fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByText(/a lista foi atualizada/)).toBeNull();
    expect(screen.getByLabelText('Resumo').textContent).not.toMatch(/1\.200,00/);
    expect(screen.getByLabelText('Resumo').textContent).not.toMatch(/1\.190,00/);
    // Com a nuvem de volta, Atualizar refaz tudo e aí sim mostra o total certo.
    nextReply = () => null;
    fireEvent.click(screen.getByRole('button', { name: 'Atualizar' }));
    await waitFor(() => expect(screen.getByLabelText('Resumo').textContent).toMatch(/1\.190,00/));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('virada do dia entre o resumo e a lista: as marcas não batem e a tela lê de novo', async () => {
    titles = manyOpen();
    setup('own');
    // O resumo vê o dia 30 e a lista já vê o dia 01 (marca com outro dia); na releitura os dois veem o mesmo dia.
    let listCalls = 0;
    nextReply = (url) => {
      if (url.includes('tchefood_fin_list')) { listCalls += 1; if (listCalls === 1) return { status: 200, body: { today: '2026-12-01', rev: '2026-12-01|120|0|0', rows: [], next: null } }; }
      return null;
    };
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Conta 000')).toBeTruthy());
    expect(listCalls).toBeGreaterThanOrEqual(2);
  });

  it('atualização concorrente que deu certo e depois outra que falha: o aviso de sucesso some', async () => {
    titles = manyOpen();
    setup('own');
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Conta 000')).toBeTruthy());
    settledElsewhere(T(100), 'PAID');
    fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
    await waitFor(() => expect(screen.getByText(/a lista foi atualizada/)).toBeTruthy());
    settledElsewhere(T(101), 'PAID');
    nextReply = (url, body) => (url.includes('tchefood_fin_list') && !body!.p_after ? { status: 503, body: 'x' } : null);
    fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByText(/a lista foi atualizada/)).toBeNull();
  });

  it('depois de uma atualização concorrente ok: falha direta da próxima página e falta de sessão limpam o aviso; nova paginação ok limpa o erro', async () => {
    titles = manyOpen();
    setup('own');
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Conta 000')).toBeTruthy());
    const more = () => fireEvent.click(screen.getByRole('button', { name: /Carregar mais/ }));
    settledElsewhere(T(100), 'PAID');
    more();
    await waitFor(() => expect(screen.getByText(/a lista foi atualizada/)).toBeTruthy());
    // 503 direto na página adicional (p_after presente): o aviso de sucesso some.
    nextReply = (url, body) => (url.includes('tchefood_fin_list') && body!.p_after ? { status: 503, body: 'x' } : null);
    more();
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByText(/a lista foi atualizada/)).toBeNull();
    // Nova paginação com sucesso: o erro anterior some.
    nextReply = () => null;
    more();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    // De novo: atualização concorrente ok, depois a sessão indisponível.
    settledElsewhere(T(101), 'PAID');
    fireEvent.click(screen.getByRole('button', { name: 'Atualizar' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Carregar mais/ })).toBeTruthy());
    settledElsewhere(T(102), 'PAID');
    more();
    await waitFor(() => expect(screen.getByText(/a lista foi atualizada/)).toBeTruthy());
    freshNull = true;
    try {
      more();
      await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Sem sessão da nuvem/));
      expect(screen.queryByText(/a lista foi atualizada/)).toBeNull();
    } finally {
      freshNull = false;
    }
  });

  it('formulário de repetição aberto para A não assume B quando A é resolvida em outra aba', async () => {
    await openFinanceiro();
    const tenant = useTcheStore.getState().tenant.id;
    const mk = (n: number, description: string, savedAt: string) => ({ v: 1, tenant_id: tenant, staff_id: 'own', group_id: T(n), kind: 'PAYABLE', description, category: 'RENT', party_name: null, supplier_id: null, installments: [{ due_date: '2026-12-10', amount: 50 }], saved_at: savedAt });
    const A = mk(961, 'Pendência A', '2026-11-30T12:00:00Z');
    const B = mk(962, 'Pendência B', '2026-11-30T12:00:01Z');
    const kA = `tchefood.fin.pending.${tenant}.${A.group_id}`;
    const kB = `tchefood.fin.pending.${tenant}.${B.group_id}`;
    localStorage.setItem(kA, JSON.stringify(A));
    localStorage.setItem(kB, JSON.stringify(B));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: kA })); });
    await waitFor(() => expect(screen.getByText(/Pendência A/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Conferir na nuvem' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Repetir o lançamento' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Repetir o lançamento' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByRole('dialog').textContent).toMatch(/Pendência A/);
    // Outra aba resolve A: o formulário fecha e B continua exigindo a própria conferência.
    localStorage.removeItem(kA);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: kA })); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText(/Pendência B/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Repetir o lançamento' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Conferir na nuvem' })).toBeTruthy();
    expect(createCalls()).toHaveLength(0);
  });

  it('conferência que termina depois de trocar para A receber recarrega a visão atual, não a antiga', async () => {
    await openFinanceiro();
    const tenant = useTcheStore.getState().tenant.id;
    const P = { v: 1, tenant_id: tenant, staff_id: 'own', group_id: T(971), kind: 'PAYABLE', description: 'Pendência P', category: 'RENT', party_name: null, supplier_id: null, installments: [{ due_date: '2026-12-10', amount: 50 }], saved_at: '2026-11-30T12:00:00Z' };
    const kP = `tchefood.fin.pending.${tenant}.${P.group_id}`;
    localStorage.setItem(kP, JSON.stringify(P));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: kP })); });
    await waitFor(() => expect(screen.getByText(/Pendência P/)).toBeTruthy());
    titles = [...titles, title({ id: T(972), group_id: P.group_id, description: 'Pendência P' })]; // a nuvem já gravou
    let release: () => void = () => undefined;
    freshGate = new Promise<void>((r) => { release = r; });
    fireEvent.click(screen.getByRole('button', { name: 'Conferir na nuvem' })); // suspende na renovação da sessão
    fireEvent.click(screen.getByRole('tab', { name: 'A receber' }));
    await waitFor(() => expect(screen.getByText(/Nenhuma conta a receber/)).toBeTruthy());
    release();
    await waitFor(() => expect(screen.queryByText(/Pendência P/)).toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText(/Nenhuma conta a receber/)).toBeTruthy();
    expect(screen.queryByText('Aluguel de dezembro')).toBeNull();
  });

  it('duas pendências: a conferência de A não vale para B quando A é resolvida em outra aba', async () => {
    await openFinanceiro();
    const tenant = useTcheStore.getState().tenant.id;
    const mk = (n: number, description: string, savedAt: string) => ({ v: 1, tenant_id: tenant, staff_id: 'own', group_id: T(n), kind: 'PAYABLE', description, category: 'RENT', party_name: null, supplier_id: null, installments: [{ due_date: '2026-12-10', amount: 50 }], saved_at: savedAt });
    const A = mk(951, 'Pendência A', '2026-11-30T12:00:00Z');
    const B = mk(952, 'Pendência B', '2026-11-30T12:00:01Z');
    const kA = `tchefood.fin.pending.${tenant}.${A.group_id}`;
    const kB = `tchefood.fin.pending.${tenant}.${B.group_id}`;
    localStorage.setItem(kA, JSON.stringify(A));
    localStorage.setItem(kB, JSON.stringify(B));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: kA })); });
    await waitFor(() => expect(screen.getByText(/Pendência A/)).toBeTruthy());
    // Confere A: a nuvem não tem; aparecem Repetir e Descartar.
    fireEvent.click(screen.getByRole('button', { name: 'Conferir na nuvem' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Descartar' })).toBeTruthy());
    // Outra aba resolve A: a tela passa a B, que ainda não foi conferida.
    localStorage.removeItem(kA);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: kA })); });
    await waitFor(() => expect(screen.getByText(/Pendência B/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Descartar' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Repetir o lançamento' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Conferir na nuvem' })).toBeTruthy();
  });

  it('duas abas: a pendência de uma aparece na outra e sai só quando é resolvida', async () => {
    await openFinanceiro();
    const other = { v: 1, tenant_id: useTcheStore.getState().tenant.id, staff_id: 'own', group_id: T(950), kind: 'PAYABLE', description: 'Da outra aba', category: 'RENT', party_name: null, supplier_id: null, installments: [{ due_date: '2026-12-10', amount: 50 }], saved_at: '2026-11-30T12:00:00Z' };
    const k = `tchefood.fin.pending.${other.tenant_id}.${other.group_id}`;
    localStorage.setItem(k, JSON.stringify(other));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: k })); });
    await waitFor(() => expect(screen.getByText(/Da outra aba/)).toBeTruthy());
    expect((screen.getByRole('button', { name: /Novo lançamento/ }) as HTMLButtonElement).disabled).toBe(true);
    localStorage.removeItem(k);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: k })); });
    await waitFor(() => expect(screen.queryByText(/Da outra aba/)).toBeNull());
  });

  it('repetir o lançamento invalida a conferência: sem nova conferência não oferece descartar', async () => {
    await openFinanceiro();
    await fillNewTitle();
    nextReply = (url) => (url.includes('tchefood_fin_create') ? { status: 503, body: 'x' } : null);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText(/ficou sem resposta da nuvem/)).toBeTruthy());
    nextReply = () => null;
    fireEvent.click(screen.getByRole('button', { name: 'Conferir na nuvem' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Repetir o lançamento' })).toBeTruthy());
    // A repetição também perde a resposta (pode ter gravado): a conferência antiga não vale mais.
    nextReply = (url) => (url.includes('tchefood_fin_create') ? { status: 503, body: 'x' } : null);
    fireEvent.click(screen.getByRole('button', { name: 'Repetir o lançamento' }));
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(createCalls()).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Conferir na nuvem' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Descartar' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Repetir o lançamento' })).toBeNull();
    expect(pendingKeys()).toHaveLength(1);
  });

  it('PIN recusado ao lançar não deixa pendência (nada foi enviado como gravado)', async () => {
    await openFinanceiro();
    await fillNewTitle();
    nextReply = (url) => (url.includes('tchefood_fin_create') ? { status: 200, body: { error: 'TCHEFOOD_PIN_RECUSADO' } } : null);
    await pinKeys('0000');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/recusou o PIN/));
    expect(pendingKeys()).toHaveLength(0);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('cancelar pede o motivo antes do PIN', async () => {
    await openFinanceiro();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar Aluguel de dezembro' }));
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/motivo do cancelamento/));
    expect(calls.some((c) => c.url.includes('tchefood_fin_cancel'))).toBe(false);
  });

  it('na virada do dia, com a tela aberta, vencidas e "hoje" se refazem sozinhos', async () => {
    titles = [title({ id: T(7), group_id: T(8), description: 'Vence na virada', due_date: '2026-11-30', amount: 100 })];
    vi.setSystemTime(new Date('2026-11-30T23:59:00-03:00'));
    setup('own');
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await waitFor(() => expect(screen.getByText('Vence na virada')).toBeTruthy());
    expect(screen.getByText('Vence hoje')).toBeTruthy();
    expect(screen.getByLabelText('Resumo').textContent).toMatch(/Vencem hoje\s*R\$\s*100,00/);
    const before = readCalls().length;
    // Passa a meia-noite sem ninguém mexer na tela: o aplicativo volta ao primeiro plano.
    serverToday = '2026-12-01';
    vi.setSystemTime(new Date('2026-12-01T00:01:00-03:00'));
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.getByText('Vencida')).toBeTruthy());
    expect(screen.queryByText('Vence hoje')).toBeNull();
    expect(readCalls().length).toBeGreaterThan(before);
    expect(screen.getByLabelText('Resumo').textContent).toMatch(/Vencidas\s*R\$\s*100,00/);
  });

  it('o relógio da tela confere o dia sozinho a cada 30 segundos, sem ninguém tocar', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-11-30T23:59:40-03:00'));
    titles = [title({ id: T(7), group_id: T(8), description: 'Vence na virada', due_date: '2026-11-30', amount: 100 })];
    setup('own');
    render(<Financeiro />);
    await pinKeys(OWNER_PIN);
    await flush();
    expect(screen.getByText('Vence na virada')).toBeTruthy();
    expect(screen.getByText('Vence hoje')).toBeTruthy();
    serverToday = '2026-12-01';
    await act(async () => { vi.setSystemTime(new Date('2026-12-01T00:00:20-03:00')); vi.advanceTimersByTime(30_000); });
    await flush();
    expect(screen.getByText('Vencida')).toBeTruthy();
    expect(screen.queryByText('Vence hoje')).toBeNull();
  });
});

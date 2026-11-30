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
let nextReply: (url: string, body: Record<string, unknown> | null) => { status: number; body: unknown } | null = () => null;

vi.mock('../lib/sync/useCloudSync', async (orig) => ({
  ...(await orig<typeof import('../lib/sync/useCloudSync')>()),
  freshCloudConfig: async () => ({ url: 'https://x.supabase.co', anonKey: 'anon', accessToken: 'jwt' }),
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

beforeEach(() => {
  calls.length = 0;
  nextReply = () => null;
  titles = [title(), title({ id: T(4), group_id: T(5), description: 'Conta de luz', due_date: '2026-11-20', amount: 400.5 })];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T12:00:00-03:00'));
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, body });
    const custom = nextReply(url, body);
    const offset = Number(new URL(url).searchParams.get('offset') ?? 0);
    const r = custom ?? (init.method === 'GET' ? { status: 200, body: titles.slice(offset) } : { status: 200, body: null });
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

describe('Financeiro (tela)', () => {
  it('a aba só aparece para dono e gerente', () => {
    setup('cx');
    expect(renderHook(() => useBackOfficeTabs()).result.current.some((t) => t.key === 'financeiro')).toBe(false);
    setup('own');
    expect(renderHook(() => useBackOfficeTabs()).result.current.some((t) => t.key === 'financeiro')).toBe(true);
  });

  it('o caixa que chegasse à tela não vê nada e nenhuma chamada sai', () => {
    setup('cx');
    render(<Financeiro />);
    expect(screen.getByText(/só do gerente e do proprietário/)).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('sem nuvem avisa e não chama nada', () => {
    setup('own', false);
    render(<Financeiro />);
    expect(screen.getByText(/precisa da internet/)).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('mostra o resumo e a lista com a situação de cada conta', async () => {
    setup('own');
    render(<Financeiro />);
    await waitFor(() => expect(screen.getByText('Aluguel de dezembro')).toBeTruthy());
    expect(screen.getByText('Conta de luz')).toBeTruthy();
    expect(screen.getByText('Vencida')).toBeTruthy();
    const summary = screen.getByLabelText('Resumo');
    expect(summary.textContent).toMatch(/3\.900,50/);
    expect(summary.textContent).toMatch(/400,50/);
  });

  it('só a aba "a pagar" lista contas a pagar; "a receber" fica vazia', async () => {
    setup('own');
    render(<Financeiro />);
    await waitFor(() => expect(screen.getByText('Aluguel de dezembro')).toBeTruthy());
    fireEvent.click(screen.getByRole('tab', { name: 'A receber' }));
    expect(screen.queryByText('Aluguel de dezembro')).toBeNull();
    expect(screen.getByText(/Nenhuma conta a receber/)).toBeTruthy();
  });

  it('baixa: PIN errado mostra a recusa e a conta continua em aberto; PIN certo baixa e recarrega', async () => {
    setup('own');
    render(<Financeiro />);
    await waitFor(() => expect(screen.getByText('Aluguel de dezembro')).toBeTruthy());
    fireEvent.click(screen.getAllByRole('button', { name: /Pagar/ })[0]!);
    nextReply = (url) => (url.includes('tchefood_fin_settle') ? { status: 200, body: { error: 'TCHEFOOD_PIN_RECUSADO' } } : null);
    for (const d of '0000') fireEvent.click(screen.getByRole('button', { name: d }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/recusou o PIN/));
    const sent = calls.find((c) => c.url.includes('tchefood_fin_settle'))!;
    expect(sent.body).toMatchObject({ p_title_id: T(4), p_method: 'PIX', p_performed_by: 'own', p_manager_pin: '0000' });

    const paid = title({ id: T(4), group_id: T(5), description: 'Conta de luz', due_date: '2026-11-20', amount: 400.5, status: 'PAID', paid_on: '2026-11-30', paid_method: 'PIX', settled_by_user_id: 'own', authorized_by_manager_id: 'own', settled_at: '2026-11-30T15:00:00Z' });
    nextReply = (url) => (url.includes('tchefood_fin_settle') ? { status: 200, body: paid } : null);
    titles = [title(), paid];
    for (const d of '8888') fireEvent.click(screen.getByRole('button', { name: d }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.filter((c) => c.url.includes('tchefood_fin_settle'))).toHaveLength(2);
  });

  it('lança uma conta em 3 parcelas e manda as parcelas e o mesmo identificador no reenvio', async () => {
    setup('own');
    render(<Financeiro />);
    await waitFor(() => expect(screen.getByText('Aluguel de dezembro')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Novo lançamento/ }));
    fireEvent.change(screen.getByLabelText(/Descrição/), { target: { value: 'Compra de carne' } });
    fireEvent.change(screen.getByLabelText(/Valor total/), { target: { value: '1.000,00' } });
    fireEvent.change(screen.getByLabelText(/Parcelas \(1 a 60\)/), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText(/Primeiro vencimento/), { target: { value: '2026-12-31' } });
    expect(screen.getByLabelText('Parcelas').textContent).toMatch(/333,34/);
    // 1ª tentativa sem resposta da nuvem; a 2ª tem de ir com o mesmo identificador.
    nextReply = (url) => (url.includes('tchefood_fin_create') ? { status: 503, body: 'x' } : null);
    for (const d of '8888') fireEvent.click(screen.getByRole('button', { name: d }));
    await waitFor(() => expect(calls.filter((c) => c.url.includes('tchefood_fin_create'))).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/não é duplicado/));
    nextReply = () => null;
    for (const d of '8888') fireEvent.click(screen.getByRole('button', { name: d }));
    await waitFor(() => expect(calls.filter((c) => c.url.includes('tchefood_fin_create'))).toHaveLength(2));
    const [a, b] = calls.filter((c) => c.url.includes('tchefood_fin_create'));
    expect(a!.body!.p_group_id).toBe(b!.body!.p_group_id);
    expect(a!.body!.p_installments).toEqual([
      { due_date: '2026-12-31', amount: 333.34 },
      { due_date: '2027-01-31', amount: 333.33 },
      { due_date: '2027-02-28', amount: 333.33 },
    ]);
    expect(a!.body).toMatchObject({ p_kind: 'PAYABLE', p_category: 'SUPPLIES', p_performed_by: 'own', p_manager_pin: '8888' });
  });

  it('cancelar pede o motivo antes do PIN', async () => {
    setup('own');
    render(<Financeiro />);
    await waitFor(() => expect(screen.getByText('Aluguel de dezembro')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar Aluguel de dezembro' }));
    for (const d of '8888') fireEvent.click(screen.getByRole('button', { name: d }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/motivo do cancelamento/));
    expect(calls.some((c) => c.url.includes('tchefood_fin_cancel'))).toBe(false);
  });
});

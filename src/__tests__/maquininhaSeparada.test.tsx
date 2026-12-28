// @vitest-environment jsdom
/**
 * Maquininha separada (plano sem a integrada): o caixa cobra na maquininha da loja e registra os números do comprovante.
 * Caixa da mesa, PDV com senha, conferência do gerente e fechamento do caixa, numa loja do plano de R$ 99 ligada à nuvem.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PENDING_CHARGE_TTL_MS, useTcheStore } from '../store/useTcheStore';
import { modulesOfPlan, type PlanId } from '../lib/plans/modules';
import { clearReviewHold, getReviewHold, setReviewHold } from '../lib/payments/reviewHolds';
import { resetClaimLedger } from '../lib/payments/claimLedger';
import { useTerminalBus } from '../lib/payments/drivers';
import { EXTERNAL_INTERRUPTED_CODE, EXTERNAL_NO_RECEIPT_CODE, EXTERNAL_OTHER_AMOUNT_CODE, ExternalTerminalDriver, useExternalCharge } from '../lib/payments/externalTerminal';
import { cashSummary, closingReceiptLines } from '../lib/cashRegister';
import { receivables } from '../lib/cardFees';
import { buildNfce } from '../lib/nfce';
import { reconciliation, reconciliationMovements } from '../lib/reports';
import { sanitizePayload } from '../lib/sync/supabaseSync';
import type { CashSession, Payment } from '../types';

const claimPayment = vi.fn();
const releaseClaim = vi.fn();
const touchClaim = vi.fn();
const usedOnServer = vi.fn();

vi.mock('../lib/payments/paymentClaim', async (orig) => ({
  ...(await orig<typeof import('../lib/payments/paymentClaim')>()),
  claimPayment: (...a: unknown[]) => claimPayment(...a),
  releaseClaimAfterNoCharge: (...a: unknown[]) => releaseClaim(...a),
  touchPaymentClaim: (...a: unknown[]) => touchClaim(...a),
}));
vi.mock('../lib/payments/externalReceipt', async (orig) => ({
  ...(await orig<typeof import('../lib/payments/externalReceipt')>()),
  externalReceiptUsedOnServer: (...a: unknown[]) => usedOnServer(...a),
}));
vi.mock('../lib/sync/cloudPull', async (orig) => ({
  ...(await orig<typeof import('../lib/sync/cloudPull')>()),
  fetchPointReservation: async () => ({ reservedCents: 0, openCharges: 0, manualReview: false, charges: [], claims: [] }),
}));
vi.mock('../lib/sync/useCloudSync', async (orig) => ({
  ...(await orig<typeof import('../lib/sync/useCloudSync')>()),
  freshCloudConfig: async () => ({ url: 'https://x.supabase.co', anonKey: 'anon', accessToken: 'jwt' }),
}));

const { CheckoutScreen } = await import('../screens/CheckoutScreen');
const { CashRegisterScreen } = await import('../screens/CashRegisterScreen');
const { PickupCounterScreen } = await import('../screens/PickupCounterScreen');
const { ExternalChargeSheet } = await import('../components/ExternalChargeSheet');
const { chargePickupOrder } = await import('../lib/pickupCharge');

const st = () => useTcheStore.getState();
const noop = () => undefined;
const payments = (orderId: string) => st().payments.filter((p) => p.order_id === orderId);
const order = (id: string) => st().orders.find((o) => o.id === id)!;

/** Loja ligada à nuvem, no plano. */
function cloudStore(plan: PlanId = 'bistro') {
  act(() => {
    useTcheStore.setState({
      pullStatus: { last_pull_at: '2026-12-24T10:00:00Z', last_error: null, cloud_staff_unknown: 0 },
      cloud: { url: 'https://x.supabase.co', anon_key: 'anon', email: 'a@b', access_token: 'jwt', refresh_token: 'r', expires_at: 9_999_999_999, tenant_id: st().tenant.id },
      storePlan: { tenant_id: st().tenant.id, plan_id: plan, plan_name: plan, modules: [...modulesOfPlan(plan)], plans: [] },
    } as never);
  });
}

function openTable(): string {
  expect(st().login('1111').ok).toBe(true);
  const r = st().openTable(st().tables.find((t) => t.status === 'FREE')!.id, 2, null);
  if (!r.ok) throw new Error(r.error);
  const p = st().products.find((x) => x.code === '101')!;
  const t = st().addToTray({
    order_id: r.data.id, product_id: p.id, half_product_ids: [], quantity: 1, unit_price: p.price, modifiers: [], modifiers_unit_price: 0,
    meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null, quick_tags: [], free_notes: '', sector: p.sector,
  });
  if (!t.ok) throw new Error(t.error);
  st().dispatchTray(r.data.id);
  expect(st().startCheckout(r.data.id).ok).toBe(true);
  return r.data.id;
}

function pickupOrder() {
  act(() => useTcheStore.setState({ currentUserId: st().staff.find((u) => u.role === 'CASHIER')!.id }));
  const p = st().products.find((x) => x.code === '222')!;
  const r = st().createPickupOrder({ lines: [{ product_id: p.id, quantity: 1, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' }], fulfillment: 'TAKEOUT', customerName: 'Ana' });
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

const sheet = () => within(screen.getByRole('dialog'));
const field = (label: RegExp) => sheet().getByLabelText(label) as HTMLInputElement;
const press = async (name: RegExp | string) => { await act(async () => { fireEvent.click(sheet().getByRole('button', { name })); await Promise.resolve(); }); };
const type = (label: RegExp, value: string) => fireEvent.change(field(label), { target: { value } });
const pin = (dialog: HTMLElement) => { for (const d of '9999') fireEvent.click(within(dialog).getByRole('button', { name: d })); };

/** Abre o caixa da mesa e manda cobrar na forma pedida. */
async function chargeTable(id: string, method: 'Crédito' | 'Débito' | 'Pix' = 'Crédito') {
  const view = render(<><CheckoutScreen orderId={id} onBack={noop} onClosed={noop} /><ExternalChargeSheet /></>);
  fireEvent.click(screen.getByRole('button', { name: method }));
  const button = () => screen.getByRole('button', { name: /^Cobrar R\$/ }) as HTMLButtonElement;
  await waitFor(() => expect(button().disabled).toBe(false));
  await act(async () => { fireEvent.click(button()); await Promise.resolve(); });
  return view;
}
/** O valor grande da janela, como o operador o copia do papel. */
const charged = () => /R\$\s*([\d.,]+)/.exec(sheet().getByRole('button', { name: /^Registrar R\$/ }).textContent ?? '')![1]!;
const typeAmount = (value = charged()) => type(/Valor no comprovante/, value);
async function receipt(nsu: string, auth?: string) {
  await press('Aprovou');
  typeAmount();
  type(/NSU/, nsu);
  if (auth !== undefined) type(/autorização/, auth);
  await press(/^Registrar R\$/);
}

beforeEach(() => {
  act(() => {
    st().resetDemo();
    st().setDemoPlan(null);
  });
  for (const o of st().orders) clearReviewHold(o.id);
  act(() => useExternalCharge.setState({ pending: null }));
  resetClaimLedger();
  useTerminalBus.setState({ printQueue: [] } as never);
  claimPayment.mockReset().mockImplementation(async (i: { key: string; amount: number }) => ({ ok: true, claim: { id: 'c', idempotency_key: i.key, status: 'open', amount_cents: Math.round(i.amount * 100) } }));
  releaseClaim.mockReset().mockResolvedValue({ ok: true });
  touchClaim.mockReset().mockResolvedValue({ ok: true, status: 'open', activeUntil: null });
  usedOnServer.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  act(() => useTcheStore.setState({ cloud: null, storePlan: null } as never));
});

describe('caixa da mesa', () => {
  it('cartão aprovado: reserva antes, pede os números e registra com eles; a conta fecha', async () => {
    const id = openTable();
    cloudStore();
    const total = order(id).remaining_balance;
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(claimPayment).toHaveBeenCalledTimes(1);
    expect(claimPayment.mock.calls[0]![0]).toMatchObject({ orderId: id, method: 'CREDIT', acquirer: 'EXTERNAL', amount: total });
    expect(sheet().getByText('no crédito')).toBeTruthy();
    expect(payments(id)).toHaveLength(0);
    await receipt('00.12-34', 'a1b2c3');
    await waitFor(() => expect(payments(id)).toHaveLength(1));
    expect(payments(id)[0]).toMatchObject({ acquirer: 'EXTERNAL', method: 'CREDIT', status: 'APPROVED', amount: total, nsu: '001234', authorization_code: 'A1B2C3', acquirer_cnpj: null, card_brand: null, terminal_id: null, terminal_serial: null });
    expect(payments(id)[0]!.idempotency_key).toBe((claimPayment.mock.calls[0]![0] as { key: string }).key);
    expect(order(id).status).toBe('CLOSED');
    expect(screen.queryByRole('dialog', { name: /Registre o comprovante/ })).toBeNull();
    expect(releaseClaim).not.toHaveBeenCalled();
    await waitFor(() => expect(getReviewHold(id)).toBeNull());
  });

  it('Pix: NSU e código da transação ficam no mesmo pagamento', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id, 'Pix');
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Aprovou');
    expect(sheet().queryByLabelText(/autorização/)).toBeNull();
    typeAmount();
    type(/NSU/, '004512');
    const register = () => sheet().getByRole('button', { name: /^Registrar/ }) as HTMLButtonElement;
    expect(register().disabled).toBe(true);
    type(/Código da transação/, 'E18236120202612241400s0123456789');
    await press(/^Registrar R\$/);
    await waitFor(() => expect(payments(id)).toHaveLength(1));
    expect(payments(id)[0]).toMatchObject({ acquirer: 'EXTERNAL', method: 'PIX', nsu: '004512', authorization_code: 'E18236120202612241400S0123456789' });
  });

  it('Pix: o código da transação no campo do NSU é recusado; papel sem código só com a marca', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id, 'Pix');
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Aprovou');
    typeAmount();
    type(/NSU/, 'E18236120202612241400S0123456789');
    fireEvent.click(sheet().getByRole('checkbox', { name: /não mostra esse código/ }));
    await press(/^Registrar R\$/);
    expect(sheet().getByRole('alert').textContent).toMatch(/vai no outro campo/);
    expect(payments(id)).toHaveLength(0);
    type(/NSU/, '004512');
    await press(/^Registrar R\$/);
    await waitFor(() => expect(payments(id)).toHaveLength(1));
    expect(payments(id)[0]).toMatchObject({ nsu: '004512', authorization_code: null });
  });

  it('o papel mostra outro valor: não paga a conta; o gerente também não registra, só libera depois de cancelar na maquininha', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Aprovou');
    typeAmount('1,00');
    type(/NSU/, '001234');
    type(/autorização/, 'A1B2C3');
    await press(/^Registrar R\$/);
    expect(sheet().getByRole('alert').textContent).toMatch(/O comprovante mostra R\$\s1,00, mas esta cobrança é de/);
    expect(usedOnServer).not.toHaveBeenCalled();
    expect(payments(id)).toHaveLength(0);
    await press(/^O comprovante mostra R\$\s1,00: chamar o gerente/);
    await waitFor(() => expect(getReviewHold(id)).toMatchObject({ code: EXTERNAL_OTHER_AMOUNT_CODE, acquirer: 'EXTERNAL', evidence: { receipt_amount: '1' } }));
    expect(payments(id)).toHaveLength(0);
    // A reserva fica: o saldo não volta a ser cobrado antes de o gerente decidir.
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Cancelei a venda na maquininha: liberar' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Maquininha aprovou: registrar comprovante' }));
    typeAmount('1,00');
    type(/NSU/, '001234');
    type(/autorização/, 'A1B2C3');
    expect(sheet().getAllByRole('alert')[0]!.textContent).toMatch(/cancele a venda na maquininha/);
    pin(screen.getByRole('dialog'));
    expect((sheet().getByRole('button', { name: /^Registrar R\$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(payments(id)).toHaveLength(0);
    // Era erro de digitação: com o valor certo do papel, o gerente registra.
    typeAmount();
    await press(/^Registrar R\$/);
    await waitFor(() => expect(payments(id)).toHaveLength(1));
    expect(getReviewHold(id)).toBeNull();
  });

  it('valor errado de digitação se corrige na mesma tela, sem gerente', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    const right = (await press('Aprovou'), charged());
    typeAmount('9,99');
    type(/NSU/, '001234');
    type(/autorização/, 'A1B2C3');
    await press(/^Registrar R\$/);
    typeAmount(right);
    expect(sheet().queryByRole('button', { name: /chamar o gerente/ })).toBeNull();
    await press(/^Registrar R\$/);
    await waitFor(() => expect(payments(id)).toHaveLength(1));
  });

  it('número colado comprido demais fica inteiro na tela e é recusado, no caixa e no gerente', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Aprovou');
    typeAmount();
    type(/NSU/, '001234');
    type(/autorização/, 'A1B2C3D4E5F6G7');
    expect(field(/autorização/).value).toBe('A1B2C3D4E5F6G7');
    await press(/^Registrar R\$/);
    expect(sheet().getByRole('alert').textContent).toMatch(/autorização inválido/);
    await press('Aprovou, mas estou sem o comprovante');
    await press('Deixar para o gerente');
    fireEvent.click(await screen.findByRole('button', { name: 'Maquininha aprovou: registrar comprovante' }));
    typeAmount();
    type(/NSU/, '12'.repeat(19));
    type(/autorização/, 'A1B2C3');
    expect(field(/NSU/).value).toHaveLength(38);
    pin(screen.getByRole('dialog'));
    expect((sheet().getByRole('button', { name: /^Registrar R\$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(payments(id)).toHaveLength(0);
  });

  it('não passou: nada recebido, reserva liberada e a conta pronta para tentar de novo', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id, 'Débito');
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Não passou');
    await waitFor(() => expect(releaseClaim).toHaveBeenCalledTimes(1));
    expect(payments(id).filter((p) => p.status === 'APPROVED')).toHaveLength(0);
    expect(getReviewHold(id)).toBeNull();
    expect(order(id).status).toBe('PAYING');
    await waitFor(() => expect((screen.getByRole('button', { name: /^Cobrar R\$/ }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('sem internet ou reserva recusada (outro aparelho, plano com a integrada): não abre a cobrança', async () => {
    const id = openTable();
    cloudStore();
    claimPayment.mockResolvedValue({ ok: false, offline: true, error: 'Sem internet: nada foi cobrado' });
    const view = await chargeTable(id);
    await waitFor(() => expect(claimPayment).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).toBeNull();
    view.unmount();
    claimPayment.mockReset().mockResolvedValue({ ok: false, code: 'TF015', error: 'plano com a integrada' });
    await chargeTable(id);
    await waitFor(() => expect(claimPayment).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(payments(id)).toHaveLength(0);
  });

  it('números que não são de comprovante: não registra e diz o que digitar', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Aprovou');
    expect((sheet().getByRole('button', { name: /^Registrar/ }) as HTMLButtonElement).disabled).toBe(true);
    typeAmount();
    type(/NSU/, '0000');
    type(/autorização/, 'A1B2C3');
    await press(/^Registrar/);
    expect(sheet().getByRole('alert').textContent).toMatch(/NSU inválido/);
    expect(payments(id)).toHaveLength(0);
    expect(usedOnServer).not.toHaveBeenCalled();
  });

  it('comprovante que já pagou outra conta (aqui ou no servidor): recusa, mostra qual e aceita o número certo', async () => {
    const first = openTable();
    const second = openTable();
    cloudStore();
    const view = await chargeTable(first);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await receipt('001234', 'A1B2C3');
    await waitFor(() => expect(payments(first)).toHaveLength(1));
    view.unmount();

    await chargeTable(second);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await receipt('1234', 'A1B2C3');
    expect(sheet().getByRole('alert').textContent).toMatch(/já pagou uma conta de R\$/);
    usedOnServer.mockResolvedValueOnce({ amount: 77, paid_at: '2026-12-01T12:00:00Z' });
    type(/NSU/, '9988');
    await press(/^Registrar R\$/);
    await waitFor(() => expect(sheet().getByRole('alert').textContent).toMatch(/77,00 de 01\/12/));
    expect(payments(second)).toHaveLength(0);
    type(/NSU/, '9989');
    await press(/^Registrar R\$/);
    await waitFor(() => expect(payments(second)).toHaveLength(1));
    expect(payments(second)[0]!.nsu).toBe('9989');
  });

  it('toque duplo em "Registrar" registra uma vez só; Esc não fecha a cobrança', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();
    await press('Aprovou');
    typeAmount();
    type(/NSU/, '001234');
    type(/autorização/, 'A1B2C3');
    let answer: (v: null) => void = noop;
    usedOnServer.mockImplementation(() => new Promise((r) => { answer = r; }));
    const register = sheet().getByRole('button', { name: /^Registrar/ });
    act(() => {
      fireEvent.click(register);
      fireEvent.click(register);
    });
    fireEvent.keyDown(field(/autorização/), { key: 'Enter' });
    await act(async () => { answer(null); await Promise.resolve(); });
    await waitFor(() => expect(payments(id)).toHaveLength(1));
    expect(usedOnServer).toHaveBeenCalledTimes(1);
  });

  it('aprovou sem o comprovante: a conta trava até para dinheiro, e o gerente registra com o PIN', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Aprovou');
    await press('Aprovou, mas estou sem o comprovante');
    await press('Deixar para o gerente');
    await waitFor(() => expect(getReviewHold(id)).toMatchObject({ code: EXTERNAL_NO_RECEIPT_CODE, acquirer: 'EXTERNAL', method: 'CREDIT' }));
    expect(payments(id)).toHaveLength(0);
    expect(releaseClaim).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Maquininha aprovou: registrar comprovante' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByText(/Bandeira/)).toBeNull();
    typeAmount();
    fireEvent.change(within(dialog).getByLabelText(/NSU/), { target: { value: '001234' } });
    fireEvent.change(within(dialog).getByLabelText(/autorização/), { target: { value: 'a1b2c3' } });
    pin(dialog);
    await waitFor(() => expect(payments(id)).toHaveLength(1));
    expect(payments(id)[0]).toMatchObject({ acquirer: 'EXTERNAL', nsu: '001234', authorization_code: 'A1B2C3', acquirer_cnpj: null, idempotency_key: (claimPayment.mock.calls[0]![0] as { key: string }).key });
    expect(st().auditLogs[0]).toMatchObject({ action_type: 'CHARGE_CONFIRMED_MANUALLY', order_id: id });
    expect(getReviewHold(id)).toBeNull();
  });

  it('a reserva se perdeu enquanto passava o cartão: não registra sozinho e o gerente acha os números já digitados', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    touchClaim.mockResolvedValue({ ok: false, code: 'TF004', error: 'segredo' });
    await receipt('001234', 'A1B2C3');
    await waitFor(() => expect(getReviewHold(id)).toMatchObject({ code: 'CLAIM_UNCONFIRMED', evidence: { nsu: '001234', authorization_code: 'A1B2C3' } }));
    expect(payments(id)).toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Maquininha aprovou: registrar comprovante' }));
    expect(field(/NSU/).value).toBe('001234');
    expect(field(/autorização/).value).toBe('A1B2C3');
    expect(Number(field(/Valor no comprovante/).value)).toBe(order(id).remaining_balance);
  });

  it.each([['antes da resposta', false], ['depois do "Aprovou"', true]])('app recarregado %s: a conta fica travada e o gerente registra o comprovante, sem cobrar de novo', async (_quando, approved) => {
    const id = openTable();
    cloudStore();
    const view = await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    if (approved) await press('Aprovou');
    // Recarregar: a janela e o que o operador respondeu somem com a memória.
    view.unmount();
    act(() => useExternalCharge.setState({ pending: null }));
    // A trava de cobrança em andamento (5 min, de toda maquininha) segue no aparelho: o registro vale depois dela.
    act(() => useTcheStore.setState((x) => ({ pendingCharges: x.pendingCharges.map((c) => ({ ...c, started_at: c.started_at - PENDING_CHARGE_TTL_MS })) })));
    expect(getReviewHold(id)).toMatchObject({ code: approved ? EXTERNAL_NO_RECEIPT_CODE : EXTERNAL_INTERRUPTED_CODE, acquirer: 'EXTERNAL', method: 'CREDIT', amount: order(id).remaining_balance, idempotency_key: (claimPayment.mock.calls[0]![0] as { key: string }).key });
    render(<><CheckoutScreen orderId={id} onBack={noop} onClosed={noop} /><ExternalChargeSheet /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Maquininha aprovou: registrar comprovante' }));
    const dialog = screen.getByRole('dialog');
    typeAmount();
    fireEvent.change(within(dialog).getByLabelText(/NSU/), { target: { value: '001234' } });
    fireEvent.change(within(dialog).getByLabelText(/autorização/), { target: { value: 'a1b2c3' } });
    pin(dialog);
    await waitFor(() => expect(payments(id)).toHaveLength(1));
    expect(payments(id)[0]).toMatchObject({ acquirer: 'EXTERNAL', nsu: '001234', status: 'APPROVED' });
    expect(claimPayment).toHaveBeenCalledTimes(1);
    expect(getReviewHold(id)).toBeNull();
  });

  it('"Voltar" depois do "Aprovou" desfaz o aviso; "Não passou" tira a trava. Interromper por fora nunca vira "não passou"', async () => {
    const id = openTable();
    cloudStore();
    await chargeTable(id);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Aprovou');
    expect(getReviewHold(id)).toMatchObject({ code: EXTERNAL_NO_RECEIPT_CODE });
    await press('Voltar');
    expect(getReviewHold(id)).toMatchObject({ code: EXTERNAL_INTERRUPTED_CODE });
    await press('Não passou');
    await waitFor(() => expect(getReviewHold(id)).toBeNull());
    releaseClaim.mockClear();
    const retry = screen.getByRole('button', { name: /^Cobrar R\$/ }) as HTMLButtonElement;
    await waitFor(() => expect(retry.disabled).toBe(false));
    await act(async () => { fireEvent.click(retry); await Promise.resolve(); });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await act(async () => { new ExternalTerminalDriver('SMART_POS' as never).abort(useExternalCharge.getState().pending!.request.request_id); await Promise.resolve(); });
    await waitFor(() => expect(getReviewHold(id)).toMatchObject({ code: EXTERNAL_INTERRUPTED_CODE }));
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(payments(id).filter((p) => p.status === 'APPROVED')).toHaveLength(0);
  });

  it('PDV com senha recarregado no meio da cobrança: nem dinheiro entra antes da conferência', async () => {
    const o = pickupOrder();
    cloudStore();
    render(<ExternalChargeSheet />);
    act(() => { void chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false }); });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    act(() => useExternalCharge.setState({ pending: null }));
    expect(getReviewHold(o.id)).toMatchObject({ code: EXTERNAL_INTERRUPTED_CODE, acquirer: 'EXTERNAL' });
    expect((await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false })).status).toBe('MANUAL_REVIEW');
  });

  it('plano com a maquininha integrada: nada de maquininha separada', () => {
    const id = openTable();
    cloudStore('salao-pro');
    render(<><CheckoutScreen orderId={id} onBack={noop} onClosed={noop} /><ExternalChargeSheet /></>);
    expect(document.body.textContent).not.toContain('Você cobra na maquininha da loja');
    expect(screen.queryByRole('button', { name: /^Cobrar R\$/ })).toBeNull();
  });
});

describe('regras no registro', () => {
  const input = (id: string, over: Partial<Parameters<ReturnType<typeof st>['registerPayment']>[0]> = {}) => ({
    orderId: id, amount: 5, method: 'CREDIT' as const, status: 'APPROVED' as const, terminal_id: null, acquirer: 'EXTERNAL' as const, acquirer_cnpj: null, card_brand: null,
    nsu: '001234', authorization_code: 'A1B2C3', terminal_serial: null, idempotency_key: 'x1', item_ids: [], ...over,
  });

  it('sem os números, em vale-refeição ou com comprovante usado, o pagamento não entra', () => {
    const id = openTable();
    expect(st().registerPayment(input(id, { nsu: null })).ok).toBe(false);
    expect(st().registerPayment(input(id, { authorization_code: null })).ok).toBe(false);
    expect(st().registerPayment(input(id, { method: 'VOUCHER' })).ok).toBe(false);
    expect(st().registerPayment(input(id)).ok).toBe(true);
    const again = st().registerPayment(input(id, { idempotency_key: 'x2', nsu: '1234' }));
    expect(again).toMatchObject({ ok: false });
    expect(st().registerPayment(input(id, { idempotency_key: 'x3', authorization_code: 'ZZ99YY' })).ok).toBe(true);
    expect(payments(id)).toHaveLength(2);
  });

  it('conferência do gerente também recusa comprovante usado', () => {
    const id = openTable();
    expect(st().registerPayment(input(id)).ok).toBe(true);
    setReviewHold({ order_id: id, amount: 5, reason: 'sem comprovante', code: EXTERNAL_NO_RECEIPT_CODE, method: 'CREDIT', acquirer: 'EXTERNAL', terminal_id: null, terminal_serial: null, idempotency_key: 'x9' });
    const confirm = (nsu: string, receipt_amount?: number) => st().confirmReviewedCharge({ orderId: id, nsu, authorization_code: 'A1B2C3', card_brand: null, ...(receipt_amount === undefined ? {} : { receipt_amount }) }, { managerPin: '9999', reason: 'Conferido no comprovante' });
    expect(confirm('1234', 5)).toMatchObject({ ok: false, error: expect.stringMatching(/já pagou uma conta/) });
    // Nem com o PIN: sem o valor do papel, ou com outro valor.
    expect(confirm('5678')).toMatchObject({ ok: false, error: expect.stringMatching(/Informe o valor/) });
    expect(confirm('5678', 4.99)).toMatchObject({ ok: false, error: expect.stringMatching(/O comprovante mostra/) });
    expect(getReviewHold(id)).not.toBeNull();
  });

  it('conciliação: linha própria, só quando houve venda nela', () => {
    const id = openTable();
    expect(reconciliation(st().payments).map((r) => r.acquirer)).not.toContain('EXTERNAL');
    expect(st().registerPayment(input(id)).ok).toBe(true);
    const row = reconciliation(st().payments).find((r) => r.acquirer === 'EXTERNAL');
    expect(row).toMatchObject({ total: 5, count: 1, byMethod: { CREDIT: 5 } });
    const moves = reconciliationMovements(st().payments);
    expect(moves.rows.map((r) => r.acquirer)).toEqual(['STONE', 'PAGBANK', 'EXTERNAL', 'CASH_DESK']);
    expect(moves.rows.find((r) => r.acquirer === 'EXTERNAL')).toMatchObject({ gross: 5, net: 5, salesCount: 1 });
  });
});

describe('nota, taxas e nuvem', () => {
  it('nota: maquininha separada sai como não integrada, sem credenciadora nem autorização', () => {
    const id = openTable();
    const total = order(id).remaining_balance;
    expect(st().registerPayment({ orderId: id, amount: total, method: 'CREDIT', status: 'APPROVED', terminal_id: null, acquirer: 'EXTERNAL', acquirer_cnpj: null, card_brand: null, nsu: '001234', authorization_code: 'A1B2C3', terminal_serial: null, idempotency_key: 'n1', item_ids: [] }).ok).toBe(true);
    const doc = buildNfce({ tenant: st().tenant, order: order(id), items: st().orderItems, payments: st().payments, products: st().products, tableLabel: 'Mesa' })!;
    expect(doc.payload.formas_pagamento).toEqual([{ forma_pagamento: '03', valor_pagamento: total, tipo_integracao: 2 }]);
  });

  it('a receber: venda sem taxa cadastrada aparece como "sem taxa"', () => {
    const now = new Date();
    const p = { id: 'p', order_id: 'o', tenant_id: 't', amount: 80, tip_amount: 0, method: 'DEBIT', status: 'APPROVED', acquirer: 'EXTERNAL', card_brand: null, created_at: now.toISOString() } as unknown as Payment;
    expect(receivables([p], [], now)).toMatchObject({ withoutRule: 80, withoutRuleCount: 1 });
  });

  it('nuvem: sobe só o total digitado; o registrado e a diferença são contas do banco', () => {
    const sent = sanitizePayload({ id: 'e', table: 'cash_sessions', op: 'UPDATE', row_id: 'c', created_at: '', payload: { id: 'c', machine_counted: 110, machine_expected: 120, machine_difference: -10 } });
    expect(sent).toEqual({ id: 'c', machine_counted: 110 });
  });
});

describe('PDV com senha', () => {
  it('cobra e registra pelo comprovante; a senha sai e o comprovante do cartão não é impresso de novo', async () => {
    const o = pickupOrder();
    cloudStore();
    render(<ExternalChargeSheet />);
    let result: Promise<unknown> = Promise.resolve();
    act(() => { result = chargePickupOrder({ orderId: o.id, method: 'DEBIT', chassis: 'STONE', kitchenPreview: false }); });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await receipt('445566', 'XY12');
    expect(await result).toEqual({ status: 'APPROVED', change: 0 });
    expect(payments(o.id)[0]).toMatchObject({ acquirer: 'EXTERNAL', method: 'DEBIT', nsu: '445566', authorization_code: 'XY12' });
    const printed = (useTerminalBus.getState() as unknown as { printQueue: { title: string }[] }).printQueue.map((j) => j.title);
    expect(printed).not.toContain('Comprovante TEF');
  });

  it('o papel mostra outro valor: a senha não sai e nem dinheiro entra antes do gerente', async () => {
    const o = pickupOrder();
    cloudStore();
    render(<ExternalChargeSheet />);
    let result: Promise<{ status: string }> = Promise.resolve({ status: '' });
    act(() => { result = chargePickupOrder({ orderId: o.id, method: 'PIX', chassis: 'STONE', kitchenPreview: false }); });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    // Pelo caminho de aprovação direto, sem a conferência da tela: o valor diferente também não vira pagamento.
    act(() => useExternalCharge.getState().approve(useExternalCharge.getState().pending!.request.request_id, { amount: 1, nsu: '004512', authorization_code: null }));
    expect((await result).status).toBe('MANUAL_REVIEW');
    expect(payments(o.id)).toHaveLength(0);
    expect(getReviewHold(o.id)).toMatchObject({ code: EXTERNAL_OTHER_AMOUNT_CODE });
    expect((await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false })).status).toBe('MANUAL_REVIEW');
  });

  it('não passou: recusada e reserva liberada; sem o comprovante: conferência', async () => {
    const o = pickupOrder();
    cloudStore();
    render(<ExternalChargeSheet />);
    let result: Promise<{ status: string }> = Promise.resolve({ status: '' });
    act(() => { result = chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false }); });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Não passou');
    expect((await result).status).toBe('DECLINED');
    expect(releaseClaim).toHaveBeenCalledTimes(1);
    act(() => { result = chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false }); });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    await press('Aprovou');
    await press('Aprovou, mas estou sem o comprovante');
    await press('Deixar para o gerente');
    expect((await result).status).toBe('MANUAL_REVIEW');
    expect(getReviewHold(o.id)).toMatchObject({ acquirer: 'EXTERNAL' });
    // Travada: nem dinheiro entra antes da conferência.
    expect((await chargePickupOrder({ orderId: o.id, method: 'CASH', chassis: 'STONE', kitchenPreview: false })).status).toBe('MANUAL_REVIEW');
  });

  it('totem de loja sem a integrada: manda pagar no caixa, sem reservar nem abrir a cobrança', async () => {
    const o = pickupOrder();
    cloudStore();
    act(() => useTcheStore.setState({ currentUserId: st().staff.find((u) => u.role === 'KIOSK')!.id }));
    expect(await chargePickupOrder({ orderId: o.id, method: 'CREDIT', chassis: 'STONE', kitchenPreview: false })).toMatchObject({ status: 'ERROR' });
    expect(claimPayment).not.toHaveBeenCalled();
    expect(useExternalCharge.getState().pending).toBeNull();
  });

  it('na tela do PDV: as quatro formas e o aviso de cobrar na maquininha da loja', () => {
    cloudStore();
    act(() => useTcheStore.setState({ currentUserId: st().staff.find((u) => u.role === 'CASHIER')!.id }));
    render(<><PickupCounterScreen /><ExternalChargeSheet /></>);
    const search = screen.getByRole('combobox', { name: 'Buscar produto' });
    fireEvent.change(search, { target: { value: '222' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Conta' })).getByRole('button', { name: /Cobrar e gerar senha/ }));
    const charge = within(screen.getByRole('complementary', { name: 'Cobrança' }));
    expect(charge.getAllByRole('button', { name: /Crédito|Débito|Pix|Dinheiro/ })).toHaveLength(4);
    expect(charge.getByText(/Você cobra na maquininha da loja/)).toBeTruthy();
  });
});

describe('fechamento do caixa', () => {
  const session = () => st().cashSessions[0]!;
  const sale = (amount: number) => ({ id: `e${amount}`, order_id: 'o', tenant_id: st().tenant.id, amount, tip_amount: 0, method: 'CREDIT', status: 'APPROVED', acquirer: 'EXTERNAL', nsu: '001234', authorization_code: 'A1B2C3', idempotency_key: `e${amount}`, created_at: new Date().toISOString() }) as unknown as Payment;
  const money = (label: RegExp) => screen.getByLabelText(label);

  function openCash(role: 'CASHIER' | 'MANAGER' = 'CASHIER', sold: number | null = 120) {
    act(() => useTcheStore.setState({ cashSessions: [], cashMovements: [], payments: [], currentUserId: st().staff.find((u) => u.role === role)!.id }));
    act(() => { expect(st().openCashSession(100).ok).toBe(true); });
    if (sold !== null) act(() => useTcheStore.setState({ payments: [sale(sold)] }));
    render(<CashRegisterScreen />);
    fireEvent.click(screen.getByRole('button', { name: /^Fechar$/ }));
    fireEvent.change(money(/Dinheiro contado/), { target: { value: '100,00' } });
  }

  it('total igual ao registrado: fecha direto, sem aviso', () => {
    cloudStore();
    openCash();
    fireEvent.change(money(/Total da maquininha/), { target: { value: '120,00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar contagem' }));
    expect(session()).toMatchObject({ status: 'CLOSED', difference: 0, machine_counted: 120, machine_expected: 120, machine_difference: 0 });
  });

  it('total diferente: avisa sem dizer quanto ao caixa, deixa digitar de novo e fecha sem PIN com a diferença gravada', () => {
    cloudStore();
    openCash();
    fireEvent.change(money(/Total da maquininha/), { target: { value: '110,00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar contagem' }));
    expect(session().status).toBe('OPEN');
    const alert = screen.getByText('A maquininha não bateu').parentElement!;
    expect(alert.textContent).not.toMatch(/10,00/);
    fireEvent.click(screen.getByRole('button', { name: 'Digitar de novo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar contagem' }));
    fireEvent.click(screen.getByRole('button', { name: 'Fechar assim mesmo' }));
    expect(session()).toMatchObject({ status: 'CLOSED', difference: 0, machine_counted: 110, machine_expected: 120, machine_difference: -10, closing_authorized_by_manager_id: null });
    const receiptText = closingReceiptLines({ tenant: st().tenant, session: session(), summary: cashSummary(session(), st().payments, []), movements: [], staff: st().staff }).join('\n');
    expect(receiptText).toMatch(/MAQUININHA SEPARADA[\s\S]*Relatorio +R\$ 110,00[\s\S]*FALTOU +R\$ 10,00/);
  });

  it('gerente vê quanto faltou; sem informar, sai como não informado', () => {
    cloudStore();
    openCash('MANAGER');
    fireEvent.change(money(/Total da maquininha/), { target: { value: '130,00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar contagem' }));
    expect(screen.getByText('A maquininha não bateu').parentElement!.textContent).toMatch(/Sobrou R\$\s10,00/);
    fireEvent.click(screen.getByRole('button', { name: 'Digitar de novo' }));
    fireEvent.change(money(/Total da maquininha/), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar contagem' }));
    fireEvent.click(screen.getByRole('button', { name: 'Fechar sem informar' }));
    expect(session()).toMatchObject({ status: 'CLOSED', machine_counted: null, machine_expected: 120, machine_difference: null });
    expect(screen.getByText('Maquininha: total não informado')).toBeTruthy();
  });

  it('sem venda na maquininha não cobra o total; loja com a integrada nem vê o campo nem grava', () => {
    cloudStore();
    openCash('CASHIER', null);
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar contagem' }));
    expect(session()).toMatchObject({ status: 'CLOSED', machine_counted: null, machine_expected: 0 });
    cleanup();
    cloudStore('salao-pro');
    openCash('CASHIER', null);
    expect(screen.queryByLabelText(/Total da maquininha/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar contagem' }));
    expect(session().status).toBe('CLOSED');
    expect('machine_expected' in (session() as CashSession)).toBe(false);
  });
});

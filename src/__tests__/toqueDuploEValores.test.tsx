// @vitest-environment jsdom
/**
 * Auditoria geral de 22/12/2026:
 * P0-2: no dinheiro por pessoa, o toque duplo em "Receber" pagava também a cota da próxima pessoa.
 * P2-1: cada tela lia o valor digitado de um jeito ("1.000,00" sumia com o troco, "50.00" virava 5.000).
 * P2-20: taxa de entrega ou ganho do entregador em branco era salvo como R$ 0,00.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { useOwnerSettings } from '../store/useOwnerSettings';
import { parseMoneyInput as cashParser } from '../lib/cashRegister';
import { parseMoneyInput as adminParser, parseDecimalInput } from '../screens/admin/fields';
import { FULFILLMENT_LABEL } from '../lib/kiosk';
import { MONEY_MAX, MONEY_NOT_UNDERSTOOD, parseMoneyInput, parseOptionalMoney } from '../lib/moneyInput';
import { AFTER_PAYMENT_PAUSE_MS, CheckoutScreen } from '../screens/CheckoutScreen';
import { FichaRapidaScreen } from '../screens/FichaRapidaScreen';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import { StatementPanel } from '../screens/StatementPanel';
import { KegMonitorScreen } from '../screens/KegMonitorScreen';
import { OwnerDashboard } from '../screens/OwnerDashboard';
import { OwnDeliveryAdmin } from '../screens/admin/OwnDeliveryAdmin';
import { useToast } from '../components/ui';
import { useTerminalBus } from '../lib/payments/drivers';
import { setReviewHold } from '../lib/payments/reviewHolds';
import { uuid } from '../lib/ids';

/** 309 dígitos: o Number vira Infinity. */
const HUGE = '9'.repeat(309);
const st = () => useTcheStore.getState();
const original = useTcheStore.getState();
const toasts = () => useToast.getState().toasts.map((t) => JSON.stringify(t)).join('\n');
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\s/g, ' ');
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

beforeEach(() => {
  st().resetDemo();
  try { localStorage.clear(); } catch { /* sem armazenamento */ }
  useToast.setState({ toasts: [] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useTcheStore.setState({ createPickupOrder: original.createPickupOrder, tapNewKeg: original.tapNewKeg });
});

/** Mesa com 4 pessoas e a conta aberta para receber. */
function openCheckout(customers = 4, quantity = 4): string {
  expect(st().login('1111').ok).toBe(true);
  const r = st().openTable(st().tables.find((t) => t.number === 1)!.id, customers, null);
  if (!r.ok) throw new Error(r.error);
  const p = st().products.find((x) => x.code === '101')!;
  const t = st().addToTray({
    order_id: r.data.id, product_id: p.id, half_product_ids: [], quantity, unit_price: p.price, modifiers: [], modifiers_unit_price: 0,
    meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null, quick_tags: [], free_notes: '', sector: p.sector,
  });
  if (!t.ok) throw new Error(t.error);
  st().dispatchTray(r.data.id);
  expect(st().startCheckout(r.data.id).ok).toBe(true);
  return r.data.id;
}
const paid = (orderId: string) => st().payments.filter((p) => p.order_id === orderId && p.status === 'APPROVED');
const order = (id: string) => st().orders.find((o) => o.id === id)!;
/** O botão grande de cobrar, com qualquer texto que ele esteja mostrando. */
const chargeButton = () => screen.getByRole('button', { name: /^(Receber|Recebido|Confirmando com o servidor)/ }) as HTMLButtonElement;
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

describe('leitura única de valor em dinheiro', () => {
  it.each([
    ['50', 50], ['50,00', 50], ['50.00', 50], ['50,', 50], ['50.', 50], ['49,9', 49.9], ['12.5', 12.5], ['0,00', 0], ['0', 0],
    ['1.200', 1200], ['1.200,00', 1200], ['1.200,5', 1200.5], ['1200,50', 1200.5], ['1234.56', 1234.56], ['12.345.678,90', 12345678.9],
    ['R$ 10,00', 10], ['R$\u00a01.250,00', 1250], [' 7,25 ', 7.25],
  ])('%s vale %d', (raw, value) => {
    expect(parseMoneyInput(raw)).toBe(value);
  });
  it.each(['', '  ', 'abc', 'dez', '-5', '1,234', '12,345', '1.2.3', '1.2,50', '12.34,50', '0.500', '1,2,3', '1.2345', '0.500,00', '1 200', '.', ',', '1e3', 'Infinity'])('%j não é adivinhado', (raw) => {
    expect(parseMoneyInput(raw)).toBeNaN();
  });
  it('caixa e cadastro usam a mesma leitura; campo opcional em branco vale 0 e texto ruim continua NaN', () => {
    expect(cashParser).toBe(parseMoneyInput);
    expect(adminParser).toBe(parseMoneyInput);
    expect(parseOptionalMoney('  ')).toBe(0);
    expect(parseOptionalMoney('1,2,3')).toBeNaN();
  });
  it('vale até o limite do banco; acima dele (e o texto que vira Infinity) não é valor (GPT, rodada 1 do PR #91)', () => {
    expect(MONEY_MAX).toBe(99_999_999.99);
    expect(parseMoneyInput('99.999.999,99')).toBe(99_999_999.99);
    expect(Number(HUGE)).toBe(Infinity);
    for (const raw of ['100000000', '100.000.000,00', '9'.repeat(20), HUGE, `${HUGE},00`, `R$ ${HUGE}`]) {
      expect(parseMoneyInput(raw)).toBeNaN();
      expect(parseOptionalMoney(raw)).toBeNaN();
    }
  });
  it('o registro também recusa valor não finito, venha de onde vier', () => {
    const id = openCheckout();
    for (const amount of [Infinity, NaN]) {
      const r = st().registerPayment({ orderId: id, amount, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: uuid(), item_ids: [] });
      expect(r.ok).toBe(false);
    }
    expect(paid(id)).toHaveLength(0);
  });
  it('percentual e centímetros continuam com a leitura de número comum', () => {
    expect(parseDecimalInput('12,5')).toBe(12.5);
    expect(parseDecimalInput('35.125')).toBe(35.125);
    expect(parseDecimalInput('')).toBeNaN();
  });
});

describe('P0-2: toque duplo em Receber no modo por pessoa', () => {
  it.each([0, 40, 200, 350, 1000])('segundo toque %d ms depois não paga a cota da próxima pessoa', async (gap) => {
    const id = openCheckout();
    const total = order(id).remaining_balance;
    vi.useFakeTimers();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    const share = chargeButton().textContent!;
    await act(async () => { fireEvent.click(chargeButton()); });
    await tick(gap);
    await act(async () => { fireEvent.click(chargeButton()); });
    expect(paid(id)).toHaveLength(1);
    expect(share).toContain(brl(paid(id)[0]!.amount).slice(3));
    expect(order(id).remaining_balance).toBeCloseTo(total - paid(id)[0]!.amount, 2);
    expect(chargeButton().textContent).toContain('Recebido');
    expect(chargeButton().disabled).toBe(true);
  });

  it('depois da pausa a próxima pessoa paga normalmente, até fechar a conta', async () => {
    const id = openCheckout(3, 3);
    vi.useFakeTimers();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    for (let n = 1; n <= 3; n++) {
      expect(chargeButton().textContent).toMatch(/^Receber/);
      await act(async () => { fireEvent.click(chargeButton()); });
      expect(paid(id)).toHaveLength(n);
      if (n < 3) await tick(AFTER_PAYMENT_PAUSE_MS);
    }
    expect(order(id).status).toBe('CLOSED');
    expect(order(id).remaining_balance).toBe(0);
  });

  it('valor recusado não liga a pausa: dá para corrigir e receber na hora', async () => {
    const id = openCheckout();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    const given = screen.getByText('Valor recebido (para troco)').parentElement!.querySelector('input')!;
    type(given, '1');
    await act(async () => { fireEvent.click(chargeButton()); });
    expect(paid(id)).toHaveLength(0);
    type(given, '');
    await act(async () => { fireEvent.click(chargeButton()); });
    expect(paid(id)).toHaveLength(1);
  });

  it.each([['Crédito', 'CREDIT'], ['Pix', 'PIX']] as const)('maquininha (%s): depois de aprovada, o segundo toque não abre a cobrança da próxima pessoa', async (label, method) => {
    const id = openCheckout();
    vi.useFakeTimers();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: label }));
    fireEvent.click(screen.getByRole('button', { name: /SmartPOS Embarcado/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Cobrar na SmartPOS/ })); });
    const pending = useTerminalBus.getState().pending!;
    expect(pending.request.method).toBe(method);
    await act(async () => {
      useTerminalBus.getState().finish({ status: 'APPROVED', acquirer: 'STONE', acquirer_cnpj: '16501555000157', card_brand: method === 'PIX' ? 'PIX' : 'VISA', nsu: '123456', authorization_code: 'ABC123', terminal_serial: 'STONE-EMBEDDED', terminal_id: null, masked_pan: null, mode: 'SMARTPOS_EMBEDDED' });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(paid(id)).toHaveLength(1);
    const btn = screen.getByRole('button', { name: /^Recebido/ }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await act(async () => { fireEvent.click(btn); });
    expect(useTerminalBus.getState().pending).toBeNull();
    await tick(AFTER_PAYMENT_PAUSE_MS);
    expect(screen.getByRole('button', { name: /^Cobrar na SmartPOS/ })).toBeTruthy();
  });

  it('conferência pelo comprovante: a cobrança seguinte também espera a pausa', async () => {
    const id = openCheckout();
    const share = Math.round((order(id).remaining_balance / 4) * 100) / 100;
    setReviewHold({ order_id: id, amount: share, reason: 'sem confirmação', code: 'MANUAL_REVIEW', method: 'CREDIT', acquirer: 'STONE', refund: 'TERMINAL', idempotency_key: uuid() });
    vi.useFakeTimers();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    fireEvent.click(screen.getByRole('button', { name: /registrar comprovante/ }));
    const dialog = screen.getByRole('dialog');
    type(within(dialog).getByPlaceholderText('Só números'), '445566');
    type(within(dialog).getByPlaceholderText('Letras e números'), 'AB12CD');
    for (let i = 0; i < 4; i++) await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '9' })); });
    await tick(50);
    expect(paid(id)).toHaveLength(1);
    expect(chargeButton().textContent).toContain('Recebido');
    await act(async () => { fireEvent.click(chargeButton()); });
    expect(paid(id)).toHaveLength(1);
    await tick(AFTER_PAYMENT_PAUSE_MS);
    expect(chargeButton().textContent).toMatch(/^Receber/);
  });

  it('sair da tela durante a pausa não deixa temporizador solto', async () => {
    const id = openCheckout();
    vi.useFakeTimers();
    const { unmount } = render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    const before = vi.getTimerCount();
    await act(async () => { fireEvent.click(chargeButton()); });
    expect(vi.getTimerCount()).toBeGreaterThan(before);
    unmount();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('P2-1: as telas leem o valor digitado do mesmo jeito', () => {
  it('conta da mesa: "1.000,00" mostra o troco certo', async () => {
    const id = openCheckout();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    const given = screen.getByText('Valor recebido (para troco)').parentElement!.querySelector('input')!;
    type(given, '1.000,00');
    await act(async () => { fireEvent.click(chargeButton()); });
    const [p] = paid(id);
    expect(toasts().replace(/\u00a0/g, ' ')).toContain(`Troco: ${brl(1000 - p!.amount)}`);
  });

  it.each([['texto ruim', '1,2,3'], ['309 dígitos', HUGE]])('conta da mesa: valor recebido que não deu para ler avisa e não recebe (%s)', async (_n, raw) => {
    const id = openCheckout();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    const given = screen.getByText('Valor recebido (para troco)').parentElement!.querySelector('input')!;
    type(given, raw);
    expect(screen.getByText(MONEY_NOT_UNDERSTOOD)).toBeTruthy();
    await act(async () => { fireEvent.click(chargeButton()); });
    expect(toasts()).toContain('Valor não entendido');
    expect(toasts()).not.toContain('Troco');
    expect(paid(id)).toHaveLength(0);
  });

  it('valor livre: "1.200" é mil e duzentos, não R$ 1,20', () => {
    const id = openCheckout();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Valor livre' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    const free = screen.getByText('Quanto o cliente quer pagar agora?').parentElement!.querySelector('input')!;
    type(free, '1.200');
    expect(chargeButton().textContent!.replace(/\u00a0/g, ' ')).toContain('R$ 1.200,00');
    expect(chargeButton().disabled).toBe(true); // maior que o saldo
    type(free, '1,2,3');
    expect(screen.getByText(MONEY_NOT_UNDERSTOOD)).toBeTruthy();
    expect(chargeButton().disabled).toBe(true);
  });

  it('ficha rápida: "1.000,00" dá o troco certo e valor ilegível não recebe', async () => {
    expect(st().login('1111').ok).toBe(true);
    const p = st().products.find((x) => x.code === '101')!;
    const sale = st().createCounterSale([{ product_id: p.id, quantity: 1, modifiers: [], meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null }]);
    if (!sale.ok) throw new Error(sale.error);
    const total = sale.data.remaining_balance;
    render(<FichaRapidaScreen />);
    const box = await screen.findByText('Vendas aguardando pagamento');
    const btns = box.parentElement!.querySelectorAll('button');
    fireEvent.click(btns[btns.length - 1]!);
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    const given = screen.getByPlaceholderText('Valor recebido (para troco)');
    const go = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /^(Cobrar|Receber) R\$/ })); });
    for (const raw of ['1,2,3', HUGE]) {
      useToast.setState({ toasts: [] });
      type(given, raw);
      await go();
      expect(paid(sale.data.id)).toHaveLength(0);
      expect(toasts()).toContain('Valor não entendido');
    }
    type(given, '1.000,00');
    await go();
    await waitFor(() => expect(paid(sale.data.id)).toHaveLength(1));
    expect(toasts().replace(/\u00a0/g, ' ')).toContain(`Troco: ${brl(1000 - total)}`);
  });

  it('PDV: "1.000,00" dá o troco certo e valor ilegível não recebe', async () => {
    expect(st().login('1111').ok).toBe(true);
    const p = st().products.find((x) => x.code === '101')!;
    const o = st().createPickupOrder({ lines: [{ product_id: p.id, quantity: 1, modifiers: [], meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null, half_product_ids: [], quick_tags: [], free_notes: '' }], fulfillment: 'TAKEOUT', customerName: 'Ana' });
    if (!o.ok) throw new Error(o.error);
    render(<PickupCounterScreen />);
    const waiting = screen.getAllByRole('button').filter((b) => /Ana/.test(b.textContent ?? ''));
    fireEvent.click(waiting[0]!);
    const box = within(screen.getByRole('complementary', { name: 'Cobrança' }));
    fireEvent.click(box.getByRole('button', { name: /^Dinheiro/ }));
    const given = box.getByPlaceholderText('Valor recebido (para troco)');
    for (const raw of ['1,2,3', HUGE]) {
      useToast.setState({ toasts: [] });
      type(given, raw);
      await act(async () => { fireEvent.click(box.getByRole('button', { name: /^Cobrar R\$/ })); });
      expect(paid(o.data.id)).toHaveLength(0);
      expect(toasts()).toContain('Valor não entendido');
    }
    type(given, '1.000,00');
    await act(async () => { fireEvent.click(box.getByRole('button', { name: /^Cobrar R\$/ })); });
    await waitFor(() => expect(paid(o.data.id)).toHaveLength(1));
    expect(toasts().replace(/\u00a0/g, ' ')).toContain(`Troco: ${brl(1000 - o.data.remaining_balance)}`);
  });

  it.each([['50.00', 50], ['100.50', 100.5], ['1.200', 1200], ['80,00', 80]])('entrega: "troco para %s" vai como %d', (raw, value) => {
    expect(st().login('1111').ok).toBe(true);
    const create = vi.fn((_i: unknown) => ({ ok: false as const, error: 'só conferindo o que foi enviado' }));
    useTcheStore.setState({ createPickupOrder: create as never });
    render(<PickupCounterScreen />);
    const p = st().products.find((x) => x.active && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && !st().productModifierGroups.some((l) => l.product_id === x.id))!;
    const busca = screen.getByRole('combobox', { name: 'Buscar produto' });
    type(busca, p.code);
    fireEvent.keyDown(busca, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: /^Entrega/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro na entrega' }));
    type(screen.getByLabelText('Troco para'), raw);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Conta' })).getByRole('button', { name: /cozinha|Cobrar/i }));
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0]![0] as { delivery: { changeFor: number } }).delivery.changeFor).toBe(value);
    // Texto ilegível nem chega ao pedido.
    type(screen.getByLabelText('Troco para'), '1,2,3');
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Conta' })).getByRole('button', { name: /cozinha|Cobrar/i }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(toasts()).toContain('Valor não entendido');
  });

  describe('troco da entrega conforme a forma de pagamento (GPT, rodada 2 do PR #91)', () => {
    type Sent = { fulfillment: string; delivery?: { payOnDelivery: boolean; changeFor: number | null } };
    /** PDV com um produto lançado, modo Entrega. Devolve o que foi mandado para o pedido. */
    const openDelivery = () => {
      expect(st().login('1111').ok).toBe(true);
      const create = vi.fn((_i: unknown) => ({ ok: false as const, error: 'só conferindo o que foi enviado' }));
      useTcheStore.setState({ createPickupOrder: create as never });
      render(<PickupCounterScreen />);
      const p = st().products.find((x) => x.active && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && !st().productModifierGroups.some((l) => l.product_id === x.id))!;
      const busca = screen.getByRole('combobox', { name: 'Buscar produto' });
      type(busca, p.code);
      fireEvent.keyDown(busca, { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: /^Entrega/ }));
      return {
        create,
        sent: () => create.mock.calls.map((c) => c[0] as Sent),
        send: () => fireEvent.click(within(screen.getByRole('complementary', { name: 'Conta' })).getByRole('button', { name: /cozinha|Cobrar/i })),
      };
    };

    it.each([['1,2,3'], [HUGE]])('dinheiro na entrega com troco ilegível (%s) é recusado', (raw) => {
      const pdv = openDelivery();
      fireEvent.click(screen.getByRole('button', { name: 'Dinheiro na entrega' }));
      type(screen.getByLabelText('Troco para'), raw);
      pdv.send();
      expect(pdv.create).not.toHaveBeenCalled();
      expect(toasts()).toContain('Valor não entendido');
    });

    it.each([['1,2,3'], [HUGE]])('troco ilegível (%s) e depois "Pagar agora": o pedido sai, sem valor de troco', (raw) => {
      const pdv = openDelivery();
      fireEvent.click(screen.getByRole('button', { name: 'Dinheiro na entrega' }));
      type(screen.getByLabelText('Troco para'), raw);
      fireEvent.click(screen.getByRole('button', { name: 'Pagar agora' }));
      expect(screen.queryByLabelText('Troco para')).toBeNull();
      pdv.send();
      expect(toasts()).not.toContain('Valor não entendido');
      expect(pdv.sent()).toHaveLength(1);
      expect(pdv.sent()[0]!.delivery).toMatchObject({ payOnDelivery: false, changeFor: null });
      // Voltar para dinheiro na entrega começa com o campo vazio: o texto ilegível não reaparece.
      fireEvent.click(screen.getByRole('button', { name: 'Dinheiro na entrega' }));
      expect(screen.getByLabelText('Troco para')).toHaveProperty('value', '');
    });

    it.each([[FULFILLMENT_LABEL.TAKEOUT, 'TAKEOUT'], [FULFILLMENT_LABEL.DINE_IN, 'DINE_IN']] as const)('troco ilegível e depois %s: o pedido sai sem dados de entrega', (button, mode) => {
      const pdv = openDelivery();
      fireEvent.click(screen.getByRole('button', { name: 'Dinheiro na entrega' }));
      type(screen.getByLabelText('Troco para'), '1,2,3');
      fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${button}`) }));
      pdv.send();
      expect(toasts()).not.toContain('Valor não entendido');
      expect(pdv.sent()).toHaveLength(1);
      expect(pdv.sent()[0]).toMatchObject({ fulfillment: mode, delivery: undefined });
    });

    it('dinheiro na entrega com "1.200,00" vai como 1200', () => {
      const pdv = openDelivery();
      fireEvent.click(screen.getByRole('button', { name: 'Dinheiro na entrega' }));
      type(screen.getByLabelText('Troco para'), '1.200,00');
      pdv.send();
      expect(pdv.sent()[0]!.delivery).toMatchObject({ payOnDelivery: true, changeFor: 1200 });
    });
  });

  it('desconto: "1.200" não vira R$ 1,20', async () => {
    const id = openCheckout(4, 4);
    render(<StatementPanel orderId={id} onCheckout={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Aplicar' }));
    const next = () => screen.getByRole('button', { name: /Continuar para PIN do gerente/ }) as HTMLButtonElement;
    const input = screen.getByText(/Conta bruta/).parentElement!.querySelector('input')!;
    type(input, '1.200');
    expect(next().disabled).toBe(true); // maior que a conta
    type(input, '1,2,3');
    expect(next().disabled).toBe(true);
    expect(screen.getByText(MONEY_NOT_UNDERSTOOD)).toBeTruthy();
    type(input, '10,00');
    expect(next().disabled).toBe(false);
  });

  it('troca de barril: custo "1.250,00" não vira zero, e ilegível não continua', () => {
    expect(st().login('9999').ok).toBe(true);
    const tapNewKeg = vi.fn((..._a: unknown[]) => ({ ok: false as const, error: 'só conferindo' }));
    useTcheStore.setState({ tapNewKeg: tapNewKeg as never });
    render(<KegMonitorScreen />);
    fireEvent.click(screen.getAllByRole('button', { name: /Trocar barril/ })[0]!);
    const cost = screen.getByPlaceholderText('Custo do barril (R$)');
    const next = () => screen.getByRole('button', { name: /Continuar \(PIN do gerente\)/ }) as HTMLButtonElement;
    type(cost, '1,2,3');
    expect(next().disabled).toBe(true);
    type(cost, '1.250,00');
    fireEvent.click(next());
    for (const d of '9999') fireEvent.click(screen.getByRole('button', { name: d }));
    const reason = screen.queryByPlaceholderText(/motivo/i);
    if (reason) type(reason, 'Barril vazio');
    fireEvent.click(screen.getByRole('button', { name: /Engatar barril novo/ }));
    expect(tapNewKeg).toHaveBeenCalledTimes(1);
    expect((tapNewKeg.mock.calls[0]![1] as { keg_cost: number }).keg_cost).toBe(1250);
  });

  it('meta do dia: "1500.50" não vira 150.050', () => {
    expect(st().login('8888').ok).toBe(true);
    render(<OwnerDashboard onNavigate={() => undefined} />);
    fireEvent.click(screen.getByText('Meta do dia').parentElement!.parentElement!.querySelector('button')!);
    const inputs = screen.getAllByPlaceholderText('R$ 0,00');
    inputs.forEach((i, n) => type(i, n === 0 ? '1500.50' : n === 1 ? '2.000' : ''));
    fireEvent.click(screen.getByRole('button', { name: 'Salvar metas' }));
    const goals = useOwnerSettings.getState().dailyGoals as Record<number, number | null>;
    expect(goals[0]).toBe(1500.5);
    expect(goals[1]).toBe(2000);
    expect(goals[2]).toBeNull();
  });
});

describe('P2-20: taxa em branco não vira grátis', () => {
  const fill = (name: string, value: string) => type(screen.getAllByLabelText(name).at(-1)!, value);
  const register = (nameLabel: string) => {
    const row = screen.getAllByLabelText(nameLabel).at(-1)!.parentElement!;
    fireEvent.click(within(row).getByRole('button', { name: /Cadastrar/ }));
  };
  it('bairro e entregador sem valor são recusados; 0,00 escrito continua valendo', () => {
    expect(st().login('9999').ok).toBe(true);
    render(<OwnDeliveryAdmin />);
    const zones = st().deliveryZones.length;
    const couriers = st().couriers.length;
    fill('Nome do bairro', 'Bairro Novo');
    register('Nome do bairro');
    expect(st().deliveryZones).toHaveLength(zones);
    expect(toasts()).toContain('Informe a taxa de entrega');
    fill('Taxa de entrega', '0,00');
    register('Nome do bairro');
    expect(st().deliveryZones).toHaveLength(zones + 1);
    expect(st().deliveryZones.at(-1)!.fee).toBe(0);

    fill('Nome do entregador', 'Entregador Novo');
    register('Nome do entregador');
    expect(st().couriers).toHaveLength(couriers);
    expect(toasts()).toContain('Informe o ganho por entrega');
    fill('Ganho por entrega', '5,50');
    register('Nome do entregador');
    expect(st().couriers).toHaveLength(couriers + 1);
    expect(st().couriers.at(-1)!.fee_per_delivery).toBe(5.5);
  });
});

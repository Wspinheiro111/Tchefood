// @vitest-environment jsdom
/** Cobrança na mesma tela do PDV: a conta vira o pagamento e o cardápio fica parado; a regra de cobrança não muda. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import type { Product } from '../types';

const st = () => useTcheStore.getState();
const links = () => (st().productModifierGroups ?? []) as { product_id: string }[];
const simple = (n: number) => st().products.filter((x) => x.active !== false && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && !links().some((l) => l.product_id === x.id)).slice(0, n);
const line = (p: Product) => ({ product_id: p.id, quantity: 1, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' });
const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);
const pickupOrders = () => st().orders.filter((o) => o.pickup_number !== null);

beforeEach(() => {
  st().resetDemo();
  expect(st().login('1111').ok).toBe(true);
  act(() => useTcheStore.setState({ cloud: null } as never));
});
afterEach(cleanup);

/** Lança um produto pela busca e aperta Cobrar. */
function lancarECobrar(p: Product) {
  const busca = screen.getByRole('combobox', { name: 'Buscar produto' });
  fireEvent.change(busca, { target: { value: p.code } });
  fireEvent.keyDown(busca, { key: 'Enter' });
  fireEvent.click(within(screen.getByRole('complementary', { name: 'Conta' })).getByRole('button', { name: /Cobrar e gerar senha/ }));
}

describe('cobrança na mesma tela', () => {
  it('ao cobrar, o cardápio continua na tela e a conta vira a cobrança da senha criada', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    expect(pickupOrders()).toHaveLength(1);
    const cobranca = screen.getByRole('complementary', { name: 'Cobrança' });
    expect(within(cobranca).getByText('Senha')).toBeTruthy();
    expect(within(cobranca).getByRole('button', { name: /^Cobrar R\$/ })).toBeTruthy();
    expect(screen.queryByRole('complementary', { name: 'Conta' })).toBeNull();
    // cardápio ainda montado, mas parado
    expect(screen.getByLabelText('Buscar produto')).toBeTruthy();
    expect((screen.getByLabelText('Buscar produto') as HTMLInputElement).disabled).toBe(true);
  });

  it('em cobrança, F9 e Alt+1 não mexem no lançamento: ao voltar a conta está vazia e o modo é o mesmo', () => {
    const [a, b] = simple(2) as [Product, Product];
    // histórico pago: b é o mais vendido, então Alt+1 lançaria b se o atalho do lançamento estivesse ativo
    const base = st().orderItems[0]!;
    const hist = { ...st().orders[0]!, id: 'ord-hist', status: 'CLOSED' as const };
    const itens = [{ ...base, id: 'h1', order_id: hist.id, product_id: b.id, quantity: 9, status: 'DELIVERED' as const, is_paid: true, created_at: new Date().toISOString() }];
    act(() => useTcheStore.setState({ orders: [hist], orderItems: itens } as never));
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    const antes = st().orders.length;
    key({ key: 'F9' });
    key({ key: '1', code: 'Digit1', altKey: true });
    expect(st().orders).toHaveLength(antes);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Cobrança' })).getByRole('button', { name: /Voltar \(fica pendente\)/ }));
    const conta = within(screen.getByRole('complementary', { name: 'Conta' }));
    expect(conta.getByText('vazia')).toBeTruthy();
    expect(conta.getByRole('button', { name: /Para levar/ }).className).toContain('bg-brasa');
  });

  it('F2 em cobrança cobra a senha atual e não cria outro pedido', async () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    const antes = pickupOrders().length;
    key({ key: 'F7' }); // dinheiro
    await act(async () => { key({ key: 'F2' }); });
    expect(pickupOrders()).toHaveLength(antes);
  });

  it('senha aguardando na fila não troca a cobrança em andamento', () => {
    const [a, b] = simple(2) as [Product, Product];
    const outra = st().createPickupOrder({ lines: [line(b)], fulfillment: 'TAKEOUT', customerName: 'Beto' });
    expect(outra.ok).toBe(true);
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    const cobranca = screen.getByRole('complementary', { name: 'Cobrança' });
    const numero = cobranca.textContent;
    const botaoFila = screen.getAllByRole('button', { hidden: true }).find((x) => x.textContent?.includes('Beto'));
    expect(botaoFila).toBeTruthy();
    fireEvent.click(botaoFila!);
    expect(screen.getByRole('complementary', { name: 'Cobrança' }).textContent).toBe(numero);
  });

  it('"Voltar (fica pendente)" devolve a conta nova e o cardápio, com a senha ainda aguardando pagamento', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Cobrança' })).getByRole('button', { name: /Voltar \(fica pendente\)/ }));
    expect(screen.getByRole('complementary', { name: 'Conta' })).toBeTruthy();
    expect((screen.getByLabelText('Buscar produto') as HTMLInputElement).disabled).toBe(false);
    expect(pickupOrders()[0]!.status).toBe('PAYING');
  });
});

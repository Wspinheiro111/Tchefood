// @vitest-environment jsdom
/** Espera do PDV: contadores por modo e "Em espera (n)", só com senhas reais aguardando pagamento. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import { waitingByMode, waitingPickupOrders } from '../lib/pdvEspera';
import type { FulfillmentType, Order, Product } from '../types';

const st = () => useTcheStore.getState();
const links = () => (st().productModifierGroups ?? []) as { product_id: string }[];
const simple = (n: number) => st().products.filter((x) => x.active !== false && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && !links().some((l) => l.product_id === x.id)).slice(0, n);
const line = (p: Product) => ({ product_id: p.id, quantity: 1, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' });
const conta = () => screen.getByRole('complementary', { name: 'Conta' });
const senha = (p: Product, fulfillment: FulfillmentType, nome: string) => {
  const r = st().createPickupOrder({ lines: [line(p)], fulfillment, customerName: nome });
  if (!r.ok) throw new Error(r.error);
  return r.data;
};

beforeEach(() => {
  st().resetDemo();
  expect(st().login('1111').ok).toBe(true);
  act(() => useTcheStore.setState({ cloud: null } as never));
});
afterEach(cleanup);

describe('waitingPickupOrders / waitingByMode', () => {
  it('só entram senhas PAYING do caixa, a mais nova primeiro; pagas, mesa e entrega paga na entrega ficam fora', () => {
    const [p] = simple(1) as [Product];
    const a = senha(p, 'TAKEOUT', 'A');
    const b = senha(p, 'DINE_IN', 'B');
    const c = senha(p, 'TAKEOUT', 'C');
    const paga = senha(p, 'TAKEOUT', 'Paga');
    const na_entrega = senha(p, 'TAKEOUT', 'Entrega');
    const mesa = { ...st().orders.find((o) => o.pickup_number === null)!, id: 'mesa-1', status: 'PAYING' as const };
    act(() => useTcheStore.setState({
      orders: [...st().orders.map((o) => (o.id === paga.id ? { ...o, status: 'CLOSED' as const } : o)), mesa],
      ownDeliveries: [...st().ownDeliveries, { order_id: na_entrega.id, pay_on_delivery: true } as never],
    } as never));
    const ids = waitingPickupOrders(st().tables, st().orders, st().ownDeliveries).map((o) => o.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids)).toEqual(new Set([a.id, b.id, c.id]));
    const ts = waitingPickupOrders(st().tables, st().orders, st().ownDeliveries).map((o) => o.opened_at);
    expect([...ts].sort().reverse()).toEqual(ts);
  });

  it('conta por modo e trata modo ausente como para levar', () => {
    const base = { fulfillment_type: null } as Order;
    const lista = [{ ...base, fulfillment_type: 'DINE_IN' }, { ...base, fulfillment_type: 'DINE_IN' }, { ...base, fulfillment_type: 'DELIVERY' }, base] as Order[];
    expect(waitingByMode(lista)).toEqual({ TAKEOUT: 1, DINE_IN: 2, DELIVERY: 1 });
    expect(waitingByMode([])).toEqual({ TAKEOUT: 0, DINE_IN: 0, DELIVERY: 0 });
  });
});

describe('espera na tela do caixa', () => {
  it('sem senha aguardando: nenhum contador e nenhum "Em espera"', () => {
    render(<PickupCounterScreen />);
    expect(within(conta()).queryByRole('button', { name: /Em espera/ })).toBeNull();
    expect(within(conta()).queryByLabelText(/em espera$/)).toBeNull();
  });

  it('mostra o contador em cada modo e o total em "Em espera (n)"', () => {
    const [p] = simple(1) as [Product];
    senha(p, 'TAKEOUT', 'A');
    senha(p, 'DINE_IN', 'B');
    senha(p, 'DINE_IN', 'C');
    render(<PickupCounterScreen />);
    const c = within(conta());
    expect(c.getByRole('button', { name: 'Em espera (3)' })).toBeTruthy();
    expect(c.getByLabelText('1 em espera')).toBeTruthy();
    expect(c.getByLabelText('2 em espera')).toBeTruthy();
    expect(c.queryAllByLabelText(/em espera$/)).toHaveLength(2);
  });

  it('cobrar a senha tira ela dos contadores', async () => {
    const [p] = simple(1) as [Product];
    const a = senha(p, 'TAKEOUT', 'A');
    render(<PickupCounterScreen />);
    expect(within(conta()).getByRole('button', { name: 'Em espera (1)' })).toBeTruthy();
    act(() => useTcheStore.setState({ orders: st().orders.map((o) => (o.id === a.id ? { ...o, status: 'CLOSED' as const } : o)) } as never));
    expect(within(conta()).queryByRole('button', { name: /Em espera/ })).toBeNull();
  });

  it('"Em espera (n)" leva o foco para a primeira senha da fila', () => {
    const [p] = simple(1) as [Product];
    senha(p, 'TAKEOUT', 'Ana');
    render(<PickupCounterScreen />);
    fireEvent.click(within(conta()).getByRole('button', { name: 'Em espera (1)' }));
    const primeiro = document.getElementById('pdv-espera')!.querySelector('button')!;
    expect(document.activeElement).toBe(primeiro);
    expect(primeiro.textContent).toContain('Ana');
  });
});

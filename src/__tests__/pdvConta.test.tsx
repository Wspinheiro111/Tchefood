// @vitest-environment jsdom
/** Conta do PDV (painel à direita): cabeçalho, modo de atendimento, linhas e total sem mudar o fluxo de cobrança. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import { formatBRL } from '../lib/money';
import type { Product } from '../types';

const st = () => useTcheStore.getState();
const links = () => (st().productModifierGroups ?? []) as { product_id: string }[];
const simple = (n: number) => st().products.filter((x) => x.active !== false && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && !links().some((l) => l.product_id === x.id)).slice(0, n);
const conta = () => screen.getByRole('complementary', { name: 'Conta' });

beforeEach(() => {
  st().resetDemo();
  expect(st().login('1111').ok).toBe(true);
  act(() => useTcheStore.setState({ cloud: null } as never));
});
afterEach(cleanup);

describe('conta do PDV', () => {
  it('conta vazia: cabeçalho "Conta nova", "vazia", sem linhas e Cobrar desligado', () => {
    render(<PickupCounterScreen />);
    const c = within(conta());
    expect(c.getByRole('heading', { name: 'Conta nova' })).toBeTruthy();
    expect(c.getByText('vazia')).toBeTruthy();
    expect(conta().querySelectorAll('li')).toHaveLength(0);
    expect((c.getByRole('button', { name: /Cobrar e gerar senha/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('cabeçalho conta unidades (singular e plural) e o total bate com o preço', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    const busca = screen.getByRole('combobox', { name: 'Buscar produto' });
    fireEvent.change(busca, { target: { value: a.code } });
    fireEvent.keyDown(busca, { key: 'Enter' });
    expect(within(conta()).getByText('1 item')).toBeTruthy();
    fireEvent.click(within(conta()).getByRole('button', { name: 'Mais' }));
    expect(within(conta()).getByText('2 itens')).toBeTruthy();
    expect(conta().querySelector('.text-3xl')!.textContent).toBe(formatBRL(Math.round(a.price * 2 * 100) / 100));
  });

  it('os três modos de atendimento continuam trocando e Entrega mostra os campos de entrega', () => {
    render(<PickupCounterScreen />);
    const c = within(conta());
    expect(c.queryByLabelText('Telefone do cliente')).toBeNull();
    fireEvent.click(c.getByRole('button', { name: /Entrega/ }));
    expect(c.getByLabelText('Telefone do cliente')).toBeTruthy();
    expect(c.getByLabelText('Endereço')).toBeTruthy();
    fireEvent.click(c.getByRole('button', { name: /Comer aqui/ }));
    expect(c.queryByLabelText('Telefone do cliente')).toBeNull();
  });
});

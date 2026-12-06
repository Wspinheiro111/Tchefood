// @vitest-environment jsdom
/** Tela de lançar do PDV: mais vendidos em botões e Alt+1 lança o primeiro. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';

const st = () => useTcheStore.getState();

beforeEach(() => {
  st().resetDemo();
  expect(st().login('1111').ok).toBe(true);
  act(() => useTcheStore.setState({ cloud: null } as never));
});
afterEach(() => cleanup());

describe('mais vendidos no PDV', () => {
  it('sem histórico a faixa não aparece', () => {
    act(() => useTcheStore.setState({ orderItems: [] } as never));
    render(<PickupCounterScreen />);
    expect(screen.queryByRole('region', { name: 'Mais vendidos' })).toBeNull();
  });

  it('com histórico mostra o mais vendido e Alt+1 lança no pedido', async () => {
    const p = st().products.find((x) => x.active !== false && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && !(st().productModifierGroups ?? []).some((l: { product_id: string }) => l.product_id === x.id))!;
    const base = st().orderItems[0] ?? ({} as never);
    act(() => useTcheStore.setState({ orderItems: [{ ...base, id: 'fav-1', product_id: p.id, quantity: 5, status: 'DELIVERED', created_at: new Date().toISOString() }] } as never));
    render(<PickupCounterScreen />);
    const region = await screen.findByRole('region', { name: 'Mais vendidos' });
    expect(region.textContent).toContain(p.name);
    fireEvent.keyDown(window, { key: '1', altKey: true });
    await waitFor(() => expect(screen.getByLabelText('Menos')).toBeTruthy());
  });
});

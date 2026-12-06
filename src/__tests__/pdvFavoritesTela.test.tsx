// @vitest-environment jsdom
/** Tela de lançar do PDV: mais vendidos em botões e Alt+1 a Alt+6 lançam no pedido. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import { formatBRL } from '../lib/money';
import type { Product } from '../types';

const st = () => useTcheStore.getState();
const links = () => (st().productModifierGroups ?? []) as { product_id: string }[];
const isSimple = (x: Product) => x.active !== false && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && !links().some((l) => l.product_id === x.id);
const simple = (n: number) => st().products.filter(isSimple).slice(0, n);
const withOptions = () => st().products.find((x) => x.active !== false && x.available && !x.sold_by_weight && (x.requires_meat_doneness || links().some((l) => l.product_id === x.id)))!;

/** Vende `qty` de cada produto (conta encerrada e paga, agora) e deixa o histórico só com isso. */
function sell(sales: [Product, number][], at = new Date()) {
  const base = st().orderItems[0];
  const order = { ...st().orders[0]!, id: 'ord-fav', status: 'CLOSED' as const };
  const items = sales.map(([p, quantity], i) => ({ ...base!, id: `fav-${i}`, order_id: order.id, product_id: p.id, quantity, status: 'DELIVERED' as const, is_paid: true, created_at: at.toISOString() }));
  act(() => useTcheStore.setState({ orders: [order], orderItems: items } as never));
}
const cartLines = () => Array.from(document.querySelectorAll('aside li')).map((li) => ({ text: li.textContent ?? '', qty: Number(li.querySelector('span.w-6')?.textContent) }));
const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);

beforeEach(() => {
  st().resetDemo();
  expect(st().login('1111').ok).toBe(true);
  act(() => useTcheStore.setState({ cloud: null } as never));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('mais vendidos no PDV', () => {
  it('sem histórico a faixa não aparece', () => {
    act(() => useTcheStore.setState({ orderItems: [] } as never));
    render(<PickupCounterScreen />);
    expect(screen.queryByRole('region', { name: 'Mais vendidos' })).toBeNull();
  });

  it('Alt+1 lança exatamente 1 unidade do mais vendido, com o preço dele', () => {
    const [a, b] = simple(2) as [Product, Product];
    sell([[a, 9], [b, 5]]);
    render(<PickupCounterScreen />);
    expect(screen.getByRole('region', { name: 'Mais vendidos' }).textContent).toContain(a.name);
    key({ key: '1', code: 'Digit1', altKey: true });
    const lines = cartLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.qty).toBe(1);
    expect(lines[0]!.text).toContain(a.name);
    expect(document.querySelector('aside')!.textContent).toContain(formatBRL(a.price));
  });

  it('Alt+6 lança o sexto favorito e Alt+2 o segundo', () => {
    const prods = simple(6);
    expect(prods).toHaveLength(6);
    sell(prods.map((x, i) => [x, 60 - i * 5] as [Product, number]));
    render(<PickupCounterScreen />);
    key({ key: '6', code: 'Digit6', altKey: true });
    key({ key: '2', code: 'Digit2', altKey: true });
    const lines = cartLines();
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.text.includes(prods[5]!.name))?.qty).toBe(1);
    expect(lines.find((l) => l.text.includes(prods[1]!.name))?.qty).toBe(1);
  });

  it('tecla segurada (keydown repetido) lança uma vez só; dois toques deliberados lançam duas', () => {
    const [a] = simple(1) as [Product];
    sell([[a, 3]]);
    render(<PickupCounterScreen />);
    key({ key: '1', code: 'Digit1', altKey: true });
    for (let i = 0; i < 10; i++) key({ key: '1', code: 'Digit1', altKey: true, repeat: true });
    expect(cartLines()[0]!.qty).toBe(1);
    key({ key: '1', code: 'Digit1', altKey: true });
    expect(cartLines()[0]!.qty).toBe(2);
  });

  it('outras combinações não lançam: Ctrl+Alt, Shift+Alt, Meta+Alt, Alt sozinho com outra tecla, sem Alt', () => {
    const [a] = simple(1) as [Product];
    sell([[a, 3]]);
    render(<PickupCounterScreen />);
    key({ key: '1', code: 'Digit1', altKey: true, ctrlKey: true });
    key({ key: '!', code: 'Digit1', altKey: true, shiftKey: true });
    key({ key: '1', code: 'Digit1', altKey: true, metaKey: true });
    key({ key: '1', code: 'Digit1' });
    key({ key: '7', code: 'Digit7', altKey: true });
    expect(cartLines()).toHaveLength(0);
  });

  it('favorito que não existe não mexe no carrinho e o atalho é consumido (sem ação do navegador)', () => {
    const [a] = simple(1) as [Product];
    sell([[a, 3]]);
    render(<PickupCounterScreen />);
    const e = new KeyboardEvent('keydown', { key: '4', code: 'Digit4', altKey: true, cancelable: true });
    act(() => void window.dispatchEvent(e));
    expect(cartLines()).toHaveLength(0);
    expect(e.defaultPrevented).toBe(true);
  });

  it('produto com opções abre a ficha em vez de lançar, e o Alt+N não lança outro por baixo', () => {
    const o = withOptions();
    sell([[o, 9]]);
    render(<PickupCounterScreen />);
    expect(screen.getByRole('region', { name: 'Mais vendidos' }).textContent).toContain('Opções');
    key({ key: '1', code: 'Digit1', altKey: true });
    expect(cartLines()).toHaveLength(0);
    expect(screen.getByText(/^(Adicionar ao pedido|Falta:)/)).toBeTruthy();
    key({ key: '1', code: 'Digit1', altKey: true });
    expect(cartLines()).toHaveLength(0);
  });

  it('clicar no favorito faz o mesmo que o teclado', () => {
    const [a] = simple(1) as [Product];
    sell([[a, 3]]);
    render(<PickupCounterScreen />);
    fireEvent.click(screen.getByRole('region', { name: 'Mais vendidos' }).querySelector('button')!);
    const lines = cartLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.qty).toBe(1);
    expect(lines[0]!.text).toContain(a.name);
  });

  it('atalhos antigos seguem valendo: F1 foca a busca e F8 tira o último item', () => {
    const [a] = simple(1) as [Product];
    sell([[a, 3]]);
    render(<PickupCounterScreen />);
    key({ key: '1', code: 'Digit1', altKey: true });
    expect(cartLines()).toHaveLength(1);
    key({ key: 'F8' });
    expect(cartLines()).toHaveLength(0);
    key({ key: 'F1' });
    expect(document.activeElement).toBe(screen.getByLabelText('Buscar produto'));
  });

  it('venda que sai da janela de 14 dias some da faixa com o PDV aberto, sem mexer no histórico', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const start = new Date('2026-12-01T12:00:00Z');
    vi.setSystemTime(start);
    const [a] = simple(1) as [Product];
    sell([[a, 3]], new Date(start.getTime() - 13 * 86_400_000));
    render(<PickupCounterScreen />);
    expect(screen.queryByRole('region', { name: 'Mais vendidos' })).not.toBeNull();
    act(() => {
      vi.setSystemTime(new Date(start.getTime() + 2 * 86_400_000));
      vi.advanceTimersByTime(300_000);
    });
    expect(screen.queryByRole('region', { name: 'Mais vendidos' })).toBeNull();
  });
});

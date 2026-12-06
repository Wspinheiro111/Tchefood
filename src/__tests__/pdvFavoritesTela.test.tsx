// @vitest-environment jsdom
/** Tela de lançar do PDV: mais vendidos em botões e Alt+1 a Alt+6 lançam no pedido. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import { formatBRL } from '../lib/money';
import { favoriteShortcutIndex } from '../lib/pdvFavorites';
import { MEAT_DONENESS_OPTIONS } from '../data/seed';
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
const alt = (n: number) => key({ key: String(n), code: `Digit${n}`, altKey: true });
const cents = (v: number) => Math.round(v * 100) / 100;
/** Valores do carrinho lidos um a um: subtotal de cada linha e total do pedido. */
const subtotalOf = (name: string) => {
  const li = Array.from(document.querySelectorAll('aside li')).find((x) => x.textContent?.includes(name))!;
  return li.querySelector('.min-w-0')!.lastElementChild!.textContent;
};
const totalText = () => document.querySelector('aside .text-3xl')!.textContent;
/** Troca campos de um produto no estado (para montar produto de peso, meio a meio, ponto da carne). */
const patchProduct = (id: string, patch: Partial<Product>) => act(() => useTcheStore.setState({ products: st().products.map((x) => (x.id === id ? { ...x, ...patch } : x)) } as never));
const sheetOpen = () => screen.queryByText(/^(Adicionar ao pedido|Falta:)/) !== null;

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

describe('mais vendidos no PDV: valores, fluxos especiais e cardápio', () => {
  const twoPrices = () => {
    const all = st().products.filter(isSimple);
    const a = all[0]!;
    return [a, all.find((x) => x.price !== a.price)!] as [Product, Product];
  };

  it('preço unitário, subtotal da linha e total do pedido, cada um no seu lugar', () => {
    const [a, b] = twoPrices();
    expect(a.price).not.toBe(b.price);
    sell([[a, 9], [b, 5]]);
    render(<PickupCounterScreen />);
    alt(1);
    expect(subtotalOf(a.name)).toBe(formatBRL(a.price)); // 1 unidade: subtotal = unitário
    expect(totalText()).toBe(formatBRL(a.price));
    alt(1);
    alt(2);
    expect(cartLines().map((l) => l.qty).sort()).toEqual([1, 2]);
    expect(subtotalOf(a.name)).toBe(formatBRL(cents(a.price * 2)));
    expect(subtotalOf(b.name)).toBe(formatBRL(b.price));
    expect(totalText()).toBe(formatBRL(cents(a.price * 2 + b.price)));
  });

  it('com a ficha de outro favorito aberta, Alt+N não lança o segundo e a ficha continua aberta', () => {
    const o = withOptions();
    const s = simple(1)[0]!;
    sell([[o, 9], [s, 5]]);
    render(<PickupCounterScreen />);
    alt(1);
    expect(sheetOpen()).toBe(true);
    alt(2);
    expect(cartLines()).toHaveLength(0);
    expect(sheetOpen()).toBe(true);
    expect(document.querySelectorAll('aside li')).toHaveLength(0);
  });

  it.each([
    ['meio a meio', { allows_half_and_half: true }],
    ['ponto da carne', { requires_meat_doneness: true }],
  ] as [string, Partial<Product>][])('produto %s abre a ficha e não entra no carrinho pelo atalho nem pelo clique', (_n, patch) => {
    const [a] = simple(1) as [Product];
    patchProduct(a.id, patch);
    sell([[{ ...a, ...patch }, 9]]);
    render(<PickupCounterScreen />);
    alt(1);
    expect(cartLines()).toHaveLength(0);
    expect(sheetOpen()).toBe(true);
  });

  it('produto com adicionais cadastrados abre a ficha e não entra direto', () => {
    const p = st().products.find((x) => x.active !== false && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && links().some((l) => l.product_id === x.id));
    expect(p).toBeTruthy();
    sell([[p!, 9]]);
    render(<PickupCounterScreen />);
    alt(1);
    expect(cartLines()).toHaveLength(0);
    expect(sheetOpen()).toBe(true);
  });

  it('produto vendido por peso nunca vira favorito, mesmo com muita venda', () => {
    const [a, b] = simple(2) as [Product, Product];
    patchProduct(a.id, { sold_by_weight: true });
    sell([[{ ...a, sold_by_weight: true }, 99], [b, 1]]);
    render(<PickupCounterScreen />);
    expect(screen.getByRole('region', { name: 'Mais vendidos' }).textContent).not.toContain(a.name);
    alt(1);
    expect(cartLines()).toHaveLength(1);
    expect(cartLines()[0]!.text).toContain(b.name);
  });

  it('produto que fica em falta sai da faixa e o Alt+N passa a lançar o seguinte', () => {
    const [a, b] = simple(2) as [Product, Product];
    sell([[a, 9], [b, 5]]);
    render(<PickupCounterScreen />);
    patchProduct(a.id, { available: false });
    expect(screen.getByRole('region', { name: 'Mais vendidos' }).textContent).not.toContain(a.name);
    alt(1);
    expect(cartLines()).toHaveLength(1);
    expect(cartLines()[0]!.text).toContain(b.name);
  });

  it('teclado numérico: com Num Lock ligado lança; desligado (End, setas) não mexe no carrinho', () => {
    const [a] = simple(1) as [Product];
    sell([[a, 3]]);
    render(<PickupCounterScreen />);
    for (const [k, c] of [['End', 'Numpad1'], ['ArrowDown', 'Numpad2'], ['ArrowLeft', 'Numpad4'], ['ArrowRight', 'Numpad6']] as const) key({ key: k, code: c, altKey: true });
    expect(cartLines()).toHaveLength(0);
    key({ key: '1', code: 'Numpad1', altKey: true });
    expect(cartLines()).toHaveLength(1);
    expect(cartLines()[0]!.qty).toBe(1);
  });

  it('F6 foca o nome do cliente e Alt+N com a ficha fechada continua valendo depois de fechar a ficha', () => {
    const [a] = simple(1) as [Product];
    sell([[a, 3]]);
    render(<PickupCounterScreen />);
    key({ key: 'F6' });
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Nome do cliente (para chamar)'));
    alt(1);
    expect(cartLines()).toHaveLength(1);
  });
});

describe('relógio da faixa de mais vendidos', () => {
  const T0 = new Date('2026-12-01T12:00:00Z');
  const fake = () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(T0);
  };

  it('venda que chega 1 minuto depois de montar a tela entra na hora, sem esperar a batida de 5 minutos', () => {
    fake();
    const [a] = simple(1) as [Product];
    act(() => useTcheStore.setState({ orderItems: [] } as never));
    render(<PickupCounterScreen />);
    expect(screen.queryByRole('region', { name: 'Mais vendidos' })).toBeNull();
    const t1 = new Date(T0.getTime() + 60_000);
    vi.setSystemTime(t1); // sem disparar o intervalo
    sell([[a, 10]], t1);
    expect(screen.getByRole('region', { name: 'Mais vendidos' }).textContent).toContain(a.name);
  });

  it('venda realmente futura continua rejeitada', () => {
    fake();
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    sell([[a, 10]], new Date(T0.getTime() + 3_600_000));
    expect(screen.queryByRole('region', { name: 'Mais vendidos' })).toBeNull();
  });
});

describe('favoriteShortcutIndex (sanidade da tela)', () => {
  it('é a mesma função que a tela usa para Alt+1', () => {
    expect(favoriteShortcutIndex({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, key: '1', code: 'Digit1' })).toBe(0);
  });
});

describe('mais vendidos no PDV: personalizações obrigatórias (atalho e clique)', () => {
  /** Liga a um produto simples um grupo de adicionais OBRIGATÓRIO (só o required obriga: min_selection 0), com um adicional pago e um grátis. */
  function requireGroup(p: Product) {
    act(() =>
      useTcheStore.setState({
        modifierGroups: [...st().modifierGroups, { id: 'g-req', tenant_id: p.tenant_id, name: 'Molho', min_selection: 0, max_selection: 1, required: true }],
        modifierOptions: [
          ...st().modifierOptions,
          { id: 'o-ched', group_id: 'g-req', name: 'Cheddar', additional_price: 4, volume_ml: null, component_product_id: null },
          { id: 'o-bbq', group_id: 'g-req', name: 'Barbecue', additional_price: 0, volume_ml: null, component_product_id: null },
        ],
        productModifierGroups: [...st().productModifierGroups, { product_id: p.id, group_id: 'g-req', sort_order: 0 }],
      } as never),
    );
  }
  const favButton = () => screen.getByRole('region', { name: 'Mais vendidos' }).querySelector('button')!;
  const confirmButton = () => screen.getByText(/^(Adicionar ao pedido|Falta:)/).closest('button')!;
  const open = {
    atalho: () => alt(1),
    clique: () => void fireEvent.click(favButton()),
  } as const;

  it.each(['atalho', 'clique'] as const)('adicional obrigatório pelo %s: abre a ficha, não confirma sem escolher e lança 1 unidade com o valor certo depois de escolher', (via) => {
    const [a] = simple(1) as [Product];
    requireGroup(a);
    expect(links().some((l) => l.product_id === a.id)).toBe(true);
    expect(st().modifierGroups.find((g) => g.id === 'g-req')!.required).toBe(true);
    sell([[a, 9]]);
    render(<PickupCounterScreen />);
    open[via]();
    expect(sheetOpen()).toBe(true);
    expect(cartLines()).toHaveLength(0);
    // sem escolher: o botão está travado e clicar não lança nada
    expect(confirmButton().textContent).toBe('Falta: Molho');
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(confirmButton());
    expect(cartLines()).toHaveLength(0);
    expect(sheetOpen()).toBe(true);
    // escolhe o adicional válido e confirma
    fireEvent.click(screen.getByText('Cheddar'));
    expect(confirmButton().textContent).toContain(formatBRL(cents(a.price + 4)));
    fireEvent.click(confirmButton());
    const lines = cartLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.qty).toBe(1);
    expect(lines[0]!.text).toContain(a.name);
    expect(lines[0]!.text).toContain('Cheddar');
    expect(subtotalOf(a.name)).toBe(formatBRL(cents(a.price + 4)));
    expect(totalText()).toBe(formatBRL(cents(a.price + 4)));
    expect(sheetOpen()).toBe(false);
  });

  it.each([
    ['meio a meio', { allows_half_and_half: true }],
    ['ponto da carne', { requires_meat_doneness: true }],
  ] as [string, Partial<Product>][])('produto %s pelo clique no favorito: abre a ficha e o carrinho continua vazio', (_n, patch) => {
    const [a] = simple(1) as [Product];
    patchProduct(a.id, patch);
    sell([[{ ...a, ...patch }, 9]]);
    render(<PickupCounterScreen />);
    open.clique();
    expect(sheetOpen()).toBe(true);
    expect(cartLines()).toHaveLength(0);
  });

  it.each(['atalho', 'clique'] as const)('ponto da carne pelo %s: a ficha exige o ponto e só lança depois de escolhido', (via) => {
    const [a] = simple(1) as [Product];
    patchProduct(a.id, { requires_meat_doneness: true });
    sell([[{ ...a, requires_meat_doneness: true }, 9]]);
    render(<PickupCounterScreen />);
    open[via]();
    expect(confirmButton().textContent).toBe('Falta: Ponto da carne');
    fireEvent.click(confirmButton());
    expect(cartLines()).toHaveLength(0);
    fireEvent.click(screen.getByText(String(MEAT_DONENESS_OPTIONS[0])));
    fireEvent.click(confirmButton());
    expect(cartLines()).toHaveLength(1);
    expect(cartLines()[0]!.qty).toBe(1);
    expect(subtotalOf(a.name)).toBe(formatBRL(a.price));
  });
});

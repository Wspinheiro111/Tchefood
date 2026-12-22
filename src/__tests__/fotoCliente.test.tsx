// @vitest-environment jsdom
/** Foto do produto nas telas do cliente: totem, cardápio do QR e painel de TV. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { KioskScreen } from '../screens/KioskScreen';
import { QrMenuScreen } from '../screens/QrMenuScreen';
import { OrderBoardScreen } from '../screens/OrderBoardScreen';
import { ProductSheet } from '../components/ProductSheet';
import { boardHasRoomForShowcase, showcaseProducts } from '../lib/showcase';
import { formatBRL } from '../lib/money';
import type { Product } from '../types';

const st = () => useTcheStore.getState();
const byCode = (code: string) => st().products.find((p) => p.code === code)!;
const path = (p: Product) => `${p.tenant_id}/${p.id}/0b8f1c52-6a1e-4c0a-9d3b-3f0f6a3c1d11.jpg`;
const CLOUD = 'https://loja.test';
const url = (p: Product) => `${CLOUD}/storage/v1/object/public/product-photos/${path(p)}`;
const edit = (code: string, change: Partial<Product>) => act(() => useTcheStore.setState({ products: st().products.map((p) => (p.code === code ? { ...p, ...change } : p)) }));
const withPhoto = (...codes: string[]) => codes.forEach((c) => edit(c, { photo_path: path(byCode(c)) }));
const photos = () => [...document.querySelectorAll('img')].map((i) => i.getAttribute('src')).filter((s) => s?.includes('/product-photos/'));
const resize = (width: number, height: number) => act(() => { window.innerWidth = width; window.innerHeight = height; window.dispatchEvent(new Event('resize')); });

beforeEach(() => {
  // O jsdom não decodifica imagem; a marca animada usa decode().
  HTMLImageElement.prototype.decode = () => Promise.resolve();
  localStorage.clear();
  st().resetDemo();
  useTcheStore.setState({ cloud: { url: CLOUD, anon_key: 'anon', email: 'loja@teste', access_token: 'jwt', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, tenant_id: st().tenant.id } });
  resize(1920, 1080);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('quais pratos entram na vitrine', () => {
  it('só com foto, no cardápio, não esgotado, fora da balança e de categoria ativa', () => {
    const base = byCode('101');
    const ok = { ...base, photo_path: path(base) };
    const pick = (p: Product, cats = st().categories, cloud: string | null = CLOUD) => showcaseProducts([p], cats, cloud).length;
    expect(pick(ok)).toBe(1);
    expect(pick({ ...ok, photo_path: null })).toBe(0);
    // Aparelho fora da nuvem: a foto que está só lá não abre; a deste aparelho, sim.
    expect(pick(ok, st().categories, null)).toBe(0);
    expect(pick({ ...ok, photo_path: 'idb:0b8f1c52-6a1e-4c0a-9d3b-3f0f6a3c1d11' }, st().categories, null)).toBe(1);
    expect(pick({ ...ok, available: false })).toBe(0);
    expect(pick({ ...ok, active: false })).toBe(0);
    expect(pick({ ...ok, sold_by_weight: true })).toBe(0);
    expect(pick(ok, st().categories.map((c) => (c.id === ok.category_id ? { ...c, active: false } : c)))).toBe(0);
  });
});

describe('totem', () => {
  const openKiosk = () => { st().login('4444'); render(<KioskScreen />); };

  it('com foto, a tela parada mostra prato, preço e o nome da loja; o toque começa o pedido', () => {
    withPhoto('101');
    openKiosk();
    expect(photos()).toEqual([url(byCode('101'))]);
    expect(screen.getByText(st().tenant.name)).toBeTruthy();
    expect(document.body.textContent).toContain(formatBRL(byCode('101').price));
    fireEvent.click(screen.getByText('Toque para pedir'));
    expect(screen.getByText('Onde você vai comer?')).toBeTruthy();
  });

  it('sem nenhuma foto continua a tela de antes', () => {
    openKiosk();
    expect(screen.getByText('Bem-vindo ao')).toBeTruthy();
    expect(photos()).toEqual([]);
  });

  it('a saída da equipe (5 toques na marca) continua na vitrine e não começa pedido', () => {
    withPhoto('101');
    openKiosk();
    for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole('button', { name: 'Logo' }));
    expect(screen.getByText('Fechar o modo totem')).toBeTruthy();
    expect(screen.queryByText('Onde você vai comer?')).toBeNull();
  });

  it('troca de prato sozinha e tira na hora o que esgotou', () => {
    vi.useFakeTimers();
    withPhoto('101', '102');
    openKiosk();
    expect(screen.getByText(byCode('101').name)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(6_100); });
    expect(screen.getByText(byCode('102').name)).toBeTruthy();
    edit('102', { available: false });
    expect(screen.getByText(byCode('101').name)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(screen.getByText(byCode('101').name)).toBeTruthy();
    edit('101', { available: false });
    expect(screen.getByText('Bem-vindo ao')).toBeTruthy();
  });

  it('internet lenta: a foto do prato anterior não fica na tela com o nome e o preço do próximo', () => {
    vi.useFakeTimers();
    withPhoto('101', '102');
    openKiosk();
    const before = document.querySelector('img[src*="/product-photos/"]');
    act(() => { vi.advanceTimersByTime(6_100); });
    expect(photos()).toEqual([url(byCode('102'))]);
    // Trocar só o src mantém a foto antiga até a nova carregar; por isso o elemento precisa ser outro.
    expect(document.querySelector('img[src*="/product-photos/"]')).not.toBe(before);
  });

  it('no cardápio, o prato com foto mostra a foto e os outros continuam com o ícone; a ficha e o pedido também mostram', () => {
    withPhoto('105');
    openKiosk();
    fireEvent.click(screen.getByText('Toque para pedir'));
    fireEvent.click(screen.getByRole('button', { name: /Comer aqui/i }));
    const card = (code: string) => screen.getAllByRole('button').find((b) => b.textContent?.startsWith(byCode(code).name))!;
    expect(card('105').querySelector('img')?.getAttribute('src')).toBe(url(byCode('105')));
    expect(card('101').querySelector('img')).toBeNull();
    expect(card('101').querySelector('svg')).not.toBeNull();
    fireEvent.click(card('105'));
    const sheet = screen.getByRole('dialog');
    expect(within(sheet).getByAltText(byCode('105').name).getAttribute('src')).toBe(url(byCode('105')));
    fireEvent.click(within(sheet).getByRole('button', { name: /^Adicionar ao pedido/ }));
    fireEvent.click(screen.getByRole('button', { name: /Ver meu pedido/ }));
    expect(screen.getByText('Seu pedido')).toBeTruthy();
    expect(photos()).toEqual([url(byCode('105'))]);
  });
});

describe('ficha do produto', () => {
  it('mostra a foto para o cliente e não para o garçom', () => {
    withPhoto('101');
    const p = byCode('101');
    render(<ProductSheet product={p} onClose={() => undefined} onConfirm={() => undefined} audience="customer" />);
    expect(photos()).toEqual([url(p)]);
    cleanup();
    render(<ProductSheet product={p} onClose={() => undefined} onConfirm={() => undefined} />);
    expect(photos()).toEqual([]);
  });
});

describe('cardápio do QR', () => {
  it('o prato com foto mostra a foto; sem foto, o ícone', () => {
    withPhoto('101');
    st().login('8888');
    render(<QrMenuScreen />);
    const row = (code: string) => screen.getAllByRole('button').find((b) => b.textContent?.startsWith(byCode(code).name))!;
    expect(row('101').querySelector('img')?.getAttribute('src')).toBe(url(byCode('101')));
    expect(row('102').querySelector('img')).toBeNull();
    expect(row('102').querySelector('svg')).not.toBeNull();
  });
});

describe('painel de TV', () => {
  it('a vitrine só fica quando todas as senhas cabem ao lado dela', () => {
    const hd = { width: 1280, height: 720 };
    const full = { width: 1920, height: 1080 };
    expect(boardHasRoomForShowcase(0, 0, hd)).toBe(true);
    expect(boardHasRoomForShowcase(3, 6, hd)).toBe(true);
    expect(boardHasRoomForShowcase(4, 4, hd)).toBe(false);
    expect(boardHasRoomForShowcase(3, 7, hd)).toBe(false);
    expect(boardHasRoomForShowcase(2, 4, { ...hd, height: 691 })).toBe(false);
    expect(boardHasRoomForShowcase(8, 8, full)).toBe(true);
    expect(boardHasRoomForShowcase(12, 12, full)).toBe(false);
    // Tela estreita (celular): nunca.
    expect(boardHasRoomForShowcase(0, 0, { width: 700, height: 1400 })).toBe(false);
  });

  /** Pedidos pagos do totem, com os itens na cozinha. */
  const queue = (n: number) => act(() => {
    st().login('4444');
    const p = st().products.find((x) => x.code === '301')!;
    for (let i = 0; i < n; i++) {
      const r = st().createPickupOrder({ lines: [{ product_id: p.id, half_product_ids: [], quantity: 1, modifiers: [], meat_doneness: null, quick_tags: [], free_notes: '' }], fulfillment: 'TAKEOUT', customerName: `C${i}` });
      if (!r.ok) throw new Error(r.error);
      const id = r.data.id;
      useTcheStore.setState((s) => ({
        orders: s.orders.map((o) => (o.id === id ? { ...o, status: 'CLOSED', paid_amount: o.total_amount, remaining_balance: 0, closed_at: new Date().toISOString() } : o)),
        orderItems: s.orderItems.map((x) => (x.order_id === id ? { ...x, status: 'PREPARING', is_paid: true, sent_to_kitchen_at: new Date().toISOString() } : x)),
      }));
    }
  });
  const senhas = () => [...document.querySelectorAll('section .text-5xl')].map((e) => e.textContent);

  it('fila pequena: foto ao lado das senhas; fila grande: a foto sai e nenhuma senha some', () => {
    withPhoto('101');
    queue(2);
    render(<OrderBoardScreen />);
    expect(photos()).toEqual([url(byCode('101'))]);
    expect(senhas()).toEqual(['001', '002']);
    queue(30);
    expect(photos()).toEqual([]);
    expect(senhas()).toHaveLength(32);
  });

  it('TV menor: decide de novo pelo tamanho da tela; sem foto no cadastro, nada muda', () => {
    withPhoto('101');
    queue(7);
    render(<OrderBoardScreen />);
    expect(photos()).toHaveLength(1);
    resize(960, 540);
    expect(photos()).toEqual([]);
    expect(senhas()).toHaveLength(7);
    cleanup();
    resize(1920, 1080);
    edit('101', { photo_path: null });
    render(<OrderBoardScreen />);
    expect(screen.queryByText('Peça hoje')).toBeNull();
    expect(senhas()).toHaveLength(7);
  });
});

// @vitest-environment jsdom
/** Foto do produto nas telas do cliente: totem, cardápio do QR e painel de TV. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { ProductPhoto } from '../components/ProductPhoto';
import { KioskScreen } from '../screens/KioskScreen';
import { QrMenuScreen } from '../screens/QrMenuScreen';
import { OrderBoardScreen } from '../screens/OrderBoardScreen';
import { ProductSheet } from '../components/ProductSheet';
import { boardHasRoomForShowcase, showcaseProducts } from '../lib/showcase';
import { photoOpens } from '../lib/productPhoto';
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
/** O jsdom não carrega imagem: a conferência da vitrine (new Image) responde por aqui. */
const broken = new Set<string>();
const silent = new Set<string>();
const asked: string[] = [];
/** Conferências ainda sem resposta. */
const pending = new Set<FakeImage>();
class FakeImage {
  onload?: (() => void) | null;
  onerror?: (() => void) | null;
  /** A marca animada usa decode(). */
  decode = () => Promise.resolve();
  set src(u: string) {
    pending.delete(this);
    if (!u.includes('/product-photos/') && !u.startsWith('blob:')) return;
    asked.push(u);
    pending.add(this);
    if (!silent.has(u)) queueMicrotask(() => this.answer(!broken.has(u)));
  }
  answer(ok: boolean) {
    pending.delete(this);
    (ok ? this.onload : this.onerror)?.();
  }
}
/** A foto que está na tela deixa de abrir (o navegador avisa no próprio <img>). */
const failOnScreen = () => fireEvent.error(document.querySelector('img[src*="/product-photos/"]')!);
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const resize = (width: number, height: number) => act(() => { window.innerWidth = width; window.innerHeight = height; window.dispatchEvent(new Event('resize')); });

beforeEach(() => {
  broken.clear();
  silent.clear();
  pending.clear();
  asked.length = 0;
  vi.stubGlobal('Image', FakeImage);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  st().resetDemo();
  useTcheStore.setState({ cloud: { url: CLOUD, anon_key: 'anon', email: 'loja@teste', access_token: 'jwt', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, tenant_id: st().tenant.id } });
  resize(1920, 1080);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** IndexedDB que não responde até `answer()`; daí em diante entrega o arquivo na hora. O link lido fica guardado no módulo: uma foto por teste. */
function stuckDisk() {
  const waiting: (() => void)[] = [];
  let stuck = true;
  let reads = 0;
  URL.createObjectURL = () => 'blob:local';
  URL.revokeObjectURL = () => undefined;
  const later = (f: () => void) => { if (stuck) waiting.push(f); else queueMicrotask(f); };
  const transaction = () => {
    const tx: { oncomplete?: () => void; objectStore?: unknown } = {};
    tx.objectStore = () => ({ get: () => { queueMicrotask(() => tx.oncomplete?.()); return { result: new Blob(['foto']) }; }, delete: () => { queueMicrotask(() => tx.oncomplete?.()); return {}; } });
    return tx;
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      reads++;
      const req: { result: unknown; onsuccess?: () => void } = { result: { transaction, close: () => undefined } };
      later(() => req.onsuccess?.());
      return req;
    },
  });
  return { ref: `idb:${crypto.randomUUID()}`, reads: () => reads, answer: () => { stuck = false; waiting.splice(0).forEach((f) => f()); } };
}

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
  const openKiosk = async () => { st().login('4444'); render(<KioskScreen />); await pass(50); };

  it('com foto, a tela parada mostra prato, preço e o nome da loja; o toque começa o pedido', async () => {
    withPhoto('101');
    await openKiosk();
    expect(photos()).toEqual([url(byCode('101'))]);
    expect(screen.getByText(st().tenant.name)).toBeTruthy();
    expect(document.body.textContent).toContain(formatBRL(byCode('101').price));
    fireEvent.click(screen.getByText('Toque para pedir'));
    expect(screen.getByText('Onde você vai comer?')).toBeTruthy();
  });

  it('sem nenhuma foto, ou com foto que não abre, continua a tela de antes', async () => {
    await openKiosk();
    expect(screen.getByText('Bem-vindo ao')).toBeTruthy();
    cleanup();
    withPhoto('101');
    broken.add(url(byCode('101')));
    await openKiosk();
    expect(asked).toEqual([url(byCode('101'))]);
    expect(screen.getByText('Bem-vindo ao')).toBeTruthy();
    expect(photos()).toEqual([]);
  });

  it('a saída da equipe (5 toques na marca) continua na vitrine e não começa pedido', async () => {
    withPhoto('101');
    await openKiosk();
    for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole('button', { name: 'Logo' }));
    expect(screen.getByText('Fechar o modo totem')).toBeTruthy();
    expect(screen.queryByText('Onde você vai comer?')).toBeNull();
  });

  it('GPT r2 P2-01: a foto única falha depois de entrar: volta a tela de antes, e a vitrine retorna quando ela abre', async () => {
    withPhoto('101');
    await openKiosk();
    expect(photos()).toHaveLength(1);
    broken.add(url(byCode('101')));
    failOnScreen();
    expect(screen.getByText('Bem-vindo ao')).toBeTruthy();
    expect(photos()).toEqual([]);
    // Continua fora do ar na tentativa seguinte, e só então volta.
    await pass(31_000);
    expect(asked).toHaveLength(2);
    expect(screen.getByText('Bem-vindo ao')).toBeTruthy();
    broken.clear();
    await pass(31_000);
    expect(photos()).toEqual([url(byCode('101'))]);
    expect(screen.queryByText('Bem-vindo ao')).toBeNull();
  });

  it('troca de prato sozinha e tira na hora o que esgotou', async () => {
    withPhoto('101', '102');
    await openKiosk();
    expect(screen.getByText(byCode('101').name)).toBeTruthy();
    await pass(6_100);
    expect(screen.getByText(byCode('102').name)).toBeTruthy();
    edit('102', { available: false });
    expect(photos()).toEqual([]);
    await pass(50);
    expect(photos()).toEqual([url(byCode('101'))]);
    await pass(20_000);
    expect(photos()).toEqual([url(byCode('101'))]);
    edit('101', { available: false });
    expect(screen.getByText('Bem-vindo ao')).toBeTruthy();
  });

  it('a foto do prato anterior não fica na tela com o nome e o preço do próximo', async () => {
    withPhoto('101', '102');
    await openKiosk();
    const before = document.querySelector('img[src*="/product-photos/"]');
    await pass(6_100);
    expect(photos()).toEqual([url(byCode('102'))]);
    // Trocar só o src mantém a foto antiga até a nova carregar; por isso o elemento precisa ser outro.
    expect(document.querySelector('img[src*="/product-photos/"]')).not.toBe(before);
  });

  it('no cardápio, o prato com foto mostra a foto e os outros continuam com o ícone; a ficha e o pedido também mostram', async () => {
    withPhoto('105');
    await openKiosk();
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

  const openBoard = async () => { render(<OrderBoardScreen />); await pass(50); };

  it('fila pequena: foto ao lado das senhas; fila grande: a foto sai e nenhuma senha some', async () => {
    withPhoto('101');
    queue(2);
    await openBoard();
    expect(photos()).toEqual([url(byCode('101'))]);
    expect(senhas()).toEqual(['001', '002']);
    queue(30);
    expect(photos()).toEqual([]);
    expect(senhas()).toHaveLength(32);
  });

  it('TV menor: decide de novo pelo tamanho da tela; sem foto no cadastro, nada muda', async () => {
    withPhoto('101');
    queue(7);
    await openBoard();
    expect(photos()).toHaveLength(1);
    resize(960, 540);
    expect(photos()).toEqual([]);
    expect(senhas()).toHaveLength(7);
    cleanup();
    resize(1920, 1080);
    edit('101', { photo_path: null });
    await openBoard();
    expect(screen.queryByText('Peça hoje')).toBeNull();
    expect(senhas()).toHaveLength(7);
  });

  it('GPT r1 P2-01: nenhuma foto abre: tela normal; a internet volta e a vitrine aparece', async () => {
    withPhoto('101', '102');
    broken.add(url(byCode('101'))).add(url(byCode('102')));
    queue(2);
    await openBoard();
    expect(screen.queryByText('Peça hoje')).toBeNull();
    expect(asked).toHaveLength(2);
    // Sem martelar a rede: tenta de novo em 30 s, ou quando a internet volta.
    await pass(20_000);
    expect(asked).toHaveLength(2);
    await pass(11_000);
    expect(asked).toHaveLength(4);
    broken.clear();
    act(() => { window.dispatchEvent(new Event('online')); });
    await pass(50);
    expect(photos()).toEqual([url(byCode('101'))]);
  });

  it('GPT r1 P2-01: arquivo do aparelho que sumiu não vira vitrine', async () => {
    edit('101', { photo_path: 'idb:0b8f1c52-6a1e-4c0a-9d3b-3f0f6a3c1d11' });
    await openBoard();
    expect(screen.queryByText('Peça hoje')).toBeNull();
    withPhoto('102');
    await pass(50);
    expect(photos()).toEqual([url(byCode('102'))]);
  });

  it('GPT r1 P2-01: a foto quebrada é pulada e a boa fica na tela', async () => {
    withPhoto('101', '102', '103');
    broken.add(url(byCode('102')));
    await openBoard();
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      expect(photos()).toHaveLength(1);
      seen.add(photos()[0]!);
      await pass(1_000);
    }
    expect([...seen]).toEqual([url(byCode('101')), url(byCode('103'))]);
  });

  it('rede que não responde: desiste da foto em 10 s e passa para a próxima', async () => {
    withPhoto('101', '102');
    silent.add(url(byCode('101')));
    await openBoard();
    await pass(9_000);
    expect(photos()).toEqual([]);
    await pass(1_500);
    expect(photos()).toEqual([url(byCode('102'))]);
  });

  it('trocou a foto do prato que está na tela: mostra a nova, e só depois que ela abre', async () => {
    withPhoto('101');
    await openBoard();
    const p = byCode('101');
    const nova = `${p.tenant_id}/${p.id}/1c9f2d63-7b2f-4d1b-8e4c-4a1a7b4d2e22.jpg`;
    edit('101', { photo_path: nova });
    expect(photos()).toEqual([]);
    await pass(50);
    expect(photos()).toEqual([`${CLOUD}/storage/v1/object/public/product-photos/${nova}`]);
  });

  it('preço que muda no cadastro (ou leitura da nuvem) não recomeça a contagem', async () => {
    withPhoto('101', '102');
    await openBoard();
    for (let i = 0; i < 9; i++) { await pass(1_000); edit('101', { price: 50 + i }); }
    expect(photos()).toEqual([url(byCode('102'))]);
  });

  /** Alturas na tela, que o jsdom não calcula: onde o painel começa e onde a última senha termina. */
  const layout = { top: 56, bottom: 0 };
  const fakeLayout = () => vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return { ...layout, bottom: this.hasAttribute('data-senha') ? layout.bottom : 1080, left: 0, right: 100, width: 100, height: 100, x: 0, y: layout.top, toJSON: () => ({}) };
  });

  it('GPT r1 P2-02: a conta diz que cabe, mas a senha medida passa da tela: a foto sai e não fica alternando', async () => {
    Object.assign(layout, { top: 56, bottom: 1200 });
    const spy = fakeLayout();
    withPhoto('101');
    queue(3);
    await openBoard();
    expect(photos()).toEqual([]);
    expect(senhas()).toHaveLength(3);
    const tries = asked.length;
    await pass(30_000);
    expect(asked).toHaveLength(tries);
    // A fila mudou: mede de novo.
    layout.bottom = 900;
    queue(1);
    await pass(50);
    expect(photos()).toHaveLength(1);
    // Mudou só a altura (letra, faixa de aviso): percebe no render seguinte, em até 1 s.
    layout.bottom = 1081;
    await pass(1_000);
    expect(photos()).toEqual([]);
    // Saiu a faixa de aviso de cima do painel: tenta de novo.
    Object.assign(layout, { top: 0, bottom: 1025 });
    await pass(1_000);
    await pass(50);
    expect(photos()).toHaveLength(1);
    // Senha mais larga que o quadro (letra ampliada).
    const wide = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(200);
    await pass(1_000);
    expect(photos()).toEqual([]);
    wide.mockRestore();
    spy.mockRestore();
  });

  it('GPT r2 P2-01: foto única falha na tela: painel normal sem repetir pedido; a internet que volta traz a vitrine', async () => {
    withPhoto('101');
    queue(2);
    await openBoard();
    failOnScreen();
    await pass(50);
    expect(screen.queryByText('Peça hoje')).toBeNull();
    expect(senhas()).toHaveLength(2);
    await pass(20_000);
    expect(asked).toHaveLength(1);
    act(() => { window.dispatchEvent(new Event('online')); });
    await pass(50);
    expect(photos()).toEqual([url(byCode('101'))]);
  });

  it('uma foto falha na tela: entra o próximo prato na hora; a contagem de falhas recomeça depois de um turno inteiro', async () => {
    withPhoto('101', '102');
    await openBoard();
    for (let volta = 0; volta < 3; volta++) {
      expect(photos()).toEqual([url(byCode('101'))]);
      failOnScreen();
      await pass(50);
      expect(photos()).toEqual([url(byCode('102'))]);
      await pass(8_100);
    }
  });

  it('todas falham na tela: não fica piscando de uma para outra, espera a próxima tentativa', async () => {
    withPhoto('101', '102');
    await openBoard();
    failOnScreen();
    await pass(50);
    failOnScreen();
    await pass(50);
    expect(photos()).toEqual([]);
    const tries = asked.length;
    await pass(29_000);
    expect(asked).toHaveLength(tries);
    expect(photos()).toEqual([]);
    await pass(1_500);
    expect(photos()).toHaveLength(1);
  });

  it('GPT r2 P3-01: esconder a vitrine no meio de uma conferência encerra o pedido; a resposta atrasada não conta', async () => {
    withPhoto('101');
    silent.add(url(byCode('101')));
    await openBoard();
    const [late] = pending;
    const { onload } = late!;
    expect(pending.size).toBe(1);
    resize(700, 1080);
    expect(pending.size).toBe(0);
    expect([late!.onload, late!.onerror]).toEqual([null, null]);
    onload!();
    await pass(50);
    expect(photos()).toEqual([]);
    // Mostra e esconde depressa: nunca há duas conferências ao mesmo tempo.
    for (let i = 0; i < 5; i++) {
      resize(1920, 1080);
      await pass(10);
      expect(pending.size).toBe(1);
      resize(700, 1080);
      expect(pending.size).toBe(0);
    }
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a vitrine que volta confere a foto de novo: pode ter saído do ar enquanto não havia lugar', async () => {
    withPhoto('101');
    await openBoard();
    expect(photos()).toHaveLength(1);
    resize(700, 1080);
    await pass(50);
    expect(photos()).toEqual([]);
    broken.add(url(byCode('101')));
    resize(1920, 1080);
    await pass(50);
    expect(asked).toHaveLength(2);
    expect(photos()).toEqual([]);
  });

  it('GPT r3 P2-01: o arquivo da foto do aparelho nunca responde: em 10 s entra o próximo prato, e a resposta atrasada não muda a tela', async () => {
    const disk = stuckDisk();
    edit('101', { photo_path: disk.ref });
    withPhoto('102');
    await openBoard();
    await pass(9_000);
    expect(photos()).toEqual([]);
    await pass(1_500);
    expect(photos()).toEqual([url(byCode('102'))]);
    disk.answer();
    await pass(50);
    expect(photos()).toEqual([url(byCode('102'))]);
    expect(asked).toEqual([url(byCode('102'))]);
    // O arquivo respondeu: na vez dele, o prato entra.
    await pass(8_100);
    expect(document.querySelector('img[src="blob:local"]')).toBeTruthy();
  });

  it('GPT r3 P2-01: só a foto presa: a tela fica como era e a próxima tentativa sai em 30 s', async () => {
    const disk = stuckDisk();
    edit('101', { photo_path: disk.ref });
    await openBoard();
    await pass(10_100);
    expect(disk.reads()).toBe(1);
    disk.answer();
    await pass(28_000);
    expect(document.querySelector('img[src="blob:local"]')).toBeNull();
    await pass(2_500);
    expect(document.querySelector('img[src="blob:local"]')).toBeTruthy();
  });

  it('GPT r1 P3-01: com a vitrine escondida pela fila, não troca de prato nem busca foto', async () => {
    withPhoto('101', '102');
    queue(32);
    await openBoard();
    await pass(60_000);
    expect(asked).toEqual([]);
    expect(photos()).toEqual([]);
  });
});

describe('ProductPhoto avisa quando a foto não abre', () => {
  const show = (photo: string | null, onFail: () => void) => render(<ProductPhoto photo={photo} fallback={<i>ícone</i>} onFail={onFail} />);

  it('avisa uma vez no erro do <img> e no arquivo que sumiu do aparelho; produto sem foto não é falha', async () => {
    const onFail = vi.fn();
    show(path(byCode('101')), onFail);
    expect(onFail).not.toHaveBeenCalled();
    failOnScreen();
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(screen.getByText('ícone')).toBeTruthy();
    cleanup();
    show('idb:0b8f1c52-6a1e-4c0a-9d3b-3f0f6a3c1d11', onFail);
    expect(onFail).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(onFail).toHaveBeenCalledTimes(2));
    cleanup();
    show(null, onFail);
    await pass(50);
    expect(onFail).toHaveBeenCalledTimes(2);
  });
});

describe('photoOpens (conferência antes de a foto entrar na vitrine)', () => {
  it('arquivo que sumiu do aparelho não abre; cancelada durante a leitura do arquivo, nem chega a pedir a imagem', async () => {
    const timers = vi.getTimerCount();
    expect(await photoOpens('idb:0b8f1c52-6a1e-4c0a-9d3b-3f0f6a3c1d11', null)).toBe(false);
    expect(await photoOpens(path(byCode('101')), CLOUD)).toBe(true);
    expect(asked).toHaveLength(1);
    const stop = new AbortController();
    stop.abort();
    expect(await photoOpens(path(byCode('101')), CLOUD, stop.signal)).toBe(false);
    expect(asked).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(timers);
  });

  it('GPT r3 P2-01: leitura do arquivo que não responde: desiste em 10 s, ou na hora se for cancelada', async () => {
    const disk = stuckDisk();
    await pass(10_000); // os relógios da própria loja vencem antes
    const timers = vi.getTimerCount();
    const answers: string[] = [];
    void photoOpens(disk.ref, null).then((ok) => answers.push(`limite ${ok}`));
    const stop = new AbortController();
    void photoOpens(disk.ref, null, stop.signal).then((ok) => answers.push(`cancelada ${ok}`));
    await pass(5_000);
    expect(answers).toEqual([]);
    stop.abort();
    await pass(0);
    expect(answers).toEqual(['cancelada false']);
    expect(vi.getTimerCount()).toBe(timers + 1);
    await pass(5_000);
    expect(answers).toEqual(['cancelada false', 'limite false']);
    expect(vi.getTimerCount()).toBe(timers);
    // Resposta atrasada: não abre imagem nenhuma, e a tentativa seguinte já encontra o link.
    const opened = vi.spyOn(FakeImage.prototype, 'answer');
    disk.answer();
    await pass(50);
    expect(opened).not.toHaveBeenCalled();
    expect(await photoOpens(disk.ref, null)).toBe(true);
    expect(disk.reads()).toBe(2);
  });

  it('GPT r3 P2-01: os 10 s contam a leitura do arquivo e a imagem juntas; erro ao montar o link não espera', async () => {
    const disk = stuckDisk();
    silent.add('blob:local');
    let answer: boolean | undefined;
    void photoOpens(disk.ref, null).then((ok) => { answer = ok; });
    await pass(6_000);
    disk.answer();
    await pass(3_900);
    expect([asked, answer]).toEqual([['blob:local'], undefined]);
    await pass(200);
    expect(answer).toBe(false);
    expect(pending.size).toBe(0);
    const other = stuckDisk();
    other.answer();
    URL.createObjectURL = () => { throw new Error('sem memória'); };
    expect(await photoOpens(other.ref, null)).toBe(false);
  });
});

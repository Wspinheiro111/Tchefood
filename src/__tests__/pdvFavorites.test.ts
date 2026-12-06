import { describe, expect, it } from 'vitest';
import { favoriteShortcutIndex, PDV_FAVORITES_MAX, tileColor, topSellingProducts } from '../lib/pdvFavorites';
import type { Product } from '../types';

const p = (id: string, name: string, extra: Partial<Product> = {}) => ({ id, name, available: true, ...extra }) as Product;
const NOW = new Date('2026-12-05T20:00:00Z');
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
type Over = { status?: string; is_paid?: boolean; order_id?: string; quantity?: number };
const item = (product_id: string, quantity: number, created_at: string, o: Over = {}) =>
  ({ order_id: 'o1', product_id, quantity, created_at, status: 'DELIVERED', is_paid: true, ...o }) as never;
const orders = [
  { id: 'o1', status: 'CLOSED' },
  { id: 'open', status: 'OPEN' },
  { id: 'paying', status: 'PAYING' },
  { id: 'canceled', status: 'CANCELED' },
] as never;
const menu = [p('a', 'Smash'), p('b', 'Batata'), p('c', 'Coca'), p('d', 'Brownie', { available: false })];
const top = (items: unknown[], list = menu, o: unknown = orders) => topSellingProducts(items as never, o as never, list, NOW).map((x) => x.id);

describe('mais vendidos do PDV', () => {
  it('ordena por quantidade vendida e desempata por nome', () => {
    expect(top([item('a', 2, ago(1000)), item('b', 5, ago(DAY)), item('c', 2, ago(2 * DAY))])).toEqual(['b', 'c', 'a']);
  });

  it('soma as vendas do mesmo produto', () => {
    expect(top([item('a', 2, ago(1000)), item('a', 2, ago(2000)), item('b', 3, ago(1000))])).toEqual(['a', 'b']);
  });

  it('ignora item cancelado, produto em falta e produto que não está no cardápio', () => {
    const items = [item('a', 9, ago(1000), { status: 'CANCELED' }), item('d', 9, ago(1000)), item('zzz', 9, ago(1000)), item('c', 1, ago(1000))];
    expect(top(items)).toEqual(['c']);
  });

  it('só conta venda paga: conta cancelada, conta que sumiu e item sem pagamento ficam de fora', () => {
    const items = [
      item('a', 9, ago(1000), { order_id: 'canceled' }),
      item('a', 9, ago(1000), { order_id: 'sumiu' }),
      item('a', 9, ago(1000), { order_id: 'open', is_paid: false }),
      item('a', 9, ago(1000), { order_id: 'paying', is_paid: false }),
      item('c', 1, ago(1000)),
    ];
    expect(top(items)).toEqual(['c']);
  });

  it('item pago de conta aberta conta; item sem pagamento de conta encerrada (desconto de 100% ou baixa) não conta', () => {
    expect(top([item('a', 3, ago(1000), { order_id: 'open', is_paid: true }), item('b', 2, ago(1000), { is_paid: false })])).toEqual(['a']);
  });

  it('janela de 14 dias: o limite exato entra, um milissegundo antes sai', () => {
    expect(top([item('a', 1, ago(14 * DAY))])).toEqual(['a']);
    expect(top([item('a', 1, ago(14 * DAY + 1))])).toEqual([]);
  });

  it('data no futuro ou inválida não entra no ranking (relógio de outro aparelho)', () => {
    const items = [item('a', 100, new Date(NOW.getTime() + DAY).toISOString()), item('a', 100, 'não é data'), item('a', 100, ''), item('b', 1, ago(1000))];
    expect(top(items)).toEqual(['b']);
    expect(top([item('a', 1, NOW.toISOString())])).toEqual(['a']);
  });

  it('quantidade zero, negativa ou inválida não conta', () => {
    expect(top([item('a', 0, ago(1000)), item('a', -3, ago(1000)), item('a', Number.NaN, ago(1000))])).toEqual([]);
  });

  it('sem histórico não mostra nada e respeita o limite', () => {
    expect(top([])).toEqual([]);
    const many = Array.from({ length: 9 }, (_, i) => p(`p${i}`, `P${i}`));
    const items = many.map((m, i) => item(m.id, i + 1, ago(1000)));
    expect(top(items, many)).toHaveLength(PDV_FAVORITES_MAX);
    expect(top(items, many)[0]).toBe('p8');
  });

  it('cor do cartão gira entre as cores da marca', () => {
    expect(tileColor(0)).toBe('bg-brasa');
    expect(tileColor(6)).toBe('bg-brasa');
    expect(tileColor(-1)).toBe('bg-brasa');
  });
});

describe('atalho Alt+1 a Alt+6', () => {
  const ev = (o: Record<string, unknown>) => ({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, key: '1', code: 'Digit1', ...o }) as never;

  it('aceita Alt+1 até Alt+6, pela tecla física ou pelo caractere', () => {
    for (let n = 1; n <= 6; n++) {
      expect(favoriteShortcutIndex(ev({ key: String(n), code: `Digit${n}` }))).toBe(n - 1);
      expect(favoriteShortcutIndex(ev({ key: String(n), code: `Numpad${n}` }))).toBe(n - 1);
    }
    expect(favoriteShortcutIndex(ev({ key: '¡', code: 'Digit1' }))).toBe(0);
    expect(favoriteShortcutIndex(ev({ key: '3', code: '' }))).toBe(2);
  });

  it('teclado numérico: só com Num Lock ligado; desligado a tecla é End, seta, PageDown ou Clear', () => {
    expect(favoriteShortcutIndex(ev({ key: '1', code: 'Numpad1' }))).toBe(0);
    expect(favoriteShortcutIndex(ev({ key: '6', code: 'Numpad6' }))).toBe(5);
    const nav: [string, string][] = [['End', 'Numpad1'], ['ArrowDown', 'Numpad2'], ['PageDown', 'Numpad3'], ['ArrowLeft', 'Numpad4'], ['Clear', 'Numpad5'], ['ArrowRight', 'Numpad6']];
    for (const [k, c] of nav) expect(favoriteShortcutIndex(ev({ key: k, code: c }))).toBeNull();
    // o dígito de outra tecla do numérico não vale para esta
    expect(favoriteShortcutIndex(ev({ key: '2', code: 'Numpad1' }))).toBeNull();
    expect(favoriteShortcutIndex(ev({ key: 'Unidentified', code: 'Numpad1' }))).toBeNull();
  });

  it('recusa sem Alt, com outro modificador, AltGr ou outra tecla', () => {
    expect(favoriteShortcutIndex(ev({ altKey: false }))).toBeNull();
    expect(favoriteShortcutIndex(ev({ ctrlKey: true }))).toBeNull();
    expect(favoriteShortcutIndex(ev({ metaKey: true }))).toBeNull();
    expect(favoriteShortcutIndex(ev({ shiftKey: true, key: '!' }))).toBeNull();
    expect(favoriteShortcutIndex(ev({ getModifierState: (k: string) => k === 'AltGraph' }))).toBeNull();
    expect(favoriteShortcutIndex(ev({ key: '7', code: 'Digit7' }))).toBeNull();
    expect(favoriteShortcutIndex(ev({ key: '0', code: 'Digit0' }))).toBeNull();
    expect(favoriteShortcutIndex(ev({ key: 'a', code: 'KeyA' }))).toBeNull();
  });
});

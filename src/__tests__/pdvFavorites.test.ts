import { describe, expect, it } from 'vitest';
import { PDV_FAVORITES_MAX, tileColor, topSellingProducts } from '../lib/pdvFavorites';
import type { Product } from '../types';

const p = (id: string, name: string, extra: Partial<Product> = {}) => ({ id, name, available: true, ...extra }) as Product;
const item = (product_id: string, quantity: number, created_at: string, status = 'DELIVERED') => ({ product_id, quantity, created_at, status }) as never;
const now = new Date('2026-12-05T20:00:00Z');
const menu = [p('a', 'Smash'), p('b', 'Batata'), p('c', 'Coca'), p('d', 'Brownie', { available: false })];

describe('mais vendidos do PDV', () => {
  it('ordena por quantidade vendida e desempata por nome', () => {
    const items = [item('a', 2, '2026-12-05T10:00:00Z'), item('b', 5, '2026-12-04T10:00:00Z'), item('c', 2, '2026-12-03T10:00:00Z')];
    expect(topSellingProducts(items, menu, now).map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });

  it('ignora item cancelado, venda antiga e produto em falta', () => {
    const items = [item('a', 9, '2026-12-05T10:00:00Z', 'CANCELED'), item('b', 9, '2026-11-01T10:00:00Z'), item('d', 9, '2026-12-05T10:00:00Z'), item('c', 1, '2026-12-05T10:00:00Z')];
    expect(topSellingProducts(items, menu, now).map((x) => x.id)).toEqual(['c']);
  });

  it('sem histórico não mostra nada e respeita o limite', () => {
    expect(topSellingProducts([], menu, now)).toEqual([]);
    const many = Array.from({ length: 9 }, (_, i) => p(`p${i}`, `P${i}`));
    const items = many.map((m, i) => item(m.id, i + 1, '2026-12-05T10:00:00Z'));
    expect(topSellingProducts(items, many, now)).toHaveLength(PDV_FAVORITES_MAX);
  });

  it('cor do cartão gira entre as cores da marca', () => {
    expect(tileColor(0)).toBe('bg-brasa');
    expect(tileColor(6)).toBe('bg-brasa');
    expect(tileColor(-1)).toBe('bg-brasa');
  });
});

/**
 * Mais vendidos do PDV: os produtos que mais saíram nos últimos dias neste aparelho, para virarem
 * botões de um toque (ou Alt+1 a Alt+6) na tela de lançar. Só lê os itens já lançados; não grava nada.
 */
import type { OrderItem, Product } from '../types';

export const PDV_FAVORITES_MAX = 6;
export const PDV_FAVORITES_DAYS = 14;

export function topSellingProducts(
  items: readonly Pick<OrderItem, 'product_id' | 'quantity' | 'status' | 'created_at'>[],
  sellable: readonly Product[],
  now: Date = new Date(),
  limit = PDV_FAVORITES_MAX,
  days = PDV_FAVORITES_DAYS,
): Product[] {
  const since = now.getTime() - days * 86_400_000;
  const byId = new Map(sellable.filter((p) => p.available).map((p) => [p.id, p]));
  const qty = new Map<string, number>();
  for (const i of items) {
    if (i.status === 'CANCELED' || !byId.has(i.product_id)) continue;
    if (new Date(i.created_at).getTime() < since) continue;
    qty.set(i.product_id, (qty.get(i.product_id) ?? 0) + i.quantity);
  }
  return [...qty.entries()]
    .sort((a, b) => b[1] - a[1] || byId.get(a[0])!.name.localeCompare(byId.get(b[0])!.name, 'pt-BR'))
    .slice(0, limit)
    .map(([id]) => byId.get(id)!);
}

/** Cor de fundo do cartão do produto (sem foto cadastrada): uma por categoria, na ordem do cardápio. */
export const PDV_TILE_COLORS = ['bg-brasa', 'bg-stone', 'bg-sky-700', 'bg-amber-600', 'bg-violet-700', 'bg-rose-800'] as const;
export const tileColor = (index: number): string => PDV_TILE_COLORS[Math.max(0, index) % PDV_TILE_COLORS.length]!;

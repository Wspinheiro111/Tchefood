/**
 * Mais vendidos do PDV: os produtos que mais saíram nos últimos dias, para virarem botões de um
 * toque (ou Alt+1 a Alt+6) na tela de lançar. Só lê os itens que o aparelho tem (inclui o que desce
 * dos outros aparelhos da loja); não grava nada.
 *
 * Conta só venda paga: item não cancelado e já pago (`is_paid`), de conta que existe e não foi cancelada.
 * Item sem pagamento (conta aberta, ou conta encerrada com 100% de desconto ou baixa de estorno) e item
 * de conta que sumiu não entram. A data é a do lançamento do item (`created_at`): o item não guarda a data
 * do pagamento, e a janela de 14 dias serve só para ordenar os atalhos, não para o dinheiro.
 */
import type { Order, OrderItem, Product } from '../types';

export const PDV_FAVORITES_MAX = 6;
export const PDV_FAVORITES_DAYS = 14;
const DAY_MS = 86_400_000;

type RankItem = Pick<OrderItem, 'order_id' | 'product_id' | 'quantity' | 'status' | 'created_at' | 'is_paid'>;
type RankOrder = Pick<Order, 'id' | 'status'>;

export function topSellingProducts(
  items: readonly RankItem[],
  orders: readonly RankOrder[],
  sellable: readonly Product[],
  now: Date = new Date(),
  limit = PDV_FAVORITES_MAX,
  days = PDV_FAVORITES_DAYS,
): Product[] {
  const nowMs = now.getTime();
  const since = nowMs - days * DAY_MS;
  const byId = new Map(sellable.filter((p) => p.available).map((p) => [p.id, p]));
  const orderStatus = new Map(orders.map((o) => [o.id, o.status]));
  const qty = new Map<string, number>();
  for (const i of items) {
    if (i.status === 'CANCELED' || !byId.has(i.product_id)) continue;
    const st = orderStatus.get(i.order_id);
    if (!st || st === 'CANCELED') continue;
    if (!i.is_paid) continue;
    if (!Number.isFinite(i.quantity) || i.quantity <= 0) continue;
    // Data inválida ou no futuro (relógio de outro aparelho adiantado) não conta; a janela é [since, agora].
    const at = new Date(i.created_at).getTime();
    if (!Number.isFinite(at) || at < since || at > nowMs) continue;
    qty.set(i.product_id, (qty.get(i.product_id) ?? 0) + i.quantity);
  }
  return [...qty.entries()]
    .sort((a, b) => b[1] - a[1] || byId.get(a[0])!.name.localeCompare(byId.get(b[0])!.name, 'pt-BR'))
    .slice(0, limit)
    .map(([id]) => byId.get(id)!);
}

/**
 * Qual favorito (0 a 5) o teclado pediu: só Alt+1 a Alt+6, sem Ctrl, Meta, Shift nem AltGr.
 * Lê a tecla física (Digit1 ou Numpad1) quando existe, porque o Alt muda o caractere em alguns teclados.
 */
export function favoriteShortcutIndex(e: Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'key' | 'code'> & { getModifierState?: (k: string) => boolean }): number | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.getModifierState?.('AltGraph')) return null;
  // Fileira de cima: a tecla física basta (o Alt muda o caractere em alguns teclados). Teclado numérico: só
  // com Num Lock ligado (key = o dígito); desligado, a mesma tecla vira End, setas, PageDown ou Clear.
  const row = /^Digit([1-6])$/.exec(e.code ?? '')?.[1];
  const pad = /^Numpad([1-6])$/.exec(e.code ?? '')?.[1];
  const digit = row ?? (pad ? (e.key === pad ? pad : null) : /^[1-6]$/.test(e.key) ? e.key : null);
  return digit ? Number(digit) - 1 : null;
}

/** Cor de fundo do cartão do produto (sem foto cadastrada): uma por categoria, na ordem do cardápio. */
export const PDV_TILE_COLORS = ['bg-brasa', 'bg-stone', 'bg-sky-700', 'bg-amber-600', 'bg-violet-700', 'bg-rose-800'] as const;
export const tileColor = (index: number): string => PDV_TILE_COLORS[Math.max(0, index) % PDV_TILE_COLORS.length]!;

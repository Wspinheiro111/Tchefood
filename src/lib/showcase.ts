/** Vitrine para o cliente (totem parado e painel de TV): os pratos com foto, um de cada vez. */
import { useEffect, useMemo, useState } from 'react';
import { useTcheStore } from '../store/useTcheStore';
import type { Category, Product } from '../types';
import { isLocalPhoto, knownPhotoUrl } from './productPhoto';

/**
 * Só o que o cliente consegue pedir agora: no cardápio, não esgotado, fora da balança, e com foto que este aparelho
 * consegue mostrar (a que está só na nuvem precisa da loja conectada).
 */
export function showcaseProducts(products: readonly Product[], categories: readonly Category[], cloudUrl: string | null): Product[] {
  const open = new Set(categories.filter((c) => c.active).map((c) => c.id));
  return products.filter((p) => (isLocalPhoto(p.photo_path) || knownPhotoUrl(p.photo_path, cloudUrl)) && p.active && p.available && !p.sold_by_weight && open.has(p.category_id));
}

/** O prato da vez, trocado a cada `everyMs`. Sem nenhum prato com foto: undefined (a tela fica como era). */
export function useShowcase(everyMs: number): Product | undefined {
  const products = useTcheStore((s) => s.products);
  const categories = useTcheStore((s) => s.categories);
  const cloudUrl = useTcheStore((s) => s.cloud?.url ?? null);
  const list = useMemo(() => showcaseProducts(products, categories, cloudUrl), [products, categories, cloudUrl]);
  const [turn, setTurn] = useState(0);
  const rotating = list.length > 1;
  useEffect(() => {
    if (!rotating) return;
    const t = window.setInterval(() => setTurn((n) => n + 1), everyMs);
    return () => window.clearInterval(t);
  }, [rotating, everyMs]);
  return list.length ? list[turn % list.length] : undefined;
}

/**
 * Alturas do painel com a vitrine, em px, medidas no navegador: barra do sistema, topo e os dois títulos; linha de
 * senhas prontas (com a etiqueta do entregador, a mais alta) e linha em preparo.
 */
const BOARD_FIXED_PX = 360;
const READY_ROW_PX = 132;
const PREPARING_ROW_PX = 100;

/**
 * Painel de TV: a vitrine só ocupa metade da tela enquanto todas as senhas cabem na outra metade. A senha é a
 * função da tela: com fila grande, a foto sai e as senhas voltam a usar a largura inteira.
 */
export function boardHasRoomForShowcase(ready: number, preparing: number, view: { width: number; height: number }): boolean {
  if (view.width < 768) return false;
  const perRow = view.width >= 1024 ? 3 : 2; // as mesmas colunas da tela (grid-cols-2 lg:grid-cols-3)
  const queue = Math.ceil(ready / perRow) * READY_ROW_PX + Math.ceil(preparing / perRow) * PREPARING_ROW_PX;
  return BOARD_FIXED_PX + queue <= view.height;
}

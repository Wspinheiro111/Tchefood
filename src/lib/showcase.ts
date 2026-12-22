/** Vitrine para o cliente (totem parado e painel de TV): os pratos com foto, um de cada vez. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTcheStore } from '../store/useTcheStore';
import type { Category, Product } from '../types';
import { isLocalPhoto, knownPhotoUrl, photoOpens } from './productPhoto';

/**
 * Só o que o cliente consegue pedir agora: no cardápio, não esgotado, fora da balança, e com foto que este aparelho
 * consegue mostrar (a que está só na nuvem precisa da loja conectada).
 */
export function showcaseProducts(products: readonly Product[], categories: readonly Category[], cloudUrl: string | null): Product[] {
  const open = new Set(categories.filter((c) => c.active).map((c) => c.id));
  return products.filter((p) => (isLocalPhoto(p.photo_path) || knownPhotoUrl(p.photo_path, cloudUrl)) && p.active && p.available && !p.sold_by_weight && open.has(p.category_id));
}

/** Nenhuma foto abriu: tenta tudo de novo depois deste tempo (ou assim que a internet volta). */
const RETRY_MS = 30_000;

interface Turn {
  /** Último prato tentado: o próximo é o seguinte da lista. */
  at?: string;
  /** Na tela: este prato, com esta foto, que já abriu. */
  shown?: { id: string; photo: string };
  /** Fotos da rodada em que nenhuma abriu. */
  failed?: string;
  /** Pratos seguidos que abriram na conferência e falharam já na tela. */
  misses?: number;
}

/**
 * O prato da vez, trocado a cada `everyMs`. Só entra depois que a foto abriu; sem nenhuma que abra, undefined (a tela
 * fica como era). `visible` false (vitrine sem lugar na tela): não troca nem busca foto, e ao voltar confere de novo.
 * `onPhotoFail`: a foto que está na tela deixou de abrir. O prato sai na hora e entra o próximo; se todos falharem
 * assim, a tela fica como era até a próxima tentativa, sem piscar de um para o outro.
 */
export function useShowcase(everyMs: number, visible = true): { product: Product | undefined; onPhotoFail: () => void } {
  const products = useTcheStore((s) => s.products);
  const categories = useTcheStore((s) => s.categories);
  const cloudUrl = useTcheStore((s) => s.cloud?.url ?? null);
  const list = useMemo(() => showcaseProducts(products, categories, cloudUrl), [products, categories, cloudUrl]);
  const photos = list.map((p) => p.photo_path).join();
  const [turn, setTurn] = useState<Turn>({});
  // Esgotou, saiu do cardápio ou trocou de foto: sai da tela na hora.
  const current = visible ? list.find((p) => p.id === turn.shown?.id && p.photo_path === turn.shown?.photo) : undefined;
  const wait = current ? everyMs : turn.failed === photos ? RETRY_MS : 0;
  const active = visible && list.length > (current ? 1 : 0);

  useEffect(() => {
    if (!visible) setTurn((t) => (t.shown || t.failed ? { at: t.at } : t));
  }, [visible]);

  const size = list.length;
  const onPhotoFail = useCallback(() => setTurn((t) => {
    if (!t.shown) return t;
    const misses = (t.misses ?? 0) + 1;
    return misses < size ? { at: t.at, misses } : { at: t.at, failed: photos };
  }), [size, photos]);

  useEffect(() => {
    if (!active) return;
    const stop = new AbortController();
    const pick = async () => {
      const from = list.findIndex((p) => p.id === turn.at);
      // Com um prato na tela, tenta só o seguinte: se não abrir, o de agora fica mais uma vez e a fila anda.
      const tries = current ? 1 : list.length;
      for (let i = 1; i <= tries; i++) {
        const { id, photo_path: photo } = list[(from + i) % list.length]!;
        const opened = await photoOpens(photo!, cloudUrl, stop.signal);
        if (stop.signal.aborted) return;
        // O de agora ficou o turno inteiro: a contagem de falhas na tela recomeça.
        const misses = current ? 0 : turn.misses;
        if (opened) return setTurn({ at: id, shown: { id, photo: photo! }, misses });
        if (current) return setTurn({ ...turn, at: id, misses });
      }
      setTurn({ at: turn.at, failed: photos });
    };
    const timer = window.setTimeout(() => void pick(), wait);
    const onOnline = () => { if (!current) setTurn({ at: turn.at }); };
    window.addEventListener('online', onOnline);
    return () => {
      stop.abort();
      window.clearTimeout(timer);
      window.removeEventListener('online', onOnline);
    };
    // `photos` no lugar de `list`: preço ou outro dado que muda no cadastro não recomeça a contagem.
  }, [turn, photos, wait, active, cloudUrl]);

  return { product: current, onPhotoFail };
}

/**
 * Alturas do painel com a vitrine, em px, medidas no navegador com a letra normal: barra do sistema, topo e os dois
 * títulos; linha de senhas prontas (com a etiqueta do entregador) e linha em preparo.
 */
const BOARD_FIXED_PX = 360;
const READY_ROW_PX = 132;
const PREPARING_ROW_PX = 100;

/**
 * Painel de TV: a vitrine só ocupa metade da tela enquanto todas as senhas cabem na outra metade. A senha é a
 * função da tela: com fila grande, a foto sai e as senhas voltam a usar a largura inteira. Esta conta só evita montar a
 * vitrine à toa quando é claro que não cabe; quem decide é a medida das senhas na tela (OrderBoardScreen).
 */
export function boardHasRoomForShowcase(ready: number, preparing: number, view: { width: number; height: number }): boolean {
  if (view.width < 768) return false;
  const perRow = view.width >= 1024 ? 3 : 2; // as mesmas colunas da tela (grid-cols-2 lg:grid-cols-3)
  const queue = Math.ceil(ready / perRow) * READY_ROW_PX + Math.ceil(preparing / perRow) * PREPARING_ROW_PX;
  return BOARD_FIXED_PX + queue <= view.height;
}

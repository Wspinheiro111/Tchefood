/** Foto do prato no quadro todo, com nome e preço por cima, para ler de longe (totem parado e painel de TV). */
import type { ReactNode } from 'react';
import type { Product } from '../types';
import { useTcheStore } from '../store/useTcheStore';
import { formatBRL } from '../lib/money';
import { useSalePrice } from '../lib/useSalePrice';
import { CategoryIcon } from '../screens/OrderScreen';
import { ProductPhoto } from './ProductPhoto';

/** Tela deitada: a foto cobre o quadro. Totem em pé: cobrir ampliaria demais a foto (1000 px), então ela fica no meio, quase quadrada. */
const FRAME = 'absolute inset-0 h-full w-full portrait:bottom-auto portrait:top-[15%] portrait:aspect-[6/7] portrait:h-auto';

export function ProductShowcase({ product, onPhotoFail, className = '', top, children }: { product: Product; onPhotoFail: () => void; className?: string; top?: ReactNode; children?: ReactNode }) {
  const priceOf = useSalePrice();
  const icon = useTcheStore((s) => s.categories.find((c) => c.id === product.category_id)?.icon_name ?? null);
  return (
    <div className={`relative flex flex-col justify-between overflow-hidden bg-neutral-950 text-white ${className}`}>
      {/* A key troca o <img> junto com a foto: no mesmo <img>, o navegador deixa a anterior na tela até a nova chegar. */}
      <ProductPhoto
        key={product.photo_path}
        photo={product.photo_path}
        onFail={onPhotoFail}
        className={FRAME}
        fallback={<span className={`${FRAME} grid place-items-center bg-brasa text-white/30`}><CategoryIcon name={icon} className="h-40 w-40" /></span>}
      />
      {/* Escurece em cima e embaixo: o texto continua legível sobre foto clara. */}
      <div className={`${FRAME} bg-gradient-to-t from-neutral-950 via-neutral-950/20 to-neutral-950/70 portrait:via-transparent portrait:to-neutral-950`} />
      <div className="relative p-8">{top}</div>
      <div className="relative p-8">
        <div className="text-2xl font-semibold text-ouro">Peça hoje</div>
        <div className="flex flex-wrap items-end justify-between gap-x-6">
          <div className="text-5xl font-bold leading-tight">{product.name}</div>
          <div className="text-5xl font-bold leading-tight tabular-nums">{formatBRL(priceOf(product))}</div>
        </div>
        {product.description && <p className="mt-1 line-clamp-2 text-xl text-white/85">{product.description}</p>}
        {children}
      </div>
    </div>
  );
}

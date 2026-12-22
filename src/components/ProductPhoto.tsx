/** Foto do produto. Sem foto, com o arquivo sumido ou sem internet (ou nuvem) para abrir, mostra o `fallback`. */
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { isLocalPhoto, knownPhotoUrl, resolvePhotoUrl } from '../lib/productPhoto';
import { useTcheStore } from '../store/useTcheStore';

/** Link para o <img>: a foto só deste aparelho (idb:…) precisa ser lida antes. undefined: lendo, ou sem foto; null: o arquivo sumiu. */
function usePhotoSrc(photo: string | null | undefined): string | null | undefined {
  const [resolved, setResolved] = useState<{ photo: string; src: string | null } | null>(null);
  // O endereço da nuvem é o da sessão da loja, nunca o do cadastro.
  const known = knownPhotoUrl(photo, useTcheStore((s) => s.cloud?.url ?? null));
  useEffect(() => {
    if (!isLocalPhoto(photo) || known) return;
    let live = true;
    void resolvePhotoUrl(photo).then((src) => { if (live) setResolved({ photo, src }); });
    return () => { live = false; };
  }, [photo, known]);
  return known ?? (resolved && resolved.photo === photo ? resolved.src : undefined);
}

interface ProductPhotoProps {
  photo: string | null | undefined;
  fallback: ReactNode;
  /** Tamanho do quadro. A foto preenche o quadro e corta as bordas. */
  className?: string;
  /** Vazio quando o nome do produto já está ao lado. */
  alt?: string;
  /** A foto que existe no cadastro não abriu aqui (antes de o `fallback` ser pintado). */
  onFail?: () => void;
}

export function ProductPhoto({ photo, fallback, className = '', alt = '', onFail }: ProductPhotoProps) {
  const src = usePhotoSrc(photo);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!failed) return;
    const retry = () => setFailed(null);
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [failed]);
  const lost = src === null || (!!src && failed === src);
  useLayoutEffect(() => { if (lost) onFail?.(); }, [lost, onFail]);
  if (!src || lost) return <>{fallback}</>;
  return <img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} onError={() => setFailed(src)} className={`block object-cover ${className}`} />;
}

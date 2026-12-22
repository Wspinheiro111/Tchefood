/** Foto do produto. Sem foto, com o arquivo sumido ou sem internet (ou nuvem) para abrir, mostra o `fallback`. */
import { useEffect, useState, type ReactNode } from 'react';
import { isLocalPhoto, knownPhotoUrl, resolvePhotoUrl } from '../lib/productPhoto';
import { useTcheStore } from '../store/useTcheStore';

/** Link para o <img>: a foto só deste aparelho (idb:…) precisa ser lida antes. */
function usePhotoSrc(photo: string | null | undefined): string | null {
  const [resolved, setResolved] = useState<{ photo: string; src: string | null } | null>(null);
  // O endereço da nuvem é o da sessão da loja, nunca o do cadastro.
  const known = knownPhotoUrl(photo, useTcheStore((s) => s.cloud?.url ?? null));
  useEffect(() => {
    if (!isLocalPhoto(photo) || known) return;
    let live = true;
    void resolvePhotoUrl(photo).then((src) => { if (live) setResolved({ photo, src }); });
    return () => { live = false; };
  }, [photo, known]);
  return known ?? (resolved && resolved.photo === photo ? resolved.src : null);
}

interface ProductPhotoProps {
  photo: string | null | undefined;
  fallback: ReactNode;
  /** Tamanho do quadro. A foto preenche o quadro e corta as bordas. */
  className?: string;
  /** Vazio quando o nome do produto já está ao lado. */
  alt?: string;
}

export function ProductPhoto({ photo, fallback, className = '', alt = '' }: ProductPhotoProps) {
  const src = usePhotoSrc(photo);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!failed) return;
    const retry = () => setFailed(null);
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [failed]);
  if (!src || failed === src) return <>{fallback}</>;
  return <img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} onError={() => setFailed(src)} className={`block object-cover ${className}`} />;
}

/** Envio da foto do produto deste aparelho para a nuvem da loja, e troca da referência no cadastro. */
import { awaitPersisted, useTcheStore } from '../store/useTcheStore';
import type { Product, UUID } from '../types';
import { deletePhoto, isLocalPhoto, readPhoto, uploadPhoto, type PhotoFetch } from './productPhoto';
import { freshCloudConfig } from './sync/useCloudSync';

const browserFetch: PhotoFetch = (url, init) => fetch(url, init);

export const pendingPhotos = (products: readonly Product[]): Product[] => products.filter((p) => isLocalPhoto(p.photo_url));

/**
 * Apaga do aparelho a foto que o cadastro deixou de usar, só depois que o cadastro sem ela estiver gravado: com o
 * app fechado no meio, o cadastro antigo voltaria apontando para um arquivo que já não existe.
 */
export async function discardPhoto(ref: string | null | undefined): Promise<void> {
  if (!isLocalPhoto(ref)) return;
  const inUse = () => useTcheStore.getState().products.some((p) => p.photo_url === ref);
  if (inUse() || !(await awaitPersisted().catch(() => false)) || inUse()) return;
  await deletePhoto(ref);
}

/** Um envio por foto de cada vez (salvar e "Enviar fotos" ao mesmo tempo não sobem em dobro). */
const sending = new Map<string, Promise<string | null>>();

/** Sobe a foto pendente do produto. Devolve null quando deu certo (ou não havia o que enviar), ou o motivo. */
export function sendProductPhoto(productId: UUID, fetchFn: PhotoFetch = browserFetch): Promise<string | null> {
  const product = useTcheStore.getState().products.find((p) => p.id === productId);
  const ref = product?.photo_url;
  if (!product || !isLocalPhoto(ref)) return Promise.resolve(null);
  const running = sending.get(ref);
  if (running) return running;
  const job = send(product, ref, fetchFn).finally(() => sending.delete(ref));
  sending.set(ref, job);
  return job;
}

async function send(product: Product, ref: string, fetchFn: PhotoFetch): Promise<string | null> {
  const session = useTcheStore.getState().cloud;
  if (!session) return 'A loja não está conectada à nuvem.';
  const cfg = await freshCloudConfig();
  if (!cfg) return 'Não foi possível entrar na nuvem agora.';
  const photo = await readPhoto(ref);
  if (!photo) return 'A foto não está mais neste aparelho. Escolha de novo.';
  let url: string;
  try {
    url = await uploadPhoto(cfg, product, ref, photo, fetchFn);
  } catch (e) {
    return e instanceof TypeError ? 'Sem internet.' : (e as Error).message;
  }
  const saved = useTcheStore.getState().setProductPhotoUrl(product.id, ref, url);
  if (!saved.ok) {
    // Trocada ou removida enquanto subia: não falta enviar nada desta foto.
    const now = useTcheStore.getState().products.find((p) => p.id === product.id);
    return now?.photo_url === ref ? saved.error : null;
  }
  void discardPhoto(ref);
  return null;
}

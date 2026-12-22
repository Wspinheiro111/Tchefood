/**
 * Envio da troca de foto deste aparelho (Product.photo_pending) para a nuvem da loja. É o único caminho que grava
 * photo_path lá: a fila dos cadastros nunca leva a foto (NEVER_UPLOAD em src/lib/sync/supabaseSync.ts).
 */
import { awaitPersisted, selectCan, useTcheStore } from '../store/useTcheStore';
import type { Product, UUID } from '../types';
import { getStorageStatus } from './idbStorage';
import { cloudPathOf, deletePhoto, hasPhotoConflict, isLocalPhoto, isOwnEarlierPhoto, readPhoto, swapCloudPhoto, uploadPhoto, type PhotoFetch } from './productPhoto';
import { withRequestTimeout } from './sync/supabaseSync';
import { betweenRounds, ensureProductInCloud, freshCloudConfig } from './sync/useCloudSync';

const browserFetch: PhotoFetch = (url, init) => fetch(url, init);
/** O arquivo tem uns 200 KB: dá tempo numa internet ruim, sem deixar o envio preso para sempre. */
const UPLOAD_TIMEOUT_MS = 60_000;

/** Trocas e remoções de foto que a nuvem ainda não tem. Conflito fica de fora: espera a escolha da pessoa. */
export const pendingPhotos = (products: readonly Product[]): Product[] => products.filter((p) => p.photo_pending && !hasPhotoConflict(p));
export const photoConflicts = (products: readonly Product[]): Product[] => products.filter(hasPhotoConflict);

/**
 * Apaga do aparelho a foto que o cadastro deixou de usar, só depois que o cadastro sem ela estiver gravado: com o
 * app fechado no meio, o cadastro antigo voltaria apontando para um arquivo que já não existe.
 */
export async function discardPhoto(ref: string | null | undefined): Promise<void> {
  if (!isLocalPhoto(ref)) return;
  const inUse = () => useTcheStore.getState().products.some((p) => p.photo_path === ref);
  if (inUse() || !(await awaitPersisted().catch(() => false)) || inUse()) return;
  await deletePhoto(ref);
}

/** `conflict`: outro aparelho mudou a foto antes; nada foi apagado e a escolha aparece em Cardápio › Produtos. */
export type PhotoSendResult = { status: 'done' } | { status: 'conflict' } | { status: 'failed'; error: string };
const DONE: PhotoSendResult = { status: 'done' };
const failed = (error: string): PhotoSendResult => ({ status: 'failed', error });

/** Um envio por produto de cada vez: a troca feita durante um envio sai depois dele, já por cima do que ele gravou. */
const sending = new Map<UUID, { photo: string | null; job: Promise<PhotoSendResult> }>();
const find = (id: UUID) => useTcheStore.getState().products.find((p) => p.id === id);

/** Envia a troca de foto pendente do produto (foto nova ou remoção). Sem nada pendente, devolve `done`. */
export function sendProductPhoto(productId: UUID, fetchFn: PhotoFetch = browserFetch): Promise<PhotoSendResult> {
  const product = find(productId);
  const photo = product?.photo_path ?? null;
  const running = sending.get(productId);
  if (running) return running.photo === photo ? running.job : running.job.then(() => sendProductPhoto(productId, fetchFn));
  if (!product?.photo_pending) return Promise.resolve(DONE);
  if (hasPhotoConflict(product)) return Promise.resolve({ status: 'conflict' });
  if (!selectCan(useTcheStore.getState(), 'MENU_MANAGE')) return Promise.resolve(failed('Só quem edita o cardápio envia a foto.'));
  const job = send(product, photo, fetchFn)
    .catch((e: unknown) => failed(e instanceof TypeError ? 'Sem internet.' : (e as Error).message))
    .finally(() => sending.delete(productId));
  sending.set(productId, { photo, job });
  return job;
}

async function send({ id, tenant_id }: Product, photo: string | null, rawFetch: PhotoFetch): Promise<PhotoSendResult> {
  const fetchFn = withRequestTimeout(rawFetch);
  const session = useTcheStore.getState().cloud;
  if (!session || session.tenant_id !== tenant_id) return failed('A loja não está conectada à nuvem.');
  if (getStorageStatus() !== 'ok') return failed('Este aparelho não está conseguindo gravar os dados.');
  const cfg = await freshCloudConfig(fetchFn);
  if (!cfg) return failed('Não foi possível entrar na nuvem agora.');
  // Produto novo: a nuvem precisa conhecê-lo antes da foto dele.
  const missing = await ensureProductInCloud(id, fetchFn);
  if (missing) return failed(missing);
  const path = cloudPathOf({ id, tenant_id }, photo);
  if (path !== null && isLocalPhoto(photo)) {
    const file = await readPhoto(photo);
    // Sumiu porque a pessoa trocou de foto agora: não falta enviar nada desta.
    if (!file) return find(id)?.photo_path === photo ? failed('A foto não está mais neste aparelho. Escolha de novo.') : DONE;
    await uploadPhoto(cfg, path, file, withRequestTimeout(rawFetch, UPLOAD_TIMEOUT_MS));
  }
  const result = await betweenRounds(async (): Promise<PhotoSendResult> => {
    // O envio demora: a foto pode ter sido trocada aqui, a leitura da nuvem pode ter achado um conflito, ou a loja mudou.
    const now = find(id);
    const cloud = useTcheStore.getState().cloud;
    if (!cloud || cloud.url !== session.url || cloud.tenant_id !== tenant_id) return failed('A loja saiu da nuvem durante o envio.');
    if (!now?.photo_pending || (now.photo_path ?? null) !== photo) return DONE;
    if (hasPhotoConflict(now)) return { status: 'conflict' };
    let cloudPhoto = await swapCloudPhoto(cfg, id, now.photo_pending.base, path, fetchFn);
    // Um envio anterior daqui tinha chegado, com a resposta perdida: a troca de agora vale por cima dele.
    if (cloudPhoto !== undefined && cloudPhoto !== path && isOwnEarlierPhoto(now.photo_pending, cloudPhoto)) cloudPhoto = await swapCloudPhoto(cfg, id, cloudPhoto, path, fetchFn);
    if (cloudPhoto === undefined) return failed('A nuvem ainda não tem este produto. Tente de novo em instantes.');
    useTcheStore.getState().applyCloudPhoto(id, photo, cloudPhoto);
    return cloudPhoto === path ? DONE : { status: 'conflict' };
  });
  if (result.status === 'done') void discardPhoto(photo);
  return result;
}

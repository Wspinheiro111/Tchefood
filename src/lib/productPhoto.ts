/**
 * Foto do produto (Product.photo_path).
 *
 *  - A foto escolhida é reduzida no aparelho (JPEG, maior lado 1000 px) antes de guardar: o celular manda
 *    fotos de vários MB e o PDV abre dezenas de uma vez. Regravar também tira os dados da câmera (local, data).
 *  - Fica no IndexedDB do aparelho, fora do estado do Zustand (regravado inteiro a cada mudança), e o cadastro
 *    guarda só "idb:<id>". Loja sem nuvem funciona assim para sempre.
 *  - Loja na nuvem: o arquivo sobe para o bucket público product-photos (db/schema_foto_produto.sql) e o
 *    cadastro passa a ter o caminho dele, que os outros aparelhos recebem. Nunca um link: o endereço é montado
 *    aqui com a nuvem em que a loja entrou, então nenhum cadastro leva a tela a abrir foto de outro site.
 */
import { uuid } from './ids';
import type { FetchLike, SyncConfig } from './sync/supabaseSync';
import type { CloudPhoto, Product, UUID } from '../types';

export const PHOTO_BUCKET = 'product-photos';
/** Formatos que a pessoa pode escolher. O que é guardado é sempre JPEG (todo navegador grava e abre). */
export const PHOTO_ACCEPT = 'image/jpeg,image/png,image/webp';
export const PHOTO_MAX_SIDE = 1000;
/** Menor que isto fica borrada no cartão do produto. */
export const PHOTO_MIN_SIDE = 200;
/** Arquivo original aceito (foto de celular tem de 2 a 12 MB). */
export const PHOTO_MAX_SOURCE_MB = 25;
/** Tamanho que se tenta atingir baixando a qualidade; o bucket recusa acima de 1 MB. */
const PHOTO_TARGET_BYTES = 200 * 1024;
const PHOTO_QUALITIES = [0.82, 0.7, 0.55] as const;

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const LOCAL_RE = new RegExp(`^idb:${UUID_RE}$`);
const PATH_RE = new RegExp(`^${UUID_RE}/${UUID_RE}/${UUID_RE}\\.jpg$`);

/** Foto que só existe neste aparelho (loja sem nuvem, ou envio pendente). */
export const isLocalPhoto = (ref: unknown): ref is string => typeof ref === 'string' && ref.startsWith('idb:');

/** Mesma regra do banco (products_photo_path_check): arquivo do bucket, na pasta da loja e do próprio produto. */
export const isCloudPhotoPath = (ref: unknown, product: { id: UUID; tenant_id: UUID }): ref is string =>
  typeof ref === 'string' && PATH_RE.test(ref) && ref.startsWith(`${product.tenant_id}/${product.id}/`);

/** O que uma troca no cadastro pode pôr: foto deste aparelho ou nenhuma. Caminho da nuvem só entra pela nuvem. */
export const isNewPhotoRef = (ref: string | null): boolean => ref === null || LOCAL_RE.test(ref);

/** Caminho que esta foto tem (ou vai ter) no bucket. */
export const cloudPathOf = (product: { id: UUID; tenant_id: UUID }, ref: string | null): string | null =>
  isLocalPhoto(ref) ? `${product.tenant_id}/${product.id}/${ref.slice(4)}.jpg` : ref;

/**
 * O que identifica a foto que este aparelho mostra: a troca que a pôs e o caminho dela. Não muda quando o envio termina,
 * porque a nuvem grava o mesmo id. O caminho entra junto porque o id é escrito por quem envia, e o banco não garante que
 * ele nunca se repita.
 */
export const photoSeenOf = (p: Product): string => `${p.photo_pending?.id ?? p.photo_change ?? ''}|${cloudPathOf(p, p.photo_path ?? null) ?? ''}`;

/** Outro aparelho mudou a foto depois que esta foi escolhida: a pessoa decide qual fica. */
export const hasPhotoConflict = (p: Product): boolean => p.photo_pending?.cloud !== undefined;

/**
 * O que está na nuvem é uma troca (ou remoção) que este mesmo aparelho fez antes e mandou sem receber a resposta. Os
 * envios daqui partem todos da mesma revisão, então o que chegou só pode ser a seguinte: mais adiante, alguém já mexeu.
 */
export const isOwnEarlierPhoto = (local: Product, cloud: CloudPhoto): boolean =>
  cloud.photo_change !== null && cloud.photo_revision === (local.photo_revision ?? 0) + 1 && !!local.photo_pending?.mine?.includes(cloud.photo_change);

/** A foto do cadastro deste aparelho diante da que a nuvem tem agora (leitura dos cadastros ou resposta do envio). */
export function reconcilePhoto(local: Product | undefined, cloud: CloudPhoto): CloudPhoto & { photo_pending: Product['photo_pending'] } {
  const pending = local?.photo_pending;
  const photo = local?.photo_path ?? null;
  if (!local || !pending) return { ...cloud, photo_pending: null };
  const seen = { photo_revision: local.photo_revision ?? 0, photo_change: local.photo_change ?? null };
  // Compara a revisão, não o caminho: com outra troca no meio, a nuvem pode ter voltado a "sem foto" pela mão de outro aparelho.
  // Intocada, a troca daqui continua por enviar, mesmo que o resultado seja igual: é ela que barra um envio antigo atrasado.
  if (cloud.photo_revision === seen.photo_revision) return { photo_path: photo, ...seen, photo_pending: pending };
  // A troca daqui já chegou lá (até com a resposta perdida), ou os dois removeram.
  if (cloud.photo_path === cloudPathOf(local, photo)) return { ...cloud, photo_pending: null };
  if (isOwnEarlierPhoto(local, cloud)) {
    // A que chegou já cumpriu o papel dela. As outras ficam: uma pode estar sendo enviada agora, por cima desta revisão.
    const mine = pending.mine!.filter((id) => id !== cloud.photo_change);
    return { ...cloud, photo_path: photo, photo_pending: { id: pending.id, base: cloud.photo_path, ...(mine.length ? { mine } : {}) } };
  }
  return { photo_path: photo, ...seen, photo_pending: { ...pending, cloud } };
}

// ---------------------------------------------------------------------------
// Preparar a foto
// ---------------------------------------------------------------------------
/** Confere o arquivo escolhido. Devolve a mensagem de erro ou null. */
export function checkPhotoFile(file: { type: string; size: number }): string | null {
  // Alguns celulares Android entregam o arquivo sem o tipo: aí quem decide é a abertura da imagem.
  if (file.type && !PHOTO_ACCEPT.split(',').includes(file.type)) return 'Use uma foto JPG, PNG ou WebP.';
  if (file.size === 0) return 'Arquivo vazio. Escolha outra foto.';
  if (file.size > PHOTO_MAX_SOURCE_MB * 1024 * 1024) return `Foto com ${Math.round(file.size / 1024 / 1024)} MB. O limite é ${PHOTO_MAX_SOURCE_MB} MB.`;
  return null;
}

/** Tamanho final: maior lado em PHOTO_MAX_SIDE, sem ampliar foto pequena. */
export function fitPhoto(width: number, height: number): { width: number; height: number } {
  const k = Math.min(1, PHOTO_MAX_SIDE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Não foi possível abrir esta foto. Escolha um arquivo JPG, PNG ou WebP.'));
    img.src = url;
  });
}

const toJpeg = (canvas: HTMLCanvasElement, quality: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));

/** Reduz a foto escolhida e devolve o JPEG que será guardado. Lança com a mensagem para a tela. */
export async function preparePhoto(file: File | Blob): Promise<Blob> {
  const problem = checkPhotoFile(file);
  if (problem) throw new Error(problem);
  const url = URL.createObjectURL(file);
  try {
    // O navegador já gira a foto conforme a câmera (EXIF) ao abrir o <img>.
    const img = await loadImage(url);
    if (Math.max(img.naturalWidth, img.naturalHeight) < PHOTO_MIN_SIDE) throw new Error(`Foto muito pequena. Use uma com pelo menos ${PHOTO_MIN_SIDE} pontos de lado.`);
    const { width, height } = fitPhoto(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Este aparelho não conseguiu preparar a foto. Tente em outro.');
    // PNG com fundo transparente ficaria preto no JPEG.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, width, height);
    let out: Blob | null = null;
    for (const q of PHOTO_QUALITIES) {
      out = await toJpeg(canvas, q);
      if (out && out.size <= PHOTO_TARGET_BYTES) break;
    }
    if (!out) throw new Error('Este aparelho não conseguiu preparar a foto. Tente em outro.');
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------------------
// Arquivo no aparelho
// ---------------------------------------------------------------------------
const DB_NAME = 'tchefood-product-photos';
const STORE = 'photos';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Uma operação por conexão. Só termina com a transação gravada: "guardei a foto" nunca vem antes disso. */
async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error ?? req.error);
      tx.onabort = () => reject(tx.error ?? req.error);
    });
  } finally {
    db.close();
  }
}

const objectUrls = new Map<string, string>();

/** Guarda a foto já reduzida e devolve a referência "idb:<id>" para o cadastro. */
export async function storePhoto(photo: Blob): Promise<string> {
  const ref = `idb:${uuid()}`;
  await run('readwrite', (s) => s.put(photo, ref.slice(4)));
  objectUrls.set(ref, URL.createObjectURL(photo));
  return ref;
}

export async function readPhoto(ref: string): Promise<Blob | null> {
  if (!isLocalPhoto(ref)) return null;
  try {
    return (await run<Blob | undefined>('readonly', (s) => s.get(ref.slice(4)) as IDBRequest<Blob | undefined>)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Link que o <img> abre, se já é conhecido. `cloudUrl` é o endereço da nuvem em que a loja entrou (null = sem
 * nuvem). Foto do aparelho só depois de lida (resolvePhotoUrl). Qualquer outra coisa não vira link.
 */
export function knownPhotoUrl(ref: string | null | undefined, cloudUrl: string | null): string | null {
  if (!ref) return null;
  if (isLocalPhoto(ref)) return objectUrls.get(ref) ?? null;
  return cloudUrl && PATH_RE.test(ref) ? `${cloudUrl.replace(/\/+$/, '')}/storage/v1/object/public/${PHOTO_BUCKET}/${ref}` : null;
}

export async function resolvePhotoUrl(ref: string): Promise<string | null> {
  const known = knownPhotoUrl(ref, null);
  if (known) return known;
  const photo = await readPhoto(ref);
  if (!photo) return null;
  // Duas telas pediram a mesma foto ao mesmo tempo: vale o primeiro link.
  if (!objectUrls.has(ref)) objectUrls.set(ref, URL.createObjectURL(photo));
  return objectUrls.get(ref)!;
}

const PHOTO_OPEN_MS = 10_000;

/**
 * A foto abre agora neste aparelho? Não: arquivo que sumiu daqui, sem internet e fora do cache, ou `signal` cancelado.
 * O limite vale para a conferência inteira, com a leitura do arquivo no aparelho. Leitura que responde depois dele não
 * muda mais esta resposta; o link dela fica pronto para a próxima tentativa.
 */
export function photoOpens(ref: string, cloudUrl: string | null, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let over = false;
    let img: HTMLImageElement | null = null;
    const done = (ok: boolean) => {
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (img) {
        img.onload = img.onerror = null;
        if (!ok) img.src = ''; // ainda baixando: o navegador larga o pedido
      }
      resolve(ok);
    };
    const cancel = () => done(false);
    const timer = setTimeout(cancel, PHOTO_OPEN_MS);
    signal?.addEventListener('abort', cancel);
    const open = (src: string | null) => {
      if (over) return;
      if (!src) return cancel();
      img = new Image();
      img.onload = () => done(true);
      img.onerror = cancel;
      img.src = src;
    };
    const known = knownPhotoUrl(ref, cloudUrl);
    if (known) open(known);
    else resolvePhotoUrl(ref).then(open, () => open(null));
  });
}

/** Apaga o arquivo do aparelho (foto trocada, removida ou já enviada). Foto da nuvem não tem arquivo aqui. */
export async function deletePhoto(ref: string | null | undefined): Promise<void> {
  if (!isLocalPhoto(ref)) return;
  const url = objectUrls.get(ref);
  objectUrls.delete(ref);
  if (url) URL.revokeObjectURL(url);
  try {
    await run('readwrite', (s) => s.delete(ref.slice(4)));
  } catch {
    // Sobra um arquivo sem uso no aparelho: nada na loja aponta para ele.
  }
}

// ---------------------------------------------------------------------------
// Envio para a nuvem
// ---------------------------------------------------------------------------
export type PhotoFetch = FetchLike<Blob | string>;

const root = (cfg: SyncConfig) => cfg.url.replace(/\/+$/, '');
const auth = (cfg: SyncConfig) => ({ apikey: cfg.anonKey, Authorization: `Bearer ${cfg.accessToken}` });

async function refused(what: string, res: { status: number }, body: string): Promise<never> {
  throw new Error(`${what} (HTTP ${res.status})${body ? `: ${body.slice(0, 200)}` : ''}`);
}

/**
 * Sobe o arquivo da foto. O nome dele é o id da foto no aparelho: repetir o envio depois de uma resposta perdida
 * encontra o mesmo arquivo já lá, e isso vale como enviado.
 */
export async function uploadPhoto(cfg: SyncConfig, path: string, photo: Blob, fetchFn: PhotoFetch): Promise<void> {
  const res = await fetchFn(`${root(cfg)}/storage/v1/object/${PHOTO_BUCKET}/${path}`, {
    method: 'POST',
    // Cada foto tem nome próprio e nunca muda: pode ficar um ano no cache (e abrir sem internet).
    headers: { ...auth(cfg), 'Content-Type': 'image/jpeg', 'cache-control': 'max-age=31536000' },
    body: photo,
  });
  const body = await res.text().catch(() => '');
  const already = res.status === 409 || /"(Duplicate|409)"|already exists/i.test(body);
  if (!res.ok && !already) await refused('Nuvem recusou a foto', res, body);
}

/** A foto que a nuvem tem agora neste produto. undefined: o produto não está lá. */
async function rowsPhoto(res: Awaited<ReturnType<PhotoFetch>>): Promise<CloudPhoto | undefined> {
  const body = await res.text();
  if (!res.ok) await refused('Nuvem recusou a foto do produto', res, body);
  return (JSON.parse(body) as CloudPhoto[])[0];
}

/**
 * Troca a foto do produto na nuvem só se a revisão dela ainda é `seen`, a que este aparelho tinha visto. Quem confere é o
 * banco, no próprio UPDATE, e é ele que conta a revisão nova: a troca (ou remoção) que outro aparelho fez nesse meio-tempo
 * nunca é desfeita, nem por um envio repetido. `next.photo_change` é o id desta troca. Devolve o que ficou lá.
 */
export async function swapCloudPhoto(cfg: SyncConfig, productId: UUID, seen: number, next: Omit<CloudPhoto, 'photo_revision'>, fetchFn: PhotoFetch): Promise<CloudPhoto | undefined> {
  const row = `${root(cfg)}/rest/v1/products?id=eq.${encodeURIComponent(productId)}`;
  const select = '&select=photo_path,photo_revision,photo_change';
  const headers = { ...auth(cfg), 'Content-Type': 'application/json' };
  const swapped = await rowsPhoto(await fetchFn(`${row}&photo_revision=eq.${seen}${select}`, {
    method: 'PATCH',
    headers: { ...headers, Prefer: 'return=representation' },
    body: JSON.stringify(next),
  }));
  return swapped ?? rowsPhoto(await fetchFn(`${row}${select}`, { method: 'GET', headers }));
}

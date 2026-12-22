/**
 * Foto do produto (Product.photo_url).
 *
 *  - A foto escolhida é reduzida no aparelho (JPEG, maior lado 1000 px) antes de guardar: o celular manda
 *    fotos de vários MB e o PDV abre dezenas de uma vez. Regravar também tira os dados da câmera (local, data).
 *  - Fica no IndexedDB do aparelho, fora do estado do Zustand (regravado inteiro a cada mudança), e o cadastro
 *    guarda só "idb:<id>". Loja sem nuvem funciona assim para sempre.
 *  - Loja na nuvem: o arquivo sobe para o bucket público product-photos (db/schema_foto_produto.sql) e o
 *    cadastro passa a ter o link https, que os outros aparelhos recebem. O idb:… nunca vai para o banco.
 */
import { uuid } from './ids';
import type { UUID } from '../types';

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

/** Foto que só existe neste aparelho (loja sem nuvem, ou envio pendente). */
export const isLocalPhoto = (ref: unknown): ref is string => typeof ref === 'string' && ref.startsWith('idb:');

/** Mesma regra do banco (products_photo_url_check): arquivo do bucket, na pasta da loja e do produto. */
export function isCloudPhotoUrl(url: string, tenantId: UUID, productId: UUID): boolean {
  return url.length <= 500 && new RegExp(`^https://[^/\\s]+/storage/v1/object/public/${PHOTO_BUCKET}/${tenantId}/${productId}/[0-9a-f-]{36}\\.jpg$`).test(url);
}

/** Referência que o cadastro pode guardar: sem foto, foto deste aparelho ou link do bucket. */
export function isValidPhotoRef(ref: string | null, tenantId: UUID, productId: UUID): boolean {
  return ref === null || LOCAL_RE.test(ref) || isCloudPhotoUrl(ref, tenantId, productId);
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

/** Link que o <img> abre, se já é conhecido: https passa direto; idb:… só depois de lido (resolvePhotoUrl). */
export const knownPhotoUrl = (ref: string | null | undefined): string | null => (!ref ? null : isLocalPhoto(ref) ? objectUrls.get(ref) ?? null : ref);

export async function resolvePhotoUrl(ref: string): Promise<string | null> {
  const known = knownPhotoUrl(ref);
  if (known) return known;
  const photo = await readPhoto(ref);
  if (!photo) return null;
  // Duas telas pediram a mesma foto ao mesmo tempo: vale o primeiro link.
  if (!objectUrls.has(ref)) objectUrls.set(ref, URL.createObjectURL(photo));
  return objectUrls.get(ref)!;
}

/** Apaga o arquivo do aparelho (foto trocada, removida ou já enviada). Link https não tem arquivo aqui. */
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
export interface PhotoUploadTarget {
  url: string;
  anonKey: string;
  accessToken: string;
}

export type PhotoFetch = (url: string, init: { method: string; headers: Record<string, string>; body: Blob }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/**
 * Sobe a foto e devolve o link público. O nome do arquivo é o id da foto no aparelho: repetir o envio depois de
 * uma resposta perdida encontra o mesmo arquivo já lá, e isso vale como enviado.
 */
export async function uploadPhoto(target: PhotoUploadTarget, product: { id: UUID; tenant_id: UUID }, ref: string, photo: Blob, fetchFn: PhotoFetch): Promise<string> {
  const base = target.url.replace(/\/+$/, '');
  const path = `${product.tenant_id}/${product.id}/${ref.slice(4)}.jpg`;
  const res = await fetchFn(`${base}/storage/v1/object/${PHOTO_BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      apikey: target.anonKey,
      Authorization: `Bearer ${target.accessToken}`,
      'Content-Type': 'image/jpeg',
      // Cada foto tem nome próprio e nunca muda: pode ficar um ano no cache (e abrir sem internet).
      'cache-control': 'max-age=31536000',
    },
    body: photo,
  });
  if (!res.ok) {
    const msg = (await res.text().catch(() => '')).slice(0, 200);
    const already = res.status === 409 || /"(Duplicate|409)"|already exists/i.test(msg);
    if (!already) throw new Error(`Nuvem recusou a foto (HTTP ${res.status})${msg ? `: ${msg}` : ''}`);
  }
  return `${base}/storage/v1/object/public/${PHOTO_BUCKET}/${path}`;
}

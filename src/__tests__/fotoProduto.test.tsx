// @vitest-environment jsdom
/** Foto do produto: cadastro (escolher, trocar, remover), aparelho, envio para a nuvem, leitura da nuvem e PDV. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { awaitPersisted, useTcheStore } from '../store/useTcheStore';
import { useToast } from '../components/ui';
import { MenuAdmin } from '../screens/admin/MenuAdmin';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import { ProductPhoto } from '../components/ProductPhoto';
import * as photoLib from '../lib/productPhoto';
import { checkPhotoFile, deletePhoto, fitPhoto, isCloudPhotoPath, isLocalPhoto, isNewPhotoRef, knownPhotoUrl, readPhoto, storePhoto, swapCloudPhoto, uploadPhoto, type PhotoFetch } from '../lib/productPhoto';
import { discardPhoto, pendingPhotos, photoConflicts, sendProductPhoto } from '../lib/productPhotoSync';
import { buildSyncRequest } from '../lib/sync/supabaseSync';
import { MERGE, fetchCloudSnapshot, mergeRows } from '../lib/sync/cloudPull';
import type { CloudPhoto, Product, SyncEvent } from '../types';
import { uuid } from '../lib/ids';
import { resetPullLoopForTests, syncOnce } from '../lib/sync/useCloudSync';

const st = () => useTcheStore.getState();
const CFG = { url: 'https://loja.test', anonKey: 'anon', accessToken: 'jwt' };
const ID = '0b8f1c52-6a1e-4c0a-9d3b-3f0f6a3c1d11';

// ---------------------------------------------------------------------------
// IndexedDB em memória: só o que src/lib/productPhoto.ts usa. O real é conferido no navegador.
// ---------------------------------------------------------------------------
const disk = new Map<string, Blob>();
let diskFull = false;
function fakeIndexedDb() {
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => undefined,
    close: () => undefined,
    transaction: () => {
      const tx: Record<string, unknown> = { error: null };
      const request = (work: () => unknown) => {
        const req: Record<string, unknown> = { result: undefined, error: null };
        queueMicrotask(() => {
          try {
            req.result = work();
            (tx.oncomplete as () => void)?.();
          } catch (e) {
            tx.error = e;
            (tx.onabort as () => void)?.();
          }
        });
        return req;
      };
      tx.objectStore = () => ({
        put: (v: Blob, k: string) => request(() => { if (diskFull) throw new Error('QuotaExceededError'); disk.set(k, v); return k; }),
        get: (k: string) => request(() => disk.get(k)),
        delete: (k: string) => request(() => { disk.delete(k); }),
      });
      return tx;
    },
  };
  return { open: () => { const req: Record<string, unknown> = { result: db }; queueMicrotask(() => (req.onsuccess as () => void)()); return req; } };
}

const jpeg = (text = 'foto') => new Blob([text], { type: 'image/jpeg' });
const product = () => st().products.find((p) => p.active && p.available && !p.sold_by_weight && !p.is_combo)!;
const now = (id: string) => st().products.find((p) => p.id === id)!;
const pathOf = (p: Product, photoId = ID) => `${p.tenant_id}/${p.id}/${photoId}.jpg`;
const PUBLIC = 'https://loja.test/storage/v1/object/public/product-photos/';
/** Outra foto, com outro id. */
const ID_B = ID.replace('0b8f', 'bbbb');
/** Trocas da foto na nuvem: a que este aparelho viu, e a de outro aparelho, por cima dela. */
const V0 = ID.replace('0b8f', '0000');
const V_B = ID.replace('0b8f', 'b000');
const VISTA = { photo_revision: 4, photo_change: V0 };
const DO_B = { photo_revision: 5, photo_change: V_B };
const ANY_ID = expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown as string;
const patch = (id: string, change: Partial<Product>) => act(() => useTcheStore.setState({ products: st().products.map((p) => (p.id === id ? { ...p, ...change } : p)) }));
const connect = () => act(() => useTcheStore.setState({
  cloud: { url: CFG.url, anon_key: CFG.anonKey, email: 'loja@teste', access_token: 'jwt', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, tenant_id: st().tenant.id },
}));
const lastProductEvent = () => [...st().outbox].reverse().find((e) => e.table === 'products')!;
const body = (e: SyncEvent) => JSON.parse(buildSyncRequest(e, CFG).body!) as Record<string, unknown>;

// ---------------------------------------------------------------------------
// A nuvem: arquivos do bucket e a foto de cada produto, com o filtro do PATCH como o PostgREST faz. O banco de verdade
// é conferido em db/tests/fotoProduto.pg.test.ts.
// ---------------------------------------------------------------------------
function fakeCloud(...products: Product[]) {
  const revisions = new Map<string, Omit<CloudPhoto, 'photo_path'>>(products.map((p) => [p.id, { photo_revision: p.photo_revision ?? 0, photo_change: p.photo_change ?? null }]));
  const photos = new Map<string, string | null>(products.map((p) => [p.id, p.photo_path ?? null]));
  /** Gravação direta no banco, por qualquer caminho, com o gatilho de db/schema_foto_produto.sql: só ele conta a revisão. */
  const write = (id: string, row: Partial<CloudPhoto>) => {
    const old = revisions.get(id) ?? { photo_revision: 0, photo_change: null };
    const photo = row.photo_path === undefined ? photos.get(id) ?? null : row.photo_path;
    let change = row.photo_change ?? old.photo_change;
    if (photos.has(id) && photo !== photos.get(id) && change === old.photo_change) change = uuid();
    revisions.set(id, { photo_revision: old.photo_revision + (change === old.photo_change ? 0 : 1), photo_change: change });
    Map.prototype.set.call(photos, id, photo);
  };
  photos.set = (id, photo_path) => { write(id, { photo_path }); return photos; };
  const cloud = {
    files: new Set<string>(),
    photos,
    revisions,
    write,
    calls: [] as Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }>,
    offline: false,
    /** Grava, mas a resposta se perde no caminho. */
    loseReply: false,
    /** Roda depois do arquivo subir e antes da troca no cadastro. */
    afterUpload: () => undefined as unknown,
    fetch: (async (url, init) => {
      cloud.calls.push({ method: init.method, url, headers: init.headers, body: init.body });
      if (cloud.offline) throw new TypeError('Failed to fetch');
      const reply = (status: number, body: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
      const u = new URL(url);
      const file = u.pathname.split('/storage/v1/object/product-photos/')[1];
      if (file) {
        if (cloud.files.has(file)) return reply(400, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' });
        cloud.files.add(file);
        await cloud.afterUpload();
        return reply(200, {});
      }
      if (init.method === 'POST') {
        const row = JSON.parse(String(init.body)) as { id: string };
        if (u.pathname.endsWith('/products') && !cloud.photos.has(row.id)) cloud.photos.set(row.id, null);
        return reply(201, '');
      }
      const id = u.searchParams.get('id')!.slice(3);
      const has = cloud.photos.get(id);
      const want = u.searchParams.get('photo_revision');
      if (has === undefined || (want !== null && want !== `eq.${revisions.get(id)!.photo_revision}`)) return reply(200, []);
      if (init.method === 'PATCH') write(id, JSON.parse(String(init.body)) as Partial<CloudPhoto>);
      if (cloud.loseReply) { cloud.loseReply = false; throw new TypeError('Failed to fetch'); }
      return reply(200, [{ photo_path: photos.get(id), ...revisions.get(id) }]);
    }) as PhotoFetch,
  };
  return cloud;
}
/** Leitura dos cadastros que a nuvem manda para este aparelho. */
const pull = (cloud: ReturnType<typeof fakeCloud>, id: string) => act(() => useTcheStore.setState({
  products: mergeRows(st().products, [{ ...now(id), photo_path: cloud.photos.get(id), ...cloud.revisions.get(id), photo_pending: undefined }], new Set(), MERGE.products),
}));
/** Escolhe a foto no cadastro, como o editor faz ao salvar. */
const choosePhoto = (id: string, photo_path: string | null) => act(() => { expect(st().saveProduct({ ...now(id), photo_path, photo_seen: photoLib.photoSeenOf(now(id)) })).toMatchObject({ ok: true }); });
const toasts = () => useToast.getState().toasts.map((t) => t.text).join(' | ');

beforeEach(() => {
  disk.clear();
  diskFull = false;
  let n = 0;
  vi.stubGlobal('indexedDB', fakeIndexedDb());
  URL.createObjectURL = vi.fn(() => `blob:foto-${++n}`);
  URL.revokeObjectURL = vi.fn();
  st().resetDemo();
  useTcheStore.setState({ cloud: null, outbox: [] });
  resetPullLoopForTests();
  useToast.setState({ toasts: [] });
  st().login('8888');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('regras da foto', () => {
  it('reduz pelo maior lado, sem ampliar foto pequena', () => {
    expect(fitPhoto(4000, 3000)).toEqual({ width: 1000, height: 750 });
    expect(fitPhoto(3000, 4000)).toEqual({ width: 750, height: 1000 });
    expect(fitPhoto(640, 480)).toEqual({ width: 640, height: 480 });
    expect(fitPhoto(20000, 3)).toEqual({ width: 1000, height: 1 });
  });
  it('recusa outro formato, arquivo vazio e arquivo grande demais; aceita o arquivo sem tipo de alguns Androids', () => {
    expect(checkPhotoFile({ type: 'application/pdf', size: 10 })).toMatch(/JPG/);
    expect(checkPhotoFile({ type: 'image/svg+xml', size: 10 })).toMatch(/JPG/);
    expect(checkPhotoFile({ type: 'image/png', size: 0 })).toMatch(/vazio/i);
    expect(checkPhotoFile({ type: 'image/jpeg', size: 26 * 1024 * 1024 })).toMatch(/26 MB/);
    expect(checkPhotoFile({ type: '', size: 10 })).toBeNull();
    expect(checkPhotoFile({ type: 'image/webp', size: 10 })).toBeNull();
  });
  it('só aceita o caminho do bucket, na pasta da loja e do próprio produto (mesma regra do banco)', () => {
    const p = product();
    expect(isCloudPhotoPath(pathOf(p), p)).toBe(true);
    for (const bad of [
      `${PUBLIC}${pathOf(p)}`,
      `https://site-de-fora.com/storage/v1/object/public/product-photos/${pathOf(p)}`,
      `//site-de-fora.com/${pathOf(p)}`,
      pathOf(p).replace(p.tenant_id, ID),
      pathOf(p).replace(p.id, ID),
      pathOf(p).replace('.jpg', '.svg'),
      `${pathOf(p)}?x=1`,
      `../${pathOf(p)}`,
      `idb:${ID}`,
      null,
    ]) expect(isCloudPhotoPath(bad, p), String(bad)).toBe(false);
    expect([null, `idb:${ID}`].map(isNewPhotoRef)).toEqual([true, true]);
    expect(['idb:qualquer', pathOf(p), `${PUBLIC}${pathOf(p)}`, 'blob:x', ''].map(isNewPhotoRef)).toEqual([false, false, false, false, false]);
  });

  it('GPT r1 P2-01: link de outro domínio, com caminho e ids certos, não entra no cadastro, não vem da nuvem e não vira endereço', () => {
    const p = product();
    const fora = `https://site-de-fora.com/storage/v1/object/public/product-photos/${pathOf(p)}`;
    expect(st().saveProduct({ ...p, photo_path: fora, photo_seen: '|' })).toMatchObject({ ok: false, error: expect.stringMatching(/Foto inválida/) });
    expect(mergeRows([p], [{ ...p, photo_path: fora }], new Set(), MERGE.products)[0]!.photo_path).toBeNull();
    expect(knownPhotoUrl(fora, CFG.url)).toBeNull();
    // Mesmo que já estivesse gravado no aparelho, a tela mostra o ícone em vez de abrir o site.
    connect();
    render(<ProductPhoto photo={fora} fallback={<i data-testid="icone" />} />);
    expect(screen.getByTestId('icone')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('o endereço da foto é sempre o da nuvem em que a loja entrou; sem nuvem, fica o ícone', () => {
    const p = product();
    expect(knownPhotoUrl(pathOf(p), 'https://loja.test/')).toBe(`${PUBLIC}${pathOf(p)}`);
    expect(knownPhotoUrl(pathOf(p), 'https://outra.test')).toBe(`https://outra.test/storage/v1/object/public/product-photos/${pathOf(p)}`);
    expect(knownPhotoUrl(pathOf(p), null)).toBeNull();
    connect();
    render(<ProductPhoto photo={pathOf(p)} fallback={<i data-testid="icone" />} />);
    expect(document.querySelector('img')!.getAttribute('src')).toBe(`${PUBLIC}${pathOf(p)}`);
    act(() => useTcheStore.setState({ cloud: null }));
    expect(screen.getByTestId('icone')).toBeTruthy();
  });
});

describe('cadastro no store', () => {
  it('salvar sem falar da foto mantém a que existe; foto inválida é recusada; sem permissão não troca', () => {
    const p = product();
    patch(p.id, { photo_path: pathOf(p) });
    const { photo_path: _drop, ...semFoto } = now(p.id);
    expect(st().saveProduct({ ...semFoto, name: 'Outro nome' })).toMatchObject({ ok: true, data: { photo_path: pathOf(p), photo_pending: null } });
    expect(st().saveProduct({ ...now(p.id), photo_path: 'idb:qualquer', photo_seen: '|' })).toMatchObject({ ok: false, error: expect.stringMatching(/Foto inválida/) });
    expect(st().saveProduct({ ...now(p.id), photo_path: pathOf(p, ID_B), photo_seen: '|' })).toMatchObject({ ok: false, error: expect.stringMatching(/Foto inválida/) });
    expect(now(p.id).photo_path).toBe(pathOf(p));
    st().logout();
    st().login('1111');
    expect(st().saveProduct({ ...now(p.id), photo_path: null, photo_seen: photoLib.photoSeenOf(now(p.id)) })).toMatchObject({ ok: false });
    expect(now(p.id).photo_path).toBe(pathOf(p));
  });

  it('GPT r2 P2-94-R2-01: trocar ou remover só vale por cima da foto que a pessoa viu; se for outra, ou se ninguém disser qual, nada é salvo', () => {
    const p = product();
    const vista = photoLib.photoSeenOf({ ...p, photo_path: pathOf(p), ...VISTA });
    patch(p.id, { photo_path: pathOf(p, ID_B), ...DO_B });
    const antes = st().products;
    // A última: outra foto gravada com o id da troca que a pessoa viu. O id sozinho não basta.
    const mesmoId = photoLib.photoSeenOf({ ...p, photo_path: pathOf(p), ...DO_B });
    for (const photo_path of [`idb:${ID}`, null]) for (const visto of [{ photo_seen: vista }, { photo_seen: '|' }, {}, { photo_seen: mesmoId }]) {
      expect(st().saveProduct({ ...now(p.id), name: 'Outro nome', photo_path, ...visto })).toMatchObject({ ok: false, error: expect.stringMatching(/A foto deste produto mudou/) });
    }
    expect(st().products).toBe(antes);
    expect(st().outbox).toEqual([]);
    expect(st().saveProduct({ ...now(p.id), photo_path: `idb:${ID}`, photo_seen: photoLib.photoSeenOf(now(p.id)) })).toMatchObject({ ok: true });
    expect(now(p.id)).toMatchObject({ photo_path: `idb:${ID}`, photo_pending: { base: pathOf(p, ID_B) } });
    expect(now(p.id)).not.toHaveProperty('photo_seen');
    expect(body(lastProductEvent())).not.toHaveProperty('photo_seen');
  });

  it('a troca guarda a foto que a nuvem tinha; trocar de novo antes de enviar mantém a mesma; desfazer tira a pendência', () => {
    const p = product();
    choosePhoto(p.id, `idb:${ID}`);
    expect(now(p.id).photo_pending).toEqual({ id: ANY_ID, base: null });
    choosePhoto(p.id, null);
    expect(now(p.id)).toMatchObject({ photo_path: null, photo_pending: null });
    patch(p.id, { photo_path: pathOf(p), photo_pending: null });
    choosePhoto(p.id, `idb:${ID_B}`);
    choosePhoto(p.id, null);
    expect(now(p.id)).toMatchObject({ photo_path: null, photo_pending: { base: pathOf(p) } });
    // Salvar outra coisa não mexe na pendência.
    act(() => { st().saveProduct({ ...now(p.id), name: 'Outro nome' }); });
    act(() => { st().setProductAvailable(p.id, false); });
    expect(now(p.id)).toMatchObject({ name: 'Outro nome', available: false, photo_path: null, photo_pending: { base: pathOf(p) } });
  });

  it('a foto nunca vai na fila do cadastro: nem na criação, nem no preço, nem no esgotado, nem no reenvio por upsert', () => {
    const p = product();
    patch(p.id, { photo_path: pathOf(p) });
    const eventos: SyncEvent[] = [];
    act(() => { st().saveProduct({ ...now(p.id), id: undefined, code: 'FOTO1', name: 'Com foto', photo_path: `idb:${ID}` }); });
    expect(lastProductEvent().op).toBe('INSERT');
    eventos.push(lastProductEvent());
    act(() => { st().saveProduct({ ...now(p.id), price: p.price + 1 }); });
    expect(body(lastProductEvent())).toMatchObject({ price: p.price + 1 });
    eventos.push(lastProductEvent());
    act(() => { st().setProductAvailable(p.id, false); });
    eventos.push(lastProductEvent());
    choosePhoto(p.id, null);
    eventos.push(lastProductEvent());
    for (const e of eventos) {
      const req = buildSyncRequest(e, CFG);
      expect(`${req.body}${req.fallback?.body ?? ''}`).not.toMatch(/photo_|idb:/);
    }
  });

  it('a leitura da nuvem pede a foto, a revisão e a troca dela', async () => {
    const pedidos: string[] = [];
    const { tenant_id } = product();
    await fetchCloudSnapshot(CFG, tenant_id, async (url) => { pedidos.push(url); return { ok: true, status: 200, text: async () => (url.includes('/tenants?') ? JSON.stringify([{ id: tenant_id }]) : '[]') }; }).catch(() => undefined);
    const colunas = new URL(pedidos.find((u) => u.includes('/products?'))!).searchParams.get('select')!.split(',');
    expect(colunas).toEqual(expect.arrayContaining(['photo_path', 'photo_revision', 'photo_change']));
    expect(colunas).not.toContain('photo_pending');
  });

  it('a leitura da nuvem traz a foto dos outros, e mantém a troca daqui que ainda não subiu', () => {
    const p = product();
    const cloud = { ...p, name: 'Nome da nuvem', photo_path: pathOf(p), ...VISTA };
    const merge = (local: Partial<Product>, remote: Partial<Product> = {}) => mergeRows([{ ...p, ...local }], [{ ...cloud, ...remote }], new Set(), MERGE.products)[0]!;
    expect(merge({})).toMatchObject({ name: 'Nome da nuvem', photo_path: pathOf(p), ...VISTA, photo_pending: null });
    expect(merge({ photo_path: pathOf(p), ...VISTA }, { photo_path: null, ...DO_B })).toMatchObject({ photo_path: null, ...DO_B });
    const minha = { photo_path: `idb:${ID_B}`, ...VISTA, photo_pending: { id: ID, base: pathOf(p) } };
    expect(merge(minha)).toMatchObject({ name: 'Nome da nuvem', ...minha });
    // Outro aparelho removeu, ou trocou: nenhuma das duas some.
    for (const deles of [{ photo_path: null, ...DO_B }, { photo_path: pathOf(p, V_B), ...DO_B }]) {
      expect(merge(minha, deles)).toMatchObject({ ...minha, photo_pending: { ...minha.photo_pending, cloud: deles } });
    }
    // A daqui já chegou lá (resposta perdida): resolvido.
    const chegou = { photo_path: pathOf(p, ID_B), photo_revision: 5, photo_change: ID };
    expect(merge(minha, chegou)).toMatchObject({ ...chegou, photo_pending: null });
    // O preço mudou lá e a foto não: a revisão é a mesma, e não há conflito.
    expect(merge(minha, { price: p.price + 1 })).toMatchObject({ price: p.price + 1, ...minha });
  });
});

describe('envio para a nuvem', () => {
  it('sobe na pasta da loja e do produto, grava só a foto e só por cima da que ele viu, e apaga o arquivo do aparelho', async () => {
    connect();
    const p = product();
    patch(p.id, { photo_path: pathOf(p, ID_B), ...VISTA });
    const cloud = fakeCloud(now(p.id));
    const ref = await storePhoto(jpeg());
    const nova = pathOf(p, ref.slice(4));
    choosePhoto(p.id, ref);
    const change = now(p.id).photo_pending!.id;
    useTcheStore.setState({ outbox: [] });
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.calls.map((c) => c.method)).toEqual(['POST', 'PATCH']);
    const [up, swap] = cloud.calls as [typeof cloud.calls[0], typeof cloud.calls[0]];
    expect(up.url).toBe(`https://loja.test/storage/v1/object/product-photos/${nova}`);
    expect(up.headers).toMatchObject({ Authorization: 'Bearer jwt', 'Content-Type': 'image/jpeg' });
    expect(up.headers).not.toHaveProperty('x-upsert');
    expect(new URL(swap.url).searchParams.get('photo_revision')).toBe('eq.4');
    expect(JSON.parse(String(swap.body))).toEqual({ photo_path: nova, photo_change: change });
    expect(cloud.photos.get(p.id)).toBe(nova);
    expect(now(p.id)).toMatchObject({ photo_path: nova, photo_revision: 5, photo_change: change, photo_pending: null });
    expect(st().outbox).toEqual([]);
    await waitFor(() => expect(disk.size).toBe(0));
  });

  it('remover também sobe, e só remove a foto que ele viu', async () => {
    connect();
    const p = product();
    patch(p.id, { photo_path: pathOf(p) });
    const cloud = fakeCloud(now(p.id));
    choosePhoto(p.id, null);
    expect(pendingPhotos(st().products).map((x) => x.id)).toEqual([p.id]);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.calls.map((c) => c.method)).toEqual(['PATCH']);
    expect(cloud.photos.get(p.id)).toBeNull();
    expect(now(p.id)).toMatchObject({ photo_path: null, photo_pending: null });
  });

  it('produto novo: a criação sobe antes da foto', async () => {
    connect();
    const cloud = fakeCloud();
    const ref = await storePhoto(jpeg());
    let id = '';
    act(() => { const r = st().saveProduct({ ...product(), id: undefined, code: 'NOVO1', name: 'Novo', photo_path: ref }); if (r.ok) id = r.data.id; });
    expect(await sendProductPhoto(id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(id)).toBe(pathOf(now(id), ref.slice(4)));
    expect(now(id).photo_pending).toBeNull();
    // Criação recusada pela nuvem: a foto espera, com o motivo.
    act(() => { const r = st().saveProduct({ ...product(), id: undefined, code: 'NOVO2', name: 'Novo 2', photo_path: `idb:${ID}` }); if (r.ok) id = r.data.id; });
    const criacao = st().outbox.find((e) => e.row_id === id)!;
    useTcheStore.setState({ outbox: [], syncRejected: [{ event: criacao, status: 400, message: 'x', rejected_at: '2026-12-22T12:00:00.000Z' }] });
    expect(await sendProductPhoto(id, cloud.fetch)).toMatchObject({ status: 'failed', error: expect.stringMatching(/recusou o cadastro/) });
    expect(now(id).photo_pending).toEqual({ id: ANY_ID, base: null });
  });

  it('dois pedidos ao mesmo tempo sobem uma vez só', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg()));
    expect(await Promise.all([sendProductPhoto(p.id, cloud.fetch), sendProductPhoto(p.id, cloud.fetch)])).toEqual([{ status: 'done' }, { status: 'done' }]);
    expect(cloud.calls).toHaveLength(2);
  });

  it('sem internet, recusa da nuvem, loja sem nuvem e quem não edita o cardápio: a foto continua aqui, e o motivo volta', async () => {
    const p = product();
    const ref = await storePhoto(jpeg());
    const cloud = fakeCloud(p);
    choosePhoto(p.id, ref);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed', error: expect.stringMatching(/não está conectada/) });
    connect();
    cloud.offline = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'failed', error: 'Sem internet.' });
    const recusa: PhotoFetch = async () => ({ ok: false, status: 403, text: async () => 'row-level security' });
    expect(await sendProductPhoto(p.id, recusa)).toMatchObject({ status: 'failed', error: expect.stringMatching(/HTTP 403/) });
    cloud.offline = false;
    act(() => { st().logout(); st().login('1111'); });
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    expect(cloud.photos.get(p.id)).toBeNull();
    expect(now(p.id)).toMatchObject({ photo_path: ref, photo_pending: { base: null } });
    expect(await readPhoto(ref)).not.toBeNull();
    expect(pendingPhotos(st().products).map((x) => x.id)).toEqual([p.id]);
  });

  it('arquivo repetido no bucket vale como enviado; arquivo recusado, não', async () => {
    const p = product();
    for (const res of [{ status: 409, text: '' }, { status: 400, text: '{"statusCode":"409","error":"Duplicate","message":"The resource already exists"}' }]) {
      await expect(uploadPhoto(CFG, pathOf(p), jpeg(), async () => ({ ok: false, status: res.status, text: async () => res.text }))).resolves.toBeUndefined();
    }
    await expect(uploadPhoto(CFG, pathOf(p), jpeg(), async () => ({ ok: false, status: 413, text: async () => 'Payload too large' }))).rejects.toThrow(/413/);
  });

  it('resposta perdida ou app fechado depois de gravar: o reenvio e a leitura da nuvem reconhecem a própria foto', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    const ref = await storePhoto(jpeg());
    choosePhoto(p.id, ref);
    cloud.loseReply = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'failed', error: 'Sem internet.' });
    const aberto = now(p.id);
    expect(aberto).toMatchObject({ photo_path: ref, photo_pending: { base: null } });
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(now(p.id)).toMatchObject({ photo_path: pathOf(p, ref.slice(4)), photo_pending: null });
    patch(p.id, aberto);
    pull(cloud, p.id);
    expect(now(p.id)).toMatchObject({ photo_path: pathOf(p, ref.slice(4)), photo_pending: null });
  });

  it('foto trocada enquanto a anterior subia: vale a nova, e a que subiu não entra no cadastro', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg('velha')));
    const nova = await storePhoto(jpeg('nova'));
    let segundo: Promise<unknown> = Promise.resolve();
    cloud.afterUpload = () => { cloud.afterUpload = () => undefined; choosePhoto(p.id, nova); segundo = sendProductPhoto(p.id, cloud.fetch); };
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(await segundo).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, nova.slice(4)));
    expect(now(p.id)).toMatchObject({ photo_path: pathOf(p, nova.slice(4)), photo_pending: null });
    expect(cloud.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('a troca nunca é gravada junto com uma rodada: uma leitura antiga aplicada depois traria a foto velha de volta', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg()));
    let soltar: () => void = () => undefined;
    const presa = new Promise<void>((ok) => { soltar = ok; });
    const fila = vi.fn<PhotoFetch>(async (url, init) => { await presa; return cloud.fetch(url, init); });
    useTcheStore.setState({ pullStatus: { last_pull_at: new Date().toISOString(), last_orders_pull_at: new Date().toISOString(), last_error: null, cloud_staff_unknown: 0 } });
    const rodada = syncOnce(fila as unknown as typeof fetch);
    expect(fila).toHaveBeenCalled();
    const trocas = () => cloud.calls.filter((c) => c.url.includes('photo_revision=')).length;
    const envio = sendProductPhoto(p.id, cloud.fetch);
    await waitFor(() => expect(cloud.files.size).toBe(1));
    await new Promise((ok) => setTimeout(ok, 30));
    expect(trocas()).toBe(0);
    soltar();
    await rodada;
    expect(await envio).toEqual({ status: 'done' });
    expect(trocas()).toBe(1);
    // E a rodada seguinte não começa no meio da troca.
    choosePhoto(p.id, null);
    const outra = vi.fn(cloud.fetch);
    const remove: PhotoFetch = async (url, init) => { if (init.method === 'PATCH') { await syncOnce(outra as unknown as typeof fetch); expect(outra).not.toHaveBeenCalled(); } return cloud.fetch(url, init); };
    expect(await sendProductPhoto(p.id, remove)).toEqual({ status: 'done' });
    await syncOnce(outra as unknown as typeof fetch);
    expect(outra).toHaveBeenCalled();
  });

  it('loja desconectada enquanto o arquivo subia: a foto do produto não é gravada, e a troca continua pendente', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg()));
    cloud.afterUpload = () => act(() => useTcheStore.setState({ cloud: null }));
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed', error: expect.stringMatching(/saiu da nuvem/) });
    expect(cloud.photos.get(p.id)).toBeNull();
    expect(now(p.id).photo_pending).toEqual({ id: ANY_ID, base: null });
    expect(disk.size).toBe(1);
  });

  it.each([false, true])('internet caiu depois do arquivo subir e antes de gravar a foto (outro aparelho trocou nesse meio tempo: %s): o reenvio aproveita o arquivo e respeita a troca', async (outroTrocou) => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    const ref = await storePhoto(jpeg());
    choosePhoto(p.id, ref);
    cloud.afterUpload = () => { cloud.offline = true; };
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    expect(cloud.files.size).toBe(1);
    expect(cloud.photos.get(p.id)).toBeNull();
    expect(now(p.id)).toMatchObject({ photo_path: ref, photo_pending: { base: null } });
    expect(await readPhoto(ref)).not.toBeNull();
    cloud.offline = false;
    if (outroTrocou) cloud.photos.set(p.id, pathOf(p, ID_B));
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: outroTrocou ? 'conflict' : 'done' });
    expect(cloud.photos.get(p.id)).toBe(outroTrocou ? pathOf(p, ID_B) : pathOf(p, ref.slice(4)));
    expect(cloud.files.size).toBe(1);
    expect(now(p.id).photo_path).toBe(outroTrocou ? ref : pathOf(p, ref.slice(4)));
  });

  it.each(['envio', 'leitura'] as const)('a foto chegou à nuvem, a resposta se perdeu e a pessoa removeu: a remoção também sobe, e a foto não volta (%s primeiro)', async (primeiro) => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    const ref = await storePhoto(jpeg());
    choosePhoto(p.id, ref);
    cloud.loseReply = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ref.slice(4)));
    choosePhoto(p.id, null);
    expect(pendingPhotos(st().products).map((x) => x.id)).toEqual([p.id]);
    if (primeiro === 'leitura') {
      pull(cloud, p.id);
      expect(now(p.id)).toMatchObject({ photo_path: null, photo_pending: { base: pathOf(p, ref.slice(4)) } });
    }
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBeNull();
    pull(cloud, p.id);
    expect(now(p.id)).toMatchObject({ photo_path: null, photo_pending: null });
  });

  it.each(['envio', 'leitura'] as const)('a foto chegou à nuvem, a resposta se perdeu e a pessoa escolheu outra: não é conflito com outro aparelho (%s primeiro)', async (primeiro) => {
    connect();
    const p = product();
    patch(p.id, { photo_path: pathOf(p) });
    const cloud = fakeCloud(now(p.id));
    choosePhoto(p.id, await storePhoto(jpeg('primeira')));
    cloud.loseReply = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    const segunda = await storePhoto(jpeg('segunda'));
    choosePhoto(p.id, segunda);
    if (primeiro === 'leitura') {
      pull(cloud, p.id);
      expect(photoConflicts(st().products)).toEqual([]);
    }
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, segunda.slice(4)));
    expect(now(p.id)).toMatchObject({ photo_path: pathOf(p, segunda.slice(4)), photo_pending: null });
  });

  it.each(['outra foto', 'removida'] as const)('a resposta perdida não foi a da última troca (no meio: %s): a foto que chegou continua reconhecida como daqui', async (meio) => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg('primeira')));
    cloud.loseReply = true;
    await sendProductPhoto(p.id, cloud.fetch);
    choosePhoto(p.id, meio === 'removida' ? null : await storePhoto(jpeg('do meio')));
    const ultima = await storePhoto(jpeg('última'));
    choosePhoto(p.id, ultima);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ultima.slice(4)));
  });

  it.each(['envio', 'leitura'] as const)('a remoção chegou à nuvem, a resposta se perdeu e a pessoa escolheu outra foto: não é conflito com outro aparelho (%s primeiro)', async (primeiro) => {
    connect();
    const p = product();
    patch(p.id, { photo_path: pathOf(p) });
    const cloud = fakeCloud(now(p.id));
    choosePhoto(p.id, null);
    cloud.loseReply = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    expect(cloud.photos.get(p.id)).toBeNull();
    const nova = await storePhoto(jpeg('nova'));
    choosePhoto(p.id, nova);
    if (primeiro === 'leitura') {
      pull(cloud, p.id);
      expect(photoConflicts(st().products)).toEqual([]);
    }
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, nova.slice(4)));
  });

  it('removida depois de uma resposta perdida, e outro aparelho trocou por cima: a do outro não some', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg()));
    cloud.loseReply = true;
    await sendProductPhoto(p.id, cloud.fetch);
    choosePhoto(p.id, null);
    cloud.photos.set(p.id, pathOf(p, ID_B));
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ID_B));
  });

  it.each(['envio', 'leitura'] as const)('GPT r3 P2-94-R3-01: a foto chegou com a resposta perdida e outro aparelho a removeu: repetir o envio não desfaz a remoção (%s primeiro)', async (primeiro) => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    const ref = await storePhoto(jpeg());
    choosePhoto(p.id, ref);
    cloud.loseReply = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'failed', error: 'Sem internet.' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ref.slice(4)));
    cloud.photos.set(p.id, null);
    if (primeiro === 'leitura') pull(cloud, p.id);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBeNull();
    expect(now(p.id).photo_path).toBe(ref);
    expect(disk.size).toBe(1);
    // Só a escolha explícita põe a foto de volta, e como outra troca, com outro id.
    const primeira = now(p.id).photo_pending!.id;
    expect(st().resolvePhotoConflict(p.id, 'mine').ok).toBe(true);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ref.slice(4)));
    expect(cloud.revisions.get(p.id)!.photo_change).not.toBe(primeira);
  });

  it.each([
    ['sem foto, e o outro aparelho pôs uma e tirou', null],
    ['a remoção daqui chegou com a resposta perdida, e o outro aparelho pôs uma foto e tirou', 'P'],
  ] as const)('GPT r3 P2-94-R3-01: a nuvem voltou a "sem foto" pela mão de outro aparelho (%s): a foto daqui espera a escolha', async (_caso, antes) => {
    connect();
    const p = product();
    if (antes) patch(p.id, { photo_path: pathOf(p) });
    const cloud = fakeCloud(now(p.id));
    if (antes) {
      choosePhoto(p.id, null);
      cloud.loseReply = true;
      expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    }
    choosePhoto(p.id, await storePhoto(jpeg()));
    cloud.photos.set(p.id, pathOf(p, ID_B));
    cloud.photos.set(p.id, null);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBeNull();
  });

  it.each(['envio', 'leitura'] as const)('GPT r4 P2-94-R4-01: gravação direta repõe a revisão e o id que A viu, por cima da foto de B: a foto de A continua esperando a escolha (%s primeiro)', async (primeiro) => {
    connect();
    const p = product();
    patch(p.id, { photo_path: null, ...VISTA });
    const cloud = fakeCloud(now(p.id));
    const ref = await storePhoto(jpeg());
    choosePhoto(p.id, ref);
    cloud.photos.set(p.id, pathOf(p, ID_B));
    cloud.write(p.id, VISTA);
    expect(cloud.revisions.get(p.id)).toEqual({ photo_revision: 6, photo_change: V0 });
    if (primeiro === 'leitura') pull(cloud, p.id);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ID_B));
    expect(now(p.id).photo_path).toBe(ref);
    expect(photoConflicts(st().products).map((x) => x.id)).toEqual([p.id]);
  });

  it.each(['envio', 'leitura'] as const)('GPT r4: o id de uma troca de A, repetido por outra gravação com outra foto, não passa por troca de A (%s primeiro)', async (primeiro) => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg('primeira')));
    const primeira = now(p.id).photo_pending!.id;
    cloud.loseReply = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    choosePhoto(p.id, await storePhoto(jpeg('segunda')));
    cloud.photos.set(p.id, null);
    cloud.write(p.id, { photo_path: pathOf(p, ID_B), photo_change: primeira });
    if (primeiro === 'leitura') pull(cloud, p.id);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ID_B));
  });

  it('GPT r4: a primeira troca foi reconhecida, e o id dela, repetido depois com outra foto, já não vale como daqui', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg('primeira')));
    const primeira = now(p.id).photo_pending!.id;
    cloud.loseReply = true;
    await sendProductPhoto(p.id, cloud.fetch);
    choosePhoto(p.id, await storePhoto(jpeg('segunda')));
    pull(cloud, p.id);
    expect(now(p.id)).toMatchObject({ photo_revision: 1, photo_change: primeira });
    // Uma mudança só, para a revisão seguinte à que A viu, com o id da primeira: o banco troca o id repetido por um novo.
    cloud.write(p.id, { photo_path: pathOf(p, ID_B), photo_change: primeira });
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ID_B));
  });

  it('GPT r4: duas respostas perdidas seguidas, e a pessoa escolhe de novo: as três são daqui, e a última vale sem conflito', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg('primeira')));
    cloud.loseReply = true;
    await sendProductPhoto(p.id, cloud.fetch);
    choosePhoto(p.id, await storePhoto(jpeg('segunda')));
    // Perde a resposta da troca que valeu (a da segunda foto), não a da tentativa que não casou com a revisão.
    const perde: PhotoFetch = async (url, init) => {
      const antes = cloud.revisions.get(p.id)!.photo_revision;
      const res = await cloud.fetch(url, init);
      if (cloud.revisions.get(p.id)!.photo_revision !== antes) throw new TypeError('Failed to fetch');
      return res;
    };
    expect(await sendProductPhoto(p.id, perde)).toMatchObject({ status: 'failed' });
    expect(cloud.revisions.get(p.id)!.photo_revision).toBe(2);
    const terceira = await storePhoto(jpeg('terceira'));
    choosePhoto(p.id, terceira);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, terceira.slice(4)));
    expect(cloud.revisions.get(p.id)!.photo_revision).toBe(3);
  });

  it('a terceira foto é escolhida enquanto a segunda passa por cima da primeira: as três são daqui, e vale a terceira', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg('primeira')));
    cloud.loseReply = true;
    await sendProductPhoto(p.id, cloud.fetch);
    choosePhoto(p.id, await storePhoto(jpeg('segunda')));
    const terceira = await storePhoto(jpeg('terceira'));
    let ultimo: Promise<unknown> = Promise.resolve();
    // A leitura que mostra a primeira já lá ainda não voltou quando a pessoa escolhe de novo.
    const f: PhotoFetch = async (url, init) => {
      if (init.method === 'GET') { choosePhoto(p.id, terceira); ultimo = sendProductPhoto(p.id, cloud.fetch); }
      return cloud.fetch(url, init);
    };
    await sendProductPhoto(p.id, f);
    expect(await ultimo).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, terceira.slice(4)));
    expect(cloud.revisions.get(p.id)!.photo_revision).toBe(3);
  });

  it('GPT r3: preço mudado em outro aparelho, com a foto daqui pendente: a revisão da foto é a mesma, e a troca sobe sem conflito', async () => {
    connect();
    const p = product();
    patch(p.id, { photo_path: pathOf(p), ...VISTA });
    const cloud = fakeCloud(now(p.id));
    const ref = await storePhoto(jpeg());
    choosePhoto(p.id, ref);
    act(() => useTcheStore.setState({ products: mergeRows(st().products, [{ ...now(p.id), price: p.price + 1, photo_path: pathOf(p), ...VISTA }], new Set(), MERGE.products) }));
    expect(now(p.id)).toMatchObject({ price: p.price + 1, photo_path: ref, ...VISTA, photo_pending: { base: pathOf(p) } });
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ref.slice(4)));
  });

  it.each(['ninguém mexeu', 'outro aparelho removeu'] as const)('GPT r3: app fechado depois da resposta perdida: a troca volta com a mesma revisão e o mesmo id (%s)', async (caso) => {
    connect();
    const p = product();
    patch(p.id, { photo_path: pathOf(p), ...VISTA });
    const cloud = fakeCloud(now(p.id));
    const ref = await storePhoto(jpeg());
    choosePhoto(p.id, ref);
    cloud.loseReply = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    const antes = now(p.id);
    if (caso === 'outro aparelho removeu') cloud.photos.set(p.id, null);
    // Fecha o app: some tudo da memória, e o que volta é só o que estava gravado no aparelho.
    const { storage, name } = useTcheStore.persist.getOptions();
    expect(await awaitPersisted()).toBe(true);
    const gravado = await storage!.getItem(name!);
    st().resetDemo();
    expect(now(p.id).photo_pending ?? null).toBeNull();
    await awaitPersisted();
    await storage!.setItem(name!, gravado!);
    await act(async () => { await useTcheStore.persist.rehydrate(); });
    expect(now(p.id)).toMatchObject({ photo_path: ref, ...VISTA, photo_pending: antes.photo_pending });
    connect();
    if (!st().currentUserId) act(() => { st().login('8888'); });
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: caso === 'ninguém mexeu' ? 'done' : 'conflict' });
    expect(cloud.photos.get(p.id)).toBe(caso === 'ninguém mexeu' ? pathOf(p, ref.slice(4)) : null);
  });

  it('escolhida e removida sem internet, sem ter subido: a remoção sobe no próximo envio e encerra a pendência', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, `idb:${ID}`);
    choosePhoto(p.id, null);
    pull(cloud, p.id);
    expect(pendingPhotos(st().products).map((x) => x.id)).toEqual([p.id]);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(now(p.id)).toMatchObject({ photo_path: null, ...cloud.revisions.get(p.id), photo_pending: null });
  });

  it('GPT r3: o envio que deu tempo esgotado chega à nuvem atrasado, depois de a pessoa ter removido a foto: não a traz de volta', async () => {
    connect();
    const p = product();
    const cloud = fakeCloud(p);
    choosePhoto(p.id, await storePhoto(jpeg()));
    let atrasado = () => Promise.resolve(undefined as unknown);
    const perde: PhotoFetch = async (url, init) => {
      if (init.method !== 'PATCH') return cloud.fetch(url, init);
      atrasado = () => cloud.fetch(url, init);
      throw new TypeError('Failed to fetch');
    };
    expect(await sendProductPhoto(p.id, perde)).toMatchObject({ status: 'failed' });
    choosePhoto(p.id, null);
    pull(cloud, p.id);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    await atrasado();
    expect(cloud.photos.get(p.id)).toBeNull();
  });

  it('foto trocada ou removida enquanto a troca anterior era gravada: a mudança nova vale por cima da que chegou, sem conflito com ela mesma', async () => {
    connect();
    for (const depois of [null, await storePhoto(jpeg('nova'))]) {
      const p = product();
      patch(p.id, { photo_path: null, photo_pending: null });
      const cloud = fakeCloud(now(p.id));
      choosePhoto(p.id, await storePhoto(jpeg('velha')));
      let segundo: Promise<unknown> = Promise.resolve();
      const f: PhotoFetch = async (url, init) => {
        const res = await cloud.fetch(url, init);
        if (init.method === 'PATCH' && now(p.id).photo_path !== depois) { choosePhoto(p.id, depois); segundo = sendProductPhoto(p.id, cloud.fetch); }
        return res;
      };
      await sendProductPhoto(p.id, f);
      expect(await segundo).toEqual({ status: 'done' });
      const final = depois && pathOf(p, depois.slice(4));
      expect(cloud.photos.get(p.id)).toBe(final);
      expect(now(p.id)).toMatchObject({ photo_path: final, photo_pending: null });
    }
  });

  it('discardPhoto não apaga foto que o cadastro ainda usa', async () => {
    const p = product();
    const ref = await storePhoto(jpeg());
    patch(p.id, { photo_path: ref });
    await discardPhoto(ref);
    expect(disk.size).toBe(1);
    patch(p.id, { photo_path: null });
    await discardPhoto(ref);
    expect(disk.size).toBe(0);
  });

  it('cadastro que não gravou no aparelho: a foto antiga fica, porque ao reabrir o app ele volta apontando para ela', async () => {
    const p = product();
    const ref = await storePhoto(jpeg());
    patch(p.id, { photo_path: null });
    const save = vi.spyOn(useTcheStore.persist.getOptions().storage!, 'setItem').mockRejectedValue(new Error('disco cheio'));
    await discardPhoto(ref);
    expect(save).toHaveBeenCalled();
    expect(disk.size).toBe(1);
    save.mockRestore();
    await discardPhoto(ref);
    expect(disk.size).toBe(0);
  });
});

describe('GPT r1 P2-02: dois aparelhos mudam a foto do mesmo produto', () => {
  /** A (este aparelho) escolhe a foto sem internet; B troca ou remove, e a nuvem fica com a de B. */
  const conflito = async (deB: 'troca' | 'remove', deA: 'troca' | 'remove' = 'troca') => {
    connect();
    const p = product();
    patch(p.id, { photo_path: pathOf(p), ...VISTA });
    const cloud = fakeCloud(now(p.id));
    const ref = deA === 'troca' ? await storePhoto(jpeg('de A')) : null;
    choosePhoto(p.id, ref);
    cloud.offline = true;
    expect(await sendProductPhoto(p.id, cloud.fetch)).toMatchObject({ status: 'failed' });
    cloud.offline = false;
    const fotoB = deB === 'troca' ? pathOf(p, ID_B) : null;
    const daB = { photo_path: fotoB, ...DO_B };
    expect(await swapCloudPhoto(CFG, p.id, 4, { photo_path: fotoB, photo_change: V_B }, cloud.fetch)).toEqual(daB);
    return { p, cloud, ref, fotoB, daB };
  };

  it.each(['troca', 'remove'] as const)('B %s e sincroniza; A volta e envia: a de B fica na nuvem, a de A fica no aparelho e o conflito aparece', async (deB) => {
    const { p, cloud, ref, fotoB, daB } = await conflito(deB);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBe(fotoB);
    expect(now(p.id)).toMatchObject({ photo_path: ref, ...VISTA, photo_pending: { base: pathOf(p), cloud: daB } });
    expect(await readPhoto(ref!)).not.toBeNull();
    expect(photoConflicts(st().products).map((x) => x.id)).toEqual([p.id]);
    // Enquanto ninguém escolhe, nada é enviado de novo e a foto não pode ser trocada por cima.
    expect(pendingPhotos(st().products)).toEqual([]);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(st().saveProduct({ ...now(p.id), photo_path: null })).toMatchObject({ ok: false, error: expect.stringMatching(/Outro aparelho/) });
    expect(cloud.photos.get(p.id)).toBe(fotoB);
  });

  it('a leitura da nuvem, antes de qualquer envio, já mostra o conflito e não perde nenhuma das duas', async () => {
    const { p, cloud, ref, fotoB, daB } = await conflito('troca');
    pull(cloud, p.id);
    expect(now(p.id)).toMatchObject({ photo_path: ref, ...VISTA, photo_pending: { base: pathOf(p), cloud: daB } });
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBe(fotoB);
  });

  it('A removeu e B trocou: a foto de B não some', async () => {
    const { p, cloud, fotoB, daB } = await conflito('troca', 'remove');
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBe(fotoB);
    expect(now(p.id).photo_pending).toEqual({ id: ANY_ID, base: pathOf(p), cloud: daB });
  });

  it('os dois removeram: não há o que escolher', async () => {
    const { p, cloud } = await conflito('remove', 'remove');
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(now(p.id)).toMatchObject({ photo_path: null, photo_pending: null });
  });

  it('escolher a deste aparelho troca a que a pessoa viu; se B mudar outra vez antes do envio, pergunta de novo', async () => {
    const { p, cloud, ref } = await conflito('troca');
    await sendProductPhoto(p.id, cloud.fetch);
    expect(st().resolvePhotoConflict(p.id, 'mine').ok).toBe(true);
    await swapCloudPhoto(CFG, p.id, 5, { photo_path: null, photo_change: ID }, cloud.fetch);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'conflict' });
    expect(cloud.photos.get(p.id)).toBeNull();
    expect(st().resolvePhotoConflict(p.id, 'mine').ok).toBe(true);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBe(pathOf(p, ref!.slice(4)));
    expect(now(p.id).photo_pending).toBeNull();
    expect(st().resolvePhotoConflict(p.id, 'cloud')).toMatchObject({ ok: false });
  });

  it('ficou a do outro aparelho: a próxima troca daqui parte dela, sem novo conflito', async () => {
    const { p, cloud, daB } = await conflito('troca');
    await sendProductPhoto(p.id, cloud.fetch);
    expect(st().resolvePhotoConflict(p.id, 'cloud')).toMatchObject({ ok: true, data: { ...daB, photo_pending: null } });
    choosePhoto(p.id, null);
    expect(await sendProductPhoto(p.id, cloud.fetch)).toEqual({ status: 'done' });
    expect(cloud.photos.get(p.id)).toBeNull();
  });

  it('só quem edita o cardápio escolhe', async () => {
    const { p, cloud } = await conflito('troca');
    await sendProductPhoto(p.id, cloud.fetch);
    act(() => { st().logout(); st().login('1111'); });
    expect(st().resolvePhotoConflict(p.id, 'cloud')).toMatchObject({ ok: false });
    expect(photoConflicts(st().products)).toHaveLength(1);
  });

  it('na tela: as duas fotos lado a lado; usar a deste aparelho envia, usar a do outro apaga o arquivo daqui', async () => {
    for (const lado of ['Deste aparelho', 'Do outro aparelho']) {
      const { p, cloud, ref, fotoB } = await conflito('troca');
      vi.stubGlobal('fetch', cloud.fetch);
      render(<MenuAdmin />);
      fireEvent.click(screen.getByRole('button', { name: /Enviar fotos/ }));
      const caixa = await screen.findByRole('group', { name: `Escolher a foto de ${p.name}` });
      expect(screen.queryByRole('button', { name: /Enviar fotos/ })).toBeNull();
      await waitFor(() => expect(within(caixa).getByAltText('Deste aparelho').getAttribute('src')).toMatch(/^blob:/));
      expect(within(caixa).getByAltText('Do outro aparelho').getAttribute('src')).toBe(`${PUBLIC}${fotoB}`);
      fireEvent.click(within(within(caixa).getByRole('group', { name: lado })).getByRole('button', { name: 'Usar esta foto' }));
      const fica = lado === 'Deste aparelho' ? pathOf(p, ref!.slice(4)) : fotoB;
      await waitFor(() => expect(now(p.id)).toMatchObject({ photo_path: fica, photo_pending: null }));
      expect(cloud.photos.get(p.id)).toBe(fica);
      await waitFor(() => expect(disk.size).toBe(0));
      expect(screen.queryByRole('group', { name: `Escolher a foto de ${p.name}` })).toBeNull();
      cleanup();
    }
  });
});

describe('telas', () => {
  const openEditor = (p: Product) => { render(<MenuAdmin />); fireEvent.click(screen.getByRole('button', { name: `Editar ${p.name}` })); };
  const choose = (file = new File(['x'], 'prato.jpg', { type: 'image/jpeg' })) => fireEvent.change(screen.getByLabelText('Arquivo da foto'), { target: { files: [file] } });
  const saveBtn = () => screen.getByRole('button', { name: 'Salvar produto' });

  it('escolher, ver e salvar: a foto fica no aparelho e aparece no cartão do PDV; sem foto continua o ícone', async () => {
    vi.spyOn(photoLib, 'preparePhoto').mockResolvedValue(jpeg());
    const p = product();
    openEditor(p);
    expect(screen.queryByAltText('Foto do produto')).toBeNull();
    choose();
    expect((await screen.findByAltText('Foto do produto')).getAttribute('src')).toMatch(/^blob:/);
    expect(now(p.id).photo_path ?? null).toBeNull();
    fireEvent.click(saveBtn());
    await waitFor(() => expect(isLocalPhoto(now(p.id).photo_path)).toBe(true));
    expect(disk.size).toBe(1);
    cleanup();

    act(() => useTcheStore.setState({ categories: st().categories.map((c) => ({ ...c, sort_order: c.id === p.category_id ? 0 : 50 })) }));
    render(<PickupCounterScreen />);
    const tile = screen.getAllByRole('button').find((b) => b.textContent?.includes(p.name) && b.textContent.includes(p.code))!;
    expect(tile.querySelector('img')).not.toBeNull();
    const semFoto = st().products.find((x) => x.category_id === p.category_id && x.active && !x.sold_by_weight && x.id !== p.id)!;
    const outro = screen.getAllByRole('button').find((b) => b.textContent?.includes(semFoto.name) && b.textContent.includes(semFoto.code))!;
    expect(outro.querySelector('img')).toBeNull();
    expect(outro.querySelector('svg')).not.toBeNull();
  });

  it('remover só vale ao salvar, apaga o arquivo do aparelho, e fechar sem salvar não muda nada', async () => {
    const p = product();
    const ref = await storePhoto(jpeg());
    patch(p.id, { photo_path: ref });
    openEditor(p);
    fireEvent.click(screen.getByRole('button', { name: /Remover foto/ }));
    expect(screen.queryByAltText('Foto do produto')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(now(p.id).photo_path).toBe(ref);
    fireEvent.click(screen.getByRole('button', { name: `Editar ${p.name}` }));
    fireEvent.click(screen.getByRole('button', { name: /Remover foto/ }));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(now(p.id).photo_path).toBeNull());
    await waitFor(() => expect(disk.size).toBe(0));
  });

  it('foto que não abre avisa e não muda o cadastro; aparelho sem espaço não salva apontando para uma foto que não existe', async () => {
    const prep = vi.spyOn(photoLib, 'preparePhoto').mockRejectedValueOnce(new Error('Não foi possível abrir esta foto.'));
    const p = product();
    openEditor(p);
    choose();
    expect((await screen.findByRole('alert')).textContent).toMatch(/abrir esta foto/);
    prep.mockResolvedValueOnce(jpeg());
    choose();
    await screen.findByAltText('Foto do produto');
    diskFull = true;
    fireEvent.click(saveBtn());
    await screen.findByText(/guardar a foto neste aparelho/);
    expect(now(p.id).photo_path ?? null).toBeNull();
  });

  it('não dá para salvar enquanto a foto é preparada: o cadastro sairia com a foto antiga; se ela não abre, salvar volta', async () => {
    let ready: (b: Blob) => void = () => undefined;
    let fail: (e: Error) => void = () => undefined;
    vi.spyOn(photoLib, 'preparePhoto').mockImplementation(() => new Promise((ok, ko) => { ready = ok; fail = ko; }));
    const p = product();
    openEditor(p);
    choose();
    const waiting = screen.getByRole('button', { name: 'Preparando a foto…' }) as HTMLButtonElement;
    expect(waiting.disabled).toBe(true);
    fireEvent.click(waiting);
    expect(screen.getByRole('group', { name: 'Foto do produto' })).toBeTruthy();
    await act(async () => fail(new Error('Não foi possível abrir esta foto.')));
    expect((saveBtn() as HTMLButtonElement).disabled).toBe(false);
    choose();
    await act(async () => ready(jpeg()));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(isLocalPhoto(now(p.id).photo_path)).toBe(true));
  });

  it('cadastro recusado (código repetido) não deixa a foto sobrando no aparelho', async () => {
    vi.spyOn(photoLib, 'preparePhoto').mockResolvedValue(jpeg());
    const [p, outro] = st().products.filter((x) => x.active);
    openEditor(p!);
    choose();
    await screen.findByAltText('Foto do produto');
    fireEvent.change(screen.getByDisplayValue(p!.code), { target: { value: outro!.code } });
    fireEvent.click(saveBtn());
    await screen.findByText(/já é usado por outro produto/);
    await waitFor(() => expect(disk.size).toBe(0));
  });

  it('loja na nuvem: envia ao salvar; se falhar, avisa e o botão Enviar fotos resolve depois', async () => {
    connect();
    vi.spyOn(photoLib, 'preparePhoto').mockResolvedValue(jpeg());
    const p = product();
    const cloud = fakeCloud(p);
    cloud.offline = true;
    vi.stubGlobal('fetch', cloud.fetch);
    openEditor(p);
    choose();
    await screen.findByAltText('Foto do produto');
    fireEvent.click(saveBtn());
    await waitFor(() => expect(toasts()).toMatch(/está só neste aparelho\. Sem internet\./));
    expect(screen.getByText(/1 troca de foto está só neste aparelho/)).toBeTruthy();
    cloud.offline = false;
    fireEvent.click(screen.getByRole('button', { name: /Enviar fotos/ }));
    await waitFor(() => expect(now(p.id).photo_pending).toBeNull());
    expect(cloud.photos.get(p.id)).toBe(now(p.id).photo_path);
    expect(screen.queryByText(/só neste aparelho\. Os outros/)).toBeNull();
    expect(toasts()).toMatch(/Foto enviada para a nuvem/);
  });

  it('remover na loja da nuvem sobe ao salvar', async () => {
    connect();
    const p = product();
    patch(p.id, { photo_path: pathOf(p) });
    const cloud = fakeCloud(now(p.id));
    vi.stubGlobal('fetch', cloud.fetch);
    openEditor(p);
    fireEvent.click(screen.getByRole('button', { name: /Remover foto/ }));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(cloud.photos.get(p.id)).toBeNull());
    await waitFor(() => expect(now(p.id)).toMatchObject({ photo_path: null, photo_pending: null }));
  });

  it('outro aparelho muda a foto com o cadastro aberto: a tela avisa e só salva por cima no segundo toque', async () => {
    vi.spyOn(photoLib, 'preparePhoto').mockResolvedValue(jpeg());
    const p = product();
    patch(p.id, { photo_path: pathOf(p) });
    openEditor(p);
    choose();
    await waitFor(() => expect(screen.getByAltText('Foto do produto').getAttribute('src')).toMatch(/^blob:/));
    patch(p.id, { photo_path: pathOf(p, ID_B), ...DO_B });
    fireEvent.click(saveBtn());
    await screen.findByText(/Outro aparelho mudou a foto deste produto enquanto/);
    expect(now(p.id).photo_path).toBe(pathOf(p, ID_B));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(now(p.id).photo_pending).toEqual({ id: ANY_ID, base: pathOf(p, ID_B) }));
  });

  it.each(['troca', 'remove', 'troca e remove'] as const)('GPT r2 P2-94-R2-01: B %s a foto enquanto a daqui é gravada no aparelho: a de B fica até a pessoa confirmar', async (deB) => {
    vi.spyOn(photoLib, 'preparePhoto').mockResolvedValue(jpeg('de A'));
    const grava = photoLib.storePhoto;
    let solta = () => undefined as void;
    vi.spyOn(photoLib, 'storePhoto').mockImplementation(async (b) => { await new Promise<void>((r) => { solta = r; }); return grava(b); });
    connect();
    const p = product();
    // "Troca e remove": o produto já estava sem foto, e volta a estar. Só a troca gravada com ela mostra que outro aparelho mexeu.
    if (deB !== 'troca e remove') patch(p.id, { photo_path: pathOf(p), ...VISTA });
    const cloud = fakeCloud(now(p.id));
    vi.stubGlobal('fetch', cloud.fetch);
    openEditor(now(p.id));
    choose();
    await waitFor(() => expect(screen.getByAltText('Foto do produto').getAttribute('src')).toMatch(/^blob:/));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(photoLib.storePhoto).toHaveBeenCalledTimes(1));
    const fotoB = deB === 'troca' ? pathOf(p, ID_B) : null;
    if (deB === 'troca e remove') cloud.photos.set(p.id, pathOf(p, ID_B));
    cloud.photos.set(p.id, fotoB);
    pull(cloud, p.id);
    await act(async () => { solta(); });
    await screen.findByText(/Outro aparelho mudou a foto deste produto/);
    expect(now(p.id)).toMatchObject({ photo_path: fotoB, photo_pending: null });
    expect(cloud.photos.get(p.id)).toBe(fotoB);
    await waitFor(() => expect(disk.size).toBe(0));
    // Confirmou, já sabendo da mudança: agora a daqui vale por cima.
    fireEvent.click(saveBtn());
    await waitFor(() => expect(photoLib.storePhoto).toHaveBeenCalledTimes(2));
    await act(async () => { solta(); });
    await waitFor(() => expect(cloud.photos.get(p.id)).not.toBe(fotoB));
    await waitFor(() => expect(now(p.id)).toMatchObject({ photo_path: cloud.photos.get(p.id), photo_pending: null }));
  });

  it('com o conflito aberto, o cadastro mostra o aviso e não deixa trocar nem remover a foto', async () => {
    connect();
    const p = product();
    patch(p.id, { photo_path: `idb:${ID}`, photo_pending: { id: ID, base: null, cloud: { photo_path: pathOf(p, ID_B), ...DO_B } } });
    openEditor(p);
    const campo = within(screen.getByRole('group', { name: 'Foto do produto' }));
    expect(campo.getByText(/Escolha qual fica, na lista de produtos/)).toBeTruthy();
    for (const b of campo.getAllByRole('button')) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it('foto da nuvem que não abre (sem internet) vira o ícone e tenta de novo quando a internet volta', () => {
    connect();
    const p = product();
    render(<ProductPhoto photo={pathOf(p)} fallback={<i data-testid="icone" />} />);
    fireEvent.error(document.querySelector('img')!);
    expect(screen.getByTestId('icone')).toBeTruthy();
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(document.querySelector('img')?.getAttribute('src')).toBe(`${PUBLIC}${pathOf(p)}`);
  });

  it('arquivo que sumiu do aparelho mostra o ícone', async () => {
    const ref = await storePhoto(jpeg());
    await deletePhoto(ref);
    render(<ProductPhoto photo={ref} fallback={<i data-testid="icone" />} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('icone')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });
});

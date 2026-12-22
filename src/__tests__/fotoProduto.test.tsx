// @vitest-environment jsdom
/** Foto do produto: cadastro (escolher, trocar, remover), aparelho, envio para a nuvem, leitura da nuvem e PDV. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { useToast } from '../components/ui';
import { MenuAdmin } from '../screens/admin/MenuAdmin';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import { ProductPhoto } from '../components/ProductPhoto';
import * as photoLib from '../lib/productPhoto';
import { checkPhotoFile, deletePhoto, fitPhoto, isCloudPhotoUrl, isLocalPhoto, isValidPhotoRef, readPhoto, storePhoto, uploadPhoto } from '../lib/productPhoto';
import { discardPhoto, pendingPhotos, sendProductPhoto } from '../lib/productPhotoSync';
import { buildSyncRequest } from '../lib/sync/supabaseSync';
import { MERGE, mergeRows } from '../lib/sync/cloudPull';
import type { Product, SyncEvent } from '../types';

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
const cloudUrl = (p: Product, photoId = ID) => `https://loja.test/storage/v1/object/public/product-photos/${p.tenant_id}/${p.id}/${photoId}.jpg`;
const patch = (id: string, change: Partial<Product>) => act(() => useTcheStore.setState({ products: st().products.map((p) => (p.id === id ? { ...p, ...change } : p)) }));
const connect = () => act(() => useTcheStore.setState({
  cloud: { url: CFG.url, anon_key: CFG.anonKey, email: 'loja@teste', access_token: 'jwt', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, tenant_id: st().tenant.id },
}));
const lastProductEvent = () => [...st().outbox].reverse().find((e) => e.table === 'products')!;
const body = (e: SyncEvent) => JSON.parse(buildSyncRequest(e, CFG).body!) as Record<string, unknown>;
const okFetch = () => vi.fn(async () => ({ ok: true, status: 200, text: async () => '{}' }));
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
  it('só aceita link do bucket, na pasta da loja e do próprio produto (mesma regra do banco)', () => {
    const p = product();
    expect(isCloudPhotoUrl(cloudUrl(p), p.tenant_id, p.id)).toBe(true);
    for (const bad of [
      'https://site.com/foto.jpg',
      cloudUrl(p).replace('https:', 'http:'),
      cloudUrl(p).replace(p.tenant_id, ID),
      cloudUrl(p).replace(p.id, ID),
      cloudUrl(p).replace('.jpg', '.svg'),
      `${cloudUrl(p)}?x=1`,
      cloudUrl(p).replace('https://loja.test', 'https://loja.test/redir?u='),
    ]) expect(isCloudPhotoUrl(bad, p.tenant_id, p.id), bad).toBe(false);
    expect(isValidPhotoRef(null, p.tenant_id, p.id)).toBe(true);
    expect(isValidPhotoRef(`idb:${ID}`, p.tenant_id, p.id)).toBe(true);
    expect(isValidPhotoRef('idb:qualquer', p.tenant_id, p.id)).toBe(false);
  });
});

describe('cadastro no store', () => {
  const draft = (p: Product) => ({ ...p, description: p.description, id: p.id });

  it('salvar sem falar da foto mantém a que existe; foto inválida é recusada; sem permissão não troca', () => {
    const p = product();
    patch(p.id, { photo_url: cloudUrl(p) });
    const { photo_url: _drop, ...semFoto } = draft(now(p.id));
    expect(st().saveProduct({ ...semFoto, name: 'Outro nome' })).toMatchObject({ ok: true, data: { photo_url: cloudUrl(p) } });
    expect(st().saveProduct({ ...draft(p), photo_url: 'https://site.com/x.jpg' })).toMatchObject({ ok: false });
    expect(now(p.id).photo_url).toBe(cloudUrl(p));
    st().logout();
    st().login('1111');
    expect(st().saveProduct({ ...draft(p), photo_url: null })).toMatchObject({ ok: false });
    // Com a foto pendente certa: quem recusa é a permissão, não a conferência da foto.
    patch(p.id, { photo_url: `idb:${ID}` });
    expect(st().setProductPhotoUrl(p.id, `idb:${ID}`, cloudUrl(p))).toMatchObject({ ok: false });
    expect(now(p.id).photo_url).toBe(`idb:${ID}`);
  });

  it('foto só do aparelho nunca sobe: nem na criação, nem na atualização, nem no reenvio por upsert', () => {
    const p = product();
    const novo = st().saveProduct({ ...draft(p), id: undefined, code: 'FOTO1', name: 'Com foto', photo_url: `idb:${ID}` });
    expect(novo.ok).toBe(true);
    expect(lastProductEvent().op).toBe('INSERT');
    expect(body(lastProductEvent())).not.toHaveProperty('photo_url');
    st().saveProduct({ ...draft(p), photo_url: `idb:${ID}` });
    const req = buildSyncRequest(lastProductEvent(), CFG);
    expect(req.body).not.toContain('photo_url');
    expect(req.fallback!.body).not.toContain('photo_url');
    expect(req.body).not.toContain('idb:');
  });

  it('trocar preço ou esgotar não manda photo_url: outro aparelho não apaga a foto que ainda não baixou', () => {
    const p = product();
    st().saveProduct({ ...draft(p), price: p.price + 1 });
    expect(body(lastProductEvent())).toMatchObject({ price: p.price + 1 });
    expect(body(lastProductEvent())).not.toHaveProperty('photo_url');
    st().setProductAvailable(p.id, false);
    expect(body(lastProductEvent())).not.toHaveProperty('photo_url');
  });

  it('remover a foto manda photo_url nulo junto com o resto do cadastro', () => {
    const p = product();
    patch(p.id, { photo_url: cloudUrl(p) });
    st().saveProduct({ ...draft(p), name: 'Sem foto', photo_url: null });
    expect(body(lastProductEvent())).toMatchObject({ name: 'Sem foto', photo_url: null });
  });

  it('a leitura da nuvem traz a foto dos outros, e mantém a daqui que ainda não subiu', () => {
    const p = product();
    const cloud = { ...p, name: 'Nome da nuvem', photo_url: cloudUrl(p) };
    expect(mergeRows([p], [cloud], new Set(), MERGE.products)[0]).toMatchObject({ name: 'Nome da nuvem', photo_url: cloudUrl(p) });
    expect(mergeRows([{ ...p, photo_url: `idb:${ID}` }], [cloud], new Set(), MERGE.products)[0]).toMatchObject({ name: 'Nome da nuvem', photo_url: `idb:${ID}` });
    expect(mergeRows([{ ...p, photo_url: cloudUrl(p) }], [{ ...cloud, photo_url: null }], new Set(), MERGE.products)[0]!.photo_url).toBeNull();
  });
});

describe('envio para a nuvem', () => {
  it('sobe na pasta da loja e do produto, troca a referência, manda só a foto na fila e apaga o arquivo do aparelho', async () => {
    connect();
    const p = product();
    const ref = await storePhoto(jpeg());
    patch(p.id, { photo_url: ref });
    const f = okFetch();
    expect(await sendProductPhoto(p.id, f)).toBeNull();
    const [url, init] = f.mock.calls[0] as unknown as [string, { method: string; headers: Record<string, string>; body: Blob }];
    expect(url).toBe(`https://loja.test/storage/v1/object/product-photos/${p.tenant_id}/${p.id}/${ref.slice(4)}.jpg`);
    expect(init.headers).toMatchObject({ Authorization: 'Bearer jwt', 'Content-Type': 'image/jpeg' });
    expect(init.headers).not.toHaveProperty('x-upsert');
    expect(now(p.id).photo_url).toBe(cloudUrl(p, ref.slice(4)));
    expect(body(lastProductEvent())).toEqual({ photo_url: cloudUrl(p, ref.slice(4)) });
    // Produto que a nuvem não conhece (criação recusada antes): o reenvio leva a linha inteira, com a foto.
    expect(JSON.parse(buildSyncRequest(lastProductEvent(), CFG).fallback!.body!)).toMatchObject({ id: p.id, name: p.name, photo_url: cloudUrl(p, ref.slice(4)) });
    await waitFor(() => expect(disk.size).toBe(0));
  });

  it('dois pedidos ao mesmo tempo sobem uma vez só', async () => {
    connect();
    const p = product();
    patch(p.id, { photo_url: await storePhoto(jpeg()) });
    const f = okFetch();
    expect(await Promise.all([sendProductPhoto(p.id, f), sendProductPhoto(p.id, f)])).toEqual([null, null]);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('sem internet, recusa da nuvem e loja sem nuvem: a foto continua no aparelho e no cadastro, e o motivo volta', async () => {
    const p = product();
    const ref = await storePhoto(jpeg());
    patch(p.id, { photo_url: ref });
    expect(await sendProductPhoto(p.id, okFetch())).toMatch(/não está conectada/);
    connect();
    expect(await sendProductPhoto(p.id, vi.fn(async () => { throw new TypeError('Failed to fetch'); }))).toBe('Sem internet.');
    expect(await sendProductPhoto(p.id, vi.fn(async () => ({ ok: false, status: 403, text: async () => 'row-level security' })))).toMatch(/HTTP 403/);
    expect(now(p.id).photo_url).toBe(ref);
    expect(await readPhoto(ref)).not.toBeNull();
    expect(pendingPhotos(st().products).map((x) => x.id)).toEqual([p.id]);
    expect(st().outbox).toEqual([]);
  });

  it('resposta perdida: o reenvio encontra o arquivo já lá e vale como enviado', async () => {
    const p = product();
    for (const res of [{ status: 409, text: '' }, { status: 400, text: '{"statusCode":"409","error":"Duplicate","message":"The resource already exists"}' }]) {
      await expect(uploadPhoto(CFG, p, `idb:${ID}`, jpeg(), async () => ({ ok: false, status: res.status, text: async () => res.text }))).resolves.toBe(cloudUrl(p));
    }
    await expect(uploadPhoto(CFG, p, `idb:${ID}`, jpeg(), async () => ({ ok: false, status: 413, text: async () => 'Payload too large' }))).rejects.toThrow(/413/);
  });

  it('foto trocada enquanto a anterior subia: vale a nova, e a que subiu não entra no cadastro', async () => {
    connect();
    const p = product();
    patch(p.id, { photo_url: await storePhoto(jpeg('velha')) });
    const nova = await storePhoto(jpeg('nova'));
    const f = vi.fn(async () => { patch(p.id, { photo_url: nova }); return { ok: true, status: 200, text: async () => '' }; });
    expect(await sendProductPhoto(p.id, f)).toBeNull();
    expect(now(p.id).photo_url).toBe(nova);
    expect(st().outbox).toEqual([]);
  });

  it('discardPhoto não apaga foto que o cadastro ainda usa', async () => {
    const p = product();
    const ref = await storePhoto(jpeg());
    patch(p.id, { photo_url: ref });
    await discardPhoto(ref);
    expect(disk.size).toBe(1);
    patch(p.id, { photo_url: null });
    await discardPhoto(ref);
    expect(disk.size).toBe(0);
  });

  it('cadastro que não gravou no aparelho: a foto antiga fica, porque ao reabrir o app ele volta apontando para ela', async () => {
    const p = product();
    const ref = await storePhoto(jpeg());
    patch(p.id, { photo_url: null });
    const save = vi.spyOn(useTcheStore.persist.getOptions().storage!, 'setItem').mockRejectedValue(new Error('disco cheio'));
    await discardPhoto(ref);
    expect(save).toHaveBeenCalled();
    expect(disk.size).toBe(1);
    save.mockRestore();
    await discardPhoto(ref);
    expect(disk.size).toBe(0);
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
    expect(now(p.id).photo_url ?? null).toBeNull();
    fireEvent.click(saveBtn());
    await waitFor(() => expect(isLocalPhoto(now(p.id).photo_url)).toBe(true));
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
    patch(p.id, { photo_url: ref });
    openEditor(p);
    fireEvent.click(screen.getByRole('button', { name: /Remover foto/ }));
    expect(screen.queryByAltText('Foto do produto')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(now(p.id).photo_url).toBe(ref);
    fireEvent.click(screen.getByRole('button', { name: `Editar ${p.name}` }));
    fireEvent.click(screen.getByRole('button', { name: /Remover foto/ }));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(now(p.id).photo_url).toBeNull());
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
    expect(now(p.id).photo_url ?? null).toBeNull();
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
    await waitFor(() => expect(isLocalPhoto(now(p.id).photo_url)).toBe(true));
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
    const net = vi.fn(async (): Promise<unknown> => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('fetch', net);
    const p = product();
    openEditor(p);
    choose();
    await screen.findByAltText('Foto do produto');
    fireEvent.click(saveBtn());
    await waitFor(() => expect(toasts()).toMatch(/está só neste aparelho\. Sem internet\./));
    expect(screen.getByText(/1 foto está só neste aparelho/)).toBeTruthy();
    net.mockResolvedValue({ ok: true, status: 200, text: async () => '{}' });
    fireEvent.click(screen.getByRole('button', { name: /Enviar fotos/ }));
    await waitFor(() => expect(now(p.id).photo_url).toMatch(/^https:/));
    expect(screen.queryByText(/só neste aparelho\. Os outros/)).toBeNull();
    expect(toasts()).toMatch(/Foto enviada para a nuvem/);
  });

  it('link que não abre (sem internet) vira o ícone e tenta de novo quando a internet volta', () => {
    render(<ProductPhoto photo="https://loja.test/x.jpg" fallback={<i data-testid="icone" />} />);
    fireEvent.error(document.querySelector('img')!);
    expect(screen.getByTestId('icone')).toBeTruthy();
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(document.querySelector('img')?.getAttribute('src')).toBe('https://loja.test/x.jpg');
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

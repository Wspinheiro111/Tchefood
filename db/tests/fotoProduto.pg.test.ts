/**
 * Foto do produto (db/schema_foto_produto.sql) no banco de verdade: a coluna, a troca condicional da foto entre dois
 * aparelhos, a fila dos cadastros, a leitura deles e a regra de gravação do bucket product-photos.
 * O schema storage do Supabase é montado aqui só com o que a migration usa.
 * Rodar: TCHEFOOD_PG=/var/tmp/tfpg:5499:postgres npx vitest run db/tests/fotoProduto.pg.test.ts
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { flushOutbox } from '../../src/lib/sync/supabaseSync';
import { fetchCloudSnapshot } from '../../src/lib/sync/cloudPull';
import { swapCloudPhoto, type PhotoFetch } from '../../src/lib/productPhoto';
import type { Product, SyncEvent } from '../../src/types';
import { createSupabaseLikeDb, pgTargetFromEnv, postgrestFetch, psql, psqlFile } from './postgrestEmulator';

const target = pgTargetFromEnv();
const DB = 'tchefood_foto_produto_test';
const ROOT = join(__dirname, '..', '..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CATEGORY = '33333333-3333-4333-8333-333333333333';
const PRODUCT = '44444444-4444-4444-8444-444444444444';
const PHOTO = '0b8f1c52-6a1e-4c0a-9d3b-3f0f6a3c1d11';
const CFG = { url: 'http://cloud.test', anonKey: 'anon', accessToken: 'token' };

const path = (tenant = TENANT, product = PRODUCT, photo = PHOTO) => `${tenant}/${product}/${photo}.jpg`;
/** Outras duas fotos do mesmo produto. */
const DE_A = path(TENANT, PRODUCT, PHOTO.replace('0b8f', 'aaaa'));
const DE_B = path(TENANT, PRODUCT, PHOTO.replace('0b8f', 'bbbb'));

function sql(q: string): string {
  const r = psql(target!, q, DB);
  if (!r.ok) throw new Error(r.message ?? 'sql');
  return r.out;
}
/** Como o aparelho: papel authenticated com a loja no token. */
const asDevice = (q: string, tenant = TENANT) =>
  psql(target!, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"tenant_id":"${tenant}","sub":"device"}', true) \\g /dev/null\n ${q} COMMIT;`, DB);
const saved = () => sql(`SELECT coalesce(photo_path, 'NULL') || '|' || name || '|' || price FROM products WHERE id = '${PRODUCT}'`);

const row = (over: Partial<Product> = {}): Product => ({
  id: PRODUCT, tenant_id: TENANT, category_id: CATEGORY, code: '101', name: 'Picanha', description: null, price: 89.9, sector: 'GRILL', available: true,
  requires_meat_doneness: false, allows_half_and_half: false, ncm: '21069090', cfop: '5102', csosn_cst: '102', unit: 'UN', cost_price: 0, stock_quantity: 0,
  barcode: null, active: true, created_at: '2026-12-22T12:00:00.000Z', sold_by_weight: false, tare_weight_grams: 0, is_combo: false, photo_path: null, ...over,
});
let seq = 0;
const event = (op: SyncEvent['op'], p: Product, extra: Partial<SyncEvent> = {}): SyncEvent => ({
  id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, table: 'products', op, row_id: p.id, payload: { ...p }, created_at: '2026-12-22T12:00:00.000Z', ...extra,
} as SyncEvent);
const device = (tenant = TENANT) => postgrestFetch(target!, DB, { role: 'authenticated', tenant_id: tenant, sub: 'device' }) as PhotoFetch;
const swap = (base: string | null, next: string | null, tenant = TENANT, product = PRODUCT) => swapCloudPhoto(CFG, product, base, next, device(tenant));
const send = async (e: SyncEvent) => (await flushOutbox([e], CFG, postgrestFetch(target!, DB, { role: 'authenticated', tenant_id: TENANT, sub: 'device' }), 10_000)).rejected;

describe.skipIf(!target)('foto do produto com o banco real', () => {
  beforeAll(() => {
    createSupabaseLikeDb(target!, DB);
    sql(`CREATE SCHEMA storage; GRANT USAGE ON SCHEMA storage TO authenticated, anon;
         CREATE TABLE storage.buckets (id TEXT PRIMARY KEY, name TEXT, public BOOLEAN, file_size_limit BIGINT, allowed_mime_types TEXT[]);
         CREATE TABLE storage.objects (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id TEXT, name TEXT, UNIQUE (bucket_id, name));
         ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
         GRANT ALL ON storage.objects TO authenticated, anon;
         CREATE FUNCTION storage.foldername(name TEXT) RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;`);
    psqlFile(target!, join(ROOT, 'db', 'schema.sql'), DB);
    const dir = join(ROOT, 'supabase', 'migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) psqlFile(target!, join(dir, f), DB);
    sql(`INSERT INTO tenants (id, name, legal_name, cnpj) VALUES ('${TENANT}', 'Loja', 'Loja Ltda', '11222333000181'), ('${OTHER}', 'Outra', 'Outra Ltda', '45723174000110');
         INSERT INTO categories (id, tenant_id, name, sort_order, active) VALUES ('${CATEGORY}', '${TENANT}', 'Carnes', 1, TRUE);`);
  }, 120_000);

  it('a migration roda de novo sem erro e sem perder a foto', async () => {
    expect(await send(event('INSERT', row({ photo_path: `idb:${PHOTO}`, photo_pending: { base: null } })))).toEqual([]);
    expect(saved()).toBe('NULL|Picanha|89.90');
    expect(await swap(null, path())).toBe(path());
    psqlFile(target!, join(ROOT, 'db', 'schema_foto_produto.sql'), DB);
    expect(saved()).toBe(`${path()}|Picanha|89.90`);
    expect(sql(`SELECT public::text || '|' || file_size_limit || '|' || allowed_mime_types::text FROM storage.buckets WHERE id = 'product-photos'`)).toBe('true|1048576|{image/jpeg}');
  });

  it('o cadastro (preço, reenvio por upsert) nunca mexe na foto; a troca da foto não mexe no preço', async () => {
    expect(await send(event('UPDATE', row({ price: 95, photo_path: null })))).toEqual([]);
    expect(saved()).toBe(`${path()}|Picanha|95.00`);
    expect(await send(event('INSERT', row({ price: 96, photo_path: null, photo_pending: { base: path(), cloud: null } })))).toEqual([]);
    expect(saved()).toBe(`${path()}|Picanha|96.00`);
    const snap = await fetchCloudSnapshot(CFG, TENANT, postgrestFetch(target!, DB, { role: 'authenticated', tenant_id: TENANT, sub: 'device' }));
    expect(snap.products.find((p) => p.id === PRODUCT)?.photo_path).toBe(path());
  });

  it('GPT r1 P2-02: A e B partem da mesma foto; B troca (ou remove) antes, e o envio atrasado de A não apaga a mudança de B', async () => {
    expect(await swap(path(), DE_B)).toBe(DE_B);
    expect(await swap(path(), DE_A)).toBe(DE_B);
    expect(await swap(path(), null)).toBe(DE_B);
    expect(saved()).toBe(`${DE_B}|Picanha|96.00`);
    // A pessoa escolheu a de A sabendo da de B: agora ela parte da de B e vale.
    expect(await swap(DE_B, DE_A)).toBe(DE_A);
    // B remove; A, que ainda parte da antiga, não repõe a foto.
    expect(await swap(DE_A, null)).toBeNull();
    expect(await swap(DE_A, DE_B)).toBeNull();
    expect(saved()).toBe('NULL|Picanha|96.00');
    // Os dois põem a primeira foto: vale a que chegou antes.
    expect(await swap(null, DE_B)).toBe(DE_B);
    expect(await swap(null, DE_A)).toBe(DE_B);
    // Resposta perdida: repetir o mesmo envio encontra a própria foto lá.
    expect(await swap(null, DE_B)).toBe(DE_B);
  });

  it('as duas trocas ao mesmo tempo: só uma vale, e a outra fica sabendo', async () => {
    const update = (next: string) => `UPDATE products SET photo_path = '${next}' WHERE id = '${PRODUCT}' AND photo_path = '${DE_B}'`;
    const outra = spawn('psql', ['-h', target!.host, '-p', target!.port, '-U', target!.user, '-d', DB, '-X', '-q', '-c', `BEGIN; ${update(path())}; SELECT pg_sleep(1.5); COMMIT;`]);
    await new Promise((ok) => setTimeout(ok, 600));
    expect(await swap(DE_B, DE_A)).toBe(path());
    await new Promise((ok) => (outra.exitCode === null ? outra.on('exit', ok) : ok(null)));
    expect(saved()).toBe(`${path()}|Picanha|96.00`);
  });

  it('outra loja não troca nem vê a foto; produto que a nuvem não tem é dito como tal', async () => {
    expect(await swap(path(), DE_A, OTHER)).toBeUndefined();
    expect(saved()).toBe(`${path()}|Picanha|96.00`);
    expect(await swap(null, path(), TENANT, CATEGORY)).toBeUndefined();
  });

  it('GPT r1 P2-01: o banco recusa link (até com caminho e ids certos), foto de outra loja, de outro produto e idb:', async () => {
    const link = (host: string) => `https://${host}/storage/v1/object/public/product-photos/${path()}`;
    for (const bad of [link('site-de-fora.com'), link('loja.supabase.co'), `//site-de-fora.com/${path()}`, 'https://site.com/x.jpg', path(OTHER), path(TENANT, CATEGORY), path().replace('.jpg', '.svg'), `${path()}?a=1`, `${path()}\n`, `../${path()}`, path(TENANT, PRODUCT, '-'.repeat(36)), `idb:${PHOTO}`, '']) {
      const r = asDevice(`UPDATE products SET photo_path = '${bad}' WHERE id = '${PRODUCT}';`);
      expect(r.ok, bad).toBe(false);
      expect(r.message, bad).toMatch(/products_photo_path_check/);
      await expect(swap(path(), bad), bad).rejects.toThrow(/products_photo_path_check/);
    }
    expect(saved()).toBe(`${path()}|Picanha|96.00`);
  });

  it('bucket: o aparelho só inclui na pasta da própria loja, e não troca nem apaga arquivo', () => {
    const insert = (name: string, tenant = TENANT, bucket = 'product-photos') => asDevice(`INSERT INTO storage.objects (bucket_id, name) VALUES ('${bucket}', '${name}');`, tenant).ok;
    expect(insert(`${TENANT}/${PRODUCT}/${PHOTO}.jpg`)).toBe(true);
    expect(insert(`${TENANT}/${PRODUCT}/${PHOTO}.jpg`, OTHER)).toBe(false);
    expect(insert(`${PHOTO}.jpg`)).toBe(false);
    expect(insert(`${TENANT}/x.jpg`, TENANT, 'outro-bucket')).toBe(false);
    expect(asDevice(`UPDATE storage.objects SET name = '${TENANT}/x.jpg'; DELETE FROM storage.objects;`).ok).toBe(true);
    expect(sql('SELECT name FROM storage.objects')).toBe(`${TENANT}/${PRODUCT}/${PHOTO}.jpg`);
    const anon = psql(target!, `BEGIN; SET LOCAL ROLE anon; INSERT INTO storage.objects (bucket_id, name) VALUES ('product-photos', '${TENANT}/a/b.jpg'); COMMIT;`, DB);
    expect(anon.ok).toBe(false);
  });
});

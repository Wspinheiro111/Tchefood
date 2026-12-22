/**
 * Foto do produto (db/schema_foto_produto.sql) no banco de verdade: a coluna, a fila do aparelho pelo mesmo caminho do
 * app (PATCH e upsert do PostgREST), a leitura dos cadastros e a regra de gravação do bucket product-photos.
 * O schema storage do Supabase é montado aqui só com o que a migration usa.
 * Rodar: TCHEFOOD_PG=/var/tmp/tfpg:5499:postgres npx vitest run db/tests/fotoProduto.pg.test.ts
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { flushOutbox } from '../../src/lib/sync/supabaseSync';
import { fetchCloudSnapshot } from '../../src/lib/sync/cloudPull';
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

const url = (tenant = TENANT, product = PRODUCT, photo = PHOTO) => `https://loja.supabase.co/storage/v1/object/public/product-photos/${tenant}/${product}/${photo}.jpg`;

function sql(q: string): string {
  const r = psql(target!, q, DB);
  if (!r.ok) throw new Error(r.message ?? 'sql');
  return r.out;
}
/** Como o aparelho: papel authenticated com a loja no token. */
const asDevice = (q: string, tenant = TENANT) =>
  psql(target!, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"tenant_id":"${tenant}","sub":"device"}', true) \\g /dev/null\n ${q} COMMIT;`, DB);
const saved = () => sql(`SELECT coalesce(photo_url, 'NULL') || '|' || name || '|' || price FROM products WHERE id = '${PRODUCT}'`);

const row = (over: Partial<Product> = {}): Product => ({
  id: PRODUCT, tenant_id: TENANT, category_id: CATEGORY, code: '101', name: 'Picanha', description: null, price: 89.9, sector: 'GRILL', available: true,
  requires_meat_doneness: false, allows_half_and_half: false, ncm: '21069090', cfop: '5102', csosn_cst: '102', unit: 'UN', cost_price: 0, stock_quantity: 0,
  barcode: null, active: true, created_at: '2026-12-22T12:00:00.000Z', sold_by_weight: false, tare_weight_grams: 0, is_combo: false, photo_url: null, ...over,
});
let seq = 0;
const event = (op: SyncEvent['op'], p: Product, extra: Partial<SyncEvent> = {}): SyncEvent => ({
  id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, table: 'products', op, row_id: p.id, payload: { ...p }, created_at: '2026-12-22T12:00:00.000Z', ...extra,
} as SyncEvent);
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
    expect(await send(event('INSERT', row({ photo_url: url() })))).toEqual([]);
    psqlFile(target!, join(ROOT, 'db', 'schema_foto_produto.sql'), DB);
    expect(saved()).toBe(`${url()}|Picanha|89.90`);
    expect(sql(`SELECT public::text || '|' || file_size_limit || '|' || allowed_mime_types::text FROM storage.buckets WHERE id = 'product-photos'`)).toBe('true|1048576|{image/jpeg}');
  });

  it('outro aparelho troca o preço sem ter baixado a foto: ela fica; o envio da foto não mexe no preço', async () => {
    expect(await send(event('UPDATE', row({ price: 95, photo_url: null })))).toEqual([]);
    expect(saved()).toBe(`${url()}|Picanha|95.00`);
    const nova = url(TENANT, PRODUCT, PHOTO.replace('0b8f', '1c9a'));
    expect(await send(event('UPDATE', row({ price: 89.9, photo_url: nova }), { product_edit_fields: ['photo_url'] }))).toEqual([]);
    expect(saved()).toBe(`${nova}|Picanha|95.00`);
  });

  it('a leitura dos cadastros traz a foto; remover grava NULL', async () => {
    const snap = await fetchCloudSnapshot(CFG, TENANT, postgrestFetch(target!, DB, { role: 'authenticated', tenant_id: TENANT, sub: 'device' }));
    expect(snap.products.find((p) => p.id === PRODUCT)?.photo_url).toMatch(/^https:.*\.jpg$/);
    expect(await send(event('UPDATE', row({ price: 95, photo_url: null }), { product_edit_fields: Object.keys(row()) as Array<keyof Product> }))).toEqual([]);
    expect(saved()).toBe('NULL|Picanha|95.00');
  });

  it('foto só do aparelho sobe como produto sem foto, em vez de ser recusada', async () => {
    const id = PRODUCT.replace('4444', '5555');
    expect(await send(event('INSERT', row({ id, code: '102', photo_url: `idb:${PHOTO}` })))).toEqual([]);
    expect(sql(`SELECT coalesce(photo_url, 'NULL') FROM products WHERE id = '${id}'`)).toBe('NULL');
  });

  it('o banco recusa link de fora, de outra loja, de outro produto e idb:', () => {
    for (const bad of ['https://site.com/x.jpg', url(OTHER), url(TENANT, CATEGORY), url().replace('https:', 'http:'), url().replace('.jpg', '.svg'), `${url()}?a=1`, `idb:${PHOTO}`, '', `https://x.com/a b${url().slice(24)}`]) {
      const r = asDevice(`UPDATE products SET photo_url = '${bad}' WHERE id = '${PRODUCT}';`);
      expect(r.ok, bad).toBe(false);
      expect(r.message, bad).toMatch(/products_photo_url_check/);
    }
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

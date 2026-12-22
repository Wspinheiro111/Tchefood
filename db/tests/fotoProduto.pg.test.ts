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
/** Id de uma troca da foto. */
const v = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
/** A revisão que o banco contou e a troca que levou a ela. */
const revision = () => sql(`SELECT photo_revision || '|' || coalesce(photo_change::text, 'NULL') FROM products WHERE id = '${PRODUCT}'`);
const foto = (photo_path: string | null, photo_revision: number, photo_change: string | null) => ({ photo_path, photo_revision, photo_change });
/** Como o envio do aparelho: parte da revisão `seen` e grava a foto com o id desta troca. */
const swap = (seen: number, photo_path: string | null, photo_change: string, tenant = TENANT, product = PRODUCT) => swapCloudPhoto(CFG, product, seen, { photo_path, photo_change }, device(tenant));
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
    expect(await send(event('INSERT', row({ photo_path: `idb:${PHOTO}`, photo_revision: 7, photo_change: v(9), photo_pending: { id: v(9), base: null } })))).toEqual([]);
    expect(saved()).toBe('NULL|Picanha|89.90');
    expect(revision()).toBe('0|NULL');
    expect(await swap(0, path(), v(1))).toEqual(foto(path(), 1, v(1)));
    psqlFile(target!, join(ROOT, 'db', 'schema_foto_produto.sql'), DB);
    expect(revision()).toBe(`1|${v(1)}`);
    expect(saved()).toBe(`${path()}|Picanha|89.90`);
    expect(sql(`SELECT public::text || '|' || file_size_limit || '|' || allowed_mime_types::text FROM storage.buckets WHERE id = 'product-photos'`)).toBe('true|1048576|{image/jpeg}');
  });

  it('o cadastro (preço, reenvio por upsert) nunca mexe na foto; a troca da foto não mexe no preço', async () => {
    expect(await send(event('UPDATE', row({ price: 95, photo_path: null })))).toEqual([]);
    expect(saved()).toBe(`${path()}|Picanha|95.00`);
    expect(await send(event('INSERT', row({ price: 96, photo_path: null, photo_revision: 9, photo_change: v(8), photo_pending: { id: v(8), base: path(), cloud: foto(null, 9, v(7)) } })))).toEqual([]);
    expect(saved()).toBe(`${path()}|Picanha|96.00`);
    const snap = await fetchCloudSnapshot(CFG, TENANT, postgrestFetch(target!, DB, { role: 'authenticated', tenant_id: TENANT, sub: 'device' }));
    expect(snap.products.find((p) => p.id === PRODUCT)).toMatchObject({ price: 96, ...foto(path(), 1, v(1)) });
  });

  it('GPT r1 P2-02: A e B partem da mesma foto; B troca (ou remove) antes, e o envio atrasado de A não apaga a mudança de B', async () => {
    expect(await swap(1, DE_B, v(2))).toEqual(foto(DE_B, 2, v(2)));
    expect(await swap(1, DE_A, v(3))).toEqual(foto(DE_B, 2, v(2)));
    expect(await swap(1, null, v(3))).toEqual(foto(DE_B, 2, v(2)));
    expect(saved()).toBe(`${DE_B}|Picanha|96.00`);
    // A pessoa escolheu a de A sabendo da de B: agora ela parte da de B e vale.
    expect(await swap(2, DE_A, v(4))).toEqual(foto(DE_A, 3, v(4)));
    // B remove; A, que ainda parte da antiga, não repõe a foto.
    expect(await swap(3, null, v(5))).toEqual(foto(null, 4, v(5)));
    expect(await swap(3, DE_B, v(6))).toEqual(foto(null, 4, v(5)));
    expect(saved()).toBe('NULL|Picanha|96.00');
    // Os dois põem uma foto por cima da mesma remoção: vale a que chegou antes.
    expect(await swap(4, DE_B, v(7))).toEqual(foto(DE_B, 5, v(7)));
    expect(await swap(4, DE_A, v(8))).toEqual(foto(DE_B, 5, v(7)));
    // Resposta perdida: repetir o mesmo envio encontra a própria troca lá, na revisão seguinte à vista.
    expect(await swap(4, DE_B, v(7))).toEqual(foto(DE_B, 5, v(7)));
  });

  it('GPT r3 P2-94-R3-01: sem foto, foto de A (resposta perdida), B remove: repetir o envio de A não traz a foto de volta', async () => {
    expect(await swap(5, null, v(10))).toEqual(foto(null, 6, v(10)));
    expect(await swap(6, DE_A, v(11))).toEqual(foto(DE_A, 7, v(11)));
    expect(await swap(7, null, v(12))).toEqual(foto(null, 8, v(12)));
    expect(await swap(6, DE_A, v(11))).toEqual(foto(null, 8, v(12)));
    expect(saved()).toBe('NULL|Picanha|96.00');
    // Depois da escolha explícita, parte da remoção que a pessoa viu.
    expect(await swap(8, DE_B, v(13))).toEqual(foto(DE_B, 9, v(13)));
  });

  it('GPT r3: escolheu, o envio se atrasou e a pessoa removeu: "sem foto" também é uma troca, e o envio atrasado não vale mais', async () => {
    expect(await swap(9, null, v(20))).toEqual(foto(null, 10, v(20)));
    expect(await swap(10, null, v(21))).toEqual(foto(null, 11, v(21)));
    expect(await swap(10, DE_A, v(22))).toEqual(foto(null, 11, v(21)));
    expect(await swap(11, DE_B, v(23))).toEqual(foto(DE_B, 12, v(23)));
  });

  it('GPT r3: toda mudança da foto soma 1 na revisão, por qualquer caminho; preço e esgotado não', () => {
    const update = (set: string) => { expect(asDevice(`UPDATE products SET ${set} WHERE id = '${PRODUCT}';`).ok, set).toBe(true); return revision(); };
    // Preço, esgotado, a mesma foto de novo: fica como está. Apagar o id da troca não vale.
    for (const nada of ['price = 97', 'available = FALSE', `photo_path = '${DE_B}'`, 'photo_change = NULL', `photo_path = '${DE_B}', photo_change = NULL`]) expect(update(nada), nada).toBe(`12|${v(23)}`);
    // Quem muda a foto sem dizer o id da troca, com o de antes ou com NULL: o banco põe um novo.
    const vistos = [v(23)];
    [`photo_path = NULL`, `photo_path = '${DE_A}', photo_change = NULL`, 'photo_path = NULL, photo_change = photo_change', `photo_path = '${DE_B}', photo_change = '${v(15)}'`].forEach((muda, i) => {
      const [n, change] = update(muda).split('|');
      expect(n, muda).toBe(String(13 + i));
      expect(change, muda).toMatch(/^[0-9a-f-]{36}$/);
      expect(vistos, muda).not.toContain(change);
      vistos.push(change!);
    });
    expect(vistos.at(-1)).toBe(v(15));
    sql(`UPDATE products SET price = 96, available = TRUE WHERE id = '${PRODUCT}'`);
  });

  it('GPT r4 P2-94-R4-01: gravação direta (authenticated) não repõe uma revisão antiga, e o envio atrasado de A não apaga a foto de B', async () => {
    // A viu a revisão 16, da troca v15. B pôs outra foto: revisão 17.
    expect(await swap(16, DE_A, v(30))).toEqual(foto(DE_A, 17, v(30)));
    const direto = [
      ['photo_revision = 16', 17], ['photo_revision = NULL', 17], ['photo_revision = 0', 17], ['photo_revision = -1', 17], ['photo_revision = 9000000000000000000', 17],
      // Repor o id que A viu é uma troca nova: a revisão anda para a frente.
      [`photo_change = '${v(15)}'`, 18], [`photo_revision = 16, photo_change = '${v(30)}'`, 19],
      [`photo_path = '${path()}', photo_revision = 16, photo_change = '${v(15)}'`, 20], [`photo_path = '${DE_A}', photo_revision = 15`, 21],
    ] as const;
    for (const [set, n] of direto) {
      const r = asDevice(`UPDATE products SET ${set} WHERE id = '${PRODUCT}';`);
      expect(r.ok, `${set}: ${r.message}`).toBe(true);
      expect(revision().split('|')[0], set).toBe(String(n));
      const antes = saved();
      expect(await swap(16, DE_B, v(31)), set).toMatchObject({ photo_revision: n });
      expect(saved(), set).toBe(antes);
    }
    // Pelo PostgREST: PATCH e upsert levando a revisão no corpo.
    const rest = async (method: string, query: string, prefer: string, corpo: unknown) => {
      const res = await device()(`${CFG.url}/rest/v1/products${query}`, { method, headers: { apikey: 'anon', Authorization: 'Bearer token', 'Content-Type': 'application/json', Prefer: prefer }, body: JSON.stringify(corpo) });
      expect(res.ok, await res.text()).toBe(true);
    };
    await rest('PATCH', `?id=eq.${PRODUCT}`, 'return=minimal', { photo_revision: 16 });
    expect(revision().split('|')[0]).toBe('21');
    const { photo_pending: _p, ...inteiro } = row({ price: 96, photo_path: DE_A, photo_revision: 16, photo_change: v(15) });
    await rest('POST', '?on_conflict=id', 'resolution=merge-duplicates,return=minimal', inteiro);
    expect(revision()).toBe(`22|${v(15)}`);
    expect(await swap(16, DE_B, v(31))).toEqual(foto(DE_A, 22, v(15)));
    // Quem viu a de agora continua podendo trocar, e repetir o mesmo envio encontra a própria troca.
    expect(await swap(22, DE_B, v(32))).toEqual(foto(DE_B, 23, v(32)));
    expect(await swap(22, DE_B, v(32))).toEqual(foto(DE_B, 23, v(32)));
  });

  it('GPT r4: a revisão não recomeça: o produto não pode ser apagado e criado de novo, e o aparelho não desliga o gatilho', () => {
    for (const burla of [`DELETE FROM products WHERE id = '${PRODUCT}';`, `UPDATE products SET id = '${v(50)}', photo_path = NULL WHERE id = '${PRODUCT}';`, 'TRUNCATE products CASCADE;', 'ALTER TABLE products DISABLE TRIGGER trg_products_photo_revision;', "SET LOCAL session_replication_role = 'replica';"]) expect(asDevice(burla).ok, burla).toBe(false);
    expect(revision()).toBe(`23|${v(32)}`);
    // Criar um produto dizendo a revisão: o banco começa do zero (ou de 1, se ele já nasce com foto).
    const novo = (code: string, photo: string | null) => asDevice(`INSERT INTO products (id, tenant_id, category_id, code, name, price, sector, photo_path, photo_revision, photo_change)
      VALUES ('${v(Number(code))}', '${TENANT}', '${CATEGORY}', '${code}', 'Novo', 10, 'GRILL', ${photo ? `'${path(TENANT, v(Number(code)))}'` : 'NULL'}, 77, '${v(40)}');`);
    for (const [code, photo, quer] of [['901', null, '0|NULL'], ['902', 'com foto', `1|${v(40)}`]] as const) {
      const r = novo(code, photo);
      expect(r.ok, r.message ?? undefined).toBe(true);
      expect(sql(`SELECT photo_revision || '|' || coalesce(photo_change::text, 'NULL') FROM products WHERE code = '${code}'`)).toBe(quer);
    }
  });

  it('as duas trocas ao mesmo tempo: só uma vale, e a outra fica sabendo', async () => {
    const update = `UPDATE products SET photo_path = '${path()}', photo_change = '${v(16)}' WHERE id = '${PRODUCT}' AND photo_revision = 23`;
    const outra = spawn('psql', ['-h', target!.host, '-p', target!.port, '-U', target!.user, '-d', DB, '-X', '-q', '-c', `BEGIN; ${update}; SELECT pg_sleep(1.5); COMMIT;`]);
    await new Promise((ok) => setTimeout(ok, 600));
    expect(await swap(23, DE_A, v(17))).toEqual(foto(path(), 24, v(16)));
    await new Promise((ok) => (outra.exitCode === null ? outra.on('exit', ok) : ok(null)));
    expect(saved()).toBe(`${path()}|Picanha|96.00`);
  });

  it('outra loja não troca nem vê a foto; produto que a nuvem não tem é dito como tal', async () => {
    expect(await swap(24, DE_A, v(18), OTHER)).toBeUndefined();
    expect(saved()).toBe(`${path()}|Picanha|96.00`);
    expect(await swap(0, path(), v(18), TENANT, CATEGORY)).toBeUndefined();
  });

  it('GPT r1 P2-01: o banco recusa link (até com caminho e ids certos), foto de outra loja, de outro produto e idb:', async () => {
    const link = (host: string) => `https://${host}/storage/v1/object/public/product-photos/${path()}`;
    for (const bad of [link('site-de-fora.com'), link('loja.supabase.co'), `//site-de-fora.com/${path()}`, 'https://site.com/x.jpg', path(OTHER), path(TENANT, CATEGORY), path().replace('.jpg', '.svg'), `${path()}?a=1`, `${path()}\n`, `../${path()}`, path(TENANT, PRODUCT, '-'.repeat(36)), `idb:${PHOTO}`, '']) {
      const r = asDevice(`UPDATE products SET photo_path = '${bad}' WHERE id = '${PRODUCT}';`);
      expect(r.ok, bad).toBe(false);
      expect(r.message, bad).toMatch(/products_photo_path_check/);
      await expect(swap(24, bad, v(18)), bad).rejects.toThrow(/products_photo_path_check/);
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

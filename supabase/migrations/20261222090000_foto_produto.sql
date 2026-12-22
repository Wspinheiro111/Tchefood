-- Cópia de db/schema_foto_produto.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Tchê Food — foto do produto (cadastro, PDV e telas do cliente)
-- Aplicar depois de db/schema_financeiro.sql. Idempotente: pode rodar de novo.
-- Aplicar ANTES de publicar o app que usa a coluna: o aparelho lê e grava products.photo_url.
--
--  * products.photo_url: link público da foto, ou NULL (as telas mostram o ícone da categoria).
--    Só aceita arquivo do bucket product-photos, na pasta da própria loja e do próprio produto:
--    um link de fora (de outra loja, ou de um site que rastreia quem abre) é recusado.
--    A foto que ainda não subiu fica só no aparelho (idb:…) e nunca chega aqui.
--  * Bucket público product-photos no Supabase Storage: qualquer tela abre por link; o aparelho
--    só cria arquivo novo na pasta <tenant_id>/. Não troca nem apaga: a foto nova tem outro
--    nome, então o link pode ficar guardado no cache do navegador sem mostrar foto velha.
-- Espelhado em src/types.ts (Product.photo_url) e src/lib/productPhoto.ts (as mesmas regras).
-- =============================================================================

ALTER TABLE products ADD COLUMN IF NOT EXISTS photo_url TEXT;

ALTER TABLE products DROP CONSTRAINT IF EXISTS products_photo_url_check;
ALTER TABLE products ADD CONSTRAINT products_photo_url_check CHECK (
    photo_url IS NULL
    OR (length(photo_url) <= 500
        AND photo_url ~ ('^https://[^/[:space:]]+/storage/v1/object/public/product-photos/'
                         || tenant_id::text || '/' || id::text || '/[0-9a-f-]{36}\.jpg$'))
);

-- Supabase Storage: leitura pública por link; o aparelho só inclui na pasta da própria loja.
-- (Em Postgres sem o Supabase, como nos testes, o schema storage não existe e isto é pulado.)
DO $$
BEGIN
    IF to_regclass('storage.buckets') IS NULL THEN
        RETURN;
    END IF;
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES ('product-photos', 'product-photos', TRUE, 1048576, ARRAY['image/jpeg'])
    ON CONFLICT (id) DO NOTHING;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'product_photos_tenant_insert') THEN
        EXECUTE $p$
            CREATE POLICY product_photos_tenant_insert ON storage.objects FOR INSERT TO authenticated
            WITH CHECK (bucket_id = 'product-photos' AND (storage.foldername(name))[1] = tchefood_tenant()::text)
        $p$;
    END IF;
END $$;

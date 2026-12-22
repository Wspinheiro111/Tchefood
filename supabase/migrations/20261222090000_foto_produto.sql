-- Cópia de db/schema_foto_produto.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Tchê Food — foto do produto (cadastro, PDV e telas do cliente)
-- Aplicar depois de db/schema_financeiro.sql. Idempotente: pode rodar de novo.
-- Aplicar ANTES de publicar o app que usa a coluna: o aparelho lê e grava products.photo_path e photo_version.
--
--  * products.photo_path: caminho do arquivo no bucket product-photos, ou NULL (as telas mostram o ícone da
--    categoria). Só aceita <loja>/<produto>/<foto>.jpg da própria linha: nem link, nem foto de outra loja ou de
--    outro produto. O endereço quem monta é o app, com a nuvem em que a loja entrou: não há como gravar aqui um
--    site de fora para a tela abrir. A foto que ainda não subiu fica só no aparelho (idb:…) e nunca chega aqui.
--  * products.photo_version: id da troca que pôs a foto de agora (NULL = nunca houve troca). O aparelho cria o id e o
--    repete se precisar reenviar, então reconhece a própria troca quando a resposta se perde. O gatilho garante que
--    toda mudança de photo_path muda a versão, mesmo gravada por outro caminho, e que ela nunca volta a NULL. O
--    caminho não serve de versão porque "sem foto" se repete: foto posta e removida voltaria a parecer intocada.
--  * Quem grava é só src/lib/productPhotoSync.ts, com PATCH ?id=eq.<produto>&photo_version=eq.<versão que ele viu>: a
--    troca feita antes por outro aparelho não casa com o filtro e fica. O cadastro (preço, esgotado) nunca leva as
--    duas colunas.
--  * Bucket público product-photos no Supabase Storage: qualquer tela abre por link; o aparelho
--    só cria arquivo novo na pasta <tenant_id>/. Não troca nem apaga: a foto nova tem outro
--    nome, então o link pode ficar guardado no cache do navegador sem mostrar foto velha.
-- Espelhado em src/types.ts (Product.photo_path e photo_version) e src/lib/productPhoto.ts (as mesmas regras).
-- =============================================================================

ALTER TABLE products ADD COLUMN IF NOT EXISTS photo_path TEXT;

ALTER TABLE products DROP CONSTRAINT IF EXISTS products_photo_path_check;
ALTER TABLE products ADD CONSTRAINT products_photo_path_check CHECK (
    photo_path IS NULL
    OR photo_path ~ ('^' || tenant_id::text || '/' || id::text
                     || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$')
);

ALTER TABLE products ADD COLUMN IF NOT EXISTS photo_version UUID;

CREATE OR REPLACE FUNCTION tchefood_product_photo_version()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.photo_path IS NOT DISTINCT FROM OLD.photo_path THEN
        NEW.photo_version := COALESCE(NEW.photo_version, OLD.photo_version);
    ELSIF NEW.photo_version IS NULL OR NEW.photo_version = OLD.photo_version THEN
        NEW.photo_version := gen_random_uuid();
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_photo_version ON products;
CREATE TRIGGER trg_products_photo_version BEFORE UPDATE OF photo_path, photo_version ON products
    FOR EACH ROW EXECUTE FUNCTION tchefood_product_photo_version();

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

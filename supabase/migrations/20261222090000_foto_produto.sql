-- Cópia de db/schema_foto_produto.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Tchê Food — foto do produto (cadastro, PDV e telas do cliente)
-- Aplicar depois de db/schema_financeiro.sql. Idempotente: pode rodar de novo.
-- Aplicar ANTES de publicar o app que usa a coluna: o aparelho lê products.photo_path, photo_revision e photo_change.
--
--  * products.photo_path: caminho do arquivo no bucket product-photos, ou NULL (as telas mostram o ícone da
--    categoria). Só aceita <loja>/<produto>/<foto>.jpg da própria linha: nem link, nem foto de outra loja ou de
--    outro produto. O endereço quem monta é o app, com a nuvem em que a loja entrou: não há como gravar aqui um
--    site de fora para a tela abrir. A foto que ainda não subiu fica só no aparelho (idb:…) e nunca chega aqui.
--  * products.photo_revision: quantas vezes a foto deste produto mudou (0 = nunca). Só o gatilho escreve: soma 1 a cada
--    troca ou remoção e ignora o que vier no UPDATE ou no INSERT, então nenhuma gravação direta, nem pelo papel
--    authenticated, traz de volta um número que já passou. O caminho não serve de versão porque "sem foto" se repete:
--    foto posta e removida voltaria a parecer intocada.
--  * products.photo_change: id da troca que levou à revisão de agora (NULL = nunca houve). O aparelho cria o id e o
--    repete se precisar reenviar: com a resposta perdida, revisão vista + 1 com o id dele é a própria troca. Serve só
--    para isso; repetir um id antigo não abre caminho para envio nenhum, porque a revisão já é outra.
--  * Quem grava é só src/lib/productPhotoSync.ts, com PATCH ?id=eq.<produto>&photo_revision=eq.<revisão que ele viu>: a
--    troca feita antes por outro aparelho não casa com o filtro e fica. O cadastro (preço, esgotado) nunca leva as
--    três colunas.
--  * Bucket público product-photos no Supabase Storage: qualquer tela abre por link; o aparelho
--    só cria arquivo novo na pasta <tenant_id>/. Não troca nem apaga: a foto nova tem outro
--    nome, então o link pode ficar guardado no cache do navegador sem mostrar foto velha.
-- Espelhado em src/types.ts (Product.photo_path, photo_revision e photo_change) e src/lib/productPhoto.ts (as mesmas regras).
-- =============================================================================

ALTER TABLE products ADD COLUMN IF NOT EXISTS photo_path TEXT;

ALTER TABLE products DROP CONSTRAINT IF EXISTS products_photo_path_check;
ALTER TABLE products ADD CONSTRAINT products_photo_path_check CHECK (
    photo_path IS NULL
    OR photo_path ~ ('^' || tenant_id::text || '/' || id::text
                     || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$')
);

ALTER TABLE products ADD COLUMN IF NOT EXISTS photo_revision BIGINT NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS photo_change UUID;

CREATE OR REPLACE FUNCTION tchefood_product_photo_revision()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.photo_revision := CASE WHEN NEW.photo_path IS NULL THEN 0 ELSE 1 END;
        NEW.photo_change := CASE WHEN NEW.photo_path IS NULL THEN NULL ELSE COALESCE(NEW.photo_change, gen_random_uuid()) END;
        RETURN NEW;
    END IF;
    -- Com outro id, daria para criar um produto novo com o id antigo e a contagem recomeçaria (apagar já é proibido).
    IF NEW.id <> OLD.id THEN
        RAISE EXCEPTION 'O id do produto não muda.';
    END IF;
    NEW.photo_change := COALESCE(NEW.photo_change, OLD.photo_change);
    -- Mudou a foto sem dizer o id da troca (ou repetindo o de agora): o banco põe um novo.
    IF NEW.photo_path IS DISTINCT FROM OLD.photo_path AND NEW.photo_change IS NOT DISTINCT FROM OLD.photo_change THEN
        NEW.photo_change := gen_random_uuid();
    END IF;
    -- Remover o que já estava sem foto também é uma troca: é ela que barra um envio antigo que chegue atrasado.
    NEW.photo_revision := OLD.photo_revision + CASE WHEN NEW.photo_change IS DISTINCT FROM OLD.photo_change THEN 1 ELSE 0 END;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_photo_revision ON products;
CREATE TRIGGER trg_products_photo_revision BEFORE INSERT OR UPDATE OF id, photo_path, photo_revision, photo_change ON products
    FOR EACH ROW EXECUTE FUNCTION tchefood_product_photo_revision();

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

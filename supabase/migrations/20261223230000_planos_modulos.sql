-- Cópia de db/schema_planos_modulos.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Funções separadas por plano (pedido do Will, 23/12/2026: "modula tudo").
--
-- Cada função do sistema que não vem em todos os planos é um módulo, e cada plano é uma
-- lista de módulos. Trocar uma função de plano é incluir ou apagar uma linha de
-- platform_plan_modules, sem versão nova do aplicativo.
--
-- O aparelho lê só o plano da própria loja (tchefood_store_plan) e esconde o que não está
-- na lista. Loja sem assinatura, ou plano sem nenhuma linha aqui, fica com tudo liberado:
-- um cadastro esquecido nunca tira função de quem está trabalhando. Loja em teste, suspensa
-- ou com mensalidade atrasada continua com as funções do plano (quem suspende é a W9).
--
-- A cópia da lista no aplicativo (src/lib/plans/modules.ts) só serve à loja de demonstração;
-- src/__tests__/plansModules.test.ts confere que as duas e a página de vendas dizem o mesmo.
-- Roda de novo sem erro e sem desfazer uma troca feita depois (só semeia a tabela vazia).
-- =============================================================================

CREATE TABLE IF NOT EXISTS platform_plan_modules (
    plan_id VARCHAR(30) NOT NULL REFERENCES platform_plans(id) ON DELETE CASCADE,
    module VARCHAR(40) NOT NULL CHECK (module ~ '^[a-z][a-z0-9_]*$'),
    PRIMARY KEY (plan_id, module)
);

-- Número = plano em que a função começa (1 = R$ 99, 2 = R$ 199, 3 = R$ 299); os seguintes a incluem.
WITH funcoes(comeca_em, module) AS (VALUES
    (1, 'qr_mesa'),
    (1, 'pdv_senha'),
    (1, 'entrega_propria'),
    (1, 'impressoras'),
    (2, 'mapa_ambientes'),
    (2, 'dividir_conta'),
    (2, 'taxa_servico'),
    (2, 'cardapio_3d'),
    (2, 'balanca'),
    (2, 'tef'),
    (2, 'nfce'),
    (2, 'painel_dono'),
    (2, 'conciliacao'),
    (2, 'antifraude'),
    (2, 'avaliacao'),
    (2, 'financeiro'),
    (2, 'fechamento_anual'),
    (3, 'cartao_numerado'),
    (3, 'totem'),
    (3, 'painel_senhas'),
    (3, 'ficha_rapida'),
    (3, 'chopp'),
    (3, 'kds'),
    (3, 'delivery_apps'),
    (3, 'compras_estoque'),
    (3, 'taxas_recebiveis'),
    (3, 'cashback'),
    (3, 'cliente_sumido')
), planos(ordem, plan_id) AS (VALUES (1, 'bistro'), (2, 'salao-pro'), (3, 'rede-eventos'))
INSERT INTO platform_plan_modules (plan_id, module)
SELECT p.plan_id, f.module
  FROM planos p JOIN funcoes f ON f.comeca_em <= p.ordem
 WHERE NOT EXISTS (SELECT 1 FROM platform_plan_modules);

-- Módulos da loja: a lista do plano da assinatura. NULL = sem assinatura ou plano sem lista (tudo liberado).
-- Módulo avulso por loja, quando existir, entra aqui: o aparelho e o servidor só conhecem a lista.
CREATE OR REPLACE FUNCTION tchefood_tenant_modules(p_tenant UUID) RETURNS TEXT[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT array_agg(m.module::text ORDER BY m.module)
      FROM store_subscriptions s JOIN platform_plan_modules m ON m.plan_id = s.plan_id
     WHERE s.tenant_id = p_tenant;
$$;

-- Leitura do aparelho: o plano da loja do token e a lista dos planos à venda (sem preço, que é
-- negociado por loja), para a tela "Conheça os outros planos".
CREATE OR REPLACE FUNCTION tchefood_store_plan() RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_plan_id TEXT;
    v_plan_name TEXT;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).' USING ERRCODE = '42501';
    END IF;
    SELECT p.id, p.name INTO v_plan_id, v_plan_name
      FROM store_subscriptions s JOIN platform_plans p ON p.id = s.plan_id
     WHERE s.tenant_id = v_tenant;
    RETURN jsonb_build_object(
        'tenant_id', v_tenant,
        'plan_id', v_plan_id,
        'plan_name', v_plan_name,
        'modules', to_jsonb(tchefood_tenant_modules(v_tenant)),
        'plans', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'modules',
                       COALESCE((SELECT jsonb_agg(m.module ORDER BY m.module) FROM platform_plan_modules m WHERE m.plan_id = p.id), '[]'::jsonb))
                     ORDER BY p.sort_order, p.id)
              FROM platform_plans p WHERE p.active), '[]'::jsonb));
END;
$$;

ALTER TABLE platform_plan_modules ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        -- O aparelho não lê nem escreve a tabela: só recebe a lista da própria loja pela função.
        REVOKE ALL ON platform_plan_modules FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_tenant_modules(UUID) FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_store_plan() FROM PUBLIC, anon;
        GRANT EXECUTE ON FUNCTION tchefood_store_plan() TO authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON platform_plan_modules FROM service_role;
        -- As Edge Functions perguntam os módulos de uma loja antes de emitir ou cobrar.
        GRANT EXECUTE ON FUNCTION tchefood_tenant_modules(UUID) TO service_role;
    END IF;
END $$;

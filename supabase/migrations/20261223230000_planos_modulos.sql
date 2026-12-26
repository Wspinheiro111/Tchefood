-- Cópia de db/schema_planos_modulos.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Funções separadas por plano (pedido do Will, 23/12/2026: "modula tudo").
--
-- Cada função do sistema que não vem em todos os planos é um módulo, e cada plano é uma
-- lista de módulos. Trocar uma função de plano é incluir ou apagar uma linha de
-- platform_plan_modules, sem versão nova do aplicativo.
--
-- O aparelho lê só o plano da própria loja (tchefood_store_plan) e esconde o que não está
-- na lista. Três situações diferentes:
--   - loja sem assinatura, ou plano que nunca teve lista (modules_defined = false): tudo liberado,
--     porque um cadastro esquecido nunca tira função de quem está trabalhando;
--   - plano com lista: só o que está nela, mais a base do sistema;
--   - plano com a lista esvaziada (modules_defined = true, nenhuma linha): só a base do sistema.
-- Loja em teste, suspensa ou com mensalidade atrasada continua com as funções do plano (quem
-- suspende é a W9).
--
-- A nota fiscal acompanha a venda, não o plano de hoje: store_nfce_periods guarda, com o relógio
-- do servidor, quando cada loja teve a NFC-e. Todo aparelho compara o encerramento da venda com
-- esses períodos, então a loja que muda de plano termina de emitir o que vendeu antes, e dois
-- aparelhos decidem igual mesmo sincronizando em horas diferentes.
-- Hora da troca: a que o banco registra ao fazê-la, dentro da transação. Desfeita (rollback), não deixa período. A
-- leitura do aparelho espera a troca em andamento terminar (a mesma trava, compartilhada), então o que ela responde
-- sobre as horas passadas não muda mais, e o aparelho só pede nota nova com uma leitura feita depois da venda.
--
-- A cópia da lista no aplicativo (src/lib/plans/modules.ts) só serve à loja de demonstração;
-- src/__tests__/plansModules.test.ts confere que as duas e a página de vendas dizem o mesmo.
-- Roda de novo sem erro e sem desfazer uma troca feita depois (só semeia se nenhum plano tem lista).
-- =============================================================================

CREATE TABLE IF NOT EXISTS platform_plan_modules (
    plan_id VARCHAR(30) NOT NULL REFERENCES platform_plans(id) ON DELETE CASCADE,
    module VARCHAR(40) NOT NULL CHECK (module ~ '^[a-z][a-z0-9_]*$'),
    PRIMARY KEY (plan_id, module)
);

-- O plano já teve lista de funções? Fica true na primeira linha e não volta sozinho: tirar a última
-- função deixa a loja só com a base, em vez de liberar tudo. Plano que nasce sem função: true à mão.
-- Para voltar a liberar tudo num plano: apagar a lista dele e pôr false.
ALTER TABLE platform_plans ADD COLUMN IF NOT EXISTS modules_defined BOOLEAN NOT NULL DEFAULT FALSE;

-- Quando a loja teve a NFC-e no plano: [starts_at, ends_at). Loja sem nenhuma linha sempre teve.
CREATE TABLE IF NOT EXISTS store_nfce_periods (
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ CHECK (ends_at >= starts_at),
    PRIMARY KEY (tenant_id, starts_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS store_nfce_periods_open ON store_nfce_periods (tenant_id) WHERE ends_at IS NULL;

-- Módulos da loja: a lista do plano da assinatura. NULL = sem assinatura ou plano que nunca teve lista
-- (tudo liberado); vazia = plano só com a base. Módulo avulso por loja, quando existir, entra aqui: o
-- aparelho e o servidor só conhecem a lista.
CREATE OR REPLACE FUNCTION tchefood_tenant_modules(p_tenant UUID) RETURNS TEXT[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT CASE WHEN p.modules_defined THEN ARRAY(SELECT m.module::text FROM platform_plan_modules m WHERE m.plan_id = p.id ORDER BY m.module) END
      FROM store_subscriptions s JOIN platform_plans p ON p.id = s.plan_id
     WHERE s.tenant_id = p_tenant;
$$;

-- Acerta os períodos com o que as lojas têm agora (p_tenant NULL = todas). Uma mudança por vez no banco
-- inteiro: sem a trava, a troca de plano da loja e a troca da lista do mesmo plano, juntas, não se veriam.
-- A hora é tirada depois da trava, então os períodos ficam na ordem em que as mudanças valeram.
CREATE OR REPLACE FUNCTION tchefood_sync_nfce_periods(p_tenant UUID DEFAULT NULL) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_now TIMESTAMPTZ; v_t RECORD; v_last store_nfce_periods%ROWTYPE;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('tchefood_nfce_periods'));
    v_now := clock_timestamp();
    FOR v_t IN SELECT t.id, COALESCE('nfce' = ANY (tchefood_tenant_modules(t.id)), TRUE) AS has_nfce
                 FROM tenants t WHERE p_tenant IS NULL OR t.id = p_tenant LOOP
        SELECT * INTO v_last FROM store_nfce_periods WHERE tenant_id = v_t.id ORDER BY starts_at DESC LIMIT 1;
        IF NOT FOUND THEN
            -- Até aqui a loja tinha tudo: o que ela vendeu antes continua com direito à nota.
            IF NOT v_t.has_nfce THEN INSERT INTO store_nfce_periods VALUES (v_t.id, '-infinity', v_now); END IF;
        ELSIF v_t.has_nfce AND v_last.ends_at IS NOT NULL THEN
            INSERT INTO store_nfce_periods VALUES (v_t.id, GREATEST(v_now, v_last.ends_at), NULL)
                ON CONFLICT (tenant_id, starts_at) DO UPDATE SET ends_at = NULL;
        ELSIF NOT v_t.has_nfce AND v_last.ends_at IS NULL THEN
            UPDATE store_nfce_periods SET ends_at = GREATEST(v_now, starts_at) WHERE tenant_id = v_t.id AND starts_at = v_last.starts_at;
        END IF;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION tchefood_plan_modules_changed() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    UPDATE platform_plans p SET modules_defined = TRUE
     WHERE NOT p.modules_defined AND EXISTS (SELECT 1 FROM platform_plan_modules m WHERE m.plan_id = p.id);
    PERFORM tchefood_sync_nfce_periods();
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER trg_platform_plan_modules_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON platform_plan_modules
    FOR EACH STATEMENT EXECUTE FUNCTION tchefood_plan_modules_changed();

-- A marca posta ou tirada à mão também muda o que as lojas do plano têm.
CREATE OR REPLACE FUNCTION tchefood_plan_defined_changed() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    PERFORM tchefood_sync_nfce_periods();
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER trg_platform_plans_modules_defined AFTER UPDATE OF modules_defined ON platform_plans
    FOR EACH ROW WHEN (OLD.modules_defined <> NEW.modules_defined) EXECUTE FUNCTION tchefood_plan_defined_changed();

CREATE OR REPLACE FUNCTION tchefood_subscription_plan_changed() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    PERFORM tchefood_sync_nfce_periods(CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END);
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER trg_store_subscriptions_plan_changed AFTER INSERT OR DELETE OR UPDATE OF plan_id ON store_subscriptions
    FOR EACH ROW EXECUTE FUNCTION tchefood_subscription_plan_changed();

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
 WHERE NOT EXISTS (SELECT 1 FROM platform_plans WHERE modules_defined);

-- Leitura do aparelho: o plano da loja do token e a lista dos planos à venda (sem preço, que é
-- negociado por loja), para a tela "Conheça os outros planos".
-- VOLATILE de propósito: cada consulta daqui enxerga o que foi confirmado até ela, e não até a chamada, senão a
-- espera pela trava não serviria.
CREATE OR REPLACE FUNCTION tchefood_store_plan() RETURNS JSONB
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_plan_id TEXT;
    v_plan_name TEXT;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtext('tchefood_nfce_periods'));
    SELECT p.id, p.name INTO v_plan_id, v_plan_name
      FROM store_subscriptions s JOIN platform_plans p ON p.id = s.plan_id
     WHERE s.tenant_id = v_tenant;
    RETURN jsonb_build_object(
        'tenant_id', v_tenant,
        'plan_id', v_plan_id,
        'plan_name', v_plan_name,
        'modules', to_jsonb(tchefood_tenant_modules(v_tenant)),
        -- null = a loja sempre teve a NFC-e; from null = desde sempre; until null = até agora.
        'nfce_periods', (SELECT jsonb_agg(jsonb_build_object('from', NULLIF(n.starts_at, '-infinity'), 'until', n.ends_at) ORDER BY n.starts_at)
                           FROM store_nfce_periods n WHERE n.tenant_id = v_tenant),
        'plans', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'modules',
                       COALESCE((SELECT jsonb_agg(m.module ORDER BY m.module) FROM platform_plan_modules m WHERE m.plan_id = p.id), '[]'::jsonb))
                     ORDER BY p.sort_order, p.id)
              FROM platform_plans p WHERE p.active), '[]'::jsonb));
END;
$$;

ALTER TABLE platform_plan_modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_nfce_periods ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        -- O aparelho não lê nem escreve as tabelas: só recebe a lista e os períodos da própria loja pela função.
        REVOKE ALL ON platform_plan_modules, store_nfce_periods FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_sync_nfce_periods(UUID), tchefood_plan_modules_changed(),
            tchefood_plan_defined_changed(), tchefood_subscription_plan_changed() FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_tenant_modules(UUID) FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_store_plan() FROM PUBLIC, anon;
        GRANT EXECUTE ON FUNCTION tchefood_store_plan() TO authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON platform_plan_modules, store_nfce_periods FROM service_role;
        REVOKE ALL ON FUNCTION tchefood_sync_nfce_periods(UUID) FROM service_role;
        -- As Edge Functions perguntam os módulos de uma loja antes de emitir ou cobrar.
        GRANT EXECUTE ON FUNCTION tchefood_tenant_modules(UUID) TO service_role;
    END IF;
END $$;

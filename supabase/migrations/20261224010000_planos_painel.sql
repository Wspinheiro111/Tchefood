-- Cópia de db/schema_planos_painel.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Planos, segunda parte: as funções de cada plano no painel da W9 (admin/) e a pergunta que a
-- emit-nfce faz antes de uma nota nova. Só leitura; as tabelas são as de db/schema_planos_modulos.sql.
-- Roda de novo sem erro.
-- =============================================================================

-- { "bistro": ["entrega_propria", ...], ... }. Plano que nunca teve lista fica de fora: nele a loja tem tudo
-- liberado. Plano com a lista esvaziada vem com []: só a base do sistema.
CREATE OR REPLACE FUNCTION tchefood_admin_plan_modules() RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    PERFORM tchefood_admin_require();
    RETURN COALESCE((SELECT jsonb_object_agg(p.id, to_jsonb(ARRAY(SELECT m.module::text FROM platform_plan_modules m WHERE m.plan_id = p.id ORDER BY m.module)))
                       FROM platform_plans p WHERE p.modules_defined), '{}'::jsonb);
END;
$$;

-- A venda tem direito à NFC-e? Vale o plano da hora em que ela fechou (store_nfce_periods), a mesma regra do
-- aparelho (nfceInPlanAt, src/lib/plans/modules.ts). Loja sem períodos, ou conta sem hora de fechamento: o plano de agora.
-- Como em tchefood_store_plan, espera a troca de plano em andamento (e por isso é VOLATILE).
CREATE OR REPLACE FUNCTION tchefood_sale_has_nfce(p_tenant UUID, p_order UUID) RETURNS BOOLEAN
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    PERFORM pg_advisory_xact_lock_shared(hashtext('tchefood_nfce_periods'));
    RETURN (SELECT CASE
        WHEN o.closed_at IS NOT NULL AND EXISTS (SELECT 1 FROM store_nfce_periods n WHERE n.tenant_id = p_tenant)
            THEN EXISTS (SELECT 1 FROM store_nfce_periods n WHERE n.tenant_id = p_tenant AND o.closed_at >= n.starts_at AND (n.ends_at IS NULL OR o.closed_at < n.ends_at))
        ELSE COALESCE('nfce' = ANY (tchefood_tenant_modules(p_tenant)), TRUE) END
      FROM orders o WHERE o.id = p_order AND o.tenant_id = p_tenant);
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION tchefood_admin_plan_modules() FROM PUBLIC, anon;
        GRANT EXECUTE ON FUNCTION tchefood_admin_plan_modules() TO authenticated;
        REVOKE ALL ON FUNCTION tchefood_sale_has_nfce(UUID, UUID) FROM PUBLIC, anon, authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION tchefood_sale_has_nfce(UUID, UUID) TO service_role;
    END IF;
END $$;

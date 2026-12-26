-- Cópia de db/schema_planos_painel.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Planos, segunda parte: as funções de cada plano no painel da W9 (admin/), a pergunta que a emit-nfce faz antes de
-- uma nota nova (as duas só leem; as tabelas são as de db/schema_planos_modulos.sql) e a recusa pelo plano de uma
-- cobrança Stone nova (usa as funções de db/schema_stone_connect.sql).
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

-- Recusa pelo plano de uma cobrança Stone nova, numa transação só. Outro pedido da mesma chave pode ter lido o plano antes
-- da troca e estar a caminho de enviar, então "nada foi cobrado" só vale com a chave bloqueada: grava a cobrança e a
-- encerra sem envio (o UPDATE só pega linha nunca enviada, o mesmo que tchefood_begin_stone_dispatch exige: dos dois,
-- só um vence). Se a cobrança já saiu, fica como está. Pedido que não confere com a cobrança da reserva (conta, forma,
-- valor ou maquininha) desfaz tudo: não sobra cobrança que um pedido certo pudesse enviar depois.
CREATE OR REPLACE FUNCTION tchefood_refuse_stone_charge(p_tenant UUID, p_key VARCHAR, p_terminal UUID, p_staff UUID, p_order UUID, p_method VARCHAR, p_amount BIGINT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_id UUID;
BEGIN
    v_id := tchefood_open_stone_charge(p_tenant, p_key, p_terminal, p_staff);
    IF NOT EXISTS (SELECT 1 FROM stone_charges c WHERE c.id = v_id AND c.order_id = p_order AND c.method = p_method AND c.amount_cents = p_amount AND c.terminal_id = p_terminal) THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança não confere com a reserva desta chave (conta, valor ou forma).' USING ERRCODE = 'TF015';
    END IF;
    UPDATE stone_charges SET status = 'cancelled', raw_status = 'voided_before_send'
     WHERE id = v_id AND status = 'creating' AND dispatched_at IS NULL AND external_order_id IS NULL;
    RETURN v_id;
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION tchefood_admin_plan_modules() FROM PUBLIC, anon;
        GRANT EXECUTE ON FUNCTION tchefood_admin_plan_modules() TO authenticated;
        REVOKE ALL ON FUNCTION tchefood_sale_has_nfce(UUID, UUID) FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_refuse_stone_charge(UUID, VARCHAR, UUID, UUID, UUID, VARCHAR, BIGINT) FROM PUBLIC, anon, authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION tchefood_sale_has_nfce(UUID, UUID) TO service_role;
        GRANT EXECUTE ON FUNCTION tchefood_refuse_stone_charge(UUID, VARCHAR, UUID, UUID, UUID, VARCHAR, BIGINT) TO service_role;
    END IF;
END $$;

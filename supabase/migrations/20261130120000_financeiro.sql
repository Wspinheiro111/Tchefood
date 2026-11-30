-- Cópia de db/schema_financeiro.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Tchê Food — Financeiro, etapa 1: contas a pagar e a receber (títulos e parcelas)
-- Aplicar depois de db/schema_stone_connect.sql. Idempotente: pode rodar de novo.
-- Espelho TypeScript: src/lib/financeiro.ts (FinTitle e as chamadas às funções).
--
-- Regras:
--  1. Um título é uma parcela de uma conta a pagar (PAYABLE) ou a receber (RECEIVABLE).
--     Um lançamento parcelado gera N títulos com o mesmo group_id (1 a 60 parcelas).
--  2. O aparelho NÃO grava direto na tabela: só lê (RLS por loja). Criar, dar baixa e
--     cancelar são funções do servidor, e só gerente ou proprietário da loja as usa.
--  3. Lançar, dar baixa (pagar ou receber) e cancelar exigem o PIN de gerente, conferido aqui
--     com o bloqueio de 3 erros (tchefood_check_pin): o aparelho só diz quem é o operador, e
--     quem prova é o PIN. Cada lançamento, baixa e cancelamento deixa um registro em
--     audit_logs (FIN_TITLE_CREATED, FIN_TITLE_SETTLED, FIN_TITLE_CANCELED) com o gerente.
--  4. Baixa é do valor inteiro da parcela (baixa parcial fica para uma etapa futura). Título
--     pago ou cancelado não muda mais. A data da baixa não pode ser futura (dia de Brasília).
--  5. Reenvio (a resposta se perdeu): criar o mesmo group_id com os mesmos termos, ou dar
--     baixa de novo com os mesmos dados, devolve o que já está gravado, sem pedir PIN.
--  6. Dinheiro da gaveta não passa por aqui: pagar uma conta em dinheiro do caixa continua
--     sendo uma sangria do caixa (db/schema_caixa.sql). Esta etapa só registra a baixa.
-- =============================================================================

CREATE TABLE IF NOT EXISTS fin_titles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    group_id UUID NOT NULL,
    kind VARCHAR(10) NOT NULL CHECK (kind IN ('PAYABLE', 'RECEIVABLE')),
    description VARCHAR(120) NOT NULL CHECK (length(trim(description)) >= 3),
    category VARCHAR(20) NOT NULL,
    party_name VARCHAR(120),
    supplier_id UUID REFERENCES suppliers(id) ON DELETE RESTRICT,
    purchase_invoice_id UUID REFERENCES purchase_invoices(id) ON DELETE RESTRICT,
    installment_no INT NOT NULL CHECK (installment_no BETWEEN 1 AND 60),
    installments_total INT NOT NULL CHECK (installments_total BETWEEN 1 AND 60),
    due_date DATE NOT NULL,
    amount NUMERIC(12,2) NOT NULL CHECK (amount > 0 AND amount <= 10000000),
    status VARCHAR(8) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PAID', 'CANCELED')),
    paid_on DATE,
    paid_method VARCHAR(10) CHECK (paid_method IN ('CASH', 'PIX', 'TRANSFER', 'BOLETO', 'CARD', 'OTHER')),
    settled_by_user_id UUID REFERENCES staff_users(id),
    authorized_by_manager_id UUID REFERENCES staff_users(id),
    settled_at TIMESTAMPTZ,
    cancel_reason TEXT,
    created_by_user_id UUID NOT NULL REFERENCES staff_users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT fin_titles_installment_check CHECK (installment_no <= installments_total),
    CONSTRAINT fin_titles_group_unique UNIQUE (group_id, installment_no),
    CONSTRAINT fin_titles_category_check CHECK (
        (kind = 'PAYABLE' AND category IN ('SUPPLIES', 'RENT', 'PAYROLL', 'UTILITIES', 'TAXES', 'MARKETING', 'MAINTENANCE', 'SERVICES', 'FEES', 'OTHER'))
        OR (kind = 'RECEIVABLE' AND category IN ('HOUSE_ACCOUNT', 'CORPORATE', 'EVENT', 'OTHER'))
    ),
    -- Fornecedor e nota de compra só em conta a pagar.
    CONSTRAINT fin_titles_payable_links_check CHECK (kind = 'PAYABLE' OR (supplier_id IS NULL AND purchase_invoice_id IS NULL)),
    CONSTRAINT fin_titles_state_check CHECK (
        (status = 'OPEN' AND paid_on IS NULL AND paid_method IS NULL AND settled_at IS NULL AND settled_by_user_id IS NULL
            AND authorized_by_manager_id IS NULL AND cancel_reason IS NULL)
        OR (status = 'PAID' AND paid_on IS NOT NULL AND paid_method IS NOT NULL AND settled_at IS NOT NULL AND settled_by_user_id IS NOT NULL
            AND authorized_by_manager_id IS NOT NULL AND cancel_reason IS NULL)
        OR (status = 'CANCELED' AND paid_on IS NULL AND paid_method IS NULL AND settled_at IS NOT NULL AND settled_by_user_id IS NOT NULL
            AND authorized_by_manager_id IS NOT NULL AND cancel_reason IS NOT NULL AND length(trim(cancel_reason)) >= 5)
    )
);
CREATE INDEX IF NOT EXISTS idx_fin_titles_tenant_due ON fin_titles (tenant_id, status, due_date);
CREATE INDEX IF NOT EXISTS idx_fin_titles_group ON fin_titles (group_id);
-- Uma NF-e de compra gera as parcelas uma vez só (etapa 2 usa esta ligação).
CREATE UNIQUE INDEX IF NOT EXISTS idx_fin_titles_invoice_installment ON fin_titles (purchase_invoice_id, installment_no)
    WHERE purchase_invoice_id IS NOT NULL AND status <> 'CANCELED';

ALTER TABLE fin_titles ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    v_role TEXT;
BEGIN
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('REVOKE ALL ON fin_titles FROM %I', v_role);
        END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT SELECT ON fin_titles TO authenticated;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'fin_titles' AND policyname = 'fin_titles_tenant_read') THEN
        CREATE POLICY fin_titles_tenant_read ON fin_titles FOR SELECT USING (tenant_id = tchefood_tenant());
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- Hoje em Brasília (um ponto só, para os testes poderem fixar o dia).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_fin_today() RETURNS DATE LANGUAGE sql STABLE AS $$
    SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date
$$;

-- Quem mexe no financeiro: gerente ou proprietário ativo da loja.
CREATE OR REPLACE FUNCTION tchefood_fin_actor(p_tenant UUID, p_user UUID) RETURNS staff_users
LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE
    v_user staff_users%ROWTYPE;
BEGIN
    SELECT * INTO v_user FROM staff_users u
     WHERE u.id = p_user AND u.tenant_id = p_tenant AND u.active AND u.role IN ('MANAGER', 'OWNER');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: só gerente ou proprietário ativo da loja mexe no financeiro.';
    END IF;
    RETURN v_user;
END;
$$;

-- -----------------------------------------------------------------------------
-- Criar um lançamento (1 a 60 parcelas) — PIN de gerente
-- Devolve a lista de parcelas; PIN que não confere devolve {"error":"TCHEFOOD_PIN_RECUSADO"}.
-- p_installments: [{"due_date":"2026-12-10","amount":150.00}, ...] na ordem das parcelas.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_fin_create(
    p_group_id UUID,
    p_kind VARCHAR,
    p_description TEXT,
    p_category VARCHAR,
    p_party_name TEXT,
    p_supplier_id UUID,
    p_purchase_invoice_id UUID,
    p_installments JSONB,
    p_performed_by UUID,
    p_manager_pin VARCHAR
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_actor staff_users%ROWTYPE;
    v_today DATE := tchefood_fin_today();
    v_count INT;
    v_item JSONB;
    v_no INT := 0;
    v_due DATE;
    v_amount NUMERIC;
    v_desc TEXT := trim(COALESCE(p_description, ''));
    v_party TEXT := NULLIF(trim(COALESCE(p_party_name, '')), '');
    v_existing fin_titles[];
    v_rows JSONB;
    v_prev_due DATE;
    v_manager staff_users%ROWTYPE;
    v_total NUMERIC := 0;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    IF p_group_id IS NULL OR p_performed_by IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: lançamento sem identificador ou sem operador.';
    END IF;
    v_actor := tchefood_fin_actor(v_tenant, p_performed_by);
    IF p_kind IS NULL OR p_kind NOT IN ('PAYABLE', 'RECEIVABLE') THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: tipo de lançamento inválido.';
    END IF;
    IF length(v_desc) < 3 OR length(v_desc) > 120 THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: a descrição precisa ter de 3 a 120 caracteres.';
    END IF;
    IF v_party IS NOT NULL AND length(v_party) > 120 THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: nome com mais de 120 caracteres.';
    END IF;
    IF p_category IS NULL OR NOT (
        (p_kind = 'PAYABLE' AND p_category IN ('SUPPLIES', 'RENT', 'PAYROLL', 'UTILITIES', 'TAXES', 'MARKETING', 'MAINTENANCE', 'SERVICES', 'FEES', 'OTHER'))
        OR (p_kind = 'RECEIVABLE' AND p_category IN ('HOUSE_ACCOUNT', 'CORPORATE', 'EVENT', 'OTHER'))
    ) THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: categoria inválida para este tipo de lançamento.';
    END IF;
    IF p_installments IS NULL OR jsonb_typeof(p_installments) <> 'array' THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: parcelas precisam ser uma lista.';
    END IF;
    v_count := jsonb_array_length(p_installments);
    IF v_count < 1 OR v_count > 60 THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: o lançamento tem de 1 a 60 parcelas.';
    END IF;
    IF p_kind = 'RECEIVABLE' AND (p_supplier_id IS NOT NULL OR p_purchase_invoice_id IS NOT NULL) THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: fornecedor e nota de compra só em conta a pagar.';
    END IF;
    IF p_supplier_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM suppliers s WHERE s.id = p_supplier_id AND s.tenant_id = v_tenant) THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: fornecedor não é desta loja.';
    END IF;
    IF p_purchase_invoice_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM purchase_invoices i WHERE i.id = p_purchase_invoice_id AND i.tenant_id = v_tenant) THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: nota de compra não é desta loja.';
    END IF;

    -- Dois envios do mesmo lançamento juntos: o segundo espera e encontra o do primeiro.
    PERFORM pg_advisory_xact_lock(hashtext('tchefood_fin_create:' || p_group_id::text));
    SELECT array_agg(t ORDER BY t.installment_no) INTO v_existing FROM fin_titles t WHERE t.group_id = p_group_id;
    IF v_existing IS NOT NULL THEN
        -- Reenvio: só vale com os mesmos termos; o mesmo id com outros termos não é reenvio.
        IF (v_existing[1]).tenant_id <> v_tenant OR (v_existing[1]).kind <> p_kind OR (v_existing[1]).description <> v_desc
           OR (v_existing[1]).category <> p_category OR array_length(v_existing, 1) <> v_count
           OR (v_existing[1]).party_name IS DISTINCT FROM v_party
           OR (v_existing[1]).supplier_id IS DISTINCT FROM p_supplier_id
           OR (v_existing[1]).purchase_invoice_id IS DISTINCT FROM p_purchase_invoice_id THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: já existe outro lançamento com este identificador.';
        END IF;
        FOR i IN 1..v_count LOOP
            IF (v_existing[i]).due_date <> (p_installments->(i - 1)->>'due_date')::date
               OR (v_existing[i]).amount <> (p_installments->(i - 1)->>'amount')::numeric THEN
                RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: já existe outro lançamento com este identificador.';
            END IF;
        END LOOP;
        SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.installment_no), '[]'::jsonb) INTO v_rows FROM fin_titles t WHERE t.group_id = p_group_id;
        RETURN v_rows;
    END IF;

    -- Confere todas as parcelas antes de pedir o PIN: PIN errado só conta quando o lançamento é válido.
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_installments) LOOP
        v_no := v_no + 1;
        IF jsonb_typeof(v_item) <> 'object' OR jsonb_typeof(v_item->'due_date') <> 'string' OR jsonb_typeof(v_item->'amount') <> 'number' THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: parcela % sem vencimento ou sem valor.', v_no;
        END IF;
        BEGIN
            v_due := (v_item->>'due_date')::date;
        EXCEPTION WHEN others THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: vencimento da parcela % inválido.', v_no;
        END;
        v_amount := (v_item->>'amount')::numeric;
        IF v_amount <= 0 OR v_amount > 10000000 OR v_amount <> round(v_amount, 2) THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: valor da parcela % inválido (maior que zero, até 10 milhões, com centavos).', v_no;
        END IF;
        IF v_due < v_today - 1825 OR v_due > v_today + 1825 THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: vencimento da parcela % fora da janela de 5 anos.', v_no;
        END IF;
        IF v_prev_due IS NOT NULL AND v_due < v_prev_due THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: os vencimentos precisam estar em ordem.';
        END IF;
        v_prev_due := v_due;
        v_total := v_total + v_amount;
    END LOOP;

    v_manager := tchefood_check_pin(v_tenant, ARRAY[p_manager_pin], ARRAY['MANAGER', 'OWNER']::user_role[], NULL,
                                    p_performed_by, 'FIN_TITLE_CREATED', 'manager');
    IF v_manager.id IS NULL THEN
        RETURN jsonb_build_object('error', 'TCHEFOOD_PIN_RECUSADO');
    END IF;

    v_no := 0;
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_installments) LOOP
        v_no := v_no + 1;
        INSERT INTO fin_titles (tenant_id, group_id, kind, description, category, party_name, supplier_id, purchase_invoice_id,
                                installment_no, installments_total, due_date, amount, created_by_user_id)
        VALUES (v_tenant, p_group_id, p_kind, v_desc, p_category, v_party, p_supplier_id, p_purchase_invoice_id,
                v_no, v_count, (v_item->>'due_date')::date, (v_item->>'amount')::numeric, v_actor.id);
    END LOOP;
    INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, authorized_by_manager_id, action_type, amount_impact,
                            reason, whatsapp_alert_sent, metadata)
    VALUES (v_tenant, NULL, v_actor.id, v_manager.id, 'FIN_TITLE_CREATED', 0,
            CASE p_kind WHEN 'PAYABLE' THEN 'Conta a pagar lançada: ' ELSE 'Conta a receber lançada: ' END || v_desc,
            FALSE,
            jsonb_build_object('group_id', p_group_id, 'kind', p_kind, 'total', v_total, 'installments', v_count,
                               'manager_id', v_manager.id, 'server_verified', true));
    SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.installment_no), '[]'::jsonb) INTO v_rows FROM fin_titles t WHERE t.group_id = p_group_id;
    RETURN v_rows;
END;
$$;

-- -----------------------------------------------------------------------------
-- Dar baixa (pagar ou receber a parcela inteira) — PIN de gerente
-- Devolve a linha; PIN que não confere devolve {"error":"TCHEFOOD_PIN_RECUSADO"}.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_fin_settle(
    p_title_id UUID,
    p_paid_on DATE,
    p_method VARCHAR,
    p_performed_by UUID,
    p_manager_pin VARCHAR
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_actor staff_users%ROWTYPE;
    v_manager staff_users%ROWTYPE;
    v_title fin_titles%ROWTYPE;
    v_today DATE := tchefood_fin_today();
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    IF p_title_id IS NULL OR p_performed_by IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: baixa sem título ou sem operador.';
    END IF;
    v_actor := tchefood_fin_actor(v_tenant, p_performed_by);
    IF p_method IS NULL OR p_method NOT IN ('CASH', 'PIX', 'TRANSFER', 'BOLETO', 'CARD', 'OTHER') THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: forma de pagamento inválida.';
    END IF;
    IF p_paid_on IS NULL OR p_paid_on > v_today OR p_paid_on < DATE '2000-01-01' THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: a data da baixa não pode ser futura nem anterior a 2000.';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('tchefood_fin_title:' || p_title_id::text));
    SELECT * INTO v_title FROM fin_titles t WHERE t.id = p_title_id AND t.tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: título não encontrado nesta loja.';
    END IF;
    -- Reenvio: o mesmo título já baixado com os mesmos dados devolve a linha, sem pedir o PIN de novo.
    IF v_title.status = 'PAID' THEN
        IF v_title.paid_on = p_paid_on AND v_title.paid_method = p_method AND v_title.settled_by_user_id = v_actor.id THEN
            RETURN to_jsonb(v_title);
        END IF;
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: este título já foi baixado.';
    END IF;
    IF v_title.status = 'CANCELED' THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: este título está cancelado.';
    END IF;

    v_manager := tchefood_check_pin(v_tenant, ARRAY[p_manager_pin], ARRAY['MANAGER', 'OWNER']::user_role[], NULL,
                                    p_performed_by, 'FIN_TITLE_SETTLED', 'manager');
    IF v_manager.id IS NULL THEN
        RETURN jsonb_build_object('error', 'TCHEFOOD_PIN_RECUSADO');
    END IF;

    UPDATE fin_titles SET status = 'PAID', paid_on = p_paid_on, paid_method = p_method, settled_by_user_id = v_actor.id,
                          authorized_by_manager_id = v_manager.id, settled_at = clock_timestamp()
     WHERE id = v_title.id
     RETURNING * INTO v_title;
    INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, authorized_by_manager_id, action_type, amount_impact,
                            reason, whatsapp_alert_sent, metadata)
    VALUES (v_tenant, NULL, v_actor.id, v_manager.id, 'FIN_TITLE_SETTLED', 0,
            CASE v_title.kind WHEN 'PAYABLE' THEN 'Conta paga: ' ELSE 'Conta recebida: ' END || v_title.description,
            FALSE,
            jsonb_build_object('title_id', v_title.id, 'group_id', v_title.group_id, 'kind', v_title.kind, 'amount', v_title.amount,
                               'paid_on', p_paid_on, 'method', p_method, 'manager_id', v_manager.id, 'server_verified', true));
    RETURN to_jsonb(v_title);
END;
$$;

-- -----------------------------------------------------------------------------
-- Cancelar um título aberto — PIN de gerente e motivo
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_fin_cancel(
    p_title_id UUID,
    p_reason TEXT,
    p_performed_by UUID,
    p_manager_pin VARCHAR
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_actor staff_users%ROWTYPE;
    v_manager staff_users%ROWTYPE;
    v_title fin_titles%ROWTYPE;
    v_reason TEXT := trim(COALESCE(p_reason, ''));
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    IF p_title_id IS NULL OR p_performed_by IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: cancelamento sem título ou sem operador.';
    END IF;
    v_actor := tchefood_fin_actor(v_tenant, p_performed_by);
    IF length(v_reason) < 5 OR length(v_reason) > 300 THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: o motivo do cancelamento precisa ter de 5 a 300 caracteres.';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('tchefood_fin_title:' || p_title_id::text));
    SELECT * INTO v_title FROM fin_titles t WHERE t.id = p_title_id AND t.tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: título não encontrado nesta loja.';
    END IF;
    IF v_title.status = 'CANCELED' THEN
        IF v_title.cancel_reason = v_reason AND v_title.settled_by_user_id = v_actor.id THEN
            RETURN to_jsonb(v_title);
        END IF;
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: este título já foi cancelado.';
    END IF;
    IF v_title.status = 'PAID' THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: título já baixado não se cancela.';
    END IF;

    v_manager := tchefood_check_pin(v_tenant, ARRAY[p_manager_pin], ARRAY['MANAGER', 'OWNER']::user_role[], NULL,
                                    p_performed_by, 'FIN_TITLE_CANCELED', 'manager');
    IF v_manager.id IS NULL THEN
        RETURN jsonb_build_object('error', 'TCHEFOOD_PIN_RECUSADO');
    END IF;

    UPDATE fin_titles SET status = 'CANCELED', cancel_reason = v_reason, settled_by_user_id = v_actor.id,
                          authorized_by_manager_id = v_manager.id, settled_at = clock_timestamp()
     WHERE id = v_title.id
     RETURNING * INTO v_title;
    INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, authorized_by_manager_id, action_type, amount_impact,
                            reason, whatsapp_alert_sent, metadata)
    VALUES (v_tenant, NULL, v_actor.id, v_manager.id, 'FIN_TITLE_CANCELED', 0, v_reason, FALSE,
            jsonb_build_object('title_id', v_title.id, 'group_id', v_title.group_id, 'kind', v_title.kind, 'amount', v_title.amount,
                               'manager_id', v_manager.id, 'server_verified', true));
    RETURN to_jsonb(v_title);
END;
$$;

-- -----------------------------------------------------------------------------
-- A tabela só muda pelas funções acima (nem a service role altera valor ou vencimento).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_fin_titles_guard()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: título não se apaga; cancele com o PIN do gerente.';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF OLD.status <> 'OPEN' THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: título % não muda mais.', lower(OLD.status);
        END IF;
        IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.group_id <> OLD.group_id OR NEW.kind <> OLD.kind
           OR NEW.description <> OLD.description OR NEW.category <> OLD.category OR NEW.amount <> OLD.amount
           OR NEW.due_date <> OLD.due_date OR NEW.installment_no <> OLD.installment_no
           OR NEW.installments_total <> OLD.installments_total OR NEW.created_by_user_id <> OLD.created_by_user_id
           OR NEW.created_at <> OLD.created_at OR NEW.party_name IS DISTINCT FROM OLD.party_name
           OR NEW.supplier_id IS DISTINCT FROM OLD.supplier_id OR NEW.purchase_invoice_id IS DISTINCT FROM OLD.purchase_invoice_id THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: valor, vencimento e dados do título não mudam; cancele e lance de novo.';
        END IF;
        IF NEW.status = 'OPEN' THEN
            RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: título aberto só muda para baixado ou cancelado.';
        END IF;
    ELSIF NEW.status <> 'OPEN' THEN
        RAISE EXCEPTION 'TCHEFOOD_FINANCEIRO: título nasce aberto.';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_fin_titles_guard ON fin_titles;
CREATE TRIGGER trg_fin_titles_guard BEFORE INSERT OR UPDATE OR DELETE ON fin_titles
    FOR EACH ROW EXECUTE FUNCTION tchefood_fin_titles_guard();

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION tchefood_fin_titles_guard() FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_fin_actor(UUID, UUID) FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_fin_today() FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_fin_create(UUID, VARCHAR, TEXT, VARCHAR, TEXT, UUID, UUID, JSONB, UUID, VARCHAR) FROM PUBLIC, anon;
        GRANT EXECUTE ON FUNCTION tchefood_fin_create(UUID, VARCHAR, TEXT, VARCHAR, TEXT, UUID, UUID, JSONB, UUID, VARCHAR) TO authenticated;
        REVOKE ALL ON FUNCTION tchefood_fin_settle(UUID, DATE, VARCHAR, UUID, VARCHAR) FROM PUBLIC, anon;
        GRANT EXECUTE ON FUNCTION tchefood_fin_settle(UUID, DATE, VARCHAR, UUID, VARCHAR) TO authenticated;
        REVOKE ALL ON FUNCTION tchefood_fin_cancel(UUID, TEXT, UUID, VARCHAR) FROM PUBLIC, anon;
        GRANT EXECUTE ON FUNCTION tchefood_fin_cancel(UUID, TEXT, UUID, VARCHAR) TO authenticated;
    END IF;
END $$;

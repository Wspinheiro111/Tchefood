-- Cópia de db/schema_stone_retorno.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Tchê Food — Stone nativa (DeepLink): o retorno da maquininha passa a ser conhecido pelo servidor
-- Aplicar depois de db/schema_point_reserva.sql e db/schema_stone_connect.sql. Idempotente: pode rodar de novo.
-- =============================================================================
-- Auditoria do PR #75, rodada 12 (P0-75-38). O retorno da Stone pelo DeepLink chega só ao aparelho que cobrou e fica
-- no livro nativo dele. O servidor não sabia de nada: a reserva (payment_claims) saía numa chamada e um retorno que
-- chegasse naquele instante ficava protegido só pela trava local daquele aparelho; outro aparelho via o saldo livre.
-- Protocolo, transições, invariantes e recuperação: docs/integracoes/stone-resolucao-central.md.
--
-- 1. stone_claim_native: uma linha por reserva, com o que o aparelho dono da reserva relatou do livro nativo:
--    seen_rev (maior versão PENDENTE vista) e settled_rev (maior versão ENCERRADA e confirmada no livro). As duas só
--    sobem. Há retorno sem resolução quando seen_rev > settled_rev.
-- 2. tchefood_report_stone_native: a única escrita. Só com o segredo de liberação da reserva (o mesmo de
--    tchefood_release_payment_claim): prova que é o aparelho que pediu a reserva, o único que tem o livro.
-- 3. Gatilho em payment_claims: reserva com retorno pendente relatado não é liberada por ninguém, nem pelo gerente
--    em outro aparelho (TF014, DETAIL stone_return_pending). Reserva com resolução relatada, ao ser liberada, deixa o
--    saldo PROTEGIDO (protect_until) até o aparelho confirmar com o livro relido, ou o prazo acabar.
-- 4. tchefood_payment_claims_reserved_cents passa a somar a reserva liberada ainda protegida e a reserva liberada com
--    retorno pendente coberto. É a soma usada por toda reserva nova, cobrança da Point e pagamento (TF003).
-- 5. Retorno relatado depois da liberação: coberto se o saldo ainda está protegido ou livre (volta a ficar
--    reservado); NÃO coberto se outro pagamento já ocupou o saldo (o relato fica gravado e o aparelho exige o
--    estorno). Só deixa de reservar com o estorno atestado pelo gerente (CLAIM_RELEASED_REFUNDED desta reserva) e o
--    encerramento daquela versão no livro.
--
-- Nada das funções de db/schema_point_reserva.sql é refeito, fora a soma do item 4 (mesma assinatura).
-- Códigos (SQLSTATE): TF004 operador fora da loja ou segredo errado, TF005 reserva não encontrada nesta loja, TF006
-- dado inválido (DETAIL native_id_mismatch quando o identificador muda), TF007 não se aplica (reserva que não é da
-- Stone; DETAIL refund_required quando a resolução depois da liberação vem sem o estorno atestado), TF014 reserva
-- com retorno da Stone sem resolução (stone_return_pending).
-- =============================================================================

-- Quanto tempo o saldo fica protegido depois da liberação, se o aparelho não confirmar antes.
CREATE OR REPLACE FUNCTION tchefood_stone_native_protect()
RETURNS INTERVAL LANGUAGE sql IMMUTABLE AS $$ SELECT INTERVAL '5 minutes' $$;

-- -----------------------------------------------------------------------------
-- 1. O que o aparelho relatou do livro nativo, por reserva
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stone_claim_native (
    claim_id UUID PRIMARY KEY REFERENCES payment_claims(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    order_id UUID NOT NULL,
    idempotency_key VARCHAR(50) NOT NULL,
    -- Identificador da operação no livro nativo: não muda depois de gravado.
    native_id VARCHAR(100) NOT NULL CHECK (native_id ~ '^[A-Za-z0-9_.:-]{1,100}$'),
    seen_rev INT NOT NULL CHECK (seen_rev >= 1),
    settled_rev INT NOT NULL DEFAULT 0 CHECK (settled_rev >= 0),
    -- Reserva liberada com a resolução relatada: o saldo continua reservado até aqui (ou até a confirmação).
    protect_until TIMESTAMPTZ,
    -- Chegou retorno depois de a reserva ser liberada; covered = o valor voltou a ficar reservado na conta.
    after_release BOOLEAN NOT NULL DEFAULT FALSE,
    covered BOOLEAN NOT NULL DEFAULT FALSE,
    reported_by UUID NOT NULL REFERENCES staff_users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT stone_claim_native_rev_check CHECK (settled_rev <= seen_rev)
);
CREATE INDEX IF NOT EXISTS idx_stone_claim_native_order ON stone_claim_native(tenant_id, order_id);
ALTER TABLE stone_claim_native ENABLE ROW LEVEL SECURITY;

-- O aparelho só lê as linhas da própria loja; gravar, só por tchefood_report_stone_native e pelo gatilho da reserva.
DO $$
DECLARE
    v_role TEXT;
BEGIN
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('REVOKE ALL ON stone_claim_native FROM %I', v_role);
        END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT SELECT ON stone_claim_native TO authenticated;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'stone_claim_native' AND policyname = 'stone_claim_native_tenant_read') THEN
        CREATE POLICY stone_claim_native_tenant_read ON stone_claim_native FOR SELECT USING (tenant_id = tchefood_tenant());
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. A soma reservada conta a reserva liberada que ainda protege o saldo
-- -----------------------------------------------------------------------------
-- Como em db/schema_point_reserva.sql (aberta e sem pagamento aprovado com a chave), mais a reserva LIBERADA cuja
-- linha de stone_claim_native ainda está no prazo de proteção, ou tem retorno pendente coberto.
CREATE OR REPLACE FUNCTION tchefood_payment_claims_reserved_cents(p_tenant UUID, p_order UUID, p_exclude_key VARCHAR)
RETURNS BIGINT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT COALESCE(SUM(pc.amount_cents), 0)::BIGINT FROM payment_claims pc
     WHERE pc.tenant_id = p_tenant AND pc.order_id = p_order
       AND pc.idempotency_key IS DISTINCT FROM p_exclude_key
       AND ((pc.status = 'open'
             AND NOT EXISTS (
                 SELECT 1 FROM payments p WHERE p.tenant_id = p_tenant AND p.idempotency_key = pc.idempotency_key
                    AND p.order_id = pc.order_id AND p.status = 'APPROVED'))
            OR (pc.status = 'released'
                AND EXISTS (
                    SELECT 1 FROM stone_claim_native n WHERE n.claim_id = pc.id
                       AND ((n.protect_until IS NOT NULL AND n.protect_until > clock_timestamp())
                            OR (n.after_release AND n.covered AND n.seen_rev > n.settled_rev)))));
$$;

-- -----------------------------------------------------------------------------
-- 3. A liberação da reserva olha o relato
-- -----------------------------------------------------------------------------
-- Vale para toda liberação (segredo, gerente, troca de reserva): é um gatilho da tabela, não uma função nova.
CREATE OR REPLACE FUNCTION tchefood_payment_claim_stone_native()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_native stone_claim_native%ROWTYPE;
BEGIN
    IF OLD.status <> 'open' OR NEW.status <> 'released' THEN
        RETURN NEW;
    END IF;
    SELECT * INTO v_native FROM stone_claim_native WHERE claim_id = OLD.id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NEW;
    END IF;
    IF v_native.seen_rev > v_native.settled_rev THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a maquininha Stone devolveu um retorno desta cobrança (chave %) que ainda não foi resolvido no aparelho que cobrou. A reserva não é liberada.', OLD.idempotency_key
            USING ERRCODE = 'TF014', DETAIL = 'stone_return_pending seen_rev=' || v_native.seen_rev || ' settled_rev=' || v_native.settled_rev;
    END IF;
    UPDATE stone_claim_native
       SET protect_until = clock_timestamp() + tchefood_stone_native_protect(), updated_at = clock_timestamp()
     WHERE claim_id = OLD.id;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_payment_claims_stone_native BEFORE UPDATE ON payment_claims
    FOR EACH ROW EXECUTE FUNCTION tchefood_payment_claim_stone_native();

-- -----------------------------------------------------------------------------
-- 4. O relato do aparelho
-- -----------------------------------------------------------------------------
-- p_seen_rev: versão pendente que o aparelho viu (1 ou mais). p_settled_rev: versão que ele encerrou e confirmou no
-- livro (0 = nenhuma; nunca maior que p_seen_rev). p_confirm: "reli o livro depois da liberação e nada mudou": tira a
-- proteção do saldo, só com a reserva liberada e sem retorno pendente. Ordem das travas: conta, reserva, relato (a
-- mesma da liberação). Idempotente: as versões só sobem e o reenvio devolve o mesmo estado.
-- Devolve {idempotency_key, claim_status, seen_rev, settled_rev, pending, protected, after_release, covered}.
CREATE OR REPLACE FUNCTION tchefood_report_stone_native(
    p_key VARCHAR, p_staff UUID, p_release_token TEXT, p_native_id VARCHAR, p_seen_rev INT, p_settled_rev INT, p_confirm BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_claim payment_claims%ROWTYPE;
    v_order orders%ROWTYPE;
    v_native stone_claim_native%ROWTYPE;
    v_exists BOOLEAN;
    v_old_seen INT := 0;
    v_old_settled INT := 0;
    v_seen INT;
    v_settled INT;
    v_was_pending BOOLEAN := FALSE;
    v_after BOOLEAN := FALSE;
    v_covered BOOLEAN := FALSE;
    v_protect TIMESTAMPTZ;
    v_now TIMESTAMPTZ;
    v_free BIGINT;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    IF p_native_id IS NULL OR p_native_id !~ '^[A-Za-z0-9_.:-]{1,100}$'
       OR p_seen_rev IS NULL OR p_seen_rev < 1 OR p_seen_rev > 1000000000
       OR p_settled_rev IS NULL OR p_settled_rev < 0 OR p_settled_rev > p_seen_rev THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: relato do livro da Stone inválido (identificador ou versão).' USING ERRCODE = 'TF006';
    END IF;
    IF p_staff IS NULL OR NOT EXISTS (SELECT 1 FROM staff_users u WHERE u.id = p_staff AND u.tenant_id = v_tenant) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: operador não é da equipe desta loja.' USING ERRCODE = 'TF004';
    END IF;
    SELECT * INTO v_claim FROM payment_claims WHERE tenant_id = v_tenant AND idempotency_key = p_key;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: reserva de pagamento não encontrada nesta loja.' USING ERRCODE = 'TF005';
    END IF;
    -- Só quem tem o segredo da reserva relata: é o aparelho que cobrou, o único com o livro desta cobrança.
    IF v_claim.release_token_hash IS NULL OR p_release_token IS NULL
       OR sha256(convert_to(p_release_token, 'UTF8')) <> v_claim.release_token_hash THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: só o aparelho que pediu a reserva relata o retorno da maquininha.' USING ERRCODE = 'TF004';
    END IF;
    IF v_claim.acquirer <> 'STONE' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % não é de uma cobrança Stone.', p_key USING ERRCODE = 'TF007';
    END IF;
    SELECT * INTO v_order FROM orders o WHERE o.id = v_claim.order_id AND o.tenant_id = v_tenant FOR UPDATE;
    SELECT * INTO v_claim FROM payment_claims WHERE id = v_claim.id FOR UPDATE;
    SELECT * INTO v_native FROM stone_claim_native WHERE claim_id = v_claim.id FOR UPDATE;
    v_exists := FOUND;
    IF v_exists THEN
        IF v_native.native_id <> p_native_id THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % já tem outra operação da Stone relatada.', p_key USING ERRCODE = 'TF006', DETAIL = 'native_id_mismatch';
        END IF;
        v_old_seen := v_native.seen_rev;
        v_old_settled := v_native.settled_rev;
        v_was_pending := v_native.seen_rev > v_native.settled_rev;
        v_after := v_native.after_release;
        v_covered := v_native.covered;
        v_protect := v_native.protect_until;
    END IF;
    v_seen := GREATEST(v_old_seen, p_seen_rev);
    v_settled := GREATEST(v_old_settled, p_settled_rev);
    v_now := clock_timestamp();

    IF v_claim.status = 'released' THEN
        -- Resolver depois da liberação (uma versão que estava pendente, ou uma versão nova já encerrada no mesmo
        -- relato) é dizer "o dinheiro voltou": só com o estorno atestado pelo gerente no servidor.
        IF v_settled > v_old_settled AND v_seen <= v_settled AND (v_was_pending OR v_seen > v_old_seen)
           AND NOT EXISTS (SELECT 1 FROM audit_logs a
                            WHERE a.tenant_id = v_tenant AND a.action_type = 'CLAIM_RELEASED_REFUNDED'
                              AND a.metadata->>'claim_id' = v_claim.id::text) THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o retorno da Stone depois da liberação da reserva % só é resolvido com o estorno confirmado pelo gerente.', p_key
                USING ERRCODE = 'TF007', DETAIL = 'refund_required';
        END IF;
        IF v_seen > v_settled THEN
            -- Retorno pendente com a reserva já liberada. Já coberto: continua. Senão: coberto se o saldo ainda está
            -- protegido por esta reserva, ou se continua livre na conta aberta.
            IF NOT (v_was_pending AND v_after AND v_covered) THEN
                IF v_protect IS NOT NULL AND v_protect > v_now THEN
                    v_covered := TRUE;
                ELSE
                    v_free := round(v_order.remaining_balance * 100)::BIGINT
                              - tchefood_point_reserved_cents(v_tenant, v_claim.order_id, v_claim.idempotency_key);
                    v_covered := v_order.status IN ('OPEN', 'PAYING') AND v_claim.amount_cents <= v_free;
                END IF;
            END IF;
            v_after := TRUE;
        ELSIF COALESCE(p_confirm, FALSE) THEN
            v_protect := NULL;
        END IF;
    END IF;

    IF v_exists THEN
        UPDATE stone_claim_native
           SET seen_rev = v_seen, settled_rev = v_settled, protect_until = v_protect, after_release = v_after, covered = v_covered,
               reported_by = p_staff, updated_at = v_now
         WHERE claim_id = v_claim.id;
    ELSE
        INSERT INTO stone_claim_native (claim_id, tenant_id, order_id, idempotency_key, native_id, seen_rev, settled_rev, protect_until,
                                        after_release, covered, reported_by, created_at, updated_at)
        VALUES (v_claim.id, v_tenant, v_claim.order_id, v_claim.idempotency_key, p_native_id, v_seen, v_settled, v_protect,
                v_after, v_covered, p_staff, v_now, v_now);
    END IF;
    RETURN jsonb_build_object('idempotency_key', v_claim.idempotency_key, 'claim_status', v_claim.status,
                              'seen_rev', v_seen, 'settled_rev', v_settled, 'pending', v_seen > v_settled,
                              'protected', v_protect IS NOT NULL AND v_protect > v_now,
                              'after_release', v_after, 'covered', v_covered);
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Quem pode chamar o quê
-- -----------------------------------------------------------------------------
DO $$
DECLARE
    v_fn TEXT;
BEGIN
    FOREACH v_fn IN ARRAY ARRAY[
        'tchefood_stone_native_protect()',
        'tchefood_payment_claims_reserved_cents(UUID, UUID, VARCHAR)',
        'tchefood_payment_claim_stone_native()',
        'tchefood_report_stone_native(VARCHAR, UUID, TEXT, VARCHAR, INT, INT, BOOLEAN)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', v_fn);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', v_fn);
        END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT EXECUTE ON FUNCTION tchefood_report_stone_native(VARCHAR, UUID, TEXT, VARCHAR, INT, INT, BOOLEAN) TO authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION tchefood_report_stone_native(VARCHAR, UUID, TEXT, VARCHAR, INT, INT, BOOLEAN) TO service_role;
        GRANT EXECUTE ON FUNCTION tchefood_payment_claims_reserved_cents(UUID, UUID, VARCHAR) TO service_role;
        GRANT EXECUTE ON FUNCTION tchefood_stone_native_protect() TO service_role;
    END IF;
END $$;

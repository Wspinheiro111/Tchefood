-- Cópia de db/schema_stone_retorno.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Tchê Food — Stone nativa (DeepLink): o retorno da maquininha passa a ser conhecido pelo servidor
-- Aplicar depois de db/schema_point_reserva.sql e db/schema_stone_connect.sql. Idempotente: pode rodar de novo.
-- =============================================================================
-- Auditoria do PR #75, rodadas 12 a 14 (P0-75-38, P0-75-40). O retorno da Stone pelo DeepLink chega só ao aparelho que
-- cobrou e fica no livro nativo dele. A Stone não oferece, por essa integração, uma consulta que confirme em definitivo
-- que uma operação NÃO foi cobrada. Por isso o servidor não devolve ao saldo, sozinho, o valor de uma cobrança da Stone
-- nativa que não virou pagamento: nem pelo tempo, nem pela palavra do aparelho.
-- Protocolo, transições, invariantes, recuperação e limites: docs/integracoes/stone-resolucao-central.md.
--
-- 1. stone_claim_native: uma linha por reserva. O aparelho grava a linha ANTES de abrir a maquininha (seen_rev 0 =
--    operação iniciada, nenhum retorno visto). seen_rev (maior versão PENDENTE vista) e settled_rev (maior versão
--    ENCERRADA e confirmada no livro) só sobem. Há retorno sem resolução quando seen_rev > settled_rev.
-- 2. tchefood_report_stone_native: o relato do aparelho. Só com o segredo de liberação da reserva (o mesmo de
--    tchefood_release_payment_claim): prova que é o aparelho que pediu a reserva, o único que tem o livro.
-- 3. Gatilho em payment_claims: reserva com retorno pendente relatado não é liberada por ninguém (TF014, DETAIL
--    stone_return_pending). Reserva com linha e sem pendência, ao ser liberada, deixa o valor RETIDO (retained), sem
--    prazo. "Encerrado no livro do aparelho" não é "confirmado pela Stone".
-- 4. tchefood_payment_claims_reserved_cents soma a reserva liberada com valor retido. É a soma usada por toda reserva
--    nova, cobrança da Point e pagamento (TF003).
-- 5. O valor retido só volta ao saldo de dois jeitos, os dois com PIN de gerente conferido aqui e ligados à operação
--    nativa (native_id) e à versão conferida:
--    a) estorno atestado (tchefood_authorize_stone_refund: STONE_REFUND_ATTESTED). Um atestado da versão 3 não encerra
--       a versão 5 (P0-75-40);
--    b) liberação manual de risco (tchefood_release_stone_risk: STONE_RISK_RELEASED): o gerente conferiu o extrato da
--       Stone e afirma que não houve cobrança. Só sem retorno pendente e só para a versão que o servidor conhece.
-- 6. Retorno relatado depois da liberação: o valor volta a ficar retido se ainda está retido ou livre; NÃO coberto se
--    outro pagamento já ocupou o saldo depois de uma liberação manual de risco (o relato fica gravado e o aparelho
--    exige o estorno).
-- 7. O prazo de 5 minutos (tchefood_stone_native_alert) é só de alerta: marca o valor retido como atrasado na lista do
--    gerente (tchefood_list_stone_retained). Não muda a soma reservada.
--
-- Nada das funções de db/schema_point_reserva.sql é refeito, fora a soma do item 4 (mesma assinatura).
-- tchefood_authorize_claim_refunded continua como está para as outras adquirentes; a da Stone nativa a chama.
-- Códigos (SQLSTATE): TF004 operador fora da loja ou segredo errado, TF005 reserva não encontrada nesta loja, TF006
-- dado inválido (DETAIL native_id_mismatch quando o identificador muda), TF007 não se aplica (reserva que não é da
-- Stone; DETAIL refund_required quando a resolução depois da liberação vem sem o estorno atestado para aquela versão;
-- stale_revision quando o servidor já conhece versão mais nova; not_retained), TF014 reserva com retorno da Stone sem
-- resolução (stone_return_pending).
-- =============================================================================

-- Prazo de ALERTA do valor retido (lista do gerente). Não libera nada.
CREATE OR REPLACE FUNCTION tchefood_stone_native_alert()
RETURNS INTERVAL LANGUAGE sql IMMUTABLE AS $$ SELECT INTERVAL '5 minutes' $$;
-- Rodada 13: o prazo liberava o saldo sozinho. Não existe mais.
DROP FUNCTION IF EXISTS tchefood_stone_native_protect();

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
    -- 0 = operação iniciada (relato feito antes de abrir a maquininha), nenhum retorno visto.
    seen_rev INT NOT NULL,
    settled_rev INT NOT NULL DEFAULT 0 CHECK (settled_rev >= 0),
    -- Reserva liberada e o valor continua reservado na conta, sem prazo: só sai com estorno atestado ou liberação
    -- manual de risco, os dois para esta operação e esta versão.
    retained BOOLEAN NOT NULL DEFAULT FALSE,
    retained_at TIMESTAMPTZ,
    -- Como a última retenção terminou: 'refund' (estorno atestado) ou 'manual' (liberação de risco), a versão e o registro.
    freed_by VARCHAR(10) CHECK (freed_by IS NULL OR freed_by IN ('refund', 'manual')),
    freed_rev INT,
    freed_audit_id UUID REFERENCES audit_logs(id),
    -- Chegou retorno depois de a reserva ser liberada; covered = o valor voltou a ficar (ou continuou) retido.
    after_release BOOLEAN NOT NULL DEFAULT FALSE,
    covered BOOLEAN NOT NULL DEFAULT FALSE,
    reported_by UUID NOT NULL REFERENCES staff_users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT stone_claim_native_seen_rev_check CHECK (seen_rev >= 0),
    CONSTRAINT stone_claim_native_rev_check CHECK (settled_rev <= seen_rev)
);
-- Banco que rodou a versão da rodada 13 deste arquivo: as colunas novas, e o que estava no prazo vira retido.
ALTER TABLE stone_claim_native DROP CONSTRAINT IF EXISTS stone_claim_native_seen_rev_check;
ALTER TABLE stone_claim_native ADD CONSTRAINT stone_claim_native_seen_rev_check CHECK (seen_rev >= 0);
ALTER TABLE stone_claim_native ADD COLUMN IF NOT EXISTS retained BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE stone_claim_native ADD COLUMN IF NOT EXISTS retained_at TIMESTAMPTZ;
ALTER TABLE stone_claim_native ADD COLUMN IF NOT EXISTS freed_by VARCHAR(10) CHECK (freed_by IS NULL OR freed_by IN ('refund', 'manual'));
ALTER TABLE stone_claim_native ADD COLUMN IF NOT EXISTS freed_rev INT;
ALTER TABLE stone_claim_native ADD COLUMN IF NOT EXISTS freed_audit_id UUID REFERENCES audit_logs(id);
-- Rodada 16: hora (do servidor) da última autorização de início dada a esta operação. Ver a seção 4b.
ALTER TABLE stone_claim_native ADD COLUMN IF NOT EXISTS start_authorized_at TIMESTAMPTZ;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stone_claim_native' AND column_name = 'protect_until') THEN
        UPDATE stone_claim_native n SET retained = TRUE, retained_at = COALESCE(n.retained_at, n.updated_at)
         WHERE (n.protect_until IS NOT NULL OR (n.after_release AND n.covered AND n.seen_rev > n.settled_rev))
           AND EXISTS (SELECT 1 FROM payment_claims pc WHERE pc.id = n.claim_id AND pc.status = 'released');
        ALTER TABLE stone_claim_native DROP COLUMN protect_until;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_stone_claim_native_order ON stone_claim_native(tenant_id, order_id);
ALTER TABLE stone_claim_native ENABLE ROW LEVEL SECURITY;

-- O aparelho só lê as linhas da própria loja; gravar, só pelas funções deste arquivo e pelo gatilho da reserva.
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

-- Os registros do estorno atestado e da liberação de risco só são gravados pelas funções deste arquivo: o aparelho
-- (anon/authenticated) não consegue forjar um (mesma regra de tchefood_guard_point_audit).
CREATE OR REPLACE FUNCTION tchefood_guard_stone_native_audit()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.action_type IN ('STONE_REFUND_ATTESTED', 'STONE_RISK_RELEASED') AND current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: registro da Stone só é gravado pelo servidor.';
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_audit_logs_stone_native BEFORE INSERT OR UPDATE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION tchefood_guard_stone_native_audit();

-- Há estorno atestado pelo gerente para ESTA operação nativa, numa versão igual ou mais nova que p_rev?
CREATE OR REPLACE FUNCTION tchefood_stone_refund_attested(p_tenant UUID, p_claim UUID, p_native_id VARCHAR, p_rev INT)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (
        SELECT 1 FROM audit_logs a
         WHERE a.tenant_id = p_tenant AND a.action_type = 'STONE_REFUND_ATTESTED'
           AND a.metadata->>'claim_id' = p_claim::text AND a.metadata->>'native_id' = p_native_id
           AND (a.metadata->>'rev')::int >= p_rev);
$$;

-- -----------------------------------------------------------------------------
-- 2. A soma reservada conta a reserva liberada com valor retido
-- -----------------------------------------------------------------------------
-- Como em db/schema_point_reserva.sql (aberta e sem pagamento aprovado com a chave), mais a reserva LIBERADA cuja
-- linha de stone_claim_native está retida. Não há relógio aqui.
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
                AND EXISTS (SELECT 1 FROM stone_claim_native n WHERE n.claim_id = pc.id AND n.retained)));
$$;

-- -----------------------------------------------------------------------------
-- 3. A liberação da reserva olha o relato
-- -----------------------------------------------------------------------------
-- Vale para toda liberação (segredo, gerente, troca de reserva): é um gatilho da tabela, não uma função nova.
-- Reserva sem linha: a maquininha não foi aberta por este app para ela (o relato vem antes de abrir), ou não é Stone
-- nativa (Stone Connect, maquininha separada com NSU digitado): segue como em db/schema_point_reserva.sql.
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
       SET retained = TRUE, retained_at = clock_timestamp(), freed_by = NULL, freed_rev = NULL, freed_audit_id = NULL, updated_at = clock_timestamp()
     WHERE claim_id = OLD.id;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_payment_claims_stone_native BEFORE UPDATE ON payment_claims
    FOR EACH ROW EXECUTE FUNCTION tchefood_payment_claim_stone_native();

-- -----------------------------------------------------------------------------
-- 4. O relato do aparelho
-- -----------------------------------------------------------------------------
-- p_seen_rev: versão pendente que o aparelho viu (0 = operação iniciada, antes de abrir a maquininha). p_settled_rev:
-- versão que ele encerrou e confirmou no livro (0 = nenhuma; nunca maior que p_seen_rev). O relato NUNCA tira a
-- retenção sozinho: encerrar no livro do aparelho não prova que a Stone não cobrou. Ordem das travas: conta, reserva,
-- relato (a mesma da liberação). Idempotente: as versões só sobem e o reenvio devolve o mesmo estado.
-- Devolve {idempotency_key, claim_status, seen_rev, settled_rev, pending, retained, after_release, covered}.
DROP FUNCTION IF EXISTS tchefood_report_stone_native(VARCHAR, UUID, TEXT, VARCHAR, INT, INT, BOOLEAN);
CREATE OR REPLACE FUNCTION tchefood_report_stone_native(
    p_key VARCHAR, p_staff UUID, p_release_token TEXT, p_native_id VARCHAR, p_seen_rev INT, p_settled_rev INT)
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
    v_retained BOOLEAN := FALSE;
    v_retained_at TIMESTAMPTZ;
    v_freed_by VARCHAR(10);
    v_freed_rev INT;
    v_freed_audit UUID;
    v_now TIMESTAMPTZ;
    v_free BIGINT;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    IF p_native_id IS NULL OR p_native_id !~ '^[A-Za-z0-9_.:-]{1,100}$'
       OR p_seen_rev IS NULL OR p_seen_rev < 0 OR p_seen_rev > 1000000000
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
        v_retained := v_native.retained;
        v_retained_at := v_native.retained_at;
        v_freed_by := v_native.freed_by;
        v_freed_rev := v_native.freed_rev;
        v_freed_audit := v_native.freed_audit_id;
    END IF;
    v_seen := GREATEST(v_old_seen, p_seen_rev);
    v_settled := GREATEST(v_old_settled, p_settled_rev);
    v_now := clock_timestamp();

    IF v_claim.status = 'released' THEN
        -- Resolver depois da liberação (uma versão que estava pendente, ou uma versão nova já encerrada no mesmo
        -- relato) é dizer "o dinheiro voltou": só com o estorno atestado pelo gerente para ESTA operação e ESTA versão
        -- (ou mais nova). O estorno atestado de uma versão anterior não serve (P0-75-40).
        IF v_settled > v_old_settled AND v_seen <= v_settled AND (v_was_pending OR v_seen > v_old_seen)
           AND NOT tchefood_stone_refund_attested(v_tenant, v_claim.id, p_native_id, v_settled) THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o retorno da Stone depois da liberação da reserva % só é resolvido com o estorno desta versão confirmado pelo gerente.', p_key
                USING ERRCODE = 'TF007', DETAIL = 'refund_required rev=' || v_settled;
        END IF;
        IF v_seen > v_settled THEN
            -- Retorno pendente com a reserva já liberada. Valor ainda retido: continua (coberto). Senão (o gerente já
            -- tinha liberado o risco, ou a reserva saiu sem linha): coberto só se o saldo continua livre na conta aberta.
            IF v_retained THEN
                v_covered := TRUE;
            ELSE
                v_free := round(v_order.remaining_balance * 100)::BIGINT
                          - tchefood_point_reserved_cents(v_tenant, v_claim.order_id, v_claim.idempotency_key);
                v_covered := v_order.status IN ('OPEN', 'PAYING') AND v_claim.amount_cents <= v_free;
                IF v_covered THEN
                    v_retained := TRUE;
                    v_retained_at := v_now;
                    v_freed_by := NULL;
                    v_freed_rev := NULL;
                    v_freed_audit := NULL;
                END IF;
            END IF;
            v_after := TRUE;
        ELSIF v_retained AND tchefood_stone_refund_attested(v_tenant, v_claim.id, p_native_id, v_seen) THEN
            -- Nada pendente e o estorno desta versão (ou mais nova) está atestado: o valor volta ao saldo.
            v_retained := FALSE;
            v_freed_by := 'refund';
            v_freed_rev := v_seen;
            SELECT a.id INTO v_freed_audit FROM audit_logs a
             WHERE a.tenant_id = v_tenant AND a.action_type = 'STONE_REFUND_ATTESTED' AND a.metadata->>'claim_id' = v_claim.id::text
               AND a.metadata->>'native_id' = p_native_id AND (a.metadata->>'rev')::int >= v_seen
             ORDER BY a.created_at LIMIT 1;
        END IF;
    END IF;

    IF v_exists THEN
        UPDATE stone_claim_native
           SET seen_rev = v_seen, settled_rev = v_settled, retained = v_retained, retained_at = v_retained_at,
               freed_by = v_freed_by, freed_rev = v_freed_rev, freed_audit_id = v_freed_audit,
               after_release = v_after, covered = v_covered, reported_by = p_staff, updated_at = v_now
         WHERE claim_id = v_claim.id;
    ELSE
        INSERT INTO stone_claim_native (claim_id, tenant_id, order_id, idempotency_key, native_id, seen_rev, settled_rev, retained, retained_at,
                                        after_release, covered, reported_by, created_at, updated_at)
        VALUES (v_claim.id, v_tenant, v_claim.order_id, v_claim.idempotency_key, p_native_id, v_seen, v_settled, v_retained, v_retained_at,
                v_after, v_covered, p_staff, v_now, v_now);
    END IF;
    RETURN jsonb_build_object('idempotency_key', v_claim.idempotency_key, 'claim_status', v_claim.status,
                              'seen_rev', v_seen, 'settled_rev', v_settled, 'pending', v_seen > v_settled,
                              'retained', v_retained, 'after_release', v_after, 'covered', v_covered);
END;
$$;

-- -----------------------------------------------------------------------------
-- 4b. Autorização para INICIAR a cobrança nativa (rodada 15, P0-75-38 residual)
-- -----------------------------------------------------------------------------
-- Não é o relato de recuperação: tchefood_report_stone_native aceita reserva já liberada (o retorno tardio precisa
-- disso), então a resposta dele não prova que há reserva protegendo o saldo. Esta função só devolve sucesso com a
-- reserva ABERTA, da Stone, desta loja, com o segredo certo, e com a linha da operação nativa gravada na mesma
-- transação. Reserva liberada ou consumida: TF007 (claim_released / claim_consumed). Reserva que não existe: TF005.
-- Outra operação nativa já ligada à reserva: TF006. Ordem das travas: conta, reserva, relato (a mesma da liberação):
-- a liberação que disputa com ela ou vem antes (e a autorização é recusada) ou vem depois (e encontra a linha: o
-- valor fica retido). Idempotente para a mesma operação; nunca baixa versões já relatadas.
-- Devolve {idempotency_key, claim_status: 'open', native_id, started: true}.
--
-- Validade da autorização (rodada 16, P0-75-38 residual). A resposta positiva pode demorar para chegar ao aparelho.
-- O aparelho só abre a maquininha até 20 s depois de ENVIAR o pedido (relógio dele, só duração; depois disso a
-- autorização venceu e nada é enviado à Stone). O servidor grava a hora de cada autorização dada
-- (start_authorized_at) e, por tchefood_stone_start_hold() = 60 s a partir dela, NÃO tira a retenção do valor: nem a
-- liberação manual de risco nem o estorno atestado (TF007, DETAIL start_in_transit). Como o pedido sai do aparelho
-- antes de o servidor autorizar, o prazo do aparelho termina antes do prazo do servidor: quando o gerente consegue
-- liberar o valor, aquela autorização já não abre a maquininha. Não é prazo da retenção: o valor continua retido sem
-- prazo, e o gerente libera normalmente passado 1 minuto. Cobrança já enviada que retorna depois é o retorno tardio
-- de sempre (seções 4 e 6), não muda.
CREATE OR REPLACE FUNCTION tchefood_stone_start_hold()
RETURNS INTERVAL LANGUAGE sql IMMUTABLE AS $$ SELECT INTERVAL '60 seconds' $$;

CREATE OR REPLACE FUNCTION tchefood_authorize_stone_start(p_key VARCHAR, p_staff UUID, p_release_token TEXT, p_native_id VARCHAR)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_claim payment_claims%ROWTYPE;
    v_native stone_claim_native%ROWTYPE;
    v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    IF p_native_id IS NULL OR p_native_id !~ '^[A-Za-z0-9_.:-]{1,100}$' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: identificador da operação da Stone inválido.' USING ERRCODE = 'TF006';
    END IF;
    IF p_staff IS NULL OR NOT EXISTS (SELECT 1 FROM staff_users u WHERE u.id = p_staff AND u.tenant_id = v_tenant) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: operador não é da equipe desta loja.' USING ERRCODE = 'TF004';
    END IF;
    SELECT * INTO v_claim FROM payment_claims WHERE tenant_id = v_tenant AND idempotency_key = p_key;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: reserva de pagamento não encontrada nesta loja.' USING ERRCODE = 'TF005';
    END IF;
    IF v_claim.release_token_hash IS NULL OR p_release_token IS NULL
       OR sha256(convert_to(p_release_token, 'UTF8')) <> v_claim.release_token_hash THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: só o aparelho que pediu a reserva inicia a cobrança dela.' USING ERRCODE = 'TF004';
    END IF;
    IF v_claim.acquirer <> 'STONE' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % não é de uma cobrança Stone.', p_key USING ERRCODE = 'TF007', DETAIL = 'not_stone';
    END IF;
    PERFORM 1 FROM orders o WHERE o.id = v_claim.order_id AND o.tenant_id = v_tenant FOR UPDATE;
    SELECT * INTO v_claim FROM payment_claims WHERE id = v_claim.id FOR UPDATE;
    -- O estado que vale é o lido COM a trava: a liberação concorrente já terminou ou ainda não começou.
    IF v_claim.status <> 'open' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % não está mais aberta; a cobrança não pode começar.', p_key
            USING ERRCODE = 'TF007', DETAIL = 'claim_' || v_claim.status;
    END IF;
    SELECT * INTO v_native FROM stone_claim_native WHERE claim_id = v_claim.id FOR UPDATE;
    IF FOUND THEN
        IF v_native.native_id <> p_native_id THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % já tem outra operação da Stone relatada.', p_key USING ERRCODE = 'TF006', DETAIL = 'native_id_mismatch';
        END IF;
        -- Cada autorização dada renova a hora: o aparelho conta o prazo dele a partir do pedido que foi respondido.
        UPDATE stone_claim_native SET start_authorized_at = clock_timestamp() WHERE claim_id = v_claim.id;
    ELSE
        INSERT INTO stone_claim_native (claim_id, tenant_id, order_id, idempotency_key, native_id, seen_rev, settled_rev, retained,
                                        after_release, covered, reported_by, created_at, updated_at, start_authorized_at)
        VALUES (v_claim.id, v_tenant, v_claim.order_id, v_claim.idempotency_key, p_native_id, 0, 0, FALSE, FALSE, FALSE, p_staff, v_now, v_now, clock_timestamp());
    END IF;
    RETURN jsonb_build_object('idempotency_key', v_claim.idempotency_key, 'claim_status', v_claim.status, 'native_id', p_native_id, 'started', TRUE);
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Estorno atestado da Stone nativa: ligado à operação e à versão conferida (P0-75-40)
-- -----------------------------------------------------------------------------
-- O mesmo "Estornei / devolvi" de tchefood_authorize_claim_refunded (que é chamada aqui: PIN, bloqueio, motivo, reserva
-- liberada, registro CLAIM_RELEASED_REFUNDED da reserva), mais UM registro STONE_REFUND_ATTESTED por (reserva,
-- operação nativa, versão). É este registro que o relato confere. Reenvio da mesma versão: devolve o mesmo registro.
-- Versão mais velha que a conhecida pelo servidor: TF007 stale_revision (o gerente conferiu um retorno que já mudou).
-- Devolve o id do registro da versão; NULL = PIN errado ou bloqueado.
CREATE OR REPLACE FUNCTION tchefood_authorize_stone_refund(
    p_key VARCHAR, p_staff UUID, p_manager_pin VARCHAR, p_reason TEXT, p_metadata JSONB, p_native_id VARCHAR, p_rev INT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_base UUID;
    v_claim payment_claims%ROWTYPE;
    v_native stone_claim_native%ROWTYPE;
    v_manager UUID;
    v_id UUID;
BEGIN
    IF p_native_id IS NULL OR p_native_id !~ '^[A-Za-z0-9_.:-]{1,100}$' OR p_rev IS NULL OR p_rev < 0 OR p_rev > 1000000000 THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: estorno da Stone sem a operação e a versão conferidas.' USING ERRCODE = 'TF006';
    END IF;
    -- Confere tudo o que a função das outras adquirentes confere (e grava o registro da reserva, uma vez só).
    v_base := tchefood_authorize_claim_refunded(p_key, p_staff, p_manager_pin, p_reason, p_metadata);
    IF v_base IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO v_claim FROM payment_claims WHERE tenant_id = v_tenant AND idempotency_key = p_key;
    IF v_claim.acquirer <> 'STONE' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % não é de uma cobrança Stone.', p_key USING ERRCODE = 'TF007';
    END IF;
    PERFORM 1 FROM orders o WHERE o.id = v_claim.order_id AND o.tenant_id = v_tenant FOR UPDATE;
    SELECT * INTO v_claim FROM payment_claims WHERE id = v_claim.id FOR UPDATE;
    SELECT * INTO v_native FROM stone_claim_native WHERE claim_id = v_claim.id FOR UPDATE;
    IF FOUND THEN
        IF v_native.native_id <> p_native_id THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % já tem outra operação da Stone relatada.', p_key USING ERRCODE = 'TF006', DETAIL = 'native_id_mismatch';
        END IF;
        IF p_rev < v_native.seen_rev THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a maquininha Stone enviou um retorno mais novo desta cobrança (chave %): confira a versão atual antes de confirmar o estorno.', p_key
                USING ERRCODE = 'TF007', DETAIL = 'stale_revision seen_rev=' || v_native.seen_rev;
        END IF;
        -- Autorização de início ainda válida no aparelho: o estorno atestado não tira a retenção agora (seção 4b).
        IF v_native.retained AND v_native.seen_rev <= v_native.settled_rev AND v_native.start_authorized_at IS NOT NULL
           AND clock_timestamp() < v_native.start_authorized_at + tchefood_stone_start_hold() THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a cobrança da Stone desta reserva (%) foi autorizada há menos de 1 minuto e a maquininha ainda pode abrir. Aguarde 1 minuto e confira de novo.', p_key
                USING ERRCODE = 'TF007', DETAIL = 'start_in_transit';
        END IF;
    END IF;
    SELECT a.id INTO v_id FROM audit_logs a
     WHERE a.tenant_id = v_tenant AND a.action_type = 'STONE_REFUND_ATTESTED' AND a.metadata->>'claim_id' = v_claim.id::text
       AND a.metadata->>'native_id' = p_native_id AND (a.metadata->>'rev')::int = p_rev
     ORDER BY a.created_at LIMIT 1;
    IF v_id IS NULL THEN
        SELECT m.id INTO v_manager FROM staff_users m
         WHERE m.tenant_id = v_tenant AND m.pin_code = p_manager_pin AND m.active AND m.role IN ('MANAGER', 'OWNER');
        INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, authorized_by_manager_id, action_type, amount_impact, reason, metadata)
        VALUES (v_tenant, v_claim.order_id, p_staff, v_manager, 'STONE_REFUND_ATTESTED', 0, trim(p_reason),
                jsonb_build_object('claim_id', v_claim.id, 'idempotency_key', v_claim.idempotency_key, 'amount_cents', v_claim.amount_cents,
                                   'native_id', p_native_id, 'rev', p_rev, 'claim_refund_audit_id', v_base, 'server_verified', true))
        RETURNING id INTO v_id;
    END IF;
    -- Sem retorno pendente no servidor: o estorno desta versão já devolve o valor retido ao saldo. Com retorno pendente,
    -- o valor sai quando o aparelho relatar o encerramento desta versão no livro (tchefood_report_stone_native).
    IF v_native.claim_id IS NOT NULL AND v_native.retained AND v_native.seen_rev <= v_native.settled_rev THEN
        UPDATE stone_claim_native
           SET retained = FALSE, freed_by = 'refund', freed_rev = p_rev, freed_audit_id = v_id, updated_at = clock_timestamp()
         WHERE claim_id = v_claim.id;
    END IF;
    RETURN v_id;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Liberação manual de risco: o gerente conferiu o extrato da Stone e não houve cobrança
-- -----------------------------------------------------------------------------
-- Qualquer aparelho da loja, com PIN de gerente ou dono e motivo (10+): não precisa do segredo da reserva (o aparelho
-- que cobrou pode ter quebrado). Só valor retido de reserva liberada, SEM retorno pendente (retorno pendente é
-- estorno: TF014), e só para a versão que o servidor conhece (p_rev = seen_rev; senão TF007 stale_revision).
-- Ordem: motivo e dados (TF006), operador ativo (TF004), trava do PIN da loja, reserva (TF005), Stone nativa com linha
-- (TF007 not_stone_native), bloqueio de 3 erros em 60 s (MANAGER_PIN_LOCKOUT, NULL), PIN (MANAGER_PIN_FAILED, NULL).
-- Grava UM registro STONE_RISK_RELEASED por liberação; reenvio da mesma versão já liberada devolve o mesmo registro.
-- É uma decisão do gerente, não uma prova: retorno que chegar depois volta a reter o valor se o saldo estiver livre.
CREATE OR REPLACE FUNCTION tchefood_release_stone_risk(
    p_key VARCHAR, p_staff UUID, p_manager_pin VARCHAR, p_reason TEXT, p_native_id VARCHAR, p_rev INT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_claim payment_claims%ROWTYPE;
    v_native stone_claim_native%ROWTYPE;
    v_manager staff_users%ROWTYPE;
    v_failures INT;
    v_checked_at TIMESTAMPTZ;
    v_id UUID;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    IF p_reason IS NULL OR length(trim(p_reason)) < 10 OR length(trim(p_reason)) > 500 THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: motivo obrigatório (de 10 a 500 caracteres).' USING ERRCODE = 'TF006';
    END IF;
    IF p_native_id IS NULL OR p_native_id !~ '^[A-Za-z0-9_.:-]{1,100}$' OR p_rev IS NULL OR p_rev < 0 OR p_rev > 1000000000 THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: liberação de risco sem a operação e a versão conferidas.' USING ERRCODE = 'TF006';
    END IF;
    IF p_staff IS NULL OR NOT EXISTS (SELECT 1 FROM staff_users u WHERE u.id = p_staff AND u.tenant_id = v_tenant AND u.active) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: operador não é da equipe ativa desta loja.' USING ERRCODE = 'TF004';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('tchefood_manager_pin:' || v_tenant::text));
    SELECT * INTO v_claim FROM payment_claims WHERE tenant_id = v_tenant AND idempotency_key = p_key;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: reserva de pagamento não encontrada nesta loja.' USING ERRCODE = 'TF005';
    END IF;
    PERFORM 1 FROM orders o WHERE o.id = v_claim.order_id AND o.tenant_id = v_tenant FOR UPDATE;
    SELECT * INTO v_claim FROM payment_claims WHERE id = v_claim.id FOR UPDATE;
    SELECT * INTO v_native FROM stone_claim_native WHERE claim_id = v_claim.id FOR UPDATE;
    IF NOT FOUND OR v_claim.acquirer <> 'STONE' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % não tem cobrança da Stone nativa relatada.', p_key USING ERRCODE = 'TF007', DETAIL = 'not_stone_native';
    END IF;
    IF v_native.native_id <> p_native_id THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % tem outra operação da Stone relatada.', p_key USING ERRCODE = 'TF006', DETAIL = 'native_id_mismatch';
    END IF;
    IF v_claim.status <> 'released' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % não foi liberada (está %); não há valor retido.', p_key,
            CASE v_claim.status WHEN 'open' THEN 'aberta' ELSE 'paga' END
            USING ERRCODE = 'TF007', DETAIL = CASE v_claim.status WHEN 'open' THEN 'claim_open' ELSE 'claim_consumed' END;
    END IF;
    IF v_native.seen_rev > v_native.settled_rev THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a maquininha Stone devolveu um retorno desta cobrança (chave %) que ainda não foi resolvido: o caminho é o estorno, não a liberação.', p_key
            USING ERRCODE = 'TF014', DETAIL = 'stone_return_pending seen_rev=' || v_native.seen_rev || ' settled_rev=' || v_native.settled_rev;
    END IF;
    IF p_rev <> v_native.seen_rev THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a versão conferida (%) não é a que o servidor conhece desta cobrança (%). Atualize a lista e confira de novo.', p_rev, v_native.seen_rev
            USING ERRCODE = 'TF007', DETAIL = 'stale_revision seen_rev=' || v_native.seen_rev;
    END IF;
    -- Autorização de início ainda válida no aparelho: a maquininha ainda pode abrir com ela, então o valor não sai da
    -- retenção agora (seção 4b). Antes do PIN: a recusa não conta tentativa nem grava registro.
    IF v_native.retained AND v_native.start_authorized_at IS NOT NULL
       AND clock_timestamp() < v_native.start_authorized_at + tchefood_stone_start_hold() THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a cobrança da Stone desta reserva (%) foi autorizada há menos de 1 minuto e a maquininha ainda pode abrir. Aguarde 1 minuto, confira o extrato de novo e libere.', p_key
            USING ERRCODE = 'TF007', DETAIL = 'start_in_transit';
    END IF;
    v_checked_at := clock_timestamp();
    SELECT count(*) INTO v_failures FROM audit_logs a
     WHERE a.tenant_id = v_tenant AND a.action_type = 'MANAGER_PIN_FAILED'
       AND a.created_at >= v_checked_at - INTERVAL '60 seconds' AND a.created_at <= v_checked_at;
    IF v_failures >= 3 THEN
        INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, action_type, reason, metadata, created_at)
        VALUES (v_tenant, v_claim.order_id, p_staff, 'MANAGER_PIN_LOCKOUT', 'PIN de gerente bloqueado por excesso de tentativas',
                jsonb_build_object('attempted_action', 'STONE_RISK_RELEASED', 'idempotency_key', p_key), v_checked_at);
        RETURN NULL;
    END IF;
    SELECT * INTO v_manager FROM staff_users m
     WHERE m.tenant_id = v_tenant AND m.pin_code = p_manager_pin AND m.active AND m.role IN ('MANAGER', 'OWNER');
    IF NOT FOUND THEN
        INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, action_type, reason, metadata, created_at)
        VALUES (v_tenant, v_claim.order_id, p_staff, 'MANAGER_PIN_FAILED', 'PIN de gerente incorreto',
                jsonb_build_object('attempted_action', 'STONE_RISK_RELEASED', 'idempotency_key', p_key), v_checked_at);
        RETURN NULL;
    END IF;
    IF NOT v_native.retained THEN
        -- Reenvio (resposta perdida): a mesma versão já liberada devolve o mesmo registro. Outra situação: nada a liberar.
        IF v_native.freed_by = 'manual' AND v_native.freed_rev = p_rev AND v_native.freed_audit_id IS NOT NULL THEN
            RETURN v_native.freed_audit_id;
        END IF;
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva % não tem valor retido.', p_key USING ERRCODE = 'TF007', DETAIL = 'not_retained';
    END IF;
    INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, authorized_by_manager_id, action_type, amount_impact, reason, metadata)
    VALUES (v_tenant, v_claim.order_id, p_staff, v_manager.id, 'STONE_RISK_RELEASED', 0, trim(p_reason),
            jsonb_build_object('claim_id', v_claim.id, 'idempotency_key', v_claim.idempotency_key, 'amount_cents', v_claim.amount_cents,
                               'method', v_claim.method, 'native_id', p_native_id, 'rev', p_rev, 'retained_at', v_native.retained_at,
                               'manager_name', v_manager.name, 'server_verified', true))
    RETURNING id INTO v_id;
    UPDATE stone_claim_native
       SET retained = FALSE, freed_by = 'manual', freed_rev = p_rev, freed_audit_id = v_id, updated_at = clock_timestamp()
     WHERE claim_id = v_claim.id;
    RETURN v_id;
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. O que o gerente precisa conferir: valores retidos e retornos sem cobertura desta loja
-- -----------------------------------------------------------------------------
-- overdue = retido há mais que o prazo de alerta (só aviso). p_order: só os desta conta (o filtro vem ANTES do limite:
-- com mais de 200 valores retidos na loja, a conta que o caixa abriu ainda mostra os dela). Sem p_order, os 200 mais antigos.
DROP FUNCTION IF EXISTS tchefood_list_stone_retained();
CREATE OR REPLACE FUNCTION tchefood_list_stone_retained(p_order UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.retained_at NULLS LAST, r.idempotency_key), '[]'::jsonb) FROM (
        SELECT n.idempotency_key, n.order_id, pc.amount_cents, pc.method, n.native_id, n.seen_rev, n.settled_rev,
               n.seen_rev > n.settled_rev AS pending, n.retained, n.retained_at, n.after_release, n.covered,
               (n.retained AND n.retained_at IS NOT NULL AND n.retained_at + tchefood_stone_native_alert() < clock_timestamp()) AS overdue
          FROM stone_claim_native n JOIN payment_claims pc ON pc.id = n.claim_id
         WHERE n.tenant_id = tchefood_tenant() AND pc.status = 'released'
           AND (p_order IS NULL OR n.order_id = p_order)
           AND (n.retained OR (n.after_release AND n.seen_rev > n.settled_rev))
         ORDER BY n.retained_at NULLS LAST, n.idempotency_key LIMIT 200) r;
$$;

-- -----------------------------------------------------------------------------
-- 8. Quem pode chamar o quê
-- -----------------------------------------------------------------------------
DO $$
DECLARE
    v_fn TEXT;
    v_device TEXT[] := ARRAY[
        'tchefood_report_stone_native(VARCHAR, UUID, TEXT, VARCHAR, INT, INT)',
        'tchefood_authorize_stone_start(VARCHAR, UUID, TEXT, VARCHAR)',
        'tchefood_authorize_stone_refund(VARCHAR, UUID, VARCHAR, TEXT, JSONB, VARCHAR, INT)',
        'tchefood_release_stone_risk(VARCHAR, UUID, VARCHAR, TEXT, VARCHAR, INT)',
        'tchefood_list_stone_retained(uuid)'];
BEGIN
    FOREACH v_fn IN ARRAY v_device || ARRAY[
        'tchefood_stone_native_alert()',
        'tchefood_stone_start_hold()',
        'tchefood_payment_claims_reserved_cents(UUID, UUID, VARCHAR)',
        'tchefood_payment_claim_stone_native()',
        'tchefood_guard_stone_native_audit()',
        'tchefood_stone_refund_attested(UUID, UUID, VARCHAR, INT)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', v_fn);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', v_fn);
        END IF;
    END LOOP;
    FOREACH v_fn IN ARRAY v_device LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_fn);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_fn);
        END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION tchefood_payment_claims_reserved_cents(UUID, UUID, VARCHAR) TO service_role;
        GRANT EXECUTE ON FUNCTION tchefood_stone_native_alert() TO service_role;
    END IF;
END $$;

-- Cópia de db/schema_stone_connect.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- Tchê Food — Stone Connect pela nuvem (TEF): a cobrança vai à maquininha Stone pelo servidor
-- Aplicar depois de db/schema_mercado_pago.sql e db/schema_point_reserva.sql. Idempotente: pode rodar de novo.
-- =============================================================================
-- A cobrança Stone é a reserva de pagamento (payment_claims, acquirer STONE, db/schema_point_reserva.sql) mais uma
-- linha de stone_charges com a MESMA chave: a reserva já segura o saldo, o pedido na Stone é só a prova de que o cartão
-- passou. Nada das regras da Point muda: a Stone não usa terminal_charges.
--
-- 1. O Connect não deduplica a criação do pedido (createRetryPolicy "never"): repetir o POST cria outro pedido na
--    maquininha e o cliente poderia pagar duas vezes. Por isso o envio é UM só por cobrança, para sempre:
--    tchefood_begin_stone_dispatch marca dispatched_at com um UPDATE atômico e só quem ganhou manda o pedido. Envio
--    sem resposta nunca é repetido: procura-se o pedido pela referência (o "code" do pedido é a chave) e, não achando,
--    a cobrança vai para revisão manual e segue segurando o saldo.
-- 2. Aprovada só com a prova completa lida do Pagar.me pelo servidor: NSU (code da charge), autorização, bandeira,
--    número de série da maquininha (na linha da cobrança) e valor pago igual ao da cobrança. O gatilho recusa aprovar sem isso.
-- 3. O pagamento STONE com a chave de uma cobrança desta tabela só entra quando a cobrança está aprovada e confere
--    (conta, forma, valor, NSU, autorização, bandeira, maquininha e CNPJ). Sem cobrança com a chave, nada muda
--    (o retorno do app nativo da Stone continua como antes).
-- 4. A reserva de uma cobrança que pode ter dinheiro (enviada e não recusada/cancelada/estornada, ou aprovada) não é
--    liberada: o gatilho de payment_claims recusa (TF011). A cobrança "creating" que nunca foi enviada não segura.
-- 5. Revisão manual só sai pelo fim verificado (tchefood_resolve_stone_charge): PIN de gerente conferido aqui, UM
--    registro STONE_CHARGE_RESOLVED em audit_logs com a leitura do Pagar.me, e o gatilho confere o registro.
-- 6. Encerrar (tchefood_request_stone_cancel) não estorna: só impede o envio (cobrança nunca enviada = cancelada com
--    prova) ou pede ao Pagar.me que feche o pedido sem pagamento. Um pagamento que apareça depois vence.
--
-- Códigos (SQLSTATE) como em db/schema_mercado_pago.sql: TF001 conta fora do servidor, TF002 conta encerrada, TF004
-- operador fora da equipe ativa, TF005 não encontrada, TF006 dado inválido, TF007 não se aplica, TF009 chave em uso,
-- TF010 sem a reserva que cobre a cobrança (DETAIL claim_required) ou maquininha desativada (terminal_inactive),
-- TF011 reserva de cobrança Stone em andamento (DETAIL stone_charge_open).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. A chave do Pagar.me (Secret Key da loja) fica na mesma tabela de segredos da Point
-- -----------------------------------------------------------------------------
ALTER TABLE payment_provider_secrets DROP CONSTRAINT IF EXISTS payment_provider_secrets_provider_check;
ALTER TABLE payment_provider_secrets ADD CONSTRAINT payment_provider_secrets_provider_check CHECK (provider IN ('mercado_pago_point', 'stone_connect'));

-- -----------------------------------------------------------------------------
-- 2. Cobranças enviadas à maquininha Stone pela nuvem
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stone_charges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- A mesma chave da reserva (payment_claims) e do pagamento (payments.idempotency_key). O "code" do pedido no
    -- Pagar.me é esta chave: é por ela que se acha o pedido de uma criação sem resposta.
    idempotency_key VARCHAR(50) NOT NULL UNIQUE CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{1,50}$'),
    -- Sem FK (como terminal_charges): a conta pode estar na fila do aparelho; a reserva já prova que ela existe.
    order_id UUID NOT NULL,
    terminal_id UUID NOT NULL REFERENCES pos_terminals(id),
    -- Número de série da maquininha como cadastrado em pos_terminals (igual ao da etiqueta; o Pagar.me devolve em maiúsculas).
    external_terminal_id VARCHAR(60) NOT NULL,
    method VARCHAR(10) NOT NULL CHECK (method IN ('CREDIT', 'DEBIT')),
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    status VARCHAR(20) NOT NULL CHECK (status IN ('creating', 'pending', 'at_terminal', 'approved', 'rejected', 'cancelled', 'refunded', 'manual_review')),
    external_order_id VARCHAR(100),
    -- Charge paga no pedido (ch_...), NSU (code da charge), autorização e bandeira: o comprovante da aprovação.
    external_charge_id VARCHAR(50),
    nsu VARCHAR(50),
    authorization_code VARCHAR(50),
    card_brand VARCHAR(20),
    paid_amount_cents BIGINT,
    raw_status VARCHAR(50),
    raw_status_detail VARCHAR(80),
    created_by UUID NOT NULL REFERENCES staff_users(id),
    -- Hora (do banco) do ÚNICO envio do pedido. NULL = nenhum envio saiu daqui.
    dispatched_at TIMESTAMPTZ,
    cancel_reason VARCHAR(10) CHECK (cancel_reason IN ('timeout', 'operator')),
    cancel_requested_by UUID REFERENCES staff_users(id),
    cancel_requested_at TIMESTAMPTZ,
    -- Hora (do banco) em que o pedido foi visto FECHADO no Pagar.me depois do encerramento pedido. A espera de ~1 minuto da
    -- maquininha (que ainda aceita cartão) conta daqui, não do pedido de encerramento. Grava uma vez, só com encerramento pedido e pedido ligado.
    closed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT stone_charges_cancel_pair_check CHECK ((cancel_reason IS NULL) = (cancel_requested_at IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_stone_charges_order ON stone_charges(tenant_id, order_id);
ALTER TABLE stone_charges ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    v_role TEXT;
BEGIN
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('REVOKE ALL ON stone_charges FROM %I', v_role);
        END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT SELECT ON stone_charges TO authenticated;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'stone_charges' AND policyname = 'stone_charges_tenant_read') THEN
        CREATE POLICY stone_charges_tenant_read ON stone_charges FOR SELECT USING (tenant_id = tchefood_tenant());
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2b. O que a cobrança pode e não pode fazer (vale para qualquer papel, inclusive a service role)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_stone_charge_guard()
RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
    v_flag TEXT;
    v_resolution BOOLEAN := FALSE;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'creating' OR NEW.external_order_id IS NOT NULL OR NEW.external_charge_id IS NOT NULL OR NEW.nsu IS NOT NULL
           OR NEW.authorization_code IS NOT NULL OR NEW.card_brand IS NOT NULL OR NEW.paid_amount_cents IS NOT NULL
           OR NEW.dispatched_at IS NOT NULL OR NEW.cancel_requested_at IS NOT NULL OR NEW.closed_at IS NOT NULL THEN
            RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone nasce "creating", sem pedido, comprovante, envio, fechamento nem encerramento.' USING ERRCODE = 'TF007';
        END IF;
        RETURN NEW;
    END IF;
    NEW.updated_at := clock_timestamp();
    -- Revisão manual só sai pelo fim verificado (registro STONE_CHARGE_RESOLVED desta cobrança e deste fim).
    IF OLD.status = 'manual_review' AND NEW.status <> 'manual_review' THEN
        v_flag := current_setting('tchefood.stone_resolution', true);
        IF NEW.status IN ('approved', 'rejected', 'cancelled', 'refunded')
           AND v_flag ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           AND EXISTS (SELECT 1 FROM audit_logs a
                        WHERE a.id = v_flag::uuid AND a.tenant_id = OLD.tenant_id AND a.action_type = 'STONE_CHARGE_RESOLVED'
                          AND a.authorized_by_manager_id IS NOT NULL
                          AND a.metadata->>'charge_id' = OLD.id::text AND a.metadata->>'to' = NEW.status) THEN
            v_resolution := TRUE;
        ELSE
            RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone % está em revisão manual e só sai dela pelo fim verificado (PIN de gerente e a leitura do Pagar.me).', OLD.idempotency_key
                USING ERRCODE = 'TF007';
        END IF;
    END IF;
    IF OLD.status IN ('approved', 'rejected', 'cancelled', 'refunded') THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone % já está "%" e não muda mais.', OLD.idempotency_key, OLD.status USING ERRCODE = 'TF007';
    END IF;
    IF NEW.status = 'creating' AND OLD.status <> 'creating' THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone % não volta para "creating".', OLD.idempotency_key USING ERRCODE = 'TF007';
    END IF;
    IF NEW.id <> OLD.id OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.tenant_id <> OLD.tenant_id OR NEW.order_id <> OLD.order_id
       OR NEW.terminal_id <> OLD.terminal_id OR NEW.external_terminal_id <> OLD.external_terminal_id OR NEW.method <> OLD.method
       OR NEW.amount_cents <> OLD.amount_cents OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: conta, maquininha, forma, valor, operador e hora da cobrança Stone não mudam.' USING ERRCODE = 'TF007';
    END IF;
    -- O envio é um só: marcado uma vez, com a cobrança ainda "creating", sem pedido e sem encerramento pedido.
    IF OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone % já foi enviada.', OLD.idempotency_key USING ERRCODE = 'TF007';
    END IF;
    IF OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL
       AND (OLD.status <> 'creating' OR NEW.status <> 'creating' OR OLD.external_order_id IS NOT NULL OR OLD.cancel_requested_at IS NOT NULL) THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone % não pode mais ser enviada.', OLD.idempotency_key USING ERRCODE = 'TF007';
    END IF;
    -- O pedido ligado à cobrança não troca; só liga depois do envio.
    IF OLD.external_order_id IS NOT NULL AND NEW.external_order_id IS DISTINCT FROM OLD.external_order_id THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone % já tem pedido no Pagar.me.', OLD.idempotency_key USING ERRCODE = 'TF007';
    END IF;
    IF OLD.external_order_id IS NULL AND NEW.external_order_id IS NOT NULL AND NEW.dispatched_at IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: pedido do Pagar.me ligado a uma cobrança Stone que nunca foi enviada.' USING ERRCODE = 'TF007';
    END IF;
    -- O encerramento pedido não some nem muda.
    IF OLD.cancel_requested_at IS NOT NULL
       AND (NEW.cancel_requested_at IS DISTINCT FROM OLD.cancel_requested_at OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason
            OR NEW.cancel_requested_by IS DISTINCT FROM OLD.cancel_requested_by) THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: o encerramento da cobrança Stone % já foi registrado.', OLD.idempotency_key USING ERRCODE = 'TF007';
    END IF;
    -- O fechamento visto (a hora em que o pedido foi visto fechado, por quem pediu o encerramento ou não): grava uma vez
    -- (hora do banco), com o pedido ligado.
    IF NEW.closed_at IS DISTINCT FROM OLD.closed_at THEN
        IF OLD.closed_at IS NOT NULL OR NEW.closed_at IS NULL OR NEW.external_order_id IS NULL THEN
            RAISE EXCEPTION 'TCHEFOOD_COBRANCA: o fechamento da cobrança Stone % só se registra uma vez, com o pedido ligado.', OLD.idempotency_key USING ERRCODE = 'TF007';
        END IF;
        NEW.closed_at := clock_timestamp();
    END IF;
    -- Estados com pedido (na fila, na maquininha, aprovada, estornada) só existem com o pedido ligado.
    IF NEW.status IN ('pending', 'at_terminal', 'approved', 'refunded') AND NEW.external_order_id IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: cobrança Stone "%" sem pedido no Pagar.me.', NEW.status USING ERRCODE = 'TF007';
    END IF;
    -- "Cancelada" sem pedido só quando nenhum envio saiu daqui (com envio sem resposta o resultado é desconhecido), também na
    -- conferência do gerente: ali o fim vem com o pedido ligado, o fechamento visto e os 120 s abaixo.
    IF NEW.status = 'cancelled' AND NEW.external_order_id IS NULL AND NEW.dispatched_at IS NOT NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: cobrança Stone enviada e sem pedido conhecido não vira "cancelada" sem prova.' USING ERRCODE = 'TF007';
    END IF;
    -- Pedido no Pagar.me visto fechado sem pagamento: "cancelada" só 120 s depois de visto o fechamento (a maquininha larga
    -- o pedido em até ~1 minuto e o cliente ainda pode passar o cartão), quem quer que tenha fechado o pedido e mesmo na
    -- conferência do gerente. A hora é a do banco; a Edge Function não decide sozinha.
    IF NEW.status = 'cancelled' AND NEW.external_order_id IS NOT NULL
       AND (NEW.closed_at IS NULL OR clock_timestamp() < NEW.closed_at + INTERVAL '120 seconds') THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: cobrança Stone com pedido só vira "cancelada" 120 segundos depois de visto o fechamento do pedido.' USING ERRCODE = 'TF007';
    END IF;
    IF NEW.status = 'approved' AND (NULLIF(btrim(NEW.external_charge_id), '') IS NULL OR NULLIF(btrim(NEW.nsu), '') IS NULL
       OR NULLIF(btrim(NEW.authorization_code), '') IS NULL OR NULLIF(btrim(NEW.card_brand), '') IS NULL
       OR NEW.paid_amount_cents IS DISTINCT FROM NEW.amount_cents) THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: aprovada sem comprovante completo (charge, NSU, autorização, bandeira e valor pago).' USING ERRCODE = 'TF007';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_stone_charges_guard BEFORE INSERT OR UPDATE ON stone_charges
    FOR EACH ROW EXECUTE FUNCTION tchefood_stone_charge_guard();

-- O aparelho (anon/authenticated) não grava o registro do fim verificado.
CREATE OR REPLACE FUNCTION tchefood_guard_stone_audit()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.action_type = 'STONE_CHARGE_RESOLVED' AND current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: registro da Stone só é gravado pelo servidor.';
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_audit_logs_stone BEFORE INSERT OR UPDATE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION tchefood_guard_stone_audit();

-- -----------------------------------------------------------------------------
-- 3. Abrir a cobrança: só com a reserva aberta da mesma chave
-- -----------------------------------------------------------------------------
-- Conta, forma e valor vêm da RESERVA (o aparelho não os repete aqui): a cobrança é exatamente o que foi reservado.
-- A maquininha precisa ser Stone, da loja e ativa no caixa (travada FOR SHARE na mesma transação). Reenvio da mesma
-- chave devolve a cobrança já gravada (o chamador confere se é o mesmo pedido).
CREATE OR REPLACE FUNCTION tchefood_open_stone_charge(p_tenant UUID, p_key VARCHAR, p_terminal UUID, p_staff UUID)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_claim payment_claims%ROWTYPE;
    v_order orders%ROWTYPE;
    v_terminal pos_terminals%ROWTYPE;
    v_id UUID;
BEGIN
    IF p_staff IS NULL OR NOT EXISTS (SELECT 1 FROM staff_users u WHERE u.id = p_staff AND u.tenant_id = p_tenant AND u.active) THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: operador não é da equipe ativa desta loja.' USING ERRCODE = 'TF004';
    END IF;
    SELECT id INTO v_id FROM stone_charges WHERE idempotency_key = p_key AND tenant_id = p_tenant;
    IF FOUND THEN
        RETURN v_id;
    END IF;
    IF EXISTS (SELECT 1 FROM stone_charges c WHERE c.idempotency_key = p_key AND c.tenant_id <> p_tenant)
       OR EXISTS (SELECT 1 FROM terminal_charges c WHERE c.idempotency_key = p_key)
       OR EXISTS (SELECT 1 FROM payments p WHERE p.idempotency_key = p_key) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a chave % já está em uso (outra reserva, cobrança ou pagamento).', p_key USING ERRCODE = 'TF009', DETAIL = 'key_in_use';
    END IF;
    SELECT * INTO v_claim FROM payment_claims pc WHERE pc.tenant_id = p_tenant AND pc.idempotency_key = p_key;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone precisa da reserva do pagamento (chave %). Nada foi cobrado.', p_key USING ERRCODE = 'TF010', DETAIL = 'claim_required';
    END IF;
    -- A conta antes de tudo (a ordem de tchefood_claim_payment e do gatilho de payments).
    SELECT * INTO v_order FROM orders WHERE id = v_claim.order_id AND tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a conta ainda não está no servidor. Aguarde a sincronização e cobre de novo.' USING ERRCODE = 'TF001';
    END IF;
    SELECT id INTO v_id FROM stone_charges WHERE idempotency_key = p_key AND tenant_id = p_tenant;
    IF FOUND THEN
        RETURN v_id;
    END IF;
    SELECT * INTO v_claim FROM payment_claims pc WHERE pc.tenant_id = p_tenant AND pc.idempotency_key = p_key;
    IF v_claim.status <> 'open' OR v_claim.acquirer <> 'STONE' OR v_claim.method NOT IN ('CREDIT', 'DEBIT') THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a reserva da chave % não é uma reserva aberta de cartão na Stone. Nada foi cobrado.', p_key USING ERRCODE = 'TF010', DETAIL = 'claim_required';
    END IF;
    IF v_order.status NOT IN ('OPEN', 'PAYING') THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a conta já está %.', CASE v_order.status WHEN 'CLOSED' THEN 'fechada' ELSE 'cancelada' END USING ERRCODE = 'TF002';
    END IF;
    SELECT * INTO v_terminal FROM pos_terminals t WHERE t.id = p_terminal AND t.tenant_id = p_tenant FOR SHARE;
    IF NOT FOUND OR v_terminal.acquirer::text <> 'STONE' THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: maquininha Stone não encontrada nesta loja.' USING ERRCODE = 'TF005';
    END IF;
    IF NOT v_terminal.online THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: esta maquininha está desativada na loja. Nada foi cobrado.' USING ERRCODE = 'TF010', DETAIL = 'terminal_inactive';
    END IF;
    INSERT INTO stone_charges (tenant_id, idempotency_key, order_id, terminal_id, external_terminal_id, method, amount_cents, status, created_by)
    VALUES (p_tenant, p_key, v_claim.order_id, p_terminal, v_terminal.serial_number, v_claim.method, v_claim.amount_cents, 'creating', p_staff)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
        SELECT id INTO v_id FROM stone_charges WHERE idempotency_key = p_key AND tenant_id = p_tenant;
        IF v_id IS NULL THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a chave % já está em uso (outra reserva, cobrança ou pagamento).', p_key USING ERRCODE = 'TF009', DETAIL = 'key_in_use';
        END IF;
    END IF;
    RETURN v_id;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. O envio único: quem ganha o UPDATE manda o pedido; ninguém manda de novo
-- -----------------------------------------------------------------------------
-- Só passa com a cobrança "creating", nunca enviada, sem pedido, sem encerramento pedido e com a reserva ainda aberta
-- (a reserva liberada não volta a cobrir nada). TRUE = esta chamada tem o único envio que essa cobrança terá.
CREATE OR REPLACE FUNCTION tchefood_begin_stone_dispatch(p_tenant UUID, p_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_order UUID;
    v_rows INT;
BEGIN
    SELECT c.order_id INTO v_order FROM stone_charges c WHERE c.id = p_id AND c.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: cobrança Stone não encontrada nesta loja.' USING ERRCODE = 'TF005';
    END IF;
    PERFORM 1 FROM orders o WHERE o.id = v_order AND o.tenant_id = p_tenant FOR UPDATE;
    UPDATE stone_charges c SET dispatched_at = clock_timestamp()
     WHERE c.id = p_id AND c.tenant_id = p_tenant AND c.status = 'creating' AND c.dispatched_at IS NULL
       AND c.external_order_id IS NULL AND c.cancel_requested_at IS NULL
       -- A maquininha precisa continuar sendo a da cobrança: Stone, da loja, ativa e com o mesmo número de série.
       AND EXISTS (SELECT 1 FROM pos_terminals t WHERE t.id = c.terminal_id AND t.tenant_id = p_tenant AND t.acquirer::text = 'STONE'
                    AND t.online AND upper(btrim(t.serial_number)) = upper(btrim(c.external_terminal_id)))
       AND EXISTS (SELECT 1 FROM payment_claims pc WHERE pc.tenant_id = p_tenant AND pc.idempotency_key = c.idempotency_key AND pc.status = 'open');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows = 1;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Encerrar a tentativa (não estorna nada)
-- -----------------------------------------------------------------------------
-- 'timeout': o servidor confere o prazo pela hora gravada (p_wait_ms, relógio do banco) e não aceita identidade do
-- aparelho; devolve NULL se ainda é cedo. 'operator': operador ativo da loja. Cobrança final: devolve a linha como
-- está. Cobrança nunca enviada (sem envio e sem pedido) vira "cancelada" com raw_status voided_before_send: nada mais
-- sai daqui para ela. Enviada: só grava o pedido de encerramento; quem fala com o Pagar.me é a Edge Function.
CREATE OR REPLACE FUNCTION tchefood_request_stone_cancel(p_tenant UUID, p_id UUID, p_reason VARCHAR, p_staff UUID, p_wait_ms INT)
RETURNS stone_charges
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_order UUID;
    v_charge stone_charges%ROWTYPE;
BEGIN
    IF p_reason NOT IN ('timeout', 'operator') THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: motivo do encerramento inválido.' USING ERRCODE = 'TF006';
    END IF;
    IF p_reason = 'operator' AND (p_staff IS NULL OR NOT EXISTS (SELECT 1 FROM staff_users u WHERE u.id = p_staff AND u.tenant_id = p_tenant AND u.active)) THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: operador não é da equipe ativa desta loja.' USING ERRCODE = 'TF004';
    END IF;
    SELECT c.order_id INTO v_order FROM stone_charges c WHERE c.id = p_id AND c.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: cobrança Stone não encontrada nesta loja.' USING ERRCODE = 'TF005';
    END IF;
    PERFORM 1 FROM orders o WHERE o.id = v_order AND o.tenant_id = p_tenant FOR UPDATE;
    SELECT * INTO v_charge FROM stone_charges WHERE id = p_id AND tenant_id = p_tenant FOR UPDATE;
    IF v_charge.status IN ('approved', 'rejected', 'cancelled', 'refunded') OR v_charge.cancel_requested_at IS NOT NULL THEN
        RETURN v_charge;
    END IF;
    IF p_reason = 'timeout' AND (p_wait_ms IS NULL OR p_wait_ms < 0
                                 OR clock_timestamp() - v_charge.created_at < (p_wait_ms::TEXT || ' milliseconds')::INTERVAL) THEN
        RETURN NULL;
    END IF;
    IF v_charge.status = 'creating' AND v_charge.dispatched_at IS NULL AND v_charge.external_order_id IS NULL THEN
        UPDATE stone_charges SET status = 'cancelled', raw_status = 'voided_before_send',
               cancel_reason = p_reason, cancel_requested_by = CASE WHEN p_reason = 'operator' THEN p_staff END, cancel_requested_at = clock_timestamp()
         WHERE id = v_charge.id RETURNING * INTO v_charge;
    ELSE
        UPDATE stone_charges SET cancel_reason = p_reason, cancel_requested_by = CASE WHEN p_reason = 'operator' THEN p_staff END, cancel_requested_at = clock_timestamp()
         WHERE id = v_charge.id RETURNING * INTO v_charge;
    END IF;
    RETURN v_charge;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Fim verificado da revisão manual: PIN de gerente aqui, leitura do Pagar.me na evidência
-- -----------------------------------------------------------------------------
-- Devolve {"authorized": false} com PIN errado ou bloqueado (3 PINs errados em 60 s bloqueiam a loja, como em
-- tchefood_authorize_manager) e {"authorized": true, "charge": {...}} depois de gravar. p_patch só leva o que o Pagar.me
-- mostrou (pedido, charge, NSU, autorização, bandeira, valor pago, status). Quem decide o fim é o que a Edge Function
-- leu; o banco confere o PIN, grava UM registro STONE_CHARGE_RESOLVED e o gatilho da cobrança confere esse registro.
CREATE OR REPLACE FUNCTION tchefood_resolve_stone_charge(
    p_tenant UUID, p_id UUID, p_to VARCHAR, p_patch JSONB, p_staff UUID, p_manager_pin VARCHAR, p_reason TEXT, p_evidence JSONB)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_charge stone_charges%ROWTYPE;
    v_patch JSONB := COALESCE(p_patch, '{}'::jsonb);
    v_field TEXT;
    v_order UUID;
    v_manager staff_users%ROWTYPE;
    v_failures INT;
    v_checked_at TIMESTAMPTZ;
    v_audit UUID;
BEGIN
    IF p_to IS NULL OR p_to NOT IN ('approved', 'rejected', 'cancelled', 'refunded') THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: "%" não é um fim verificado de cobrança Stone.', p_to USING ERRCODE = 'TF007';
    END IF;
    IF p_reason IS NULL OR length(trim(p_reason)) < 10 OR length(trim(p_reason)) > 500 THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: motivo obrigatório (de 10 a 500 caracteres).' USING ERRCODE = 'TF006';
    END IF;
    IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' OR NOT (p_evidence ? 'operation') OR jsonb_typeof(p_evidence->'operation') <> 'string' THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: falta o que foi lido no Pagar.me (operation).' USING ERRCODE = 'TF006';
    END IF;
    IF jsonb_typeof(v_patch) <> 'object' THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: campos da cobrança inválidos.' USING ERRCODE = 'TF006';
    END IF;
    FOR v_field IN SELECT jsonb_object_keys(v_patch) LOOP
        IF NOT v_field = ANY (ARRAY['external_order_id', 'external_charge_id', 'nsu', 'authorization_code', 'card_brand', 'paid_amount_cents', 'raw_status', 'raw_status_detail']) THEN
            RAISE EXCEPTION 'TCHEFOOD_COBRANCA: o campo % não muda no fim verificado da cobrança Stone.', v_field USING ERRCODE = 'TF006';
        END IF;
    END LOOP;
    IF p_staff IS NULL OR NOT EXISTS (SELECT 1 FROM staff_users u WHERE u.id = p_staff AND u.tenant_id = p_tenant AND u.active) THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: operador não é da equipe ativa desta loja.' USING ERRCODE = 'TF004';
    END IF;
    -- Trava do PIN da loja antes de qualquer trava de linha, depois a conta, depois a cobrança (a ordem da Point).
    PERFORM pg_advisory_xact_lock(hashtext('tchefood_manager_pin:' || p_tenant::text));
    SELECT c.order_id INTO v_order FROM stone_charges c WHERE c.id = p_id AND c.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: cobrança Stone não encontrada nesta loja.' USING ERRCODE = 'TF005';
    END IF;
    PERFORM 1 FROM orders o WHERE o.id = v_order AND o.tenant_id = p_tenant FOR UPDATE;
    SELECT * INTO v_charge FROM stone_charges WHERE id = p_id AND tenant_id = p_tenant FOR UPDATE;
    IF v_charge.status <> 'manual_review' THEN
        RAISE EXCEPTION 'TCHEFOOD_COBRANCA: a cobrança Stone está "%"; não há o que conferir.', v_charge.status USING ERRCODE = 'TF007';
    END IF;
    v_checked_at := clock_timestamp();
    SELECT count(*) INTO v_failures FROM audit_logs a
     WHERE a.tenant_id = p_tenant AND a.action_type = 'MANAGER_PIN_FAILED'
       AND a.created_at >= v_checked_at - INTERVAL '60 seconds' AND a.created_at <= v_checked_at;
    IF v_failures >= 3 THEN
        INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, action_type, reason, metadata, created_at)
        VALUES (p_tenant, v_order, p_staff, 'MANAGER_PIN_LOCKOUT', 'PIN de gerente bloqueado por excesso de tentativas',
                jsonb_build_object('attempted_action', 'STONE_CHARGE_RESOLVED', 'idempotency_key', v_charge.idempotency_key), v_checked_at);
        RETURN jsonb_build_object('authorized', false);
    END IF;
    SELECT * INTO v_manager FROM staff_users m
     WHERE m.tenant_id = p_tenant AND m.pin_code = p_manager_pin AND m.active AND m.role IN ('MANAGER', 'OWNER');
    IF NOT FOUND THEN
        INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, action_type, reason, metadata, created_at)
        VALUES (p_tenant, v_order, p_staff, 'MANAGER_PIN_FAILED', 'PIN de gerente incorreto',
                jsonb_build_object('attempted_action', 'STONE_CHARGE_RESOLVED', 'idempotency_key', v_charge.idempotency_key), v_checked_at);
        RETURN jsonb_build_object('authorized', false);
    END IF;
    INSERT INTO audit_logs (tenant_id, order_id, performed_by_user_id, authorized_by_manager_id, action_type, amount_impact, reason, metadata)
    VALUES (p_tenant, v_order, p_staff, v_manager.id, 'STONE_CHARGE_RESOLVED', 0, trim(p_reason),
            jsonb_build_object('charge_id', v_charge.id, 'idempotency_key', v_charge.idempotency_key, 'amount_cents', v_charge.amount_cents,
                               'from', 'manual_review', 'to', p_to, 'patch', v_patch, 'evidence', p_evidence,
                               'manager_name', v_manager.name, 'server_verified', true))
    RETURNING id INTO v_audit;
    PERFORM set_config('tchefood.stone_resolution', v_audit::text, true);
    UPDATE stone_charges
       SET status = p_to,
           external_order_id = CASE WHEN v_patch ? 'external_order_id' THEN v_patch->>'external_order_id' ELSE external_order_id END,
           external_charge_id = CASE WHEN v_patch ? 'external_charge_id' THEN v_patch->>'external_charge_id' ELSE external_charge_id END,
           nsu = CASE WHEN v_patch ? 'nsu' THEN v_patch->>'nsu' ELSE nsu END,
           authorization_code = CASE WHEN v_patch ? 'authorization_code' THEN v_patch->>'authorization_code' ELSE authorization_code END,
           card_brand = CASE WHEN v_patch ? 'card_brand' THEN v_patch->>'card_brand' ELSE card_brand END,
           paid_amount_cents = CASE WHEN v_patch ? 'paid_amount_cents' THEN (v_patch->>'paid_amount_cents')::BIGINT ELSE paid_amount_cents END,
           raw_status = CASE WHEN v_patch ? 'raw_status' THEN v_patch->>'raw_status' ELSE raw_status END,
           raw_status_detail = CASE WHEN v_patch ? 'raw_status_detail' THEN v_patch->>'raw_status_detail' ELSE raw_status_detail END
     WHERE id = v_charge.id AND status = 'manual_review'
    RETURNING * INTO v_charge;
    PERFORM set_config('tchefood.stone_resolution', '', true);
    RETURN jsonb_build_object('authorized', true, 'charge', to_jsonb(v_charge));
END;
$$;

-- -----------------------------------------------------------------------------
-- 7. A reserva de uma cobrança Stone que pode ter dinheiro não é liberada
-- -----------------------------------------------------------------------------
-- Cobrança enviada e ainda sem fim, em revisão manual ou aprovada: liberar a reserva devolveria o saldo à conta
-- enquanto o cliente pode pagar (ou já pagou) na maquininha. Só a recusa, o cancelamento ou o estorno provados, ou a
-- cobrança nunca enviada, deixam a reserva sair.
CREATE OR REPLACE FUNCTION tchefood_stone_claim_hold()
RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM stone_charges c
                WHERE c.tenant_id = OLD.tenant_id AND c.idempotency_key = OLD.idempotency_key
                  AND NOT (c.status IN ('rejected', 'cancelled', 'refunded') OR (c.status = 'creating' AND c.dispatched_at IS NULL))) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a reserva da chave % tem uma cobrança Stone em andamento, em revisão ou aprovada; ela não é liberada antes do fim comprovado no Pagar.me.', OLD.idempotency_key
            USING ERRCODE = 'TF011', DETAIL = 'stone_charge_open';
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_payment_claims_stone_hold BEFORE UPDATE ON payment_claims
    FOR EACH ROW WHEN (NEW.status = 'released' AND OLD.status IS DISTINCT FROM 'released')
    EXECUTE FUNCTION tchefood_stone_claim_hold();

-- -----------------------------------------------------------------------------
-- 8. O pagamento STONE com a chave de uma cobrança confere com ela
-- -----------------------------------------------------------------------------
-- Aprovado só com a cobrança aprovada e igual (conta, maquininha, forma, valor, NSU, autorização, bandeira, número de
-- série e CNPJ da credenciadora); recusado só com a cobrança recusada ou cancelada. Pendente e estornado não entram.
-- Pagamento STONE sem cobrança com a chave passa como antes (app nativo da Stone). A conta é travada antes, como em
-- trg_payments_point_reservation (que roda antes deste pelo nome).
CREATE OR REPLACE FUNCTION tchefood_stone_payment_guard()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_charge stone_charges%ROWTYPE;
BEGIN
    IF NEW.acquirer::text <> 'STONE' OR NEW.idempotency_key IS NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = NEW.status AND OLD.acquirer = NEW.acquirer
       AND OLD.idempotency_key IS NOT DISTINCT FROM NEW.idempotency_key AND OLD.tenant_id IS NOT DISTINCT FROM NEW.tenant_id THEN
        RETURN NEW;
    END IF;
    PERFORM 1 FROM orders o WHERE o.id = NEW.order_id AND o.tenant_id = NEW.tenant_id FOR UPDATE;
    SELECT * INTO v_charge FROM stone_charges c WHERE c.idempotency_key = NEW.idempotency_key AND c.tenant_id = NEW.tenant_id FOR SHARE;
    IF NOT FOUND THEN
        RETURN NEW;
    END IF;
    IF v_charge.order_id <> NEW.order_id OR v_charge.amount_cents <> round(NEW.amount * 100) OR v_charge.method <> NEW.method::text THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o pagamento Stone não confere com a cobrança da chave % (conta, valor ou forma).', NEW.idempotency_key USING ERRCODE = 'TF006';
    END IF;
    IF NEW.status = 'DECLINED' THEN
        IF v_charge.status IN ('rejected', 'cancelled') THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: pagamento Stone recusado com a cobrança "%" no servidor (chave %): só com a cobrança recusada ou cancelada.', v_charge.status, NEW.idempotency_key
            USING ERRCODE = 'TF007';
    END IF;
    IF NEW.status <> 'APPROVED' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: pagamento Stone "%" com cobrança no servidor não é gravado (chave %).', NEW.status, NEW.idempotency_key USING ERRCODE = 'TF007';
    END IF;
    IF v_charge.status <> 'approved' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a cobrança Stone está "%" no servidor, não aprovada (chave %).', v_charge.status, NEW.idempotency_key USING ERRCODE = 'TF007';
    END IF;
    IF v_charge.terminal_id IS DISTINCT FROM NEW.terminal_id
       OR v_charge.paid_amount_cents IS DISTINCT FROM v_charge.amount_cents
       OR v_charge.nsu IS DISTINCT FROM NEW.nsu
       OR v_charge.authorization_code IS DISTINCT FROM NEW.authorization_code
       OR v_charge.external_terminal_id IS DISTINCT FROM NEW.terminal_serial
       OR v_charge.card_brand IS DISTINCT FROM NEW.card_brand
       OR NEW.acquirer_cnpj IS DISTINCT FROM '16501555000157' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o pagamento não confere com a cobrança aprovada na Stone (maquininha, valor, NSU, autorização, bandeira ou CNPJ da credenciadora).'
            USING ERRCODE = 'TF006';
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_payments_stone BEFORE INSERT OR UPDATE ON payments
    FOR EACH ROW EXECUTE FUNCTION tchefood_stone_payment_guard();

-- -----------------------------------------------------------------------------
-- 9. Quem pode chamar o quê
-- -----------------------------------------------------------------------------
DO $$
DECLARE
    v_fn TEXT;
BEGIN
    FOREACH v_fn IN ARRAY ARRAY[
        'tchefood_open_stone_charge(UUID, VARCHAR, UUID, UUID)',
        'tchefood_begin_stone_dispatch(UUID, UUID)',
        'tchefood_request_stone_cancel(UUID, UUID, VARCHAR, UUID, INT)',
        'tchefood_resolve_stone_charge(UUID, UUID, VARCHAR, JSONB, UUID, VARCHAR, TEXT, JSONB)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', v_fn);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', v_fn);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_fn);
        END IF;
    END LOOP;
END $$;

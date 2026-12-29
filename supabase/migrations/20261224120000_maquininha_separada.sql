-- Cópia de db/schema_maquininha_separada.sql (manter os dois iguais: src/__tests__/migrations.test.ts confere).
-- =============================================================================
-- TCHÊ FOOD: schema_maquininha_separada.sql (cartão e Pix de uma maquininha que não conversa com o sistema)
-- Rode DEPOIS de db/schema_planos_modulos.sql. Idempotente.
-- Espelho TypeScript: src/lib/payments/externalReceipt.ts e src/lib/cashRegister.ts.
--
-- No plano sem a maquininha integrada (sem o módulo 'tef'), o caixa cobra na maquininha da própria loja e registra
-- o pagamento com os números do comprovante. Regras:
--  1. Credenciadora EXTERNAL: nunca se passa por Stone, PagBank ou Mercado Pago.
--  2. Reserva no servidor antes, como em toda cobrança (tchefood_claim_payment). Só para loja cujo plano não tem a
--     maquininha integrada (TF015).
--  3. Comprovante obrigatório: cartão com NSU e autorização; Pix com o NSU (só números) e, quando o papel traz, o código
--     da transação, guardado em authorization_code (o Pix não tem autorização). Cada número no seu campo.
--  4. Comprovante usado não paga outra conta, seja qual for a ordem em que os dois chegam (tchefood_external_receipt_used).
--  5. No fechamento do caixa o operador informa o total da maquininha; o banco calcula o esperado e a diferença.
--
-- O valor novo do tipo não pode ser usado na mesma transação que o cria: aqui ele só aparece como texto
-- (acquirer::text), nunca como 'EXTERNAL'::acquirer_type.
-- =============================================================================

ALTER TYPE acquirer_type ADD VALUE IF NOT EXISTS 'EXTERNAL';

ALTER TABLE payment_claims DROP CONSTRAINT IF EXISTS payment_claims_acquirer_check;
ALTER TABLE payment_claims ADD CONSTRAINT payment_claims_acquirer_check CHECK (acquirer IN ('CASH_DESK', 'STONE', 'PAGBANK', 'EXTERNAL'));

ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS machine_counted NUMERIC(10,2) CHECK (machine_counted IS NULL OR machine_counted >= 0);
ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS machine_expected NUMERIC(10,2);
ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS machine_difference NUMERIC(10,2);

-- -----------------------------------------------------------------------------
-- 1. Números do comprovante
-- -----------------------------------------------------------------------------
-- O aparelho já manda só letras maiúsculas e números. Um caractere repetido ("0000") não é número de comprovante.
CREATE OR REPLACE FUNCTION tchefood_receipt_number_ok(p_value TEXT, p_min INT, p_max INT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
    SELECT COALESCE(p_value ~ '^[0-9A-Z]+$' AND length(p_value) BETWEEN p_min AND p_max AND p_value !~ '^(.)\1*$', FALSE)
$$;

-- Para comparar: a maquininha imprime "001234" e o operador digita "1234". É o mesmo comprovante.
CREATE OR REPLACE FUNCTION tchefood_receipt_key(p_value TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
    SELECT ltrim(upper(regexp_replace(COALESCE(p_value, ''), '[^0-9A-Za-z]', '', 'g')), '0')
$$;
CREATE INDEX IF NOT EXISTS idx_payments_receipt_key ON payments (tenant_id, tchefood_receipt_key(nsu)) WHERE nsu IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_receipt_code ON payments (tenant_id, tchefood_receipt_key(authorization_code)) WHERE authorization_code IS NOT NULL;

-- NSU do Pix: contador da maquininha, só números. O código da transação (começa com E, tem letras) não cabe aqui.
CREATE OR REPLACE FUNCTION tchefood_pix_nsu_ok(p_value TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
    SELECT tchefood_receipt_number_ok(p_value, 4, 19) AND p_value ~ '^[0-9]+$'
$$;

-- Código da transação do Pix: único para sempre. Com menos de 10 (sem os zeros da frente) pode ser um contador que se repete.
CREATE OR REPLACE FUNCTION tchefood_pix_code_ok(p_value TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
    SELECT tchefood_receipt_number_ok(p_value, 10, 36) AND length(tchefood_receipt_key(p_value)) >= 10
$$;

-- O pagamento que já usou este comprovante na maquininha separada (valor e hora), ou NULL. p_ignore_key: a chave do
-- pagamento que está sendo conferido (o reenvio dele não é uso repetido). É o mesmo comprovante quando:
--  1. dois Pix têm o código da transação de um igual ao código ou ao NSU do outro: para sempre;
--  2. dois cartões têm o NSU e a autorização iguais, cada um no seu campo ou trocados de campo (erro de quem digita): para
--     sempre. Só um dos dois números igual é outra venda;
--  3. o NSU é igual num cartão e num Pix, ou em dois Pix em que falta o código de algum: por 24 h, porque o NSU curto volta a
--     se repetir. Depois disso, só se o Pix gravado tem o código, o novo não traz e o valor é o mesmo (o papel tem o código:
--     digitar resolve). Dois Pix com códigos diferentes são vendas diferentes, mesmo com o NSU igual.
CREATE OR REPLACE FUNCTION tchefood_external_receipt_used(p_tenant UUID, p_method TEXT, p_nsu TEXT, p_authorization TEXT, p_amount NUMERIC, p_at TIMESTAMPTZ, p_ignore_key TEXT)
RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT jsonb_build_object('amount', p.amount, 'paid_at', p.created_at)
      FROM payments p
     WHERE p.tenant_id = p_tenant AND p.nsu IS NOT NULL
       AND p.acquirer::text = 'EXTERNAL' AND p.status::text IN ('APPROVED', 'REFUNDED')
       AND (p_ignore_key IS NULL OR p.idempotency_key IS DISTINCT FROM p_ignore_key)
       AND (
           (p_method = 'PIX' AND p.method::text = 'PIX' AND (
               (tchefood_receipt_key(p_authorization) <> '' AND p.authorization_code IS NOT NULL
                   AND tchefood_receipt_key(p.authorization_code) = tchefood_receipt_key(p_authorization))
               OR (tchefood_receipt_key(p_authorization) <> '' AND tchefood_receipt_key(p.nsu) = tchefood_receipt_key(p_authorization))
               OR (p.authorization_code IS NOT NULL AND tchefood_receipt_key(p.authorization_code) = tchefood_receipt_key(p_nsu))))
           OR (p_method <> 'PIX' AND p.method::text <> 'PIX' AND tchefood_receipt_key(p_authorization) <> '' AND tchefood_receipt_key(p_nsu) <> ''
               AND tchefood_receipt_key(p.nsu) = tchefood_receipt_key(p_authorization)
               AND tchefood_receipt_key(p.authorization_code) = tchefood_receipt_key(p_nsu))
           OR (tchefood_receipt_key(p.nsu) = tchefood_receipt_key(p_nsu) AND CASE
               WHEN p_method <> 'PIX' AND p.method::text <> 'PIX' THEN
                   tchefood_receipt_key(p.authorization_code) = tchefood_receipt_key(p_authorization)
               WHEN p_method = 'PIX' AND p.method::text = 'PIX' AND tchefood_receipt_key(p_authorization) <> '' AND tchefood_receipt_key(p.authorization_code) <> '' THEN
                   FALSE
               ELSE
                   p.registered_at > NOW() - INTERVAL '24 hours'
                   OR (p.created_at > COALESCE(p_at, NOW()) - INTERVAL '24 hours' AND p.created_at < COALESCE(p_at, NOW()) + INTERVAL '24 hours')
                   OR (p_method = 'PIX' AND p.method::text = 'PIX' AND tchefood_receipt_key(p.authorization_code) <> '' AND p.amount = p_amount)
               END))
     ORDER BY p.created_at DESC
     LIMIT 1
$$;

-- O caixa pergunta antes de registrar, com o comprovante na mão: um número digitado errado se corrige ali. Quem decide
-- continua sendo tchefood_register_payment_core. Devolve {"used": false} ou {"used": true, "amount": ..., "paid_at": ...}.
CREATE OR REPLACE FUNCTION tchefood_external_receipt_check(p_key VARCHAR, p_method VARCHAR, p_nsu VARCHAR, p_authorization VARCHAR, p_amount NUMERIC)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_used JSONB;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).' USING ERRCODE = '42501';
    END IF;
    v_used := tchefood_external_receipt_used(v_tenant, p_method, p_nsu, p_authorization, p_amount, NOW(), p_key);
    RETURN CASE WHEN v_used IS NULL THEN jsonb_build_object('used', FALSE) ELSE jsonb_build_object('used', TRUE) || v_used END;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. Reserva: a versão de db/schema_point_reserva.sql mais a credenciadora EXTERNAL e a recusa pelo plano (TF015)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_claim_payment(
    p_key VARCHAR, p_order UUID, p_method VARCHAR, p_acquirer VARCHAR, p_amount_cents BIGINT,
    p_expected_balance_cents BIGINT, p_staff UUID, p_release_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_claim payment_claims%ROWTYPE;
    v_order orders%ROWTYPE;
    v_balance BIGINT;
    v_reserved BIGINT;
    v_hash BYTEA;
    v_modules TEXT[];
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{1,50}$' OR p_order IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: chave ou conta da reserva inválida.' USING ERRCODE = 'TF006';
    END IF;
    IF p_method IS NULL OR p_method NOT IN ('CASH', 'CREDIT', 'DEBIT', 'PIX')
       OR p_acquirer IS NULL OR p_acquirer NOT IN ('CASH_DESK', 'STONE', 'PAGBANK', 'EXTERNAL')
       OR (p_method = 'CASH') <> (p_acquirer = 'CASH_DESK') THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: forma de pagamento ou credenciadora inválida para a reserva.' USING ERRCODE = 'TF006';
    END IF;
    IF p_amount_cents IS NULL OR p_amount_cents <= 0 OR p_expected_balance_cents IS NULL OR p_expected_balance_cents < 0 THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: valor ou saldo da reserva inválido. Nada foi cobrado.' USING ERRCODE = 'TF006';
    END IF;
    IF p_release_token IS NULL OR p_release_token !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: segredo de liberação da reserva inválido (64 letras hex minúsculas). Nada foi cobrado.' USING ERRCODE = 'TF006';
    END IF;
    v_hash := sha256(convert_to(p_release_token, 'UTF8'));
    -- Auditoria interna P3-6: reenvio exato (mesmos termos e mesmo segredo) devolve a reserva antes de conferir o
    -- operador. Leitura só: os termos e o segredo de uma reserva não mudam (gatilho de payment_claims). Qualquer
    -- outra coisa segue a ordem de sempre (operador primeiro).
    SELECT * INTO v_claim FROM payment_claims WHERE tenant_id = v_tenant AND idempotency_key = p_key;
    IF FOUND AND v_claim.order_id = p_order AND v_claim.amount_cents = p_amount_cents AND v_claim.method = p_method
       AND v_claim.acquirer = p_acquirer AND v_claim.release_token_hash = v_hash THEN
        RETURN jsonb_build_object('id', v_claim.id, 'idempotency_key', v_claim.idempotency_key, 'status', v_claim.status, 'amount_cents', v_claim.amount_cents);
    END IF;
    IF p_staff IS NULL OR NOT EXISTS (SELECT 1 FROM staff_users u WHERE u.id = p_staff AND u.tenant_id = v_tenant AND u.active) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: operador não é da equipe ativa desta loja.' USING ERRCODE = 'TF004';
    END IF;
    -- Reenvio (a resposta se perdeu): devolve a reserva gravada sem reconferir o saldo (ele pode ter mudado
    -- de verdade, inclusive pelo próprio pagamento desta reserva).
    SELECT * INTO v_claim FROM payment_claims WHERE tenant_id = v_tenant AND idempotency_key = p_key;
    IF FOUND THEN
        -- Outro segredo (ou reserva sem segredo) é a mesma recusa de chave em uso: não diz que a chave existe.
        IF v_claim.order_id <> p_order OR v_claim.amount_cents <> p_amount_cents OR v_claim.method <> p_method OR v_claim.acquirer <> p_acquirer
           OR v_claim.release_token_hash IS NULL OR v_claim.release_token_hash <> v_hash THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a chave % já reservou outro pagamento.', p_key USING ERRCODE = 'TF009';
        END IF;
        RETURN jsonb_build_object('id', v_claim.id, 'idempotency_key', v_claim.idempotency_key, 'status', v_claim.status, 'amount_cents', v_claim.amount_cents);
    END IF;
    -- Maquininha separada: só na loja cujo plano não tem a integrada. Plano sem lista (NULL) = tudo liberado, com a
    -- integrada. Fica depois do reenvio: a reserva feita antes de a loja mudar de plano continua valendo.
    IF p_acquirer = 'EXTERNAL' THEN
        v_modules := tchefood_tenant_modules(v_tenant);
        IF v_modules IS NULL OR 'tef' = ANY(v_modules) THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o plano desta loja tem a maquininha integrada: cobre por ela. Nada foi cobrado.' USING ERRCODE = 'TF015';
        END IF;
    END IF;
    -- Revisão r8 (item 3): chave de cobrança, de pagamento ou de reserva de outra loja: uma recusa só, sem dizer de
    -- quem é (o gatilho de payment_claims confere de novo com a chave travada).
    IF EXISTS (SELECT 1 FROM terminal_charges c WHERE c.idempotency_key = p_key)
       OR EXISTS (SELECT 1 FROM payments p WHERE p.idempotency_key = p_key)
       OR EXISTS (SELECT 1 FROM payment_claims pc WHERE pc.idempotency_key = p_key AND pc.tenant_id <> v_tenant) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a chave % já está em uso (outra reserva, cobrança ou pagamento).', p_key USING ERRCODE = 'TF009', DETAIL = 'key_in_use';
    END IF;
    -- A mesma trava de tchefood_open_terminal_charge e do gatilho de payments: reserva, cobrança da Point e
    -- pagamento da mesma conta não passam juntos do saldo.
    SELECT * INTO v_order FROM orders WHERE id = p_order AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a conta ainda não está no servidor. Aguarde a sincronização e tente de novo.' USING ERRCODE = 'TF001';
    END IF;
    -- Dois pedidos da mesma chave: o segundo espera a conta e, ao entrar, a reserva já existe.
    SELECT * INTO v_claim FROM payment_claims WHERE tenant_id = v_tenant AND idempotency_key = p_key;
    IF FOUND THEN
        -- Outro segredo (ou reserva sem segredo) é a mesma recusa de chave em uso: não diz que a chave existe.
        IF v_claim.order_id <> p_order OR v_claim.amount_cents <> p_amount_cents OR v_claim.method <> p_method OR v_claim.acquirer <> p_acquirer
           OR v_claim.release_token_hash IS NULL OR v_claim.release_token_hash <> v_hash THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a chave % já reservou outro pagamento.', p_key USING ERRCODE = 'TF009';
        END IF;
        RETURN jsonb_build_object('id', v_claim.id, 'idempotency_key', v_claim.idempotency_key, 'status', v_claim.status, 'amount_cents', v_claim.amount_cents);
    END IF;
    IF v_order.status NOT IN ('OPEN', 'PAYING') THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a conta já está %.', CASE v_order.status WHEN 'CLOSED' THEN 'fechada' ELSE 'cancelada' END USING ERRCODE = 'TF002';
    END IF;
    v_balance := round(v_order.remaining_balance * 100)::BIGINT;
    IF v_balance <> p_expected_balance_cents THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a conta na nuvem tem saldo de R$ %, diferente do R$ % mostrado no aparelho. Nada foi cobrado: sincronize e tente de novo.',
            to_char(v_balance / 100.0, 'FM999999990.00'), to_char(p_expected_balance_cents / 100.0, 'FM999999990.00')
            USING ERRCODE = 'TF008';
    END IF;
    v_reserved := tchefood_point_reserved_cents(v_tenant, p_order, NULL);
    IF p_amount_cents > v_balance - v_reserved THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: R$ % passa do saldo livre da conta no servidor (R$ % livre; R$ % reservado na Point ou em outro pagamento).',
            to_char(p_amount_cents / 100.0, 'FM999999990.00'), to_char(GREATEST(v_balance - v_reserved, 0) / 100.0, 'FM999999990.00'),
            to_char(v_reserved / 100.0, 'FM999999990.00')
            USING ERRCODE = 'TF003';
    END IF;
    -- O gatilho confere de novo a chave contra cobranças da Point e pagamentos, com a chave travada.
    INSERT INTO payment_claims (tenant_id, idempotency_key, order_id, method, acquirer, amount_cents, status, created_by, release_token_hash)
    VALUES (v_tenant, p_key, p_order, p_method, p_acquirer, p_amount_cents, 'open', p_staff, v_hash)
    RETURNING * INTO v_claim;
    RETURN jsonb_build_object('id', v_claim.id, 'idempotency_key', v_claim.idempotency_key, 'status', v_claim.status, 'amount_cents', v_claim.amount_cents);
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Pagamento: o miolo de db/schema_point_reserva.sql (renomeado em db/schema_contas_aparelhos.sql) mais o
--    comprovante da maquininha separada
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_register_payment_core(p_payment JSONB)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant UUID := tchefood_tenant();
    v_pay payments%ROWTYPE;
    v_existing payments%ROWTYPE;
    v_order orders%ROWTYPE;
    v_used JSONB;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_AUTH: token sem loja (tenant_id).';
    END IF;
    v_pay := jsonb_populate_record(NULL::payments, p_payment);
    IF v_pay.id IS NULL OR v_pay.order_id IS NULL THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: pagamento sem id ou sem conta.';
    END IF;
    IF v_pay.tenant_id IS DISTINCT FROM v_tenant THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: pagamento de outra loja.';
    END IF;

    -- Reenvio da fila: o mesmo pagamento já está gravado.
    SELECT * INTO v_existing FROM payments WHERE id = v_pay.id;
    IF FOUND THEN
        IF NOT tchefood_payment_replay_ok(v_existing, v_pay, v_tenant) THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: já existe outro pagamento com este id.';
        END IF;
        RETURN v_existing.id;
    END IF;

    -- A conta trava aqui: dois pagamentos da mesma conta não passam juntos do saldo.
    SELECT * INTO v_order FROM orders WHERE id = v_pay.order_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: conta não encontrada nesta loja.';
    END IF;
    -- Dois envios do mesmo pagamento ao mesmo tempo: o segundo espera a conta e, ao entrar, o primeiro
    -- já gravou. Confere de novo para devolver o gravado em vez de recusar um reenvio legítimo.
    SELECT * INTO v_existing FROM payments WHERE id = v_pay.id;
    IF FOUND THEN
        IF NOT tchefood_payment_replay_ok(v_existing, v_pay, v_tenant) THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: já existe outro pagamento com este id.';
        END IF;
        RETURN v_existing.id;
    END IF;
    IF v_order.status NOT IN ('OPEN', 'PAYING') THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a conta já está %.', CASE v_order.status WHEN 'CLOSED' THEN 'fechada' ELSE 'cancelada' END;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM staff_users u WHERE u.id = v_pay.waiter_id AND u.tenant_id = v_tenant AND u.active) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: quem recebeu não é da equipe ativa da loja.';
    END IF;
    IF v_pay.terminal_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pos_terminals t WHERE t.id = v_pay.terminal_id AND t.tenant_id = v_tenant) THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: maquininha não é desta loja.';
    END IF;
    IF v_pay.amount IS NULL OR v_pay.amount <= 0 THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: valor do pagamento deve ser maior que zero.';
    END IF;
    IF COALESCE(v_pay.tip_amount, 0) < 0 THEN
        RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: gorjeta negativa.';
    END IF;

    IF v_pay.status = 'APPROVED' THEN
        IF v_pay.amount > v_order.remaining_balance THEN
            RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: R$ % passa do saldo da conta no servidor (R$ %).', v_pay.amount, v_order.remaining_balance;
        END IF;
        IF v_pay.method = 'CASH' THEN
            IF v_pay.acquirer <> 'CASH_DESK' THEN
                RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: dinheiro é registrado no caixa (CASH_DESK).';
            END IF;
        ELSE
            IF v_pay.acquirer = 'CASH_DESK' THEN
                RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: % aprovado precisa da credenciadora da maquininha.', v_pay.method;
            END IF;
            IF v_pay.nsu IS NULL OR length(trim(v_pay.nsu)) = 0 THEN
                RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: % aprovado sem o NSU do comprovante.', v_pay.method;
            END IF;
            -- Maquininha separada: os números são digitados do comprovante, então o formato e o uso repetido são
            -- conferidos aqui, no histórico da loja (tchefood_external_receipt_used).
            IF v_pay.acquirer::text = 'EXTERNAL' THEN
                -- O sistema não fala com esta maquininha: número de série, cadastro ou CNPJ junto é engano de quem mandou.
                IF v_pay.terminal_id IS NOT NULL OR NULLIF(btrim(v_pay.terminal_serial), '') IS NOT NULL OR NULLIF(btrim(v_pay.acquirer_cnpj), '') IS NOT NULL THEN
                    RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: a maquininha separada não tem número de série, cadastro nem CNPJ no sistema.' USING ERRCODE = 'TF006';
                END IF;
                IF NOT (CASE WHEN v_pay.method = 'PIX' THEN tchefood_pix_nsu_ok(v_pay.nsu) ELSE tchefood_receipt_number_ok(v_pay.nsu, 4, 36) END) THEN
                    RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o número do comprovante da maquininha separada é inválido.' USING ERRCODE = 'TF006';
                END IF;
                IF v_pay.method = 'PIX' AND v_pay.authorization_code IS NOT NULL
                   AND (NOT tchefood_pix_code_ok(v_pay.authorization_code) OR tchefood_receipt_key(v_pay.authorization_code) = tchefood_receipt_key(v_pay.nsu)) THEN
                    RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o código da transação do Pix na maquininha separada é inválido.' USING ERRCODE = 'TF006';
                END IF;
                IF v_pay.method <> 'PIX' AND NOT tchefood_receipt_number_ok(v_pay.authorization_code, 4, 12) THEN
                    RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: % na maquininha separada precisa do código de autorização do comprovante.', v_pay.method USING ERRCODE = 'TF006';
                END IF;
            END IF;
            -- Dois aparelhos com o mesmo comprovante em contas diferentes: o travamento da conta
            -- (acima) não os serializa, então o comprovante também trava a transação. Na maquininha separada a trava é uma
            -- por loja: o mesmo comprovante pode chegar com números diferentes (NSU num, código do Pix no outro), e uma trava
            -- por número não faria um esperar o outro.
            PERFORM pg_advisory_xact_lock(hashtextextended(
                CASE WHEN v_pay.acquirer::text = 'EXTERNAL' THEN v_tenant::text || '|EXTERNAL'
                     ELSE v_tenant::text || '|' || v_pay.acquirer || '|' || COALESCE(v_pay.terminal_serial, '') || '|' || v_pay.nsu END, 0));
            IF v_pay.acquirer::text = 'EXTERNAL' THEN
                v_used := tchefood_external_receipt_used(v_tenant, v_pay.method::text, v_pay.nsu, v_pay.authorization_code, v_pay.amount, v_pay.created_at, NULL);
                IF v_used IS NOT NULL THEN
                    RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o comprovante % da maquininha separada já pagou outra conta desta loja.', v_pay.nsu;
                END IF;
            ELSIF EXISTS (
                SELECT 1 FROM payments p
                 WHERE p.tenant_id = v_tenant AND p.status = 'APPROVED' AND p.acquirer = v_pay.acquirer
                   AND p.nsu = v_pay.nsu AND COALESCE(p.terminal_serial, '') = COALESCE(v_pay.terminal_serial, '')
                   AND (p.registered_at > NOW() - INTERVAL '24 hours'
                        OR (p.created_at > COALESCE(v_pay.created_at, NOW()) - INTERVAL '24 hours'
                            AND p.created_at < COALESCE(v_pay.created_at, NOW()) + INTERVAL '24 hours'))
            ) THEN
                RAISE EXCEPTION 'TCHEFOOD_PAGAMENTO: o NSU % já pagou outra conta (mesma credenciadora e maquininha).', v_pay.nsu;
            END IF;
        END IF;
    END IF;

    INSERT INTO payments (id, order_id, tenant_id, waiter_id, terminal_id, amount, tip_amount, method, status, acquirer,
                          acquirer_cnpj, card_brand, nsu, authorization_code, terminal_serial, idempotency_key, created_at)
    VALUES (v_pay.id, v_pay.order_id, v_tenant, v_pay.waiter_id, v_pay.terminal_id, v_pay.amount, COALESCE(v_pay.tip_amount, 0),
            v_pay.method, v_pay.status, v_pay.acquirer, v_pay.acquirer_cnpj, v_pay.card_brand, v_pay.nsu, v_pay.authorization_code,
            v_pay.terminal_serial, v_pay.idempotency_key, COALESCE(v_pay.created_at, NOW()));
    RETURN v_pay.id;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Fechamento do caixa: a versão de db/schema_caixa.sql mais o total da maquininha separada
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tchefood_cash_session_rules()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    v_audit audit_logs%ROWTYPE;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'TCHEFOOD_CAIXA: caixa não se apaga.';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'OPEN' THEN
            RAISE EXCEPTION 'TCHEFOOD_CAIXA: caixa nasce aberto.';
        END IF;
        NEW.expected_cash := NULL;
        NEW.difference := NULL;
        NEW.closing_authorized_by_manager_id := NULL;
        NEW.machine_counted := NULL;
        NEW.machine_expected := NULL;
        NEW.machine_difference := NULL;
        RETURN NEW;
    END IF;
    -- Reenvio da fila (resposta perdida): repetir a abertura ou o mesmo fechamento não muda nada.
    IF NEW.tenant_id = OLD.tenant_id AND NEW.opened_by_user_id = OLD.opened_by_user_id
       AND NEW.opened_at = OLD.opened_at AND NEW.opening_float = OLD.opening_float THEN
        IF NEW.status = 'OPEN' THEN
            RETURN OLD;
        END IF;
        IF OLD.status = 'CLOSED' AND NEW.status = 'CLOSED'
           AND NEW.closed_by_user_id IS NOT DISTINCT FROM OLD.closed_by_user_id
           AND NEW.closed_at IS NOT DISTINCT FROM OLD.closed_at
           AND NEW.counted_cash IS NOT DISTINCT FROM OLD.counted_cash
           AND NEW.machine_counted IS NOT DISTINCT FROM OLD.machine_counted
           AND NEW.closing_notes IS NOT DISTINCT FROM OLD.closing_notes THEN
            RETURN OLD;
        END IF;
    END IF;
    IF OLD.status = 'CLOSED' THEN
        RAISE EXCEPTION 'TCHEFOOD_CAIXA: caixa fechado não muda mais.';
    END IF;
    IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.opened_by_user_id <> OLD.opened_by_user_id
       OR NEW.opened_at <> OLD.opened_at OR NEW.opening_float <> OLD.opening_float THEN
        RAISE EXCEPTION 'TCHEFOOD_CAIXA: a abertura do caixa não muda.';
    END IF;
    IF NEW.status <> 'CLOSED' THEN
        RAISE EXCEPTION 'TCHEFOOD_CAIXA: caixa aberto só muda para fechar.';
    END IF;
    -- Fechamento cego: o esperado e a diferença são do banco, nunca do aparelho.
    NEW.expected_cash := tchefood_cash_expected(NEW.id, NEW.closed_at);
    NEW.difference := NEW.counted_cash - NEW.expected_cash;
    -- Maquininha separada: o esperado é a soma do que foi registrado nela neste caixa. A diferença só avisa (não pede
    -- PIN): o dinheiro está na conta da maquininha, não na gaveta. Sem total informado, não há diferença a mostrar.
    NEW.machine_expected := COALESCE((SELECT sum(p.amount) FROM payments p
                                       WHERE p.tenant_id = NEW.tenant_id AND p.acquirer::text = 'EXTERNAL' AND p.status = 'APPROVED'
                                         AND p.created_at >= NEW.opened_at AND p.created_at <= NEW.closed_at), 0);
    NEW.machine_difference := NEW.machine_counted - NEW.machine_expected;
    IF NEW.difference <> 0 THEN
        SELECT * INTO v_audit FROM audit_logs a
         WHERE a.tenant_id = NEW.tenant_id AND a.action_type = 'CASH_CLOSE_DIFFERENCE'
           AND a.metadata->>'session_id' = NEW.id::text
           AND a.amount_impact = NEW.difference
           AND a.authorized_by_manager_id IS NOT NULL
         ORDER BY a.server_seq DESC
         LIMIT 1;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'TCHEFOOD_CAIXA: fechamento com diferença de % exige PIN de gerente (esperado %, contado %).',
                NEW.difference, NEW.expected_cash, NEW.counted_cash;
        END IF;
        NEW.closing_authorized_by_manager_id := v_audit.authorized_by_manager_id;
    ELSE
        NEW.closing_authorized_by_manager_id := NULL;
    END IF;
    RETURN NEW;
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION tchefood_external_receipt_used(UUID, TEXT, TEXT, TEXT, NUMERIC, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
        REVOKE ALL ON FUNCTION tchefood_external_receipt_check(VARCHAR, VARCHAR, VARCHAR, VARCHAR, NUMERIC) FROM PUBLIC, anon;
        GRANT EXECUTE ON FUNCTION tchefood_external_receipt_check(VARCHAR, VARCHAR, VARCHAR, VARCHAR, NUMERIC) TO authenticated;
        -- O miolo só roda por tchefood_register_payment (db/schema_contas_aparelhos.sql).
        REVOKE ALL ON FUNCTION tchefood_register_payment_core(JSONB) FROM PUBLIC, anon, authenticated;
    END IF;
END $$;

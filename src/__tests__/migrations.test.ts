import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const MIGRATIONS = join(ROOT, 'supabase', 'migrations');

/** Migration que é cópia de um arquivo de db/: a primeira linha diz qual. */
const COPY_HEADER = /^-- Cópia de db\/([a-z_]+\.sql) /;

describe('supabase/migrations', () => {
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

  it('cada migration tem versão (prefixo de data e hora) própria: o Supabase não aplica duas com a mesma', () => {
    const versions = files.map((f) => f.split('_')[0]);
    expect(versions.filter((v, i) => versions.indexOf(v) !== i)).toEqual([]);
  });

  it('cada arquivo de db/ aplicado depois do schema.sql tem a sua migration, igual ao original', () => {
    const copies = new Map<string, string>();
    for (const f of files) {
      const text = readFileSync(join(MIGRATIONS, f), 'utf8');
      const m = COPY_HEADER.exec(text);
      if (!m) continue;
      const body = text.slice(text.indexOf('\n') + 1);
      expect(body, `${f} difere de db/${m[1]}`).toBe(readFileSync(join(ROOT, 'db', m[1]!), 'utf8'));
      copies.set(m[1]!, f);
    }
    for (const db of ['schema_expansion.sql', 'schema_kiosk.sql', 'schema_purchases.sql', 'schema_equipe.sql', 'schema_autorizacao.sql', 'schema_gerente_nuvem.sql', 'schema_combos.sql', 'schema_baixar_loja.sql', 'schema_dinheiro_servidor.sql', 'schema_ar.sql', 'schema_caixa.sql', 'schema_entrega.sql', 'schema_avaliacoes.sql', 'schema_cartao.sql', 'schema_segredos.sql', 'schema_preco_gerente.sql', 'schema_cashback_servidor.sql', 'schema_desconto_uso_unico.sql', 'schema_cashback_conciliacao.sql', 'schema_mercado_pago.sql', 'schema_point_reserva.sql', 'schema_pin_equipe_trava.sql', 'schema_pin_gerente_trava.sql', 'schema_delivery_servidor.sql', 'schema_contas_aparelhos.sql', 'schema_painel_admin.sql', 'schema_point_ativa.sql', 'schema_stone_connect.sql', 'schema_stone_retorno.sql', 'schema_financeiro.sql', 'schema_foto_produto.sql', 'schema_planos_modulos.sql', 'schema_planos_painel.sql', 'schema_maquininha_separada.sql']) {
      expect(copies.has(db), `falta a migration de db/${db}`).toBe(true);
    }
  });

  it('ordem: Fase 5 → totem → compras → equipe → autorização → barril/totem/cobrança → combos → baixar a loja → dinheiro no servidor, depois da Etapa 0', () => {
    const idx = (db: string) => files.findIndex((f) => readFileSync(join(MIGRATIONS, f), 'utf8').startsWith(`-- Cópia de db/${db} `));
    const etapa0 = files.findIndex((f) => f.includes('etapa0'));
    expect(etapa0).toBeGreaterThanOrEqual(0);
    expect(idx('schema_expansion.sql')).toBeGreaterThan(etapa0);
    expect(idx('schema_kiosk.sql')).toBeGreaterThan(idx('schema_expansion.sql'));
    expect(idx('schema_purchases.sql')).toBeGreaterThan(idx('schema_kiosk.sql'));
    expect(idx('schema_equipe.sql')).toBeGreaterThan(idx('schema_purchases.sql'));
    expect(idx('schema_autorizacao.sql')).toBeGreaterThan(idx('schema_equipe.sql'));
    expect(idx('schema_gerente_nuvem.sql')).toBeGreaterThan(idx('schema_autorizacao.sql'));
    expect(idx('schema_combos.sql')).toBeGreaterThan(idx('schema_gerente_nuvem.sql'));
    expect(idx('schema_baixar_loja.sql')).toBeGreaterThan(idx('schema_combos.sql'));
    expect(idx('schema_dinheiro_servidor.sql')).toBeGreaterThan(idx('schema_baixar_loja.sql'));
    expect(idx('schema_ar.sql')).toBeGreaterThan(idx('schema_dinheiro_servidor.sql'));
    // O caixa redefine tchefood_authorize_manager: vem depois de toda migration que a define.
    expect(idx('schema_caixa.sql')).toBeGreaterThan(idx('schema_ar.sql'));
    // A entrega aponta para a sangria do caixa (cash_movements).
    expect(idx('schema_entrega.sql')).toBeGreaterThan(idx('schema_caixa.sql'));
    // A entrega redefine tchefood_expected_item_price (taxa de entrega).
    expect(idx('schema_entrega.sql')).toBeGreaterThan(idx('schema_dinheiro_servidor.sql'));
    expect(idx('schema_avaliacoes.sql')).toBeGreaterThan(idx('schema_entrega.sql'));
    // O cartão de comanda refaz a regra de kind criada pelo totem.
    expect(idx('schema_cartao.sql')).toBeGreaterThan(idx('schema_kiosk.sql'));
    // A trava dos segredos libera as colunas de tenants que existem quando ela roda: coluna nova em
    // tenants numa migration posterior ficaria sem leitura para o aparelho (a pull da loja quebraria).
    // O preço com PIN refaz a autorização do gerente (versão do caixa) e a conferência do preço.
    expect(idx('schema_preco_gerente.sql')).toBeGreaterThan(idx('schema_caixa.sql'));
    expect(idx('schema_preco_gerente.sql')).toBeGreaterThan(idx('schema_dinheiro_servidor.sql'));
    // O desconto de uso único refaz a conferência da conta (versão de schema_expansion.sql).
    expect(idx('schema_desconto_uso_unico.sql')).toBeGreaterThan(idx('schema_expansion.sql'));
    const segredos = idx('schema_segredos.sql');
    for (const f of files.slice(segredos + 1)) {
      expect(/ALTER TABLE (IF EXISTS )?tenants\b/i.test(readFileSync(join(MIGRATIONS, f), 'utf8')), `${f} mexe em tenants depois de schema_segredos.sql: libere a coluna nova para authenticated`).toBe(false);
    }
    // O resgate pelo servidor refaz os gatilhos do extrato criados na Fase 5.
    expect(idx('schema_cashback_servidor.sql')).toBeGreaterThan(idx('schema_expansion.sql'));
    // A conciliação refaz o resgate (tchefood_register_cashback_redeem) e o guarda dos audit_logs do cashback no servidor.
    expect(idx('schema_cashback_conciliacao.sql')).toBeGreaterThan(idx('schema_cashback_servidor.sql'));
    expect(idx('schema_cashback_conciliacao.sql')).toBeGreaterThan(idx('schema_desconto_uso_unico.sql'));
    // A trava do PIN refaz tchefood_authorize_manager (versão do preço com PIN): vem depois de toda
    // migration que a define, e usa a mesma chave da conciliação do cashback.
    expect(idx('schema_pin_gerente_trava.sql')).toBeGreaterThan(idx('schema_preco_gerente.sql'));
    expect(idx('schema_pin_gerente_trava.sql')).toBeGreaterThan(idx('schema_cashback_conciliacao.sql'));
    const definesAuthorize = files.filter((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes('CREATE OR REPLACE FUNCTION tchefood_authorize_manager('));
    expect(definesAuthorize.at(-1)).toBe(files[idx('schema_pin_gerente_trava.sql')]);
    // A conciliação do cashback também é refeita (mesma ordem de travas e mesmo relógio da janela).
    const definesReconcile = files.filter((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes('CREATE OR REPLACE FUNCTION tchefood_reconcile_cashback('));
    expect(definesReconcile.at(-1)).toBe(files[idx('schema_pin_gerente_trava.sql')]);
    // Versão depois da última já publicada na main (a do PIN da equipe, #53): uma migration com
    // data anterior à última aplicada fica fora do `supabase db push` normal (P2-01 da rodada 3
    // do GPT no PR #50).
    expect(idx('schema_pin_gerente_trava.sql')).toBeGreaterThan(idx('schema_pin_equipe_trava.sql'));
    // A gravação de delivery pelo servidor (#iFood) vem depois da última já publicada na main (#50): data
    // anterior à última aplicada fica fora do `supabase db push` normal.
    expect(idx('schema_delivery_servidor.sql')).toBeGreaterThan(idx('schema_pin_gerente_trava.sql'));
    // O delivery refaz o guarda dos audit_logs (versão da conciliação do cashback + o bloqueio de DELIVERY_*):
    // é a última que o define e mantém todos os bloqueios anteriores.
    const guardOf = (f: string) => /CREATE OR REPLACE FUNCTION tchefood_guard_audit_insert\(\)[\s\S]*?\n\$\$;/.exec(readFileSync(f, 'utf8'))?.[0] ?? '';
    const definesGuard = files.filter((f) => guardOf(join(MIGRATIONS, f)) !== '');
    expect(definesGuard.at(-1)).toBe(files[idx('schema_delivery_servidor.sql')]);
    const previousGuard = guardOf(join(ROOT, 'db', 'schema_cashback_conciliacao.sql'));
    for (const block of previousGuard.split('\n').filter((line) => line.trim().startsWith('IF ') || line.trim().startsWith('RAISE '))) {
      expect(guardOf(join(ROOT, 'db', 'schema_delivery_servidor.sql')), block).toContain(block);
    }
    // O painel administrativo (lojas e mensalidades) vem depois da última já publicada na main (a do
    // delivery pelo servidor, #57): data anterior fica fora do `supabase db push` normal.
    expect(idx('schema_painel_admin.sql')).toBeGreaterThan(idx('schema_delivery_servidor.sql'));
    expect(idx('schema_pin_gerente_trava.sql')).toBeGreaterThan(idx('schema_pin_equipe_trava.sql'));
    // A trava do PIN da equipe refaz tchefood_check_pin, tchefood_save_staff e tchefood_start_store
    // (versão de schema_equipe.sql) e usa a mesma chave da conciliação do cashback: é a última que as define.
    expect(idx('schema_pin_equipe_trava.sql')).toBeGreaterThan(idx('schema_equipe.sql'));
    expect(idx('schema_pin_equipe_trava.sql')).toBeGreaterThan(idx('schema_cashback_conciliacao.sql'));
    for (const fn of ['tchefood_check_pin', 'tchefood_save_staff', 'tchefood_start_store']) {
      const defines = files.filter((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes(`CREATE OR REPLACE FUNCTION ${fn}(`));
      expect(defines.at(-1), fn).toBe(files[idx('schema_pin_equipe_trava.sql')]);
    }
    // A reserva da Point lê terminal_charges e soma com a regra de tchefood_open_terminal_charge.
    expect(idx('schema_point_reserva.sql')).toBeGreaterThan(idx('schema_mercado_pago.sql'));
    // As migrations deste PR vêm depois da última já publicada na main (PIN do gerente, #50):
    // data anterior à última aplicada fica fora do `supabase db push` normal.
    expect(idx('schema_mercado_pago.sql')).toBeGreaterThan(idx('schema_pin_gerente_trava.sql'));
    expect(idx('schema_point_reserva.sql')).toBeGreaterThan(idx('schema_mercado_pago.sql'));
    // As contas descem depois de todas as colunas de orders, order_items e payments que a leitura devolve.
    for (const db of ['schema_kiosk.sql', 'schema_entrega.sql', 'schema_combos.sql', 'schema_dinheiro_servidor.sql', 'schema_preco_gerente.sql', 'schema_cashback_servidor.sql', 'schema_pin_equipe_trava.sql']) {
      expect(idx('schema_contas_aparelhos.sql'), db).toBeGreaterThan(idx(db));
    }
    // Data depois da última migration publicada na main (o delivery pelo servidor, #57): uma
    // migration com data anterior à última aplicada fica fora do `supabase db push` normal.
    // A única depois dela é a data/endereço de autorização da NFC-e (PR #63), que só mexe em nfce_documents.
    // Depois dela só vêm a autorização da NFC-e (#63, sem cópia em db/) e a trava da Point desativada (#59 r6).
    expect(idx('schema_contas_aparelhos.sql')).toBe(files.length - 10);
    // A conferência da Point ativa refaz tchefood_open_terminal_charge (versão de schema_mercado_pago.sql) e é a última a defini-la.
    expect(idx('schema_point_ativa.sql')).toBe(files.length - 8);
    // A Stone pela nuvem só soma (tabela, funções e gatilhos novos, sem refazer nada da Point).
    expect(idx('schema_stone_connect.sql')).toBe(files.length - 7);
    // O retorno da Stone nativa (PR #75, rodada 13) refaz a soma reservada das reservas (versão de
    // schema_point_reserva.sql, mesma assinatura) e é a última a defini-la; só o financeiro (etapa 1) vem depois.
    expect(idx('schema_stone_retorno.sql')).toBe(files.length - 6);
    expect(idx('schema_financeiro.sql')).toBe(files.length - 5); // financeiro, etapa 1: soma, vem depois do retorno da Stone
    expect(idx('schema_foto_produto.sql')).toBe(files.length - 4); // foto do produto: só soma (coluna em products e bucket), sem refazer função
    expect(idx('schema_planos_modulos.sql')).toBe(files.length - 3); // funções por plano: só soma (tabelas, coluna, gatilhos e funções novas), depois do painel que cria platform_plans
    expect(idx('schema_planos_painel.sql')).toBe(files.length - 2); // funções no painel da W9, a pergunta da emit-nfce e a recusa Stone pelo plano, sobre o que foi criado acima
    // A maquininha separada refaz a reserva (versão de schema_point_reserva.sql), o miolo do pagamento e a regra do caixa: é a última a defini-los.
    expect(idx('schema_maquininha_separada.sql')).toBe(files.length - 1);
    for (const fn of ['tchefood_claim_payment', 'tchefood_register_payment_core', 'tchefood_cash_session_rules']) {
      expect(files.filter((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes(`CREATE OR REPLACE FUNCTION ${fn}(`)).at(-1), fn).toBe(files.at(-1));
    }
    expect(files.filter((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes('CREATE OR REPLACE FUNCTION tchefood_payment_claims_reserved_cents(')).at(-1)).toBe(files[idx('schema_stone_retorno.sql')]);
    expect(idx('schema_stone_connect.sql')).toBeGreaterThan(idx('schema_point_ativa.sql'));
    expect(idx('schema_point_ativa.sql')).toBeGreaterThan(idx('schema_point_reserva.sql'));
    expect(idx('schema_point_ativa.sql')).toBeGreaterThan(idx('schema_contas_aparelhos.sql'));
    expect(files.filter((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes('CREATE OR REPLACE FUNCTION tchefood_open_terminal_charge(')).at(-1)).toBe(files[idx('schema_point_ativa.sql')]);
    expect(files.at(-9)).toBe('20261121100000_nfce_autorizacao.sql');
    expect(idx('schema_contas_aparelhos.sql')).toBeGreaterThan(idx('schema_pin_gerente_trava.sql'));
    expect(idx('schema_contas_aparelhos.sql')).toBeGreaterThan(idx('schema_delivery_servidor.sql'));
    expect(idx('schema_contas_aparelhos.sql')).toBeGreaterThan(idx('schema_point_reserva.sql'));
    // Depois do painel administrativo (#56, 20261119090000), também já publicado na main.
    expect(idx('schema_contas_aparelhos.sql')).toBeGreaterThan(idx('schema_painel_admin.sql'));
  });

  it('permissões padrão do banco iguais às do app (src/lib/permissions.ts)', async () => {
    const { DEFAULT_PERMISSIONS } = await import('../lib/permissions');
    const sql = readFileSync(join(ROOT, 'db', 'schema_equipe.sql'), 'utf8');
    for (const [perm, roles] of Object.entries(DEFAULT_PERMISSIONS)) {
      const m = new RegExp(`WHEN '${perm}' THEN ([^\\n]+)`).exec(sql);
      expect(m, `tchefood_can sem ${perm}`).not.toBeNull();
      const inDb = m![1]!.trim() === 'FALSE' ? [] : [...m![1]!.matchAll(/'([A-Z]+)'/g)].map((x) => x[1]);
      expect(['OWNER', ...inDb].sort(), perm).toEqual([...roles].sort());
    }
  });
  it('emitente da NFC-e (PR #55): coluna issuer e guarda que o mantém imutável depois de autorizada, na última versão de tchefood_nfce_guard', () => {
    const defines = files.filter((f) => readFileSync(join(MIGRATIONS, f), 'utf8').includes('CREATE OR REPLACE FUNCTION tchefood_nfce_guard('));
    expect(defines.at(-1)).toBe('20261121100000_nfce_autorizacao.sql');
    expect(defines.at(-2)).toBe('20261119100000_nfce_emitente.sql');
    const sql = readFileSync(join(MIGRATIONS, '20261119100000_nfce_emitente.sql'), 'utf8');
    expect(sql).toContain('ALTER TABLE nfce_documents ADD COLUMN IF NOT EXISTS issuer JSONB');
    expect(sql).toContain('NEW.issuer IS DISTINCT FROM OLD.issuer');
    // Mantém todas as regras da versão original.
    for (const rule of ["TG_OP = 'DELETE'", "(OLD.status = 'authorized'  AND NEW.status = 'cancelled')", 'NEW.reference IS DISTINCT FROM OLD.reference', 'NEW.payload IS DISTINCT FROM OLD.payload OR NEW.access_key IS DISTINCT FROM OLD.access_key']) {
      expect(sql, rule).toContain(rule);
    }
    // Vem depois da última já publicada antes dela (o painel, #56); só a das contas (PR #54), mais nova, vem depois.
    expect(files.indexOf('20261119100000_nfce_emitente.sql')).toBeGreaterThan(files.indexOf('20261119090000_painel_admin.sql'));
    expect(files.at(-10)).toBe('20261119110000_contas_aparelhos.sql'); // depois dela: a autorização da NFC-e (#63) e a trava da Point (#59 r6) e a Stone pela nuvem
  });
  it('autorização da NFC-e (PR #63): data de recebimento e endereço do emitente, preenchidos uma vez e imutáveis, mantendo todas as regras do guarda', () => {
    const sql = readFileSync(join(MIGRATIONS, '20261121100000_nfce_autorizacao.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS authorized_at TIMESTAMPTZ');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS issuer_address JSONB');
    expect(sql).toContain("OLD.status IN ('authorized', 'cancelled') AND (");
    expect(sql).toContain('OLD.authorized_at IS NOT NULL AND NEW.authorized_at IS DISTINCT FROM OLD.authorized_at');
    expect(sql).toContain('OLD.issuer_address IS NOT NULL AND NEW.issuer_address IS DISTINCT FROM OLD.issuer_address');
    for (const rule of ["TG_OP = 'DELETE'", "(OLD.status = 'authorized'  AND NEW.status = 'cancelled')", 'NEW.reference IS DISTINCT FROM OLD.reference', 'NEW.issuer IS DISTINCT FROM OLD.issuer']) {
      expect(sql, rule).toContain(rule);
    }
  });
});

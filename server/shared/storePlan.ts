/**
 * O plano da loja no servidor (db/schema_planos_modulos.sql): pergunta feita antes de emitir uma NFC-e nova ou de
 * mandar uma cobrança nova à maquininha. A tela já esconde a função; esta é a mesma regra para quem chama direto ou
 * usa um aplicativo antigo.
 *
 * Só o que é NOVO passa por aqui. Consulta, cancelamento, conferência, estorno e a repetição do que já foi criado
 * seguem em qualquer plano: a trava é comercial e nunca prende dinheiro nem nota de quem já vendeu.
 */

/** O mínimo do cliente do Supabase (service role) para a pergunta. */
export interface PlanDb {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>;
}

/** Módulos que o servidor confere pelo plano de agora (os nomes são os de src/lib/plans/modules.ts). */
export type ServerModule = 'tef';

/**
 * Leitura que falha libera, com registro no log: a função pode ter sido publicada antes da migration, ou o banco pode
 * ter falhado só nesta pergunta, e um erro nosso não tira a maquininha nem a nota de quem paga por elas. O que vem
 * depois (reserva, gravação da nota) tem as próprias travas e não depende desta resposta.
 */
async function ask(db: PlanDb, fn: string, args: Record<string, unknown>, what: string, read: (data: unknown) => boolean | null): Promise<boolean> {
  let failure: string;
  try {
    const { data, error } = await db.rpc(fn, args);
    const answer = error ? null : read(data);
    if (answer !== null) return answer;
    failure = error ? error.message : 'resposta inesperada';
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  console.error(`[plano] não foi possível ler o plano da loja; ${what} liberada:`, failure);
  return true;
}

/** O plano da loja inclui o módulo? Loja sem assinatura, ou plano que nunca teve lista (null): tudo liberado. */
export function tenantHasModule(db: PlanDb, tenantId: string, module: ServerModule): Promise<boolean> {
  return ask(db, 'tchefood_tenant_modules', { p_tenant: tenantId }, `cobrança (${module})`, (data) =>
    data === null || data === undefined ? true : Array.isArray(data) ? data.includes(module) : null);
}

/** Esta venda tem direito à NFC-e? Vale o plano da hora em que ela fechou, e não o de agora. */
export function saleHasNfce(db: PlanDb, tenantId: string, orderId: string): Promise<boolean> {
  return ask(db, 'tchefood_sale_has_nfce', { p_tenant: tenantId, p_order: orderId }, 'NFC-e', (data) => (typeof data === 'boolean' ? data : null));
}

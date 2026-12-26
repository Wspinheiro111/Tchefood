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

async function ask<T>(db: PlanDb, fn: string, args: Record<string, unknown>, read: (data: unknown) => T | null): Promise<{ answer: T } | { failure: string }> {
  try {
    const { data, error } = await db.rpc(fn, args);
    if (error) return { failure: error.message };
    const answer = read(data);
    return answer === null ? { failure: 'resposta inesperada' } : { answer };
  } catch (e) {
    return { failure: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * O plano da loja inclui o módulo? Loja sem assinatura, ou plano que nunca teve lista (null): tudo liberado.
 * Leitura que falha libera, com registro no log: o cliente está esperando para pagar, e um erro nosso não tira a
 * maquininha de quem paga por ela. A cobrança tem as próprias travas e não depende desta resposta.
 */
export async function tenantHasModule(db: PlanDb, tenantId: string, module: ServerModule): Promise<boolean> {
  const r = await ask(db, 'tchefood_tenant_modules', { p_tenant: tenantId }, (data) =>
    data === null || data === undefined ? true : Array.isArray(data) ? data.includes(module) : null);
  if ('answer' in r) return r.answer;
  console.error(`[plano] não foi possível ler o plano da loja; cobrança (${module}) liberada:`, r.failure);
  return true;
}

/**
 * Esta venda tem direito à NFC-e? Vale o plano da hora em que ela fechou, e não o de agora.
 * Leitura que falha vira erro, e não resposta: a nota ainda não existe, a venda já está paga e o aparelho tenta de novo
 * sozinho. É a mesma regra dele: nota nova só com o plano confirmado.
 */
export async function saleHasNfce(db: PlanDb, tenantId: string, orderId: string): Promise<boolean> {
  const r = await ask(db, 'tchefood_sale_has_nfce', { p_tenant: tenantId, p_order: orderId }, (data) => (typeof data === 'boolean' ? data : null));
  if ('answer' in r) return r.answer;
  throw new Error(`plano da loja não confirmado, nenhuma nota nova transmitida: ${r.failure}`);
}

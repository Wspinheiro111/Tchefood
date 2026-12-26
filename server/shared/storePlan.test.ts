import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODULES } from '../../src/lib/plans/modules';
import { saleHasNfce, tenantHasModule, type PlanDb, type ServerModule } from './storePlan';

const LOJA = '11111111-1111-4111-8111-111111111111';
type Answer = Awaited<ReturnType<PlanDb['rpc']>>;
function db(answer: Answer | (() => Promise<Answer>)) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const plan: PlanDb = {
    rpc: async (fn, args) => {
      calls.push({ fn, args });
      return typeof answer === 'function' ? answer() : answer;
    },
  };
  return { plan, calls };
}

describe('plano da loja no servidor', () => {
  const log = vi.spyOn(console, 'error');
  beforeEach(() => log.mockReset().mockImplementation(() => undefined));
  afterEach(() => log.mockReset());

  it('vale a lista da loja perguntada, com os nomes de função do aplicativo', async () => {
    const { plan, calls } = db({ data: ['qr_mesa', 'tef'], error: null });
    expect(await tenantHasModule(plan, LOJA, 'tef')).toBe(true);
    expect(await tenantHasModule(db({ data: ['qr_mesa'], error: null }).plan, LOJA, 'tef')).toBe(false);
    // Plano com a lista esvaziada: só a base, sem maquininha.
    expect(await tenantHasModule(db({ data: [], error: null }).plan, LOJA, 'tef')).toBe(false);
    expect(calls[0]).toEqual({ fn: 'tchefood_tenant_modules', args: { p_tenant: LOJA } });
    for (const m of ['tef'] satisfies ServerModule[]) expect(MODULES).toHaveProperty(m);
    expect(log).not.toHaveBeenCalled();
  });

  it('NFC-e: a pergunta é pela venda, não pelo plano de agora', async () => {
    const { plan, calls } = db({ data: false, error: null });
    expect(await saleHasNfce(plan, LOJA, 'conta-1')).toBe(false);
    expect(calls).toEqual([{ fn: 'tchefood_sale_has_nfce', args: { p_tenant: LOJA, p_order: 'conta-1' } }]);
    expect(await saleHasNfce(db({ data: true, error: null }).plan, LOJA, 'conta-1')).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it('loja sem assinatura ou plano que nunca teve lista: tudo liberado', async () => {
    expect(await tenantHasModule(db({ data: null, error: null }).plan, LOJA, 'tef')).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it('leitura que falha (banco fora, função ainda não criada, resposta estranha): a cobrança passa, com registro no log; a nota nova espera', async () => {
    const down = db(async () => { throw new Error('sem conexão'); });
    const missing = db({ data: null, error: { message: 'Could not find the function', code: 'PGRST202' } });
    const odd = db({ data: { modules: [] }, error: null });
    for (const { plan } of [down, missing, odd]) {
      expect(await tenantHasModule(plan, LOJA, 'tef')).toBe(true);
      await expect(saleHasNfce(plan, LOJA, 'conta-1')).rejects.toThrow('plano da loja não confirmado');
    }
    expect(log).toHaveBeenCalledTimes(3);
    // Sem resposta sobre a venda também não é um "sim".
    await expect(saleHasNfce(db({ data: null, error: null }).plan, LOJA, 'conta-1')).rejects.toThrow('resposta inesperada');
  });
});

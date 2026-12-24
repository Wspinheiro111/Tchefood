/**
 * A página de vendas promete, em cada plano, o que o sistema libera naquele plano (src/lib/plans/modules.ts,
 * a mesma lista que o banco usa). Trocar uma função de plano só de um lado quebra aqui.
 */
import { describe, expect, it } from 'vitest';
import { MODULES, MODULE_IDS, PLANS, type ModuleId } from '../../../src/lib/plans/modules';
import { PLANOS } from '../lib/config';
import { GRUPOS_FUNCOES } from '../lib/funcionalidades';
import { NOME_TEF } from '../lib/pagamentos';

describe('página de vendas × funções do sistema por plano', () => {
  it('os planos têm o mesmo id e o mesmo nome', () => {
    expect(PLANOS.map((p) => ({ id: p.id, name: p.nome }))).toEqual(PLANS.map((p) => ({ ...p })));
  });

  /** Função da página → módulo do sistema. null: base, existe em todos os planos e não é módulo. */
  const NA_PAGINA: Record<string, ModuleId | null> = {
    'Comanda no celular do garçom': null,
    'Mapa de mesas por ambiente': 'mapa_ambientes',
    'Comanda por cartão numerado': 'cartao_numerado',
    'Rachadinha: divisão de conta': 'dividir_conta',
    'Taxa de serviço com rateio por garçom': 'taxa_servico',
    'Extrato de conferência': null,
    'Happy hour e preço por horário': null,
    'Combos e esgotado em um toque': null,
    'Cardápio QR Code na mesa': 'qr_mesa',
    'Cardápio 3D e realidade aumentada': 'cardapio_3d',
    'PDV / Caixa com teclado e código de barras': 'pdv_senha',
    'Totem de autoatendimento': 'totem',
    'Painel de senhas na TV': 'painel_senhas',
    'Buffet a quilo com balança': 'balanca',
    'Ficha rápida para balcão e eventos': 'ficha_rapida',
    'Controle de barril de chopp': 'chopp',
    'KDS: tela da cozinha multipraça': 'kds',
    'Comanda em impressora térmica 58 e 80 mm': 'impressoras',
    'Delivery próprio': 'entrega_propria',
    'Pedidos do iFood no mesmo sistema': 'delivery_apps',
    '99Food, Keeta, Aiqfome, Anota AI e outros': 'delivery_apps',
    [NOME_TEF]: 'tef',
    'NFC-e modelo 65 (SEFAZ-RS)': 'nfce',
    'Compras pelo XML da NF-e e estoque': 'compras_estoque',
    'Controle de caixa com fechamento às cegas': null,
    'Painel do dono': 'painel_dono',
    'Taxas da maquininha e agenda de recebíveis': 'taxas_recebiveis',
    'Relatórios de vendas e caixa': null,
    'Conciliação maquininha × caixa': 'conciliacao',
    'Antifraude com PIN de gerente': 'antifraude',
    'Equipe e permissões por perfil': null,
    'Alerta de cancelamento no WhatsApp do dono': 'antifraude',
    'Cashback e fidelidade': 'cashback',
    'Cliente sumido': 'cliente_sumido',
    'Avaliação de 1 a 5 estrelas': 'avaliacao',
    'Na nuvem, sem servidor no caixa': null,
    'Pedido guardado se a internet cair': null,
  };
  /** Prometida na página e ainda não construída: está nas pendências do lançamento (pendencias-lancamento.json). */
  const FALTA_CONSTRUIR = ['Várias unidades num painel só'];

  it('cada função da página começa no mesmo plano em que o módulo começa no sistema', () => {
    const funcoes = GRUPOS_FUNCOES.flatMap((g) => g.funcoes);
    for (const f of funcoes) {
      if (FALTA_CONSTRUIR.includes(f.titulo)) continue;
      expect(Object.keys(NA_PAGINA), `função nova na página: diga qual é o módulo de "${f.titulo}"`).toContain(f.titulo);
      const modulo = NA_PAGINA[f.titulo];
      expect(f.plano, f.titulo).toBe(modulo ? MODULES[modulo].from : 'bistro');
    }
    // Nada sobrando: função que saiu da página sai daqui também.
    const titulos = funcoes.map((f) => f.titulo);
    expect([...Object.keys(NA_PAGINA), ...FALTA_CONSTRUIR].filter((t) => !titulos.includes(t))).toEqual([]);
  });

  it('todo módulo está na página, menos os dois que o plano de R$ 199 ganhou depois dela', () => {
    const naPagina = new Set(Object.values(NA_PAGINA));
    expect(MODULE_IDS.filter((m) => !naPagina.has(m)).sort()).toEqual(['fechamento_anual', 'financeiro']);
  });
});

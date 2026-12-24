/**
 * Funções separadas por plano (pedido do Will, 23/12/2026: "modula tudo").
 *
 * Módulo = função que não vem em todos os planos, ou que pode trocar de plano um dia. O que não está
 * aqui (comanda, caixa, relatórios do turno, cadastros, equipe, nuvem, extrato, happy hour, combos) é a
 * base do sistema: nunca some.
 *
 * Quem manda é a lista do banco (db/schema_planos_modulos.sql), lida por tchefood_store_plan(). A cópia
 * daqui vale só na loja de demonstração; src/__tests__/plansModules.test.ts confere que as duas e a página
 * de vendas dizem o mesmo.
 */

export type PlanId = 'bistro' | 'salao-pro' | 'rede-eventos';

export const PLANS: ReadonlyArray<{ id: PlanId; name: string }> = [
  { id: 'bistro', name: 'Bistrô & Lancheria' },
  { id: 'salao-pro', name: 'Churrascaria & Salão Pro' },
  { id: 'rede-eventos', name: 'Rede & Eventos' },
];

interface ModuleInfo {
  /** Como a função aparece para o dono na tela "Conheça os outros planos". */
  label: string;
  about: string;
  /** Plano em que a função começa: ela vale nele e nos seguintes. */
  from: PlanId;
}

export const MODULES = {
  qr_mesa: { label: 'Cardápio QR Code na mesa', about: 'O cliente vê o cardápio no celular, pede e chama a conta.', from: 'bistro' },
  pdv_senha: { label: 'PDV com senha', about: 'Venda no balcão com senha, para comer aqui ou levar.', from: 'bistro' },
  entrega_propria: { label: 'Entrega própria', about: 'Taxa por bairro, entregador, rota e acerto do dinheiro.', from: 'bistro' },
  impressoras: { label: 'Comanda em impressora térmica', about: 'Cada praça com a sua impressora de 58 ou 80 mm.', from: 'bistro' },
  mapa_ambientes: { label: 'Mapa de mesas por ambiente', about: 'Salão, varanda e deck separados no mapa.', from: 'salao-pro' },
  dividir_conta: { label: 'Dividir a conta', about: 'Por pessoa, por valor ou pelos itens de cada um.', from: 'salao-pro' },
  taxa_servico: { label: 'Taxa de serviço configurável', about: 'De 0 a 20%, com o rateio de cada garçom.', from: 'salao-pro' },
  cardapio_3d: { label: 'Cardápio 3D e realidade aumentada', about: 'O cliente vê o prato em cima da mesa, no tamanho real.', from: 'salao-pro' },
  balanca: { label: 'Buffet a quilo com balança', about: 'O peso vem da balança e o preço, do cadastro.', from: 'salao-pro' },
  tef: { label: 'Maquininha integrada', about: 'O valor vai certo para a maquininha e a conta só baixa com o comprovante.', from: 'salao-pro' },
  nfce: { label: 'NFC-e', about: 'Nota fiscal do consumidor com QR Code ao fechar a conta.', from: 'salao-pro' },
  painel_dono: { label: 'Painel do dono', about: 'Vendas de hoje contra a semana passada, projeção, meta e o que encalha.', from: 'salao-pro' },
  conciliacao: { label: 'Conciliação da maquininha', about: 'Confere o que passou na maquininha com o que entrou no caixa.', from: 'salao-pro' },
  antifraude: { label: 'Painel antifraude', about: 'Cancelamentos, descontos e PIN errado, com alerta no WhatsApp do dono.', from: 'salao-pro' },
  avaliacao: { label: 'Avaliação do cliente', about: 'De 1 a 5 estrelas na hora de fechar a conta.', from: 'salao-pro' },
  financeiro: { label: 'Financeiro', about: 'Contas a pagar e a receber, com vencimento e baixa.', from: 'salao-pro' },
  fechamento_anual: { label: 'Fechamento anual', about: 'O ano inteiro num relatório para o contador.', from: 'salao-pro' },
  cartao_numerado: { label: 'Comanda por cartão numerado', about: 'Cada cliente com o seu cartão, sem mesa fixa.', from: 'rede-eventos' },
  totem: { label: 'Totem de autoatendimento', about: 'O cliente monta o pedido sozinho e recebe a senha.', from: 'rede-eventos' },
  painel_senhas: { label: 'Painel de senhas na TV', about: 'Preparando e Pronto na TV, com a senha falada.', from: 'rede-eventos' },
  ficha_rapida: { label: 'Ficha rápida', about: 'Fichas com QR Code antifraude para festa e evento.', from: 'rede-eventos' },
  chopp: { label: 'Controle de barril de chopp', about: 'O nível de cada barril e o alerta de quebra.', from: 'rede-eventos' },
  kds: { label: 'Tela da cozinha (KDS)', about: 'Pedidos por praça, com o tempo de preparo em cores.', from: 'rede-eventos' },
  delivery_apps: { label: 'Pedidos dos aplicativos', about: 'iFood e outros na mesma tela da loja.', from: 'rede-eventos' },
  compras_estoque: { label: 'Compras pelo XML e estoque', about: 'A nota do fornecedor dá entrada no estoque e no custo.', from: 'rede-eventos' },
  taxas_recebiveis: { label: 'Taxas e recebíveis', about: 'Quanto sobra de cada venda e quanto cai na conta em cada dia.', from: 'rede-eventos' },
  cashback: { label: 'Cashback e fidelidade', about: 'Crédito para o cliente gastar na próxima visita.', from: 'rede-eventos' },
  cliente_sumido: { label: 'Campanha para cliente sumido', about: 'Quem não volta há 30 dias, com a mensagem pronta.', from: 'rede-eventos' },
} as const satisfies Record<string, ModuleInfo>;

export type ModuleId = keyof typeof MODULES;
export const MODULE_IDS = Object.keys(MODULES) as ModuleId[];

export function isModuleId(v: string): v is ModuleId {
  return Object.prototype.hasOwnProperty.call(MODULES, v);
}

const planIndex = (id: PlanId) => PLANS.findIndex((p) => p.id === id);

const listOf = (plan: PlanId): readonly ModuleId[] => MODULE_IDS.filter((m) => planIndex(MODULES[m].from) <= planIndex(plan));
const PLAN_MODULES: Record<PlanId, readonly ModuleId[]> = { bistro: listOf('bistro'), 'salao-pro': listOf('salao-pro'), 'rede-eventos': listOf('rede-eventos') };

/** Cópia do aplicativo: os módulos de um plano (os que começam nele e nos anteriores). Sempre a mesma lista. */
export function modulesOfPlan(plan: PlanId): readonly ModuleId[] {
  return PLAN_MODULES[plan];
}

/** Plano à venda e a lista de módulos dele, como o banco respondeu. */
export interface PlanOffer {
  id: string;
  name: string;
  modules: string[];
}

/** Um período em que a loja teve a NFC-e no plano: de `from` (null = desde sempre) até antes de `until` (null = até agora). */
export interface NfcePeriod {
  from: string | null;
  until: string | null;
}

/**
 * Último plano lido da nuvem. Fica gravado no aparelho e continua valendo sem internet ou com a leitura
 * falhando. `modules` null: loja sem assinatura (ou plano que nunca teve lista), tudo liberado. Lista vazia:
 * plano só com a base do sistema.
 */
export interface StorePlan {
  /** Loja de quem é este plano: de outra loja, não vale. */
  tenant_id: string;
  plan_id: string | null;
  plan_name: string | null;
  modules: string[] | null;
  plans: PlanOffer[];
  /**
   * Quando a loja teve a NFC-e, pelo relógio do servidor: os mesmos períodos em todos os aparelhos. null: sempre
   * teve (a loja nunca passou por um plano sem ela).
   */
  nfce_periods?: NfcePeriod[] | null;
}

/** O que a decisão precisa do estado do aparelho. */
export interface PlanState {
  tenant: { id: string };
  storePlan?: StorePlan | null;
  /** Loja de demonstração: "ver como" o plano escolhido (null = tudo liberado). Fora dela não vale nada. */
  demoPlan?: PlanId | null;
}

/**
 * Módulos da loja deste aparelho; null = tudo liberado. Quem nunca leu o plano fica com tudo (aparelho novo
 * sem internet, banco ainda sem a migration): faltar uma informação nunca tira função de quem está vendendo.
 */
export function storeModules(s: PlanState, demo: boolean): readonly string[] | null {
  if (demo) return s.demoPlan ? modulesOfPlan(s.demoPlan) : null;
  return s.storePlan && s.storePlan.tenant_id === s.tenant.id ? s.storePlan.modules : null;
}

/** A loja tem este módulo? */
export function planHas(s: PlanState, demo: boolean, id: ModuleId): boolean {
  const list = storeModules(s, demo);
  return list === null || list.includes(id);
}

/**
 * A venda encerrada nesta hora tem direito à NFC-e? Vale o plano da hora da venda, não o de hoje: quem vendeu com a
 * NFC-e no plano emite mesmo depois de trocar, e a venda de um plano sem ela não vira nota retroativa.
 */
export function nfceInPlanAt(s: PlanState, closedAt: string | null): boolean {
  const plan = s.storePlan && s.storePlan.tenant_id === s.tenant.id ? s.storePlan : null;
  const at = Date.parse(closedAt ?? '');
  if (!plan?.nfce_periods || Number.isNaN(at)) return planHas(s, false, 'nfce');
  return plan.nfce_periods.some((p) => (p.from === null || at >= Date.parse(p.from)) && (p.until === null || at < Date.parse(p.until)));
}

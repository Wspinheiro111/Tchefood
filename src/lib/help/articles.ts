import { ARTICLES_EQUIPE } from './articlesEquipe';
import { ARTICLES_OPERACAO } from './articlesOperacao';
import { ARTICLES_PERFIS } from './articlesPerfis';
import type { BackOfficeTab } from '../plans/backofficeTabs';
import type { HelpArticle } from './types';

export const HELP_ARTICLES: ReadonlyArray<HelpArticle> = [...ARTICLES_EQUIPE, ...ARTICLES_PERFIS, ...ARTICLES_OPERACAO];

/**
 * Abas da Retaguarda liberadas POR PADRÃO para cada perfil (sem exceções do dono). O teste da ajuda
 * confere esta tabela com `useBackOfficeTabs`; se alguém mudar a regra no app, o teste falha.
 */
export const BACKOFFICE_HELP: ReadonlyArray<{ key: BackOfficeTab; label: string; about: string; roles: ReadonlyArray<'OWNER' | 'MANAGER' | 'CASHIER'> }> = [
  { key: 'owner', label: 'Painel do dono', about: 'Vendas, metas, mais vendidos, avisos', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'fees', label: 'Taxas e recebíveis', about: 'Taxas da maquininha e agenda (só consulta para o caixa)', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'financeiro', label: 'Financeiro', about: 'Contas a pagar e a receber, parcelas e baixa com PIN', roles: ['OWNER', 'MANAGER'] },
  { key: 'annual', label: 'Fechamento anual', about: 'Relatórios para a contabilidade', roles: ['OWNER', 'MANAGER'] },
  { key: 'entrega', label: 'Entrega própria', about: 'Bairros e entregadores (só consulta para o caixa)', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'dash', label: 'Turno', about: 'Faturamento do turno', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'recon', label: 'Conciliação', about: 'Entradas por adquirente e método', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'waiters', label: 'Rateio 10%', about: 'Comissão por garçom', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'audit', label: 'Anti-Fraude', about: 'Cancelamentos, descontos, PIN errado', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'chopp', label: 'Barris de chopp', about: 'Aproveitamento dos barris', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'crm', label: 'Clientes & Cashback', about: 'Fidelidade e campanha de volta', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'nfce', label: 'NFC-e', about: 'Notas fiscais', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'purchases', label: 'Compras / Estoque', about: 'Entrada de notas (só gerente e dono)', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'menu', label: 'Cardápio', about: 'Preços e adicionais (caixa só marca esgotado)', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'tables', label: 'Salão', about: 'Mesas, áreas e cartões', roles: ['OWNER', 'MANAGER'] },
  { key: 'staff', label: 'Equipe', about: 'Pessoas e PINs', roles: ['OWNER', 'MANAGER'] },
  { key: 'store', label: 'Loja', about: 'Dados da loja e permissões', roles: ['OWNER'] },
  { key: 'cloud', label: 'Nuvem', about: 'Conexão e sincronização', roles: ['OWNER', 'MANAGER'] },
  { key: 'point', label: 'Point Smart', about: 'Cadastro e conferência da maquininha Mercado Pago Point', roles: ['OWNER'] },
  { key: 'stone', label: 'Stone nuvem', about: 'Cadastro das maquininhas Stone que cobram pela nuvem', roles: ['OWNER'] },
  { key: 'printers', label: 'Impressoras', about: 'Impressoras por praça', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
  { key: 'config', label: 'Ajustes', about: 'Meio a meio, som, fila offline', roles: ['OWNER', 'MANAGER', 'CASHIER'] },
];

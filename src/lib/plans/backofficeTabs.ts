/** Abas da Retaguarda que dependem do plano da loja (o perfil e a permissão são conferidos em BackOffice.tsx). */
import { useMemo } from 'react';
import { hasModule, isDemoStore, useTcheStore } from '../../store/useTcheStore';
import { toCents } from '../money';
import { nfceStatusByPlan } from '../sync/nfceEmission';
import { isModuleId, MODULE_IDS, PLANS, modulesOfPlan, storeModules, type ModuleId, type PlanOffer } from './modules';

export type BackOfficeTab =
  | 'owner' | 'financeiro' | 'annual' | 'fees' | 'entrega' | 'dash' | 'recon' | 'refunds' | 'waiters' | 'audit' | 'chopp' | 'crm' | 'nfce'
  | 'purchases' | 'menu' | 'tables' | 'staff' | 'store' | 'point' | 'stone' | 'cloud' | 'printers' | 'config' | 'plans';

type StoreState = ReturnType<typeof useTcheStore.getState>;

/** A aba existe quando o plano tem ao menos um destes módulos. Aba fora desta lista faz parte de todos os planos. */
const TAB_MODULES: Partial<Record<BackOfficeTab, ReadonlyArray<ModuleId>>> = {
  owner: ['painel_dono'],
  fees: ['taxas_recebiveis'],
  financeiro: ['financeiro'],
  annual: ['fechamento_anual'],
  entrega: ['entrega_propria'],
  recon: ['conciliacao'],
  waiters: ['taxa_servico'],
  audit: ['antifraude'],
  chopp: ['chopp'],
  crm: ['cashback', 'cliente_sumido'],
  nfce: ['nfce'],
  purchases: ['compras_estoque'],
  point: ['tef'],
  stone: ['tef'],
  printers: ['impressoras'],
};

export function tabInPlan(s: StoreState, tab: BackOfficeTab): boolean {
  if (tab === 'plans') return offersFor(s).length > 0;
  // Estorno nunca trava: sem a Conciliação no plano, quem já vendeu na maquininha Point ainda devolve por aqui.
  if (tab === 'refunds') return !isDemoStore(s) && !hasModule(s, 'conciliacao') && s.payments.some((p) => p.acquirer === 'MERCADO_PAGO');
  const modules = TAB_MODULES[tab];
  if (!modules || modules.some((m) => hasModule(s, m))) return true;
  // Venda feita com nota continua à mão (consultar, reimprimir, cancelar), mesmo depois da troca de plano.
  return tab === 'nfce' && !isDemoStore(s) && s.orders.some((o) => o.status === 'CLOSED' && toCents(o.total_amount) > 0 && nfceStatusByPlan(s, o) !== 'DISPENSADA');
}

const ALL_TABS: ReadonlyArray<BackOfficeTab> = [
  'owner', 'fees', 'financeiro', 'annual', 'entrega', 'dash', 'recon', 'refunds', 'waiters', 'audit', 'chopp', 'crm', 'nfce', 'purchases',
  'menu', 'tables', 'staff', 'store', 'point', 'stone', 'cloud', 'printers', 'config', 'plans',
];

/** Abas liberadas pelo plano, sem olhar o perfil. Texto, e não lista: a tela só redesenha quando as abas mudam de verdade. */
export function usePlanTabs(): ReadonlySet<BackOfficeTab> {
  const tabs = useTcheStore((s) => ALL_TABS.filter((t) => tabInPlan(s, t)).join(','));
  return useMemo(() => new Set(tabs.split(',') as BackOfficeTab[]), [tabs]);
}

/** Módulos que existem e o plano da loja não tem. Plano desconhecido (tudo liberado): nenhum. */
export function missingModules(s: StoreState): ModuleId[] {
  const mine = storeModules(s, isDemoStore(s));
  return mine === null ? [] : MODULE_IDS.filter((m) => !mine.includes(m));
}

/** O que cada outro plano acrescenta à loja, do menor para o maior; cada função aparece uma vez, no primeiro plano que a tem. */
export function offersFor(s: StoreState): Array<{ plan: PlanOffer; adds: ModuleId[] }> {
  const demo = isDemoStore(s);
  const plans: PlanOffer[] = demo ? PLANS.map((p) => ({ ...p, modules: [...modulesOfPlan(p.id)] })) : s.storePlan?.plans ?? [];
  const left = new Set(missingModules(s));
  return [...plans]
    .sort((a, b) => a.modules.length - b.modules.length)
    .map((plan) => {
      // Função nova no banco que este aplicativo ainda não conhece fica de fora (não há nome para mostrar).
      const adds = plan.modules.filter(isModuleId).filter((m) => left.has(m));
      adds.forEach((m) => left.delete(m));
      return { plan, adds };
    })
    .filter((o) => o.adds.length > 0);
}

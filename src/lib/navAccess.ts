/**
 * Quem vê cada botão do menu principal (rodapé no celular, topo no tablet). App.tsx usa esta
 * tabela e a Central de Ajuda mostra a mesma tabela, para a ajuda não ficar diferente do app.
 * A Retaguarda não entra aqui: ela aparece para quem tem ao menos uma aba liberada (BackOffice.tsx).
 * Além do perfil, o botão depende do plano da loja (`modules`; ver navKeysOf em src/lib/plans/usePlan.ts).
 */
import type { UserRole } from '../types';
import type { ModuleId } from './plans/modules';

export type NavKey = 'map' | 'kds' | 'soldout' | 'caixa' | 'pickup' | 'ficha' | 'chopp' | 'qr' | 'delivery' | 'board' | 'backoffice';

export interface NavItem {
  key: NavKey;
  label: string;
  roles: ReadonlyArray<UserRole>;
  /** Aparece quando o plano tem ao menos um destes módulos. Sem isto: faz parte de todos os planos. */
  modules?: ReadonlyArray<ModuleId>;
  /** Só aparece quando o plano NÃO tem este módulo (fica no lugar da tela dele). */
  without?: ModuleId;
}

export const NAV_ACCESS: ReadonlyArray<NavItem> = [
  { key: 'map', label: 'Mesas', roles: ['WAITER', 'MANAGER', 'OWNER', 'CASHIER'] },
  { key: 'kds', label: 'KDS', roles: ['KITCHEN', 'MANAGER', 'OWNER'], modules: ['kds'] },
  // Sem a tela da cozinha no plano, a cozinha ainda marca o que acabou.
  { key: 'soldout', label: 'Esgotados', roles: ['KITCHEN'], without: 'kds' },
  { key: 'caixa', label: 'Caixa', roles: ['CASHIER', 'MANAGER', 'OWNER'] },
  { key: 'pickup', label: 'PDV / Caixa', roles: ['CASHIER', 'MANAGER', 'OWNER'], modules: ['pdv_senha'] },
  { key: 'ficha', label: 'Ficha Rápida', roles: ['WAITER', 'CASHIER', 'MANAGER', 'OWNER'], modules: ['ficha_rapida'] },
  { key: 'chopp', label: 'Chopp', roles: ['KITCHEN', 'CASHIER', 'MANAGER', 'OWNER'], modules: ['chopp'] },
  { key: 'qr', label: 'QR Cliente', roles: ['WAITER', 'MANAGER', 'OWNER', 'CASHIER'], modules: ['qr_mesa'] },
  { key: 'delivery', label: 'Delivery', roles: ['MANAGER', 'OWNER', 'CASHIER'], modules: ['entrega_propria', 'delivery_apps'] },
  { key: 'board', label: 'Painel TV', roles: ['MANAGER', 'OWNER', 'CASHIER', 'KITCHEN'], modules: ['painel_senhas'] },
  // Retaguarda: aparece para quem tem ao menos uma aba liberada (perfil ou permissão).
  { key: 'backoffice', label: 'Retaguarda', roles: [] },
];

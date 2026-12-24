/** O plano da loja nas telas (as regras estão em modules.ts e hasModule, no store). */
import { useMemo } from 'react';
import { hasModule, useTcheStore } from '../../store/useTcheStore';
import { useDeliveryOrders } from '../deliveryDemo';
import { NAV_ACCESS, type NavKey } from '../navAccess';
import { waitingPickupOrders } from '../pdvEspera';
import type { ModuleId } from './modules';

export function useModule(id: ModuleId): boolean {
  return useTcheStore((s) => hasModule(s, id));
}

type StoreState = ReturnType<typeof useTcheStore.getState>;

/** Ficha paga e não retirada segura a tela Ficha Rápida por este tempo depois da troca de plano. */
export const OPEN_TICKET_MS = 24 * 60 * 60 * 1000;

/** Ficha Rápida: venda esperando pagamento ou ficha paga ainda não retirada (últimas 24 h). */
export function hasOpenTickets(s: Pick<StoreState, 'tables' | 'orders' | 'eventTickets'>, now = Date.now()): boolean {
  const counter = new Set(s.tables.filter((t) => t.kind === 'COUNTER').map((t) => t.id));
  return (
    s.orders.some((o) => counter.has(o.table_id) && o.status === 'PAYING') ||
    s.eventTickets.some((t) => !t.redeemed && !t.voided_at && now - Date.parse(t.created_at) < OPEN_TICKET_MS)
  );
}

/** Entrega própria ainda na rua ou na cozinha, ou dinheiro que o entregador ainda não acertou. */
export function hasOpenOwnDeliveries(s: Pick<StoreState, 'ownDeliveries'>): boolean {
  return s.ownDeliveries.some((d) => d.status === 'PREPARING' || d.status === 'READY' || d.status === 'OUT' || (d.status === 'DELIVERED' && d.pay_on_delivery && !d.settlement_id));
}

/** Pedido de aplicativo que ainda não terminou. */
export function useOpenAppOrders(): boolean {
  return useDeliveryOrders((d) => d.orders.some((r) => r.order.status !== 'concluded' && r.order.status !== 'cancelled'));
}

/** Trocou de plano com serviço aberto: a tela da função que saiu continua até terminar (nada fica preso). */
function hasOpenWork(s: StoreState, key: NavKey, appOrders: boolean): boolean {
  if (key === 'ficha') return hasOpenTickets(s);
  if (key === 'pickup') return waitingPickupOrders(s.tables, s.orders, s.ownDeliveries).length > 0;
  if (key === 'delivery') return appOrders || hasOpenOwnDeliveries(s);
  return false;
}

/** Botões do menu que o plano da loja libera (o perfil de quem entrou é conferido à parte, em App.tsx). */
export function navKeysOf(s: StoreState, appOrders = false): NavKey[] {
  return NAV_ACCESS.filter((n) => {
    if (n.without) return !hasModule(s, n.without);
    return !n.modules || n.modules.some((m) => hasModule(s, m)) || hasOpenWork(s, n.key, appOrders);
  }).map((n) => n.key);
}

export function useNavKeys(): ReadonlySet<NavKey> {
  const appOrders = useOpenAppOrders();
  // Texto, e não lista: a tela só redesenha quando os botões mudam de verdade.
  const keys = useTcheStore((s) => navKeysOf(s, appOrders).join(','));
  return useMemo(() => new Set(keys.split(',') as NavKey[]), [keys]);
}

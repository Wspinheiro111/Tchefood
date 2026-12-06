import type { DiningTable, FulfillmentType, Order, OwnDelivery } from '../types';
import { kioskTableIds } from './kiosk';

/**
 * Senhas do caixa que estão em espera: criadas, ainda sem pagamento (PAYING). É a mesma lista da fila
 * "Senhas aguardando pagamento": a mais nova primeiro. Entrega paga na entrega recebe no acerto do
 * entregador, não no caixa, então não entra. A senha continua na fila mesmo depois da meia-noite: é a única
 * entrada para cobrar ou cancelar.
 */
export function waitingPickupOrders(
  tables: readonly DiningTable[],
  orders: readonly Order[],
  ownDeliveries: readonly Pick<OwnDelivery, 'order_id' | 'pay_on_delivery'>[],
): Order[] {
  const payOnDelivery = new Set(ownDeliveries.filter((d) => d.pay_on_delivery).map((d) => d.order_id));
  const ids = kioskTableIds(tables);
  return orders
    .filter((o) => ids.has(o.table_id) && o.pickup_number !== null && o.status === 'PAYING' && !payOnDelivery.has(o.id))
    .sort((a, b) => (a.opened_at < b.opened_at ? 1 : -1));
}

/** Quantas senhas em espera há em cada modo de atendimento (sem modo gravado conta como "para levar"). */
export function waitingByMode(waiting: readonly Order[]): Record<FulfillmentType, number> {
  const out: Record<FulfillmentType, number> = { TAKEOUT: 0, DINE_IN: 0, DELIVERY: 0 };
  for (const o of waiting) out[o.fulfillment_type ?? 'TAKEOUT'] += 1;
  return out;
}

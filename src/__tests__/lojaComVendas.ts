/**
 * Loja de verdade com o dia em andamento, montada só com as ações do app, e a conferência dela peça por peça. Serve aos
 * testes de perda de dados: um evento de mentira na fila não prova que a venda, o caixa e o histórico voltaram
 * (GPT, rodada 2 do PR #92, P2-92-R2-04).
 */
import { expect } from 'vitest';
import type { useTcheStore } from '../store/useTcheStore';
import type { ActionResult } from '../types';

type Store = typeof useTcheStore;
type State = ReturnType<Store['getState']>;
const OWNER_PIN = '4826';

/** O que a conferência espera; `more` são as vendas feitas depois do dia montado. */
export interface Day {
  tenantId: string;
  xisId: string;
  sodaId: string;
  sessionId: string;
  closedId: string;
  openId: string;
  supplyId: string;
  withdrawalId: string;
  refusedEventId: string;
  pendingEventIds: string[];
  more: string[];
}

function done<T>(r: ActionResult<T>): T {
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

/** Abre a conta do cartão, lança, manda para a cozinha e começa a cobrança. */
function sell(S: Store, card: number, lines: Array<[productId: string, quantity: number]>): string {
  const st = () => S.getState();
  const id = done(st().openCard(card)).id;
  for (const [productId, quantity] of lines) {
    const p = st().products.find((x) => x.id === productId)!;
    done(st().addToTray({
      order_id: id, product_id: p.id, half_product_ids: [], quantity, unit_price: p.price, modifiers: [], modifiers_unit_price: 0,
      meat_doneness: null, quick_tags: [], free_notes: '', sector: p.sector,
    }));
  }
  done(st().dispatchTray(id));
  done(st().startCheckout(id));
  return id;
}
const pay = (S: Store, orderId: string, amount: number, key: string) => done(S.getState().registerPayment({
  orderId, amount, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null,
  nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: key, item_ids: [],
}));

/** Mais uma venda inteira (R$ 35,75 em dinheiro) na loja do dia. Entra com o PIN, porque reabrir o app encerra a sessão. */
export function sellOneMore(S: Store, day: Day): Day {
  done(S.getState().login(OWNER_PIN));
  const id = sell(S, 1, [[day.xisId, 1]]);
  pay(S, id, 35.75, `chave-${id}`);
  return { ...day, more: [...day.more, id], pendingEventIds: S.getState().outbox.map((e) => e.id) };
}

/**
 * Loja criada no aparelho, dois produtos, caixa aberto com R$ 150,00, uma conta fechada (R$ 80,30), outra em cobrança com
 * parte paga (R$ 10,00 de R$ 35,75), suprimento de R$ 50,00 recusado pela nuvem e sangria de R$ 30,00 com PIN.
 */
export function sellForADay(S: Store): Day {
  const st = () => S.getState();
  S.setState({ orders: [] }); // as contas abertas da demonstração não deixam iniciar a loja
  done(st().login('8888'));
  done(st().startNewStore(
    { tenant: { name: 'Bar de Verdade', legal_name: 'Bar de Verdade Ltda', cnpj: '11.222.333/0001-81', state_registration: null, city: 'Pelotas', state: 'RS', default_service_fee_pct: 10 }, owner_name: 'Zé', owner_pin: OWNER_PIN },
    { managerPin: '8888', reason: 'Loja nova neste aparelho' },
  ));
  done(st().login(OWNER_PIN));
  const category = done(st().saveCategory({ name: 'Lanches', sort_order: 1, icon_name: null, active: true }));
  const product = (code: string, name: string, price: number) => done(st().saveProduct({
    category_id: category.id, code, name, description: null, price, sector: 'KITCHEN', active: true, available: true, unit: 'UN',
    allows_half_and_half: false, requires_meat_doneness: false, ncm: '21069090', cfop: '5102', csosn_cst: '102',
  }));
  const xis = product('10', 'Xis salada', 32.5);
  const soda = product('20', 'Refrigerante', 8);
  done(st().createCards(1, 2));
  const session = done(st().openCashSession(150));

  const closedId = sell(S, 1, [[xis.id, 2], [soda.id, 1]]);
  pay(S, closedId, 80.3, 'chave-conta-fechada');
  const openId = sell(S, 2, [[xis.id, 1]]);
  pay(S, openId, 10, 'chave-conta-aberta');
  const supply = done(st().addCashSupply(50, 'Troco do banco'));
  const withdrawal = done(st().addCashWithdrawal(30, { managerPin: OWNER_PIN, reason: 'Pagamento do gás' }));
  const refused = st().outbox.find((e) => e.table === 'cash_movements' && e.row_id === supply.id)!;
  st().rejectSyncEvents([{ eventId: refused.id, status: 409, message: 'recusado pela nuvem' }]);
  return { tenantId: st().tenant.id, xisId: xis.id, sodaId: soda.id, sessionId: session.id, closedId, openId, supplyId: supply.id, withdrawalId: withdrawal.id, refusedEventId: refused.id, pendingEventIds: st().outbox.map((e) => e.id), more: [] };
}

/** Cada peça do dia: ids, valores, vínculos e totais. */
export function expectWholeDay(s: State, day: Day) {
  expect(s.tenant).toMatchObject({ id: day.tenantId, name: 'Bar de Verdade' });
  const of = <T extends { order_id: string | null }>(rows: T[], orderId: string) => rows.filter((r) => r.order_id === orderId);

  // Venda fechada, com os itens e o pagamento dela.
  const closed = s.orders.find((o) => o.id === day.closedId)!;
  expect(closed).toMatchObject({ tenant_id: day.tenantId, status: 'CLOSED', subtotal_items: 73, service_fee_amount: 7.3, total_amount: 80.3, paid_amount: 80.3, remaining_balance: 0 });
  expect(closed.closed_at).toBeTruthy();
  expect(of(s.orderItems, day.closedId).map((i) => [i.product_id, i.quantity, i.unit_price]).sort()).toEqual([[day.xisId, 2, 32.5], [day.sodaId, 1, 8]].sort());
  // Conta ainda aberta, com parte paga.
  expect(s.orders.find((o) => o.id === day.openId)).toMatchObject({ tenant_id: day.tenantId, status: 'PAYING', subtotal_items: 32.5, service_fee_amount: 3.25, total_amount: 35.75, paid_amount: 10, remaining_balance: 25.75 });
  expect(of(s.orderItems, day.openId).map((i) => [i.product_id, i.quantity, i.unit_price])).toEqual([[day.xisId, 1, 32.5]]);
  // Vendas feitas depois.
  for (const id of day.more) expect(s.orders.find((o) => o.id === id)).toMatchObject({ tenant_id: day.tenantId, status: 'CLOSED', total_amount: 35.75, paid_amount: 35.75, remaining_balance: 0 });
  expect(s.orders).toHaveLength(2 + day.more.length);
  // Pagamentos aprovados, cada um na sua conta.
  expect(s.payments.map((p) => [p.order_id, p.idempotency_key, p.amount, p.method, p.status]).sort()).toEqual([
    [day.closedId, 'chave-conta-fechada', 80.3, 'CASH', 'APPROVED'],
    [day.openId, 'chave-conta-aberta', 10, 'CASH', 'APPROVED'],
    ...day.more.map((id) => [id, `chave-${id}`, 35.75, 'CASH', 'APPROVED']),
  ].sort());
  // Caixa aberto e o dinheiro que entrou e saiu dele.
  expect(s.cashSessions).toHaveLength(1);
  expect(s.cashSessions[0]).toMatchObject({ id: day.sessionId, tenant_id: day.tenantId, status: 'OPEN', opening_float: 150, closed_at: null });
  expect(s.cashMovements.map((m) => [m.id, m.session_id, m.type, m.amount])).toEqual([
    [day.supplyId, day.sessionId, 'SUPPLY', 50],
    [day.withdrawalId, day.sessionId, 'WITHDRAWAL', 30],
  ]);
  // Fila da nuvem inteira e na ordem, com a venda e os pagamentos nela, e o evento recusado guardado à parte.
  expect(s.outbox.map((e) => e.id)).toEqual(day.pendingEventIds);
  for (const id of [day.closedId, day.openId, ...day.more]) expect(s.outbox.some((e) => e.table === 'orders' && e.row_id === id)).toBe(true);
  for (const p of s.payments) expect(s.outbox.some((e) => e.table === 'payments' && e.row_id === p.id)).toBe(true);
  expect(s.syncRejected.map((r) => [r.event.id, r.event.row_id, r.status, r.message])).toEqual([[day.refusedEventId, day.supplyId, 409, 'recusado pela nuvem']]);
  // Histórico: a autorização da sangria aponta para o movimento e o caixa.
  expect(s.auditLogs.find((l) => l.action_type === 'CASH_WITHDRAWAL')).toMatchObject({ tenant_id: day.tenantId, amount_impact: -30, reason: 'Pagamento do gás', metadata: { movement_id: day.withdrawalId, session_id: day.sessionId } });
}

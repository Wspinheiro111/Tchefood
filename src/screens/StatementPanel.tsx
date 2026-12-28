import { useMemo, useState } from 'react';
import { Ban, BadgePercent, CheckCheck, CreditCard, HandPlatter, Lock, Printer, QrCode as QrIcon, Receipt, RotateCcw } from 'lucide-react';
import { useTcheStore } from '../store/useTcheStore';
import type { ItemStatus, OrderItem } from '../types';
import { formatBRL, formatQty, round2 } from '../lib/money';
import { MONEY_NOT_UNDERSTOOD, parseOptionalMoney } from '../lib/moneyInput';
import { conferenceLines } from '../lib/receipts';
import { printDocument, useTerminalBus } from '../lib/payments/drivers';
import { ManagerAuthSheet } from '../components/ManagerAuthSheet';
import { Badge, Btn, Sheet, Stepper, toast } from '../components/ui';
import { SECTOR_LABEL } from './OrderScreen';
import { NfceViewer } from './NfceViewer';
import { BrandLogo } from '../components/Brand';
import { useModule } from '../lib/plans/usePlan';

export const ITEM_STATUS_STYLE: Record<ItemStatus, { label: string; cls: string }> = {
  PENDING: { label: 'Na fila', cls: 'bg-neutral-500 text-white' },
  PREPARING: { label: 'Preparando', cls: 'bg-ouro text-slate-950' },
  READY: { label: 'Pronto', cls: 'bg-stone text-white' },
  DELIVERED: { label: 'Entregue', cls: 'bg-slate-100 text-slate-700' },
  CANCELED: { label: 'Cancelado', cls: 'bg-brasa/30 text-rose-700 line-through' },
};

type Pending =
  | { kind: 'cancel'; item: OrderItem }
  | { kind: 'fee' }
  | { kind: 'discount'; amount: number }
  | null;

export function StatementPanel({ orderId, onCheckout }: { orderId: string; onCheckout: () => void }) {
  const s = useTcheStore();
  const order = s.orders.find((o) => o.id === orderId)!;
  const table = s.tables.find((t) => t.id === order.table_id)!;
  const items = useMemo(() => s.orderItems.filter((i) => i.order_id === orderId).sort((a, b) => a.created_at.localeCompare(b.created_at)), [s.orderItems, orderId]);
  const payments = s.payments.filter((p) => p.order_id === orderId);
  const [pending, setPending] = useState<Pending>(null);
  const [discountOpen, setDiscountOpen] = useState(false);
  const [nfceOpen, setNfceOpen] = useState(false);
  const closed = order.status === 'CLOSED';
  // Sem a tela da cozinha no plano, quem marca "Pronto" é o salão, aqui na comanda.
  const hasKds = useModule('kds');
  const hasNfce = useModule('nfce') || Boolean(order.nfce_key);
  const markReady = (itemId: string) => { const r = s.setItemsStage([itemId], 'READY'); if (!r.ok) toast.error(r.error); };
  const canMarkReady = (it: OrderItem) => !hasKds && (it.status === 'PENDING' || it.status === 'PREPARING');

  const productOf = (id: string) => s.products.find((p) => p.id === id);
  const staffName = (id: string) => s.staff.find((u) => u.id === id)?.name ?? '?';

  const printConference = () => {
    const waiter = s.staff.find((u) => u.id === order.opened_by_user_id) ?? null;
    const lines = conferenceLines({ tenant: s.tenant, table, order, items: s.orderItems, products: s.products, waiter });
    try {
      const via = printDocument({ title: `Conferência ${table.label}`, lines, chassis: useTerminalBus.getState().chassis });
      if (via === 'NATIVE') toast.success('Conferência enviada para a bobina.');
      if (via === 'REQUESTED') toast.alert('Conferência enviada ao app de impressão da Stone, sem confirmação de papel. Confira se saiu; se não saiu, toque em imprimir de novo.');
    } catch (e) {
      toast.error(`Conferência não impressa: ${e instanceof Error ? e.message : 'falha na impressora'}`);
    }
  };

  return (
    <div className="flex-1 px-3 pb-10 pt-3">
      <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-surface px-3 py-2">
        <BrandLogo className="h-10 w-auto" />
        <div className="text-right text-sm leading-tight">
          <div className="font-black">Extrato da conta</div>
          <div className="text-slate-500">{table.label}</div>
        </div>
      </div>
      {closed && (
        <div className="mb-3 rounded-xl border border-stone bg-stone/10 p-3">
          {hasNfce ? (
            <>
              <div className="font-bold text-verde">Conta encerrada · NFC-e {order.nfce_status}</div>
              <div className="mb-2 break-all font-mono text-xs text-slate-700">{order.nfce_key}</div>
              <Btn variant="success" onClick={() => setNfceOpen(true)}><Receipt className="h-5 w-5" /> Ver NFC-e / DANFE</Btn>
            </>
          ) : (
            <div className="font-bold text-verde">Conta encerrada</div>
          )}
        </div>
      )}

      <ul className="mb-4 space-y-2">
        {items.filter((it) => it.combo_parent_item_id == null).map((it) => {
          const p = productOf(it.product_id);
          const st = ITEM_STATUS_STYLE[it.status];
          const canceled = it.status === 'CANCELED';
          // Combo: a linha leva o preço; os itens dele (sem valor) aparecem embaixo, cada um na praça dele.
          const parts = items.filter((c) => c.combo_parent_item_id === it.id);
          const isCombo = parts.length > 0;
          return (
            <li key={it.id} className={`rounded-xl border p-3 ${canceled ? 'border-brasa/40 bg-brasa/5' : 'border-slate-200 bg-surface'}`}>
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className={`font-semibold ${canceled ? 'line-through opacity-60' : ''}`}>
                    {formatQty(it.quantity, p?.unit)} {p?.name}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {isCombo ? (
                      <Badge className="bg-ouro text-slate-950">Combo</Badge>
                    ) : (
                      <>
                        <Badge className={st.cls}>{st.label}</Badge>
                        <Badge className="bg-slate-200 text-slate-800">{SECTOR_LABEL[it.sector]}</Badge>
                      </>
                    )}
                    {it.meat_doneness && <Badge className="bg-rose-800 text-white">{it.meat_doneness}</Badge>}
                    {it.origin === 'QRCODE_TABLE' && <Badge className="bg-sky-600 text-white"><QrIcon className="h-3 w-3" /> QR Code</Badge>}
                    {it.is_paid && <Badge className="bg-stone text-white">Pago</Badge>}
                  </div>
                  {it.notes && <div className="mt-1 text-xs text-sky-600">{it.notes}</div>}
                  {isCombo && (
                    <ul className="mt-2 space-y-1 border-l-2 border-slate-300 pl-2">
                      {parts.map((c) => {
                        const cp = productOf(c.product_id);
                        const cst = ITEM_STATUS_STYLE[c.status];
                        return (
                          <li key={c.id} className="flex flex-wrap items-center gap-1 text-sm">
                            <span className={c.status === 'CANCELED' ? 'line-through opacity-60' : ''}>{formatQty(c.quantity, cp?.unit)} {cp?.name}</span>
                            <Badge className={cst.cls}>{cst.label}</Badge>
                            <Badge className="bg-slate-200 text-slate-800">{SECTOR_LABEL[c.sector]}</Badge>
                            {c.meat_doneness && <Badge className="bg-rose-800 text-white">{c.meat_doneness}</Badge>}
                            {!closed && canMarkReady(c) && (
                              <button onClick={() => markReady(c.id)} className="inline-flex min-h-touch items-center gap-1 rounded-lg border border-stone px-2 text-xs font-bold text-verde">
                                <CheckCheck className="h-3 w-3" /> Pronto
                              </button>
                            )}
                            {!closed && c.status === 'READY' && (
                              <button onClick={() => { const r = s.markItemDelivered(c.id); if (!r.ok) toast.error(r.error); }} className="inline-flex min-h-touch items-center gap-1 rounded-lg bg-stone px-2 text-xs font-bold text-white">
                                <HandPlatter className="h-3 w-3" /> Entregar
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <div className="mt-1 text-xs text-slate-500">
                    {new Date(it.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} · {staffName(it.waiter_id)}
                  </div>
                  {canceled && <div className="mt-1 text-xs text-rose-600">Cancelado por {staffName(it.canceled_by_user_id ?? '')}: {it.cancel_reason}</div>}
                </div>
                <div className="text-right">
                  <div className={`font-bold tabular-nums ${canceled ? 'line-through opacity-50' : ''}`}>{formatBRL(it.total_item_price)}</div>
                  {!closed && !canceled && (
                    <div className="mt-2 flex flex-col items-end gap-1">
                      {!isCombo && canMarkReady(it) && (
                        <button onClick={() => markReady(it.id)} className="inline-flex min-h-touch items-center gap-1 rounded-lg border border-stone px-3 text-sm font-bold text-verde">
                          <CheckCheck className="h-4 w-4" /> Pronto
                        </button>
                      )}
                      {it.status === 'READY' && (
                        <button onClick={() => { const r = s.markItemDelivered(it.id); if (!r.ok) toast.error(r.error); }} className="inline-flex min-h-touch items-center gap-1 rounded-lg bg-stone px-3 text-sm font-bold text-white">
                          <HandPlatter className="h-4 w-4" /> Entregar
                        </button>
                      )}
                      {!it.is_paid && (
                        <button onClick={() => setPending({ kind: 'cancel', item: it })} className="inline-flex min-h-touch items-center gap-1 rounded-lg border border-brasa px-3 text-sm font-bold text-rose-600">
                          <Lock className="h-4 w-4" /> Cancelar
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </li>
          );
        })}
        {items.length === 0 && <li className="py-6 text-center text-slate-500">Nenhum item lançado ainda.</li>}
      </ul>

      <div className="mb-4 rounded-2xl border border-slate-200 bg-surface p-4">
        <Row label="Subtotal dos itens" value={formatBRL(order.subtotal_items)} />
        <div className="flex items-center justify-between py-1">
          <span className={order.charge_service_fee ? '' : 'text-slate-500 line-through'}>Taxa de serviço {order.service_fee_pct}%</span>
          <span className="flex items-center gap-2">
            <span className="tabular-nums">{formatBRL(order.service_fee_amount)}</span>
            {!closed &&
              (order.charge_service_fee ? (
                <button onClick={() => setPending({ kind: 'fee' })} className="inline-flex min-h-touch items-center gap-1 rounded-lg border border-brasa px-2 text-xs font-bold text-rose-600">
                  <Lock className="h-3 w-3" /> Remover
                </button>
              ) : (
                <button
                  onClick={() => { const r = s.restoreServiceFee(orderId); if (!r.ok) toast.error(r.error); else toast.success('Taxa de serviço reativada.'); }}
                  className="inline-flex min-h-touch items-center gap-1 rounded-lg bg-slate-200 px-2 text-xs font-bold"
                >
                  <RotateCcw className="h-3 w-3" /> Reativar
                </button>
              ))}
          </span>
        </div>
        <div className="flex items-center justify-between py-1">
          <span>Desconto</span>
          <span className="flex items-center gap-2">
            <span className="tabular-nums text-rose-600">{order.discount_amount > 0 ? `− ${formatBRL(order.discount_amount)}` : formatBRL(0)}</span>
            {!closed && (
              <button onClick={() => setDiscountOpen(true)} className="inline-flex min-h-touch items-center gap-1 rounded-lg border border-brasa px-2 text-xs font-bold text-rose-600">
                <BadgePercent className="h-3 w-3" /> Aplicar
              </button>
            )}
          </span>
        </div>
        <div className="my-2 border-t border-slate-200" />
        <Row label={<span className="text-lg font-bold">Total da mesa</span>} value={<span className="text-2xl font-black text-brasa">{formatBRL(order.total_amount)}</span>} />
        {order.paid_amount > 0 && (
          <>
            <Row label="Já pago" value={<span className="text-verde">{formatBRL(order.paid_amount)}</span>} />
            <Row label={<span className="font-bold">Saldo restante</span>} value={<span className="text-xl font-black">{formatBRL(order.remaining_balance)}</span>} />
          </>
        )}
        {!closed && (
          <div className="mt-3 flex items-center justify-between rounded-xl bg-base p-2">
            <span className="text-sm">Pessoas na mesa · {formatBRL(order.customer_count ? round2(order.remaining_balance / order.customer_count) : 0)} cada</span>
            <Stepper value={order.customer_count} onChange={(n) => s.updateCustomerCount(orderId, n)} />
          </div>
        )}
      </div>

      {payments.length > 0 && (
        <div className="mb-4 rounded-2xl border border-slate-200 bg-surface p-4">
          <h3 className="mb-2 font-bold">Pagamentos</h3>
          {payments.map((p) => (
            <div key={p.id} className="flex items-center justify-between border-b border-slate-200 py-1 text-sm last:border-0">
              <span>
                <Badge className={p.status === 'APPROVED' ? 'bg-stone text-white' : 'bg-brasa text-white'}>{p.status === 'APPROVED' ? 'Aprovado' : 'Recusado'}</Badge>{' '}
                {p.method} · {p.acquirer === 'EXTERNAL' ? 'Maquininha separada' : p.acquirer} {p.card_brand ?? ''} {p.authorization_code ? `· ${p.acquirer === 'EXTERNAL' && p.method === 'PIX' ? 'ID' : 'cAut'} ${p.authorization_code}` : ''}
              </span>
              <span className="tabular-nums">{formatBRL(p.amount)}</span>
            </div>
          ))}
        </div>
      )}

      {!closed && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Btn variant="secondary" size="lg" onClick={printConference}><Printer className="h-5 w-5" /> Imprimir conferência</Btn>
          {table.status === 'WAITING_BILL' ? (
            <Btn variant="secondary" size="lg" onClick={() => s.resumeService(orderId)}><CheckCheck className="h-5 w-5" /> Voltar a atender</Btn>
          ) : (
            <Btn variant="gold" size="lg" disabled={table.status !== 'OCCUPIED'} onClick={() => { const r = s.requestBill(orderId); if (!r.ok) toast.error(r.error); else toast.success('Mesa marcada como "Pediu a conta".'); }}>
              <Receipt className="h-5 w-5" /> Pedir a conta
            </Btn>
          )}
          {order.remaining_balance <= 0 && order.paid_amount <= 0 ? (
            <Btn variant="success" size="lg" onClick={() => { const r = s.closeZeroOrder(orderId); if (!r.ok) toast.error(r.error); else toast.success(`Conta zerada encerrada. ${table.label} liberada.`); }}><CheckCheck className="h-5 w-5" /> Encerrar conta zerada</Btn>
          ) : (
            <Btn variant="success" size="lg" disabled={order.remaining_balance <= 0} onClick={onCheckout}><CreditCard className="h-5 w-5" /> Fechar / Cobrar</Btn>
          )}
        </div>
      )}

      {pending?.kind === 'cancel' && (
        <ManagerAuthSheet
          open
          onClose={() => setPending(null)}
          title="Cancelar item enviado"
          confirmLabel="Autorizar cancelamento"
          summary={
            <>
              <div className="font-bold">{pending.item.quantity}x {productOf(pending.item.product_id)?.name}</div>
              <div>Status atual: {ITEM_STATUS_STYLE[pending.item.status].label} · {SECTOR_LABEL[pending.item.sector]}</div>
              <div>Valor: {formatBRL(pending.item.total_item_price)} (+ taxa proporcional)</div>
              <div className="mt-1 text-xs text-rose-700">O item NÃO será excluído: fica como CANCELADO com registro imutável em audit_logs.</div>
            </>
          }
          onSubmit={(pin, reason) => s.cancelOrderItem(pending.item.id, { managerPin: pin, reason })}
          onSuccess={() => toast.success('Item cancelado.')}
        />
      )}
      {pending?.kind === 'fee' && (
        <ManagerAuthSheet
          open
          onClose={() => setPending(null)}
          title="Remover taxa de serviço"
          confirmLabel="Autorizar remoção dos 10%"
          summary={<div>Remover {order.service_fee_pct}% ({formatBRL(order.service_fee_amount)}) da {table.label}.</div>}
          onSubmit={(pin, reason) => s.removeServiceFee(orderId, { managerPin: pin, reason })}
          onSuccess={() => toast.success('Taxa de serviço removida.')}
        />
      )}
      {pending?.kind === 'discount' && (
        <ManagerAuthSheet
          open
          onClose={() => setPending(null)}
          title="Aplicar desconto"
          confirmLabel={`Autorizar desconto de ${formatBRL(pending.amount)}`}
          summary={<div>Desconto de {formatBRL(pending.amount)} na {table.label} (total atual {formatBRL(order.total_amount)}).</div>}
          onSubmit={(pin, reason) => s.applyDiscount(orderId, pending.amount, { managerPin: pin, reason })}
          onSuccess={() => toast.success('Desconto aplicado.')}
        />
      )}
      <DiscountSheet
        open={discountOpen}
        gross={round2(order.subtotal_items + order.service_fee_amount)}
        onClose={() => setDiscountOpen(false)}
        onNext={(amount) => { setDiscountOpen(false); setPending({ kind: 'discount', amount }); }}
      />
      {nfceOpen && <NfceViewer orderId={orderId} onClose={() => setNfceOpen(false)} />}
    </div>
  );
}

function Row({ label, value }: { label: React.ReactNode; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between py-1">
      <span>{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}

function DiscountSheet({ open, gross, onClose, onNext }: { open: boolean; gross: number; onClose: () => void; onNext: (amount: number) => void }) {
  const [raw, setRaw] = useState('');
  const value = parseOptionalMoney(raw);
  return (
    <Sheet open={open} onClose={onClose} title="Valor do desconto" footer={<Btn block size="lg" disabled={!(value > 0) || value > gross} onClick={() => { onNext(round2(value)); setRaw(''); }}><Ban className="h-5 w-5" /> Continuar para PIN do gerente</Btn>}>
      <p className="mb-2 text-sm text-slate-500">Conta bruta (itens + taxa): {formatBRL(gross)}</p>
      <input
        inputMode="decimal"
        value={raw}
        onChange={(e) => setRaw(e.target.value.replace(/[^\d.,]/g, ''))}
        placeholder="0,00"
        className="mb-3 min-h-touch-lg w-full rounded-xl border border-slate-300 bg-base px-3 text-2xl font-bold outline-none focus:border-ouro"
      />
      {Number.isNaN(value) && <p className="mb-3 text-sm text-rose-600">{MONEY_NOT_UNDERSTOOD}</p>}
      <div className="flex flex-wrap gap-2">
        {[5, 10, 15, 20].map((pct) => (
          <button key={pct} onClick={() => setRaw(round2((gross * pct) / 100).toFixed(2))} className="min-h-touch rounded-xl bg-slate-200 px-4 font-bold">{pct}%</button>
        ))}
      </div>
    </Sheet>
  );
}

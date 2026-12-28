import { useEffect, useMemo, useRef, useState } from 'react';
import { Banknote, Bike, CheckCircle2, CreditCard, Keyboard, Minus, MonitorSmartphone, Plus, Printer, QrCode as QrIcon, Search, ShoppingBag, Trash2, UtensilsCrossed, XCircle } from 'lucide-react';
import { useTcheStore } from '../store/useTcheStore';
import type { FulfillmentType, Order, OrderItem, Product } from '../types';
import { useModule } from '../lib/plans/usePlan';
import { computeItemTotal, formatBRL, round2 } from '../lib/money';
import { MONEY_NOT_UNDERSTOOD, parseMoneyInput, parseOptionalMoney } from '../lib/moneyInput';
import { FULFILLMENT_LABEL, formatPickupNumber, kioskStage, kioskTableIds, producedItems, brasiliaDate, type KioskStage } from '../lib/kiosk';
import { chargePickupOrder, finishPaidPickup, printPickupKitchen, printPickupReceipt } from '../lib/pickupCharge';
import { useTerminalBus, type Chassis } from '../lib/payments/drivers';
import { EXTERNAL_HINT, EXTERNAL_OTHER_AMOUNT_CODE } from '../lib/payments/externalTerminal';
import { getReviewHold, subscribeReviewHolds } from '../lib/payments/reviewHolds';
import { HoldNotChargedButton, isRefundHold, RefundedAtTerminalButton, StoneRetainedPanel, StuckClaimsPanel, useOrderClaims } from '../components/StuckClaims';
import { ProductSheet } from '../components/ProductSheet';
import { ManagerAuthSheet } from '../components/ManagerAuthSheet';
import { ConfirmReviewedChargeSheet } from '../components/ConfirmReviewedChargeSheet';
import { usePickupCart, usePickupMenu } from '../components/pickup/usePickupCart';
import { Badge, Btn, toast, useCheckoutBack } from '../components/ui';
import { ProductPhoto } from '../components/ProductPhoto';
import { CategoryIcon } from './OrderScreen';
import { useSalePrice } from '../lib/useSalePrice';
import { parsePdvQuery, PDV_SHORTCUTS, searchProducts } from '../lib/pdvSearch';
import { favoriteShortcutIndex, tileColor, topSellingProducts } from '../lib/pdvFavorites';
import { useNow } from '../lib/useNow';
import { declineMessage } from '../lib/payments/pointTexts';
import { waitingByMode, waitingPickupOrders } from '../lib/pdvEspera';

/** Barra com os atalhos de teclado (só em tela larga, onde há teclado). */
function ShortcutBar({ items }: { items: ReadonlyArray<readonly [string, string]> }) {
  return (
    <div className="mb-3 hidden flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-surface px-3 py-2 text-xs text-slate-600 lg:flex" aria-label="Atalhos de teclado">
      <Keyboard className="h-4 w-4" />
      {items.map(([k, l]) => (
        <span key={k}><kbd className="rounded border border-slate-300 bg-base px-1.5 py-0.5 font-mono font-bold text-slate-800">{k}</kbd> {l}</span>
      ))}
    </div>
  );
}

type Method = 'CREDIT' | 'DEBIT' | 'PIX' | 'CASH';

const METHODS: Array<{ key: Method; label: string; icon: typeof CreditCard }> = [
  { key: 'CREDIT', label: 'Crédito', icon: CreditCard },
  { key: 'DEBIT', label: 'Débito', icon: CreditCard },
  { key: 'PIX', label: 'Pix', icon: QrIcon },
  { key: 'CASH', label: 'Dinheiro', icon: Banknote },
];

const METHOD_KEY: Record<Method, string> = { CREDIT: 'F3', DEBIT: 'F4', PIX: 'F6', CASH: 'F7' };

const STAGE_BADGE: Record<KioskStage, { label: string; className: string }> = {
  AWAITING_PAYMENT: { label: 'Aguardando pagamento', className: 'bg-ouro text-slate-950' },
  PREPARING: { label: 'Preparando', className: 'bg-sky-600 text-white' },
  READY: { label: 'Pronto', className: 'bg-stone text-white' },
  DELIVERED: { label: 'Entregue', className: 'bg-neutral-500 text-white' },
  CANCELED: { label: 'Cancelado', className: 'bg-rose-800 text-white' },
};

/**
 * Pedido no caixa: a atendente monta o pedido no balcão, cobra (cartão, Pix ou dinheiro) e o
 * cliente recebe a senha. Pago, o pedido vai direto para o KDS e para o painel da TV.
 * Também recebe aqui as senhas do totem que escolheram "pagar no caixa".
 */
export function PickupCounterScreen() {
  const [checkoutId, setCheckoutId] = useState<string | null>(null);
  return <OrderBuilder onCheckout={setCheckoutId} checkoutId={checkoutId} onCheckoutDone={() => setCheckoutId(null)} />;
}

const EMPTY_ADDR = { phone: '', address: '', reference: '', zoneId: '', payOnDelivery: false, changeFor: '' };

/**
 * Lançar e cobrar na mesma tela: com uma senha em cobrança, a conta (direita) vira a tela de pagamento e o cardápio fica
 * parado à esquerda. A regra de cobrança é a de sempre (PickupCheckout); o que muda é só onde ela aparece.
 */
function OrderBuilder({ onCheckout, checkoutId, onCheckoutDone }: { onCheckout: (orderId: string) => void; checkoutId: string | null; onCheckoutDone: () => void }) {
  const locked = checkoutId !== null;
  const hasDelivery = useModule('entrega_propria');
  const priceOf = useSalePrice();
  const cart = usePickupCart();
  const { cats, sellable } = usePickupMenu();
  const [catId, setCatId] = useState('');
  const [selected, setSelected] = useState<Product | null>(null);
  const [selectedQty, setSelectedQty] = useState(1);
  const [mode, setFulfillment] = useState<FulfillmentType>('TAKEOUT');
  const modes: FulfillmentType[] = hasDelivery ? ['TAKEOUT', 'DINE_IN', 'DELIVERY'] : ['TAKEOUT', 'DINE_IN'];
  const fulfillment = modes.includes(mode) ? mode : 'TAKEOUT';
  const [name, setName] = useState('');
  const [addr, setAddr] = useState(EMPTY_ADDR);
  const zones = useTcheStore((s) => s.deliveryZones);
  const pastDeliveries = useTcheStore((s) => s.ownDeliveries);
  const activeZones = zones.filter((z) => z.active);
  const zone = activeZones.find((z) => z.id === addr.zoneId);
  const isDelivery = fulfillment === 'DELIVERY';
  const deliveryFee = isDelivery ? zone?.fee ?? 0 : 0;
  /** Cliente que já pediu: telefone preenche nome, endereço e bairro da última entrega. */
  const fillFromPhone = (phone: string) => {
    const digits = phone.replace(/\D/g, '');
    const last = digits.length >= 10 ? pastDeliveries.find((d) => d.customer_phone.endsWith(digits.slice(-10))) : undefined;
    setAddr((a) => ({ ...a, phone, ...(last ? { address: last.address, reference: last.reference ?? '', zoneId: zones.some((z) => z.id === last.zone_id && z.active) ? last.zone_id : a.zoneId } : {}) }));
    if (last && !name) setName(last.customer_name.slice(0, 20));
  };
  /** Foto do produto; sem foto, o ícone na cor da categoria. */
  const thumb = (p: Product | undefined, box: string, icon: string) => (
    <ProductPhoto
      photo={p?.photo_path}
      className={`shrink-0 ${box}`}
      fallback={
        <span className={`grid shrink-0 place-items-center text-white/90 ${box} ${tileColor(cats.findIndex((c) => c.id === p?.category_id))}`}>
          <CategoryIcon name={cats.find((c) => c.id === p?.category_id)?.icon_name ?? null} className={icon} />
        </span>
      }
    />
  );
  const activeCat = catId || cats[0]?.id || '';
  const list = sellable.filter((p) => p.category_id === activeCat);
  const [query, setQuery] = useState('');
  const [hit, setHit] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const parsed = parsePdvQuery(query);
  const results = useMemo(() => searchProducts(sellable, parsed.term), [sellable, parsed.term]);
  const orderItems = useTcheStore((s) => s.orderItems);
  const allOrders = useTcheStore((s) => s.orders);
  const allTables = useTcheStore((s) => s.tables);
  const espera = useMemo(() => waitingPickupOrders(allTables, allOrders, pastDeliveries), [allTables, allOrders, pastDeliveries]);
  const esperaPorModo = useMemo(() => waitingByMode(espera), [espera]);
  const irParaEspera = () => {
    const lista = document.getElementById('pdv-espera');
    lista?.scrollIntoView?.({ block: 'center' });
    lista?.querySelector<HTMLButtonElement>('button')?.focus();
  };
  // O relógio só invalida o cálculo (a cada 5 min e ao voltar para a aba); a hora usada é a de agora, de modo que
  // uma venda que chegou depois da última batida do relógio não vira "data futura".
  const clock = useNow();
  const favorites = useMemo(() => {
    void clock;
    return topSellingProducts(orderItems, allOrders, sellable, new Date());
  }, [orderItems, allOrders, sellable, clock]);

  const tap = (p: Product, qty = 1) => {
    if (!p.available) return toast.error(`${p.name} em falta hoje.`);
    if (cart.needsOptions(p)) {
      setSelectedQty(qty);
      return setSelected(p);
    }
    cart.add({ product_id: p.id, quantity: qty, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' });
  };

  /** Enter na busca: lança o produto marcado e volta para a busca vazia. */
  const launchHit = () => {
    const p = results[Math.min(hit, results.length - 1)];
    if (!p) {
      if (parsed.term) toast.error(`Nenhum produto com "${parsed.term}".`);
      return;
    }
    tap(p, parsed.qty);
    setQuery('');
    setHit(0);
  };

  const goPay = () => {
    if (cart.count === 0) return toast.error('Pedido vazio: lance um produto.');
    // O troco só existe em dinheiro na entrega: nas outras formas o texto do campo nem é lido.
    const cashOnDelivery = isDelivery && addr.payOnDelivery;
    const changeFor = cashOnDelivery && addr.changeFor.trim() ? parseMoneyInput(addr.changeFor) : null;
    if (Number.isNaN(changeFor)) return toast.error(MONEY_NOT_UNDERSTOOD);
    const r = useTcheStore.getState().createPickupOrder({
      lines: cart.toInput(),
      fulfillment,
      customerName: name,
      delivery: isDelivery
        ? { customerName: name, phone: addr.phone, address: addr.address, reference: addr.reference, zoneId: addr.zoneId, payOnDelivery: addr.payOnDelivery, changeFor }
        : undefined,
    });
    if (!r.ok) return toast.error(r.error);
    cart.clear();
    // Pedido criado: o próximo atendimento começa do zero (antes a tela de cobrança desmontava o lançamento e zerava tudo).
    // A categoria aberta no cardápio é a única coisa que fica.
    setName('');
    setAddr(EMPTY_ADDR);
    setQuery('');
    setHit(0);
    if (!(isDelivery && addr.payOnDelivery)) setFulfillment('TAKEOUT');
    if (isDelivery && addr.payOnDelivery) {
      // Paga na entrega: vai direto para a cozinha; o dinheiro chega no acerto do entregador.
      printPickupKitchen(r.data.id);
      toast.success(`Entrega ${formatPickupNumber(r.data.pickup_number)} enviada para a cozinha. Recebe na entrega.`);
      return;
    }
    onCheckout(r.data.id);
  };

  // Atalhos de teclado do PDV (fora quando a ficha de opções está aberta).
  const nextMode = () => setFulfillment(modes[(modes.indexOf(fulfillment) + 1) % modes.length]!);
  const keys = useRef({ goPay, cart, nextMode, favorites, tap });
  keys.current = { goPay, cart, nextMode, favorites, tap };
  useEffect(() => {
    // Em cobrança os atalhos são da cobrança (F2/F3/F4/F6/F7/Esc): os do lançamento ficam desligados.
    if (selected || locked) return;
    const onKey = (e: KeyboardEvent) => {
      const k = keys.current;
      const favIdx = favoriteShortcutIndex(e);
      if (favIdx !== null) {
        // Tecla segurada repete o keydown: só o primeiro toque lança (senão 1 hambúrguer vira 5).
        const fav = k.favorites[favIdx];
        if (fav && !e.repeat) k.tap(fav);
      } else if (e.key === 'F1') searchRef.current?.focus();
      else if (e.key === 'F2') k.goPay();
      else if (e.key === 'F6') nameRef.current?.focus();
      else if (e.key === 'F8') {
        const last = k.cart.lines.at(-1);
        if (last) k.cart.setQty(last.key, last.quantity - 1);
      } else if (e.key === 'F9') k.nextMode();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, locked]);

  // Cardápio parado durante a cobrança (inert): nada de lançar, buscar ou trocar de senha por trás do pagamento.
  // Ao sair da cobrança, ou ao fechar a ficha de opções, o cursor volta para a busca, já sem o inert.
  const menuRef = useRef<HTMLDivElement>(null);
  // Tela estreita: a cobrança sobe para o topo (order-first) e a tela rola até ela, sem exigir rolagem manual.
  const chargeRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (locked) chargeRef.current?.scrollIntoView?.({ block: 'start' });
  }, [locked, checkoutId]);
  useEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    if (locked) {
      el.setAttribute('inert', '');
    } else {
      // Primeiro tira o inert, depois foca: o navegador não deixa focar dentro de uma área inerte.
      el.removeAttribute('inert');
      if (!selected) searchRef.current?.focus();
    }
  }, [locked, selected]);

  return (
    <div className="mx-auto grid max-w-6xl gap-3 px-3 pb-10 pt-3 lg:grid-cols-[minmax(0,1fr)_360px]">
      <div ref={menuRef} aria-hidden={locked || undefined} className={`min-w-0 ${locked ? 'pointer-events-none opacity-50' : ''}`}>
        <ShortcutBar items={hasDelivery ? PDV_SHORTCUTS.builder : PDV_SHORTCUTS.builder.map(([k, l]) => [k, k === 'F9' ? 'Levar / Comer aqui' : l] as const)} />
        <div className="relative mb-3">
          <label className="flex items-center gap-2 rounded-xl border-2 border-slate-300 bg-base px-3 focus-within:border-ouro">
            <Search className="h-5 w-5 text-slate-400" />
            <input
              ref={searchRef}
              autoFocus
              // Com a ficha de opções aberta a busca fica travada: digitar ou ler outro código não mexe no pedido por trás.
              disabled={selected !== null || locked}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setHit(0); }}
              onKeyDown={(e) => {
                if (selected) return;
                if (e.key === 'Enter') { e.preventDefault(); launchHit(); }
                else if (e.key === 'ArrowDown') { e.preventDefault(); setHit((h) => Math.min(h + 1, Math.max(0, results.length - 1))); }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setHit((h) => Math.max(0, h - 1)); }
                else if (e.key === 'Escape') { setQuery(''); setHit(0); }
              }}
              placeholder="Buscar: nome, código ou código de barras (3*101 = 3 do código 101)"
              aria-label="Buscar produto"
              role="combobox"
              aria-expanded={results.length > 0}
              aria-controls="pdv-results"
              className="min-h-touch w-full bg-transparent outline-none"
            />
            {parsed.qty > 1 && <Badge className="bg-ouro text-slate-950">{parsed.qty}x</Badge>}
          </label>
          {results.length > 0 && (
            <ul id="pdv-results" role="listbox" className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-xl border border-slate-200 bg-base shadow-lg">
              {results.map((p, i) => (
                <li key={p.id} role="option" aria-selected={i === hit}>
                  <button
                    onMouseEnter={() => setHit(i)}
                    onClick={() => { tap(p, parsed.qty); setQuery(''); setHit(0); searchRef.current?.focus(); }}
                    className={`flex min-h-touch w-full items-center gap-3 px-3 text-left text-sm ${i === hit ? 'bg-ouro/25' : ''} ${p.available ? '' : 'opacity-50'}`}
                  >
                    {thumb(p, 'h-9 w-9', 'h-4 w-4')}
                    <span className="w-12 font-mono text-xs text-slate-500">{p.code}</span>
                    <span className="flex-1 font-semibold">{p.name}{!p.available && ' · em falta'}</span>
                    {cart.needsOptions(p) && <Badge className="bg-slate-200">opções</Badge>}
                    <span className="font-black tabular-nums text-brasa">{formatBRL(priceOf(p))}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {favorites.length > 0 && (
          <section aria-label="Mais vendidos" className="mb-3">
            <div className="mb-1 flex items-baseline justify-between text-xs font-bold uppercase tracking-wide text-slate-500">
              <h2>Mais vendidos</h2>
              <span className="hidden font-normal normal-case lg:inline">Alt+1 a Alt+{favorites.length} lançam; produto com opções abre a ficha</span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {favorites.map((p, i) => (
                <button key={p.id} onClick={() => tap(p)} className="flex min-h-touch flex-col justify-center gap-1 border border-slate-300 bg-base p-2 text-left active:bg-slate-200">
                  <span className="flex items-center gap-2">
                    {thumb(p, 'h-10 w-10', 'h-4 w-4')}
                    <span className="line-clamp-2 min-w-0 flex-1 text-sm font-bold leading-tight">{p.name}</span>
                  </span>
                  <span className={`items-center justify-between gap-1 ${cart.needsOptions(p) ? 'flex' : 'hidden lg:flex'}`}>
                    {cart.needsOptions(p) ? <span className="bg-ouro px-1 text-[10px] font-bold uppercase text-slate-950">Opções</span> : <span />}
                    <kbd className="hidden border border-slate-300 bg-surface px-1 font-mono text-[10px] text-slate-500 lg:block">Alt+{i + 1}</kbd>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
        <div className="flex min-h-0 flex-col gap-3 border border-slate-300 bg-surface md:flex-row">
          <nav aria-label="Categorias" className="scroll-thin flex shrink-0 gap-1 overflow-x-auto border-b border-slate-300 bg-base p-1 md:w-28 md:flex-col md:overflow-x-visible md:border-b-0 md:border-r md:p-0 md:py-1">
            {cats.map((c) => (
              <button
                key={c.id}
                onClick={() => setCatId(c.id)}
                aria-current={activeCat === c.id ? 'true' : undefined}
                className={`flex min-h-touch shrink-0 items-center gap-2 border-brasa px-3 text-sm md:flex-col md:items-start md:gap-1 md:border-l-4 md:py-3 ${activeCat === c.id ? 'bg-surface font-bold text-slate-900 md:border-l-4' : 'border-transparent text-slate-600'}`}
              >
                <CategoryIcon name={c.icon_name} className="h-5 w-5" /> {c.name}
              </button>
            ))}
          </nav>
          <div className="grid min-w-0 flex-1 grid-cols-2 content-start gap-2 p-2 sm:grid-cols-3">
            {list.map((p) => (
              <button key={p.id} onClick={() => tap(p)} disabled={!p.available} className="relative flex flex-col overflow-hidden border border-slate-300 bg-base text-left active:bg-slate-200 disabled:opacity-40">
                {thumb(p, 'aspect-[16/10] w-full', 'h-8 w-8')}
                <span className="absolute left-0 top-0 bg-slate-900/85 px-1.5 text-[11px] font-bold text-white">{p.code}</span>
                {!p.available ? <span className="absolute right-0 top-0 bg-brasa px-1.5 text-[10px] font-bold uppercase text-white">Em falta</span>
                  : cart.needsOptions(p) && <span className="absolute right-0 top-0 bg-ouro px-1.5 text-[10px] font-bold uppercase text-slate-950">Opções</span>}
                <span className="flex flex-col gap-0.5 px-2 pb-2 pt-1.5">
                  <span className="line-clamp-2 text-sm font-bold leading-tight">{p.name}</span>
                  <span className="text-sm font-black tabular-nums text-verde">{formatBRL(priceOf(p))}</span>
                </span>
              </button>
            ))}
            {list.length === 0 && <p className="col-span-full py-8 text-center text-slate-500">Nenhum produto nesta categoria.</p>}
          </div>
        </div>
        <PickupQueue onCharge={locked ? () => {} : onCheckout} />
      </div>

      {locked ? (
        <aside ref={chargeRef} aria-label="Cobrança" className="order-first h-fit scroll-mt-[calc(var(--equipe-topo,56px)+8px)] border border-slate-300 bg-surface lg:order-none lg:sticky lg:top-[calc(var(--equipe-topo,56px)+16px)]">
          <PickupCheckout key={checkoutId!} orderId={checkoutId!} onDone={onCheckoutDone} embedded />
        </aside>
      ) : (
      <aside aria-label="Conta" className="h-fit border border-slate-300 bg-surface lg:sticky lg:top-[calc(var(--equipe-topo,56px)+16px)]">
        <header className="flex items-center justify-between border-b border-slate-300 border-t-4 border-t-brasa bg-base px-3 py-2">
          <h2 className="text-sm font-black uppercase tracking-wide">Conta nova</h2>
          <span className="flex items-center gap-2 text-xs text-slate-500">
            {espera.length > 0 && (
              <button type="button" onClick={irParaEspera} className="border border-ouro bg-ouro/30 px-2 py-0.5 font-bold text-slate-800">
                Em espera ({espera.length})
              </button>
            )}
            {cart.count === 0 ? 'vazia' : `${cart.count} ${cart.count === 1 ? 'item' : 'itens'}`}
          </span>
        </header>
        <div className="p-3">
        <div className={`mb-3 grid border border-slate-300 ${modes.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}`}>
          {modes.map((f) => (
            <button key={f} onClick={() => setFulfillment(f)} className={`flex min-h-touch items-center justify-center gap-1.5 border-slate-300 text-sm font-bold [&:not(:first-child)]:border-l ${fulfillment === f ? 'bg-brasa text-white' : 'bg-base text-slate-700'}`}>
              {f === 'TAKEOUT' ? <ShoppingBag className="h-4 w-4" /> : f === 'DINE_IN' ? <UtensilsCrossed className="h-4 w-4" /> : <Bike className="h-4 w-4" />} {FULFILLMENT_LABEL[f]}
              {esperaPorModo[f] > 0 && (
                <span aria-label={`${esperaPorModo[f]} em espera`} className={`min-w-5 px-1 text-center text-xs font-black tabular-nums ${fulfillment === f ? 'bg-white text-brasa' : 'bg-ouro text-slate-900'}`}>
                  {esperaPorModo[f]}
                </span>
              )}
            </button>
          ))}
        </div>
        {isDelivery && (
          <div className="mb-2 space-y-2">
            {activeZones.length === 0 && <p className="border border-amarelo bg-amarelo/20 p-2 text-xs">Cadastre os bairros em Retaguarda › Entrega própria.</p>}
            <input inputMode="tel" value={addr.phone} onChange={(e) => fillFromPhone(e.target.value)} placeholder="Telefone com DDD" aria-label="Telefone do cliente" className="min-h-touch w-full border border-slate-300 bg-base px-3 outline-none focus:border-ouro" />
          </div>
        )}
        <input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} maxLength={20} placeholder="Nome do cliente (para chamar)" className="mb-3 min-h-touch w-full border border-slate-300 bg-base px-3 outline-none focus:border-ouro" />
        {isDelivery && (
          <div className="-mt-1 mb-3 space-y-2">
            <input value={addr.address} onChange={(e) => setAddr({ ...addr, address: e.target.value })} maxLength={160} placeholder="Endereço (rua, número, complemento)" aria-label="Endereço" className="min-h-touch w-full border border-slate-300 bg-base px-3 outline-none focus:border-ouro" />
            <input value={addr.reference} onChange={(e) => setAddr({ ...addr, reference: e.target.value })} maxLength={120} placeholder="Ponto de referência (opcional)" aria-label="Referência" className="min-h-touch w-full border border-slate-300 bg-base px-3 outline-none focus:border-ouro" />
            <select value={addr.zoneId} onChange={(e) => setAddr({ ...addr, zoneId: e.target.value })} aria-label="Bairro" className="min-h-touch w-full border border-slate-300 bg-base px-3">
              <option value="">Bairro…</option>
              {activeZones.map((z) => <option key={z.id} value={z.id}>{z.name} · {formatBRL(z.fee)} · {z.eta_minutes} min</option>)}
            </select>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => setAddr({ ...addr, payOnDelivery: false, changeFor: '' })} className={`min-h-touch text-sm font-bold ${!addr.payOnDelivery ? 'bg-verde text-white' : 'bg-base text-slate-700'}`}>Pagar agora</button>
              <button onClick={() => setAddr({ ...addr, payOnDelivery: true })} className={`min-h-touch text-sm font-bold ${addr.payOnDelivery ? 'bg-verde text-white' : 'bg-base text-slate-700'}`}>Dinheiro na entrega</button>
            </div>
            {addr.payOnDelivery && (
              <input inputMode="decimal" value={addr.changeFor} onChange={(e) => setAddr({ ...addr, changeFor: e.target.value.replace(/[^\d.,]/g, '') })} placeholder="Troco para (opcional)" aria-label="Troco para" className="min-h-touch w-full border border-slate-300 bg-base px-3 outline-none focus:border-ouro" />
            )}
          </div>
        )}
        {cart.lines.length === 0 ? (
          <p className="mb-3 border border-dashed border-slate-300 py-6 text-center text-sm text-slate-500">Toque nos produtos para montar o pedido.</p>
        ) : (
          <ul className="mb-3 divide-y divide-slate-300 border border-slate-300">
            {cart.lines.map((l) => (
              <li key={l.key} className="flex items-center gap-2 bg-base p-2">
                {thumb(sellable.find((p) => p.id === l.product_id), 'h-10 w-10', 'h-4 w-4')}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-bold">{l.label}</div>
                  {l.details.length > 0 && <div className="truncate text-xs text-slate-500">{l.details.join(' · ')}</div>}
                  <div className="text-xs text-slate-500">{formatBRL(computeItemTotal(l.quantity, l.unitTotal, 0))}</div>
                </div>
                <button aria-label="Menos" onClick={() => cart.setQty(l.key, l.quantity - 1)} className="grid h-11 w-11 place-items-center border border-slate-300 bg-surface active:bg-slate-200">{l.quantity === 1 ? <Trash2 className="h-4 w-4" /> : <Minus className="h-5 w-5" />}</button>
                <span className="w-6 text-center font-bold">{l.quantity}</span>
                <button aria-label="Mais" onClick={() => cart.setQty(l.key, l.quantity + 1)} className="grid h-11 w-11 place-items-center border border-slate-300 bg-surface active:bg-slate-200"><Plus className="h-5 w-5" /></button>
              </li>
            ))}
          </ul>
        )}
        {isDelivery && zone && <div className="flex justify-between text-sm text-slate-600"><span>Entrega {zone.name}</span><span className="tabular-nums">{formatBRL(deliveryFee)}</span></div>}
        <div className="mb-3 flex items-end justify-between border-t border-slate-300 pt-2"><span className="text-xs font-bold uppercase tracking-wide text-slate-500">Total</span><span className="text-3xl font-black tabular-nums text-brasa">{formatBRL(round2(cart.total + deliveryFee))}</span></div>
        <Btn block size="lg" variant="success" disabled={cart.count === 0} onClick={goPay}>
          {isDelivery && addr.payOnDelivery ? 'Enviar para a cozinha' : 'Cobrar e gerar senha'} <kbd className="hidden rounded bg-white/20 px-1.5 text-xs lg:inline">F2</kbd>
        </Btn>
        <p className="mt-2 text-center text-[9px] text-slate-500">Sem os 10% do garçom. O pedido vai para a cozinha assim que o pagamento for aprovado.</p>
        </div>
      </aside>
      )}

      <ProductSheet product={selected} initialQty={selectedQty} onClose={() => { setSelected(null); searchRef.current?.focus(); }} onConfirm={(d) => { cart.addDraft(d); setSelected(null); searchRef.current?.focus(); }} confirmLabel="Adicionar ao pedido" />
    </div>
  );
}

/** Próximo passo da senha paga; null quando não há o que marcar. Entrega anda no quadro dela (Delivery). */
function nextStage(o: Order, items: readonly OrderItem[]): 'READY' | 'DELIVERED' | null {
  if (o.fulfillment_type === 'DELIVERY') return null;
  const stage = kioskStage(o, items);
  if (stage === 'PREPARING') return 'READY';
  return stage === 'READY' && producedItems(items, o.id).length > 0 ? 'DELIVERED' : null;
}

/** As senhas que esperam pagamento no caixa e o andamento das pagas: as de hoje e as que ainda não foram entregues. */
function PickupQueue({ onCharge }: { onCharge: (orderId: string) => void }) {
  const tables = useTcheStore((s) => s.tables);
  const orders = useTcheStore((s) => s.orders);
  const items = useTcheStore((s) => s.orderItems);
  const ownDeliveries = useTcheStore((s) => s.ownDeliveries);
  // Sem a tela da cozinha no plano, o caixa marca aqui o que ficou pronto e o que foi entregue.
  const hasKds = useModule('kds');
  const { waiting, others, day } = useMemo(() => {
    const ids = kioskTableIds(tables);
    const day = brasiliaDate(new Date());
    const pickup = orders
      .filter((o) => ids.has(o.table_id) && o.pickup_number !== null)
      .sort((a, b) => (a.opened_at < b.opened_at ? 1 : -1));
    const paid = pickup.filter((o) => o.status !== 'PAYING');
    // As 12 últimas de hoje; sem KDS, também toda senha que ainda espera um toque, seja de que dia for: como no KDS,
    // nenhuma some antes de entregue.
    const recent = paid.filter((o) => brasiliaDate(o.opened_at) === day).slice(0, 12);
    const shown = new Set(recent.map((o) => o.id));
    const inProduction = hasKds ? null : new Set(items.filter((i) => i.sector !== 'NONE' && i.status !== 'DELIVERED' && i.status !== 'CANCELED').map((i) => i.order_id));
    const open = paid.filter((o) => inProduction?.has(o.id) && !shown.has(o.id) && nextStage(o, items) !== null);
    return {
      // Senha não paga continua na fila mesmo depois da meia-noite (ver waitingPickupOrders).
      waiting: waitingPickupOrders(tables, orders, ownDeliveries),
      others: [...recent, ...open],
      day,
    };
  }, [tables, orders, ownDeliveries, hasKds, items]);
  const mark = (o: Order, stage: 'READY' | 'DELIVERED') => {
    const r = useTcheStore.getState().setItemsStage(producedItems(items, o.id).map((i) => i.id), stage);
    if (!r.ok) return toast.error(r.error);
    toast.success(`Senha ${formatPickupNumber(o.pickup_number)} ${stage === 'READY' ? 'pronta' : 'entregue'}.`);
  };
  // A numeração recomeça a cada dia: senha de outro dia vai com a data.
  const dateOf = (o: Order) => {
    const opened = brasiliaDate(o.opened_at);
    return opened === day ? '' : ` de ${opened.slice(8)}/${opened.slice(5, 7)}`;
  };
  if (waiting.length === 0 && others.length === 0) return null;
  return (
    <div className="mt-4 space-y-3">
      {waiting.length > 0 && (
        <div id="pdv-espera" className="rounded-2xl border border-ouro/50 bg-ouro/10 p-3">
          <div className="mb-2 text-sm font-black text-brasa">Senhas aguardando pagamento</div>
          {waiting.map((o) => (
            <button key={o.id} onClick={() => onCharge(o.id)} className="mb-1 flex min-h-touch w-full items-center gap-3 rounded-xl bg-base px-3 text-left text-sm">
              <span className="text-2xl font-black tabular-nums">{formatPickupNumber(o.pickup_number)}</span>
              <span className="flex-1 text-slate-700">
                {o.pickup_name ?? 'Sem nome'} · {o.fulfillment_type ? FULFILLMENT_LABEL[o.fulfillment_type] : ''}
                {getReviewHold(o.id) && <span className="ml-2 font-bold text-brasa">· conferir maquininha</span>}
              </span>
              <OriginTag order={o} />
              <b className="tabular-nums">{formatBRL(o.remaining_balance)}</b>
            </button>
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="rounded-2xl border border-slate-200 bg-surface p-3">
          <div className="mb-2 text-sm font-black">{others.some((o) => dateOf(o)) ? 'Senhas de hoje e as de outros dias ainda não entregues' : 'Senhas de hoje'}</div>
          {others.map((o) => {
            const stage = kioskStage(o, items);
            const next = hasKds ? null : nextStage(o, items);
            return (
              <div key={o.id} className="mb-1 flex items-center gap-3 rounded-xl bg-base px-3 py-2 text-sm">
                <span className="text-xl font-black tabular-nums">{formatPickupNumber(o.pickup_number)}</span>
                <span className="flex-1 truncate text-slate-700">{dateOf(o) && <b className="text-brasa">{dateOf(o).trim()} · </b>}{o.pickup_name ?? 'Sem nome'} · {formatBRL(o.total_amount)}</span>
                <OriginTag order={o} />
                <Badge className={STAGE_BADGE[stage].className}>{STAGE_BADGE[stage].label}</Badge>
                {next && (
                  <Btn variant="secondary" aria-label={`Senha ${formatPickupNumber(o.pickup_number)}${dateOf(o)}: ${next === 'READY' ? 'pronta' : 'entregue'}`} onClick={() => mark(o, next)}>
                    {next === 'READY' ? 'Pronto' : 'Entregue'}
                  </Btn>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function OriginTag({ order }: { order: Order }) {
  const staff = useTcheStore((s) => s.staff);
  const fromKiosk = staff.find((u) => u.id === order.opened_by_user_id)?.role === 'KIOSK';
  return fromKiosk ? (
    <span className="inline-flex items-center gap-1 text-xs text-slate-500"><MonitorSmartphone className="h-3 w-3" /> Totem</span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs text-slate-500"><ShoppingBag className="h-3 w-3" /> Caixa</span>
  );
}

/** Cobrança da senha no caixa (cartão / Pix na SmartPOS ou dinheiro). */
function PickupCheckout({ orderId, onDone, embedded = false }: { orderId: string; onDone: () => void; embedded?: boolean }) {
  const order = useTcheStore((s) => s.orders.find((o) => o.id === orderId));
  const allItems = useTcheStore((s) => s.orderItems);
  const products = useTcheStore((s) => s.products);
  const items = useMemo(() => allItems.filter((i) => i.order_id === orderId && i.status !== 'CANCELED'), [allItems, orderId]);
  // Sem maquininha integrada no plano, cobra na maquininha da loja e registra pelo comprovante (chargePickupOrder).
  const external = !useModule('tef');
  const hasKds = useModule('kds');
  const [method, setMethod] = useState<Method>('CREDIT');
  const [chassis, setChassis] = useState<Chassis>(() => useTerminalBus.getState().chassis);
  const [cashGiven, setCashGiven] = useState('');
  const [busy, setBusy] = useState(false);
  const [hold, setHold] = useState(() => getReviewHold(orderId));
  // Trava criada fora da tela (reserva liberada antes do pagamento chegar ao servidor): aparece na hora.
  useEffect(() => subscribeReviewHolds((id) => {
    if (id === orderId) setHold(getReviewHold(orderId));
  }), [orderId]);
  const [voidOpen, setVoidOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const cashRef = useRef<HTMLInputElement>(null);
  useCheckoutBack(busy, onDone);

  // Atalhos da cobrança (desligados com o PIN do gerente ou o comprovante abertos).
  const keys = useRef({ charge: () => {}, onDone, blocked: false });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = keys.current;
      if (k.blocked) return;
      const pick: Record<string, Method> = { F3: 'CREDIT', F4: 'DEBIT', F6: 'PIX', F7: 'CASH' };
      if (e.key === 'F2') void k.charge();
      else if (pick[e.key]) {
        setMethod(pick[e.key]!);
        if (pick[e.key] === 'CASH') setTimeout(() => cashRef.current?.focus(), 0);
      } else if (e.key === 'Escape') k.onDone();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const { claims, refresh: refreshClaims } = useOrderClaims(orderId);

  if (!order) return null;
  const number = formatPickupNumber(order.pickup_number);

  const charge = async () => {
    if (busy) return;
    const given = method === 'CASH' ? parseOptionalMoney(cashGiven) : undefined;
    if (Number.isNaN(given)) return toast.error(MONEY_NOT_UNDERSTOOD);
    setBusy(true);
    try {
      const r = await chargePickupOrder({ orderId, method, chassis, cashGiven: given });
      if (r.status === 'APPROVED') {
        toast.success(`Senha ${number} paga e enviada para a cozinha.`);
        if (r.change > 0) toast.info(`Troco: ${formatBRL(r.change)}`);
      } else if (r.status === 'DECLINED') toast.error(`${declineMessage(r.reason).text}`);
      else if (r.status === 'MANUAL_REVIEW') {
        setHold(getReviewHold(orderId));
        toast.alert(`${r.reason}`);
      } else toast.error(r.reason);
    } finally {
      setBusy(false);
    }
  };

  keys.current = { charge: hold || order.status !== 'PAYING' ? () => {} : charge, onDone, blocked: voidOpen || confirmOpen || (busy && external) };

  if (order.status === 'CLOSED') {
    return (
      <div className={`space-y-3 text-center ${embedded ? 'p-3' : 'mx-auto max-w-xl px-3 pt-6'}`}>
        <CheckCircle2 className="mx-auto h-16 w-16 text-verde" />
        <div className="text-sm font-bold uppercase text-slate-500">Senha</div>
        <div className="text-7xl font-black tabular-nums">{number}</div>
        <div className="text-xl font-black">Pago · {formatBRL(order.total_amount)}</div>
        <p className="text-slate-500">Pedido {hasKds ? 'na cozinha (KDS)' : 'enviado para a cozinha'}. Entregue o comprovante com a senha ao cliente.</p>
        <div className="grid grid-cols-2 gap-2">
          <Btn variant="secondary" size="lg" onClick={() => { printPickupReceipt(orderId, chassis); printPickupKitchen(orderId); }}><Printer className="h-5 w-5" /> Reimprimir</Btn>
          <Btn size="lg" variant="success" onClick={onDone}>Novo pedido</Btn>
        </div>
      </div>
    );
  }

  if (order.status === 'CANCELED') {
    return (
      <div className={`space-y-3 text-center ${embedded ? 'p-3' : 'mx-auto max-w-xl px-3 pt-6'}`}>
        <XCircle className="mx-auto h-16 w-16 text-rose-600" />
        <div className="text-xl font-black">Senha {number} cancelada</div>
        <Btn size="lg" onClick={onDone}>Voltar</Btn>
      </div>
    );
  }

  return (
    <div className={embedded ? 'p-3' : 'mx-auto max-w-xl px-3 pb-10 pt-3'}>
      <ShortcutBar items={PDV_SHORTCUTS.checkout} />
      <div className="mb-3 rounded-2xl border border-slate-200 bg-surface p-3">
        <div className="mb-2 flex items-baseline justify-between">
          <div>
            <div className="text-xs font-bold uppercase text-slate-500">Senha</div>
            <div className="text-5xl font-black tabular-nums">{number}</div>
          </div>
          <div className="text-right text-sm text-slate-700">
            {order.fulfillment_type ? FULFILLMENT_LABEL[order.fulfillment_type] : ''}
            {order.pickup_name && <div className="font-bold">{order.pickup_name}</div>}
          </div>
        </div>
        <ul className="space-y-1 text-sm">
          {items.map((i) => (
            <li key={i.id} className="flex justify-between gap-2">
              <span>{i.quantity}x {products.find((p) => p.id === i.product_id)?.name}{i.meat_doneness ? ` · ${i.meat_doneness}` : ''}{i.notes ? ` · ${i.notes}` : ''}</span>
              <span className="tabular-nums">{formatBRL(i.total_item_price)}</span>
            </li>
          ))}
        </ul>
        <div className="mt-2 flex justify-between border-t border-slate-200 pt-2 text-xl font-black"><span>Total</span><span className="tabular-nums text-brasa">{formatBRL(order.remaining_balance)}</span></div>
      </div>

      <StuckClaimsPanel claims={claims} excludeKeys={[hold?.idempotency_key]} label={`Senha ${number}`} onReleased={refreshClaims} />
      <StoneRetainedPanel orderId={orderId} label={`Senha ${number}`} onReleased={refreshClaims} />
      <div className="mb-3 grid grid-cols-4 gap-2">
        {METHODS.map((m) => (
          <button key={m.key} onClick={() => setMethod(m.key)} className={`flex min-h-touch-lg flex-col items-center justify-center gap-1 rounded-xl text-sm font-bold ${method === m.key ? 'bg-ouro text-slate-950' : 'bg-surface text-slate-700'}`}>
            <m.icon className="h-5 w-5" /> {m.label}
            <kbd className="hidden text-[9px] font-mono text-slate-500 lg:block">{METHOD_KEY[m.key]}</kbd>
          </button>
        ))}
      </div>
      {method === 'CASH' ? (
        <input ref={cashRef} inputMode="decimal" value={cashGiven} onChange={(e) => setCashGiven(e.target.value.replace(/[^\d.,]/g, ''))} placeholder="Valor recebido (para troco)" className="mb-3 min-h-touch-lg w-full rounded-xl border border-slate-300 bg-base px-3 text-lg outline-none focus:border-ouro" />
      ) : external ? (
        <p className="mb-3 border border-slate-200 bg-surface p-3 text-sm text-slate-700">{EXTERNAL_HINT}</p>
      ) : (
        <div className="mb-3 grid grid-cols-2 gap-2">
          <button onClick={() => setChassis('STONE')} className={`min-h-touch-lg rounded-xl font-bold ${chassis === 'STONE' ? 'bg-stone text-white' : 'bg-base'}`}>SmartPOS Stone</button>
          <button onClick={() => setChassis('PAGBANK')} className={`min-h-touch-lg rounded-xl font-bold ${chassis === 'PAGBANK' ? 'bg-pagbank text-slate-950' : 'bg-base'}`}>SmartPOS PagBank</button>
        </div>
      )}

      {hold ? (
        <div className="mb-3 rounded-2xl border-2 border-ouro bg-ouro/10 p-3 text-sm">
          <p className="mb-2 font-bold text-brasa">{hold.reason}</p>
          {hold.code !== EXTERNAL_OTHER_AMOUNT_CODE && <p className="mb-2">Confira no extrato da maquininha se {formatBRL(hold.amount)} foi cobrado antes de receber de novo, em qualquer forma de pagamento. Se a maquininha mostra a transação aprovada, não cobre de novo: guarde o comprovante e chame o gerente.</p>}
          {isRefundHold(hold) ? (
            <RefundedAtTerminalButton hold={hold} label={`Senha ${number}`} size="md" onCleared={() => setHold(getReviewHold(orderId))} />
          ) : (
            <div className="grid gap-2">
              <Btn variant="success" block onClick={() => setConfirmOpen(true)}>Maquininha aprovou: registrar comprovante</Btn>
              <HoldNotChargedButton hold={hold} label={`Senha ${number}`} size="md" onCleared={() => setHold(getReviewHold(orderId))} />
            </div>
          )}
          <ConfirmReviewedChargeSheet
            open={confirmOpen}
            onClose={() => setConfirmOpen(false)}
            hold={hold}
            label={`Senha ${number}`}
            onHoldChanged={setHold}
            onSuccess={(outcome) => {
              setHold(getReviewHold(orderId));
              // O comprovante TEF já saiu da maquininha: imprime a senha e manda para a cozinha.
              if (outcome.closed) finishPaidPickup(orderId, chassis, null, null);
            }}
          />
        </div>
      ) : (
        <Btn block size="lg" variant="success" disabled={busy} onClick={() => void charge()}>{busy ? (method === 'CASH' ? 'Registrando…' : 'Aguardando a maquininha…') : `Cobrar ${formatBRL(order.remaining_balance)}`}</Btn>
      )}
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Btn variant="secondary" onClick={onDone}>Voltar (fica pendente)</Btn>
        <Btn variant="danger" disabled={busy || hold !== null} onClick={() => setVoidOpen(true)}>Cancelar senha</Btn>
      </div>

      <ManagerAuthSheet
        open={voidOpen}
        onClose={() => setVoidOpen(false)}
        title={`Cancelar senha ${number}`}
        summary={<span>Pedido de {formatBRL(order.total_amount)} sem pagamento. Os itens ficam cancelados e auditados.</span>}
        confirmLabel="Cancelar senha"
        onSubmit={(managerPin, reason) => useTcheStore.getState().voidPickupOrder(orderId, { managerPin, reason })}
        onSuccess={() => { setVoidOpen(false); toast.info(`Senha ${number} cancelada.`); onDone(); }}
      />
    </div>
  );
}

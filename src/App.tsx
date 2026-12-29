import { useEffect, useState } from 'react';
import { Ban, BarChart3, Beer, Bike, ChefHat, CloudOff, HelpCircle, LayoutGrid, LogOut, MonitorPlay, QrCode as QrIcon, RefreshCw, ShoppingBag, Smartphone, Ticket, Wallet } from 'lucide-react';
import { BrandLogo, BrandMark } from './components/Brand';
import { awaitPersisted, isDemoStore, selectCurrentUser, useTcheStore } from './store/useTcheStore';
import { useOnline } from './lib/useOnline';
import { useAndroidBack } from './lib/androidBack';
import { OfflineCloudBanner } from './components/OfflineCloudBanner';
import { recoverStoneUnresolved, useTerminalBus } from './lib/payments/drivers';
import { STONE_RETURN_NOT_COVERED, syncStoneCentral } from './lib/payments/stoneCentral';
import { getReviewHoldByKey, setReviewHold } from './lib/payments/reviewHolds';
import { settleRegisteredExternalHolds } from './lib/payments/externalRecovery';
import { LoginScreen } from './screens/LoginScreen';
import { HelpCenter } from './screens/HelpCenter';
import { TableMap } from './screens/TableMap';
import { OrderScreen } from './screens/OrderScreen';
import { CheckoutScreen } from './screens/CheckoutScreen';
import { KdsScreen } from './screens/KdsScreen';
import { SoldOutScreen } from './screens/SoldOutScreen';
import { QrMenuScreen } from './screens/QrMenuScreen';
import { BackOffice, useBackOfficeTabs } from './screens/BackOffice';
import { FichaRapidaScreen } from './screens/FichaRapidaScreen';
import { KegMonitorScreen } from './screens/KegMonitorScreen';
import { DeliveryScreen } from './screens/DeliveryScreen';
import { OrderBoardScreen } from './screens/OrderBoardScreen';
import { KioskScreen } from './screens/KioskScreen';
import { PickupCounterScreen } from './screens/PickupCounterScreen';
import { CashRegisterScreen } from './screens/CashRegisterScreen';
import { useCloudSync } from './lib/sync/useCloudSync';
import { setClaimAlertHandler } from './lib/payments/claimSupervisor';
import { SmartPosSimulator } from './components/SmartPosSimulator';
import { ExternalChargeSheet } from './components/ExternalChargeSheet';
import { MemoryOnlyBanner, UnsavedStorageBanner } from './components/UnsavedStorageBanner';
import { StorageGuard } from './components/StorageGuard';
import { requestPersistentStorage } from './lib/idbStorage';
import { PrintSimulatorModal } from './components/PrintSimulator';
import { ToastHost, toast } from './components/ui';
import { CloudStaleBanner } from './components/CloudStaleBanner';
import type { UserRole } from './types';
import { NAV_ACCESS, type NavKey } from './lib/navAccess';
import { useNavKeys } from './lib/plans/usePlan';

type View =
  | { name: 'map' }
  | { name: 'order'; orderId: string }
  | { name: 'checkout'; orderId: string }
  | { name: 'kds' }
  | { name: 'soldout' }
  | { name: 'qr' }
  | { name: 'pickup' }
  | { name: 'ficha' }
  | { name: 'chopp' }
  | { name: 'delivery' }
  | { name: 'board' }
  | { name: 'caixa' }
  | { name: 'backoffice' };

const NAV_ICON: Record<NavKey, typeof LayoutGrid> = {
  map: LayoutGrid, kds: ChefHat, soldout: Ban, caixa: Wallet, pickup: ShoppingBag, ficha: Ticket, chopp: Beer, qr: QrIcon, delivery: Bike, board: MonitorPlay, backoffice: BarChart3,
};
const NAV: Array<{ key: NavKey; label: string; icon: typeof LayoutGrid; roles: ReadonlyArray<UserRole> }> = NAV_ACCESS.map((n) => ({ ...n, icon: NAV_ICON[n.key] }));

/**
 * Mede o topo fixo (cabeçalho + faixa de contas paradas) e grava a altura em --equipe-topo no
 * <html>, para as barras fixas das telas ficarem logo abaixo dele (auditoria interna, rodada 8 do
 * PR #54). Sem ResizeObserver (testes), fica o valor padrão de 56 px de quem usa a variável.
 */
function useStickyTopHeight() {
  // Ref de função: o topo só existe depois do login, então o elemento chega e sai com a tela.
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const root = document.documentElement;
    const medir = () => root.style.setProperty('--equipe-topo', `${Math.round(el.getBoundingClientRect().height)}px`);
    medir();
    const ro = new ResizeObserver(medir);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--equipe-topo');
    };
  }, [el]);
  return setEl;
}

export default function App() {
  return (
    <>
      <AppBody />
      <StorageGuard />
    </>
  );
}

function AppBody() {
  const hydrated = useTcheStore((s) => s.hydrated);
  const user = useTcheStore(selectCurrentUser);
  const logout = useTcheStore((s) => s.logout);
  const outbox = useTcheStore((s) => s.outbox.length);
  const online = useOnline();
  const [picked, setView] = useState<View>({ name: 'map' });
  // Botões que o plano da loja libera. A tela aberta cuja função saiu do plano volta para o início (serviço em
  // aberto segura a tela: ver navKeysOf); a que entrou aparece sozinha, sem reiniciar o app.
  const planKeys = useNavKeys();
  // Perfil Cozinha entra direto no KDS; sem ele no plano, na lista de esgotados.
  const home: View = user?.role === 'KITCHEN' ? { name: planKeys.has('kds') ? 'kds' : 'soldout' } : { name: 'map' };
  const inPlan = picked.name === 'order' || picked.name === 'checkout' || planKeys.has(picked.name);
  const view = inPlan ? picked : home;
  useEffect(() => {
    if (!inPlan) setView(home);
  }, [inPlan]); // eslint-disable-line react-hooks/exhaustive-deps
  // Central de Ajuda aberta por cima da tela atual (a tela e o estado dela ficam como estavam).
  const [helpOpen, setHelpOpen] = useState(false);
  const backOfficeTabs = useBackOfficeTabs();
  // Etapa 0: envia a fila para o Supabase quando há internet e o aparelho está conectado.
  useCloudSync(online);
  const topRef = useStickyTopHeight();
  // Loja de verdade: pede ao navegador para não apagar os dados do app quando o aparelho ficar sem espaço.
  const demo = useTcheStore(isDemoStore);
  useEffect(() => {
    if (hydrated && !demo) void requestPersistentStorage();
  }, [hydrated, demo]);
  // Reserva liberada pelo gerente antes do pagamento chegar ao servidor (laço de sincronização): alerta na tela.
  useEffect(() => {
    setClaimAlertHandler((text) => toast.alert(`${text}`));
    return () => setClaimAlertHandler(null);
  }, []);

  // Maquininha Stone nativa: o que a ponte guardou sem desfecho gravado (reinício no meio da cobrança, retorno tardio)
  // vira trava de conferência da comanda; sem comanda, avisa o operador. Nada é apagado antes de gravar a trava.
  useEffect(() => {
    if (!hydrated) return;
    let lastOrphans = 0;
    let lastUnreadable = false;
    let running = false;
    const check = async () => {
      if (running) return;
      running = true;
      try {
        const { recovered, orphans, unreadable } = await recoverStoneUnresolved({
          hold: (h) => { setReviewHold(h); },
          // O pagamento inteiro (não só a chave): a recuperação só confirma o que bate em tudo com o retorno da Stone.
          findPayment: (k) => {
            const p = useTcheStore.getState().payments.find((x) => x.idempotency_key === k);
            return p ? { status: p.status, amount: p.amount, method: p.method, nsu: p.nsu, authorization_code: p.authorization_code, order_id: p.order_id, acquirer: p.acquirer, terminal_serial: p.terminal_serial } : null;
          },
          existingHold: (k) => getReviewHoldByKey(k),
          durable: awaitPersisted,
        });
        if (unreadable && !lastUnreadable) toast.alert('Não consegui ler as cobranças pendentes da Stone. Confira o extrato da maquininha antes de cobrar.');
        lastUnreadable = unreadable;
        if (recovered > 0) toast.alert(`${recovered} cobrança(s) da Stone sem desfecho gravado. Confira o comprovante e resolva na conta marcada.`);
        if (orphans.length > 0 && orphans.length !== lastOrphans) toast.alert(`${orphans.length} retorno(s) da Stone sem comanda guardados. Confira o extrato da maquininha.`);
        lastOrphans = orphans.length;
        // Rodada 13: o servidor fica sabendo da versão pendente de cada trava da Stone (ninguém libera a reserva em outro
        // aparelho; retorno tardio depois da liberação volta a reservar o valor).
        const { uncovered } = await syncStoneCentral();
        if (uncovered.length > 0) toast.alert(`${STONE_RETURN_NOT_COVERED}`);
      } catch {
        // Falha inesperada nesta rodada: as pendências continuam na ponte e a próxima rodada tenta de novo.
      } finally {
        running = false;
      }
    };
    void check();
    const t = setInterval(() => void check(), 30_000);
    return () => clearInterval(t);
  }, [hydrated]);

  // Maquininha separada: o app fechou depois de gravar o pagamento e antes de tirar a trava (ou a gravação demorou).
  useEffect(() => {
    if (!hydrated) return;
    const settle = () => void settleRegisteredExternalHolds();
    settle();
    const t = setInterval(settle, 30_000);
    return () => clearInterval(t);
  }, [hydrated]);

  // Quem entra começa na tela inicial do seu perfil.
  useEffect(() => {
    if (user) setView(home);
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Voltar do Android (APK): fecha a ajuda ou volta uma tela. Na tela inicial de quem entrou e no login, quem decide é o
  // app Android (dois toques saem). Janelas, telas de cobrança e totem respondem antes, cada um no seu componente.
  useAndroidBack(true, () => {
    if (helpOpen) {
      setHelpOpen(false);
      return true;
    }
    if (!hydrated || !user) return false;
    if (view.name === home.name) return false;
    setView(home);
    return true;
  }, true);

  if (!hydrated) {
    return (
      <div className="grid h-full place-items-center">
        <RefreshCw className="h-8 w-8 animate-spin text-brasa" />
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <MemoryOnlyBanner />
        <OfflineCloudBanner online={online} />
        {helpOpen ? <HelpCenter onClose={() => setHelpOpen(false)} /> : <LoginScreen onHelp={() => setHelpOpen(true)} />}
        <ToastHost />
      </>
    );
  }

  // Aparelho do totem: só a tela do cliente, sem menu da equipe (sair exige PIN de gerente).
  if (user.role === 'KIOSK') {
    return (
      <>
        <KioskScreen />
        <SmartPosSimulator />
        <ToastHost />
      </>
    );
  }

  const nav = NAV.filter((n) => (n.key === 'backoffice' ? backOfficeTabs.length > 0 : planKeys.has(n.key) && n.roles.includes(user.role)));
  const activeKey: NavKey = view.name === 'order' || view.name === 'checkout' ? 'map' : view.name;

  return (
    <div className="min-h-full pb-[72px] sm:pb-0">
      {/* Topo fixo: cabeçalho e, abaixo dele, a faixa de contas paradas (auditoria interna, rodada
          8 do PR #54). A altura vai para --equipe-topo, que a barra fixa da comanda usa para não
          ficar por baixo da faixa. */}
      <div ref={topRef} className="sticky top-0 z-30">
        <header className="relative flex h-14 items-center gap-2 border-b border-slate-200 bg-base/95 px-3 shadow-sm">
          {/* Faixa com as três cores da marca no topo de todas as telas da equipe */}
          <div aria-hidden className="absolute inset-x-0 top-0 flex h-1"><span className="flex-1 bg-brasa" /><span className="flex-1 bg-amarelo" /><span className="flex-1 bg-verde" /></div>
          <BrandMark className="h-9 w-9 2xl:hidden" />
          <BrandLogo className="hidden h-11 w-auto 2xl:block" />
          <div className="mr-auto leading-tight">
            <div className="font-black 2xl:hidden">Tchê<span className="text-brasa">Food</span></div>
            <div className="text-[9px] text-slate-500">{user.name} · {user.role === 'WAITER' ? 'Garçom' : user.role === 'MANAGER' ? 'Gerente' : user.role === 'OWNER' ? 'Proprietário' : user.role === 'KITCHEN' ? 'Cozinha' : 'Caixa'}</div>
          </div>
          <nav className="hidden gap-1 sm:flex">
            {nav.map((n) => (
              <button key={n.key} onClick={() => { setHelpOpen(false); setView({ name: n.key } as View); }} className={`flex min-h-touch items-center gap-2 rounded-xl px-3 text-sm font-bold ${activeKey === n.key ? 'bg-brasa text-white shadow' : 'text-slate-700 hover:bg-slate-100'}`}>
                <n.icon className="h-4 w-4" /> {n.label}
              </button>
            ))}
          </nav>
          <button aria-label="Central de ajuda" onClick={() => setHelpOpen(true)} className="grid h-11 w-11 place-items-center rounded-xl bg-surface text-slate-700" title="Central de ajuda">
            <HelpCircle className="h-5 w-5" />
          </button>
          <button aria-label="Abrir maquininha" onClick={() => useTerminalBus.getState().openSimulator()} className="grid h-11 w-11 place-items-center rounded-xl bg-surface text-verde" title="Maquininha / bobina">
            <Smartphone className="h-5 w-5" />
          </button>
          <span title={online ? `${outbox} evento(s) na fila de sincronização` : 'Offline: operando pela fila local'} className={`hidden items-center gap-1 rounded-lg px-2 py-1 text-[9px] font-bold md:inline-flex ${online ? 'bg-stone/15 text-verde' : 'bg-ouro/20 text-brasa'}`}>
            {online ? '●' : <CloudOff className="h-3 w-3" />} {online ? 'Online' : 'Offline'} · fila {outbox}
          </span>
          <button aria-label="Sair" onClick={() => { const r = logout(); if (!r.ok) toast.error(r.error); }}className="grid h-11 w-11 place-items-center rounded-xl bg-surface"><LogOut className="h-5 w-5" /></button>
        </header>
        <CloudStaleBanner />
      </div>
      <MemoryOnlyBanner underHeader />
      <UnsavedStorageBanner />
      <OfflineCloudBanner online={online} underHeader />

      <main>
        {helpOpen && <HelpCenter user={user} onClose={() => setHelpOpen(false)} />}
        {/* Escondida, não desmontada: abrir a ajuda no meio de uma cobrança não perde a tela. */}
        <div hidden={helpOpen}>
        {view.name === 'map' && <TableMap onOpenOrder={(orderId) => setView({ name: 'order', orderId })} />}
        {view.name === 'order' && (
          <OrderScreen orderId={view.orderId} onBack={() => setView({ name: 'map' })} onCheckout={(orderId) => setView({ name: 'checkout', orderId })} />
        )}
        {view.name === 'checkout' && (
          <CheckoutScreen orderId={view.orderId} onBack={() => setView({ name: 'order', orderId: view.orderId })} onClosed={() => setView({ name: 'map' })} />
        )}
        {view.name === 'kds' && <KdsScreen />}
        {view.name === 'soldout' && <SoldOutScreen />}
        {view.name === 'qr' && <QrMenuScreen />}
        {view.name === 'caixa' && <CashRegisterScreen />}
        {view.name === 'pickup' && <PickupCounterScreen />}
        {view.name === 'ficha' && <FichaRapidaScreen />}
        {view.name === 'chopp' && <KegMonitorScreen />}
        {view.name === 'delivery' && <DeliveryScreen />}
        {view.name === 'board' && <OrderBoardScreen />}
        {view.name === 'backoffice' && <BackOffice onExit={(name) => setView({ name } as View)} onOpenCheckout={(orderId) => setView({ name: 'checkout', orderId })} />}
        </div>
      </main>

      {nav.length > 1 && (
        <nav className="fixed inset-x-0 bottom-0 z-20 grid border-t border-slate-200 bg-base sm:hidden" style={{ gridTemplateColumns: `repeat(${nav.length}, 1fr)` }}>
          {nav.map((n) => (
            <button key={n.key} onClick={() => { setHelpOpen(false); setView({ name: n.key } as View); }} className={`flex min-h-[64px] flex-col items-center justify-center gap-1 text-xs font-bold ${activeKey === n.key ? 'text-brasa' : 'text-slate-500'}`}>
              <n.icon className="h-6 w-6" /> {n.label}
            </button>
          ))}
        </nav>
      )}

      <SmartPosSimulator />
      <ExternalChargeSheet />
      <PrintSimulatorModal />
      <ToastHost />
    </div>
  );
}

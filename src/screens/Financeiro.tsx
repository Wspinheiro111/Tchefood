/**
 * Retaguarda › Financeiro (etapa 1): contas a pagar e a receber, com parcelas, vencimento e baixa.
 * Tudo passa pela nuvem (db/schema_financeiro.sql): lançar, dar baixa e cancelar exigem internet,
 * e baixa e cancelamento pedem o PIN do gerente. Gerente e proprietário.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CalendarClock, CheckCircle2, Plus, RefreshCw, XCircle } from 'lucide-react';
import { Badge, Btn, Sheet, toast } from '../components/ui';
import { PinPad } from '../components/PinPad';
import { isManagerRole, selectCurrentUser, useTcheStore } from '../store/useTcheStore';
import { freshCloudConfig } from '../lib/sync/useCloudSync';
import type { FetchLike } from '../lib/sync/supabaseSync';
import { parseMoneyInput } from '../lib/cashRegister';
import { formatBRL, fromCents, toCents } from '../lib/money';
import { uuid } from '../lib/ids';
import {
  brasiliaToday, cancelTitle, categoryLabel, createTitles, discardGroup, FIN_METHOD_LABEL, FIN_OFFLINE, findGroup, fetchSummary, formatDay, isValidDay, listPage,
  MAX_INSTALLMENTS, PAYABLE_CATEGORIES, RECEIVABLE_CATEGORIES, settleTitle, situationOf, splitInstallments,
  type FinCategory, type FinCursor, type FinFilter, type FinKind, type FinMethod, type FinReader, type FinSituation, type FinSummary, type FinTitle,
} from '../lib/financeiro';
import { clearPending, loadPending, savePending, type FinPendingIntent } from '../lib/finPending';

const browserFetch: FetchLike = (url, init) => fetch(url, init);

const input = 'min-h-touch w-full rounded-xl border border-slate-300 bg-base px-3 outline-none focus:border-ouro';

const SITUATION: Record<FinSituation, { label: string; cls: string }> = {
  OVERDUE: { label: 'Vencida', cls: 'bg-rose-100 text-rose-700' },
  DUE_TODAY: { label: 'Vence hoje', cls: 'bg-amber-100 text-amber-800' },
  OPEN: { label: 'Em aberto', cls: 'bg-slate-100 text-slate-700' },
  PAID: { label: 'Baixada', cls: 'bg-emerald-100 text-emerald-700' },
  CANCELED: { label: 'Cancelada', cls: 'bg-slate-200 text-slate-500' },
};

type ReloadResult = 'ok' | 'failed' | 'stale';

type Filter = FinFilter;
const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: 'OPEN', label: 'Em aberto' },
  { key: 'OVERDUE', label: 'Vencidas' },
  { key: 'PAID', label: 'Baixadas' },
  { key: 'CANCELED', label: 'Canceladas' },
  { key: 'ALL', label: 'Todas' },
];

/** Tela do financeiro: nada é consultado antes de a nuvem conferir o PIN do gerente (a tabela não é lida direto). */
export function Financeiro() {
  const user = useTcheStore(selectCurrentUser);
  const cloud = useTcheStore((s) => s.cloud);
  const tenantId = useTcheStore((s) => s.tenant.id);
  const canUse = isManagerRole(user?.role);
  // O PIN que abriu a tela fica só na memória, só para esta loja e este operador; sair da tela o descarta.
  const [session, setSession] = useState<{ pin: string; userId: string; tenantId: string } | null>(null);
  const reader: FinReader | null = session && user && session.userId === user.id && session.tenantId === tenantId ? { staff_id: user.id, manager_pin: session.pin } : null;

  if (!canUse || !user) return <p className="p-4 text-sm text-slate-600">O financeiro é só do gerente e do proprietário.</p>;
  if (!cloud) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-base p-5 text-sm">
        <h3 className="font-black">Financeiro</h3>
        <p className="mt-2 text-slate-600">{FIN_OFFLINE} Conecte a loja à nuvem em Retaguarda › Nuvem.</p>
      </div>
    );
  }
  if (!reader) return <FinGate staffId={user.id} onOpen={(pin) => setSession({ pin, userId: user.id, tenantId })} />;
  return <FinBody key={`${user.id}:${tenantId}`} reader={reader} tenantId={tenantId} onLocked={() => setSession(null)} />;
}

function FinGate({ staffId, onOpen }: { staffId: string; onOpen: (pin: string) => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const submit = async (value: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const cfg = await freshCloudConfig();
      if (!cfg) return setError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      const r = await fetchSummary(cfg, { kind: 'PAYABLE', staff_id: staffId, manager_pin: value }, browserFetch);
      if (!r.ok) {
        setPin('');
        return setError(r.message);
      }
      onOpen(value);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto max-w-xs rounded-2xl border border-slate-200 bg-base p-5 text-sm">
      <h3 className="text-center font-black">Financeiro</h3>
      <p className="my-2 text-center text-slate-600">Digite o PIN do gerente para ver as contas.</p>
      <PinPad value={pin} onChange={(v) => { setPin(v); setError(null); }} onComplete={(v) => void submit(v)} disabled={busy} error={Boolean(error)} compact label="PIN do gerente" />
      {error && <p role="alert" className="mt-2 text-center font-semibold text-rose-700">{error}</p>}
    </div>
  );
}

function FinBody({ reader, tenantId, onLocked }: { reader: FinReader; tenantId: string; onLocked: () => void }) {
  const [kind, setKind] = useState<FinKind>('PAYABLE');
  const [filter, setFilter] = useState<Filter>('OPEN');
  const [titles, setTitles] = useState<FinTitle[]>([]);
  const [next, setNext] = useState<FinCursor | null>(null);
  const [summary, setSummary] = useState<FinSummary | null>(null);
  // Marca da versão da lista na tela (a do banco no momento em que as linhas foram lidas).
  const listRev = useRef<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  // Para qual lançamento em dúvida o formulário foi aberto (null: lançamento novo). Se isso mudar com o formulário aberto, ele fecha.
  const [sheetFor, setSheetFor] = useState<string | null>(null);
  const [settling, setSettling] = useState<FinTitle | null>(null);
  const [canceling, setCanceling] = useState<FinTitle | null>(null);
  const [pending, setPending] = useState<FinPendingIntent | null>(() => loadPending(tenantId));
  const lockRef = useRef(onLocked);
  lockRef.current = onLocked;
  // Cada leitura tem um número: a resposta de uma leitura velha (ou de outra loja) não entra.
  const loadGen = useRef(0);
  // O dia de Brasília anda sozinho (meia-noite e volta do aplicativo): vencidas, "hoje" e o mês se refazem.
  const [today, setToday] = useState(brasiliaToday);
  useEffect(() => {
    const tick = () => setToday((d) => {
      const n = brasiliaToday();
      return n === d ? d : n;
    });
    const timer = window.setInterval(tick, 30_000);
    const onVisible = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', tick);
    };
  }, []);

  const reload = useCallback(async (): Promise<ReloadResult> => {
    const gen = ++loadGen.current;
    setLoading(true);
    setLoadError(null);
    setNotice(null); // o aviso de uma atualização anterior não pode ficar ao lado do resultado desta
    const cfg = await freshCloudConfig();
    if (gen !== loadGen.current) return 'stale';
    if (!cfg) {
      setLoading(false);
      setLoadError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      return 'failed';
    }
    // Resumo e lista são duas leituras: só valem juntas se trouxerem a mesma marca (a mesma versão do banco). Senão, lê de novo.
    let sum = await fetchSummary(cfg, { ...reader, kind }, browserFetch);
    let page = await listPage(cfg, { ...reader, kind, filter, after: null }, browserFetch);
    for (let tries = 0; tries < 3 && sum.ok && page.ok && sum.value.rev !== page.value.rev; tries++) {
      if (gen !== loadGen.current) return 'stale';
      [sum, page] = await Promise.all([fetchSummary(cfg, { ...reader, kind }, browserFetch), listPage(cfg, { ...reader, kind, filter, after: null }, browserFetch)]);
    }
    if (gen !== loadGen.current || useTcheStore.getState().tenant.id !== tenantId) return 'stale';
    setLoading(false);
    if ((!sum.ok && sum.refused) || (!page.ok && page.refused && page.code === 'TCHEFOOD_PIN_RECUSADO')) { lockRef.current(); return 'failed'; }
    if (!sum.ok) { setLoadError(sum.message); return 'failed'; }
    if (!page.ok) { setLoadError(page.message); return 'failed'; }
    if (sum.value.rev !== page.value.rev) { setLoadError('As contas estão mudando em outro aparelho neste momento. Toque em Atualizar.'); return 'failed'; }
    listRev.current = page.value.rev;
    setSummary(sum.value);
    setTitles(page.value.titles);
    setNext(page.value.next);
    setNotice(page.value.skipped > 0 ? `${page.value.skipped} lançamento(s) não puderam ser lidos neste aparelho. Atualize o aplicativo.` : null);
    return 'ok';
  }, [reader.staff_id, reader.manager_pin, kind, filter, tenantId, today]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setTitles([]);
    setNext(null);
    setSummary(null);
    listRev.current = null;
    void reload();
  }, [reload]);

  const loadMore = async () => {
    if (!next || loading) return;
    const gen = loadGen.current;
    setLoading(true);
    setLoadError(null);
    setNotice(null); // nem o aviso nem o erro de uma leitura anterior ficam ao lado do resultado desta
    const cfg = await freshCloudConfig();
    if (!cfg) {
      setLoading(false);
      return setLoadError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
    }
    const [page, sum] = await Promise.all([
      listPage(cfg, { ...reader, kind, filter, after: next }, browserFetch),
      fetchSummary(cfg, { ...reader, kind }, browserFetch),
    ]);
    if (gen !== loadGen.current) return;
    setLoading(false);
    if (!page.ok) return page.refused && page.code === 'TCHEFOOD_PIN_RECUSADO' ? lockRef.current() : setLoadError(page.message);
    if (!sum.ok) {
      // Sem o resumo não dá para saber se outro aparelho mexeu nas contas: não junta a página e não mostra total velho como atual.
      if (sum.refused) return lockRef.current();
      setSummary(null);
      setNotice(null);
      return setLoadError(`Não deu para conferir se as contas mudaram em outro aparelho (${sum.message}). Toque em Atualizar.`);
    }
    if (listRev.current === null || page.value.rev !== listRev.current || sum.value.rev !== listRev.current) {
      // Outro aparelho lançou, baixou ou cancelou desde que a lista foi lida (ou a marca se perdeu): as contas já carregadas podem estar velhas,
      // inclusive as que saíram do filtro. Refaz a lista em vez de juntar.
      return void reload().then((r) => {
        if (r === 'ok') return setNotice('As contas mudaram em outro aparelho; a lista foi atualizada.');
        if (r === 'failed') {
          // A lista antiga continua na tela, mas não é mais confiável: sem aviso de sucesso e sem total velho como atual.
          listRev.current = null;
          setSummary(null);
          setNotice(null);
          setLoadError((e) => e ?? 'As contas mudaram em outro aparelho e não deu para atualizar a lista. Toque em Atualizar.');
        }
      });
    }
    setSummary(sum.value);
    // Parcela já carregada que reaparece (mudou de estado em outro aparelho): vale a versão nova, uma vez só.
    setTitles((old) => {
      const fresh = new Map(page.value.titles.map((t) => [t.id, t]));
      return [...old.map((o) => fresh.get(o.id) ?? o), ...page.value.titles.filter((t) => !old.some((o) => o.id === t.id))];
    });
    setNext(page.value.next);
  };

  // Retornos que chegam depois (conferência, baixa, cancelamento) recarregam a visão de AGORA, não a que estava aberta ao começar.
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const refreshPending = () => setPending(loadPending(tenantId));
  // O formulário só vale para o lançamento para o qual foi aberto: se outra aba resolveu ou trocou a pendência, ele fecha
  // e o gerente precisa conferir a pendência que ficou.
  const sheetMatches = (pending?.group_id ?? null) === sheetFor;
  useEffect(() => {
    if (newOpen && !sheetMatches) {
      setNewOpen(false);
      setNotice('O lançamento em dúvida mudou em outro aparelho. Confira de novo antes de repetir.');
    }
  }, [newOpen, sheetMatches]);
  // Outra aba deixou (ou resolveu) um lançamento em dúvida: esta tela acompanha.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (!e.key || e.key.startsWith('tchefood.fin.pending.')) setPending(loadPending(tenantId)); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [tenantId]);
  const payable = kind === 'PAYABLE';
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="Tipo de conta" className="flex rounded-xl bg-surface p-1">
          {(['PAYABLE', 'RECEIVABLE'] as const).map((k) => (
            <button key={k} role="tab" aria-selected={kind === k} onClick={() => setKind(k)} className={`min-h-touch rounded-lg px-4 font-bold ${kind === k ? 'bg-ouro text-slate-950' : 'text-slate-700'}`}>
              {k === 'PAYABLE' ? 'A pagar' : 'A receber'}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <Btn variant="secondary" onClick={() => void reload()} disabled={loading} aria-label="Atualizar"><RefreshCw className={`mr-1 inline h-4 w-4 ${loading ? 'animate-spin' : ''}`} />Atualizar</Btn>
          <Btn variant="gold" onClick={() => { setSheetFor(null); setNewOpen(true); }} disabled={pending !== null}><Plus className="mr-1 inline h-4 w-4" />Novo lançamento</Btn>
        </div>
      </div>

      {pending && <PendingBanner key={`${pending.tenant_id}:${pending.group_id}`} pending={pending} reader={reader} onResolved={() => { refreshPending(); void reloadRef.current(); }} onRetry={() => { setSheetFor(pending.group_id); setNewOpen(true); }} />}
      {loadError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">{loadError}</p>}
      {notice && <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">{notice}</p>}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label="Resumo">
        <Card label={payable ? 'Total a pagar' : 'Total a receber'} value={summary?.openCents ?? null} />
        <Card label="Vencidas" value={summary?.overdueCents ?? null} tone={summary && summary.overdueCount > 0 ? 'text-rose-700' : undefined} hint={summary && summary.overdueCount > 0 ? `${summary.overdueCount} parcela(s)` : undefined} />
        <Card label="Vencem hoje" value={summary?.todayCents ?? null} />
        <Card label="Próximos 7 dias" value={summary?.nextSevenCents ?? null} />
        <Card label={payable ? 'Pago no mês' : 'Recebido no mês'} value={summary?.settledMonthCents ?? null} tone="text-verde" />
      </div>

      <div className="scroll-thin -mx-1 flex gap-2 overflow-x-auto px-1">
        {FILTERS.map((f) => (
          <button key={f.key} onClick={() => setFilter(f.key)} aria-pressed={filter === f.key} className={`min-h-touch shrink-0 rounded-xl px-3 text-sm font-bold ${filter === f.key ? 'bg-slate-900 text-white' : 'bg-surface text-slate-700'}`}>
            {f.label}
          </button>
        ))}
      </div>

      {titles.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
          {loading ? 'Carregando…' : `Nenhuma conta ${payable ? 'a pagar' : 'a receber'} neste filtro.`}
        </p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-base">
          {titles.map((t) => {
            const sit = situationOf(t, today);
            return (
              <li key={t.id} className="flex flex-wrap items-center gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold">{t.description}</span>
                    {t.installments_total > 1 && <span className="text-xs text-slate-500">parcela {t.installment_no}/{t.installments_total}</span>}
                    <Badge className={SITUATION[sit].cls}>{SITUATION[sit].label}</Badge>
                  </div>
                  <div className="text-xs text-slate-500">
                    {categoryLabel(t.kind, t.category)}{t.party_name ? ` · ${t.party_name}` : ''} · vence {formatDay(t.due_date)}
                    {t.status === 'PAID' && t.paid_on && t.paid_method ? ` · ${payable ? 'pago' : 'recebido'} em ${formatDay(t.paid_on)} (${FIN_METHOD_LABEL[t.paid_method]})` : ''}
                    {t.status === 'CANCELED' && t.cancel_reason ? ` · motivo: ${t.cancel_reason}` : ''}
                  </div>
                </div>
                <div className="text-right font-black tabular-nums">{formatBRL(t.amount)}</div>
                {t.status === 'OPEN' && (
                  <div className="flex gap-2">
                    <Btn variant="success" size="md" onClick={() => setSettling(t)}><CheckCircle2 className="mr-1 inline h-4 w-4" />{payable ? 'Pagar' : 'Receber'}</Btn>
                    <Btn variant="danger" size="md" onClick={() => setCanceling(t)} aria-label={`Cancelar ${t.description}`}><XCircle className="inline h-4 w-4" /></Btn>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {next && (
        <div className="text-center">
          <Btn variant="secondary" onClick={() => void loadMore()} disabled={loading}>Carregar mais contas</Btn>
        </div>
      )}
      <p className="flex items-start gap-2 text-xs text-slate-500">
        <CalendarClock className="mt-0.5 h-4 w-4 shrink-0" />
        Pagar em dinheiro da gaveta do caixa continua sendo uma sangria no Caixa; aqui você só registra a baixa da conta.
      </p>

      <NewTitleSheet
        open={newOpen && sheetMatches}
        kind={pending?.kind ?? kind}
        pending={pending}
        tenantId={tenantId}
        onClose={() => { setNewOpen(false); refreshPending(); }}
        onCreated={() => { setNewOpen(false); refreshPending(); void reloadRef.current(); }}
        staffId={reader.staff_id}
      />
      <SettleSheet title={settling} today={today} onClose={() => setSettling(null)} onDone={() => { setSettling(null); void reloadRef.current(); }} staffId={reader.staff_id} />
      <CancelSheet title={canceling} onClose={() => setCanceling(null)} onDone={() => { setCanceling(null); void reloadRef.current(); }} staffId={reader.staff_id} />
    </div>
  );
}

/** Lançamento sem resposta da nuvem: confere se foi gravado antes de qualquer nova tentativa (que reusa o mesmo identificador). */
function PendingBanner({ pending, reader, onResolved, onRetry }: { pending: FinPendingIntent; reader: FinReader; onResolved: () => void; onRetry: () => void }) {
  const [busy, setBusy] = useState(false);
  const [checkedEmpty, setCheckedEmpty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const total = pending.installments.reduce((n, p) => n + toCents(p.amount), 0);
  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      const cfg = await freshCloudConfig();
      if (!cfg) return setError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      const r = await findGroup(cfg, { ...reader, group_id: pending.group_id }, browserFetch);
      if (!r.ok) return setError(r.message);
      if (r.value.length > 0) {
        clearPending(pending.tenant_id, pending.group_id);
        toast.success('O lançamento já estava gravado na nuvem.');
        return onResolved();
      }
      setCheckedEmpty(true);
    } finally {
      setBusy(false);
    }
  };
  // Descarte definitivo no servidor (mesma trava da criação): só apaga a pendência daqui depois da confirmação.
  const discard = async () => {
    setBusy(true);
    setError(null);
    try {
      const cfg = await freshCloudConfig();
      if (!cfg) return setError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      const r = await discardGroup(cfg, { ...reader, group_id: pending.group_id }, browserFetch);
      if (!r.ok) return setError(r.message);
      clearPending(pending.tenant_id, pending.group_id);
      toast.success(r.value.outcome === 'EXISTS' ? 'O lançamento já estava gravado na nuvem; nada foi descartado.' : 'Lançamento descartado.');
      onResolved();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="status" className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      <p><b>Um lançamento ficou sem resposta da nuvem:</b> {pending.description} · {formatBRL(fromCents(total))}{pending.installments.length > 1 ? ` em ${pending.installments.length} parcelas` : ''}. Confira antes de lançar de novo, para não ficar em duplicidade.</p>
      {checkedEmpty && <p>A nuvem não tem esse lançamento. Repita com o PIN (o mesmo lançamento, sem duplicar) ou descarte.</p>}
      {error && <p role="alert" className="font-semibold text-rose-700">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Btn variant="secondary" onClick={() => void check()} disabled={busy}>Conferir na nuvem</Btn>
        {checkedEmpty && <Btn variant="gold" onClick={() => { setCheckedEmpty(false); onRetry(); }}>Repetir o lançamento</Btn>}
        {checkedEmpty && <Btn variant="danger" onClick={() => void discard()} disabled={busy}>Descartar</Btn>}
      </div>
    </div>
  );
}

function Card({ label, value, hint, tone = 'text-slate-900' }: { label: string; value: number | null; hint?: string | undefined; tone?: string | undefined }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-base p-3">
      <div className="text-xs font-bold uppercase text-slate-500">{label}</div>
      <div className={`text-xl font-black tabular-nums ${tone}`}>{value === null ? '—' : formatBRL(fromCents(value))}</div>
      {hint && <div className="text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Novo lançamento
// ---------------------------------------------------------------------------
function NewTitleSheet({ open, kind, pending, tenantId, onClose, onCreated, staffId }: { open: boolean; kind: FinKind; pending: FinPendingIntent | null; tenantId: string; onClose: () => void; onCreated: () => void; staffId: string | null }) {
  const suppliers = useTcheStore((s) => s.suppliers);
  const categories = kind === 'PAYABLE' ? PAYABLE_CATEGORIES : RECEIVABLE_CATEGORIES;
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<string>(kind === 'PAYABLE' ? 'SUPPLIES' : 'HOUSE_ACCOUNT');
  const [party, setParty] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [total, setTotal] = useState('');
  const [count, setCount] = useState('1');
  const [firstDue, setFirstDue] = useState(brasiliaToday());
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  // O identificador vale por lançamento. Se a resposta se perde, ele fica guardado com os dados (sem o PIN): repetir usa o
  // mesmo identificador e a nuvem devolve o que já gravou, em vez de lançar de novo.
  const groupId = useRef(uuid());

  useEffect(() => {
    if (!open) return;
    setDescription('');
    setCategory(kind === 'PAYABLE' ? 'SUPPLIES' : 'HOUSE_ACCOUNT');
    setParty('');
    setSupplierId('');
    setTotal('');
    setCount('1');
    setFirstDue(brasiliaToday());
    setPin('');
    setError(null);
    groupId.current = pending ? pending.group_id : uuid();
  }, [open, kind, pending]);

  const amount = parseMoneyInput(total);
  const n = Number(count);
  const planFromFields = useMemo(() => {
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(n) || n < 1 || n > MAX_INSTALLMENTS || !isValidDay(firstDue)) return null;
    try {
      return splitInstallments(amount, n, firstDue);
    } catch {
      return null;
    }
  }, [amount, n, firstDue]);
  // Repetindo um lançamento sem resposta: vale exatamente o que foi enviado antes.
  const plan = pending ? pending.installments : planFromFields;
  const myTenantSuppliers = suppliers.filter((s) => s.tenant_id === tenantId);
  const valid = pending ? true : description.trim().length >= 3 && plan !== null;

  const submit = async (value: string) => {
    if (!valid || !plan || !staffId || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      // A intenção inteira (com o identificador) é montada ANTES do primeiro await: um evento de outra aba durante a
      // renovação da sessão pode trocar `pending` e `groupId`, mas não muda o que este envio já decidiu.
      const intent: FinPendingIntent = pending ?? {
        v: 1, tenant_id: tenantId, staff_id: staffId, group_id: groupId.current, kind, description: description.trim(),
        category: category as FinCategory, party_name: party.trim() || null,
        supplier_id: kind === 'PAYABLE' && supplierId ? supplierId : null, installments: plan, saved_at: new Date().toISOString(),
      };
      const repeating = pending !== null;
      const cfg = await freshCloudConfig();
      if (!cfg) return setError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      // Guarda a intenção ANTES de enviar: se a resposta se perder, o aparelho sabe o que ficou em dúvida.
      if (!savePending(intent)) return setError('Este aparelho não conseguiu guardar o lançamento para conferir depois. Libere o armazenamento do navegador e tente de novo.');
      const r = await createTitles(cfg, {
        group_id: intent.group_id,
        kind: intent.kind,
        description: intent.description,
        category: intent.category,
        party_name: intent.party_name,
        supplier_id: intent.supplier_id,
        installments: intent.installments,
        staff_id: staffId,
        manager_pin: value,
      }, browserFetch);
      if (!r.ok) {
        setPin('');
        if (!r.refused) {
          // A nuvem pode ter gravado: nada de lançar de novo agora. O aviso na tela pede a conferência.
          toast.error('A nuvem não respondeu. Confira o lançamento antes de repetir.');
          return onClose();
        }
        // Recusa da nuvem (PIN, dado inválido): nada foi gravado. Repetindo um lançamento antigo, o pendente fica até conferir.
        if (!repeating) clearPending(tenantId, intent.group_id);
        return setError(r.message);
      }
      clearPending(tenantId, intent.group_id);
      toast.success(plan.length > 1 ? `${plan.length} parcelas lançadas.` : 'Lançamento feito.');
      onCreated();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={kind === 'PAYABLE' ? 'Nova conta a pagar' : 'Nova conta a receber'}
    >
      <div className="space-y-3">
        {pending ? (
          <div className="space-y-2 text-sm">
            <p><b>{pending.description}</b> · {categoryLabel(pending.kind, pending.category)}{pending.party_name ? ` · ${pending.party_name}` : ''}</p>
            <ul className="max-h-40 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200" aria-label="Parcelas do lançamento sem resposta">
              {pending.installments.map((p, i) => (
                <li key={i} className="flex justify-between px-3 py-1.5"><span>{i + 1}/{pending.installments.length} · {formatDay(p.due_date)}</span><span className="tabular-nums">{formatBRL(p.amount)}</span></li>
              ))}
            </ul>
            <p className="text-xs text-slate-500">É o mesmo lançamento que ficou sem resposta: se a nuvem já tiver gravado, ela devolve o gravado, sem duplicar.</p>
          </div>
        ) : (
          <>
        <label className="block text-sm font-semibold">Descrição
          <input className={`${input} mt-1`} value={description} maxLength={120} placeholder={kind === 'PAYABLE' ? 'Ex.: Aluguel de dezembro' : 'Ex.: Fiado do João'} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label className="block text-sm font-semibold">Categoria
          <select className={`${input} mt-1`} value={category} onChange={(e) => setCategory(e.target.value)}>
            {Object.entries(categories).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </label>
        <label className="block text-sm font-semibold">{kind === 'PAYABLE' ? 'Quem recebe (opcional)' : 'Quem deve (opcional)'}
          <input className={`${input} mt-1`} value={party} maxLength={120} onChange={(e) => setParty(e.target.value)} />
        </label>
        {kind === 'PAYABLE' && myTenantSuppliers.length > 0 && (
          <label className="block text-sm font-semibold">Fornecedor cadastrado (opcional)
            <select className={`${input} mt-1`} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">Nenhum</option>
              {myTenantSuppliers.map((s) => <option key={s.id} value={s.id}>{s.trade_name ?? s.legal_name}</option>)}
            </select>
          </label>
        )}
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm font-semibold">Valor total (R$)
            <input inputMode="decimal" className={`${input} mt-1 text-right`} value={total} placeholder="0,00" onChange={(e) => setTotal(e.target.value)} />
          </label>
          <label className="block text-sm font-semibold">Parcelas (1 a {MAX_INSTALLMENTS})
            <input inputMode="numeric" className={`${input} mt-1 text-right`} value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, '').slice(0, 2))} />
          </label>
        </div>
        <label className="block text-sm font-semibold">Primeiro vencimento
          <input type="date" className={`${input} mt-1`} value={firstDue} onChange={(e) => setFirstDue(e.target.value)} />
        </label>
        {plan && plan.length > 1 && (
          <ul className="max-h-40 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 text-sm" aria-label="Parcelas">
            {plan.map((p, i) => (
              <li key={i} className="flex justify-between px-3 py-1.5"><span>{i + 1}/{plan.length} · {formatDay(p.due_date)}</span><span className="tabular-nums">{formatBRL(p.amount)}</span></li>
            ))}
          </ul>
        )}
        {!plan && total !== '' && <p className="flex items-center gap-1 text-xs text-amber-700"><AlertTriangle className="h-4 w-4" />Confira o valor, as parcelas e o vencimento.</p>}
        <p className="text-xs text-slate-500">Os vencimentos seguem o mesmo dia de cada mês; em mês mais curto, vai para o último dia.</p>
          </>
        )}
        <div className="border-t border-slate-200 pt-3">
          <p className="mb-2 text-center text-sm font-semibold">{valid ? (pending ? 'PIN do gerente para repetir o lançamento' : 'PIN do gerente para lançar') : 'Preencha os dados para liberar o PIN'}</p>
          <PinPad value={pin} onChange={(v) => { setPin(v); setError(null); }} onComplete={(v) => void submit(v)} disabled={!valid || busy} error={Boolean(error)} compact label="PIN do gerente" />
          {error && <p role="alert" className="mt-2 text-center text-sm font-semibold text-rose-700">{error}</p>}
        </div>
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------------------
// Baixa e cancelamento (PIN do gerente)
// ---------------------------------------------------------------------------
function SettleSheet({ title, today, onClose, onDone, staffId }: { title: FinTitle | null; today: string; onClose: () => void; onDone: () => void; staffId: string | null }) {
  const [paidOn, setPaidOn] = useState(today);
  const [method, setMethod] = useState<FinMethod>('PIX');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    if (!title) return;
    setPaidOn(brasiliaToday());
    setMethod('PIX');
    setPin('');
    setError(null);
  }, [title]);

  const submit = async (value: string) => {
    if (!title || !staffId || busyRef.current) return;
    if (!isValidDay(paidOn) || paidOn > brasiliaToday()) {
      setPin('');
      return setError('A data da baixa não pode ser futura.');
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const cfg = await freshCloudConfig();
      if (!cfg) return setError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      const r = await settleTitle(cfg, { title_id: title.id, paid_on: paidOn, method, staff_id: staffId, manager_pin: value }, browserFetch);
      if (!r.ok) {
        setPin('');
        return setError(r.refused ? r.message : `${r.message} Tente de novo: a baixa não é duplicada.`);
      }
      toast.success(title.kind === 'PAYABLE' ? 'Conta paga.' : 'Conta recebida.');
      onDone();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Sheet open={title !== null} onClose={onClose} title={title?.kind === 'PAYABLE' ? 'Pagar conta' : 'Receber conta'}>
      {title && (
        <div className="space-y-3">
          <p className="text-sm"><b>{title.description}</b>{title.installments_total > 1 ? ` · parcela ${title.installment_no}/${title.installments_total}` : ''}<br />Vence {formatDay(title.due_date)} · <b>{formatBRL(title.amount)}</b></p>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm font-semibold">{title.kind === 'PAYABLE' ? 'Pago em' : 'Recebido em'}
              <input type="date" className={`${input} mt-1`} value={paidOn} max={today} onChange={(e) => setPaidOn(e.target.value)} />
            </label>
            <label className="block text-sm font-semibold">Forma
              <select className={`${input} mt-1`} value={method} onChange={(e) => setMethod(e.target.value as FinMethod)}>
                {Object.entries(FIN_METHOD_LABEL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
              </select>
            </label>
          </div>
          <p className="text-xs text-slate-500">Digite o PIN do gerente para confirmar a baixa do valor inteiro da parcela.</p>
          <PinPad value={pin} onChange={(v) => { setPin(v); setError(null); }} onComplete={(v) => void submit(v)} disabled={busy} error={Boolean(error)} compact label="PIN do gerente" />
          {error && <p role="alert" className="text-center text-sm font-semibold text-rose-700">{error}</p>}
        </div>
      )}
    </Sheet>
  );
}

function CancelSheet({ title, onClose, onDone, staffId }: { title: FinTitle | null; onClose: () => void; onDone: () => void; staffId: string | null }) {
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    if (!title) return;
    setReason('');
    setPin('');
    setError(null);
  }, [title]);

  const reasonOk = reason.trim().length >= 5 && reason.trim().length <= 300;
  const submit = async (value: string) => {
    if (!title || !staffId || busyRef.current) return;
    if (!reasonOk) {
      setPin('');
      return setError('Escreva o motivo do cancelamento (mínimo 5 letras).');
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const cfg = await freshCloudConfig();
      if (!cfg) return setError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      const r = await cancelTitle(cfg, { title_id: title.id, reason: reason.trim(), staff_id: staffId, manager_pin: value }, browserFetch);
      if (!r.ok) {
        setPin('');
        return setError(r.refused ? r.message : `${r.message} Tente de novo: o cancelamento não é duplicado.`);
      }
      toast.success('Conta cancelada.');
      onDone();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Sheet open={title !== null} onClose={onClose} title="Cancelar conta" tone="danger">
      {title && (
        <div className="space-y-3">
          <p className="text-sm"><b>{title.description}</b> · vence {formatDay(title.due_date)} · <b>{formatBRL(title.amount)}</b><br />Cancelar não apaga: a conta fica na lista como cancelada, com o motivo e o gerente.</p>
          <label className="block text-sm font-semibold">Motivo
            <input className={`${input} mt-1`} value={reason} maxLength={300} placeholder="Ex.: lançada em duplicidade" onChange={(e) => { setReason(e.target.value); setError(null); }} />
          </label>
          <PinPad value={pin} onChange={(v) => { setPin(v); setError(null); }} onComplete={(v) => void submit(v)} disabled={busy} error={Boolean(error)} compact label="PIN do gerente" />
          {error && <p role="alert" className="text-center text-sm font-semibold text-rose-700">{error}</p>}
        </div>
      )}
    </Sheet>
  );
}

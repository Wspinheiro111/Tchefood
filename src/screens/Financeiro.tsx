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
import { formatBRL, fromCents } from '../lib/money';
import { uuid } from '../lib/ids';
import {
  brasiliaToday, cancelTitle, categoryLabel, createTitles, FIN_METHOD_LABEL, FIN_OFFLINE, formatDay, isValidDay, listTitles,
  MAX_INSTALLMENTS, PAYABLE_CATEGORIES, RECEIVABLE_CATEGORIES, settleTitle, situationOf, sortTitles, splitInstallments, summarize,
  type FinCategory, type FinKind, type FinMethod, type FinSituation, type FinTitle,
} from '../lib/financeiro';

const browserFetch: FetchLike = (url, init) => fetch(url, init);

const input = 'min-h-touch w-full rounded-xl border border-slate-300 bg-base px-3 outline-none focus:border-ouro';

const SITUATION: Record<FinSituation, { label: string; cls: string }> = {
  OVERDUE: { label: 'Vencida', cls: 'bg-rose-100 text-rose-700' },
  DUE_TODAY: { label: 'Vence hoje', cls: 'bg-amber-100 text-amber-800' },
  OPEN: { label: 'Em aberto', cls: 'bg-slate-100 text-slate-700' },
  PAID: { label: 'Baixada', cls: 'bg-emerald-100 text-emerald-700' },
  CANCELED: { label: 'Cancelada', cls: 'bg-slate-200 text-slate-500' },
};

type Filter = 'OPEN' | 'OVERDUE' | 'PAID' | 'CANCELED' | 'ALL';
const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: 'OPEN', label: 'Em aberto' },
  { key: 'OVERDUE', label: 'Vencidas' },
  { key: 'PAID', label: 'Baixadas' },
  { key: 'CANCELED', label: 'Canceladas' },
  { key: 'ALL', label: 'Todas' },
];

export function Financeiro() {
  const user = useTcheStore(selectCurrentUser);
  const cloud = useTcheStore((s) => s.cloud);
  const tenantId = useTcheStore((s) => s.tenant.id);
  const canUse = isManagerRole(user?.role);
  const [kind, setKind] = useState<FinKind>('PAYABLE');
  const [filter, setFilter] = useState<Filter>('OPEN');
  const [titles, setTitles] = useState<FinTitle[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [settling, setSettling] = useState<FinTitle | null>(null);
  const [canceling, setCanceling] = useState<FinTitle | null>(null);
  // Cada leitura tem um número: a resposta de uma leitura velha (ou de outra loja) não entra.
  const loadGen = useRef(0);
  const today = brasiliaToday();

  const reload = useCallback(async () => {
    const gen = ++loadGen.current;
    const tenantAtStart = tenantId;
    if (!cloud) {
      setTitles([]);
      return;
    }
    setLoading(true);
    setLoadError(null);
    const cfg = await freshCloudConfig();
    if (!cfg) {
      if (gen === loadGen.current) {
        setLoading(false);
        setLoadError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      }
      return;
    }
    const r = await listTitles(cfg, browserFetch);
    if (gen !== loadGen.current || useTcheStore.getState().tenant.id !== tenantAtStart) return;
    setLoading(false);
    if (!r.ok) {
      setLoadError(r.message);
      return;
    }
    setTitles(r.value.titles);
    const notes: string[] = [];
    if (r.value.skipped > 0) notes.push(`${r.value.skipped} lançamento(s) não puderam ser lidos neste aparelho. Atualize o aplicativo.`);
    if (r.value.truncated) notes.push('Há muitos lançamentos: os mais novos podem não aparecer. Fale com o suporte.');
    setNotice(notes.length ? notes.join(' ') : null);
  }, [cloud, tenantId]);

  useEffect(() => {
    setTitles([]);
    void reload();
  }, [reload]);

  const ofKind = useMemo(() => titles.filter((t) => t.kind === kind), [titles, kind]);
  const summary = useMemo(() => summarize(titles, kind, today), [titles, kind, today]);
  const shown = useMemo(
    () => sortTitles(ofKind.filter((t) => {
      const s = situationOf(t, today);
      if (filter === 'ALL') return true;
      if (filter === 'OPEN') return t.status === 'OPEN';
      if (filter === 'OVERDUE') return s === 'OVERDUE';
      return t.status === filter;
    })),
    [ofKind, filter, today],
  );

  if (!canUse) return <p className="p-4 text-sm text-slate-600">O financeiro é só do gerente e do proprietário.</p>;
  if (!cloud) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-base p-5 text-sm">
        <h3 className="font-black">Financeiro</h3>
        <p className="mt-2 text-slate-600">{FIN_OFFLINE} Conecte a loja à nuvem em Retaguarda › Nuvem.</p>
      </div>
    );
  }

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
          <Btn variant="gold" onClick={() => setNewOpen(true)}><Plus className="mr-1 inline h-4 w-4" />Novo lançamento</Btn>
        </div>
      </div>

      {loadError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">{loadError}</p>}
      {notice && <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">{notice}</p>}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label="Resumo">
        <Card label={payable ? 'Total a pagar' : 'Total a receber'} value={summary.openCents} />
        <Card label="Vencidas" value={summary.overdueCents} tone={summary.overdueCount > 0 ? 'text-rose-700' : undefined} hint={summary.overdueCount > 0 ? `${summary.overdueCount} parcela(s)` : undefined} />
        <Card label="Vencem hoje" value={summary.todayCents} />
        <Card label="Próximos 7 dias" value={summary.nextSevenCents} />
        <Card label={payable ? 'Pago no mês' : 'Recebido no mês'} value={summary.settledMonthCents} tone="text-verde" />
      </div>

      <div className="scroll-thin -mx-1 flex gap-2 overflow-x-auto px-1">
        {FILTERS.map((f) => (
          <button key={f.key} onClick={() => setFilter(f.key)} aria-pressed={filter === f.key} className={`min-h-touch shrink-0 rounded-xl px-3 text-sm font-bold ${filter === f.key ? 'bg-slate-900 text-white' : 'bg-surface text-slate-700'}`}>
            {f.label}
          </button>
        ))}
      </div>

      {shown.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
          {loading ? 'Carregando…' : `Nenhuma conta ${payable ? 'a pagar' : 'a receber'} neste filtro.`}
        </p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-base">
          {shown.map((t) => {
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
      <p className="flex items-start gap-2 text-xs text-slate-500">
        <CalendarClock className="mt-0.5 h-4 w-4 shrink-0" />
        Pagar em dinheiro da gaveta do caixa continua sendo uma sangria no Caixa; aqui você só registra a baixa da conta.
      </p>

      <NewTitleSheet open={newOpen} kind={kind} onClose={() => setNewOpen(false)} onCreated={() => { setNewOpen(false); void reload(); }} staffId={user?.id ?? null} />
      <SettleSheet title={settling} today={today} onClose={() => setSettling(null)} onDone={() => { setSettling(null); void reload(); }} staffId={user?.id ?? null} />
      <CancelSheet title={canceling} onClose={() => setCanceling(null)} onDone={() => { setCanceling(null); void reload(); }} staffId={user?.id ?? null} />
    </div>
  );
}

function Card({ label, value, hint, tone = 'text-slate-900' }: { label: string; value: number; hint?: string | undefined; tone?: string | undefined }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-base p-3">
      <div className="text-xs font-bold uppercase text-slate-500">{label}</div>
      <div className={`text-xl font-black tabular-nums ${tone}`}>{formatBRL(fromCents(value))}</div>
      {hint && <div className="text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Novo lançamento
// ---------------------------------------------------------------------------
function NewTitleSheet({ open, kind, onClose, onCreated, staffId }: { open: boolean; kind: FinKind; onClose: () => void; onCreated: () => void; staffId: string | null }) {
  const suppliers = useTcheStore((s) => s.suppliers);
  const tenantId = useTcheStore((s) => s.tenant.id);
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
  // O mesmo formulário reenvia com o mesmo identificador: se a resposta se perdeu, a nuvem devolve o lançamento já gravado.
  const groupId = useRef(uuid());
  const lastSent = useRef('');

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
    groupId.current = uuid();
    lastSent.current = '';
  }, [open, kind]);

  const amount = parseMoneyInput(total);
  const n = Number(count);
  const plan = useMemo(() => {
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(n) || n < 1 || n > MAX_INSTALLMENTS || !isValidDay(firstDue)) return null;
    try {
      return splitInstallments(amount, n, firstDue);
    } catch {
      return null;
    }
  }, [amount, n, firstDue]);
  const myTenantSuppliers = suppliers.filter((s) => s.tenant_id === tenantId);
  const valid = description.trim().length >= 3 && plan !== null;

  const submit = async (value: string) => {
    if (!valid || !plan || !staffId || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const cfg = await freshCloudConfig();
      if (!cfg) return setError('Sem sessão da nuvem. Entre de novo em Retaguarda › Nuvem.');
      const body = { description: description.trim(), category: category as FinCategory, party: party.trim(), supplierId, plan };
      // Mudou algo depois de uma tentativa sem resposta: é outro lançamento, com outro identificador.
      const sig = JSON.stringify(body);
      if (lastSent.current && lastSent.current !== sig) groupId.current = uuid();
      lastSent.current = sig;
      const r = await createTitles(cfg, {
        group_id: groupId.current,
        kind,
        description: body.description,
        category: body.category,
        party_name: body.party || null,
        supplier_id: kind === 'PAYABLE' && supplierId ? supplierId : null,
        installments: plan,
        staff_id: staffId,
        manager_pin: value,
      }, browserFetch);
      if (!r.ok) {
        setPin('');
        return setError(r.refused ? r.message : `${r.message} Digite o PIN para tentar de novo: o lançamento não é duplicado.`);
      }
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
        <div className="border-t border-slate-200 pt-3">
          <p className="mb-2 text-center text-sm font-semibold">{valid ? 'PIN do gerente para lançar' : 'Preencha os dados para liberar o PIN'}</p>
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

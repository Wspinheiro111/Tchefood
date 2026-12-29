import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Btn, Sheet, toast } from './ui';
import { PinPad } from './PinPad';
import { useTcheStore } from '../store/useTcheStore';
import { formatBRL } from '../lib/money';
import { playDeniedBuzz, vibrate } from '../lib/sound';
import { MANAGER_RELEASE_MIN_REASON, releasePaymentClaim, releasePaymentClaimManager, requirePaymentClaim } from '../lib/payments/paymentClaim';
import { endLocalClaim, isClaimActiveHere, localClaim, pendingRelease, removePendingRelease } from '../lib/payments/claimLedger';
import { fetchPointReservation, type CloudPaymentClaim } from '../lib/sync/cloudPull';
import { freshCloudConfig } from '../lib/sync/useCloudSync';
import { clearReviewHold, getReviewHoldByKey, getReviewHolds, reviewHoldKey, setReviewHold, type ReviewHold } from '../lib/payments/reviewHolds';
import { ManagerAuthSheet, MAX_REASON_LENGTH, SERVER_REASON_MIN_LENGTH } from './ManagerAuthSheet';
import { rememberServerReservation } from '../lib/payments/pointReservation';
import { confirmClaimRefunded } from '../lib/payments/claimFlow';
import { listStoneRetained, releaseStoneRisk, reportStoneSettled, STONE_RETURN_NOT_COVERED, STONE_VALUE_RETAINED, stoneCentralTarget, syncStoneCentral, type StoneRetained } from '../lib/payments/stoneCentral';
import { STONE_RETURN_AFTER_RELEASE, stoneExaminedOf, stoneRefusalMessage, stoneRefusedByNewReturn, type StoneExamined } from '../lib/payments/drivers';
import { EXTERNAL_INTERRUPTED_CODE, EXTERNAL_OTHER_AMOUNT_CODE } from '../lib/payments/externalTerminal';
import { ALREADY_REGISTERED, externalHoldRegistered, settleRegisteredExternalHolds } from '../lib/payments/externalRecovery';

/** Hora no horário de Brasília (o servidor também fala nesse horário). */
export function brasiliaTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
}

/** Travas criadas pela reserva com a maquininha aprovada: bloqueiam qualquer forma de pagamento, inclusive dinheiro. */
const CLAIM_HOLD_CODES = new Set(['CLAIM_RELEASED', 'PAYMENT_REJECTED', 'CLAIM_UNCONFIRMED', 'ACQUIRER_MISMATCH']);
/** Alguma trava da comanda (todas, não só a mostrada) bloqueia também o dinheiro. */
export function holdBlocksCash(orderId: string): boolean {
  return getReviewHolds(orderId).some((h) => CLAIM_HOLD_CODES.has(h.code));
}

/** Pagamento que não entrou no servidor: só sai com "Estornei / devolvi" (PIN de gerente); sem comprovante. */
export function isRefundHold(hold: ReviewHold | null): boolean {
  return hold !== null && (hold.code === 'CLAIM_RELEASED' || hold.code === 'PAYMENT_REJECTED');
}

export const HOLD_BLOCKS_ALL = 'A maquininha aprovou uma cobrança desta conta que não pôde ser registrada: resolva a trava antes de receber de novo, em qualquer forma de pagamento.';

export const REFUND_INSTRUCTION =
  'A maquininha aprovou, mas a reserva deste pagamento foi liberada no servidor: o pagamento não pode ser registrado. Estorne (cancele a venda) na maquininha e, depois, o gerente confirma aqui.';
export const REFUND_TERMINAL = 'Estorne na maquininha.';
export const REFUND_CASH = 'Devolva o dinheiro ao cliente (o pagamento não entrou no servidor).';

/**
 * Trava de pagamento que não entrou no servidor (CLAIM_RELEASED / PAYMENT_REJECTED): em vez de "registrar
 * comprovante", a instrução (estornar na maquininha ou devolver o dinheiro) e "Estornei / devolvi" (PIN de gerente).
 */
export function RefundedAtTerminalButton({ hold, label, onCleared, size = 'lg' }: { hold: ReviewHold; label: string; onCleared: () => void; size?: 'md' | 'lg' }) {
  const [open, setOpen] = useState(false);
  const cash = hold.refund === 'CASH';
  return (
    <>
      <p className="mb-2 rounded-xl bg-brasa/10 p-2 font-semibold text-brasa">{cash ? REFUND_CASH : hold.code === 'CLAIM_RELEASED' && !hold.refund ? REFUND_INSTRUCTION : REFUND_TERMINAL}</p>
      <Btn variant="secondary" size={size} block onClick={() => setOpen(true)}>Estornei / devolvi</Btn>
      <ManagerAuthSheet
        open={open}
        onClose={() => setOpen(false)}
        title="Estornei / devolvi"
        minReason={SERVER_REASON_MIN_LENGTH}
        summary={<span>{label} · {formatBRL(hold.amount)} · {cash ? 'confirme que o dinheiro foi devolvido ao cliente.' : 'confirme que a venda foi estornada (cancelada) na maquininha.'}</span>}
        confirmLabel="Confirmar"
        quickReasons={cash ? ['Dinheiro devolvido ao cliente'] : ['Venda estornada na maquininha', 'Cancelado na maquininha, cliente reembolsado']}
        onSubmit={(pin, reason) => confirmClaimRefunded(hold, { managerPin: pin, reason })}
        onSuccess={() => onCleared()}
        successMessage="Estorno registrado no servidor (audit_logs)."
      />
    </>
  );
}

/** TF005 ao liberar: não havia reserva no servidor (auditoria interna 2, P2-8). */
export const RELEASE_NOT_FOUND = 'Não havia reserva no servidor para este pagamento: nada foi liberado lá. A conferência do gerente ficou registrada aqui.';

export const RELEASE_CLAIM_WARNING =
  'Use só se o pagamento NÃO aconteceu: nenhum dinheiro foi recebido e a maquininha não mostra aprovação. Liberar devolve o valor ao saldo livre da conta.';

const ACQUIRER_LABEL: Record<string, string> = { CASH_DESK: 'Dinheiro', STONE: 'Stone', PAGBANK: 'PagBank', EXTERNAL: 'Maquininha separada' };
const METHOD_LABEL: Record<string, string> = { CASH: 'Dinheiro', CREDIT: 'Crédito', DEBIT: 'Débito', PIX: 'Pix' };

interface ReleaseProps {
  open: boolean;
  onClose: () => void;
  claimKey: string;
  title?: string;
  summary: ReactNode;
  /** `notFound`: o servidor não tinha a reserva (nada foi liberado lá). */
  onReleased: (info: { notFound: boolean }) => void;
  /**
   * Passo que vem ANTES de pedir a liberação ao servidor, com o PIN e o motivo digitados: quem tem pendência nativa (Stone)
   * a ENCERRA aqui, na versão conferida, e devolve o motivo se não conseguiu. Recusou: nada vai ao servidor e a reserva
   * continua lá, protegendo a conta em todos os aparelhos (auditoria #75, P0-75-38).
   */
  beforeRelease?: (auth: { managerPin: string; reason: string }) => string | null | Promise<string | null>;
  /**
   * Passo que vem DEPOIS de o servidor liberar a reserva, com o mesmo PIN e motivo: na Stone nativa, o gerente que atestou
   * "não foi cobrado" também libera o valor que ficaria retido (rodada 14). Falha aqui não desfaz a liberação.
   */
  afterRelease?: (auth: { managerPin: string; reason: string }) => void | Promise<void>;
}

/** PIN de gerente + motivo (10+) para liberar uma reserva no servidor (tchefood_release_payment_claim_manager). */
export function ReleaseClaimSheet({ open, onClose, claimKey, title = 'Liberar reserva', summary, onReleased, beforeRelease, afterRelease }: ReleaseProps) {
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setReason('');
    setPin('');
    setError(null);
    setBusy(false);
  }, [open, claimKey]);

  const reasonOk = reason.trim().length >= MANAGER_RELEASE_MIN_REASON;

  const submit = async (pinValue = pin) => {
    if (!reasonOk) {
      setError(`Informe o motivo (mínimo ${MANAGER_RELEASE_MIN_REASON} caracteres) antes do PIN.`);
      setPin('');
      return;
    }
    setBusy(true);
    setError(null);
    // Pode falar com o servidor (relato da pendência da Stone encerrada): a liberação só é pedida depois.
    const blocked = (await beforeRelease?.({ managerPin: pinValue, reason })) ?? null;
    if (blocked) {
      setBusy(false);
      setError(blocked);
      setPin('');
      return;
    }
    const out = await releasePaymentClaimManager(claimKey, pinValue, reason);
    if (out.ok && !out.notFound) {
      try {
        await afterRelease?.({ managerPin: pinValue, reason });
      } catch {
        // A reserva já saiu: o que faltar aparece na lista de valores retidos.
      }
    }
    setBusy(false);
    // O servidor não tem a reserva (TF005): ele não conferiu o PIN, então o PIN do gerente é conferido aqui.
    const local = out.ok && out.notFound ? useTcheStore.getState().verifyManagerPin({ managerPin: pinValue, reason }, { orderId: null, action: 'CHARGE_CONFIRMED_MANUALLY' }) : null;
    if (local && !local.ok) {
      setError(local.error);
      setPin('');
      playDeniedBuzz();
      vibrate([80, 40, 80]);
      return;
    }
    if (!out.ok) {
      setError(out.error);
      setPin('');
      playDeniedBuzz();
      vibrate([80, 40, 80]);
      return;
    }
    // Auditoria interna 2 (P2-8): TF005 não liberou nada (o servidor não tinha a reserva).
    if (out.ok && out.notFound) toast.info(RELEASE_NOT_FOUND);
    else toast.success('Reserva liberada no servidor. Registrado em audit_logs.');
    onReleased({ notFound: Boolean(out.notFound) });
    onClose();
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      tone="danger"
      title={<span className="flex items-center gap-2 text-rose-600"><ShieldAlert className="h-6 w-6" /> {title}</span>}
      footer={<Btn block size="lg" disabled={busy || !reasonOk || pin.length !== 4} onClick={() => void submit()}>{busy ? 'Liberando…' : 'Liberar reserva'}</Btn>}
    >
      <div className="mb-3 rounded-xl border border-brasa/50 bg-brasa/10 p-3 text-sm">
        <div className="font-bold">{summary}</div>
        <p className="mt-1 text-slate-800">{RELEASE_CLAIM_WARNING}</p>
      </div>
      <label htmlFor="release-claim-reason" className="mb-1 block text-sm font-semibold text-slate-700">Motivo</label>
      <textarea id="release-claim-reason" value={reason} maxLength={MAX_REASON_LENGTH} onChange={(e) => setReason(e.target.value.slice(0, MAX_REASON_LENGTH))} rows={2} placeholder="Ex.: maquininha recusou, cliente pagou de outro jeito" className="mb-3 w-full rounded-xl border border-slate-300 bg-base p-3 text-base outline-none focus:border-ouro" />
      <p className="mb-2 text-center text-sm font-semibold text-slate-700">PIN do Gerente</p>
      <PinPad value={pin} onChange={(v) => { setPin(v); setError(null); }} onComplete={(v) => reasonOk && !busy && void submit(v)} error={Boolean(error)} compact disabled={busy} label="PIN do gerente" />
      {error && <p className="mt-3 rounded-lg bg-brasa/20 p-2 text-center text-sm font-semibold text-rose-700">{error}</p>}
    </Sheet>
  );
}

/**
 * Reservas abertas da conta que nada neste aparelho está usando agora: a cobrança não está rodando aqui, não há
 * pagamento registrado aqui com a chave e não é a trava de conferência desta tela.
 */
export function stuckClaims(claims: readonly CloudPaymentClaim[], paidKeys: ReadonlySet<string>, excludeKeys: ReadonlyArray<string | null | undefined> = []): CloudPaymentClaim[] {
  return claims.filter((c) => !isClaimActiveHere(c.idempotencyKey) && !paidKeys.has(c.idempotencyKey) && !excludeKeys.includes(c.idempotencyKey));
}

interface PanelProps {
  claims: readonly CloudPaymentClaim[];
  excludeKeys?: ReadonlyArray<string | null | undefined>;
  label: string;
  /** Depois de liberar (a tela relê a reserva). */
  onReleased?: () => void;
}

/** Lista de reservas presas com "Liberar reserva" (PIN de gerente). */
export function StuckClaimsPanel({ claims, excludeKeys = [], label, onReleased }: PanelProps) {
  const payments = useTcheStore((s) => s.payments);
  const [target, setTarget] = useState<CloudPaymentClaim | null>(null);
  const [released, setReleased] = useState<string[]>([]);
  // Só pagamento APROVADO aqui consome a reserva (r6 P2-01): recusado ou outro estado não esconde nada.
  const paid = new Set(payments.filter((p) => p.status === 'APPROVED').map((p) => p.idempotency_key).filter((k): k is string => typeof k === 'string'));
  const now = Date.now();
  // Reserva de uma cobrança da Stone que tem trava de conferência NESTE aparelho não é liberada por esta lista: sai pela
  // própria trava, que encerra a pendência da maquininha antes de pedir a liberação ao servidor (auditoria #75, P0-75-38).
  const list = stuckClaims(claims, paid, [...excludeKeys, ...released]).filter((c) => getReviewHoldByKey(c.idempotencyKey)?.acquirer !== 'STONE');
  if (list.length === 0) return null;
  return (
    <div role="alert" className="mb-3 rounded-2xl border-2 border-ouro bg-ouro/10 p-4 text-sm">
      <div className="mb-1 font-black text-brasa">Reserva de pagamento aberta nesta conta</div>
      <p className="mb-2 text-slate-800">Um pagamento foi reservado no servidor e não terminou. Enquanto estiver aberto, o valor não pode ser recebido de novo.</p>
      <ul className="grid gap-2">
        {list.map((c) => {
          const mine = localClaim(c.idempotencyKey);
          const pending = pendingRelease(c.idempotencyKey);
          // Cobrança ainda rodando em outro aparelho (prazo renovado + 5 min): o servidor recusa liberar (TF011).
          const until = c.releasableAt ? Date.parse(c.releasableAt) : NaN;
          const running = Number.isFinite(until) && until > now;
          return (
            <li key={c.idempotencyKey} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface p-2">
              <span>
                <b>{formatBRL(c.amountCents / 100)}</b> · {METHOD_LABEL[c.method] ?? c.method}{c.acquirer && c.acquirer !== 'CASH_DESK' ? ` · ${ACQUIRER_LABEL[c.acquirer] ?? c.acquirer}` : ''}
                {c.createdByName ? ` · ${c.createdByName}` : ''}
                {c.createdAt ? ` · ${new Date(c.createdAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : ''}
                {mine && mine.state !== 'settled' && <span className="block text-xs text-slate-600">Este aparelho reservou e não viu a cobrança terminar: confira a maquininha antes de liberar.</span>}
                {pending && (
                  <span className="block text-xs text-slate-600">
                    {!pending.release_token
                      ? 'Nada foi cobrado, mas este aparelho não tem o código desta reserva: só o gerente libera.'
                      : pending.final
                        ? `Nada foi cobrado, mas o servidor não aceitou a liberação automática${pending.last_error ? ` (${pending.last_error})` : ''}: só o gerente libera.`
                        : `Nada foi cobrado, mas a liberação automática ainda não chegou ao servidor${pending.last_error ? ` (${pending.last_error})` : ''}.`}
                  </span>
                )}
                {running && <span className="block text-xs font-semibold text-brasa">{mine ? 'Em andamento' : 'Em andamento (outro aparelho)'} — liberável às {brasiliaTime(until)} (horário de Brasília)</span>}
              </span>
              <Btn variant="secondary" disabled={running} onClick={() => setTarget(c)}>Liberar reserva</Btn>
            </li>
          );
        })}
      </ul>
      {target && (
        <ReleaseClaimSheet
          open
          onClose={() => setTarget(null)}
          claimKey={target.idempotencyKey}
          summary={<span>{label} · {formatBRL(target.amountCents / 100)} · {METHOD_LABEL[target.method] ?? target.method}</span>}
          onReleased={() => {
            setReleased((r) => [...r, target.idempotencyKey]);
            onReleased?.();
          }}
        />
      )}
    </div>
  );
}

export const STONE_RETAINED_TITLE = 'Valor retido de cobrança da Stone';
export const STONE_RETAINED_TEXT =
  'Uma cobrança da Stone nesta conta não virou pagamento, e a Stone não confirma sozinha que não cobrou. O valor fica retido até o gerente conferir o extrato da Stone e liberar. Se foi cobrado, estorne na maquininha.';
export const STONE_RETAINED_PENDING = 'A maquininha enviou um retorno desta cobrança: resolva no aparelho que cobrou (estorno com o PIN do gerente).';
const RETAINED_POLL_MS = 10_000;

/** O APK da Stone cobra pela ponte embarcada sem maquininha cadastrada: a ponte presente já basta para haver valor retido. */
function hasStoneBridge(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { StoneBridge?: { pay?: unknown } }).StoneBridge?.pay === 'function';
}

/** Valores retidos de cobranças da Stone nativa desta conta, lidos do servidor. Só em loja na nuvem com maquininha Stone (cadastrada ou o próprio aparelho). */
export function useStoneRetained(orderId: string): { items: StoneRetained[]; refresh: () => void } {
  const active = useTcheStore((s) => requirePaymentClaim(s) && (s.terminals.some((t) => t.acquirer === 'STONE') || hasStoneBridge()));
  const [items, setItems] = useState<StoneRetained[]>([]);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    if (!active) {
      setItems([]);
      return;
    }
    let alive = true;
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const list = await listStoneRetained(orderId);
        // Sem leitura: fica a última lista (o servidor continua recusando o que passar do saldo livre).
        if (alive && list) setItems(list.filter((r) => r.orderId === orderId));
      } finally {
        reading = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), RETAINED_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [orderId, active, tick]);
  return { items, refresh };
}

/**
 * Rodada 14 (P0-75-38): o valor de uma cobrança da Stone nativa que não virou pagamento fica retido no servidor, sem
 * prazo. Aqui o gerente, em qualquer aparelho da loja, confere o extrato e libera (PIN e motivo conferidos no servidor).
 * Cobrança com retorno pendente não tem botão: o caminho é o estorno no aparelho que cobrou.
 */
export function StoneRetainedPanel({ orderId, label, onReleased }: { orderId: string; label: string; onReleased?: () => void }) {
  const { items, refresh } = useStoneRetained(orderId);
  const [target, setTarget] = useState<StoneRetained | null>(null);
  if (items.length === 0) return null;
  return (
    <div role="alert" className="mb-3 rounded-2xl border-2 border-brasa bg-brasa/10 p-4 text-sm">
      <div className="mb-1 font-black text-brasa">{STONE_RETAINED_TITLE}</div>
      <p className="mb-2 text-slate-800">{STONE_RETAINED_TEXT}</p>
      <ul className="grid gap-2">
        {items.map((r) => (
          <li key={r.key} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface p-2">
            <span>
              <b>{formatBRL(r.amountCents / 100)}</b> · {METHOD_LABEL[r.method] ?? r.method} · Stone
              {r.overdue && !r.pending && <span className="block text-xs font-semibold text-brasa">Retido há mais de 5 minutos: chame o gerente.</span>}
              {r.pending && <span className="block text-xs font-semibold text-brasa">{STONE_RETAINED_PENDING}</span>}
            </span>
            {!r.pending && r.retained && <Btn variant="secondary" onClick={() => setTarget(r)}>Conferi no extrato da Stone: não foi cobrado</Btn>}
          </li>
        ))}
      </ul>
      {target && (
        <ManagerAuthSheet
          open
          onClose={() => setTarget(null)}
          title="Liberar valor retido da Stone"
          minReason={SERVER_REASON_MIN_LENGTH}
          summary={<span>{label} · {formatBRL(target.amountCents / 100)} · O gerente confirma que conferiu o extrato da Stone e que esta cobrança NÃO aconteceu. Se a Stone cobrar depois, será preciso estornar.</span>}
          confirmLabel="Liberar o valor"
          quickReasons={['Conferido no extrato da Stone: não foi cobrado']}
          successMessage="Valor liberado no servidor (audit_logs)."
          onSubmit={async (pin, reason) => {
            const r = await releaseStoneRisk(target.key, target.nativeId, target.rev, pin, reason);
            return r.ok ? { ok: true as const, data: null } : { ok: false as const, error: r.error };
          }}
          onSuccess={() => {
            setTarget(null);
            refresh();
            onReleased?.();
          }}
        />
      )}
    </div>
  );
}

const POLL_MS = 5000;

/** Reservas abertas da conta lidas da nuvem (para telas sem a leitura da reserva da Point). */
export function useOrderClaims(orderId: string): { claims: CloudPaymentClaim[]; refresh: () => void } {
  const needsClaim = useTcheStore((s) => requirePaymentClaim(s));
  const [claims, setClaims] = useState<CloudPaymentClaim[]>([]);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    if (!needsClaim) {
      setClaims([]);
      return;
    }
    let alive = true;
    // Uma leitura por vez (até 15 s cada, consulta a cada 5 s): uma resposta antiga nunca sobrescreve uma mais
    // nova. Leitura de um efeito já desfeito não grava nada.
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const cfg = await freshCloudConfig();
        if (!cfg) return;
        const r = await fetchPointReservation(cfg, (url, init) => fetch(url, init), orderId);
        if (!alive) return;
        rememberServerReservation(orderId, r.reservedCents, r.claims ?? [], Date.now(), r.charges ?? []);
        setClaims(r.claims ?? []);
      } catch {
        // Sem leitura: fica a última lista (o servidor ainda recusa o que passar da reserva).
      } finally {
        reading = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [orderId, needsClaim, tick]);
  return { claims, refresh };
}

interface HoldButtonProps {
  hold: ReviewHold;
  label: string;
  onCleared: () => void;
  size?: 'md' | 'lg';
}

/**
 * Travas em que a maquininha APROVOU (ou disse que aprovou): "não foi cobrado" contradiz a maquininha, então só o
 * gerente atesta (PIN, motivo e o prazo da reserva conferidos no servidor).
 */
const APPROVAL_EVIDENCE: ReadonlySet<string> = new Set(['REGISTER_FAILED', 'CLAIM_UNCONFIRMED', 'ACQUIRER_MISMATCH', 'INCONSISTENT_APPROVAL', 'CLAIM_RELEASED', 'PAYMENT_REJECTED']);

/**
 * A evidência guardada de um retorno da Stone (o primeiro ou um dos conflitantes) traz sinal de aprovação: código 0,
 * sucesso, ATK ou código de autorização. A trava recuperada depois de um reinício tem código STONE_RECOVERED_*, que
 * sozinho não diz se a maquininha aprovou.
 */
function stoneEvidenceApproved(evidence: Record<string, string> | null | undefined): boolean {
  for (const [k, v] of Object.entries(evidence ?? {})) {
    const field = k.replace(/^conflito\d+_/, '');
    if (String(v).trim() === '') continue;
    if (field === 'atk' || field === 'authorization_code') return true;
    if (field === 'code' && String(v).trim() === '0') return true;
    if (field === 'success' && String(v).trim().toLowerCase() === 'true') return true;
  }
  return false;
}

/** A trava traz sinal de aprovação na maquininha. */
export function holdHasApprovalEvidence(hold: Pick<ReviewHold, 'code'> & Partial<Pick<ReviewHold, 'acquirer' | 'evidence'>>): boolean {
  if (APPROVAL_EVIDENCE.has(hold.code) || hold.code.includes('APPROVED')) return true;
  // Maquininha separada interrompida: a resposta do operador pode ter se perdido (não coube no aparelho), então a trava não
  // prova que nada foi cobrado.
  if (hold.acquirer === 'EXTERNAL' && hold.code === EXTERNAL_INTERRUPTED_CODE) return true;
  return hold.acquirer === 'STONE' && stoneEvidenceApproved(hold.evidence);
}

export const OWN_CLAIM_RELEASED = 'Reserva desta cobrança liberada no servidor (este aparelho tinha o código dela). Trava liberada.';

/**
 * "Conferi no extrato: não foi cobrado" da trava de Stone/PagBank. Loja na nuvem:
 *  - reserva deste aparelho (ele tem o código), cobrança que já terminou aqui (não está rodando) e sem sinal de
 *    aprovação na maquininha: libera na hora com o código, sem PIN nem espera;
 *  - senão, pelo gerente (é ele quem atesta); a trava local só sai se a liberação deu certo (ou se não havia
 *    reserva).
 * Aparelho sem nuvem: tira a trava como sempre.
 */
export function HoldNotChargedButton({ hold, label, onCleared, size = 'lg' }: HoldButtonProps) {
  const needsClaim = useTcheStore((s) => requirePaymentClaim(s));
  const [open, setOpen] = useState(false);
  const [pinOpen, setPinOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // Versão da evidência no INÍCIO da conferência do gerente: a recuperação pode atualizar a trava enquanto ele digita o PIN,
  // mas a autorização vale só para esta versão (P0-75-34).
  const examined = useRef<StoneExamined | null>(null);
  /** O gerente já liberou no servidor o valor retido desta cobrança (mesmo PIN e motivo da liberação da reserva). */
  const riskFreed = useRef(false);
  const holdKey = reviewHoldKey(hold);
  /** A trava sairia agora? Só pergunta à política (nada é removido nem encerrado na maquininha). */
  const wouldClear = (authorized: boolean) => clearReviewHold(hold.order_id, holdKey, { authorized, examined: examined.current, dryRun: true });
  /**
   * Encerra a pendência nativa da versão conferida e mantém a trava: o passo que vem ANTES de a reserva ser liberada no
   * servidor. Se a Stone mandar outro retorno antes disto, o encerramento é recusado e nada vai ao servidor.
   */
  const prepare = (authorized: boolean) => clearReviewHold(hold.order_id, holdKey, { authorized, examined: examined.current, prepareOnly: true });
  /**
   * Tira a trava depois do passo no servidor. `released`: a reserva saiu do servidor agora. Se a Stone mandou outro retorno
   * enquanto o servidor respondia, a trava NÃO sai: com a reserva já liberada, ela passa a pedir o estorno (a cobrança não
   * pode mais ser registrada como pagamento desta conta).
   */
  const finish = (authorized: boolean, released: boolean) => {
    const before = getReviewHoldByKey(holdKey);
    if (clearReviewHold(hold.order_id, holdKey, { authorized, examined: examined.current })) {
      // Rodada 14: a reserva saiu, mas o valor desta cobrança da Stone continua retido no servidor até o gerente liberar
      // (com o extrato conferido). Reler o livro não prova que a Stone não cobrou.
      if (released && before?.central && !riskFreed.current) toast.alert(`${STONE_VALUE_RETAINED}`);
      return onCleared();
    }
    const current = getReviewHoldByKey(holdKey);
    if (released && stoneRefusedByNewReturn() && current) {
      setReviewHold({ ...current, code: 'CLAIM_RELEASED', reason: STONE_RETURN_AFTER_RELEASE });
      toast.alert(`${STONE_RETURN_AFTER_RELEASE}`);
      // O servidor fica sabendo do retorno novo: o valor volta a ficar reservado para os outros aparelhos (ou, se o
      // saldo já foi usado, fica gravado que não está coberto e a tela avisa).
      void syncStoneCentral().then(({ uncovered }) => {
        if (uncovered.some((h) => reviewHoldKey(h) === holdKey)) toast.alert(`${STONE_RETURN_NOT_COVERED}`);
      });
      return;
    }
    toast.error(stoneRefusalMessage());
  };
  const key = hold.idempotency_key;
  const releaseOwn = async (k: string, token: string) => {
    // Antes do servidor: a pendência nativa (se houver) é encerrada para a versão conferida.
    if (!prepare(false)) return void toast.error(stoneRefusalMessage());
    setBusy(true);
    // O servidor fica sabendo da versão encerrada ANTES da liberação: a reserva sai, mas o valor continua retido até o
    // gerente liberar. Sem essa confirmação nada é liberado.
    const reported = await reportStoneSettled(hold);
    if (!reported.ok) {
      setBusy(false);
      return void toast.error(reported.error);
    }
    const r = await releasePaymentClaim(k, 'Conferido no extrato: não foi cobrado', token);
    setBusy(false);
    if (r.ok) {
      endLocalClaim(k);
      removePendingRelease(k);
      if (!r.notFound) toast.success(OWN_CLAIM_RELEASED);
      finish(false, !r.notFound);
      return;
    }
    // Sem resposta ou recusa: a trava fica; recusa definitiva vai para o gerente.
    if (r.transient) toast.error(r.error);
    else setOpen(true);
  };
  /** Pendência que só o gerente encerra (a maquininha não guardou todos os retornos)? Então o PIN é conferido aqui antes. */
  const prepareWithManager = async (auth: { managerPin: string; reason: string }): Promise<string | null> => {
    const plain = wouldClear(false);
    if (!plain) {
      if (!wouldClear(true)) return stoneRefusalMessage();
      const pin = useTcheStore.getState().verifyManagerPin(auth, { orderId: hold.order_id, action: 'CHARGE_CONFIRMED_MANUALLY' });
      if (!pin.ok) return pin.error;
    }
    if (!prepare(!plain)) return stoneRefusalMessage();
    // Encerrada no livro: o servidor fica sabendo antes de liberar.
    const reported = await reportStoneSettled(hold);
    return reported.ok ? null : reported.error;
  };
  /** Depois de o gerente liberar a reserva: o mesmo atestado ("conferi no extrato: não foi cobrado") libera o valor retido. */
  const freeRisk = async (auth: { managerPin: string; reason: string }) => {
    const t = stoneCentralTarget(getReviewHoldByKey(holdKey) ?? hold);
    if (!t) return;
    // A Stone mandou outro retorno enquanto o servidor liberava a reserva: o que o gerente conferiu já não é o que o livro
    // tem. O valor fica retido e a trava vira estorno obrigatório (em `finish`).
    if (!wouldClear(true)) return;
    const r = await releaseStoneRisk(t.key, t.nativeId, t.rev, auth.managerPin, auth.reason);
    riskFreed.current = r.ok;
  };
  const onClick = () => {
    // O pagamento desta cobrança já está na conta (o app fechou antes de tirar a trava): soltar a reserva faria o servidor recusá-lo.
    if (externalHoldRegistered(hold)) {
      return void settleRegisteredExternalHolds().then(() => {
        toast.info(ALREADY_REGISTERED);
        if (!getReviewHoldByKey(holdKey)) onCleared();
      });
    }
    examined.current = stoneExaminedOf(hold);
    riskFreed.current = false;
    // A política da trava é perguntada ANTES de qualquer passo no servidor: reserva nenhuma é liberada se a trava local
    // não puder sair. Sem o gerente não sai, mas com ele sairia (pendência excepcional da Stone): vai para o PIN.
    const plain = wouldClear(false);
    const withManager = plain || wouldClear(true);
    if (!withManager) return void toast.error(stoneRefusalMessage());
    if (!needsClaim || !key) return plain ? finish(false, false) : setPinOpen(true);
    const token = localClaim(key)?.release_token;
    if (plain && token && !isClaimActiveHere(key) && !holdHasApprovalEvidence(hold)) return void releaseOwn(key, token);
    setOpen(true);
  };
  return (
    <>
      <Btn variant="secondary" size={size} block disabled={busy} onClick={onClick}>{busy ? 'Liberando…' : hold.code === EXTERNAL_OTHER_AMOUNT_CODE ? 'Cancelei a venda na maquininha: liberar' : 'Conferi no extrato: não foi cobrado'}</Btn>
      {needsClaim && key && (
        <ReleaseClaimSheet
          open={open}
          onClose={() => setOpen(false)}
          claimKey={key}
          title={hold.code === EXTERNAL_OTHER_AMOUNT_CODE ? 'Venda cancelada na maquininha: liberar a reserva' : 'Não foi cobrado: liberar a reserva'}
          summary={<span>{label} · {formatBRL(hold.amount)}</span>}
          beforeRelease={prepareWithManager}
          afterRelease={freeRisk}
          onReleased={({ notFound }) => finish(true, !notFound)}
        />
      )}
      {/* Aparelho sem reserva no servidor: a pendência excepcional da Stone só sai com o PIN do gerente conferido aqui. */}
      <ManagerAuthSheet
        open={pinOpen}
        onClose={() => setPinOpen(false)}
        title="Não foi cobrado: liberar a pendência da Stone"
        summary={<span>{label} · {formatBRL(hold.amount)} · A maquininha não guardou todos os retornos desta cobrança. Confira no extrato da Stone antes de liberar.</span>}
        confirmLabel="Liberar com o PIN do gerente"
        quickReasons={['Conferido no extrato da Stone: não foi cobrado']}
        successMessage="Pendência da Stone liberada pelo gerente."
        onSubmit={(managerPin, reason) => {
          const auth = useTcheStore.getState().verifyManagerPin({ managerPin, reason }, { orderId: hold.order_id, action: 'CHARGE_CONFIRMED_MANUALLY' });
          if (!auth.ok) return auth;
          return clearReviewHold(hold.order_id, holdKey, { authorized: true, examined: examined.current })
            ? { ok: true as const, data: null }
            : { ok: false as const, error: stoneRefusalMessage() };
        }}
        onSuccess={() => onCleared()}
      />
    </>
  );
}

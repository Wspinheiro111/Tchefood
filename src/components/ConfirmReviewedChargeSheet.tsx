import { useEffect, useRef, useState } from 'react';
import { ReceiptText } from 'lucide-react';
import { Btn, Sheet, toast } from './ui';
import { PinPad } from './PinPad';
import { MIN_REASON_LENGTH, RECEIPT_CARD_BRANDS, useTcheStore, type PaymentOutcome } from '../store/useTcheStore';
import { PointReviewSheet } from './PointReviewSheet';
import { clearReviewHold, getReviewHoldByKey, reviewHoldKey, setReviewHold, type ReviewHold } from '../lib/payments/reviewHolds';
import { stoneExaminedOf, stoneRefusalMessage, type StoneExamined } from '../lib/payments/drivers';
import { checkHoldClaim, CLAIM_RELEASED_DURING_CHARGE, finishReclaim, reclaimForHold, startPaymentClaim, type ClaimHandle } from '../lib/payments/claimFlow';
import { localClaim } from '../lib/payments/claimLedger';
import { uuid } from '../lib/ids';
import { fetchPointReservation } from '../lib/sync/cloudPull';
import { freshCloudConfig } from '../lib/sync/useCloudSync';
import { requirePaymentClaim } from '../lib/payments/paymentClaim';
import { checkReceiptProof } from '../lib/payments/terminalGuard';
import { cleanReceiptNumber, EMPTY_RECEIPT, externalReceiptUsedOnServer, readTypedReceipt, receiptFilled, receiptUsedMessage, type TypedReceipt } from '../lib/payments/externalReceipt';
import { EXTERNAL_OTHER_AMOUNT_CODE } from '../lib/payments/externalTerminal';
import { ExternalReceiptFields } from './ExternalReceiptFields';
import { formatBRL } from '../lib/money';
import { playDeniedBuzz, vibrate } from '../lib/sound';
import { MAX_REASON_LENGTH } from './ManagerAuthSheet';

type Method = 'CREDIT' | 'DEBIT' | 'PIX';
type Acquirer = 'STONE' | 'PAGBANK' | 'EXTERNAL';

const METHOD_LABEL: Record<Method, string> = { CREDIT: 'Crédito', DEBIT: 'Débito', PIX: 'Pix' };
const ACQUIRER_LABEL: Record<Acquirer, string> = { STONE: 'Stone', PAGBANK: 'PagBank', EXTERNAL: 'Maquininha separada' };
/** Trava antiga, sem a maquininha gravada: só pode ser de uma das integradas. */
const UNKNOWN_CHOICES: Acquirer[] = ['STONE', 'PAGBANK'];
const DEFAULT_REASON = 'Maquininha aprovou, conferido no comprovante';

/** Os números que o operador já digitou do comprovante (o registro não pôde ser feito na hora). Valor que não bate se digita de novo. */
function typedBefore(hold: ReviewHold): TypedReceipt {
  const e = hold.acquirer === 'EXTERNAL' ? hold.evidence : undefined;
  if (!e?.nsu) return EMPTY_RECEIPT;
  return { amount: hold.code === EXTERNAL_OTHER_AMOUNT_CODE ? '' : e.receipt_amount ?? '', nsu: e.nsu, code: e.authorization_code ?? '', noCode: hold.method === 'PIX' && !e.authorization_code };
}

/** Maquininha da trava que aceita registro pelo comprovante (Mercado Pago não aceita). */
function receiptAcquirer(a: ReviewHold['acquirer']): Acquirer | null {
  return a === 'STONE' || a === 'PAGBANK' || a === 'EXTERNAL' ? a : null;
}

interface Props {
  open: boolean;
  onClose: () => void;
  hold: ReviewHold;
  /** Mesa, ficha ou senha, só para o resumo. */
  label: string;
  onSuccess: (outcome: PaymentOutcome) => void;
  /** Mercado Pago confirmou que não cobrou: a trava local saiu. */
  onReleased?: () => void;
  /** A conferência da reserva trocou a trava (reserva liberada: CLAIM_RELEASED). */
  onHoldChanged?: (hold: ReviewHold) => void;
}

/**
 * Cobrança incerta que a maquininha mostra APROVADA: o gerente digita o NSU e a
 * autorização do comprovante (nada é gerado nem preenchido sozinho), aprova com
 * o PIN e o pagamento entra sem nova cobrança. Fica em audit_logs.
 */
export const ONLY_MANAGER_RELEASES = 'Só o gerente libera esta reserva (este aparelho não tem o código dela): use "Liberar reserva" na lista de reservas da conta e registre de novo.';
/** O pagamento foi registrado, mas a gravação no aparelho não foi confirmada: a trava da Stone continua protegendo a conta. */
export const REVIEW_HOLD_NOT_SAVED = 'Pagamento registrado, mas a gravação neste aparelho não foi confirmada: a trava continua na conta. Confira se o pagamento aparece na conta antes de liberar a trava.';
export const CLAIM_READ_FAILED = 'Não consegui ler as reservas desta conta no servidor: tente de novo.';

/** Chaves das reservas abertas da conta no servidor (sem renovar nada); null = sem leitura. */
async function openClaimKeysOf(orderId: string): Promise<Set<string> | null> {
  try {
    const cfg = await freshCloudConfig();
    if (!cfg) return null;
    const r = await fetchPointReservation(cfg, (url, init) => fetch(url, init), orderId);
    // Sem a lista de reservas na resposta: não é leitura (não prova que a reserva não está aberta).
    if (!Array.isArray(r.claims)) return null;
    return new Set(r.claims.map((c) => c.idempotencyKey));
  } catch {
    return null;
  }
}

export function ConfirmReviewedChargeSheet({ open, onClose, hold, label, onSuccess, onReleased, onHoldChanged }: Props) {
  const [nsu, setNsu] = useState('');
  const [authCode, setAuthCode] = useState('');
  const [paper, setPaper] = useState<TypedReceipt>(EMPTY_RECEIPT);
  const [brand, setBrand] = useState<string | null>(null);
  const [method, setMethod] = useState<Method | null>(hold.method ?? null);
  const [acquirer, setAcquirer] = useState<Acquirer | null>(receiptAcquirer(hold.acquirer));
  const [reason, setReason] = useState(DEFAULT_REASON);
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  // Versão da pendência Stone que esta tela mostra: capturada quando a conferência começa (a tela abre ou a trava muda,
  // e aí o formulário recomeça). A autorização do gerente vale só para ela.
  const examined = useRef<StoneExamined | null>(stoneExaminedOf(hold));

  useEffect(() => {
    if (!open) return;
    examined.current = stoneExaminedOf(hold);
    setPaper(typedBefore(hold));
    setNsu('');
    setAuthCode('');
    setBrand(null);
    setMethod(hold.method ?? null);
    setAcquirer(receiptAcquirer(hold.acquirer));
    setReason(DEFAULT_REASON);
    setPin('');
    setError(null);
  }, [open, hold]);

  const external = acquirer === 'EXTERNAL';
  const externalProof = external ? readTypedReceipt(method ?? 'CREDIT', paper, hold.amount) : null;
  const proof = externalProof ?? checkReceiptProof({ nsu, authorization_code: authCode });
  const reasonOk = reason.trim().length >= MIN_REASON_LENGTH;
  const ready = proof.ok && reasonOk && method !== null && acquirer !== null;

  const refuse = (text: string) => {
    setError(text);
    setPin('');
    playDeniedBuzz();
    vibrate([80, 40, 80]);
  };

  const submit = async (pinValue = pin) => {
    if (checking) return;
    if (!proof.ok) return setError(proof.error);
    if (!method || !acquirer) return setError('Informe a forma de pagamento e a maquininha do comprovante.');
    if (!reasonOk) return setError(`Informe o motivo (mínimo ${MIN_REASON_LENGTH} caracteres).`);
    // Stone nativa: antes de qualquer passo no servidor, a trava tem de poder sair para a versão que o gerente está vendo.
    // Recusou (o livro mudou, a ponte não responde): nada é reservado nem registrado, e a tela passa a mostrar a versão atual.
    const holdKey = reviewHoldKey(hold);
    if (!clearReviewHold(hold.order_id, holdKey, { authorized: true, examined: examined.current, dryRun: true })) {
      const now = getReviewHoldByKey(holdKey);
      if (now && now !== hold) onHoldChanged?.(now);
      return refuse(stoneRefusalMessage());
    }
    // Aparelho ligado à nuvem: antes de registrar, a reserva desta cobrança ainda está no servidor?
    let registerKey: string | undefined;
    let freshClaim: ClaimHandle | null = null;
    const store = useTcheStore.getState();
    if (externalProof?.ok && requirePaymentClaim(store)) {
      setChecking(true);
      const used = await externalReceiptUsedOnServer({ method, amount: externalProof.amount, nsu: externalProof.nsu, authorization_code: externalProof.authorization_code, idempotency_key: hold.idempotency_key ?? null }).finally(() => setChecking(false));
      if (used) return refuse(receiptUsedMessage(used, method));
    }
    if (requirePaymentClaim(store)) {
      const current = getReviewHoldByKey(reviewHoldKey(hold)) ?? hold;
      const released = () => {
        // Liberada pelo gerente: não registra; a trava passa a pedir o estorno.
        const next = setReviewHold({ ...current, reason: CLAIM_RELEASED_DURING_CHARGE, code: 'CLAIM_RELEASED' });
        onHoldChanged?.(next);
        toast.alert(`${CLAIM_RELEASED_DURING_CHARGE}`);
        onClose();
      };
      if (current.code === 'ACQUIRER_MISMATCH') {
        // A reserva é de outra adquirente: troca para a do comprovante e registra com a chave nova. O PIN do
        // gerente é conferido antes da troca (a troca mexe no servidor).
        const pinOk = store.verifyManagerPin({ managerPin: pinValue, reason }, { orderId: current.order_id, action: 'CHARGE_CONFIRMED_MANUALLY' });
        if (!pinOk.ok) return refuse(pinOk.error);
        setChecking(true);
        try {
          // Troca já pedida antes (reclaim_key): a antiga já está liberada pela troca; não confere a antiga,
          // repete a mesma troca (mesma chave nova e segredo, idempotente).
          if (!current.reclaim_key) {
            const check = await checkHoldClaim(current.idempotency_key);
            if (!check.ok) return check.released ? released() : refuse(check.error);
          }
          const re = await reclaimForHold(current, method, acquirer);
          if (!re.ok) return refuse(re.error);
          registerKey = re.key;
        } finally {
          setChecking(false);
        }
      } else {
        setChecking(true);
        const check = await checkHoldClaim(current.idempotency_key).finally(() => setChecking(false));
        if (!check.ok) return check.released ? released() : refuse(check.error);
        // Sem a reserva desta chave neste aparelho (trava antiga, registro perdido): pede a reserva agora, com a
        // chave, a forma, a maquininha e o valor do comprovante, antes de registrar (o servidor exige, TF010).
        if (!current.idempotency_key || !localClaim(current.idempotency_key)) {
          // A reserva nova mexe no servidor: o PIN do gerente é conferido antes (PIN errado não cria reserva).
          const pinOk = store.verifyManagerPin({ managerPin: pinValue, reason }, { orderId: current.order_id, action: 'CHARGE_CONFIRMED_MANUALLY' });
          if (!pinOk.ok) return refuse(pinOk.error);
          const key = current.idempotency_key ?? uuid();
          setChecking(true);
          const c = await startPaymentClaim(true, { orderId: current.order_id, key, method, acquirer, amount: current.amount }).finally(() => setChecking(false));
          if (!c.ok && c.code === 'TF009' && current.idempotency_key) {
            // A chave já tem reserva no servidor (a desta cobrança, sem o segredo aqui), ou teve e foi liberada:
            // lê as reservas abertas da conta para saber qual.
            setChecking(true);
            const open = await openClaimKeysOf(current.order_id).finally(() => setChecking(false));
            if (!open) return refuse(CLAIM_READ_FAILED);
            if (open.has(current.idempotency_key)) return refuse(ONLY_MANAGER_RELEASES);
            // Não está aberta: foi liberada (ou não vale mais). Não registra; a trava passa a pedir o estorno.
            return released();
          }
          if (!c.ok) return refuse(c.error);
          freshClaim = c.handle;
          if (!current.idempotency_key) registerKey = key;
        }
      }
    }
    const res = useTcheStore.getState().confirmReviewedCharge(
      { orderId: hold.order_id, nsu: proof.nsu, authorization_code: proof.authorization_code ?? '', ...(externalProof?.ok ? { receipt_amount: externalProof.amount } : {}), card_brand: method === 'PIX' ? null : brand, method, acquirer, holdKey: reviewHoldKey(hold), examined: examined.current, ...(registerKey ? { registerKey } : {}) },
      { managerPin: pinValue, reason },
    );
    if (!res.ok) {
      // Nada registrado: a reserva pedida agora sai.
      freshClaim?.noCharge(`Registro pelo comprovante recusado: ${res.error}`);
      return refuse(res.error);
    }
    if (freshClaim) freshClaim.settle();
    else if (registerKey) finishReclaim(hold.idempotency_key, registerKey);
    toast.success(`${formatBRL(res.data.payment.amount)} registrado pelo comprovante · NSU ${res.data.payment.nsu}`);
    toast.alert('Registrado em audit_logs e alerta enviado ao WhatsApp do proprietário.');
    if (res.data.reviewHoldKept) toast.alert(`Pagamento registrado, mas a trava continua: ${stoneRefusalMessage()}`);
    // Stone nativa e maquininha separada: a trava só sai com o pagamento gravado no aparelho; se não saiu, a tela avisa.
    void res.data.reviewHoldSettled?.then((outcome) => {
      if (outcome === 'refused') toast.alert(`Pagamento registrado, mas a trava continua: ${stoneRefusalMessage()}`);
      else if (outcome === 'not_saved') toast.alert(REVIEW_HOLD_NOT_SAVED);
    });
    onSuccess(res.data);
    onClose();
  };

  const field = 'min-h-touch-lg w-full rounded-xl border border-slate-300 bg-base px-3 text-2xl font-black tracking-widest outline-none focus:border-ouro';
  if (hold.acquirer === 'MERCADO_PAGO') {
    return (
      <PointReviewSheet
        open={open}
        onClose={onClose}
        label={label}
        charge={{
          order_id: hold.order_id,
          idempotency_key: hold.idempotency_key ?? null,
          amount: hold.amount,
          method: hold.method === 'CREDIT' || hold.method === 'DEBIT' ? hold.method : null,
          terminal_id: hold.terminal_id ?? null,
          item_ids: hold.item_ids ?? [],
        }}
        onSuccess={onSuccess}
        onReleased={onReleased}
      />
    );
  }

  const chip = (on: boolean) => `min-h-touch rounded-xl px-3 text-sm font-bold ${on ? 'bg-ouro text-slate-950' : 'bg-slate-200 text-slate-800'}`;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={<span className="flex items-center gap-2 text-brasa"><ReceiptText className="h-6 w-6" /> Registrar cobrança aprovada</span>}
      footer={<Btn block size="lg" variant="success" disabled={!ready || pin.length !== 4 || checking} onClick={() => void submit()}>Registrar {formatBRL(hold.amount)} sem cobrar de novo</Btn>}
    >
      <div className="mb-3 rounded-xl border border-ouro/50 bg-ouro/10 p-3 text-sm">
        <div className="font-bold">{label} · {formatBRL(hold.amount)}{hold.method ? ` · ${METHOD_LABEL[hold.method]}` : ''}{hold.acquirer ? ` · ${ACQUIRER_LABEL[hold.acquirer]}` : ''}</div>
        <p className="mt-1 text-slate-700">Use só se o comprovante da maquininha mostra esta cobrança APROVADA. {external ? 'Digite o valor e os números exatamente como estão no papel.' : 'Digite o NSU e a autorização exatamente como estão no papel.'} O cliente não é cobrado de novo.</p>
      </div>

      {!hold.method && (
        <div className="mb-3">
          <p className="mb-1 text-sm font-semibold text-slate-700">Forma no comprovante</p>
          <div className="flex flex-wrap gap-2">{(Object.keys(METHOD_LABEL) as Method[]).map((m) => <button key={m} onClick={() => setMethod(m)} className={chip(method === m)}>{METHOD_LABEL[m]}</button>)}</div>
        </div>
      )}
      {!hold.acquirer && (
        <div className="mb-3">
          <p className="mb-1 text-sm font-semibold text-slate-700">Maquininha</p>
          <div className="flex flex-wrap gap-2">{UNKNOWN_CHOICES.map((a) => <button key={a} onClick={() => setAcquirer(a)} className={chip(acquirer === a)}>{ACQUIRER_LABEL[a]}</button>)}</div>
        </div>
      )}

      {external ? (
        <>
          <ExternalReceiptFields id="reviewed" method={method ?? 'CREDIT'} value={paper} disabled={checking} onChange={(next) => { setPaper(next); setError(null); }} />
          {externalProof && !externalProof.ok && (externalProof.otherAmount !== undefined || receiptFilled(method ?? 'CREDIT', paper)) && (
            <p role="alert" className="mb-3 border border-brasa bg-brasa/10 p-2 text-sm font-semibold text-brasa">{externalProof.error}{externalProof.otherAmount !== undefined ? ' Se o papel mostra mesmo esse valor, cancele a venda na maquininha e libere a conta em vez de registrar.' : ''}</p>
          )}
        </>
      ) : (
        <>
          <label htmlFor="reviewed-nsu" className="mb-1 block text-sm font-semibold text-slate-700">NSU do comprovante</label>
          <input id="reviewed-nsu" inputMode="numeric" autoComplete="off" autoCapitalize="characters" value={nsu} onChange={(e) => { setNsu(e.target.value.replace(/\D/g, '').slice(0, 12)); setError(null); }} placeholder="Só números" className={`${field} mb-3`} />
          <label htmlFor="reviewed-auth" className="mb-1 block text-sm font-semibold text-slate-700">Código de autorização (AUT / cAut)</label>
          <input id="reviewed-auth" autoComplete="off" autoCapitalize="characters" value={authCode} onChange={(e) => { setAuthCode(cleanReceiptNumber(e.target.value).slice(0, 12)); setError(null); }} placeholder="Letras e números" className={`${field} mb-3`} />
        </>
      )}

      {method !== 'PIX' && !external && (
        <div className="mb-3">
          <p className="mb-1 text-sm font-semibold text-slate-700">Bandeira (opcional)</p>
          <div className="flex flex-wrap gap-2">
            {RECEIPT_CARD_BRANDS.map((b) => <button key={b} onClick={() => setBrand(brand === b ? null : b)} className={chip(brand === b)}>{b}</button>)}
          </div>
        </div>
      )}

      <label className="mb-1 block text-sm font-semibold text-slate-700">Motivo</label>
      <textarea value={reason} maxLength={MAX_REASON_LENGTH} onChange={(e) => setReason(e.target.value.slice(0, MAX_REASON_LENGTH))} rows={2} className="mb-3 w-full rounded-xl border border-slate-300 bg-base p-3 text-base outline-none focus:border-ouro" />

      <p className="mb-2 text-center text-sm font-semibold text-slate-700">PIN do Gerente</p>
      <PinPad value={pin} onChange={(v) => { setPin(v); setError(null); }} onComplete={(v) => ready && void submit(v)} error={Boolean(error)} compact />
      {error && <p className="mt-3 rounded-lg bg-brasa/20 p-2 text-center text-sm font-semibold text-rose-700">{error}</p>}
    </Sheet>
  );
}

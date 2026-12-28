import { useEffect, useRef, useState } from 'react';
import { CreditCard } from 'lucide-react';
import { Btn } from './ui';
import { useTcheStore } from '../store/useTcheStore';
import { useAndroidBack } from '../lib/androidBack';
import { formatBRL } from '../lib/money';
import { playDeniedBuzz } from '../lib/sound';
import { requirePaymentClaim } from '../lib/payments/paymentClaim';
import { noteExternalApproved, useExternalCharge } from '../lib/payments/externalTerminal';
import type { ChargeRequest } from '../lib/payments/drivers';
import { EMPTY_RECEIPT, externalReceiptUsedHere, externalReceiptUsedOnServer, readTypedReceipt, receiptFilled, receiptUsedMessage, type TypedReceipt } from '../lib/payments/externalReceipt';
import { ExternalReceiptFields } from './ExternalReceiptFields';

const HOW: Record<ChargeRequest['method'], string> = { CREDIT: 'no crédito', DEBIT: 'no débito', PIX: 'no Pix' };

/** Cobrança na maquininha da própria loja (plano sem a integrada): o caixa passa lá e registra o comprovante aqui. */
export function ExternalChargeSheet() {
  const request = useExternalCharge((s) => s.pending?.request ?? null);
  // Uma cobrança nova começa com a janela limpa.
  return request ? <Charge key={request.request_id} request={request} /> : null;
}

type Step = 'pass' | 'receipt' | 'missing';

function Charge({ request }: { request: ChargeRequest }) {
  const [step, setStep] = useState<Step>('pass');
  const [typed, setTyped] = useState<TypedReceipt>(EMPTY_RECEIPT);
  /** O papel mostra outro valor: oferece mandar para o gerente (um erro de digitação se corrige ali mesmo). */
  const [otherAmount, setOtherAmount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const busy = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const value = formatBRL(request.amount);
  const { approve, approveOtherAmount, decline, approveWithoutReceipt } = useExternalCharge.getState();

  // Só os botões decidem: o dinheiro do cliente pode já ter saído (Voltar do Android e Esc não fecham).
  useAndroidBack(true, () => true);
  useEffect(() => {
    panel.current?.focus();
  }, []);

  const register = async () => {
    if (busy.current) return;
    const paper = readTypedReceipt(request.method, typed, request.amount);
    const refuse = (text: string) => {
      setError(text);
      playDeniedBuzz();
    };
    setOtherAmount(paper.ok ? null : paper.otherAmount ?? null);
    if (!paper.ok) return refuse(paper.error);
    const receipt = { method: request.method, amount: paper.amount, nsu: paper.nsu, authorization_code: paper.authorization_code, idempotency_key: request.idempotency_key };
    const here = externalReceiptUsedHere(useTcheStore.getState().payments, receipt);
    if (here) return refuse(receiptUsedMessage(here, request.method));
    if (requirePaymentClaim(useTcheStore.getState())) {
      busy.current = true;
      setChecking(true);
      const used = await externalReceiptUsedOnServer(receipt);
      busy.current = false;
      setChecking(false);
      if (used) return refuse(receiptUsedMessage(used, request.method));
    }
    approve(request.request_id, receipt);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 sm:items-center">
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="external-charge-title"
        tabIndex={-1}
        // As teclas de atalho da tela de baixo não valem enquanto esta janela decide.
        onKeyDown={(e) => { if (/^(F\d+|Escape)$/.test(e.key)) { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); } }}
        className="flex max-h-[94vh] w-full flex-col rounded-t-2xl border border-slate-300 bg-base outline-none sm:max-w-lg sm:rounded-2xl"
      >
        <div className="border-b border-slate-200 px-4 py-3">
          <h2 id="external-charge-title" className="flex items-center gap-2 text-lg font-bold"><CreditCard className="h-6 w-6 text-brasa" /> {step === 'pass' ? 'Cobre na sua maquininha' : step === 'receipt' ? 'Registre o comprovante' : 'Sem o comprovante'}</h2>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-4">
          <div className="mb-4 border border-slate-200 bg-surface p-3 text-center">
            <div className="text-sm text-slate-700">{request.table_label}</div>
            <div className="text-5xl font-black tabular-nums">{value}</div>
            <div className="text-lg font-bold text-brasa">{HOW[request.method]}</div>
          </div>

          {step === 'pass' && (
            <p className="text-base text-slate-700">Passe {value} {HOW[request.method]} na maquininha da loja. Depois diga aqui o que apareceu nela.</p>
          )}

          {step === 'receipt' && (
            <>
              <p className="mb-3 text-sm text-slate-700">Digite exatamente como está no comprovante da maquininha.</p>
              <ExternalReceiptFields id="external" method={request.method} value={typed} disabled={checking} autoFocus onSubmit={() => void register()} onChange={(next) => { setTyped(next); setError(null); setOtherAmount(null); }} />
              <button type="button" disabled={checking} onClick={() => { setError(null); setOtherAmount(null); setStep('missing'); }} className="min-h-touch text-sm font-semibold text-slate-700 underline">Aprovou, mas estou sem o comprovante</button>
            </>
          )}

          {step === 'missing' && (
            <p className="text-base text-slate-700">A maquininha reimprime o comprovante da última venda. Se não der agora, deixe para o gerente: a conta fica travada, sem cobrar de novo, até ele registrar os números com o PIN.</p>
          )}
        </div>

        {/* Fora da parte que rola: no celular o aviso e a saída para o gerente ficariam abaixo da dobra. */}
        {step === 'receipt' && error && (
          <div className="grid gap-2 border-t border-slate-200 px-4 pt-3">
            <p role="alert" className="border border-brasa bg-brasa/10 p-2 text-sm font-semibold text-brasa">{error}</p>
            {otherAmount !== null && (
              <Btn variant="danger" block onClick={() => approveOtherAmount(request.request_id, otherAmount)}>O comprovante mostra {formatBRL(otherAmount)}: chamar o gerente</Btn>
            )}
          </div>
        )}
        <div className="grid grid-cols-2 gap-2 border-t border-slate-200 px-4 py-3">
          {step === 'pass' && (
            <>
              <Btn variant="danger" size="lg" onClick={() => decline(request.request_id)}>Não passou</Btn>
              <Btn variant="success" size="lg" onClick={() => { noteExternalApproved(request.idempotency_key, true); setStep('receipt'); }}>Aprovou</Btn>
            </>
          )}
          {step === 'receipt' && (
            <>
              <Btn variant="secondary" size="lg" disabled={checking} onClick={() => { setError(null); setOtherAmount(null); noteExternalApproved(request.idempotency_key, false); setStep('pass'); }}>Voltar</Btn>
              <Btn variant="success" size="lg" disabled={checking || !receiptFilled(request.method, typed)} onClick={() => void register()}>{checking ? 'Conferindo…' : `Registrar ${value}`}</Btn>
            </>
          )}
          {step === 'missing' && (
            <>
              <Btn variant="secondary" size="lg" onClick={() => approveWithoutReceipt(request.request_id)}>Deixar para o gerente</Btn>
              <Btn variant="success" size="lg" onClick={() => setStep('receipt')}>Digitar os números</Btn>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { CreditCard } from 'lucide-react';
import { Btn } from './ui';
import { useTcheStore } from '../store/useTcheStore';
import { useAndroidBack } from '../lib/androidBack';
import { formatBRL } from '../lib/money';
import { playDeniedBuzz } from '../lib/sound';
import { requirePaymentClaim } from '../lib/payments/paymentClaim';
import { useExternalCharge } from '../lib/payments/externalTerminal';
import type { ChargeRequest } from '../lib/payments/drivers';
import { AUTHORIZATION_MAX, checkExternalReceipt, cleanReceiptNumber, externalReceiptUsedHere, externalReceiptUsedOnServer, NSU_MAX, receiptUsedMessage } from '../lib/payments/externalReceipt';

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
  const [nsu, setNsu] = useState('');
  const [authCode, setAuthCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const busy = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const authRef = useRef<HTMLInputElement>(null);
  const pix = request.method === 'PIX';
  const value = formatBRL(request.amount);
  const { approve, decline, approveWithoutReceipt } = useExternalCharge.getState();

  // Só os botões decidem: o dinheiro do cliente pode já ter saído (Voltar do Android e Esc não fecham).
  useAndroidBack(true, () => true);
  useEffect(() => {
    panel.current?.focus();
  }, []);

  const register = async () => {
    if (busy.current) return;
    const proof = checkExternalReceipt(request.method, { nsu, authorization_code: authCode });
    const refuse = (text: string) => {
      setError(text);
      playDeniedBuzz();
    };
    if (!proof.ok) return refuse(proof.error);
    const receipt = { method: request.method, nsu: proof.nsu, authorization_code: proof.authorization_code, idempotency_key: request.idempotency_key };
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

  const field = 'min-h-touch-lg w-full rounded-xl border border-slate-300 bg-base px-3 text-2xl font-black tracking-wider outline-none focus:border-brasa';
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
              <p className="mb-3 text-sm text-slate-700">Digite {pix ? 'o número' : 'os números'} exatamente como {pix ? 'está' : 'estão'} no comprovante da maquininha.</p>
              <label htmlFor="external-nsu" className="mb-1 block text-sm font-semibold text-slate-700">{pix ? 'NSU ou código da transação (ID) do Pix' : 'NSU (pode aparecer como DOC ou CV)'}</label>
              <input
                id="external-nsu" autoFocus autoComplete="off" autoCapitalize="characters" inputMode={pix ? 'text' : 'numeric'} value={nsu} disabled={checking}
                onChange={(e) => { setNsu(cleanReceiptNumber(e.target.value).slice(0, NSU_MAX)); setError(null); }}
                onKeyDown={(e) => { if (e.key === 'Enter') { if (pix) void register(); else authRef.current?.focus(); } }}
                className={`${field} ${pix ? 'text-lg' : ''} mb-3`}
              />
              {!pix && (
                <>
                  <label htmlFor="external-auth" className="mb-1 block text-sm font-semibold text-slate-700">Código de autorização (AUT)</label>
                  <input
                    id="external-auth" ref={authRef} autoComplete="off" autoCapitalize="characters" value={authCode} disabled={checking}
                    onChange={(e) => { setAuthCode(cleanReceiptNumber(e.target.value).slice(0, AUTHORIZATION_MAX)); setError(null); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') void register(); }}
                    className={`${field} mb-3`}
                  />
                </>
              )}
              {error && <p role="alert" className="mb-3 border border-brasa bg-brasa/10 p-2 text-sm font-semibold text-brasa">{error}</p>}
              <button type="button" disabled={checking} onClick={() => { setError(null); setStep('missing'); }} className="min-h-touch text-sm font-semibold text-slate-700 underline">Aprovou, mas estou sem o comprovante</button>
            </>
          )}

          {step === 'missing' && (
            <p className="text-base text-slate-700">A maquininha reimprime o comprovante da última venda. Se não der agora, deixe para o gerente: a conta fica travada, sem cobrar de novo, até ele registrar os números com o PIN.</p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2 border-t border-slate-200 px-4 py-3">
          {step === 'pass' && (
            <>
              <Btn variant="danger" size="lg" onClick={() => decline(request.request_id)}>Não passou</Btn>
              <Btn variant="success" size="lg" onClick={() => setStep('receipt')}>Aprovou</Btn>
            </>
          )}
          {step === 'receipt' && (
            <>
              <Btn variant="secondary" size="lg" disabled={checking} onClick={() => { setError(null); setStep('pass'); }}>Voltar</Btn>
              <Btn variant="success" size="lg" disabled={checking || !nsu || (!pix && !authCode)} onClick={() => void register()}>{checking ? 'Conferindo…' : `Registrar ${value}`}</Btn>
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

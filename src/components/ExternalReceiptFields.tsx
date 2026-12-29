import { useRef } from 'react';
import { cleanReceiptNumber, type ExternalMethod, type TypedReceipt } from '../lib/payments/externalReceipt';

/**
 * O que está no papel da maquininha separada: valor, NSU e autorização (cartão) ou código da transação (Pix). O mesmo
 * formulário no caixa e na conferência do gerente. Nada é cortado: número comprido demais fica inteiro na tela e é recusado.
 */
export function ExternalReceiptFields({ id, method, value, onChange, onSubmit, disabled, autoFocus }: {
  id: string;
  method: ExternalMethod;
  value: TypedReceipt;
  onChange: (next: TypedReceipt) => void;
  /** Enter no último campo. */
  onSubmit?: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const nsuRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const pix = method === 'PIX';
  const field = 'min-h-touch-lg w-full rounded-xl border border-slate-300 bg-base px-3 text-2xl font-black tracking-wider outline-none focus:border-brasa';
  const label = 'mb-1 block text-sm font-semibold text-slate-700';
  const set = (part: Partial<TypedReceipt>) => onChange({ ...value, ...part });
  return (
    <>
      <label htmlFor={`${id}-amount`} className={label}>Valor no comprovante (R$)</label>
      <input
        id={`${id}-amount`} autoFocus={autoFocus} autoComplete="off" inputMode="decimal" placeholder="0,00" value={value.amount} disabled={disabled}
        onChange={(e) => set({ amount: e.target.value })}
        onKeyDown={(e) => { if (e.key === 'Enter') nsuRef.current?.focus(); }}
        className={`${field} mb-3`}
      />
      <label htmlFor={`${id}-nsu`} className={label}>NSU (pode aparecer como DOC ou CV)</label>
      <input
        id={`${id}-nsu`} ref={nsuRef} autoComplete="off" autoCapitalize="characters" inputMode="numeric" value={value.nsu} disabled={disabled}
        onChange={(e) => set({ nsu: cleanReceiptNumber(e.target.value) })}
        onKeyDown={(e) => { if (e.key === 'Enter') { if (pix && value.noCode) onSubmit?.(); else codeRef.current?.focus(); } }}
        className={`${field} mb-3`}
      />
      <label htmlFor={`${id}-code`} className={label}>{pix ? 'Código da transação do Pix (ID)' : 'Código de autorização (AUT)'}</label>
      <input
        id={`${id}-code`} ref={codeRef} autoComplete="off" autoCapitalize="characters" value={value.code} disabled={disabled || (pix && value.noCode)}
        onChange={(e) => set({ code: cleanReceiptNumber(e.target.value) })}
        onKeyDown={(e) => { if (e.key === 'Enter') onSubmit?.(); }}
        className={`${field} ${pix ? 'text-lg' : ''} mb-3 disabled:opacity-50`}
      />
      {pix && (
        <label className="mb-3 flex min-h-touch items-center gap-3 text-sm font-semibold text-slate-700">
          <input type="checkbox" checked={value.noCode} disabled={disabled} onChange={(e) => set({ noCode: e.target.checked, ...(e.target.checked ? { code: '' } : {}) })} className="h-6 w-6" />
          O comprovante não mostra esse código
        </label>
      )}
    </>
  );
}

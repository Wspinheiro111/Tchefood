import { useEffect, useState } from 'react';
import { HelpCircle, Wifi, WifiOff } from 'lucide-react';
import { BrandLogo } from '../components/Brand';
import { PinPad } from '../components/PinPad';
import { useTcheStore } from '../store/useTcheStore';
import { playDeniedBuzz, vibrate } from '../lib/sound';
import { useOnline } from '../lib/useOnline';
import { SEED_TENANT } from '../data/seed';

export function LoginScreen({ onHelp }: { onHelp?: () => void } = {}) {
  const login = useTcheStore((s) => s.login);
  const tenant = useTcheStore((s) => s.tenant);
  const online = useOnline();
  // Tentativa errada ainda sendo gravada no aparelho: o teclado espera (P1-04 do PR #88).
  const saving = useTcheStore((s) => Boolean(s.loginSaving));
  // PINs de demonstração só na loja de demonstração (auditoria 360°, P3-FOOD-008).
  const isDemo = tenant.id === SEED_TENANT.id;
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);

  const reject = (message: string) => {
    setError(message);
    playDeniedBuzz();
    vibrate(120);
    setTimeout(() => setPin(''), 300);
  };
  // Resposta definitiva da tentativa errada: só chega depois de gravada (P1-04 do PR #88).
  const finalMessage = useTcheStore((s) => s.loginMessage ?? null);
  useEffect(() => {
    if (finalMessage) reject(finalMessage);
  }, [finalMessage]); // eslint-disable-line react-hooks/exhaustive-deps

  const attempt = (value: string) => {
    useTcheStore.setState({ loginMessage: null } as never);
    const res = login(value);
    if (res.ok) return;
    if ((res as { pending?: boolean }).pending) setError(null); // mensagem neutra enquanto grava
    else reject(res.error);
  };

  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-surface px-4 py-8">
      <div className="mb-6 flex flex-col items-center text-center">
        <h1 className="mb-2">
          <BrandLogo effect className="h-20 w-auto max-w-[min(90vw,360px)] sm:h-24" />
        </h1>
        <p className="text-sm text-slate-500">{tenant.name} · {tenant.city}/{tenant.state}</p>
        <span className={`mt-2 inline-flex items-center gap-1 text-xs ${online ? 'text-verde' : 'text-brasa'}`}>
          {online ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />} {online ? 'Online' : 'Offline — operando pela fila local'}
        </span>
      </div>
      <p className="mb-4 text-lg font-semibold">Digite seu PIN</p>
      <PinPad value={pin} onChange={(v) => { setPin(v); setError(null); }} onComplete={attempt} error={Boolean(error)} disabled={saving} />
      <p className="mt-4 h-6 text-center text-sm font-semibold text-rose-600">{error ?? (saving ? 'Verificando...' : null)}</p>
      {onHelp && (
        <button onClick={onHelp} className="mt-4 inline-flex min-h-touch items-center gap-2 rounded-xl px-4 text-sm font-bold text-brasa">
          <HelpCircle className="h-5 w-5" /> Central de ajuda (esqueci meu PIN, primeiros passos)
        </button>
      )}
      {isDemo && (
        <div className="mt-6 grid w-full max-w-xs grid-cols-2 gap-2 text-xs text-slate-500">
          <span>1111 · Garçom Tião</span>
          <span>2222 · Garçom Duda</span>
          <span>7777 · Cozinha (KDS)</span>
          <span>9999 · Gerente</span>
          <span>8888 · Dono</span>
          <span>5555 · Caixa</span>
          <span>4444 · Totem (cliente)</span>
        </div>
      )}
    </div>
  );
}

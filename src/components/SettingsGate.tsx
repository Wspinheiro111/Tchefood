import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { confirmNewDevice, settingsFailure, subscribeStorageStatus } from '../lib/idbStorage';
import { Btn } from './ui';

/** Store de ajuste auxiliar gravado com `idbSettingsStorage` (metas e taxas do dono, cardápio AR). */
interface SettingsStore {
  persist: { getOptions: () => { name?: string }; rehydrate: () => Promise<void> | void };
}
const nameOf = (store: SettingsStore) => store.persist.getOptions().name ?? '';

/** Por que o ajuste não pode ser usado agora (null: está aberto). */
export function useSettingsFailure(store: SettingsStore) {
  const read = () => settingsFailure(nameOf(store));
  return useSyncExternalStore(subscribeStorageStatus, read, read);
}

/**
 * A parte da tela que depende de um ajuste salvo no aparelho. Enquanto ele abre, ela espera; se ele não abriu, no lugar
 * dela aparece o aviso. Ninguém vê conta feita com o padrão nem muda o que ainda vai ser trocado pelo que está salvo, e o
 * resto do app segue funcionando (GPT, rodadas 2 e 3 do PR #92).
 */
export function SettingsGate({ store, what, children }: { store: SettingsStore; what: string; children: ReactNode }) {
  const failure = useSettingsFailure(store);
  const [confirming, setConfirming] = useState(false);
  if (!failure) return <>{children}</>;
  if (failure.reason === 'loading') {
    return <p role="status" className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">Abrindo {what}…</p>;
  }
  const reopen = () => {
    setConfirming(false);
    void store.persist.rehydrate();
  };
  // Só quando o ajuste pode mesmo não existir (nunca lido ou sumido) dá para começar do zero, em dois toques.
  const maybeEmpty = failure.reason === 'unknown' || failure.reason === 'missing';
  return (
    <section role="alert" className="space-y-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-slate-800">
      <h3 className="font-black">Esta parte não abriu neste aparelho</h3>
      {confirming ? (
        <p>Esta parte vai abrir vazia, sem {what}. Só continue se não havia nada salvo neste aparelho ou se já se sabe que se perdeu.</p>
      ) : (
        <p>
          O app não conseguiu ler {what}. Nada foi apagado, e esta parte fica parada para nada ser gravado por cima
          {failure.reason === 'blocked' ? ' (a última mudança feita aqui pode não ter sido salva)' : ''}. O resto do app funciona normalmente. Se o aviso continuar, chame o suporte.
        </p>
      )}
      {!confirming && <p className="break-words text-xs text-slate-500">Para o suporte: {failure.detail}</p>}
      <div className="flex flex-wrap gap-2">
        {confirming ? (
          <>
            <Btn variant="gold" onClick={() => setConfirming(false)}>Voltar</Btn>
            <Btn variant="secondary" onClick={() => { confirmNewDevice(nameOf(store)); reopen(); }}>Começar do zero</Btn>
          </>
        ) : (
          <>
            <Btn variant="gold" onClick={reopen}>Tentar de novo</Btn>
            {maybeEmpty && <Btn variant="secondary" onClick={() => setConfirming(true)}>Não havia nada salvo</Btn>}
          </>
        )}
      </div>
    </section>
  );
}

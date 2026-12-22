import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useAndroidBack } from '../lib/androidBack';
import { getStorageStatus, loadFailure, onWriterAvailable, subscribeStorageStatus } from '../lib/idbStorage';
import { openAsNewDevice } from '../store/useTcheStore';

export const STORAGE_READONLY_MESSAGE =
  'O Tchê Food já está aberto em outra janela ou aba deste aparelho. Esta aqui só mostra a tela e NÃO grava nada: vendas, pagamentos e alterações feitas aqui não ficam salvas. Feche esta janela e use a outra.';
export const STORAGE_BLOCKED_MESSAGE =
  'Este aparelho não conseguiu confirmar qual é o estado mais novo salvo. Para não cobrir dados mais novos, nada pode ser feito até recarregar o app. Toque em Recarregar.';
export const STORAGE_FAILED_MESSAGE =
  'O app não conseguiu abrir os dados salvos neste aparelho. Nada foi apagado e nada é gravado por cima. Toque em Recarregar. Se este aviso continuar, não limpe os dados do app nem o desinstale: chame o suporte.';

const GUARD = {
  readonly: { title: 'Outra janela está em uso', text: STORAGE_READONLY_MESSAGE },
  blocked: { title: 'Reabra o app', text: STORAGE_BLOCKED_MESSAGE },
  failed: { title: 'Não deu para abrir os dados', text: STORAGE_FAILED_MESSAGE },
} as const;

/**
 * Falhas em que o aparelho pode ser mesmo novo (ou ter perdido os dados): além de recarregar, a pessoa pode começar do
 * zero, em dois toques. Nunca sozinho, e nada é apagado por isso (GPT, rodada 1 do PR #92).
 */
export const NEW_DEVICE = {
  unknown: {
    title: 'Não deu para ler este aparelho',
    text: 'O app não conseguiu ler o armazenamento deste aparelho, então não sabe se já existe uma loja salva aqui. Nada foi apagado e nada é gravado por cima. Toque em Recarregar. Se este aparelho já foi usado com o Tchê Food e o aviso continuar, chame o suporte.',
    start: 'É o primeiro uso neste aparelho',
    confirm: 'Só continue se este aparelho nunca teve uma loja. Se houver uma loja salva aqui, ela continua guardada e volta a abrir quando o armazenamento funcionar, mas o que for lançado agora não entra nela.',
    go: 'Continuar como aparelho novo',
  },
  missing: {
    title: 'Os dados salvos não foram encontrados',
    text: 'Este aparelho já teve uma loja salva, mas os dados não estão mais aqui: o navegador ou o sistema pode ter apagado. Antes de continuar, toque em Recarregar e, se o aviso continuar, chame o suporte: pode haver venda que só existia neste aparelho.',
    start: 'Começar de novo neste aparelho',
    confirm: 'O app vai abrir sem a loja. Se ela usa a nuvem, entre de novo na aba Nuvem para baixar o que já foi enviado. Venda que só existia neste aparelho não volta por aqui.',
    go: 'Começar sem os dados antigos',
  },
} as const;

/** Tela cheia que impede o trabalho sobre um estado que não pode ser gravado (GPT, rodada 27 do PR #54, P1-02). */
export function StorageGuard() {
  const status = useSyncExternalStore(subscribeStorageStatus, getStorageStatus, getStorageStatus);
  const failure = useSyncExternalStore(subscribeStorageStatus, loadFailure, loadFailure);
  const [confirming, setConfirming] = useState(false);
  // Atrás da tela cheia nada pode receber foco nem teclado (leitor de código de barras): o app todo fica inerte.
  useEffect(() => {
    if (status === 'ok') return;
    const root = document.getElementById('root');
    root?.setAttribute('inert', '');
    return () => root?.removeAttribute('inert');
  }, [status]);
  // A instância escritora fechou: esta (só leitura) recarrega para assumir e hidratar o estado gravado.
  useEffect(() => {
    if (status !== 'readonly') return;
    return onWriterAvailable(() => {
      try {
        window.location.reload();
      } catch {
        // o botão Recarregar continua valendo
      }
    });
  }, [status]);
  // Página restaurada do cache de navegação (bfcache): o lock de escritor é solto ao congelar a página, então o estado em
  // memória pode estar velho e já não há exclusividade. Recarrega para hidratar de novo e pedir o lock.
  useEffect(() => {
    const onShow = (e: Event) => {
      if ((e as PageTransitionEvent).persisted) {
        try {
          window.location.reload();
        } catch {
          // sem como recarregar
        }
      }
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);
  // Nada atrás desta tela pode reagir ao Voltar do Android: ele desfaz a confirmação ou sai do app.
  useAndroidBack(status !== 'ok', () => {
    if (!confirming) return false;
    setConfirming(false);
    return true;
  });
  if (status === 'ok') return null;
  const reason = status === 'failed' ? failure?.reason : undefined;
  const fresh = reason === 'unknown' || reason === 'missing' ? NEW_DEVICE[reason] : null;
  const { title, text } = fresh ?? GUARD[status];
  // Fora do #root: o root fica inerte e o diálogo precisa continuar clicável e acessível (Codex, rodada 29 do PR #54).
  return createPortal(
    <div role="alertdialog" aria-modal="true" aria-label="Armazenamento bloqueado" className="fixed inset-0 z-[100] grid place-items-center bg-black/80 p-6">
      <div className="max-w-md rounded-2xl bg-white p-6 text-center shadow-xl">
        <h2 className="mb-2 text-lg font-black text-brasa">{title}</h2>
        <p className="mb-4 text-sm font-semibold text-slate-700">{fresh && confirming ? fresh.confirm : text}</p>
        {status === 'failed' && <p className="mb-4 break-words text-xs text-slate-500">Para o suporte: {failure?.detail}</p>}
        {fresh && confirming ? (
          <div className="grid gap-2">
            <button onClick={() => setConfirming(false)} className="min-h-touch rounded-xl bg-brasa px-5 font-black text-white">
              Voltar
            </button>
            <button onClick={() => { setConfirming(false); void openAsNewDevice(); }} className="min-h-touch rounded-xl border border-slate-300 px-5 font-bold text-slate-700">
              {fresh.go}
            </button>
          </div>
        ) : (
          <div className="grid gap-2">
            <button onClick={() => window.location.reload()} className="min-h-touch rounded-xl bg-brasa px-5 font-black text-white">
              Recarregar
            </button>
            {fresh && (
              <button onClick={() => setConfirming(true)} className="min-h-touch rounded-xl border border-slate-300 px-5 font-bold text-slate-700">
                {fresh.start}
              </button>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

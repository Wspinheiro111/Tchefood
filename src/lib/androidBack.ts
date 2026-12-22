import { useEffect, useRef } from 'react';

/**
 * Botão Voltar do Android no APK.
 *
 * As telas do sistema não mudam o endereço da página, então a WebView nunca tem "página anterior" e o
 * Voltar fechava o app. Agora a casca (MainActivity.onBackPressed) pergunta aqui primeiro, chamando
 * window.tchefoodVoltar(). Quem abriu por último responde: true = tratei (fechei a janela, voltei uma
 * tela ou segurei o toque de propósito); false = estou na tela inicial, o Android pode sair do app.
 */
export type BackHandler = () => boolean;

type Entry = { current: BackHandler };
const stack: Entry[] = [];

export function handleAndroidBack(): boolean {
  const top = stack[stack.length - 1];
  return top ? top.current() : false;
}

declare global {
  interface Window {
    /** Chamada pelo APK (android/.../MainActivity.java). O nome precisa ser igual nos dois lados. */
    tchefoodVoltar?: () => boolean;
  }
}

if (typeof window !== 'undefined') window.tchefoodVoltar = handleAndroidBack;

/**
 * Enquanto `active`, o Voltar vai para `handler`. O último a ficar ativo é o primeiro a responder.
 * `base`: só responde quando ninguém mais responde, não importa a ordem de montagem (o React monta os filhos antes do
 * pai, então o App entraria por cima da tela que nasce junto com ele).
 */
export function useAndroidBack(active: boolean, handler: BackHandler, base = false): void {
  const entry = useRef<BackHandler>(handler);
  entry.current = handler;
  useEffect(() => {
    if (!active) return;
    if (base) stack.unshift(entry);
    else stack.push(entry);
    return () => {
      stack.splice(stack.lastIndexOf(entry), 1);
    };
  }, [active, base]);
}

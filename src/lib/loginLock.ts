/**
 * Bloqueio progressivo do login por PIN no aparelho (auditoria 360°, P1-FOOD-002).
 * As 4 primeiras falhas seguidas só mostram o erro; da 5ª em diante o aparelho espera
 * 30 s, 60 s, 120 s... até 15 min.
 *
 * Referência de tempo (GPT, rodada 1 do PR #88): o relógio civil (data e hora do sistema) NÃO é
 * fronteira de segurança, porque quem tem o aparelho na mão muda a hora. Por isso a espera é
 * medida por um relógio monotônico (performance.now), que não anda nem volta quando a hora é
 * mudada. Política:
 *  - Na mesma sessão do app: a espera só passa com tempo real decorrido. Adiantar ou atrasar a
 *    hora do sistema não libera nem prolonga nada.
 *  - Depois de fechar e abrir o app (ou recarregar a página) o relógio monotônico recomeça e não
 *    há como saber quanto tempo passou de verdade sem confiar na hora do sistema. A espera
 *    então RECOMEÇA INTEIRA (no máximo 15 min), contada a partir da primeira tentativa depois de
 *    abrir. Reiniciar nunca libera, só reinicia a espera; e a espera nunca passa de 15 min,
 *    mesmo que a hora do aparelho seja corrigida para trás.
 *  - Gravação (GPT, rodada 2 do PR #88): cada tentativa errada é gravada no aparelho e conferida por
 *    leitura de volta (awaitPersisted) antes de a tela aceitar outra. Enquanto grava, nenhuma tentativa
 *    entra, nem a do PIN certo; se a gravação falha, o login fecha até uma gravação dar certo.
 *    Limite que sobra: encerrar o app à força no instante entre a tentativa e o fim da gravação perde
 *    essa tentativa em voo (uma só, porque a seguinte só entra depois da gravação).
 *  - Funciona sem internet. Não depende de relógio do servidor.
 * Limite desta proteção: ela é local. Quem apaga os dados do app (ou limpa o IndexedDB) zera o
 * contador, e duas abas do navegador na mesma loja contam separado. Ela segura tentativa de
 * adivinhar o PIN na tela, não substitui PIN com verificador criptográfico (próximas frentes).
 */
export const LOGIN_FREE_ATTEMPTS = 4;
export const LOGIN_LOCK_BASE_MS = 30_000;
export const LOGIN_LOCK_MAX_MS = 15 * 60_000;

/** Espera (ms) depois da falha de número `failures` (1 = primeira falha seguida). 0 = sem bloqueio. */
export function loginLockMs(failures: number): number {
  if (!Number.isFinite(failures) || failures <= LOGIN_FREE_ATTEMPTS) return 0;
  const step = Math.min(failures - LOGIN_FREE_ATTEMPTS - 1, 10);
  return Math.min(LOGIN_LOCK_BASE_MS * 2 ** step, LOGIN_LOCK_MAX_MS);
}

/** Relógio monotônico em ms: não é afetado por mudança de data e hora do sistema. */
export function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

/**
 * Quanto falta da espera (ms), medindo só pelo relógio monotônico. `startedAt` é o instante
 * monotônico em que a espera começou; sem ele (app recém-aberto) a espera ainda não começou a
 * correr e vale inteira. Nunca passa de LOGIN_LOCK_MAX_MS, mesmo com valor persistido adulterado.
 */
export function loginLockRemainingMs(lockMs: number | null | undefined, startedAt: number | null, mono: number): number {
  if (!lockMs || !Number.isFinite(lockMs) || lockMs <= 0) return 0;
  const total = Math.min(lockMs, LOGIN_LOCK_MAX_MS);
  if (startedAt === null) return total;
  const elapsed = mono - startedAt;
  if (!(elapsed >= 0)) return total;
  return Math.max(0, total - elapsed);
}

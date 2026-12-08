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
 *  - Gravação (GPT, rodadas 2 a 5 do PR #88): toda tentativa é reservada (contada como falha) e gravada no
 *    aparelho, com leitura de volta (awaitPersisted), ANTES de o PIN ser conferido. PIN certo e errado
 *    seguem o mesmo caminho e ficam pendentes até a gravação ser confirmada; só então a sessão abre ou a
 *    rejeição aparece, e o PIN certo devolve a tentativa reservada (contador zerado). Enquanto grava,
 *    nenhuma outra tentativa entra; se a gravação falha, o login fica fechado (nem sessão nem resposta
 *    sobre o PIN) até uma gravação dar certo. O PIN certo só abre a sessão depois de o contador zerado
 *    também estar gravado (rodada 6, P2-06), e a espera só começa a contar depois da gravação confirmada,
 *    para a mensagem e o bloqueio valerem o mesmo (rodada 6, P2-07). Encerrar o app no meio da gravação não revela nada, porque o
 *    resultado só existe depois dela. A conclusão do PIN certo tem três gravações (rodadas 8 a 12, P2-09 a P2-11): 1) contador zerado + registro da
 *    reserva (`loginTxn`), SEM sessão; 2) sessão PROVISÓRIA, com o registro ainda no disco, depois de uma revalidação;
 *    3) confirmação (registro limpo), depois de revalidar de novo. Enquanto o registro existir, qualquer reabertura
 *    descarta a sessão e restaura a reserva, sem consultar o cadastro salvo; assim nenhuma falha entre as gravações
 *    (nem a da regravação da reserva) deixa uma sessão rejeitada recuperável. O ponto de conclusão é a confirmação
 *    (3) gravada: revogação recebida até ali recusa o login e preserva a reserva; depois dela é revogação posterior,
 *    tratada como a de qualquer sessão aberta. Leituras da nuvem que chegam com o login gravando são recusadas com
 *    aviso (a sincronização lê de novo na rodada seguinte), guardadas e aplicadas pelo login nos pontos de decisão
 *    (P1-11 e P2-12).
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

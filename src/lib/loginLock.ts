/**
 * Bloqueio progressivo do login por PIN no aparelho (auditoria 360°, P1-FOOD-002).
 * As 4 primeiras falhas seguidas só mostram o erro; da 5ª em diante o aparelho espera
 * 30 s, 60 s, 120 s... até 15 min. O contador vai no estado persistido do aparelho:
 * fechar e abrir o app não zera a espera.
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

/** Segundos que faltam para o login voltar, ou 0 se está liberado. */
export function loginLockSecondsLeft(lockedUntil: number | null | undefined, now: number): number {
  if (!lockedUntil || lockedUntil <= now) return 0;
  return Math.ceil((lockedUntil - now) / 1000);
}

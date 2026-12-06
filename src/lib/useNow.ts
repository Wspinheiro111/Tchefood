import { useEffect, useState } from 'react';

/**
 * Relógio de baixo custo para telas que ficam abertas por horas: atualiza a cada `everyMs`
 * (padrão 5 min) e na hora em que a aba volta a ficar visível ou ganha foco.
 */
export function useNow(everyMs = 300_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = () => setNow(new Date());
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    const id = setInterval(tick, everyMs);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [everyMs]);
  return now;
}

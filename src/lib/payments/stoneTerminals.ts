/** Cadastro da maquininha Stone pela nuvem: o número de série da etiqueta (o Pagar.me devolve em maiúsculas). */
export const STONE_SERIAL = /^[A-Z0-9_-]{4,60}$/;

export function normalizeStoneSerial(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * A cobrança pela nuvem ainda não está ligada no aparelho (driver no PR 2b): o caixa cairia no simulador da Stone e um
 * "aprovado" simulado registraria pagamento sem dinheiro. Enquanto for false, a maquininha cadastrada aqui não pode ser ativada.
 */
export const STONE_CLOUD_DRIVER_READY = false;
export const STONE_ACTIVATION_BLOCKED = 'A cobrança pela nuvem da Stone ainda não está ligada no caixa: por enquanto a maquininha fica só cadastrada, desativada.';

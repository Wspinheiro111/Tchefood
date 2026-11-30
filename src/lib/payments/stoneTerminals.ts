/** Cadastro da maquininha Stone pela nuvem: o número de série da etiqueta (o Pagar.me devolve em maiúsculas). */
export const STONE_SERIAL = /^[A-Z0-9_-]{4,60}$/;

export function normalizeStoneSerial(raw: string): string {
  return raw.trim().toUpperCase();
}

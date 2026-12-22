/**
 * Leitura única do valor em reais que a pessoa digita. Todo campo de dinheiro passa por aqui: duas
 * telas lendo o mesmo texto de jeitos diferentes davam troco errado ("1.000,00") e "50.00" virava 5.000.
 */

/** Aviso padrão para o texto que não deu para ler como dinheiro. */
export const MONEY_NOT_UNDERSTOOD = 'Valor não entendido. Escreva como 50,00 ou 1.250,00.';

/** "1.250,00" / "1.250,5": milhar com ponto e centavo com vírgula. */
const BR_GROUPED = /^[1-9]\d{0,2}(\.\d{3})+,\d{0,2}$/;
/** "1250,00" / "50," (ainda digitando). */
const BR_PLAIN = /^\d+,\d{0,2}$/;
/** "1.250" / "12.000": sem vírgula, ponto seguido de três dígitos é milhar. */
const THOUSANDS = /^[1-9]\d{0,2}(\.\d{3})+$/;
/** "50" / "50.00" / "12.5": ponto com até duas casas é centavo. */
const DOT_DECIMAL = /^\d+(\.\d{0,2})?$/;

/** Valor em reais; NaN quando o campo está vazio ou o texto não é um valor em dinheiro (nunca adivinha). */
export function parseMoneyInput(raw: string): number {
  const t = raw.trim().replace(/^R\$\s*/, '');
  if (BR_GROUPED.test(t) || BR_PLAIN.test(t)) return Number(t.replace(/\./g, '').replace(',', '.'));
  if (THOUSANDS.test(t)) return Number(t.replace(/\./g, ''));
  return DOT_DECIMAL.test(t) ? Number(t) : NaN;
}

/** Campo opcional ("valor recebido"): em branco vale 0; texto que não deu para ler continua NaN. */
export function parseOptionalMoney(raw: string): number {
  return raw.trim() === '' ? 0 : parseMoneyInput(raw);
}

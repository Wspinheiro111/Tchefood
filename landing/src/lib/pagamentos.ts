/**
 * Maquininhas integradas (TEF): quais são, o que cada uma cobra e em que plano começam.
 * É a única fonte desses dados. O card do plano, a lista de funções e as Dúvidas montam o texto
 * a partir daqui, então mudar uma maquininha ou uma forma de pagamento muda a página inteira.
 */
import type { PlanoId } from './config';

export type Modalidade = 'crédito à vista' | 'débito' | 'Pix';

export interface Maquininha {
  /** Nome curto, para o card do plano e os títulos. */
  nome: string;
  /** Nome com artigo, para as frases. */
  naFrase: string;
  modalidades: Modalidade[];
}

export const TEF: { plano: PlanoId; maquininhas: Maquininha[] } = {
  plano: 'salao-pro',
  maquininhas: [
    { nome: 'Point Smart', naFrase: 'a Point Smart do Mercado Pago', modalidades: ['crédito à vista', 'débito', 'Pix'] },
    { nome: 'Stone', naFrase: 'a Stone', modalidades: ['crédito à vista', 'débito', 'Pix'] },
    { nome: 'PagBank', naFrase: 'o PagBank', modalidades: ['crédito à vista', 'débito', 'Pix'] },
  ],
};

export function lista(itens: string[]): string {
  return itens.length < 2 ? itens.join('') : `${itens.slice(0, -1).join(', ')} e ${itens[itens.length - 1]}`;
}

/**
 * "a Point Smart do Mercado Pago, a Stone e o PagBank, no crédito à vista, no débito e no Pix".
 * Maquininhas com formas de pagamento diferentes saem em trechos separados por ponto e vírgula.
 */
export function maquininhasEFormas(maquininhas: Maquininha[] = TEF.maquininhas): string {
  const grupos = new Map<string, string[]>();
  for (const m of maquininhas) {
    const formas = lista(m.modalidades.map((f) => `no ${f}`));
    grupos.set(formas, [...(grupos.get(formas) ?? []), m.naFrase]);
  }
  return [...grupos].map(([formas, nomes]) => `${lista(nomes)}, ${formas}`).join('; ');
}

/**
 * Plano sem TEF: a loja cobra na maquininha que já tem e registra o número do comprovante. O mesmo texto no card do
 * plano e no título da lista de funções. Nos planos com TEF não existe: lá a cobrança é a integrada.
 */
export const NOME_MAQUININHA_SEPARADA = 'Registro de cartão e Pix da sua maquininha';

/** O mesmo texto no card do plano e no título da lista de funções. */
export const NOME_TEF = `Maquininha integrada (TEF): ${lista(TEF.maquininhas.map((m) => m.nome))}`;

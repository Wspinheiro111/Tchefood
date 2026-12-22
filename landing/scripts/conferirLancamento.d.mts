export interface ItemLancamento {
  id: string;
  grupo: 'construir' | 'terceiros' | 'testar';
  /** Nome da função, ou da marca, como aparece na página. `null` = não é uma função da página. */
  naPagina: string | null;
  falta: string;
  estado: 'falta' | 'pronto' | 'fora';
  /** Dia em que saiu de "falta" (AAAA-MM-DD). */
  em?: string;
  /** PR ou teste que mostra que ficou pronto, ou por que saiu da página. */
  prova?: string;
}
type Ambiente = Record<string, string | undefined>;
export function validarItens(itens: unknown): ItemLancamento[];
export function lerItens(): ItemLancamento[];
export function buildDePublicacao(env: Ambiente): boolean;
export function mensagemPendencias(faltam: ItemLancamento[]): string;
export function conferir(opcoes: { publicar: boolean; itens?: ItemLancamento[] }): string | null;
export function conferirAntesDoBuild(env?: Ambiente): string | null;
export function listaEmMarkdown(itens: ItemLancamento[]): string;
export function markdownAtualizado(md: string, itens: ItemLancamento[]): string;

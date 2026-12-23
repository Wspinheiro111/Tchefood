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
/** Ids obrigatórios da lista e as palavras que anunciam cada um na página. */
export const ANUNCIOS: Record<string, string[]>;
type Ambiente = Record<string, string | undefined>;
export function validarItens(itens: unknown): ItemLancamento[];
export function lerItens(): ItemLancamento[];
export function buildDePublicacao(env: Ambiente): boolean;
export function mensagemPendencias(faltam: ItemLancamento[]): string;
export function textoDaPagina(pasta?: string): Promise<string>;
export function diferencas(itens: ItemLancamento[], pagina: string): string[];
export function conferir(opcoes: { publicar: boolean; itens: unknown; pagina: string }): string | null;
export function conferirProjeto(publicar: boolean): Promise<string | null>;
export function conferirAntesDoBuild(env?: Ambiente): Promise<string | null>;
export function listaEmMarkdown(itens: ItemLancamento[]): string;
export function markdownAtualizado(md: string, itens: ItemLancamento[]): string;

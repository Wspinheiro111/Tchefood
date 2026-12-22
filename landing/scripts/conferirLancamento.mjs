/**
 * Trava de publicação da página de vendas.
 *
 * A página descreve o produto do lançamento e não usa "Em breve" (decisão do Will, 22/12/2026), então
 * ela não pode ir ao ar enquanto faltar algo que anuncia. A lista fica em pendencias-lancamento.json.
 *
 * - O vite.config.ts chama `conferirAntesDoBuild` em todo `vite build`: dentro de uma hospedagem, o
 *   build de publicação para com erro enquanto houver pendência. No computador ele só avisa.
 * - `npm run publicar` faz a mesma recusa em qualquer lugar (é o comando para publicar à mão).
 * - `npm run lista` grava a lista em ANTES-DE-PUBLICAR.md.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARQUIVO_JSON = path.join(raiz, 'pendencias-lancamento.json');
const ARQUIVO_MD = path.join(raiz, 'ANTES-DE-PUBLICAR.md');

const GRUPOS = [
  ['construir', 'Falta construir'],
  ['terceiros', 'Depende de terceiros'],
  ['testar', 'Falta ligar e testar de verdade'],
];
const ESTADOS = { falta: 'Falta', pronto: 'Pronto', fora: 'Saiu da página' };

const texto = (v) => typeof v === 'string' && v.trim() !== '';

/** Lista vazia, item incompleto ou estado desconhecido é erro: na dúvida, não publica. */
export function validarItens(itens) {
  if (!Array.isArray(itens) || itens.length === 0) throw new Error('pendencias-lancamento.json: a lista está vazia.');
  const vistos = new Set();
  for (const i of itens) {
    const onde = `pendencias-lancamento.json, item "${i?.id}"`;
    if (!texto(i?.id) || vistos.has(i.id)) throw new Error(`${onde}: id vazio ou repetido.`);
    vistos.add(i.id);
    if (!GRUPOS.some(([g]) => g === i.grupo)) throw new Error(`${onde}: grupo desconhecido "${i.grupo}".`);
    if (i.naPagina !== null && !texto(i.naPagina)) throw new Error(`${onde}: diga o nome usado na página, ou null.`);
    if (!texto(i.falta)) throw new Error(`${onde}: diga o que falta.`);
    if (!Object.hasOwn(ESTADOS, i.estado)) throw new Error(`${onde}: estado desconhecido "${i.estado}".`);
    if (i.estado !== 'falta' && !(/^\d{4}-\d{2}-\d{2}$/.test(i.em ?? '') && texto(i.prova))) {
      throw new Error(`${onde}: para sair de "falta" precisa de "em" (AAAA-MM-DD) e "prova" (PR ou teste feito).`);
    }
  }
  return itens;
}

export function lerItens() {
  return validarItens(JSON.parse(readFileSync(ARQUIVO_JSON, 'utf8')).itens);
}

/**
 * Diz se este build vai para o público. As variáveis são as que cada hospedagem define sozinha no build.
 * Só passam as prévias que a hospedagem identifica como prévia; no resto, na dúvida, conta como publicação.
 */
export function buildDePublicacao(env) {
  if (env.NETLIFY) return env.CONTEXT !== 'deploy-preview';
  if (env.VERCEL) return env.VERCEL_ENV !== 'preview';
  return Boolean(env.CF_PAGES || env.WORKERS_CI);
}

export function mensagemPendencias(faltam) {
  return [
    `A página anuncia ${faltam.length} ${faltam.length === 1 ? 'item que ainda não está pronto' : 'itens que ainda não estão prontos'} (landing/pendencias-lancamento.json):`,
    ...faltam.map((i) => `  - ${i.naPagina ?? i.id}: ${i.falta}`),
  ].join('\n');
}

/** Devolve o aviso (ou null, sem pendência). Lança erro quando o build é de publicação e falta algo. */
export function conferir({ publicar, itens = lerItens() }) {
  const faltam = validarItens(itens).filter((i) => i.estado === 'falta');
  if (faltam.length === 0) return null;
  const aviso = mensagemPendencias(faltam);
  if (publicar) throw new Error(`Publicação recusada. ${aviso}`);
  return aviso;
}

export function conferirAntesDoBuild(env = process.env) {
  return conferir({ publicar: buildDePublicacao(env) });
}

/** As tabelas do ANTES-DE-PUBLICAR.md, geradas da lista. */
export function listaEmMarkdown(itens) {
  return GRUPOS.map(([grupo, titulo]) => {
    const linhas = itens
      .filter((i) => i.grupo === grupo)
      .map((i) => `| ${i.naPagina ?? 'Funções separadas por plano'} | ${i.falta} | ${ESTADOS[i.estado]}${i.em ? ` (${i.em}: ${i.prova})` : ''} |`);
    return [`## ${titulo}`, '', '| Na página | O que falta | Situação |', '| --- | --- | --- |', ...linhas].join('\n');
  }).join('\n\n');
}

const INICIO = '<!-- lista:inicio (gerada por `npm run lista`; edite pendencias-lancamento.json) -->';
const FIM = '<!-- lista:fim -->';

export function markdownAtualizado(md, itens) {
  const a = md.indexOf(INICIO);
  const b = md.indexOf(FIM);
  if (a < 0 || b < a) throw new Error('ANTES-DE-PUBLICAR.md: marcas da lista não encontradas.');
  return `${md.slice(0, a)}${INICIO}\n\n${listaEmMarkdown(itens)}\n\n${md.slice(b)}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv.includes('--escrever-lista')) {
      writeFileSync(ARQUIVO_MD, markdownAtualizado(readFileSync(ARQUIVO_MD, 'utf8'), lerItens()));
      console.log('ANTES-DE-PUBLICAR.md atualizado.');
    } else {
      conferir({ publicar: true });
      console.log('Lista de lançamento completa: pode publicar.');
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

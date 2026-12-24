/**
 * Trava de publicação da página de vendas.
 *
 * A página descreve o produto do lançamento e não usa "Em breve" (decisão do Will, 22/12/2026), então
 * ela não pode ir ao ar enquanto faltar algo que anuncia. A lista fica em pendencias-lancamento.json.
 *
 * A publicação é recusada quando:
 * - a lista tem erro, ou perdeu um item de ANUNCIOS (isto para qualquer build, até no computador);
 * - algum item está em "falta";
 * - a lista não bate com a página: um item "fora" ainda é anunciado, ou um nome da lista sumiu da página.
 *
 * Por onde passa:
 * - O vite.config.ts chama `conferirAntesDoBuild` em todo `vite build`: dentro de uma hospedagem, o
 *   build de publicação para com erro. No computador e na prévia de PR ele só avisa.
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

/**
 * Os itens obrigatórios da lista e as palavras que anunciam cada um na página. Fica aqui, e não no JSON,
 * para que mexer só na lista não desligue a conferência. Item novo entra nos dois lugares; nenhum é apagado.
 * As palavras valem sem diferença de acento e de maiúscula, e também no começo de outra ("ficha" acha "fichas").
 * Sem palavras = não é uma função da página, então não há como tirar de lá: só pode ficar pronto.
 */
export const ANUNCIOS = {
  'qr-mesa': ['cardápio QR Code', 'cardápio digital', 'QR da mesa', 'QR Code da mesa'],
  'cardapio-3d': ['3D', 'realidade aumentada'],
  balanca: ['balança', 'a quilo', 'por quilo', 'preço do quilo'],
  'totem-cobranca': ['totem', 'totens', 'autoatendimento'],
  'ficha-rapida': ['ficha'],
  'barril-chopp': ['barril', 'barris', 'torneira'],
  estoque: ['estoque'],
  'varias-unidades': ['várias unidades', 'todas as unidades', 'lojas da rede', 'painel consolidado'],
  'alerta-whatsapp': ['alerta de cancelamento', 'WhatsApp do dono', 'a cada cancelamento'],
  'planos-no-sistema': [],
  ifood: ['iFood'],
  'outros-aplicativos': ['99Food', 'Keeta', 'Aiqfome', 'Anota AI', 'outros aplicativos'],
  stone: ['Stone'],
  pagbank: ['PagBank'],
  'pix-maquininha': ['Pix'],
  'maquininha-separada': ['sua maquininha', 'maquininha que já tem', 'maquininha que você já tem', 'número do comprovante'],
  'point-smart': ['Point Smart', 'Mercado Pago'],
  nfce: ['NFC-e', 'DANFE'],
  impressora: ['impressora', 'impressão', 'impressa', 'imprime', 'térmica'],
};

const texto = (v) => typeof v === 'string' && v.trim() !== '';

/** Tira acento e maiúscula sem mudar o tamanho, para a posição valer também no texto original. */
const simples = (v) => v.replace(/[\u00c0-\u024f]/g, (c) => c.normalize('NFD')[0]).toLowerCase();

/** Onde a palavra aparece no texto (só no começo de uma palavra), ou -1. */
function posicao(pagina, palavra) {
  const literal = simples(palavra).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return simples(pagina).search(new RegExp(`(?<![a-z0-9])${literal}`));
}

/** Lista vazia, item incompleto, faltando ou desconhecido é erro: na dúvida, não publica. */
export function validarItens(itens) {
  if (!Array.isArray(itens) || itens.length === 0) throw new Error('pendencias-lancamento.json: a lista está vazia.');
  const vistos = new Set();
  for (const i of itens) {
    const onde = `pendencias-lancamento.json, item "${i?.id}"`;
    if (!texto(i?.id) || vistos.has(i.id)) throw new Error(`${onde}: id vazio ou repetido.`);
    vistos.add(i.id);
    if (!GRUPOS.some(([g]) => g === i.grupo)) throw new Error(`${onde}: grupo desconhecido "${i.grupo}".`);
    if (!Object.hasOwn(ANUNCIOS, i.id)) throw new Error(`${onde}: item novo entra também em ANUNCIOS (scripts/conferirLancamento.mjs).`);
    const palavras = ANUNCIOS[i.id];
    if (palavras.length === 0 ? i.naPagina !== null : !texto(i.naPagina) || !palavras.some((p) => posicao(i.naPagina, p) >= 0)) {
      throw new Error(`${onde}: "naPagina" tem de ser ${palavras.length === 0 ? 'null' : `o nome usado na página, com uma destas palavras: ${palavras.join(', ')}`}.`);
    }
    if (!texto(i.falta)) throw new Error(`${onde}: diga o que falta.`);
    if (!Object.hasOwn(ESTADOS, i.estado)) throw new Error(`${onde}: estado desconhecido "${i.estado}".`);
    if (i.estado !== 'falta' && !(/^\d{4}-\d{2}-\d{2}$/.test(i.em ?? '') && texto(i.prova))) {
      throw new Error(`${onde}: para sair de "falta" precisa de "em" (AAAA-MM-DD) e "prova" (PR ou teste feito).`);
    }
    if (i.estado === 'fora' && palavras.length === 0) throw new Error(`${onde}: não é uma função da página, só pode ficar "pronto".`);
  }
  const sumiram = Object.keys(ANUNCIOS).filter((id) => !vistos.has(id));
  if (sumiram.length > 0) {
    throw new Error(`pendencias-lancamento.json: item obrigatório apagado (${sumiram.join(', ')}). Item pronto ou que saiu da página continua na lista, com o estado novo.`);
  }
  return itens;
}

export function lerItens() {
  return validarItens(JSON.parse(readFileSync(ARQUIVO_JSON, 'utf8')).itens);
}

/**
 * Todos os textos que a página pode mostrar: compila a página em memória e devolve o código, sem comentários.
 * Pega também o que o HTML pronto não traz (animação do celular, menu, premissas) e os textos do Google.
 */
export async function textoDaPagina(pasta = raiz) {
  const { build } = await import('vite');
  const { output } = await build({
    configFile: false,
    root: pasta,
    logLevel: 'silent',
    build: { ssr: 'src/entry-server.tsx', write: false, minify: 'esbuild' },
  });
  const codigo = output.map((o) => (o.type === 'chunk' ? o.code : '')).join('\n');
  // Quebra de linha escrita como \n grudaria na palavra seguinte.
  return `${readFileSync(path.join(pasta, 'index.html'), 'utf8')}\n${codigo.replace(/\\[nrt]/g, '  ')}`;
}

/** Onde a lista e a página se contradizem. Vazio = batem. */
export function diferencas(itens, pagina) {
  const erros = [];
  for (const i of itens) {
    if (i.naPagina === null) continue;
    if (i.estado !== 'fora') {
      if (posicao(pagina, i.naPagina) < 0) erros.push(`  - ${i.naPagina}: este nome não está mais na página. Corrija "naPagina", ou use "fora" se a função saiu.`);
      continue;
    }
    for (const palavra of ANUNCIOS[i.id]) {
      const p = posicao(pagina, palavra);
      if (p < 0) continue;
      const trecho = pagina.slice(Math.max(0, p - 40), p + 60).replace(/\s+/g, ' ');
      erros.push(`  - ${i.naPagina}: está "fora", mas a página ainda fala em "${palavra}" (…${trecho}…).`);
    }
  }
  return erros;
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

/** Devolve o aviso (ou null, com tudo certo). Lança erro quando o build é de publicação e algo não está certo. */
export function conferir({ publicar, itens, pagina }) {
  const faltam = validarItens(itens).filter((i) => i.estado === 'falta');
  const erros = diferencas(itens, pagina);
  const avisos = [];
  if (faltam.length > 0) avisos.push(mensagemPendencias(faltam));
  if (erros.length > 0) avisos.push(['A lista de lançamento não bate com a página:', ...erros].join('\n'));
  if (avisos.length === 0) return null;
  const aviso = avisos.join('\n');
  if (publicar) throw new Error(`Publicação recusada. ${aviso}`);
  return aviso;
}

/** A conferência completa: a lista do projeto contra a página do projeto. */
export async function conferirProjeto(publicar) {
  return conferir({ publicar, itens: lerItens(), pagina: await textoDaPagina() });
}

export function conferirAntesDoBuild(env = process.env) {
  return conferirProjeto(buildDePublicacao(env));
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
      await conferirProjeto(true);
      console.log('Lista de lançamento completa e igual à página: pode publicar.');
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

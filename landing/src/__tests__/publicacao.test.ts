import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLANOS } from '../lib/config';
import { PERGUNTAS } from '../lib/faq';
import { todasAsFuncoes } from '../lib/funcionalidades';
import {
  buildDePublicacao,
  conferir,
  lerItens,
  markdownAtualizado,
  validarItens,
  type ItemLancamento,
} from '../../scripts/conferirLancamento.mjs';

const raiz = path.resolve(__dirname, '../..');
const ler = (arquivo: string) => readFileSync(path.join(raiz, arquivo), 'utf8');

const item = (mudancas: Partial<ItemLancamento> = {}): ItemLancamento => ({
  id: 'a',
  grupo: 'construir',
  naPagina: 'Função A',
  falta: 'Falta fazer.',
  estado: 'falta',
  ...mudancas,
});
const pronto = item({ estado: 'pronto', em: '2027-01-10', prova: 'PR 120' });

describe('Trava de publicação', () => {
  it.each([
    ['Netlify, site de produção', { NETLIFY: 'true', CONTEXT: 'production' }, true],
    ['Netlify, outra branch', { NETLIFY: 'true', CONTEXT: 'branch-deploy' }, true],
    ['Netlify sem dizer o contexto', { NETLIFY: 'true' }, true],
    ['Netlify, prévia de PR', { NETLIFY: 'true', CONTEXT: 'deploy-preview' }, false],
    ['Vercel, produção', { VERCEL: '1', VERCEL_ENV: 'production' }, true],
    ['Vercel sem dizer o ambiente', { VERCEL: '1' }, true],
    ['Vercel, prévia', { VERCEL: '1', VERCEL_ENV: 'preview' }, false],
    ['Cloudflare Pages', { CF_PAGES: '1', CF_PAGES_BRANCH: 'main' }, true],
    ['Cloudflare Workers', { WORKERS_CI: '1' }, true],
    ['no computador', {}, false],
  ])('%s', (_onde, env, publica) => {
    expect(buildDePublicacao(env)).toBe(publica);
  });

  it('com pendência, recusa a publicação e diz o que falta; no teste, só avisa', () => {
    expect(() => conferir({ publicar: true, itens: [pronto, item({ id: 'b', naPagina: 'Função B' })] })).toThrow(
      /Publicação recusada[\s\S]*Função B: Falta fazer\./,
    );
    expect(conferir({ publicar: false, itens: [item()] })).toContain('Função A: Falta fazer.');
  });

  it('sem pendência, publica', () => {
    expect(conferir({ publicar: true, itens: [pronto, item({ id: 'b', estado: 'fora', em: '2027-01-10', prova: 'PR 121' })] })).toBeNull();
  });

  it.each([
    ['lista vazia', []],
    ['sem lista', undefined],
    ['id repetido', [item(), item()]],
    ['estado desconhecido', [item({ estado: 'quase' as never })]],
    ['pronto sem data', [item({ estado: 'pronto', prova: 'PR 120' })]],
    ['pronto sem prova', [item({ estado: 'pronto', em: '2027-01-10', prova: ' ' })]],
    ['fora sem prova', [item({ estado: 'fora', em: '2027-01-10' })]],
  ])('lista com erro também não publica: %s', (_caso, itens) => {
    expect(() => validarItens(itens)).toThrow(/pendencias-lancamento\.json/);
  });

  // O Vite de verdade, com a configuração do projeto: vale também para quem chamar `vite build` direto.
  const vite = (env: Record<string, string>) =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { resolveConfig } from 'vite'; await resolveConfig({ logLevel: 'silent' }, 'build', 'production'); console.log('CONFIGURADO');",
      ],
      { cwd: raiz, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } },
    );
  const faltam = lerItens().filter((i) => i.estado === 'falta');

  it('o build do projeto para na hospedagem enquanto a lista real tiver pendência', () => {
    const r = vite({ NETLIFY: 'true', CONTEXT: 'production' });
    if (faltam.length === 0) return expect(r.stdout).toContain('CONFIGURADO');
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('CONFIGURADO');
    expect(r.stderr).toContain('Publicação recusada');
    for (const i of faltam) expect(r.stderr).toContain(i.falta);
  }, 30_000);

  it('o build de teste e a prévia de PR continuam funcionando', () => {
    for (const env of [{}, { NETLIFY: 'true', CONTEXT: 'deploy-preview' }] as Record<string, string>[]) {
      const r = vite(env);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('CONFIGURADO');
    }
  }, 30_000);

  it('a Netlify usa um comando que passa pela trava, e `publicar` confere antes de gerar o site', () => {
    const { scripts } = JSON.parse(ler('package.json')) as { scripts: Record<string, string> };
    expect(ler('../netlify.toml')).toMatch(/^ {2}command = "npm ci && npm run (build|publicar)"$/m);
    expect(scripts.build).toMatch(/(^|&& )vite build( |$)/);
    expect(scripts.publicar).toBe('node scripts/conferirLancamento.mjs && npm run build');
  });
});

describe('Lista do lançamento', () => {
  const itens = lerItens();

  /**
   * Cópia de propósito: apagar um item do JSON não pode passar despercebido. Item pronto, ou que saiu da
   * página, continua na lista com o estado novo; esta relação só cresce.
   */
  const OBRIGATORIOS = [
    'qr-mesa', 'cardapio-3d', 'balanca', 'totem-cobranca', 'ficha-rapida', 'barril-chopp', 'estoque', 'varias-unidades',
    'alerta-whatsapp', 'planos-no-sistema', 'ifood', 'outros-aplicativos', 'stone', 'pagbank', 'pix-maquininha',
    'point-smart', 'nfce', 'impressora',
  ];

  it('nenhum item sumiu e nenhum item novo ficou sem registro', () => {
    expect(itens.map((i) => i.id).sort()).toEqual([...OBRIGATORIOS].sort());
  });

  it('o que falta ou está pronto aparece na página; o que saiu não aparece mais', () => {
    const pagina = JSON.stringify([todasAsFuncoes(), PLANOS, PERGUNTAS]);
    for (const i of itens) {
      if (i.naPagina === null) continue;
      expect(pagina.includes(i.naPagina), `${i.id}: "${i.naPagina}"`).toBe(i.estado !== 'fora');
    }
  });

  it('o ANTES-DE-PUBLICAR.md mostra a mesma lista (rode `npm run lista`)', () => {
    const md = ler('ANTES-DE-PUBLICAR.md');
    expect(md).toBe(markdownAtualizado(md, itens));
  });
});

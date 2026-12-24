import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SEO } from '../lib/seo';
import {
  ANUNCIOS,
  buildDePublicacao,
  conferir,
  diferencas,
  lerItens,
  markdownAtualizado,
  textoDaPagina,
  validarItens,
  type ItemLancamento,
} from '../../scripts/conferirLancamento.mjs';

const raiz = path.resolve(__dirname, '../..');
const ler = (arquivo: string) => readFileSync(path.join(raiz, arquivo), 'utf8');

const EM = { em: '2027-01-10', prova: 'PR 120' };
const lista = lerItens();
/** Os textos da página real, compilada uma vez só. */
let pagina = '';
beforeAll(async () => {
  pagina = await textoDaPagina();
}, 60_000);
/** A lista real, com os itens pedidos em outro estado. */
const com = (mudancas: Record<string, Partial<ItemLancamento>>): ItemLancamento[] => lista.map((i) => ({ ...i, ...mudancas[i.id] }));
const tudoEmFalta = () => lista.map(({ em: _em, prova: _prova, ...i }) => ({ ...i, estado: 'falta' as const }));
/** Todos prontos; o que já saiu da página de verdade continua "fora". */
const tudoResolvido = () => lista.map((i): ItemLancamento => (i.estado === 'fora' ? i : { ...i, estado: 'pronto', ...EM }));
const saiu = (id: string, itens = tudoResolvido()) => itens.map((i): ItemLancamento => (i.id === id ? { ...i, estado: 'fora', ...EM } : i));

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
    const falta = lista.find((i) => i.id === 'impressora')!.falta;
    const itens = tudoResolvido().map((i): ItemLancamento => (i.id === 'impressora' ? { ...i, estado: 'falta' } : i));
    expect(() => conferir({ publicar: true, itens, pagina })).toThrow(`Publicação recusada. A página anuncia 1 item`);
    expect(conferir({ publicar: false, itens, pagina })).toContain(falta);
  });

  it.each([
    ['lista vazia', []],
    ['sem lista', undefined],
    ['último item apagado, com o resto pronto', tudoResolvido().slice(0, -1)],
    ['id repetido', [...lista, lista[0]]],
    ['item novo sem registro na trava', [...lista, { ...lista[0], id: 'novo' }]],
    ['id trocado', com({ ifood: { id: 'ifood-2' } })],
    ['estado desconhecido', com({ ifood: { estado: 'quase' as never } })],
    ['pronto sem data', com({ ifood: { estado: 'pronto', em: undefined, prova: 'PR 120' } })],
    ['pronto sem prova', com({ ifood: { estado: 'pronto', em: '2027-01-10', prova: ' ' } })],
    ['fora sem prova', com({ ifood: { estado: 'fora', em: '2027-01-10', prova: undefined } })],
    ['nome na página trocado por null para escapar da conferência', com({ ifood: { naPagina: null } })],
    ['nome na página de outra função', com({ ifood: { naPagina: 'Delivery próprio' } })],
    ['"fora" no item que não é uma função da página', com({ 'planos-no-sistema': { estado: 'fora', ...EM } })],
  ])('lista com erro não publica nem gera build de teste: %s', (_caso, itens) => {
    expect(() => validarItens(itens)).toThrow(/pendencias-lancamento\.json/);
    expect(() => conferir({ publicar: false, itens, pagina: '' })).toThrow(/pendencias-lancamento\.json/);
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
  const faltam = lista.filter((i) => i.estado === 'falta');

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

  describe('build de verdade, numa cópia da página', () => {
    const copia = mkdtempSync(path.join(tmpdir(), 'tche-landing-'));
    const PARTES = [
      'index.html', 'package.json', 'pendencias-lancamento.json', 'postcss.config.js', 'public', 'scripts', 'src', 'tailwind.config.js',
      'tsconfig.json', 'vite.config.ts',
    ];
    beforeEach(() => {
      for (const parte of [...PARTES, 'dist']) rmSync(path.join(copia, parte), { recursive: true, force: true });
      for (const parte of PARTES) cpSync(path.join(raiz, parte), path.join(copia, parte), { recursive: true });
      if (!existsSync(path.join(copia, 'node_modules'))) symlinkSync(path.join(raiz, 'node_modules'), path.join(copia, 'node_modules'), 'junction');
    });
    afterAll(() => rmSync(copia, { recursive: true, force: true }));

    const gravar = (itens: unknown) => writeFileSync(path.join(copia, 'pendencias-lancamento.json'), JSON.stringify({ itens }));
    const editar = (arquivo: string, mudar: (codigo: string) => string) => {
      const onde = path.join(copia, arquivo);
      writeFileSync(onde, mudar(readFileSync(onde, 'utf8')));
    };
    /** Tira a função da lista de funções e dos planos, como manda o ANTES-DE-PUBLICAR.md. */
    const tirarFuncao = (titulo: string) => {
      editar('src/lib/funcionalidades.ts', (c) => c.replace(new RegExp(` {6}\\{\\n {8}titulo: '${titulo}[\\s\\S]*?\\n {6}\\},\\n`), ''));
      editar('src/lib/config.ts', (c) => c.split('\n').filter((linha) => !linha.includes(titulo)).join('\n'));
    };
    const rodar = (args: string[], env: Record<string, string> = {}) => {
      const r = spawnSync(process.execPath, args, { cwd: copia, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
      return { ok: r.status === 0, saida: r.stdout + r.stderr, gerou: existsSync(path.join(copia, 'dist/index.html')) };
    };
    const VITE = ['node_modules/vite/bin/vite.js', 'build'];
    const HOSPEDAGEM = { NETLIFY: 'true', CONTEXT: 'production' };
    /** Os dois caminhos: `vite build` direto na hospedagem e o primeiro passo do `npm run publicar`. */
    const recusados = (motivo: string | RegExp) => {
      for (const r of [rodar(VITE, HOSPEDAGEM), rodar(['scripts/conferirLancamento.mjs'])]) {
        expect(r.ok, r.saida).toBe(false);
        expect(r.saida).toMatch(motivo);
        expect(r.gerou).toBe(false);
      }
    };

    it('todos os itens em falta: recusa', () => {
      gravar(tudoEmFalta());
      recusados(`Publicação recusada. A página anuncia ${lista.length} itens`);
    }, 60_000);

    it('todos prontos, com o último apagado: recusa', () => {
      gravar(tudoResolvido().slice(0, -1));
      recusados(`item obrigatório apagado (${lista[lista.length - 1].id})`);
    }, 60_000);

    it('item "fora" que continua na página: recusa', () => {
      gravar(saiu('ficha-rapida'));
      recusados(/Publicação recusada[\s\S]*Ficha rápida para balcão e eventos: está "fora", mas a página ainda fala em "ficha"/);
    }, 60_000);

    it('função que saiu da lista de funções e dos planos, mas ficou no comparativo: recusa', () => {
      gravar(saiu('barril-chopp'));
      tirarFuncao('Controle de barril de chopp');
      expect(readFileSync(path.join(copia, 'src/lib/funcionalidades.ts'), 'utf8')).not.toContain('Controle de barril');
      recusados(/Controle de barril de chopp: está "fora", mas a página ainda fala em "barril"[\s\S]*"torneira"/);
    }, 60_000);

    it('lista inválida: recusa', () => {
      gravar([]);
      recusados(/a lista está vazia/);
    }, 60_000);

    it('tudo resolvido, com uma função tirada mesmo da página: publica pelos dois caminhos', () => {
      gravar(saiu('ficha-rapida'));
      tirarFuncao('Ficha rápida para balcão e eventos');
      const manual = rodar(['scripts/conferirLancamento.mjs']);
      expect(manual.ok, manual.saida).toBe(true);
      const r = rodar(VITE, HOSPEDAGEM);
      expect(r.ok, r.saida).toBe(true);
      expect(r.gerou).toBe(true);
      expect(r.saida).not.toContain('não publique');
    }, 60_000);

    it.each([
      ['no computador', {}],
      ['na prévia de PR', { NETLIFY: 'true', CONTEXT: 'deploy-preview' }],
    ])('com pendência, o build de teste %s sai com aviso', (_onde, env) => {
      gravar(tudoEmFalta());
      const r = rodar(VITE, env as Record<string, string>);
      expect(r.ok, r.saida).toBe(true);
      expect(r.gerou).toBe(true);
      expect(r.saida).toContain(`Build só para teste, não publique.\nA página anuncia ${lista.length} itens`);
    }, 60_000);
  });

  it('a Netlify usa um comando que passa pela trava, e `publicar` confere antes de gerar o site', () => {
    const { scripts } = JSON.parse(ler('package.json')) as { scripts: Record<string, string> };
    expect(ler('../netlify.toml')).toMatch(/^ {2}command = "npm ci && npm run (build|publicar)"$/m);
    expect(scripts.build).toMatch(/(^|&& )vite build( |$)/);
    expect(scripts.publicar).toBe('node scripts/conferirLancamento.mjs && npm run build');
  });
});

describe('Lista do lançamento', () => {
  const itens = lista;

  /** Cópia de propósito: apagar um item do JSON e da trava ao mesmo tempo também não pode passar despercebido. */
  const DO_LANCAMENTO = [
    'qr-mesa', 'cardapio-3d', 'balanca', 'totem-cobranca', 'ficha-rapida', 'barril-chopp', 'estoque', 'varias-unidades',
    'alerta-whatsapp', 'planos-no-sistema', 'ifood', 'outros-aplicativos', 'stone', 'pagbank', 'pix-maquininha',
    'maquininha-separada', 'point-smart', 'nfce', 'impressora',
  ];

  it('a trava exige todos os itens do lançamento', () => {
    expect(Object.keys(ANUNCIOS)).toEqual(expect.arrayContaining(DO_LANCAMENTO));
    expect(Object.keys(ANUNCIOS).filter((id) => ANUNCIOS[id].length === 0)).toEqual(['planos-no-sistema']);
  });

  it('a lista real bate com a página', () => {
    expect(diferencas(itens, pagina)).toEqual([]);
  });

  it('marcar qualquer item como "fora" sem tirar da página é recusado', () => {
    for (const { id, naPagina, estado } of itens) {
      if (naPagina === null || estado === 'fora') continue;
      expect(() => conferir({ publicar: true, itens: saiu(id), pagina }), id).toThrow(`${naPagina}: está "fora", mas a página ainda fala em`);
    }
  });

  it('a conferência enxerga o que o HTML pronto não mostra: animação do celular e textos do Google', () => {
    expect(pagina).toContain('NFC-e emitida');
    expect(pagina).toContain(SEO.descricao);
  });

  it('acha a palavra com ou sem acento, em maiúscula e no plural, mas não no meio de outra', () => {
    const erros = (texto: string) => diferencas(saiu('balanca', saiu('ficha-rapida')).filter((i) => ['balanca', 'ficha-rapida'].includes(i.id)), texto);
    expect(erros('Duas BALANCAS no buffet e fichas no caixa')).toHaveLength(2);
    expect(erros('Leitura da balança')).toHaveLength(1);
    expect(erros('codificha e contrabalança')).toEqual([]);
  });

  it('o ANTES-DE-PUBLICAR.md mostra a mesma lista (rode `npm run lista`)', () => {
    const md = ler('ANTES-DE-PUBLICAR.md');
    expect(md).toBe(markdownAtualizado(md, itens));
  });
});

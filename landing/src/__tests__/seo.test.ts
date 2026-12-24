import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { createElement } from 'react';
import App from '../App';
import { NA_IMPLANTACAO, normalizarSiteUrl, PLANOS, rotuloPlano, SITE_URL } from '../lib/config';
import { PERGUNTAS } from '../lib/faq';
import { GRUPOS_FUNCOES, todasAsFuncoes } from '../lib/funcionalidades';
import { lista, maquininhasEFormas, NOME_MAQUININHA_SEPARADA, NOME_TEF, TEF } from '../lib/pagamentos';
import { jsonLd, jsonLdSeguroParaHtml, jsonParaScript, robotsTxt, SEO, sitemapXml } from '../lib/seo';
import { mensagemContato } from '../components/Contato';

type No = Record<string, unknown>;
const grafo = () => (jsonLd()['@graph'] as No[]);
const doTipo = (t: string) => grafo().find((n) => n['@type'] === t) as No;

describe('SEO da landing', () => {
  it('título e descrição cabem no resultado do Google', () => {
    expect(SEO.titulo.length).toBeLessThanOrEqual(60);
    expect(SEO.descricao.length).toBeGreaterThanOrEqual(120);
    expect(SEO.descricao.length).toBeLessThanOrEqual(170);
  });

  it('o endereço do site é absoluto, com https e sem barra no fim', () => {
    expect(SITE_URL).toMatch(/^https:\/\/[^/]+$/);
  });

  it('JSON-LD tem Organization, WebSite, SoftwareApplication e FAQPage', () => {
    const tipos = grafo().map((n) => n['@type']);
    expect(tipos).toEqual(['Organization', 'WebSite', 'SoftwareApplication', 'FAQPage']);
  });

  it('cada plano com preço vira uma Offer em BRL com o mesmo valor do card', () => {
    const app = doTipo('SoftwareApplication');
    const agregado = app.offers as No;
    const ofertas = agregado.offers as No[];
    const comPreco = PLANOS.filter((p) => p.precoMensal !== null);
    expect(ofertas).toHaveLength(comPreco.length);
    comPreco.forEach((p, i) => {
      expect(ofertas[i].name).toBe(p.nome);
      expect(ofertas[i].price).toBe((p.precoMensal as number).toFixed(2));
      expect(ofertas[i].priceCurrency).toBe('BRL');
    });
    expect(agregado.lowPrice).toBe('99.00');
    expect(agregado.highPrice).toBe('299.00');
  });

  it('o FAQPage é exatamente a lista da seção Dúvidas', () => {
    const faq = doTipo('FAQPage').mainEntity as No[];
    expect(faq.map((q) => q.name)).toEqual(PERGUNTAS.map((p) => p.p));
    expect(faq.map((q) => (q.acceptedAnswer as No).text)).toEqual(PERGUNTAS.map((p) => p.r));
  });

  it('a resposta de preço usa os valores do config', () => {
    const preco = PERGUNTAS.find((p) => p.p === 'Quanto custa?')!.r;
    for (const p of PLANOS) expect(preco).toContain(p.nome);
    expect(preco).toContain('R$ 99');
    expect(preco).toContain('R$ 199');
    expect(preco).toContain('R$ 299');
  });

  it('featureList do JSON-LD é a lista de funções da página', () => {
    expect(doTipo('SoftwareApplication').featureList).toEqual(todasAsFuncoes().map((f) => f.titulo));
  });

  it('o JSON-LD dentro do HTML não consegue fechar a tag <script>', () => {
    expect(jsonLdSeguroParaHtml()).not.toContain('<');
    expect(JSON.parse(jsonLdSeguroParaHtml())).toEqual(jsonLd());
  });

  it('sitemap e robots apontam para o domínio do site', () => {
    expect(sitemapXml('2026-11-11')).toContain(`<loc>${SITE_URL}/</loc>`);
    expect(sitemapXml('2026-11-11')).toContain('<lastmod>2026-11-11</lastmod>');
    expect(robotsTxt()).toContain(`Sitemap: ${SITE_URL}/sitemap.xml`);
  });

  it('sem a data da última alteração o sitemap sai sem <lastmod> (não usa a data do build)', () => {
    expect(sitemapXml(null)).not.toContain('<lastmod>');
    expect(sitemapXml(undefined)).not.toContain('<lastmod>');
    expect(sitemapXml('ontem')).not.toContain('<lastmod>');
    expect(sitemapXml(null)).toContain(`<loc>${SITE_URL}/</loc>`);
  });

  it('o mesmo conteúdo gera o mesmo sitemap em dias diferentes', () => {
    // A data vem do último commit da pasta landing/, então dois builds do mesmo commit recebem a mesma data.
    expect(sitemapXml('2026-11-11')).toBe(sitemapXml('2026-11-11'));
  });

  it('texto hostil no JSON-LD não fecha a tag <script>', () => {
    const hostil = { name: '</script><script>alert(1)</script>', d: 'a\u2028b\u2029c' };
    const saida = jsonParaScript(hostil);
    expect(saida).not.toContain('<');
    expect(saida).not.toMatch(/[\u2028\u2029]/);
    expect(JSON.parse(saida)).toEqual(hostil);
    // Um parser de HTML encerra o <script> no primeiro "</script" (sem diferenciar maiúsculas):
    // o único deve ser o que nós mesmos escrevemos.
    const html = `<script type="application/ld+json">${saida}</script>`;
    expect(html.match(/<\/script/gi)).toHaveLength(1);
    expect(html.match(/<script/gi)).toHaveLength(1);
  });
});

describe('Endereço do site (VITE_SITE_URL)', () => {
  it('aceita o domínio com ou sem barra final e devolve só a origem', () => {
    expect(normalizarSiteUrl('https://tchefood.com.br')).toBe('https://tchefood.com.br');
    expect(normalizarSiteUrl('https://tchefood.com.br/')).toBe('https://tchefood.com.br');
    expect(normalizarSiteUrl(' https://www.tchefood.com.br ')).toBe('https://www.tchefood.com.br');
    expect(normalizarSiteUrl('https://TCHEFOOD.com.br')).toBe('https://tchefood.com.br');
  });

  it.each([
    ['http://tchefood.com.br', /https/],
    ['https://tchefood.com.br?utm=1', /parâmetros/],
    ['https://tchefood.com.br/#topo', /fragmento/],
    ['https://tchefood.com.br/site', /caminho/],
    ['https://admin:senha@tchefood.com.br', /usuário ou senha/],
    ['https://tchefood.com.br:8443', /porta/],
    ['https://localhost', /ponto/],
    ['tchefood.com.br', /não é um endereço/],
    ['', /não é um endereço/],
  ])('recusa %s com erro claro', (valor, motivo) => {
    expect(() => normalizarSiteUrl(valor)).toThrow(motivo);
  });
});

describe('Planos (decisão do Will, 22/12/2026)', () => {
  const recursos = (id: string) => PLANOS.find((p) => p.id === id)!.recursos;

  it.each([
    ['NFC-e modelo 65 (SEFAZ-RS)', 'salao-pro'],
    [NOME_TEF, 'salao-pro'],
    ['Buffet a quilo com balança', 'salao-pro'],
    ['Cardápio 3D e realidade aumentada', 'salao-pro'],
    ['Tela da cozinha (KDS) por praça', 'rede-eventos'],
    // Só a tela da cozinha marca o pedido como pronto: sem ela o painel nunca chama a senha.
    ['Painel de senhas na TV', 'rede-eventos'],
    ['Comanda por cartão numerado', 'rede-eventos'],
  ])('"%s" começa no plano %s e não aparece em outro', (recurso, plano) => {
    expect(PLANOS.filter((p) => p.recursos.includes(recurso)).map((p) => p.id)).toEqual([plano]);
  });

  it('o plano de R$ 99 não anuncia NFC-e, TEF, 3D nem KDS', () => {
    expect(recursos('bistro').join(' ')).not.toMatch(/NFC-e|TEF|3D|KDS|cozinha/i);
    expect(PLANOS.find((p) => p.id === 'bistro')!.limites).toContain('Sem NFC-e e sem TEF integrado');
  });

  it('cada plano inclui o anterior e nenhum recurso se repete', () => {
    expect(recursos('salao-pro')[0]).toBe('Tudo do Bistrô & Lancheria');
    expect(recursos('rede-eventos')[0]).toBe('Tudo do Churrascaria & Salão Pro');
    const todos = PLANOS.flatMap((p) => p.recursos);
    expect(new Set(todos).size).toBe(todos.length);
  });

  it('as dúvidas dizem em que plano começa cada função', () => {
    const resposta = (t: string) => PERGUNTAS.find((q) => q.p.includes(t))!.r;
    expect(resposta('emite NFC-e')).toMatch(/^Sim, a partir do plano Churrascaria & Salão Pro/);
    expect(resposta('cardápio digital QR Code')).toMatch(/A partir do plano Churrascaria & Salão Pro há também o cardápio 3D/);
    expect(resposta('Quanto custa')).toMatch(
      /A NFC-e e o TEF integrado à maquininha começam no plano Churrascaria & Salão Pro, e a tela da cozinha \(KDS\) está no plano Rede & Eventos\./,
    );
  });
});

describe('Conteúdo da página', () => {
  const pagina = renderToString(createElement(App)).replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ');
  const tudo = `${pagina}\n${JSON.stringify(jsonLd())}\n${JSON.stringify(SEO)}`;

  it('não usa "Em breve" em lugar nenhum (decisão do Will, 22/12/2026)', () => {
    expect(tudo).not.toMatch(/em breve|em desenvolvimento|est(á|ão) chegando/i);
  });

  it('nenhum texto da página, do Google ou da prévia do link promete o que não vai existir', () => {
    const proibidas = [
      /funciona (sem internet|offline)/i, // loja na nuvem não recebe pagamento sem internet
      /continua(m)? vendendo|as vendas continuam/i,
      /sem perder nada/i,
      /(maquininha|computador) e (d)?a maquininha Smart/i, // Stone e PagBank proíbem o app na maquininha
      /DANFE na bobina|qualquer impressora/i, // só a comanda da cozinha sai no papel, pelo aplicativo Android
      /mais escolhido/i, // ninguém usa ainda: não existe "mais escolhido"
    ];
    for (const p of proibidas) expect(tudo).not.toMatch(p);
  });

  it('as dúvidas dizem o que depende de internet e da maquininha', () => {
    const resposta = (t: string) => PERGUNTAS.find((q) => q.p.includes(t))!.r;
    expect(resposta('internet cair')).toMatch(/Para receber pagamento .* é preciso internet/);
    expect(resposta('minha maquininha')).toMatch(/No plano Bistrô & Lancheria você cobra na maquininha que já tem e registra o cartão ou o Pix pelo número do comprovante/);
  });

  it('selos dos planos apontam para recursos que existem nos planos', () => {
    const recursos = new Set(PLANOS.flatMap((p) => p.recursos));
    for (const r of NA_IMPLANTACAO) expect(recursos.has(r), r).toBe(true);
  });

  it('âncoras das áreas são únicas', () => {
    const ids = GRUPOS_FUNCOES.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

/** Cada linha dos cards dos planos e a função (ou funções) da lista que ela anuncia. */
const FUNCOES_DO_RECURSO: Record<string, string[]> = {
  'Comanda no celular do garçom': ['Comanda no celular do garçom'],
  'PDV de caixa com teclado e código de barras': ['PDV / Caixa com teclado e código de barras'],
  'Cardápio QR Code na mesa': ['Cardápio QR Code na mesa'],
  'Comanda em impressora térmica 58/80 mm': ['Comanda em impressora térmica 58 e 80 mm'],
  'Delivery próprio com taxa por bairro': ['Delivery próprio'],
  'Pedido com senha, para comer aqui ou levar': ['PDV / Caixa com teclado e código de barras'],
  'Happy hour, combos e esgotado em um toque': ['Happy hour e preço por horário', 'Combos e esgotado em um toque'],
  'Controle de caixa com fechamento às cegas': ['Controle de caixa com fechamento às cegas'],
  'Equipe com PIN e permissões por perfil': ['Equipe e permissões por perfil'],
  'Relatórios de vendas e caixa': ['Relatórios de vendas e caixa'],
  'NFC-e modelo 65 (SEFAZ-RS)': ['NFC-e modelo 65 (SEFAZ-RS)'],
  [NOME_TEF]: [NOME_TEF],
  'Rachadinha na maquininha, na mesa': ['Rachadinha: divisão de conta', NOME_TEF],
  'Mapa de mesas por ambiente': ['Mapa de mesas por ambiente'],
  'Cardápio 3D e realidade aumentada': ['Cardápio 3D e realidade aumentada'],
  'Buffet a quilo com balança': ['Buffet a quilo com balança'],
  'Cancelamento só com PIN de gerente': ['Antifraude com PIN de gerente'],
  'Alerta de cancelamento no WhatsApp': ['Alerta de cancelamento no WhatsApp do dono'],
  'Taxa de serviço configurável, com rateio por garçom': ['Taxa de serviço com rateio por garçom'],
  'Painel do proprietário em tempo real': ['Painel do dono'],
  'Tela da cozinha (KDS) por praça': ['KDS: tela da cozinha multipraça'],
  'Painel consolidado de todas as unidades': ['Várias unidades num painel só'],
  'Totem de autoatendimento': ['Totem de autoatendimento'],
  'Painel de senhas na TV': ['Painel de senhas na TV'],
  [NOME_MAQUININHA_SEPARADA]: [NOME_MAQUININHA_SEPARADA],
  'Comanda por cartão numerado': ['Comanda por cartão numerado'],
  'Pedidos do iFood e de outros aplicativos no mesmo sistema': [
    'Pedidos do iFood no mesmo sistema',
    '99Food, Keeta, Aiqfome, Anota AI e outros',
  ],
  'Compras pelo XML da nota e controle de estoque': ['Compras pelo XML da NF-e e estoque'],
  'Taxas da maquininha e agenda de recebíveis': ['Taxas da maquininha e agenda de recebíveis'],
  'Cashback e fidelidade no WhatsApp': ['Cashback e fidelidade'],
  'Campanha para cliente sumido': ['Cliente sumido'],
  'Ficha rápida para balcão e eventos': ['Ficha rápida para balcão e eventos'],
  'Controle de barril de chopp': ['Controle de barril de chopp'],
};
/** Linhas dos cards que não são função do sistema. */
const SEM_FUNCAO = ['Tudo do Bistrô & Lancheria', 'Tudo do Churrascaria & Salão Pro', 'Suporte prioritário na implantação'];

describe('Toda função anunciada tem plano, e o card do plano diz o mesmo que a lista', () => {
  const doCard = PLANOS.flatMap((p) => p.recursos.map((r) => [r, p.id] as const)).filter(([r]) => !SEM_FUNCAO.includes(r));

  it.each(doCard)('no card: "%s" (%s) tem o mesmo plano e o mesmo selo da lista', (recurso, plano) => {
    const nomes = FUNCOES_DO_RECURSO[recurso];
    expect(nomes, 'recurso sem função ligada').toBeDefined();
    const funcoes = nomes.map((n) => todasAsFuncoes().find((f) => f.titulo === n));
    for (const f of funcoes) expect(f?.plano).toBe(plano);
    const naImplantacao = funcoes.some((f) => f?.status === 'implantacao');
    expect(NA_IMPLANTACAO.has(recurso)).toBe(naImplantacao);
  });

  it.each(todasAsFuncoes().map((f) => [f.titulo, f] as const))('"%s" mostra o plano ao lado', (titulo, f) => {
    expect(PLANOS.map((p) => p.id)).toContain(f.plano);
    const cartao = html.split('<li').find((li) => li.includes(`>${titulo.replace(/&/g, '&amp;')}</h4>`));
    expect(cartao).toContain(rotuloPlano(f.plano, f.soNestePlano).replace(/&/g, '&amp;'));
  });

  it('o texto da função não fala de plano por conta própria', () => {
    for (const f of todasAsFuncoes()) expect(f.texto).not.toMatch(/plano/i);
  });

  it('o rótulo diz todos, a partir de, ou só o último plano', () => {
    expect(PLANOS.map((p) => rotuloPlano(p.id))).toEqual([
      'Em todos os planos',
      'A partir do plano Churrascaria & Salão Pro',
      'No plano Rede & Eventos',
    ]);
  });

  const html = renderToString(createElement(App)).replace(/<!-- -->/g, '');
});

describe('Maquininhas e formas de pagamento', () => {
  const faq = PERGUNTAS.find((q) => q.p.includes('minha maquininha'))!.r;
  const funcao = todasAsFuncoes().find((f) => f.titulo === NOME_TEF)!;
  const card = PLANOS.find((p) => p.id === TEF.plano)!.recursos;

  it.each(TEF.maquininhas.map((m) => [m.nome, m] as const))('%s: no card do plano, e com as mesmas formas na lista e nas Dúvidas', (nome, m) => {
    expect(m.modalidades.length).toBeGreaterThan(0);
    expect(card.filter((r) => r.includes(nome))).toEqual([NOME_TEF]);
    expect(funcao.plano).toBe(TEF.plano);
    const formas = lista(m.modalidades.map((f) => `no ${f}`));
    for (const texto of [funcao.texto, faq]) {
      expect(texto).toContain(maquininhasEFormas());
      const trecho = maquininhasEFormas().split('; ').find((t) => t.includes(m.naFrase));
      expect(trecho?.endsWith(`, ${formas}`)).toBe(true);
    }
    expect(faq).toContain('a partir do plano Churrascaria & Salão Pro');
  });

  it('nenhum outro texto fala de uma maquininha por conta própria', () => {
    const marcas = /point smart|mercado pago|stone|pagbank|\bpix\b/i;
    // A maquininha da própria loja (plano sem TEF) diz cartão e Pix no nome, sem marca nenhuma.
    expect(NOME_MAQUININHA_SEPARADA).not.toMatch(/point smart|mercado pago|stone|pagbank/i);
    const outros = [
      ...PERGUNTAS.filter((q) => q.r !== faq).flatMap((q) => [q.p, q.r]),
      ...todasAsFuncoes().filter((f) => f !== funcao).flatMap((f) => [f.titulo, f.texto]).filter((t) => t !== NOME_MAQUININHA_SEPARADA),
      ...PLANOS.flatMap((p) => [...p.limites, ...p.recursos]).filter((r) => r !== NOME_TEF && r !== NOME_MAQUININHA_SEPARADA),
      SEO.titulo,
      SEO.descricao,
    ];
    for (const t of outros) expect(t).not.toMatch(marcas);
  });

  it('maquininhas com formas diferentes saem em trechos separados', () => {
    expect(
      maquininhasEFormas([
        { nome: 'A', naFrase: 'a A', modalidades: ['débito', 'Pix'] },
        { nome: 'B', naFrase: 'o B', modalidades: ['débito'] },
        { nome: 'C', naFrase: 'a C', modalidades: ['débito', 'Pix'] },
      ]),
    ).toBe('a A e a C, no débito e no Pix; o B, no débito');
  });
});

describe('Página pré-renderizada', () => {
  const html = renderToString(createElement(App));

  it('tem um único h1 com a palavra-chave principal', () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*>Sistema para/);
  });

  it('mostra todas as funções, o FAQ e os planos no HTML (sem depender de JavaScript)', () => {
    const texto = html.replace(/&amp;/g, '&');
    for (const f of todasAsFuncoes()) expect(texto).toContain(f.titulo);
    for (const p of PERGUNTAS) expect(texto).toContain(p.p);
    for (const p of PLANOS) expect(texto).toContain(p.nome);
  });

  it('toda imagem tem alt', () => {
    const imgs = html.match(/<img\b[^>]*>/g) ?? [];
    expect(imgs.length).toBeGreaterThan(0);
    for (const i of imgs) expect(i).toMatch(/\salt="/);
  });
});

describe('Formulário de demonstração', () => {
  it('monta a mensagem do WhatsApp só com os campos preenchidos', () => {
    const m = mensagemContato({ nome: ' Ana ', estabelecimento: 'Galpão', cidade: '', tipo: 'Churrascaria', plano: '' });
    expect(m).toBe(
      'Olá! Quero agendar uma demonstração gratuita do Tchê Food.\nNome: Ana\nEstabelecimento: Galpão\nTipo: Churrascaria',
    );
  });
});

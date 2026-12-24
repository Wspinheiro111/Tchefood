/**
 * Configuração comercial da landing page.
 * Tudo que o Will precisa trocar antes de publicar fica AQUI (as maquininhas ficam em pagamentos.ts).
 */
import { NOME_MAQUININHA_SEPARADA, NOME_TEF } from './pagamentos';

/** Número do WhatsApp comercial no formato internacional, só dígitos (ex.: 5551999998888). */
export const WHATSAPP_NUMERO = '5555996538255'; // (55) 99653-8255 — W9 Sistemas

export const EMPRESA = {
  produto: 'Tchê Food',
  tagline: 'Da Comanda à Maquininha',
  fabricante: 'W9 Sistemas',
};

/**
 * Nome DNS válido na forma em que o `URL` o entrega (minúsculo, nomes acentuados já em punycode
 * `xn--`): até 253 caracteres, rótulos de 1 a 63 caracteres com a-z, 0-9 e hífen, sem hífen no
 * começo ou no fim, sem rótulo vazio (`..`, ponto inicial ou final) e com a terminação não só de
 * números (recusa IP).
 */
function hostnameDnsValido(host: string): boolean {
  if (host.length > 253) return false;
  const rotulos = host.split('.');
  if (rotulos.length < 2) return false;
  // Sem lookbehind: o Safari anterior ao 16.4 não aceita essa sintaxe e o módulo inteiro deixaria de carregar.
  const rotuloOk = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!rotulos.every((r) => rotuloOk.test(r))) return false;
  return !/^\d+$/.test(rotulos[rotulos.length - 1]);
}

/**
 * Confere o endereço do site e devolve a origem sem barra no fim (ex.: https://tchefood.com.br).
 * Recusa com erro claro, que derruba o build: endereço malformado, sem https, com usuário/senha,
 * porta, caminho (o site é publicado na raiz do domínio), query ou fragmento.
 */
export function normalizarSiteUrl(bruto: string): string {
  const texto = bruto.trim();
  let url: URL;
  try {
    url = new URL(texto);
  } catch {
    throw new Error(`VITE_SITE_URL inválido: "${bruto}" não é um endereço. Use, por exemplo, https://tchefood.com.br`);
  }
  const problemas: string[] = [];
  if (url.protocol !== 'https:') problemas.push('precisa começar com https://');
  if (url.username || url.password) problemas.push('não pode ter usuário ou senha');
  if (url.port) problemas.push('não pode ter porta');
  if (url.pathname !== '/') problemas.push('não pode ter caminho: o site fica na raiz do domínio');
  if (url.search || texto.includes('?')) problemas.push('não pode ter ?parâmetros');
  if (url.hash || texto.includes('#')) problemas.push('não pode ter #fragmento');
  if (!url.hostname.includes('.')) problemas.push('o domínio precisa ter ponto (ex.: tchefood.com.br)');
  else if (!hostnameDnsValido(url.hostname))
    problemas.push('o domínio não é um nome válido (só letras, números e hífen, sem partes vazias, hífen nas pontas ou final só com números)');
  if (problemas.length) throw new Error(`VITE_SITE_URL inválido ("${bruto}"): ${problemas.join('; ')}.`);
  return url.origin;
}

/**
 * Endereço público do site, sem barra no fim. Usado no canonical, nas tags OG, no JSON-LD,
 * no sitemap.xml e no robots.txt. Troque com a variável de ambiente VITE_SITE_URL no build
 * (ou no arquivo .env) quando o domínio definitivo estiver registrado.
 */
// `??` e não `||`: só a variável AUSENTE usa o padrão. VITE_SITE_URL="" (ou só espaços) é erro de
// configuração e derruba o build, em vez de publicar com o domínio padrão sem ninguém perceber.
export const SITE_URL = normalizarSiteUrl(import.meta.env?.VITE_SITE_URL ?? 'https://tchefood.com.br');

export type PlanoId = 'bistro' | 'salao-pro' | 'rede-eventos';

export interface Plano {
  id: PlanoId;
  nome: string;
  publico: string;
  /** Mensalidade em reais. `null` = ainda não definido, a página mostra "Sob consulta". */
  precoMensal: number | null;
  destaque: boolean;
  limites: string[];
  recursos: string[];
}

export const PLANOS: Plano[] = [
  {
    id: 'bistro',
    nome: 'Bistrô & Lancheria',
    publico: 'Lancherias, cafés, bistrôs e operações de balcão',
    precoMensal: 99,
    destaque: false,
    limites: ['1 unidade', 'Garçons ilimitados', 'Sem NFC-e e sem TEF integrado'],
    recursos: [
      'Comanda no celular do garçom',
      'PDV de caixa com teclado e código de barras',
      'Cardápio QR Code na mesa',
      'Comanda em impressora térmica 58/80 mm',
      'Delivery próprio com taxa por bairro',
      'Pedido com senha, para comer aqui ou levar',
      'Happy hour, combos e esgotado em um toque',
      NOME_MAQUININHA_SEPARADA,
      'Controle de caixa com fechamento às cegas',
      'Equipe com PIN e permissões por perfil',
      'Relatórios de vendas e caixa',
    ],
  },
  {
    id: 'salao-pro',
    nome: 'Churrascaria & Salão Pro',
    publico: 'Restaurantes com salão, churrascarias e pizzarias',
    precoMensal: 199,
    destaque: true,
    limites: ['1 unidade', 'Maquininhas ilimitadas', 'Garçons ilimitados'],
    recursos: [
      'Tudo do Bistrô & Lancheria',
      'NFC-e modelo 65 (SEFAZ-RS)',
      NOME_TEF,
      'Rachadinha na maquininha, na mesa',
      'Mapa de mesas por ambiente',
      'Cardápio 3D e realidade aumentada',
      'Buffet a quilo com balança',
      'Cancelamento só com PIN de gerente',
      'Alerta de cancelamento no WhatsApp',
      'Taxa de serviço configurável, com rateio por garçom',
      'Painel do proprietário em tempo real',
    ],
  },
  {
    id: 'rede-eventos',
    nome: 'Rede & Eventos',
    publico: 'Redes, cervejarias, bailes, festas e food trucks',
    precoMensal: 299,
    destaque: false,
    limites: ['Várias unidades', 'Maquininhas ilimitadas', 'Garçons ilimitados'],
    recursos: [
      'Tudo do Churrascaria & Salão Pro',
      'Tela da cozinha (KDS) por praça',
      'Painel consolidado de todas as unidades',
      'Totem de autoatendimento',
      'Painel de senhas na TV',
      'Comanda por cartão numerado',
      'Pedidos do iFood e de outros aplicativos no mesmo sistema',
      'Compras pelo XML da nota e controle de estoque',
      'Taxas da maquininha e agenda de recebíveis',
      'Cashback e fidelidade no WhatsApp',
      'Campanha para cliente sumido',
      'Ficha rápida para balcão e eventos',
      'Controle de barril de chopp',
      'Suporte prioritário na implantação',
    ],
  },
];

/**
 * Em que planos a função está, do jeito que a página mostra ao lado de cada uma. Cada plano inclui o anterior,
 * menos quando a função é só daquele plano (`soNele`: o plano seguinte tem outra no lugar).
 */
export function rotuloPlano(id: PlanoId, soNele = false): string {
  const i = PLANOS.findIndex((p) => p.id === id);
  if (soNele) return `No plano ${PLANOS[i].nome}`;
  if (i === 0) return 'Em todos os planos';
  return `${i === PLANOS.length - 1 ? 'No plano' : 'A partir do plano'} ${PLANOS[i].nome}`;
}

/**
 * Recursos que dependem de credencial, contrato ou instalação na própria loja (certificado A1 e
 * CSC na Focus NFe, conta da maquininha, conta no iFood, modelos 3D dos pratos, impressora, balança).
 * Aparecem com o selo "Ativado na implantação".
 */
export const NA_IMPLANTACAO = new Set<string>([
  'NFC-e modelo 65 (SEFAZ-RS)',
  'Comanda em impressora térmica 58/80 mm',
  NOME_TEF,
  'Rachadinha na maquininha, na mesa',
  'Cardápio 3D e realidade aumentada',
  'Buffet a quilo com balança',
  'Pedidos do iFood e de outros aplicativos no mesmo sistema',
  'Ficha rápida para balcão e eventos',
]);

export function linkWhatsApp(mensagem: string): string {
  return `https://wa.me/${WHATSAPP_NUMERO}?text=${encodeURIComponent(mensagem)}`;
}

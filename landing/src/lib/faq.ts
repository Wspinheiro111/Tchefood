/**
 * Perguntas frequentes. A mesma lista vira a seção "Dúvidas" da página e o FAQPage do
 * JSON-LD (src/lib/seo.ts), então o texto que o Google lê é sempre o que o cliente vê.
 */
import { PLANOS, rotuloPlano } from './config';
import { maquininhasEFormas, TEF } from './pagamentos';

function brl(v: number): string {
  return `R$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

const minuscula = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);

function respostaPrecos(): string {
  const planos = PLANOS.map((p) => `${p.nome} por ${p.precoMensal === null ? 'valor sob consulta' : brl(p.precoMensal)}`);
  const ultimo = planos.pop();
  const comRecurso = (inicio: string) => PLANOS.find((p) => p.recursos.some((r) => r.startsWith(inicio)))?.nome;
  return (
    `São ${PLANOS.length} planos mensais: ${planos.join(', ')} e ${ultimo}. ` +
    `A NFC-e e o TEF integrado à maquininha começam no plano ${comRecurso('NFC-e')}, e a tela da cozinha (KDS) está no plano ${comRecurso('Tela da cozinha')}.`
  );
}

export interface Pergunta {
  p: string;
  r: string;
}

export const PERGUNTAS: Pergunta[] = [
  {
    p: 'O que é o Tchê Food?',
    r: 'É um sistema para restaurantes, bares, churrascarias, pizzarias, lancherias e delivery. Junta comanda no celular do garçom, PDV de caixa, tela da cozinha (KDS), totem de autoatendimento, cardápio digital QR Code, delivery próprio, controle de caixa, cashback e NFC-e num sistema só.',
  },
  {
    p: 'Preciso comprar tablets ou computadores novos?',
    r: 'Não. O garçom usa o próprio celular pelo navegador, o caixa usa o computador que você já tem e a tela da cozinha roda em qualquer TV ou monitor com navegador. Garçons são ilimitados em todos os planos. Só a comanda em papel pede um celular ou tablet Android com o nosso aplicativo.',
  },
  {
    p: 'Funciona com a minha maquininha?',
    r: `A cobrança integrada (TEF) funciona com ${maquininhasEFormas()}. Está disponível ${minuscula(rotuloPlano(TEF.plano))} e é ativada na implantação com a conta da sua loja. No plano ${PLANOS[0].nome} você cobra na maquininha que já tem e registra o cartão ou o Pix pelo número do comprovante. Atenção: no Rio Grande do Sul, quem emite NFC-e na venda presencial precisa da maquininha integrada à nota. Se a sua loja emite nota, mesmo por outro sistema, confirme com o seu contador antes de escolher esse plano.`,
  },
  {
    p: 'E se a internet cair no meio do movimento?',
    r: 'Os pedidos lançados não se perdem: ficam guardados no aparelho e sobem sozinhos para a nuvem quando a conexão volta. No navegador, deixe a página aberta até lá. Para receber pagamento e para o pedido aparecer nos outros aparelhos é preciso internet: cada cobrança é conferida na nuvem antes, para a mesma conta não ser paga duas vezes. Por isso vale ter o 4G de um celular como reserva.',
  },
  {
    p: 'O sistema emite NFC-e?',
    r: 'Sim, a partir do plano Churrascaria & Salão Pro. A emissão da NFC-e modelo 65 é feita pela Focus NFe, com os dados do pagamento vinculados e DANFE com QR Code na tela. Ela é ativada na implantação com o certificado digital A1 e o CSC da sua empresa.',
  },
  {
    p: 'Tem cardápio digital QR Code?',
    r: 'Tem, incluso em todos os planos. O cliente lê o QR Code da mesa, vê o cardápio com fotos, faz o pedido e pede a conta pelo celular. A partir do plano Churrascaria & Salão Pro há também o cardápio 3D com realidade aumentada, que mostra o prato em cima da mesa pela câmera.',
  },
  {
    p: 'Serve para delivery?',
    r: 'Sim. Todos os planos têm o delivery próprio: cadastro do cliente pelo telefone, taxa por bairro, entregador, rota no Google Maps e acerto com o entregador. No plano Rede & Eventos, os pedidos do iFood e de outros aplicativos chegam na mesma tela.',
  },
  {
    p: 'Como o sistema evita fraude e desvio no caixa?',
    r: 'Em todos os planos o caixa fecha às cegas: o operador conta o dinheiro sem ver o valor esperado, e a diferença só aparece para o gerente. A partir do plano Churrascaria & Salão Pro, cancelar item, dar desconto ou tirar os 10% exige PIN de gerente e motivo, e tudo fica registrado com quem autorizou.',
  },
  {
    p: 'Quanto custa?',
    r: respostaPrecos(),
  },
  {
    p: 'Como funciona a implantação?',
    r: 'Cadastramos seu cardápio, configuramos impressoras e maquininhas e treinamos a equipe. Você combina a data direto com a gente pelo WhatsApp.',
  },
];

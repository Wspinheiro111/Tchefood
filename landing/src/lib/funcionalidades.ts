/**
 * Lista completa do que o Tchê Food faz, agrupada por área.
 *
 * A página descreve o produto do LANÇAMENTO e não usa "Em breve" (decisão do Will, 22/12/2026):
 * ela só vai ao ar com tudo pronto. O que ainda falta está em landing/pendencias-lancamento.json, e
 * o build de publicação é recusado enquanto a lista não zerar (landing/ANTES-DE-PUBLICAR.md).
 *
 * `plano` é onde a função começa: ela vale nesse plano e nos seguintes. A página mostra ao lado de cada uma.
 *
 * "implantacao" é o que depende de credencial, contrato ou instalação na própria loja
 * (certificado A1 e CSC da NFC-e, maquininha, iFood, modelos 3D, impressora, balança).
 * O resto é "pronto".
 */
import type { PlanoId } from './config';
import { maquininhasEFormas, NOME_MAQUININHA_SEPARADA, NOME_TEF, TEF } from './pagamentos';

export type StatusFuncao = 'pronto' | 'implantacao';

export interface Funcao {
  titulo: string;
  texto: string;
  plano: PlanoId;
  /** A função é só desse plano: o seguinte tem outra no lugar. */
  soNestePlano?: boolean;
  status: StatusFuncao;
}

export interface GrupoFuncoes {
  id: string;
  titulo: string;
  resumo: string;
  funcoes: Funcao[];
}

export const ROTULO_STATUS: Record<StatusFuncao, string> = {
  pronto: 'Pronto',
  implantacao: 'Ativado na implantação',
};

export const GRUPOS_FUNCOES: GrupoFuncoes[] = [
  {
    id: 'salao',
    titulo: 'Salão, mesas e comandas',
    resumo: 'Comanda eletrônica no celular do garçom, do mapa de mesas ao fechamento da conta.',
    funcoes: [
      {
        titulo: 'Comanda no celular do garçom',
        texto:
          'Lançamento por código rápido, ponto da carne obrigatório, adicionais, meio a meio e observações. O pedido vai para a cozinha na hora.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Mapa de mesas por ambiente',
        texto: 'Cada ambiente do restaurante com as suas mesas, mostrando quais estão livres, ocupadas ou pedindo a conta.',
        plano: 'salao-pro',
        status: 'pronto',
      },
      {
        titulo: 'Comanda por cartão numerado',
        texto:
          'Para bar, balada e restaurante sem mesa fixa: o garçom digita ou bipa o número do cartão e cai direto na conta do cliente.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
      {
        titulo: 'Rachadinha: divisão de conta',
        texto: 'Divide por pessoa, por valor livre ou pelos itens que cada um consumiu, com os 10% proporcionais.',
        plano: 'salao-pro',
        status: 'pronto',
      },
      {
        titulo: 'Taxa de serviço com rateio por garçom',
        texto: 'Taxa de 0 a 20% configurável e relatório exato de quanto cada garçom tem a receber dos 10%.',
        plano: 'salao-pro',
        status: 'pronto',
      },
      {
        titulo: 'Extrato de conferência',
        texto: 'Conta parcial na tela, item por item, para o cliente conferir antes do pagamento.',
        plano: 'bistro',
        status: 'pronto',
      },
    ],
  },
  {
    id: 'cardapio',
    titulo: 'Cardápio digital',
    resumo: 'Cardápio no celular do cliente, com 3D e realidade aumentada, preço por horário e combos.',
    funcoes: [
      {
        titulo: 'Happy hour e preço por horário',
        texto: 'Preço diferente por dia da semana e horário, aplicado sozinho, inclusive em janelas que viram a meia-noite.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Combos e esgotado em um toque',
        texto: 'Combos com escolhas e acréscimos. Produto esgotado sai da venda em um toque, inclusive pela cozinha.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Cardápio QR Code na mesa',
        texto: 'O cliente lê o QR da mesa, vê o cardápio com fotos, faz o pedido pelo celular e pede a conta.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Cardápio 3D e realidade aumentada',
        texto:
          'O cliente aponta a câmera e vê o prato em cima da mesa, no tamanho real, com os ingredientes identificados.',
        plano: 'salao-pro',
        status: 'implantacao',
      },
    ],
  },
  {
    id: 'balcao',
    titulo: 'Balcão, PDV e autoatendimento',
    resumo: 'PDV para o caixa, totem para o cliente pedir sozinho e painel de senhas na TV.',
    funcoes: [
      {
        titulo: 'PDV / Caixa com teclado e código de barras',
        texto:
          'Busca por nome, código ou leitor de código de barras, atalhos de teclado (F1 a F9), pedido para comer aqui ou para levar e senha do pedido.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Totem de autoatendimento',
        texto:
          'O cliente monta o pedido sozinho, com fotos e opções, escolhe comer aqui ou levar e recebe a senha. O pedido só vai para a cozinha depois de pago.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
      {
        titulo: 'Painel de senhas na TV',
        texto:
          'Colunas Preparando e Pronto, com o número piscando, sinal sonoro e a TV falando a senha. Acompanha a tela da cozinha.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
      {
        titulo: 'Buffet a quilo com balança',
        texto: 'Leitura de balança no protocolo Toledo/Filizola, tara por recipiente e preço do quilo vindo do cadastro.',
        plano: 'salao-pro',
        status: 'implantacao',
      },
      {
        titulo: 'Ficha rápida para balcão e eventos',
        texto:
          'Venda sem abrir mesa, com uma ficha impressa por unidade e QR Code antifraude. Cada ficha só vale uma vez na retirada.',
        plano: 'rede-eventos',
        status: 'implantacao',
      },
      {
        titulo: 'Controle de barril de chopp',
        texto: 'Cada chopp vendido baixa o nível do barril. Alerta quando o volume real não bate com o faturado.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
    ],
  },
  {
    id: 'cozinha',
    titulo: 'Cozinha e impressão',
    resumo: 'Tela de cozinha (KDS) por praça e comanda em impressora térmica.',
    funcoes: [
      {
        titulo: 'KDS: tela da cozinha multipraça',
        texto:
          'Pedidos separados por praça, com o tempo de preparo em verde, amarelo e vermelho piscante.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
      {
        titulo: 'Comanda em impressora térmica 58 e 80 mm',
        texto:
          'Cada praça com sua impressora de rede ou Bluetooth: a bebida sai no bar, o prato sai na cozinha. Imprime pelo aplicativo Android, no celular ou tablet que lançou o pedido.',
        plano: 'bistro',
        status: 'implantacao',
      },
    ],
  },
  {
    id: 'delivery',
    titulo: 'Delivery',
    resumo: 'Entrega própria completa e os pedidos dos aplicativos na mesma tela.',
    funcoes: [
      {
        titulo: 'Delivery próprio',
        texto:
          'Cliente encontrado pelo telefone, taxa por bairro, entregador, rota no Google Maps com até 10 paradas e acerto do dinheiro com o entregador.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Pedidos do iFood no mesmo sistema',
        texto: 'Aceitar, preparar, marcar pronto e despachar os pedidos do iFood sem sair do Tchê Food.',
        plano: 'rede-eventos',
        status: 'implantacao',
      },
      {
        titulo: '99Food, Keeta, Aiqfome, Anota AI e outros',
        texto: 'Os pedidos dos outros aplicativos chegam na mesma caixa de entrada, com a conta da sua loja em cada um.',
        plano: 'rede-eventos',
        status: 'implantacao',
      },
    ],
  },
  {
    id: 'pagamentos',
    titulo: 'Pagamentos e fiscal',
    resumo: 'Maquininha integrada, NFC-e e entrada de nota de compra pelo XML.',
    funcoes: [
      {
        titulo: NOME_TEF,
        texto: `O sistema manda o valor certo para ${maquininhasEFormas()}. Só baixa a conta com o comprovante da maquininha, nunca inventado.`,
        plano: TEF.plano,
        status: 'implantacao',
      },
      {
        titulo: NOME_MAQUININHA_SEPARADA,
        texto:
          'Cobre na maquininha que você já tem e registre o número do comprovante. O sistema confere se o comprovante já foi registrado e, no fechamento, o caixa confere o total com o relatório da maquininha.',
        plano: 'bistro',
        soNestePlano: true,
        status: 'pronto',
      },
      {
        titulo: 'NFC-e modelo 65 (SEFAZ-RS)',
        texto:
          'Emissão pela Focus NFe com os dados do pagamento vinculados e DANFE com QR Code na tela. Ativada com o certificado A1 e o CSC da sua loja.',
        plano: 'salao-pro',
        status: 'implantacao',
      },
      {
        titulo: 'Compras pelo XML da NF-e e estoque',
        texto:
          'Lê o XML da nota do fornecedor, dá entrada no estoque, converte a embalagem e recalcula o custo médio de cada produto.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
    ],
  },
  {
    id: 'gestao',
    titulo: 'Gestão e controle',
    resumo: 'Caixa, painel do dono, taxas, recebíveis, relatórios e antifraude.',
    funcoes: [
      {
        titulo: 'Controle de caixa com fechamento às cegas',
        texto:
          'Abertura com fundo de troco, suprimento, sangria com PIN de gerente e fechamento às cegas: o operador conta sem ver o valor esperado.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Painel do dono',
        texto:
          'Quanto vendeu hoje contra a semana passada, projeção e meta do dia, canais de venda, o que vende e o que encalha, cancelamentos e clientes que voltam. O histórico completo fica no aparelho usado na loja todos os dias.',
        plano: 'salao-pro',
        status: 'pronto',
      },
      {
        titulo: 'Taxas da maquininha e agenda de recebíveis',
        texto:
          'Cadastre as taxas do seu contrato e veja quanto sobrou de verdade e quanto cai na conta em cada dia dos próximos 35 dias.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
      {
        titulo: 'Relatórios de vendas e caixa',
        texto: 'Relatório do turno com o que vendeu e o histórico de cada fechamento de caixa, com sobra ou falta.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Conciliação maquininha × caixa',
        texto: 'Confere por forma de pagamento o que passou na maquininha com o que entrou no caixa.',
        plano: 'salao-pro',
        status: 'pronto',
      },
      {
        titulo: 'Antifraude com PIN de gerente',
        texto:
          'Cancelar item, dar desconto ou tirar os 10% só com PIN de gerente e motivo. Tudo fica registrado com quem autorizou.',
        plano: 'salao-pro',
        status: 'pronto',
      },
      {
        titulo: 'Equipe e permissões por perfil',
        texto: 'Garçom, caixa, cozinha, gerente e proprietário, cada um com o seu PIN e só com o que pode fazer.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Alerta de cancelamento no WhatsApp do dono',
        texto: 'Aviso automático no seu celular a cada cancelamento ou estorno, mesmo longe do restaurante.',
        plano: 'salao-pro',
        status: 'pronto',
      },
    ],
  },
  {
    id: 'clientes',
    titulo: 'Clientes e fidelidade',
    resumo: 'Cashback, campanha para quem sumiu e avaliação no fim da conta.',
    funcoes: [
      {
        titulo: 'Cashback e fidelidade',
        texto:
          'O cliente que autoriza recebe cashback do consumo, com validade e regra de resgate, e a mensagem pronta para enviar no WhatsApp.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
      {
        titulo: 'Cliente sumido',
        texto: 'Lista quem não volta há 30 dias ou mais, com a mensagem da campanha e o cupom prontos para chamar no WhatsApp.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
      {
        titulo: 'Avaliação de 1 a 5 estrelas',
        texto: 'O cliente avalia na hora de fechar a conta e as reclamações aparecem no painel do dono.',
        plano: 'salao-pro',
        status: 'pronto',
      },
    ],
  },
  {
    id: 'tecnologia',
    titulo: 'Tecnologia',
    resumo: 'Na nuvem, sem servidor no restaurante, no celular, no tablet e no computador.',
    funcoes: [
      {
        titulo: 'Na nuvem, sem servidor no caixa',
        texto: 'Roda no navegador do celular, do tablet e do computador. Nada de servidor Windows para travar.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Pedido guardado se a internet cair',
        texto:
          'Os pedidos lançados ficam guardados no aparelho e sobem sozinhos para a nuvem quando a conexão volta. Receber pagamento e mostrar o pedido nos outros aparelhos dependem da internet.',
        plano: 'bistro',
        status: 'pronto',
      },
      {
        titulo: 'Várias unidades num painel só',
        texto: 'Visão consolidada das vendas de todas as lojas da rede.',
        plano: 'rede-eventos',
        status: 'pronto',
      },
    ],
  },
];

export function todasAsFuncoes(): Funcao[] {
  return GRUPOS_FUNCOES.flatMap((g) => g.funcoes);
}

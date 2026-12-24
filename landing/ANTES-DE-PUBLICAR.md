# Antes de publicar o site

A página descreve o produto do **lançamento** e não usa selo "Em breve" (decisão do Will, 22/12/2026): ela só vai ao ar
com tudo pronto. Esta é a lista do que a página já anuncia e que ainda **não** funciona numa loja de verdade.

**Enquanto houver um item em "Falta", a publicação é recusada**: o build para com erro na Netlify, na Vercel e no
Cloudflare, e `npm run publicar` faz o mesmo no computador. O build de teste (`npm run build` no computador) e as prévias
de PR da Netlify e da Vercel continuam funcionando, com aviso.

A publicação também é recusada quando a lista não bate com a página: um item "fora" que a página ainda anuncia em algum
lugar (topo, comparativo, planos, dúvidas, rodapé ou textos do Google), ou um nome da lista que sumiu da página. E uma
lista com erro, ou com item apagado, para qualquer build, até no computador.

## Como tirar um item da lista

Edite `pendencias-lancamento.json` e rode `npm run lista` para atualizar as tabelas abaixo. Nenhum item é apagado:

- **Ficou pronto:** `"estado": "pronto"`, com `"em"` (a data) e `"prova"` (o PR ou o teste feito numa loja de verdade).
- **Não vai ficar pronto a tempo:** tire a função da página inteira (`src/lib/funcionalidades.ts`, `src/lib/config.ts`,
  `src/lib/pagamentos.ts`, `src/lib/faq.ts`, `src/lib/seo.ts` e os textos em `src/components/`) e use `"estado": "fora"`,
  também com `"em"` e `"prova"`. Se sobrar alguma menção, a recusa mostra a palavra e o trecho.
- **Função nova que ainda falta:** entra na lista e em `ANUNCIOS` (`scripts/conferirLancamento.mjs`), com as palavras que
  a anunciam na página.

<!-- lista:inicio (gerada por `npm run lista`; edite pendencias-lancamento.json) -->

## Falta construir

| Na página | O que falta | Situação |
| --- | --- | --- |
| Cardápio QR Code na mesa | O QR da mesa ainda não abre nenhuma página para o cliente. Existe só a tela de demonstração. | Falta |
| Cardápio 3D e realidade aumentada | Depende do cardápio da mesa. Falta testar num celular real e ter o modelo 3D de cada prato. | Falta |
| Buffet a quilo com balança | O cadastro não deixa marcar um produto como vendido por quilo (só a loja de demonstração tem). A leitura nunca foi testada numa balança de verdade. | Falta |
| Totem de autoatendimento | O totem e o pedido com senha ainda não cobram na Point Smart: numa loja real o cliente paga no caixa, em dinheiro. Totem e caixa também podem dar a mesma senha. | Falta |
| Ficha rápida para balcão e eventos | Numa loja real a ficha ainda não sai na impressora. | Falta |
| Controle de barril de chopp | Loja nova não tem como cadastrar a torneira. | Falta |
| Compras pelo XML da NF-e e estoque | O estoque só soma as compras: ainda não baixa com a venda. | Falta |
| Várias unidades num painel só | Painel consolidado não existe. | Falta |
| Alerta de cancelamento no WhatsApp do dono | O registro existe, mas nenhuma mensagem é enviada. Falta o provedor de WhatsApp. | Falta |
| Funções separadas por plano | A separação por plano está pronta no código (telas, servidor e painel). Falta aplicar as migrations dos planos no Supabase, publicar as funções de NFC-e e de cobrança e conferir com uma loja de cada plano. | Falta |

## Depende de terceiros

| Na página | O que falta | Situação |
| --- | --- | --- |
| Pedidos do iFood no mesmo sistema | Homologação do iFood, credenciais e o servidor que recebe os pedidos. | Falta |
| 99Food, Keeta, Aiqfome, Anota AI e outros | Parceria e credencial de cada aplicativo. Só o catálogo existe. | Falta |
| Stone | A Stone não aceita o nosso aplicativo dentro da maquininha. Falta a cobrança pela nuvem. | Falta |
| PagBank | O PagBank não aceita o nosso aplicativo dentro da maquininha. Falta a cobrança pela nuvem. | Falta |
| Pix | O Pix na Point Smart ainda não foi feito, e na Stone e no PagBank depende da cobrança pela nuvem. | Falta |

## Falta ligar e testar de verdade

| Na página | O que falta | Situação |
| --- | --- | --- |
| Registro de cartão e Pix da sua maquininha | Aplicar a migration no Supabase e testar numa loja de verdade: registrar pelo comprovante e fechar o caixa com o relatório da maquininha. | Falta |
| Point Smart | Publicar a função no servidor e testar com a maquininha física. | Falta |
| NFC-e modelo 65 (SEFAZ-RS) | Publicar a função no servidor e emitir em homologação na Focus NFe com certificado A1 e CSC. | Falta |
| Comanda em impressora térmica 58 e 80 mm | Imprimir pelo aplicativo Android numa impressora de verdade, de rede e Bluetooth. | Falta |

<!-- lista:fim -->

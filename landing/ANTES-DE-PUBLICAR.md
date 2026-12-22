# Antes de publicar o site

A página descreve o produto do **lançamento** e não usa selo "Em breve" (decisão do Will, 22/12/2026): ela só vai ao ar
com tudo pronto. Esta é a lista do que a página já anuncia e que, em 22/12/2026, ainda **não** funciona numa loja de
verdade. Risque o item quando a função estiver pronta. Se algum não ficar pronto a tempo, tire-o da página antes de
publicar (`src/lib/funcionalidades.ts`, `src/lib/config.ts` e `src/lib/faq.ts`).

O teste "Antes de publicar" confere que cada função da tabela existe na página com o mesmo nome.

## Falta construir

| Função na página | O que falta |
| --- | --- |
| Cardápio QR Code na mesa | O QR da mesa ainda não abre nenhuma página para o cliente. Existe só a tela de demonstração. |
| Cardápio 3D e realidade aumentada | Depende do cardápio da mesa. Falta testar num celular real e ter o modelo 3D de cada prato. |
| Ficha rápida para balcão e eventos | Numa loja real a ficha ainda não sai na impressora. |
| Controle de barril de chopp | Loja nova não tem como cadastrar a torneira. |
| Várias unidades num painel só | Painel consolidado não existe. |
| Alerta de cancelamento no WhatsApp do dono | O registro existe, mas nenhuma mensagem é enviada. Falta o provedor de WhatsApp. |

## Depende de terceiros

| Função na página | O que falta |
| --- | --- |
| Pedidos do iFood no mesmo sistema | Homologação do iFood, credenciais e o servidor que recebe os pedidos. |
| 99Food, Keeta, Aiqfome, Anota AI e outros | Parceria e credencial de cada aplicativo. Só o catálogo existe. |
| Stone, PagBank e Pix na maquininha | A Stone e o PagBank não aceitam o nosso aplicativo dentro da maquininha. Falta a cobrança pela nuvem e o Pix na Point Smart. |

## Falta ligar e testar de verdade

| Função na página | O que falta |
| --- | --- |
| Maquininha integrada (TEF): Point Smart do Mercado Pago | Publicar a função no servidor e testar com a maquininha física. |
| NFC-e modelo 65 (SEFAZ-RS) | Publicar a função no servidor e emitir em homologação na Focus NFe com certificado A1 e CSC. |

## Planos

O sistema ainda **não separa funções por plano**: hoje uma loja no plano de R$ 99 enxergaria a NFC-e, o cardápio 3D e a
tela da cozinha. Antes de vender, ou o sistema trava as funções pelo plano, ou a loja é configurada à mão.

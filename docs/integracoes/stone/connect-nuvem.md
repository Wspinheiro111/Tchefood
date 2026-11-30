# Stone pela nuvem (Stone Connect 2.0 via Pagar.me): PR 1, banco e Edge Function

A maquininha Stone recebe a cobrança do servidor (não do app). É o caminho de TEF da Stone; o APK nativo (flavor `stone`, DeepLink) continua separado e não passa por aqui.

## O que este PR traz

- `db/schema_stone_connect.sql` (cópia em `supabase/migrations/20261129100000_stone_connect_nuvem.sql`): tabela `stone_charges`, funções só da service role e gatilhos. Não mexe em nada da Point.
- `supabase/functions/stone-charge/`: Edge Function (`create`, `status`, `cancel`, `reconcile`). A lógica está em `charge.ts` (sem Deno) e é testada com o banco de verdade.
- `server/payments/stoneConnect.ts` só ganhou `.ts` no import e `node:buffer` para rodar no Deno.

## Regras de dinheiro

1. **Reserva primeiro.** A cobrança só nasce com a reserva aberta da mesma chave (`tchefood_claim_payment`, adquirente `STONE`, cartão). Conta, forma e valor vêm da reserva; o pedido do aparelho precisa bater, senão nada vai à Stone.
2. **Um envio só.** O Connect não deduplica a criação do pedido. O envio sai uma vez por cobrança (`tchefood_begin_stone_dispatch`, UPDATE atômico). Resposta perdida ou erro desconhecido nunca repete o envio: procura o pedido pela referência (o `code` do pedido é a chave); não achando, espera 90 s e vai para revisão manual segurando a reserva.
3. **Aprovada só com prova completa** lida do Pagar.me: referência, número de série da maquininha, uma charge paga no valor da cobrança, NSU (code da charge), autorização, bandeira (Visa, Master ou Elo), forma (crédito ↔ débito) e à vista. Faltou ou diferiu qualquer coisa: revisão manual. Nenhum dado é inventado.
4. **Revisão manual segura a reserva** (`TF011`). Só sai com a leitura do Pagar.me provando o fim e o PIN de gerente conferido no banco (3 erros em 60 s bloqueiam), com registro `STONE_CHARGE_RESOLVED`.
5. **Encerrar não estorna.** O Pagar.me só fecha o pedido; a maquininha o larga em até ~1 minuto e até lá o cliente ainda pode pagar. "Cancelada" só é gravada 120 s depois de o pedido ser visto FECHADO no Pagar.me (`closed_at`, hora do banco; encerramento pedido ou tentativa que falhou não contam), e um pagamento que aparece antes vence.
6. **O pagamento Stone com a chave de uma cobrança** só entra se ela estiver aprovada e igual (conta, valor, forma, NSU, autorização, série, bandeira, CNPJ da Stone). Sem cobrança com a chave (fluxo nativo), nada muda.

## Configuração (fica com o Will, por Secrets, nunca no chat)

- Secret Key do Pagar.me da loja (`sk_...`) em `payment_provider_secrets` (`provider = 'stone_connect'`), só a service role lê.
- Edge Function Secret `STONE_CONNECT_SERVICE_REFERER` (nome do Partner Hub).
- Aplicar a migration `20261129100000_stone_connect_nuvem.sql` à mão e publicar a função `stone-charge`.

## Limites conhecidos (PRs seguintes)

- PR 2a: cadastro da maquininha Stone na Retaguarda (aba "Stone nuvem": número de série da etiqueta, nome, ativar/desativar; exige nuvem e permissão Loja; série fixa depois do cadastro, guardada em maiúsculas; só cadastro, sem cobrança; enquanto o driver da nuvem (2b) não existe a maquininha não pode ser ativada, para o caixa não cair no simulador).
- PR 2b: o driver do aparelho (reserva → criar → consultar → registrar o pagamento). Cobrança aprovada cujo pagamento nunca é registrado mantém a reserva.
- PR 3: webhook, nova tentativa de fechar o pedido pago e impressão.
- Estorno de cobrança Stone aprovada não existe ainda.

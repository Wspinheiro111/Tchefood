# Stone nativa: resolução central da cobrança incerta (PR #75, rodadas 13 a 16)

Escrito ANTES da implementação, a pedido da auditoria (P0-75-38); os nomes foram acertados depois dela. Banco:
`db/schema_stone_retorno.sql` (cópia em `supabase/migrations/20261130090000_stone_retorno_central.sql`). App:
`src/lib/payments/stoneCentral.ts`. Testes: `db/tests/stoneRetorno.pg.test.ts` (banco real),
`src/__tests__/e2eFlows.pg.test.tsx` (dois aparelhos, banco real), `src/__tests__/stoneCentral.test.ts` e
`src/__tests__/stoneHoldButton.test.tsx` (app).

## O problema

O retorno da Stone (DeepLink) chega só ao aparelho que cobrou e fica no livro nativo dele. Até a rodada 12 o servidor
não sabia de nada disso: a reserva (`payment_claims`) saía numa chamada, e um retorno que chegasse naquele instante
ficava protegido só pela trava local do aparelho A. O aparelho B via o saldo livre e podia cobrar de novo.

Na rodada 13 o servidor passou a proteger o saldo por 5 minutos depois da liberação, e a devolvê-lo antes disso quando
o aparelho confirmava ter relido o livro. A auditoria reprovou (P0-75-38): reler o livro local e esperar 5 minutos não
provam que a Stone não cobrou. A rodada 14 separa três coisas que estavam misturadas.

## Três coisas diferentes (rodada 14)

| O quê | Quem sabe | O que faz com o saldo |
| --- | --- | --- |
| **Encerramento local**: o aparelho encerrou a versão N no livro nativo e confirmou por `status()` | só o aparelho | nada: permite pedir a liberação da RESERVA, e o valor continua retido |
| **Confirmação definitiva da adquirente**: a Stone diz o desfecho da operação | ninguém, pelo DeepLink (ver abaixo) | seria a única prova; não existe neste caminho |
| **Liberação manual de risco**: o gerente conferiu o extrato da Stone e atesta, com PIN, que não houve cobrança | o servidor (`STONE_RISK_RELEASED` em `audit_logs`) | devolve o valor retido ao saldo |

O que a Stone oferece: a documentação pública do DeepLink (sdkandroid.stone.com.br, "Pagamento DeepLink") descreve o
envio do pagamento e o retorno ao app. Não encontrei nela uma consulta do desfecho de uma operação já enviada, nem um
cancelamento remoto. Sem evidência técnica da adquirente, este protocolo NÃO promete garantia absoluta contra retorno
tardio: ele impede que o tempo ou a leitura do livro devolvam o saldo sozinhos, e deixa a decisão de risco com o
gerente, registrada.

## O que o servidor passa a guardar

Uma linha por reserva em `stone_claim_native`, escrita só por `tchefood_report_stone_native` (o aparelho prova que é o
dono da reserva com o segredo de liberação dela, o mesmo de `tchefood_release_payment_claim`):

| Campo | Significado |
| --- | --- |
| `native_id` | identificador da operação no livro nativo (não muda depois de gravado) |
| `seen_rev` | maior versão PENDENTE do livro que o aparelho já viu para esta cobrança (0 = a operação só começou) |
| `settled_rev` | maior versão que o aparelho ENCERROU no livro, com a confirmação de `status()` |
| `retained` / `retained_at` | a reserva foi liberada e o valor continua reservado na conta, SEM prazo |
| `freed_by` / `freed_rev` / `freed_audit_id` | como a retenção acabou: `refund` (estorno atestado) ou `manual` (liberação de risco), em que versão e com qual registro |
| `after_release` / `covered` | chegou retorno depois da liberação; `covered` = o valor está reservado |

`seen_rev` e `settled_rev` só sobem (reenvio é inofensivo). Há retorno sem resolução quando `seen_rev > settled_rev`.

## Transições

```
reserva aberta ──autorização de INÍCIO (só com a reserva aberta), antes de a maquininha abrir──► aberta, operação conhecida
aberta ──relato(seen=N)──────────────────────► aberta, retorno N pendente   (ninguém libera: TF014)
aberta, N pendente ──encerra no livro + relato(settled=N)──► aberta, N encerrado no aparelho
aberta, operação conhecida ──liberação (recusa comum, segredo ou gerente)──► liberada, valor RETIDO (sem prazo)
liberada, retido ──liberação de risco (PIN do gerente, versão conhecida)──► saldo livre   (STONE_RISK_RELEASED)
liberada, retido ──relato(seen=N+2)──► liberada, retorno N+2 pendente, COBERTO (continua retido)
liberada, N+2 pendente ──estorno atestado para (operação, N+2) + relato(settled=N+2)──► saldo livre
liberada, saldo livre ──relato(seen=N+2)──► coberto se o saldo ainda está livre; senão NÃO coberto (ver limites)
aberta ──pagamento registrado com a chave──► consumida (o retorno é o próprio pagamento; nada fica retido)
```

O tempo não aparece em nenhuma transição. Os 5 minutos viraram só um ALERTA (`tchefood_stone_native_alert()`): a
lista de valores retidos marca `overdue` e a tela pede o gerente.

Ordem no aparelho A:

- Ao cobrar: reserva no servidor, AUTORIZAÇÃO de início (`authorizeStoneStart`, função
  `tchefood_authorize_stone_start`), e só então a maquininha abre. A autorização é outra função, separada do relato
  de recuperação (rodada 15): o relato aceita reserva já liberada, porque o retorno tardio precisa disso, então a
  resposta dele não prova nada sobre o início. A autorização só devolve sucesso com a reserva ABERTA, da Stone, desta
  loja, com o segredo deste aparelho, e grava a operação nativa na mesma transação. Reserva liberada ou consumida
  (TF007), inexistente (TF005), outra operação (TF006), segredo errado (TF004), aparelho sem o segredo local, resposta
  que não traz `claim_status: open` com a mesma chave e a mesma operação, ou servidor sem resposta (duas tentativas):
  a cobrança é recusada no aparelho e NADA é enviado à Stone. Ordem das travas igual à da liberação (conta, reserva):
  a liberação concorrente ou vem antes (início recusado) ou vem depois (encontra a operação e retém o valor).
  Aparelho sem nuvem (modo local) não passa por isso.
- Em toda saída de trava com pendência nativa: (1) encerra no livro e confirma por `status()`; (2) relata
  `seen = settled = N`; (3) pede a liberação da reserva; (4) relê o livro: igual, tira a trava e avisa que o valor
  ficou retido; mudou, relata a versão nova e a trava vira estorno obrigatório. Falha em (2) ou (3): nada sai do
  servidor e a trava continua.
- Quando é o gerente quem libera a reserva pela trava (PIN e motivo "conferi no extrato: não foi cobrado"), o mesmo
  atestado libera o valor retido na sequência, salvo se o livro mudou nesse meio tempo.

## Estorno ligado à versão (P0-75-40)

`tchefood_authorize_stone_refund(chave, funcionário, PIN, motivo, dados, native_id, rev)` é o estorno das cobranças
da Stone nativa. Ele chama a função geral (`tchefood_authorize_claim_refunded`, que não mudou e continua valendo para
PagBank, Mercado Pago e Stone Connect: um `CLAIM_RELEASED_REFUNDED` por reserva) e grava UM `STONE_REFUND_ATTESTED`
por (reserva, operação nativa, versão). O servidor só aceita o encerramento da versão N depois da liberação se existir
atestado dessa operação com `rev >= N`:

- atestado da versão 3 não encerra a versão 5: `TF007 refund_required rev=5`, e o valor continua retido;
- pedir o atestado de uma versão mais antiga do que o servidor já conhece: `TF007 stale_revision`;
- reenvio para a mesma versão: devolve o mesmo registro, nada novo é gravado;
- `anon`/`authenticated` não inserem esses dois tipos de registro direto em `audit_logs` (gatilho).

## Invariantes financeiras

1. Saldo reservado da conta = reservas abertas + cobranças da Point + reservas liberadas da Stone nativa com
   `retained`. É a soma de `tchefood_payment_claims_reserved_cents`, usada por toda reserva nova, cobrança e
   pagamento: o aparelho B recebe TF003 enquanto qualquer parcela existir.
2. Reserva com retorno pendente relatado (`seen_rev > settled_rev`) não é liberada por ninguém, nem pelo gerente em
   outro aparelho (TF014, gatilho em `payment_claims`): só o aparelho que tem o livro resolve aquela versão.
3. Liberação de reserva com operação nativa conhecida nunca devolve o saldo. A retenção só acaba por estorno atestado
   para a versão ou por liberação manual de risco; nunca pelo relógio, nunca por relato do aparelho.
4. A liberação de risco exige PIN de gerente conferido no servidor (com o bloqueio por tentativas de sempre), motivo,
   nenhum retorno pendente e a versão que o servidor conhece (`stale_revision` se o gerente olhou uma versão antiga).
5. Tudo é por loja (`tchefood_tenant()`): reserva de outra loja é "não encontrada" (TF005).

## Alternativas operacionais (decisão do dono)

A Stone não dá a confirmação definitiva por este caminho, então alguém decide quando o valor volta ao saldo:

| Alternativa | Como fica na loja | Risco que sobra |
| --- | --- | --- |
| **A. Só o gerente libera, com PIN** (implementada nesta rodada) | toda cobrança Stone que não virou pagamento, inclusive cartão recusado, segura o valor até o gerente conferir o extrato e liberar | retorno tardio depois de o gerente liberar e de outro pagamento ocupar o saldo: detectado, não coberto, pede estorno |
| B. Recusa clara libera sozinha | cartão recusado com resposta clara da maquininha não pede PIN; só o caso duvidoso espera o gerente | aprovação contraditória depois de uma recusa clara fica sem cobertura se outro aparelho cobrar antes |
| C. Prazo de 5 minutos | como na rodada 13 | o que a auditoria reprovou: o tempo não prova nada |

O dono escolheu a alternativa A em 30/11/2026 (cartão de decisão da rodada 14).

## Recuperação

- Resposta do servidor perdida: todo passo é idempotente. Relato repetido não muda nada; liberação repetida devolve
  a reserva já liberada; estorno e liberação de risco repetidos devolvem o mesmo registro.
- Conexão perdida antes de qualquer confirmação: o valor continua retido no servidor pelo tempo que for. Nenhum
  aparelho cobra aquele saldo até o estorno atestado ou a liberação de risco.
- App fechado depois da liberação: nada muda no servidor (o valor segue retido). Ao reabrir, a trava ainda está
  no aparelho, com o segredo da reserva e o que já foi relatado (campo `central` da trava: a liberação apaga o registro
  local da reserva, e o relato do retorno tardio ainda precisa do segredo); o livro é relido e o que falta é reenviado.
- Aparelho A quebrado ou perdido com o valor retido e SEM retorno pendente: o gerente libera em qualquer aparelho da
  loja (o painel "valor retido" aparece em toda tela de cobrança da conta; não precisa do segredo da reserva).
- Retorno tardio DEPOIS de a trava ter saído: na saída, o segredo da reserva e o que já foi relatado ficam guardados
  fora da trava, por chave do pagamento (os 500 mais novos). A recuperação do livro recria a trava com a mesma chave,
  o que estava guardado volta para ela, e o relato da versão nova segue como no item abaixo.
  Se o aparelho não consegue gravar (armazenamento cheio), a trava não sai: ela continua gravada com o segredo.
- Retorno tardio com o aparelho sem conexão: a trava mostra a versão nova e `syncStoneCentral()` a relata quando a
  conexão volta (roda junto da recuperação do livro, ao abrir o app e a cada 30 s, e depois de cada saída de trava).
- Estorno do retorno tardio: o servidor registra o estorno da operação e da versão conferida (PIN do gerente), o livro
  encerra a versão, o servidor fica sabendo e só então a trava sai. Falhou no meio: a trava fica e a repetição refaz
  tudo sem gravar nada de novo. Chegou outra versão no meio: o servidor recusa e o gerente confere de novo.
- Banco que já rodou a rodada 13: a migração é a mesma (reexecutável) e converte as linhas com prazo de proteção em
  valor retido antes de remover a coluna.
- Aparelho A some com a reserva ainda ABERTA: o saldo continua reservado; o gerente libera pelo caminho de sempre
  (prazo vencido + PIN), salvo se A já relatou retorno pendente (TF014).

## Limites que este protocolo não fecha

- Não há confirmação definitiva da Stone neste caminho. Depois de o gerente liberar o valor retido, um retorno tardio
  ainda pode chegar; se outro pagamento já ocupou o saldo, fica gravado como NÃO coberto e a tela exige o estorno.
  Não há chamada à Stone que cancele uma cobrança feita pelo DeepLink: isso se detecta e compensa, não se previne.
- O servidor só sabe de um retorno da Stone quando o aparelho A conta (o retorno fica no livro dele). Com A desligado
  ou sem conexão, o valor continua retido; se o gerente liberar o risco em outro aparelho sem olhar o extrato, cai no
  item acima.
- Custo operacional da alternativa A: cada cartão recusado na Stone nativa deixa o valor retido, e a nova tentativa
  na mesma conta só passa depois do PIN do gerente.
- Autorização de início sem resposta: a cobrança não é enviada. Se o servidor gravou a operação e as duas respostas
  se perderam, a reserva é liberada com o valor retido mesmo sem nada ter ido à Stone; o gerente libera.
- Entre a autorização de início e a abertura da maquininha a reserva pode ser liberada (pelo gerente em outro
  aparelho, com o prazo vencido): a maquininha abre, e o valor já está retido no servidor, sem prazo. É o caso
  "liberada com operação conhecida" das transições, não uma cobrança sem proteção.
- Validade da autorização de início (rodada 16, P0-75-38 residual). A resposta positiva pode chegar atrasada ao
  aparelho. Três peças, sem mexer na retenção sem prazo:
  1. Aparelho: a autorização vale 20 s, contados do ENVIO do pedido respondido (vale o maior tempo entre o relógio de
     parede e o monotônico, então suspensão, relógio atrasado ou quebrado só encurtam), e é conferida de novo no
     instante de chamar `bridge.pay`. Vencida: recusa sem cobrança, nada vai à Stone.
  2. Servidor: cada autorização dada grava `start_authorized_at`; por 60 s a partir dela nem a liberação manual de
     risco nem o estorno atestado tiram a retenção (TF007, `start_in_transit`, antes do PIN: não gasta tentativa
     nem grava registro). O pedido sai do aparelho antes de o servidor autorizar, então o prazo do aparelho termina
     antes do prazo do servidor: quando o gerente consegue liberar, aquela autorização já não abre a maquininha.
  3. Passado 1 minuto o gerente libera como antes; a nova tentativa do aparelho A encontra a reserva liberada
     (`claim_released`) e é recusada. O valor continua retido sem prazo; 60 s é só a janela em que a autorização
     ainda pode ser usada, não um prazo da retenção.
  Cobrança já enviada que retorna depois da liberação de risco segue sendo o retorno tardio da decisão do dono.
  Relógio dos dois lados é de duração: o servidor usa o próprio relógio; o aparelho não depende da hora do servidor.
  Limite: um aparelho com a chamada a `bridge.pay` já feita e o app de pagamento da Stone aberto não é interrompido
  (a validade vale até o despacho); se o app for suspenso entre a conferência e o despacho (código síncrono), não há
  janela, porque nada é aguardado ali.
- Aparelho que não tem o segredo da reserva (armazenamento apagado, ou reserva feita em outro aparelho) não consegue
  relatar versões novas. O valor retido continua retido e a liberação de risco não depende do segredo.
- O segredo de uma reserva terminada fica guardado no aparelho para relatar um retorno contraditório (os 500 mais
  novos). A gravação é por melhor esforço: com o armazenamento cheio ele vale só até o app fechar. Sem o segredo o
  retorno novo não é relatado, e o que protege o saldo é a retenção, que não depende dele.
- Recusa da Stone já registrada no aparelho e aprovação contraditória depois: a chave do pagamento já tem a recusa, então
  o registro pelo comprovante não está disponível (recusado antes de mexer no livro). O caminho é estornar na maquininha
  e confirmar o estorno. Decisão do dono em 30/11/2026: fica assim.
- Aparelho A quebrado ou perdido DEPOIS de relatar um retorno pendente: ninguém libera aquela reserva nem o valor pelo
  app (TF014), e o valor fica reservado na conta até o suporte resolver no banco. É a consequência de "não liberar o
  saldo com a situação financeira incerta".
- Não foi testado em maquininha física (homologação pendente), nem com o armazenamento do aparelho cheio durante o
  relato do início.

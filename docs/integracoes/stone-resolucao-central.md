# Stone nativa: resolução central da cobrança incerta (PR #75, rodada 13)

Escrito ANTES da implementação, a pedido da auditoria (P0-75-38); os nomes foram acertados depois dela. Banco:
`db/schema_stone_retorno.sql` (cópia em `supabase/migrations/20261130090000_stone_retorno_central.sql`). App:
`src/lib/payments/stoneCentral.ts`. Testes: `db/tests/stoneRetorno.pg.test.ts` (banco real),
`src/__tests__/e2eFlows.pg.test.tsx` (dois aparelhos, banco real), `src/__tests__/stoneCentral.test.ts` e
`src/__tests__/stoneHoldButton.test.tsx` (app).

## O problema

O retorno da Stone (DeepLink) chega só ao aparelho que cobrou e fica no livro nativo dele. Até a rodada 12 o servidor
não sabia de nada disso: a reserva (`payment_claims`) saía numa chamada, e um retorno que chegasse naquele instante
ficava protegido só pela trava local do aparelho A. O aparelho B via o saldo livre e podia cobrar de novo.

## O que o servidor passa a guardar

Uma linha por reserva em `stone_claim_native`, escrita só por `tchefood_report_stone_native` (o aparelho prova que é o
dono da reserva com o segredo de liberação dela, o mesmo de `tchefood_release_payment_claim`):

| Campo | Significado |
| --- | --- |
| `native_id` | identificador da operação no livro nativo (não muda depois de gravado) |
| `seen_rev` | maior versão PENDENTE do livro que o aparelho já viu para esta cobrança |
| `settled_rev` | maior versão que o aparelho ENCERROU no livro, com a confirmação de `status()` |
| `protect_until` | a reserva foi liberada e o saldo continua protegido até aqui, ou até o aparelho confirmar |
| `after_release` / `covered` | chegou retorno depois da liberação; `covered` = o valor voltou a ficar reservado |

`seen_rev` e `settled_rev` só sobem (reenvio é inofensivo). Há retorno sem resolução quando `seen_rev > settled_rev`.

## Transições

```
reserva aberta ──relato(seen=N)──────────────► aberta, retorno N pendente   (ninguém libera: TF014)
aberta, N pendente ──encerra no livro + relato(settled=N)──► aberta, N resolvido
aberta, N resolvido ──liberação (segredo ou gerente)──► liberada, PROTEGIDA (protect_until = agora + 5 min)
liberada, protegida ──relato(confirm) com o livro igual──► liberada, saldo livre
liberada, protegida ──relato(seen=N+2)──► liberada, retorno N+2 pendente, COBERTO (saldo segue reservado)
liberada, saldo livre ──relato(seen=N+2)──► coberto se o saldo ainda está livre; senão NÃO coberto (ver limites)
liberada, N+2 pendente ──estorno com PIN (CLAIM_RELEASED_REFUNDED) + relato(settled=N+2)──► saldo livre
aberta ──pagamento registrado com a chave──► consumida (o retorno é o próprio pagamento)
```

Ordem no aparelho A, em toda saída de trava com pendência nativa: (1) encerra no livro e confirma por `status()`;
(2) relata `seen = settled = N`; (3) pede a liberação; (4) relê o livro: igual, confirma e tira a trava; mudou, relata
a versão nova e a trava vira estorno obrigatório. Falha em (2) ou (3): nada sai do servidor e a trava continua.

## Invariantes financeiras

1. Saldo reservado da conta = reservas abertas + cobranças da Point + reservas liberadas com `protect_until` no
   futuro + reservas liberadas com retorno pendente coberto. É a soma de `tchefood_payment_claims_reserved_cents`,
   usada por toda reserva nova, cobrança e pagamento: o aparelho B recebe TF003 enquanto qualquer parcela existir.
2. Reserva com retorno pendente relatado (`seen_rev > settled_rev`) não é liberada por ninguém, nem pelo gerente em
   outro aparelho (TF014, gatilho em `payment_claims`): só o aparelho que tem o livro resolve aquela versão.
3. Liberação de reserva com resolução nativa relatada nunca devolve o saldo na mesma transação: ele fica protegido
   até a confirmação do aparelho (com o livro relido) ou o fim do prazo.
4. Depois da liberação, retorno pendente coberto só deixa de reservar com o estorno atestado pelo gerente no
   servidor (`CLAIM_RELEASED_REFUNDED` desta reserva) e o encerramento daquela versão.
5. Tudo é por loja (`tchefood_tenant()`): reserva de outra loja é "não encontrada" (TF005).

## Recuperação

- Resposta do servidor perdida: todo passo é idempotente. Relato repetido não muda nada; liberação repetida devolve
  a reserva já liberada; a proteção não é renovada nem encurtada por reenvio.
- App fechado entre a liberação e a confirmação: o saldo fica protegido até 5 minutos. Ao reabrir, a trava ainda está
  no aparelho, com o segredo da reserva e o que já foi relatado (campo `central` da trava: a liberação apaga o registro
  local da reserva, e o relato do retorno tardio ainda precisa do segredo); o livro é relido e o que falta é reenviado.
- Retorno tardio DEPOIS de a trava ter saído: na saída, o segredo da reserva e o que já foi relatado ficam guardados
  fora da trava, por chave do pagamento (os 500 mais novos). A recuperação do livro recria a trava com a mesma chave,
  o que estava guardado volta para ela, e o relato da versão nova segue como no item abaixo.
  Se o aparelho não consegue gravar (armazenamento cheio), a trava não sai: ela continua gravada com o segredo.
- Retorno tardio com o aparelho sem conexão: a trava mostra a versão nova e `syncStoneCentral()` a relata quando a
  conexão volta (roda junto da recuperação do livro, ao abrir o app e a cada 30 s, e depois de cada saída de trava).
- Estorno do retorno tardio: o servidor registra o estorno (PIN do gerente), o livro encerra a versão, o servidor fica
  sabendo e só então a trava sai. Falhou no meio: a trava fica e a repetição refaz tudo sem gravar nada de novo.
- Aparelho A some com a reserva ainda ABERTA: o saldo continua reservado; o gerente libera pelo caminho de sempre
  (prazo vencido + PIN), salvo se A já relatou retorno pendente (TF014).

## Limites que este protocolo não fecha

- O servidor só sabe de um retorno da Stone quando o aparelho A conta. Se a reserva já foi liberada e confirmada, o
  prazo de proteção acabou, A está sem conexão (ou desligado) quando o retorno chega e B cobra o saldo nesse meio
  tempo, o relato chega tarde: fica gravado como NÃO coberto e a tela de A exige o estorno. Não há chamada à Stone
  que cancele uma cobrança feita pelo DeepLink, então isso não se previne no servidor; só se detecta e compensa.
- Aparelho que não tem o segredo da reserva (armazenamento apagado, ou reserva feita em outro aparelho) não consegue
  relatar: aquela cobrança fica como na rodada 12 (proteção local).
- Só a saída de TRAVA passa pelo protocolo inteiro. A recusa comum da maquininha (sem trava: a Stone respondeu "negado" e o
  app liberou a reserva na hora) continua liberando numa chamada, sem prazo de proteção. Um retorno contraditório depois
  disso vira trava pela recuperação do livro e É relatado (o segredo da reserva terminada fica guardado no aparelho, os
  500 mais novos): o valor volta a ficar reservado se o saldo ainda está livre; se outro aparelho já cobrou nesse meio
  tempo, fica gravado como NÃO coberto (o primeiro limite desta lista). A gravação desse segredo é por melhor esforço:
  com o armazenamento cheio ele vale só até o app fechar.
- Recusa da Stone já registrada no aparelho e aprovação contraditória depois: a chave do pagamento já tem a recusa, então
  o registro pelo comprovante não está disponível (recusado antes de mexer no livro). O caminho é estornar na maquininha
  e confirmar o estorno. Registrar por cima da recusa pediria chave nova e troca da reserva; decisão do dono.
- Aparelho A quebrado ou perdido DEPOIS de relatar um retorno pendente: ninguém mais libera aquela reserva pelo app
  (TF014), e o valor fica reservado na conta até o suporte resolver no banco. É a consequência de "não liberar o saldo
  com a situação financeira incerta"; uma liberação de emergência pelo gerente reabriria a janela.
- A confirmação ("reli o livro") é enviada depois de a trava sair, com três tentativas. Se nenhuma chegar, o saldo
  daquela cobrança fica protegido até o prazo do servidor acabar (5 minutos), também para o próprio aparelho A.
- Segundo retorno depois de um estorno já atestado: o servidor aceita o encerramento com o mesmo registro de estorno.

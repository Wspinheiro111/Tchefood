# idbStorage: invariantes das cópias de emergência (PR #54, rodada 30)

Arquivo: `src/lib/idbStorage.ts`. Testes: `src/__tests__/gptR18Persist.test.tsx`.

## Modelo (simplificado na r27)

A. **Um único escritor por aparelho.** Só a instância que obtém o lock exclusivo `navigator.locks` (`tchefood-idb-writer`)
   grava, recupera ou apaga. Outra aba/instância do app no mesmo aparelho só **lê** (devolve o mais novo que vê, sem mudar
   nada); `setItem` **lança** `StorageNotWritableError` (o `awaitPersisted` devolve false e a operação que depende da
   persistência não sai) e `StorageGuard` cobre a tela inteira (alertdialog, só o botão Recarregar) enquanto o estado não
   puder ser gravado. **Rejeição do pedido do lock não autoriza escrita** (só quem obteve o lock grava). Sem
   `navigator.locks` (contexto sem a API), a instância é a escritora: no APK (Chromium 69+, contexto seguro) o Web Locks
   existe e há uma WebView por aparelho; se faltasse, vale só a regra de conflito/leitura estável das rodadas anteriores. Isso fecha a classe de concorrência entre escritores do app novo; sobram
   só o texto que uma **versão anterior** do app deixa (foreign) e a chave antiga `<nome>::copia`.
B. **Nenhum conteúdo é apagado sem estar provado incluído no estado que fica, ou guardado em `::conflito`.** Único caminho
   de exclusão: `retire`. Sai sem registro só a cópia de mesmo conteúdo do estado que vale ou de gravação **anterior do mesmo
   escritor** (mesmo id, número menor ou igual: o estado de um escritor só avança). Qualquer outra de conteúdo diferente é
   guardada em `<nome>::conflito::…` antes e só é apagada se a guarda deu certo. Confere o texto lido antes de apagar.
   **A chave antiga `<nome>::copia` nunca é apagada** (mutável por versões anteriores; só preservada e lida como candidata).
   Não há mais lista `absorbs` nem fecho transitivo.
C. **`select` (getItem) só conclui numa seleção estável**: depois de qualquer espera (recuperação com sucesso ou erro)
   confere se mudou cópia **ou o próprio IndexedDB** e escolhe de novo (até 6 vezes). Esgotadas as tentativas, ou com o
   IndexedDB ilegível depois de uma recuperação recusada, o resultado é **provisório**: devolve o mais novo visto (nunca
   null), não apaga nada e **toda gravação é recusada** até uma nova seleção estável devolver exatamente o que foi hidratado
   (se devolver outra coisa, o estado continua marcado provisório, **mesmo que outra leitura estável, como a conferência
   do `awaitPersisted`, devolva o estado certo**: toda gravação e `removeItem` seguintes lançam, a tela fica bloqueada e só
   reabrir o app hidrata o estado certo).

## Todo caminho que apaga, sobrescreve ou ignora uma cópia

| Caminho | O que faz | Por que não se perde conteúdo | Teste |
|---|---|---|---|
| Instância sem o lock (ou pedido do lock rejeitado) | `getItem` só lê; `setItem` lança; `removeItem` não faz nada; tela bloqueada | não muda disco nem cópias; nada aparenta gravado | r26 segunda instância, **r27 P1-01, P1-02** |
| `setItem`, IndexedDB bom (`writeDb`) | `retire` das cópias lidas | mesmo escritor anterior: sem registro; outras: conflito; chave antiga: fica | r24 P2-02/P2-03, r26 P3-01 |
| `setItem` com seleção provisória | lança (a menos que a seleção estável devolva o hidratado); se devolver outra coisa, segue provisório | provisório nunca vira definitivo; tela bloqueada | r26 P2-02, **r27 P1-02** |
| `setItem`, IndexedDB recusando | grava chave nova `{seq,id,v,base}` (com `blind: true` se a sessão ainda não leu o IndexedDB); `retire` das lidas | chave por gravação; tamanho constante, sem histórico | r23 vizinho, r24 P2-03, **r26 P2-04** |
| `setItem`, as duas recusando | guarda na memória (com `base`) | memória só desta instância; cópias ficam | falha total devolve false |
| `select` escolhe o IndexedDB | `retire` das cópias lidas | conflito para as de conteúdo diferente | r24 P2-03, r25 P2-01 |
| `select`: texto de versão anterior vence (foreign) | `retire` com vencedor sem escritor | a feita em cima dele ganha; as outras vão para conflito | r21 P2-01, r25 P2-01 |
| `select` escolhe uma cópia (`healFromCopy`) | grava no IndexedDB só se `k`/`k::seq` não mudaram; texto bifurcado do IndexedDB vai para conflito antes; depois `retire` | se mudou, relê; cópia que chegou no meio, relê | r21 P2-02, r24 P2-01, r25 P2-04 |
| `select`, recuperação **recusada** | relê o IndexedDB: mudou texto/número ou cópia → escolhe de novo; igual → devolve sem apagar; ilegível → provisório | atualização concorrente do IndexedDB não é sobrescrita | r25 P2-03, **r26 P2-03** |
| `select`, leitura do IndexedDB recusada (`snap` nulo) | escolhe entre cópias e memória; não apaga; a chave entra em `unread`. Sem nenhuma cópia: lança `StorageUnreadableError` (nunca devolve "vazio" sozinho) | empate com conteúdo diferente: o de id maior vale, o outro vai para conflito na próxima gravação boa | r25 P2-02, **#92 r1 P0-01** |
| `select`, IndexedDB lido e vazio, sem cópias, com a marca `::gravado` | lança `StorageUnreadableError('missing')` | a pessoa decide na tela; nada é gravado | **#92 r1 P1-01** |
| `setItem`/`removeItem` numa chave de `unread` (`mayTouchDb`) | lê o IndexedDB antes: ilegível → só a cópia; lido e igual ao da memória → grava; lido e diferente → provisório, lança | o texto que não foi lido nunca é coberto | **#92 r1 P0-02** |
| `select`, 6 seleções instáveis | devolve o mais novo visto, provisório | nada apagado; gravação recusada | r25 P2-04, **r26 P2-02** |
| Chave antiga `::copia` trocada por outra instância | nunca removida por `retire` | conteúdo novo continua lá e é candidato | **r26 P2-01a/b** |
| Hidratação do Zustand + gravação automática | grava o estado hidratado só se a seleção foi estável | ver provisório | r24 P2-01 e r25 P2-03 com a store real |
| `removeItem` (só escritor) | primeiro a transação de exclusão no IndexedDB termina; só então saem a memória, as cópias, os conflitos e a marca `::gravado`. IndexedDB que não lê ou não apaga: lança `StorageNotWritableError` e nada muda, nem no disco nem na sessão | decisão explícita de limpar a loja, que acontece inteira ou não acontece: a cópia pode ser o único lugar com as vendas mais novas. Se o IndexedDB apagou e o localStorage recusou a limpeza, o que ficou lá continua (não perde nada, mas pode voltar a abrir) e não há erro: tratar isso antes de criar um chamador de produção | **#92 r1 P2-01, r2 P0** |

## O que foi antecipado para o piloto (rodada 29)

| Situação | Tratamento |
|---|---|
| Leitura estável qualquer durante o provisório liberava a gravação do estado velho | provisório é pegajoso (`settleProvisional`); teste |
| `removeItem` na instância sem lock, no provisório ou sem a exclusão confirmada | lança; o `clearStorage` do persist não espera nem devolve o erro, então `idbPersistStorage` só o registra no console. Nenhuma tela chama `clearStorage`; quem precisar de confirmação chama `idbStorage.removeItem` e espera |
| `awaitPersisted` com a instância bloqueada | devolve false de antemão e depois de gravar |
| Rodadas em segundo plano (envio da fila, reservas, acertos) na instância bloqueada | `startRound` (porta de `syncOnce`, do laço e do `ensure` de cobrança), as etapas seguintes da rodada (reembolsos, NFC-e), `superviseSettledClaims`, `retryPendingClaimReleases` e `recoverRejectedPayment`/`resendRejected` não rodam enquanto o status não for ok. Rodada JÁ em andamento: o status só muda na hidratação (início) ou na releitura do `setItem`; a rodada para na próxima etapa e o que ela já enviou à nuvem é idempotente pelos ids do outbox |
| Foco/teclado/leitor de código atrás da tela cheia | `StorageGuard` põe `inert` no `#root` e renderiza o diálogo por portal em `document.body` (fora do subtree inerte, para o botão Recarregar continuar clicável e acessível; Codex, r29) |
| A escritora fecha com a segunda aba aberta | a segunda entra na fila do lock e, ao receber, recarrega sozinha para assumir; o fato "lock concedido" é guardado, então quem se inscreve DEPOIS (o `StorageGuard` monta depois) é avisado na hora (GPT r29, P2-01) |
| Lock demora a soltar ao recarregar (> 4 x 200 ms) | a instância entra só leitura, mas a fila do lock a recarrega assim que ele soltar |
| Página restaurada do bfcache (lock solto ao congelar) | `pageshow` com `persisted` recarrega |
| APK suspenso/morto | a WebView solta o lock ao morrer; a abertura seguinte pede o lock de novo e hidrata do disco |
| Armazenamento cheio (IndexedDB e localStorage recusam) | estado só em memória, `storedOnlyInMemory`, `awaitPersisted` false e, em loja de verdade, a faixa `MemoryOnlyBanner` (login, totem e telas da equipe), que tenta gravar de novo a cada 15 s |
| Sem `navigator.locks` na WebView | instância escritora sem exclusão; vale a regra das rodadas anteriores. Confirmar no aparelho do piloto |

## Verificação em navegador real

`scripts/e2e-storage-guard.mjs` (Chromium via Playwright, `vite preview`, duas abas do mesmo contexto, Web Locks e IndexedDB reais): a segunda aba mostra o bloqueio; `#root` fica inerte; o diálogo fica fora do `#root`; nenhum botão de `#root` recebe foco; Recarregar é focável por Tab e clicável; o centro da tela pertence ao diálogo; com a escritora fechada a segunda aba recarrega sozinha e assume. Passa no código novo; no build do d1835c0 falha no clique de Recarregar (o bug do P1-01). Não coberto: estado `blocked` em navegador real, suspensão/retomada e morte abrupta da WebView do APK (só no aparelho).

## Limitações conhecidas

- Sem `navigator.locks` não há exclusão entre instâncias; vale então a regra de conflito/leitura estável das rodadas anteriores
  (chaves por gravação, exclusão pela chave exata, conferência do texto lido).
- Se a instância escritora morre, outra só vira escritora ao recarregar (o lock é solto ao fechar a página; há 4 tentativas
  de 200 ms ao abrir).
- A tela bloqueada cobre todas as telas (App); o fluxo do totem e do login também ficam atrás dela.
- Os testes usam IndexedDB e localStorage simulados no mesmo processo.

## Rodada 31: cobertura dos gates e navegador real

- `src/__tests__/storageGates.test.ts`: `ensureOrderSynced` (único caminho que chega a `startRound` sem passar por `syncOnce`),
  `superviseSettledClaims` e `retryPendingClaimReleases`, cada um com readonly e blocked, mais o controle com o armazenamento ok.
  Conferido removendo cada gate: o teste correspondente falha (useCloudSync.ts:479, claimSupervisor.ts:135, paymentClaim.ts:377 e
  a verificação entre as etapas da rodada, useCloudSync.ts:511).
- Rodada já em andamento quando o status muda (envio no ar): a rodada para antes dos estornos e da NFC-e; o que já foi enviado é
  idempotente pelo id do evento (teste "rodada já em andamento").
- `scripts/e2e-storage-guard.mjs` (Chromium real) agora prova a assunção da escrita: entra com o PIN, espera o texto no
  IndexedDB, recarrega e confere que o texto lido é idêntico; e reproduz `blocked` em navegador real fazendo cada leitura do
  estado principal trazer uma cópia nova (seleção nunca estável): mensagem, `#root` inerte, diálogo fora do `#root`, Recarregar por teclado.
- Não coberto: morte abrupta/suspensão da WebView do APK (só no aparelho), IndexedDB ilegível por falha real do disco. Observação:
  com o IndexedDB ilegível de forma permanente, a seleção seguinte devolve o mesmo valor pelas cópias e encerra o provisório
  (as gravações seguem só nas cópias); é o comportamento desenhado, não foi alterado.

## Rodada 33: ciclo de vida de `payment_items` (SQL, não é IndexedDB)

Nenhuma mudança em IndexedDB. Regras (ver o comentário da seção 6 de `db/schema_contas_aparelhos.sql`):

1. Nenhuma atualização de aparelho desmarca item pago (gatilho sem exceção).
2. A única desmarcação é do servidor, no estorno verificado da Point, só na transição APROVADO→ESTORNADO, só para itens ligados ao
   pagamento estornado e não cobertos por outro pagamento aprovado. Repetir o estorno não desmarca de novo.
3. `payment_items` só é gravada na criação do pagamento; reenvios (maior, menor, vazio, depois de estornado, concorrentes) não mudam vínculos.
4. Pagamento sem vínculo (dinheiro sem lista, acerto de entregador, antigo) nunca desmarca item.

Limites conhecidos: um aparelho que mente na lista na CRIAÇÃO só consegue ligar item da própria conta ao pagamento dele (e esse item só
desmarca se aquele pagamento for estornado pelo Mercado Pago); a sinalização `tchefood.refund_unpay` só é gravada por funções do servidor
(PostgREST não expõe `set_config`). Ordem de aplicação: a migração de contas vai depois das de pagamento.

## Rodada 34: quem decide o desmarcar e o vínculo é a transição do miolo (SQL, não é IndexedDB)

Nenhuma mudança em IndexedDB. As regras 1 a 4 da rodada 33 continuam; muda como os wrappers sabem o que aconteceu:

5. Os wrappers `tchefood_register_payment` e `tchefood_refund_point_payment` não pegam trava nenhuma e não leem `payments` antes do
   miolo. O gatilho `trg_payments_transition_note` anota, em variável local da transação, o pagamento que ESTA transação inseriu e o que
   ela passou de APROVADO para ESTORNADO; o wrapper lê só essa anotação, depois do miolo.
6. Ordem única de travas dos caminhos financeiros: ver `docs/travas-financeiras.md` (antes/depois da r33, e a inversão pré-existente
   item → conta, que fica registrada para outro PR).

## Auditoria geral de 22/12/2026: abrir com falha não cobre a loja

Testes: `src/__tests__/naoPerderVendas.test.tsx`.

- **Hidratação que falha** (texto cortado, migração que lança, IndexedDB ilegível): o callback do persist chama
  `markLoadFailed(chave, erro)`. `hydrated` continua false, o status vira `failed`, `idbPersistStorage` não grava nem apaga a
  chave até recarregar e o `StorageGuard` mostra o aviso com o motivo técnico para o suporte. Antes o app abria com a
  demonstração em memória e a primeira gravação cobria a loja.
- **Não conseguir ler nunca prova que o aparelho é novo** (GPT, rodada 1 do PR #92). Sem nenhum texto para abrir, só é
  aparelho novo quando o IndexedDB foi lido, está vazio e a marca `<nome>::gravado` do localStorage não existe. A marca é posta
  pela escritora ao ler ou gravar e sai no `removeItem`, depois de confirmada a exclusão. Nos outros casos a abertura falha com um
  motivo, e a tela depende dele:

  | IndexedDB | marca | motivo | tela |
  |---|---|---|---|
  | lido, vazio | não existe | (aparelho novo) | abre |
  | lido, vazio | existe | `missing` | avisa que os dados sumiram; Recarregar, ou começar sem eles em dois toques |
  | lido, vazio | localStorage não lê | `unknown` | avisa que não sabe; Recarregar, ou "é o primeiro uso" em dois toques |
  | não lido | não existe, ou localStorage não lê | `unknown` | idem |
  | não lido | existe | `unreadable` | só Recarregar |
  | lido, mas o texto não abre | qualquer | `corrupt` | só Recarregar |

- **Começar do zero é decisão da pessoa** (`openAsNewDevice` → `confirmNewDevice`): nunca sozinho, não apaga nada e não libera a
  escrita. Se os dados voltarem a ser lidos nessa hora, é a loja que abre. A confirmação vale para uma chave e para uma
  abertura: a seguinte a consome, dê certo ou não, e a próxima falha pergunta de novo (GPT, rodada 2 do PR #92).
- **Sessão aberta sem ler o IndexedDB** (`unread`: por uma cópia, ou do zero confirmado). Enquanto ele não é lido, as gravações
  vão só para a cópia, com a `base` da cópia de origem e `blind: true`. Antes da primeira gravação ou exclusão nele, `mayTouchDb`
  lê e compara com a memória; se for outro texto, a sessão fica provisória (tela bloqueada) e a próxima abertura mostra o do IndexedDB.
- **Cópia feita às cegas não vence pelo número** (`pick`): com `blind`, ou `base` null das versões anteriores, ela só vale mais do
  que o IndexedDB se a `base` for o texto que está lá agora. A que perde vai para `::conflito`. As versões anteriores não
  conhecem `blind` e decidem pelo número; por isso a cópia `blind` sem `base` é numerada a partir do que a sessão abriu (1, 2, 3
  quando abriu do zero), e não pela hora: voltando de versão, a loja do IndexedDB também ganha.
- **Abertura do IndexedDB recusada não fica guardada**: a operação seguinte tenta abrir de novo, com a conferência acima.
- **Antes da primeira abertura nada é gravado** (`openedKeys`): uma mudança de estado nessa janela levaria a demonstração ao disco.
- **Metas/taxas do dono e cardápio AR** (`idbSettingsStorage`) falham cada um por si (GPT, rodada 2 do PR #92). Não ler, ler um
  texto que não abre ou abrir um que não era o mais novo trava só aquele ajuste (`settingsFailure`) e não muda o
  `getStorageStatus`, que é da operação: vender, receber, fechar o caixa e enviar a fila seguem. O ajuste travado não é gravado, as
  ações que o mudam são recusadas (`SETTINGS_LOCKED`) e o `SettingsGate` põe o aviso no lugar das telas que fazem conta com ele
  (Taxas e recebíveis, Fechamento anual, "quanto sobra", metas, campanha de retorno, cadastro AR), com "Tentar de novo". Começar do
  zero, em dois toques, só com os motivos `unknown` e `missing`.
- **Ajuste auxiliar ainda abrindo** (motivo `loading`; GPT, rodada 3 do PR #92). Do início da hidratação (`onRehydrateStorage` →
  `settingsRehydration`) até o estado lido ser migrado e aplicado, inclusive no "Tentar de novo", as telas mostram "Abrindo…" e as
  ações são recusadas (`SETTINGS_LOADING`): a memória ainda tem o padrão, e a mudança seria trocada pelo que estava salvo. Com duas
  aberturas ao mesmo tempo, só a última a terminar libera. O store de um ajuste novo precisa usar `idbSettingsStorage`,
  `settingsRehydration` e `settingsLocked` nas ações, e o `SettingsGate` nas telas.
- **Sem IndexedDB** (WebView antiga) o localStorage é o armazenamento e segue a mesma regra (`localOnly`).
- **Demonstração embutida em outra página** (iframe em que o navegador nega o localStorage por política, `deniedInFrame`): nada pode
  ser lido nem gravado ali, então ela abre sem a pergunta de aparelho novo, só na memória. Nenhuma loja opera nesse estado: o PIN só
  entra depois de uma gravação confirmada. Se a página também nega o `navigator.locks` (iframe de origem opaca), o que aparece é o
  aviso de "Outra janela está em uso", como antes deste PR.
- Loja de verdade pede `navigator.storage.persist()` ao abrir (o navegador pode negar; é só uma proteção a mais).

Limites: se o sistema apagar o IndexedDB e o localStorage juntos, não há como saber que o aparelho já teve uma loja, e ele abre como
novo. Se a pessoa confirma "primeiro uso" num aparelho que tinha loja, o que ela lançar fica guardado na cópia (depois em
`::conflito`), mas não entra na loja quando ela voltar a abrir; o texto da confirmação diz isso. Não há tela para recuperar o que
está em `::conflito`: é trabalho do suporte, com o texto guardado no aparelho.

# App Android do Tchê Food (APK)

Projeto em `android/`. É uma casca nativa: uma WebView com o Tchê Food e as pontes de hardware.
O sistema é o mesmo do navegador (`npm run build` → `dist/`), então toda tela nova já entra no APK.

## Três APKs

| Variante | Onde instalar | Cobrança | Impressão |
|---|---|---|---|
| `pagbank` (`food.tche.smartpos`) | Moderninha Smart / SmartPOS PagBank | PlugPag dentro da máquina (`window.PlugPagBridge`) | Bobina pelo PlugPag; rede e Bluetooth pelo `SmartPosNative` |
| `stone` (`food.tche.smartpos.stone`) | Maquininha Android da Stone (apps Stone já instalados) | App de pagamento da Stone por DeepLink (`window.StoneBridge`) | Bobina pelo app de impressão da Stone; rede e Bluetooth pelo `SmartPosNative` |
| `tablet` (`food.tche.smartpos.tablet`) | Celular ou tablet Android comum | Pela nuvem: Stone Connect, Mercado Pago Point (ou simulador) | Rede e Bluetooth pelo `SmartPosNative` |

As variantes têm pacotes diferentes e podem ficar instaladas juntas. No iPhone/iPad o caminho é o PWA (instalar pelo navegador), com TEF pela nuvem.

## Pontes

- `SmartPosJsBridge` (main): ESC/POS por rede (porta 9100) e Bluetooth SPP. É exposta como `SmartPosNative`
  através de `ExternalPrinterBridge`, sem `printInternalEscPos`, para a bobina da PagBank ir pelo PlugPag.
- `PlugPagJsBridge` (só `pagbank`): pagamento, última transação aprovada e impressão. Mesmas regras do
  W9 Smart PagBank do Tchê Vendas: uma instância, comandos serializados, `isServiceBusy()` antes, resultado cru
  para o `terminalGuard.ts` decidir. Nada inventa NSU.

- `StoneBridge` (só `stone`): abre o app de pagamento da Stone pelo DeepLink `payment-app://pay` (valor em centavos,
  `credit|debit|pix`, à vista) e devolve o retorno CRU (`code`, `atk`, `itk`, `authorization_code`, `brand`, `amount`,
  `type`...) em `window.onStoneResult`. Quem decide é o `classifyStoneDeepLink` (`terminalGuard.ts`): só `code=0` com
  autorização, serial, NSU, valor, modalidade e à vista iguais ao pedido aprova; só a recusa coerente do autorizador
  (`code=-6`, `success=false`, sem ATK nem autorização) é recusa; o resto, inclusive qualquer contradição, vai para
  revisão manual. Falhas locais em que o app da Stone nem abriu (`TF_APP_NOT_FOUND`, `TF_INVALID_REQUEST`, `TF_BUSY`,
  `TF_STORAGE`, `TF_UNTRUSTED_APP`) viram recusa; `TF_REPEATED_REQUEST` e `TF_OPEN_FAILED` (pode ter aberto) viram
  revisão manual. Imprime pelo `printer-app://print`. Não precisa do SDK da Stone nem do token do PackageCloud (o
  DeepLink usa os apps que a Stone já instala na máquina).
- Quem é o dono de cada retorno: a ponte gera um `order_id` aleatório por cobrança (63 bits), grava a cobrança num
  livro durável (`StoneLedger`, SharedPreferences com `commit()` conferido) ANTES de abrir o app da Stone e só entrega
  o retorno à cobrança cujo `order_id` ele devolve. Retorno sem `order_id`, com um desconhecido ou repetido nunca vai a
  cobrança nenhuma: fica guardado e aparece em `StoneBridge.unresolved()` (no front: `listStoneUnresolved()`), até
  alguém confirmar com `ack(id, rev)` (`ackStoneUnresolved()`). Retorno diferente do já guardado para a mesma cobrança não é descartado: vira estado `conflict` (sobe a `rev`) e a recuperação o transforma em trava de conferência (o livro guarda até 50 retornos distintos, mantendo o primeiro e o mais recente; passando disso conta os descartados em `conflicts_dropped` e o ack definitivo é recusado; retornos idênticos a um já visto são duplicata, mesmo depois da poda). Só vale o ack que a ponte CONFIRMA para a versão exata que a tela recebeu (`true`): item ausente da lista, ponte ausente ou desfecho ainda não gravado no aparelho nunca provam nada. Sem confirmação, depois de a tela já ter um desfecho (checkout e retirada), a reserva NÃO sai: a conta vira trava de conferência `STONE_RESULT_CHANGED`, e a recuperação periódica não disputa a cobrança que a tela está finalizando (60 s). O ack é transacional: se a gravação falha, o estado e a versão anteriores viram a fonte de verdade em memória (o SharedPreferences pode ler o conteúdo novo mesmo com `commit()` falso), a pendência continua visível, marcada como não gravada, e nenhuma cobrança nova abre até uma gravação confirmar. Impressões digitais saturadas (`fingerprints_saturated`): o livro não distingue retransmissão de retorno novo, não afirma retorno distinto e só a resolução do gerente encerra. Retornos além do limite: `resolve(id, rev, nota)` (resolução excepcional, só ao liberar a trava com o PIN do gerente e só da versão do livro que o gerente conferiu quando a conferência COMEÇOU, `ledger_id`/`ledger_rev` capturados pela tela e levados até o fim, mesmo que a recuperação atualize a trava; regra única: nenhuma autorização encerra pendência cuja evidência mudou depois da conferência. A resolução nativa é confirmada ANTES de a trava sair (`clearReviewHold` devolve `false` e a trava fica se a ponte estiver ausente, ilegível, lançar exceção, recusar ou o livro tiver outra versão; só a pendência já inexistente num livro lido libera). Com impressões saturadas, retorno desconhecido não conta como distinto, mas sobe a versão e fica guardado) encerra a pendência sem apagar o histórico; só campos da lista de permissões entram no livro (o número do cartão em qualquer formato, PIN e CVV são descartados). A impressão pelo DeepLink é só "enviada" (`REQUESTED`): não há confirmação de papel. O DeepLink sai por intent explícita para o único app do sistema
  que trata `payment-app://` (ou o pacote fixado em `stone_payment_package`), então outro app não vê nem forja o
  `order_id`. Uma `request_id` que já esteve no livro nunca abre outra cobrança, nem depois de reiniciar o app.
- O resultado só sai de `unresolved()` com `ack`, que o app dá DEPOIS de gravar o pagamento, a recusa ou a trava de
  conferência (`acknowledgeStoneCharge`); receber o retorno na página não basta. A chave da operação financeira
  (`idempotency_key`) e a comanda vão para o livro: a mesma operação reenviada com outro `request_id` também é
  `TF_REPEATED_REQUEST`. Se o disco recusar gravar, a evidência fica na memória, é regravada a cada operação e nenhuma
  cobrança nova abre enquanto isso (`TF_STORAGE`). O livro é UM por processo (recriar a Activity/ponte reaproveita a
  mesma instância e a evidência ainda não gravada); se o PROCESSO morrer com a evidência só na memória, a cobrança
  volta como `lost` no próximo início e o gerente a confere (nunca é liberada sozinha). Uma operação que já existe no
  livro é sempre `TF_REPEATED_REQUEST` (revisão manual), antes de qualquer falha local (`TF_STORAGE`, app não achado):
  essas só valem para cobrança que nunca abriu. O livro guarda PARA SEMPRE o rastro de cada `request_id` e de cada
  `idempotency_key` (política: nunca expira; ~150 bytes por cobrança, ~8 MB por ano a 150 cobranças/dia); só o
  resultado cru das entregues é descartado depois de 500.
- O `ack` é condicional: cada resultado tem uma versão (`rev`) que sobe quando muda; o app confirma a versão que
  conferiu e, se um retorno tardio chegou entre a leitura e o ack, a ponte recusa e a pendência reaparece.
- Ao abrir o app, `recoverStoneUnresolved` (App.tsx) transforma cada cobrança sem desfecho gravado (reinício no meio,
  retorno tardio, ack perdido) em trava de conferência da comanda, pelo mesmo caminho do MANUAL_REVIEW (o gerente
  confere o comprovante e registra ou libera, com PIN e auditoria), com a evidência do retorno (NSU, autorização, ATK, valor... só o que veio, nunca o PAN) e os itens da mesa "por item",
  e só então dá o ack, e só se a trava ficou gravada no aparelho (não só na memória). Pagamento já registrado com a
  mesma chave: só o ack, sem trava nova; trava já existente da chave é preservada e recebe a evidência. Se a leitura
  de `unresolved()` falhar, o operador é avisado (não se confunde com "sem pendências"). Retorno sem comanda (sem
  `order_id` válido) não tem onde virar trava: o operador é avisado e o item continua em `unresolved()`.
- Saída da trava de conferência da Stone: uma política só (`src/lib/payments/stoneHoldRelease.ts`, função pura
  `decideStoneHoldRelease`), cumprida pela guarda de `clearReviewHold` em TODA chamada (telas, loja, com ou sem opções).
  Quatro perguntas, nesta ordem: (1) disponibilidade: trava com evidência do livro nativo (ou com registro dela no livro
  lido) só sai com o livro lido agora; ponte ausente ou leitura inválida (registro sem identificador, sem revisão inteira
  >= 1, sem chave fora de `unmatched`, identificador repetido) = a trava fica. Trava Stone sem nada nativo (Stone Connect
  pela nuvem, demonstração) não depende da ponte. (2) identidade: o registro tem de ser o mesmo pelo identificador E pela
  chave do pagamento. (3) revisão: a trava tem de mostrar a versão atual do livro, e a versão que o gerente conferiu
  (capturada quando a conferência começou) tem de ser essa. Recusou por versão: a trava passa a mostrar a nova.
  (4) autorização: pendência excepcional (retornos descartados ou impressões saturadas) só sai com o PIN do gerente e
  com `resolve(id, rev, nota)` da versão conferida; o pedido fica gravado na trava (`resolucao_pedida = id@rev`) antes de
  a ponte ser chamada. Excepcional que sumiu do livro só sai com esse pedido gravado para a versão conferida e com
  `known()` verdadeiro; sem isso a trava fica e é caso de suporte. Quem ainda vai gravar algo (registro pelo
  comprovante, estorno confirmado) prepara a saída antes (`prepareOnly`: a resolução nativa acontece antes do
  pagamento) e as telas perguntam (`dryRun`) antes de liberar reserva no servidor. Aparelho sem reserva no servidor:
  a pendência excepcional pede o PIN do gerente no próprio botão "Conferi no extrato: não foi cobrado".
- Serial: só vale o serial que a ponte leu do aparelho. Se o firmware não deixar ler, toda aprovação vai para revisão
  manual (`APPROVED_WITHOUT_TERMINAL`): o serial do cadastro não prova qual maquininha cobrou.
- Sem retorno em 5 minutos a tela vira revisão manual (`STONE_RESULT_TIMEOUT`); o retorno tardio é aceito pela ponte e
  fica em `unresolved()`, nunca aprova uma cobrança nova.

### Stone: o que a doc da Stone não diz

- O retorno do DeepLink traz `atk` (chave da transação no autorizador), mas não um campo chamado NSU, e não traz o
  serial da maquininha. Por isso `STONE_PROOF_POLICY.atkAsNsu` nasce `false`: toda aprovação sem NSU explícito vai
  para revisão manual até o Will conferir, num comprovante real, que o ATK é o NSU impresso. Depois disso, troque
  para `true` num PR pequeno.
- Serial: a ponte tenta ler o serial do Android (muitos firmwares bloqueiam). Sem ele, nenhuma aprovação passa: confirme
  no teste físico que `Build.getSerial()` funciona nessa maquininha; a leitura oficial (`Stone.getPosAndroidDevice()`)
  exige o SDK, que exige o token do PackageCloud entregue no credenciamento da Stone.
- **Ajuste obrigatório na maquininha:** o `order_id` do DeepLink só funciona se estiver habilitado no app de
  pagamento da Stone (Ajustes da maquininha). Sem isso a Stone não o devolve, todo retorno vira "sem dono" e nenhuma
  cobrança aprova (por desenho: vai para revisão manual). Confirme no teste físico que o retorno traz `order_id`.
- Se o Android recriar a tela enquanto o app da Stone está aberto, o resultado que chegar sem a página esperando fica
  guardado no livro (`unresolved()`); a conferência é a das travas de conferência já existentes (acima).
- Impressão: o retorno do `printer-app://print` não diz se a bobina imprimiu; o app só sabe que o app de impressão
  abriu. Uma falha depois disso não é detectada nem reimpressa sozinha.
- O app de pagamento da Stone fecha sozinho com `ABORTED_BY_TIMEOUT` após 20 s sem interação do cliente.
- A maquininha tem de ter os apps Stone instalados e estar ativada (StoneCode); o APK de revenda comum só instala
  por `adb`/fontes desconhecidas se a Stone liberar o modelo (processo de parceria).

A WebView só navega na origem do app. Links externos (WhatsApp, consulta da NFC-e) abrem fora, para as pontes
nunca ficarem visíveis a uma página de terceiros.

## De onde vem o sistema web

- Padrão: o `dist/` vai dentro do APK (`assets/www`) e é servido em `https://appassets.androidplatform.net`.
  Funciona sem internet; atualizar o sistema exige novo APK.
- `-PTCHEFOOD_APP_URL=https://app.seudominio.com.br`: o APK abre o sistema publicado. Atualiza sem reinstalar,
  mas precisa de internet para abrir. Só aceita https.

## Gerar o APK

### 1. Script (sem GitHub Actions, sem custo)

`scripts/build-apk.sh` faz tudo: confere Java 17 a 21 e Node, baixa o SDK Android e o Gradle 8.7 se faltarem
(em `~/.cache/tchefood-android`, fora do projeto), roda `npm ci && npm run build`, compila e deixa os APKs
debug em `apk/`. A pasta `apk/` só guarda os APKs da última execução: ela é um link para a versão atual
(em `.apk-releases/`), trocado de uma vez, então quem lê `apk/` vê sempre o conjunto anterior inteiro ou o novo
inteiro, mesmo se o script for morto no meio; se o build falhar, fica como estava. A versão anterior fica guardada
até a publicação seguinte (`.apk-anterior`), para um download que já tinha começado terminar inteiro; ela só muda
depois que a troca de `apk/` deu certo (enquanto isso a versão que sai fica em `.apk-pendente`, e a execução
seguinte conclui esse passo se o script morrer no meio). Só roda um build por vez no mesmo repositório (trava do
sistema operacional em `.apk-build.flock`): uma segunda execução simultânea para com aviso e não altera nada. npm,
Gradle, downloads e SDK rodam sob um supervisor que segura a trava enquanto o comando existir e, se o script for
interrompido ou morto (até com `kill -9` só no bash), encerra o comando e os filhos dele antes de soltá-la; o
próprio comando roda sem a trava, então um daemon que sobrevive ao build não a segura. Precisa de `perl` e `ps`
(já vêm no Linux e no Mac).

```bash
bash scripts/build-apk.sh            # pagbank e tablet (a Stone só com o comando abaixo)
bash scripts/build-apk.sh pagbank    # só a Moderninha Smart
bash scripts/build-apk.sh stone      # só a maquininha Android da Stone
```

**Google Cloud Shell** (grátis, só precisa de conta Google; abre em shell.cloud.google.com):

```bash
git clone https://github.com/Wspinheiro111/Tchefood && cd Tchefood
bash scripts/build-apk.sh pagbank
cloudshell download apk/tchefood-pagbank-debug.apk
```

Também serve em Linux, no Mac e no WSL do Windows. O script aceita as licenças do SDK do Google
(`sdkmanager --licenses`) em seu nome: leia-as antes se for usar numa máquina de terceiros.

### 2. Android Studio

`npm ci && npm run build` na raiz e abrir a pasta `android/`; em Build, *Build APK(s)* na variante desejada.

### 3. GitHub Actions

A action **APK Android** roda só à mão (Actions → APK Android → Run workflow) e deixa os dois APKs (debug) em
*Artifacts* (`tchefood-apk`). Só funciona com a cobrança da conta GitHub em dia.

Instalar na maquininha para teste: ativar instalação de fontes desconhecidas (ou `adb install`). Publicar na loja
PagBank exige cadastro de desenvolvedor PagBank e APK de release assinado com a chave oficial
(`docs/apk-release.md`).

## Ainda não feito

- Stone embarcado: teste na maquininha real (retorno do DeepLink, serial, ATK × NSU) e cancelamento/estorno por
  DeepLink (`cancel-app://cancel`, que pede o ATK).
- Publicação nas lojas (PagBank, Play). O APK de release assinado já sai do `scripts/build-apk.sh`
  (`docs/apk-release.md`).

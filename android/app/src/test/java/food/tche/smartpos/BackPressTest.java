package food.tche.smartpos;

import static food.tche.smartpos.BackPress.Action.ASK_PAGE;
import static food.tche.smartpos.BackPress.Action.LEAVE;
import static food.tche.smartpos.BackPress.Action.NONE;
import static food.tche.smartpos.BackPress.Action.WARN;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * Botão Voltar: sair do app só com dois toques seguidos na tela inicial (GPT, PR #93, rodadas 1 e 2).
 * Java puro (sem Android). Rodar: javac -d /tmp/bpt -cp junit-4.13.2.jar:hamcrest-core-1.3.jar \
 *   android/app/src/main/java/food/tche/smartpos/BackPress.java android/app/src/test/java/food/tche/smartpos/BackPressTest.java
 * e java -cp /tmp/bpt:junit-4.13.2.jar:hamcrest-core-1.3.jar org.junit.runner.JUnitCore food.tche.smartpos.BackPressTest
 * (os jars vêm do cache do Gradle em ~/.cache/tchefood-android/gradle-8.7/lib/).
 */
public class BackPressTest {

    private final BackPress back = new BackPress();
    private long now = 10_000;

    /** Um toque em Voltar com a página respondendo em 50 ms. `handled`: a página fechou algo ou voltou uma tela. */
    private BackPress.Action press(boolean handled) {
        assertEquals(ASK_PAGE, back.pressed(now, true));
        now += 50;
        return back.answered(now, handled);
    }

    @Test
    public void doisToquesSeguidosNaTelaInicialSaem() {
        assertEquals(WARN, press(false));
        now += 500;
        assertEquals(LEAVE, press(false));
        // Ao voltar para o app, a conta recomeça.
        now += 500;
        assertEquals(WARN, press(false));
    }

    @Test
    public void segundoToqueForaDoPrazoSoAvisaDeNovo() {
        assertEquals(WARN, press(false));
        now += BackPress.EXIT_WINDOW_MS + 1;
        assertEquals(WARN, press(false));
        now += 500;
        assertEquals(LEAVE, press(false));
    }

    @Test
    public void inicialVoltarAbrirTelaVoltarVoltar_soAvisa() {
        assertEquals(WARN, press(false));
        now += 400; // abre outra tela; a página trata o Voltar dela
        assertEquals(NONE, press(true));
        now += 400;
        assertEquals(WARN, press(false)); // tudo em menos de 2,5 s: antes saía aqui
        now += 400;
        assertEquals(LEAVE, press(false));
    }

    @Test
    public void tocarNaTelaOuDigitarEntreOsDoisToquesRecomecaAConta() {
        assertEquals(WARN, press(false));
        now += 400;
        back.interrupted(); // abriu e fechou uma tela pelos botões dela, sem usar o Voltar
        now += 400;
        assertEquals(WARN, press(false));
        now += 400;
        assertEquals(LEAVE, press(false));
    }

    /** Rodada 2, P2-01: Voltar, tocar na tela (ou voltar de outro app) antes de a página responder, Voltar. */
    @Test
    public void respostaQueChegaDepoisDaInterrupcaoNaoConta() {
        assertEquals(ASK_PAGE, back.pressed(1000, true));
        back.interrupted();
        assertEquals(NONE, back.answered(1100, false));
        now = 1200;
        assertEquals(WARN, press(false)); // é o primeiro toque depois da interrupção: antes saía aqui
        now += 400;
        assertEquals(LEAVE, press(false));
    }

    @Test
    public void respostaDoSegundoToqueInterrompidaNaoSai() {
        assertEquals(WARN, press(false));
        now += 400;
        assertEquals(ASK_PAGE, back.pressed(now, true));
        back.interrupted();
        now += 50;
        assertEquals(NONE, back.answered(now, false));
        now += 400;
        assertEquals(WARN, press(false));
    }

    @Test
    public void respostaInterrompidaEAtrasadaNaoConta() {
        assertEquals(ASK_PAGE, back.pressed(now, true));
        back.interrupted();
        now += BackPress.PAGE_ANSWER_MS + 1000;
        assertEquals(NONE, back.answered(now, false));
        now += 100;
        assertEquals(WARN, press(false));
    }

    @Test
    public void toquesRepetidosComAPaginaRespondendoNaoSeAcumulam() {
        assertEquals(ASK_PAGE, back.pressed(now, true));
        assertEquals(NONE, back.pressed(now + 100, true));
        assertEquals(NONE, back.pressed(now + BackPress.PAGE_ANSWER_MS - 1, true));
        assertEquals(NONE, back.answered(now + BackPress.PAGE_ANSWER_MS - 1, true));
    }

    @Test
    public void paginaTravada_doisToquesSaem() {
        assertEquals(ASK_PAGE, back.pressed(now, true));
        now += BackPress.PAGE_ANSWER_MS;
        assertEquals(WARN, back.pressed(now, true));
        now += 500;
        assertEquals(LEAVE, back.pressed(now, true));
    }

    @Test
    public void respostaAtrasadaNaoValeComoSegundoToque() {
        assertEquals(ASK_PAGE, back.pressed(now, true));
        now += BackPress.PAGE_ANSWER_MS;
        assertEquals(WARN, back.pressed(now, true));
        now += 500; // a página destrava e responde ao primeiro toque: ninguém tocou de novo depois do aviso
        assertEquals(NONE, back.answered(now, false));
        now += 500;
        assertEquals(LEAVE, press(false));
    }

    @Test
    public void respostaAtrasadaSozinhaNaoAvisa() {
        assertEquals(ASK_PAGE, back.pressed(now, true));
        now += BackPress.PAGE_ANSWER_MS;
        assertEquals(NONE, back.answered(now, false)); // o aviso apareceria do nada, segundos depois do toque
        now += 100;
        assertEquals(WARN, press(false));
    }

    @Test
    public void respostaAtrasadaQueTratouOVoltarCancelaASaida() {
        assertEquals(ASK_PAGE, back.pressed(now, true));
        now += BackPress.PAGE_ANSWER_MS;
        assertEquals(WARN, back.pressed(now, true));
        now += 100;
        assertEquals(NONE, back.answered(now, true));
        now += 100;
        assertEquals(WARN, press(false));
    }

    @Test
    public void semPagina_doisToquesSaem_eAQuedaRecomecaAConta() {
        assertEquals(WARN, press(false));
        assertEquals(ASK_PAGE, back.pressed(now, true));
        back.pageGone();
        now += 100;
        assertEquals(WARN, back.pressed(now, false));
        now += 100;
        assertEquals(LEAVE, back.pressed(now, false));
        // Página refeita: o toque que ficou sem resposta não segura o próximo.
        now += 100;
        assertEquals(ASK_PAGE, back.pressed(now, true));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Todas as ordens possíveis de 6 eventos (Voltar, interrupção, resposta "não tratei", resposta "tratei"), cada um
    // depois de 100 ms, 2,6 s (fora do prazo de sair) ou 3 s (página travada). A regra é refeita aqui pelo histórico, sem
    // olhar o estado da classe: só sai se o toque que decidiu veio depois de um aviso ainda no prazo, e entre o toque que
    // gerou esse aviso e agora não houve interrupção nem Voltar tratado pela página.
    // -----------------------------------------------------------------------------------------------------------------

    private static final int EVENTS = 6;
    private static final long[] STEPS = {100, 2_600, 3_000};

    @Test
    public void emQualquerOrdemDeEventosSoSaiComDoisToquesSeguidos() {
        int total = 1;
        for (int i = 0; i < EVENTS; i++) total *= 4 * STEPS.length;
        int left = 0;
        for (int code = 0; code < total; code++) left += runSequence(code);
        assertTrue("alguma sequência precisa sair", left > 0);
    }

    private static int runSequence(int code) {
        BackPress b = new BackPress();
        long t = 1_000;
        int left = 0;
        long pendingPress = 0; // toque que espera resposta
        long warnPress = 0; // toque que gerou o último aviso
        long warnAt = 0;
        long brokenAt = 0; // última interrupção ou Voltar tratado
        for (int i = 0, rest = code; i < EVENTS; i++, rest /= 4 * STEPS.length) {
            int event = rest % 4;
            t += STEPS[rest / 4 % STEPS.length];
            long press; // toque que esta ação decidiu
            BackPress.Action action;
            if (event == 0) {
                action = b.pressed(t, true);
                press = t;
                if (action == ASK_PAGE) pendingPress = t;
            } else if (event == 1) {
                b.interrupted();
                brokenAt = t;
                continue;
            } else {
                if (pendingPress == 0) return left; // resposta sem pergunta não existe
                action = b.answered(t, event == 3);
                press = pendingPress;
                pendingPress = 0;
                if (event == 3) {
                    brokenAt = t;
                    assertEquals(NONE, action);
                }
            }
            if (action == LEAVE) {
                left++;
                boolean twoInARow = warnAt != 0 && press > warnAt && t - warnAt <= BackPress.EXIT_WINDOW_MS && brokenAt < warnPress;
                if (!twoInARow) throw new AssertionError("saiu sem dois toques seguidos: sequência " + code + ", evento " + i);
                warnAt = 0;
            } else if (action == WARN) {
                if (brokenAt > press) throw new AssertionError("avisou por um toque de antes da interrupção: sequência " + code + ", evento " + i);
                warnPress = press;
                warnAt = t;
            }
        }
        return left;
    }
}

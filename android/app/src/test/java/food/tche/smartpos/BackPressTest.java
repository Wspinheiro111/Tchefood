package food.tche.smartpos;

import static food.tche.smartpos.BackPress.Action.ASK_PAGE;
import static food.tche.smartpos.BackPress.Action.LEAVE;
import static food.tche.smartpos.BackPress.Action.NONE;
import static food.tche.smartpos.BackPress.Action.WARN;
import static org.junit.Assert.assertEquals;

import org.junit.Test;

/**
 * Botão Voltar: sair do app só com dois toques seguidos na tela inicial (GPT, PR #93, P2-01).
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

    @Test
    public void toqueNaTelaEnquantoAPaginaRespondeTambemRecomeca() {
        assertEquals(WARN, press(false));
        now += 400;
        assertEquals(ASK_PAGE, back.pressed(now, true));
        back.interrupted();
        now += 50;
        assertEquals(WARN, back.answered(now, false));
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
        assertEquals(WARN, back.answered(now, false));
        now += 500;
        assertEquals(LEAVE, press(false));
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
}

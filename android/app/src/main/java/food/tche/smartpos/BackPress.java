package food.tche.smartpos;

/**
 * O que cada toque no botão Voltar faz. Java puro, sem Android, para ser testado (BackPressTest).
 *
 * A página responde primeiro (fecha a janela aberta ou volta uma tela). Só quando ela não tem para onde voltar é que
 * dois toques SEGUIDOS saem do app: qualquer coisa entre os dois (a página tratou um Voltar, o operador tocou na tela ou
 * digitou, o app saiu da frente) recomeça a conta.
 */
final class BackPress {

    enum Action { NONE, ASK_PAGE, WARN, LEAVE }

    /** Tempo para o segundo toque sair do app. */
    static final long EXIT_WINDOW_MS = 2_500;
    /** Página que não responde nesse tempo está travada: o Voltar passa a valer para sair. */
    static final long PAGE_ANSWER_MS = 3_000;

    /** Toque que ainda espera a resposta da página (0 = nenhum). */
    private long askedAt;
    /** Primeiro toque para sair, já avisado na tela (0 = nenhum). */
    private long warnedAt;

    Action pressed(long now, boolean hasPage) {
        if (!hasPage) return leaveOnSecond(now);
        if (askedAt == 0) {
            askedAt = now;
            return Action.ASK_PAGE;
        }
        // A página ainda não respondeu ao toque anterior: toques repetidos não se acumulam.
        return now - askedAt < PAGE_ANSWER_MS ? Action.NONE : leaveOnSecond(now);
    }

    Action answered(long now, boolean handled) {
        boolean late = now - askedAt >= PAGE_ANSWER_MS;
        askedAt = 0;
        // Resposta atrasada é de um toque velho: não pode valer como o segundo toque de um aviso que veio depois dele.
        if (handled || late) warnedAt = 0;
        return handled ? Action.NONE : leaveOnSecond(now);
    }

    /** O operador fez outra coisa: o próximo Voltar volta a ser o primeiro. */
    void interrupted() {
        warnedAt = 0;
    }

    /** A página caiu: a resposta que faltava não vem mais. */
    void pageGone() {
        askedAt = 0;
        warnedAt = 0;
    }

    private Action leaveOnSecond(long now) {
        if (warnedAt != 0 && now - warnedAt <= EXIT_WINDOW_MS) {
            warnedAt = 0;
            return Action.LEAVE;
        }
        warnedAt = now;
        return Action.WARN;
    }
}

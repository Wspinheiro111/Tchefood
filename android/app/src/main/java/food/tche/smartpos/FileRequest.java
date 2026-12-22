package food.tche.smartpos;

import java.util.function.Consumer;

/**
 * Liga o arquivo escolhido ao campo da página que o pediu. Java puro, sem Android, para ser testado (FileRequestTest).
 *
 * O Android devolve o resultado do seletor só com o número do pedido. Com um número igual para todos, o resultado de um
 * pedido que já acabou (a página caiu ou a tela foi recriada com o seletor aberto) serviria em um pedido novo. Aqui cada
 * pedido tem o seu número: só o que está aberto recebe resposta, uma vez, e o resto é descartado.
 */
final class FileRequest<T> {

    private int code;
    /** Resposta que a página espera (nula: nenhum pedido aberto). */
    private Consumer<T> page;

    /** `seed` muda a cada tela criada, para o resultado de um pedido da tela anterior não servir em um desta. */
    FileRequest(long seed) {
        code = (int) (seed & 0x3fffffff); // o Android só aceita números positivos
    }

    /** Abre um pedido, cancelando o anterior (sem resposta, o campo dele não abre mais), e devolve o número dele. */
    int open(Consumer<T> answer) {
        cancel();
        page = answer;
        return ++code;
    }

    /** Resultado do seletor `requestCode` (nulo: a pessoa cancelou). */
    void answer(int requestCode, T files) {
        if (requestCode == code) finish(files);
    }

    /** A página caiu ou o seletor não abriu. */
    void cancel() {
        finish(null);
    }

    private void finish(T files) {
        Consumer<T> waiting = page;
        page = null;
        if (waiting != null) waiting.accept(files);
    }
}

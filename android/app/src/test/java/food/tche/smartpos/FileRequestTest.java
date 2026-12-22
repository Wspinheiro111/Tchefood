package food.tche.smartpos;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;

import org.junit.Test;

/**
 * Escolha de arquivo: o resultado de um seletor só chega ao campo que o abriu (GPT, PR #93, rodada 3).
 * Java puro (sem Android), roda como o BackPressTest: FileRequest.java e este arquivo no javac, com o JUnit do Gradle.
 */
public class FileRequestTest {

    /** O que a página recebeu, na ordem: "campo=arquivo", ou "campo=null" quando foi cancelado. */
    private final List<String> page = new ArrayList<>();

    private int open(FileRequest<String> requests, String field) {
        return requests.open(file -> page.add(field + "=" + file));
    }

    /** Critério de aceite da rodada 3: dois pedidos, o primeiro invalidado, e o resultado dele chega atrasado. */
    @Test
    public void resultadoAtrasadoDoPrimeiroPedidoNaoChegaAoSegundo() {
        FileRequest<String> requests = new FileRequest<>(500);
        int first = open(requests, "glb");
        int second = open(requests, "usdz");
        assertNotEquals(first, second);
        assertEquals(List.of("glb=null"), page); // sem resposta, o campo do primeiro ficaria preso
        requests.answer(first, "antigo.glb");
        assertEquals(List.of("glb=null"), page);
        requests.answer(second, "novo.usdz");
        assertEquals(List.of("glb=null", "usdz=novo.usdz"), page);
    }

    @Test
    public void cancelamentoAtrasadoDoPrimeiroNaoCancelaOSegundo() {
        FileRequest<String> requests = new FileRequest<>(500);
        int first = open(requests, "glb");
        int second = open(requests, "usdz");
        requests.answer(first, null);
        requests.answer(second, "novo.usdz");
        assertEquals(List.of("glb=null", "usdz=novo.usdz"), page);
    }

    @Test
    public void primeiroResultadoDepoisDoSegundoEDescartado() {
        FileRequest<String> requests = new FileRequest<>(500);
        int first = open(requests, "glb");
        int second = open(requests, "usdz");
        requests.answer(second, "novo.usdz");
        requests.answer(first, "antigo.glb");
        assertEquals(List.of("glb=null", "usdz=novo.usdz"), page);
    }

    @Test
    public void paginaQueCaiCancelaOPedido_eOArquivoDelaNaoVaiParaAPaginaNova() {
        FileRequest<String> requests = new FileRequest<>(500);
        int old = open(requests, "página que caiu");
        requests.cancel();
        requests.answer(old, "antigo.xml"); // chega antes de a página nova pedir
        assertEquals(List.of("página que caiu=null"), page);
        int fresh = open(requests, "página nova");
        requests.answer(old, "antigo.xml"); // e depois
        requests.answer(fresh, "novo.xml");
        assertEquals(List.of("página que caiu=null", "página nova=novo.xml"), page);
    }

    @Test
    public void seletorCancelado_oCampoRecebeNuloEAbreDeNovo() {
        FileRequest<String> requests = new FileRequest<>(500);
        requests.answer(open(requests, "xml"), null);
        requests.answer(open(requests, "xml"), "nota.xml");
        assertEquals(List.of("xml=null", "xml=nota.xml"), page);
    }

    @Test
    public void cadaPedidoRespondeUmaVezSo() {
        FileRequest<String> requests = new FileRequest<>(500);
        int code = open(requests, "xml");
        requests.answer(code, "nota.xml");
        requests.answer(code, "nota.xml");
        requests.cancel();
        assertEquals(List.of("xml=nota.xml"), page);
    }

    /** O Android recriou a tela com o seletor aberto: o resultado chega à tela nova, que não fez aquele pedido. */
    @Test
    public void telaRecriada_oResultadoDoPedidoAntigoEDescartado() {
        FileRequest<String> before = new FileRequest<>(100_000);
        int old = open(before, "antes");
        FileRequest<String> after = new FileRequest<>(100_900); // 0,9 s depois, também no primeiro pedido dela
        after.answer(old, "antigo.xml");
        int fresh = open(after, "depois");
        after.answer(old, "antigo.xml");
        after.answer(fresh, "novo.xml");
        assertEquals(List.of("depois=novo.xml"), page);
    }

    /** O Android recusa número negativo, e o relógio passa do limite de um int depois de 24 dias ligado. */
    @Test
    public void numeroDoPedidoESemprePositivo() {
        for (long seed : new long[] {0, 1, 0x3fffffffL, 0x40000000L, 0x7fffffffL, 0x80000000L, 0xffffffffL, 400L * 86_400_000}) {
            assertTrue("relógio " + seed, open(new FileRequest<>(seed), "x") > 0);
        }
    }
}

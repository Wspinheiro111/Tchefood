package food.tche.smartpos;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.junit.Before;
import org.junit.Test;

/**
 * Livro de cobranças da Stone (P0-75-01, 03, 04): atribuição por order_id, durabilidade, repetição.
 * Java puro (sem Android). Rodar: javac -d /tmp/slt -cp junit-4.13.2.jar:hamcrest-core-1.3.jar \
 *   android/app/src/stone/java/food/tche/smartpos/StoneLedger.java android/app/src/test/java/food/tche/smartpos/StoneLedgerTest.java
 * e java -cp /tmp/slt:junit-4.13.2.jar:hamcrest-core-1.3.jar org.junit.runner.JUnitCore food.tche.smartpos.StoneLedgerTest
 * (os jars vêm do cache do Gradle em ~/.cache/tchefood-android/gradle-8.7/lib/).
 */
public class StoneLedgerTest {

    private static final long STALE = 5 * 60 * 1000L;

    static final class MemStore implements StoneLedger.Store {
        String data = "";
        boolean failWrites;
        /** SharedPreferences pode passar a ler o novo conteúdo mesmo quando commit() devolve false (P1-75-33). */
        boolean mutateOnFail;

        @Override
        public String read() {
            return data;
        }

        @Override
        public boolean write(String all) {
            if (failWrites) {
                if (mutateOnFail) data = all;
                return false;
            }
            data = all;
            return true;
        }
    }

    private MemStore store;
    private StoneLedger ledger;

    @Before
    public void setUp() {
        store = new MemStore();
        ledger = new StoneLedger(store);
    }

    /** Ack da versão que o app acabou de ler (o que o app faz depois de gravar o desfecho). */
    private boolean ack(String id) {
        return ledger.markDelivered(id, ledger.get(id).rev);
    }

    private static Map<String, String> ret(String order, String extra) {
        Map<String, String> m = new LinkedHashMap<>();
        if (order != null) m.put("order_id", order);
        m.put("code", "0");
        if (extra != null) m.put("atk", extra);
        return m;
    }

    private StoneLedger.Entry start(String req, long cents, long order, long now) {
        StoneLedger.Begin b = ledger.begin(req, cents, "credit", order, now, STALE, "", "");
        assertEquals(StoneLedger.Kind.NEW, b.kind);
        assertTrue(ledger.markOpened(req, "com.stone.pay"));
        return b.entry;
    }

    @Test
    public void resultGoesOnlyToTheChargeWhoseOrderIdItCarries() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        StoneLedger.Receive r = ledger.receive(ret(a.orderId, "atk-a"), 2);
        assertEquals(StoneLedger.Match.MATCHED, r.match);
        assertEquals("A", r.entry.id);
        assertEquals("atk-a", r.entry.result.get("atk"));
    }

    @Test
    public void lateReturnOfFirstChargeNeverGoesToSecondWithSameAmount() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        // A perde o retorno e vira LOST; B começa com o mesmo valor.
        long later = 1 + STALE + 1;
        StoneLedger.Entry b = start("B", 1000, 222, later);
        assertNotEquals(a.orderId, b.orderId);
        // O retorno atrasado de A chega com o order_id de A.
        StoneLedger.Receive r = ledger.receive(ret(a.orderId, "atk-a"), later + 1);
        assertEquals(StoneLedger.Match.MATCHED, r.match);
        assertEquals("A", r.entry.id);
        assertEquals(StoneLedger.STARTED, ledger.get("B").state);
        assertTrue(ledger.get("B").result.isEmpty());
    }

    @Test
    public void returnWithoutOrderIdOrWithUnknownOneBelongsToNobody() {
        start("A", 1000, 111, 1);
        StoneLedger.Receive none = ledger.receive(ret(null, "atk"), 2);
        StoneLedger.Receive forged = ledger.receive(ret("999999", "atk"), 3);
        assertEquals(StoneLedger.Match.UNMATCHED, none.match);
        assertEquals(StoneLedger.Match.UNMATCHED, forged.match);
        assertEquals(StoneLedger.STARTED, ledger.get("A").state);
        assertEquals(2, ledger.unresolved(4, STALE).size());
    }

    @Test
    public void identicalRetransmissionIsAnIgnoredDuplicate() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        assertEquals(StoneLedger.Match.MATCHED, ledger.receive(ret(a.orderId, "x"), 2).match);
        long rev = ledger.get("A").rev;
        assertEquals(StoneLedger.Match.DUPLICATE, ledger.receive(ret(a.orderId, "x"), 3).match);
        assertEquals(rev, ledger.get("A").rev);
        assertTrue(ack("A"));
        assertEquals(StoneLedger.Match.DUPLICATE, ledger.receive(ret(a.orderId, "x"), 4).match);
        assertEquals(0, ledger.unresolved(5, STALE).size());
    }

    @Test
    public void conflictingReturnIsPreservedBumpsRevAndGoesToReview() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        assertTrue(ack("A"));
        long before = ledger.get("A").rev;
        // Outra autorização para o mesmo order_id depois de o app já ter guardado o desfecho.
        StoneLedger.Receive r = ledger.receive(ret(a.orderId, "y"), 3);
        assertEquals(StoneLedger.Match.CONFLICT, r.match);
        assertTrue(r.entry.rev > before);
        assertEquals("x", ledger.get("A").result.get("atk"));
        List<StoneLedger.Snapshot> open = ledger.unresolved(4, STALE);
        assertEquals(1, open.size());
        assertEquals(StoneLedger.CONFLICT, open.get(0).state);
        assertEquals("y", open.get(0).conflicts.get(0).get("atk"));
        // O mesmo conflito de novo é retransmissão; um terceiro retorno diferente é outro conflito.
        assertEquals(StoneLedger.Match.DUPLICATE, ledger.receive(ret(a.orderId, "y"), 5).match);
        assertEquals(StoneLedger.Match.CONFLICT, ledger.receive(ret(a.orderId, "z"), 6).match);
        assertEquals(2, ledger.get("A").conflicts.size());
        // O ack da versão antiga é recusado; o da atual tira da lista, sem apagar nada.
        assertFalse(ledger.markDelivered("A", open.get(0).rev));
        assertTrue(ack("A"));
        assertEquals(0, ledger.unresolved(7, STALE).size());
        assertEquals(2, ledger.get("A").conflicts.size());
    }

    @Test
    public void uncertainResultFollowedByApprovalBecomesAConflict() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        Map<String, String> uncertain = new LinkedHashMap<>();
        uncertain.put("order_id", a.orderId);
        uncertain.put("code", "-9");
        assertEquals(StoneLedger.Match.MATCHED, ledger.receive(uncertain, 2).match);
        assertTrue(ack("A"));
        Map<String, String> approved = ret(a.orderId, "atk-1");
        approved.put("authorization_code", "123456");
        assertEquals(StoneLedger.Match.CONFLICT, ledger.receive(approved, 3).match);
        assertEquals("123456", ledger.unresolved(4, STALE).get(0).conflicts.get(0).get("authorization_code"));
    }

    @Test
    public void conflictsSurviveARestart() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        ledger.receive(ret(a.orderId, "y"), 3);
        StoneLedger reborn = new StoneLedger(store);
        StoneLedger.Snapshot s = reborn.unresolved(4, STALE).get(0);
        assertEquals(StoneLedger.CONFLICT, s.state);
        assertEquals("y", s.conflicts.get(0).get("atk"));
    }

    @Test
    public void resultStaysUnresolvedUntilAckAndNeverDisappears() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        // A página não confirmou: continua, mesmo lendo várias vezes.
        assertEquals(1, ledger.unresolved(3, STALE).size());
        assertEquals(1, ledger.unresolved(4, STALE).size());
        assertTrue(ack("A"));
        assertEquals(0, ledger.unresolved(5, STALE).size());
        assertEquals(StoneLedger.DELIVERED, ledger.get("A").state);
    }

    @Test
    public void persistedResultSurvivesRestart() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        StoneLedger reborn = new StoneLedger(store);
        List<StoneLedger.Snapshot> open = reborn.unresolved(3, STALE);
        assertEquals(1, open.size());
        assertEquals("A", open.get(0).id);
        assertEquals("x", open.get(0).result.get("atk"));
    }

    @Test
    public void requestIdNeverOpensTwiceEvenAfterRestartOrDelivery() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        ack("A");
        StoneLedger reborn = new StoneLedger(store);
        assertEquals(StoneLedger.Kind.REPEATED, reborn.begin("A", 1000, "credit", 5, 10, STALE, "", "").kind);
    }

    @Test
    public void secondChargeWhileFirstIsOpenIsBusy() {
        start("A", 1000, 111, 1);
        assertEquals(StoneLedger.Kind.BUSY, ledger.begin("B", 500, "debit", 222, 2, STALE, "", "").kind);
    }

    @Test
    public void staleChargeBecomesLostAndFreesTheTerminalButIsKept() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        long later = 1 + STALE;
        StoneLedger.Begin b = ledger.begin("B", 500, "debit", 222, later, STALE, "", "");
        assertEquals(StoneLedger.Kind.NEW, b.kind);
        assertEquals(StoneLedger.LOST, ledger.get("A").state);
        assertTrue(ledger.unresolved(later, STALE).stream().anyMatch(e -> e.id.equals("A")));
        // O retorno tardio de A ainda é aceito e atribuído a A.
        assertEquals(StoneLedger.Match.MATCHED, ledger.receive(ret(a.orderId, "late"), later + 1).match);
    }

    @Test
    public void storageFailureOnBeginDoesNotLeaveAChargeBehind() {
        store.failWrites = true;
        StoneLedger.Begin b = ledger.begin("A", 1000, "credit", 111, 1, STALE, "", "");
        assertEquals(StoneLedger.Kind.STORAGE_FAILED, b.kind);
        ledger.discardNotOpened("A"); // como a ponte faz
        store.failWrites = false;
        assertEquals(StoneLedger.Kind.NEW, ledger.begin("A", 1000, "credit", 111, 2, STALE, "", "").kind);
    }

    @Test
    public void notOpenedChargeCanBeDiscardedButOpenedOneCannot() {
        ledger.begin("A", 1000, "credit", 111, 1, STALE, "", "");
        ledger.discardNotOpened("A");
        assertEquals(null, ledger.get("A"));
        start("B", 1000, 222, 2);
        ledger.discardNotOpened("B");
        assertEquals(StoneLedger.STARTED, ledger.get("B").state);
    }

    @Test
    public void orderIdsAreUniqueEvenWhenCandidateCollides() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        StoneLedger.Begin b = ledger.begin("B", 1000, "credit", 111, 3, STALE, "", "");
        assertNotEquals(a.orderId, b.entry.orderId);
    }

    @Test
    public void pruningKeepsEverythingNotDelivered() {
        for (int i = 0; i < StoneLedger.MAX_ENTRIES + 20; i++) {
            ledger.receive(ret("zz" + i, "x"), i);
        }
        assertEquals(StoneLedger.MAX_ENTRIES + 20, ledger.unresolved(0, STALE).size());
    }

    @Test
    public void resultWhoseWriteFailedStaysInMemoryAndIsRetried() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        store.failWrites = true;
        StoneLedger.Receive r = ledger.receive(ret(a.orderId, "x"), 2);
        assertEquals(StoneLedger.Match.MATCHED, r.match);
        assertFalse(r.persisted);
        assertTrue(ledger.hasUnsavedData());
        // Recriar a tela não perde o resultado: continua em unresolved(), na memória.
        assertEquals(1, ledger.unresolved(3, STALE).size());
        // Também o retorno sem dono.
        ledger.receive(ret("zzz", "y"), 4);
        assertEquals(2, ledger.unresolved(5, STALE).size());
        // Disco volta: a próxima operação regrava tudo.
        store.failWrites = false;
        assertEquals(2, ledger.unresolved(6, STALE).size());
        assertFalse(ledger.hasUnsavedData());
        assertEquals(2, new StoneLedger(store).unresolved(7, STALE).size());
    }

    @Test
    public void pruningDeliveredKeepsRequestIdTombstones() {
        for (int i = 0; i < StoneLedger.MAX_ENTRIES + 20; i++) {
            StoneLedger.Entry e = start("R" + i, 100, 1000 + i, i * 10L);
            ledger.receive(ret(e.orderId, "x"), i * 10L + 1);
            ack("R" + i);
        }
        // O resultado cru dos mais antigos saiu, mas nenhuma request_id pode ser cobrada de novo.
        assertTrue(ledger.get("R0").result.isEmpty());
        assertEquals(StoneLedger.Kind.REPEATED, ledger.begin("R0", 100, "credit", 5, 99999, STALE, "", "").kind);
        assertFalse(ledger.get("R" + (StoneLedger.MAX_ENTRIES + 19)).result.isEmpty());
    }

    @Test
    public void lateReturnAfterAckOfLostChargeIsStillKept() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        long later = 1 + STALE + 1;
        assertTrue(ledger.unresolved(later, STALE).stream().anyMatch(e -> e.id.equals("A")));
        assertTrue(ack("A"));
        assertEquals(0, ledger.unresolved(later + 1, STALE).size());
        StoneLedger.Receive r = ledger.receive(ret(a.orderId, "late"), later + 2);
        assertEquals(StoneLedger.Match.MATCHED, r.match);
        assertEquals("late", ledger.get("A").result.get("atk"));
        assertEquals(1, ledger.unresolved(later + 3, STALE).size());
        // Depois do segundo ack, agora com resultado, é entregue de verdade.
        assertTrue(ack("A"));
        assertEquals(StoneLedger.Match.DUPLICATE, ledger.receive(ret(a.orderId, "late"), later + 4).match);
        assertEquals(StoneLedger.Match.CONFLICT, ledger.receive(ret(a.orderId, "again"), later + 5).match);
    }

    @Test
    public void sameFinancialOperationWithAnotherRequestIdIsRepeatedEvenAfterRestart() {
        assertEquals(StoneLedger.Kind.NEW, ledger.begin("A", 1000, "credit", 111, 1, STALE, "K1", "mesa-10").kind);
        ledger.markOpened("A", "p");
        assertEquals(StoneLedger.Kind.REPEATED, ledger.begin("B", 1000, "credit", 222, 2 + STALE, STALE, "K1", "mesa-10").kind);
        // Depois do timeout, do resultado e do ack, e depois de reiniciar.
        StoneLedger reborn = new StoneLedger(store);
        assertEquals(StoneLedger.Kind.REPEATED, reborn.begin("C", 1000, "credit", 333, 9 + STALE, STALE, "K1", "mesa-10").kind);
        // Outra tentativa de pagamento (chave própria, ex.: pagamento parcial) abre normalmente.
        assertEquals(StoneLedger.Kind.NEW, reborn.begin("D", 500, "debit", 444, 10 + STALE, STALE, "K2", "mesa-10").kind);
    }

    @Test
    public void noNewChargeWhileTheDiskRefusesToSave() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        store.failWrites = true;
        ledger.receive(ret(a.orderId, "x"), 2);
        assertEquals(StoneLedger.Kind.STORAGE_FAILED, ledger.begin("B", 500, "debit", 222, 3, STALE, "", "").kind);
        store.failWrites = false;
        // O disco voltou: a evidência é regravada e só então a cobrança nova abre.
        assertEquals(StoneLedger.Kind.NEW, ledger.begin("B", 500, "debit", 222, 4, STALE, "", "").kind);
        assertEquals("x", new StoneLedger(store).get("A").result.get("atk"));
    }

    @Test
    public void tenThousandRememberedChargesStillRepeatAfterRestart() {
        // Livro já gravado com 10 mil cobranças entregues (formato do disco): o primeiro e o último não repetem.
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 10_000; i++) {
            sb.append("id=R").append(i).append("&order=").append(1000 + i).append("&state=delivered&amount=100&type=credit&at=")
                    .append(i).append("&pkg=&idem=&oref=&opened=1\n");
        }
        store.data = sb.toString();
        StoneLedger reborn = new StoneLedger(store);
        assertEquals(StoneLedger.Kind.REPEATED, reborn.begin("R0", 100, "credit", 5, 999_999, STALE, "", "").kind);
        assertEquals(StoneLedger.Kind.REPEATED, reborn.begin("R9999", 100, "credit", 5, 999_999, STALE, "", "").kind);
        assertEquals(StoneLedger.Kind.NEW, reborn.begin("R10000", 100, "credit", 5, 999_999, STALE, "", "").kind);
        // A gravação seguinte não perde nenhum rastro.
        assertEquals(StoneLedger.Kind.REPEATED, new StoneLedger(store).begin("R0", 100, "credit", 6, 999_999, STALE, "", "").kind);
    }

    @Test
    public void weirdCharactersInParamsRoundTrip() {
        StoneLedger.Entry a = start("A=&\nB", 1000, 111, 1);
        Map<String, String> p = ret(a.orderId, "a=b&c\nd é");
        ledger.receive(p, 2);
        StoneLedger.Entry back = new StoneLedger(store).get("A=&\nB");
        assertEquals("a=b&c\nd é", back.result.get("atk"));
        assertFalse(back.result.isEmpty());
    }

    @Test
    public void ackOfAnOlderVersionIsRefusedWhenALateResultArrivedBetweenReadAndAck() {
        StoneLedger.Entry a = start("A", 15000, 111, 1);
        long later = 1 + STALE + 1;
        // O app lê a cobrança perdida (rev X) ...
        long readRev = ledger.unresolved(later, STALE).get(0).rev;
        // ... a aprovação tardia chega antes do ack ...
        assertEquals(StoneLedger.Match.MATCHED, ledger.receive(ret(a.orderId, "late"), later + 1).match);
        // ... e o ack da versão antiga é recusado: a aprovação continua recuperável.
        assertFalse(ledger.markDelivered("A", readRev));
        assertEquals(1, ledger.unresolved(later + 2, STALE).size());
        assertEquals("late", ledger.unresolved(later + 2, STALE).get(0).result.get("atk"));
        assertTrue(ledger.markDelivered("A", ledger.get("A").rev));
        assertEquals(0, ledger.unresolved(later + 3, STALE).size());
    }

    @Test
    public void moreThanFiftyThousandRememberedChargesStillRepeatByRequestIdAndByKey() {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 60_000; i++) {
            sb.append("id=R").append(i).append("&order=").append(1000 + i).append("&state=delivered&amount=100&type=credit&at=")
                    .append(i).append("&pkg=&idem=K").append(i).append("&oref=m&opened=1&rev=2\n");
        }
        store.data = sb.toString();
        StoneLedger reborn = new StoneLedger(store);
        assertEquals(StoneLedger.Kind.NEW, reborn.begin("NEW1", 100, "credit", 5, 999_999, STALE, "KN", "m").kind);
        // Depois de passar de 50 mil e de regravar, o mais antigo continua repetição, por request_id e por chave.
        StoneLedger again = new StoneLedger(store);
        assertEquals(StoneLedger.Kind.REPEATED, again.begin("R0", 100, "credit", 6, 999_999, STALE, "x", "m").kind);
        assertEquals(StoneLedger.Kind.REPEATED, again.begin("OTHER", 100, "credit", 7, 999_999, STALE, "K0", "m").kind);
    }

    @Test
    public void existingOperationIsRepeatedEvenWhileTheDiskRefusesToSave() {
        start("A", 1000, 111, 1);
        store.failWrites = true;
        ledger.receive(ret("zzz", "y"), 2); // evidência só na memória
        assertTrue(ledger.hasUnsavedData());
        // A repetição é reconhecida ANTES do aviso de armazenamento (nunca vira "não iniciada").
        assertEquals(StoneLedger.Kind.REPEATED, ledger.begin("A", 1000, "credit", 222, 3, STALE, "", "").kind);
        assertNotNull(ledger.findExisting("A", ""));
        assertNull(ledger.findExisting("B", ""));
    }

    @Test
    public void sharedLedgerKeepsUnsavedEvidenceWhenTheBridgeIsRecreated() {
        MemStore st = new MemStore();
        StoneLedger first = StoneLedger.shared(st);
        first.begin("A", 20000, "credit", 111, 1, STALE, "K", "m");
        st.failWrites = true;
        first.receive(ret("111", "approved"), 2);
        assertTrue(first.hasUnsavedData());
        // Activity/ponte recriada com o disco ainda indisponível: mesma instância, mesma evidência.
        StoneLedger second = StoneLedger.shared(new MemStore());
        assertSame(first, second);
        assertEquals("approved", second.get("A").result.get("atk"));
    }

    @Test
    public void onlyAllowedFieldsAreStoredAndDelivered() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        Map<String, String> m = ret(a.orderId, "x");
        m.put("authorization_code", "123456");
        m.put("pan", "4111111111111111"); // PAN completo: descartado
        m.put("cvv", "123");
        m.put("pin", "1234");
        m.put("card_holder", "FULANO");
        StoneLedger.Receive r = ledger.receive(m, 2);
        for (String bad : new String[] {"pan", "cvv", "pin", "card_holder"}) {
            assertFalse(bad, r.entry.result.containsKey(bad));
            assertFalse(bad, ledger.get("A").result.containsKey(bad));
            assertFalse(bad, store.data.contains("r." + bad));
        }
        assertEquals("123456", r.entry.result.get("authorization_code"));
        // Retorno sem dono: o filtro é o mesmo.
        Map<String, String> orphan = ret("999", "y");
        orphan.put("pan", "4111 1111 1111 1111");
        orphan.put("cvv", "999");
        StoneLedger.Snapshot u = ledger.receive(orphan, 3).entry;
        assertFalse(u.result.containsKey("pan"));
        assertFalse(u.result.containsKey("cvv"));
    }

    /** P2-75-29: o livro nunca guarda número de cartão, com ou sem separadores, mascarado ou não. */
    @Test
    public void cardNumberIsNeverStoredInAnyFormat() {
        String[] numbers = {"4111111111111111", "4111 1111 1111 1111", "4111-1111-1111-1111", "4111.1111.1111.1111", "4111/1111/1111/1111",
                "0000 0000 0000 0000", "411111******1111", "411111 ** **** 1111", "************1111", "4111_1111_1111_1111", "41 11 11 11 11 11 11 11"};
        for (int i = 0; i < numbers.length; i++) {
            StoneLedger.Entry a = start("P" + i, 1000, 500 + i, 1 + i);
            Map<String, String> m = ret(a.orderId, "k" + i);
            m.put("pan", numbers[i]);
            StoneLedger.Receive r = ledger.receive(m, 100 + i);
            assertFalse(numbers[i], r.entry.result.containsKey("pan"));
            // Conflito: o retorno diferente também chega sem o número.
            Map<String, String> other = ret(a.orderId, "other" + i);
            other.put("pan", numbers[i]);
            StoneLedger.Receive c = ledger.receive(other, 200 + i);
            assertEquals(StoneLedger.Match.CONFLICT, c.match);
            for (Map<String, String> cf : c.entry.conflicts) assertFalse(numbers[i], cf.containsKey("pan"));
        }
        assertFalse(store.data.contains("pan"));
        assertFalse(store.data.contains("4111"));
        assertFalse(store.data.contains("0000"));
    }

    /** P1-75-27: seis, 50 e mais retornos distintos; o último sempre fica recuperável depois de reiniciar. */
    @Test
    public void everyDistinctConflictingReturnIsPreservedAndSurvivesARestart() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "first"), 2);
        for (int i = 1; i <= 7; i++) ledger.receive(ret(a.orderId, "c" + i), 2 + i);
        Map<String, String> approval = ret(a.orderId, "approved");
        approval.put("nsu", "999999");
        approval.put("authorization_code", "ZZZ999");
        StoneLedger.Receive last = ledger.receive(approval, 20);
        assertEquals(StoneLedger.Match.CONFLICT, last.match);
        assertEquals(8, last.entry.conflicts.size());
        assertEquals("ZZZ999", last.entry.conflicts.get(7).get("authorization_code"));
        StoneLedger reopened = new StoneLedger(store);
        StoneLedger.Snapshot s = reopened.unresolved(21, STALE).get(0);
        assertEquals(8, s.conflicts.size());
        assertEquals("999999", s.conflicts.get(7).get("nsu"));
        // Retransmissão idêntica de qualquer um deles continua sendo duplicata.
        assertEquals(StoneLedger.Match.DUPLICATE, reopened.receive(approval, 22).match);
        assertEquals(StoneLedger.Match.DUPLICATE, reopened.receive(ret(a.orderId, "c3"), 23).match);
    }

    @Test
    public void overflowKeepsFirstAndLatestAndRefusesTheDefinitiveAck() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "first"), 2);
        int total = StoneLedger.MAX_CONFLICTS + 3;
        for (int i = 1; i <= total; i++) ledger.receive(ret(a.orderId, "c" + i), 2 + i);
        StoneLedger.Snapshot s = ledger.unresolved(999, STALE).get(0);
        assertEquals(StoneLedger.MAX_CONFLICTS, s.conflicts.size());
        assertEquals(3, s.conflictsDropped);
        assertEquals("c1", s.conflicts.get(0).get("atk"));
        assertEquals("c" + total, s.conflicts.get(StoneLedger.MAX_CONFLICTS - 1).get("atk"));
        // Evidência que não coube: o ack definitivo é recusado e a pendência continua à vista.
        assertFalse(ledger.markDelivered("A", s.rev));
        assertEquals(1, ledger.unresolved(1000, STALE).size());
        // Reinício preserva a marca; uma retransmissão do que já saiu do livro continua sendo duplicata.
        StoneLedger reopened = new StoneLedger(store);
        assertEquals(3, reopened.unresolved(1001, STALE).get(0).conflictsDropped);
        assertEquals(StoneLedger.Match.DUPLICATE, reopened.receive(ret(a.orderId, "c2"), 1002).match);
    }

    /** P2-75-32: depois da poda do resultado cru, a retransmissão idêntica continua sendo duplicata. */
    @Test
    public void identicalReturnAfterPruningIsStillADuplicate() {
        StoneLedger.Entry first = start("A", 1000, 111, 1);
        Map<String, String> original = ret(first.orderId, "first");
        original.put("nsu", "123456");
        ledger.receive(original, 2);
        assertTrue(ack("A"));
        for (int i = 0; i < StoneLedger.MAX_ENTRIES + 1; i++) {
            String req = "B" + i;
            StoneLedger.Entry e = start(req, 1000, 1000 + i, 10 + i);
            ledger.receive(ret(e.orderId, "r" + i), 11 + i);
            assertTrue(ack(req));
        }
        assertTrue(ledger.get("A").result.isEmpty()); // podado
        assertEquals(StoneLedger.Match.DUPLICATE, ledger.receive(original, 9999).match);
        assertEquals(0, ledger.unresolved(10000, STALE).size());
        // Um retorno de fato diferente continua sendo conflito.
        Map<String, String> different = ret(first.orderId, "first");
        different.put("nsu", "654321");
        assertEquals(StoneLedger.Match.CONFLICT, ledger.receive(different, 10001).match);
        // E o reinício mantém o reconhecimento.
        StoneLedger reopened = new StoneLedger(store);
        assertEquals(StoneLedger.Match.DUPLICATE, reopened.receive(original, 10002).match);
    }

    @Test
    public void snapshotsAreImmutableAndDoNotFollowLaterChanges() {
        StoneLedger.Entry a = start("A", 15000, 111, 1);
        long later = 1 + STALE + 1;
        StoneLedger.Snapshot lost = ledger.unresolved(later, STALE).get(0);
        assertEquals(StoneLedger.LOST, lost.state);
        long rev = lost.rev;
        ledger.receive(ret(a.orderId, "late"), later + 1);
        // A cópia lida antes continua inteira como era: nem estado, nem versão, nem resultado mudam.
        assertEquals(StoneLedger.LOST, lost.state);
        assertEquals(rev, lost.rev);
        assertTrue(lost.result.isEmpty());
        try {
            lost.result.put("atk", "x");
            org.junit.Assert.fail("mapa do snapshot deveria ser imutável");
        } catch (UnsupportedOperationException expected) {
            // ok
        }
        StoneLedger.Snapshot now = ledger.unresolved(later + 2, STALE).get(0);
        assertEquals(StoneLedger.RESULT, now.state);
        assertEquals("late", now.result.get("atk"));
    }

    @Test
    public void concurrentReadersNeverSeeAMixOfTwoVersions() throws Exception {
        final StoneLedger.Entry a = start("A", 15000, 111, 1);
        ledger.receive(ret(a.orderId, "v0"), 2);
        final java.util.concurrent.atomic.AtomicReference<String> bad = new java.util.concurrent.atomic.AtomicReference<>();
        final java.util.concurrent.atomic.AtomicBoolean stop = new java.util.concurrent.atomic.AtomicBoolean();
        Thread reader = new Thread(() -> {
            while (!stop.get()) {
                for (StoneLedger.Snapshot s : ledger.unresolved(10, STALE)) {
                    // Invariante de cada versão: estado conflict <=> há conflitos guardados; número de conflitos <= rev-base.
                    boolean conflict = StoneLedger.CONFLICT.equals(s.state);
                    if (conflict == s.conflicts.isEmpty()) bad.compareAndSet(null, "estado " + s.state + " com " + s.conflicts.size() + " conflitos");
                    if (!"v0".equals(s.result.get("atk"))) bad.compareAndSet(null, "resultado mudou: " + s.result);
                }
            }
        });
        reader.start();
        for (int i = 0; i < 4; i++) {
            ledger.receive(ret(a.orderId, "c" + i), 3 + i);
        }
        Thread.sleep(50);
        stop.set(true);
        reader.join();
        assertNull(bad.get(), bad.get());
        assertEquals(4, ledger.get("A").conflicts.size());
    }

    /** P1-75-33: ack cuja gravação falha não esconde a pendência: o estado e a versão voltam, nem em memória nem no disco some. */
    @Test
    public void ackWhoseWriteFailsKeepsThePendingVisibleAndRetryable() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "first"), 2);
        long rev = ledger.get("A").rev;
        store.failWrites = true;
        assertFalse(ledger.markDelivered("A", rev));
        assertEquals(1, ledger.unresolved(3, STALE).size());
        assertEquals(rev, ledger.get("A").rev);
        // O estado anterior é a fonte de verdade até uma gravação confirmar (P1-75-33 r8).
        assertTrue(ledger.hasUnsavedData());
        assertEquals(1, new StoneLedger(store).unresolved(4, STALE).size());
        store.failWrites = false;
        assertTrue(ledger.markDelivered("A", rev));
        assertEquals(0, ledger.unresolved(5, STALE).size());
    }

    /** P1-75-33 (r8): a gravação do ack falha MAS o armazenamento passa a ler o novo estado: a pendência continua visível e nada novo abre. */
    @Test
    public void failedAckThatMutatedTheStorageStillKeepsThePendingAndBlocksNewCharges() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "first"), 2);
        long rev = ledger.get("A").rev;
        store.failWrites = true;
        store.mutateOnFail = true;
        assertFalse(ledger.markDelivered("A", rev));
        // O que o disco "leria" já diz entregue, mas o livro segue pelo estado anterior.
        assertTrue(store.data.contains("state=delivered"));
        assertEquals(1, ledger.unresolved(3, STALE).size());
        assertTrue(ledger.hasUnsavedData());
        // Nenhuma cobrança nova enquanto o armazenamento estiver inconsistente.
        assertEquals(StoneLedger.Kind.STORAGE_FAILED, ledger.begin("B", 500, "credit", 222, 4, STALE, "", "").kind);
        // Reiniciar o app com o armazenamento ainda ruim lê o estado ruim; a cura é a próxima gravação boa.
        store.failWrites = false;
        assertEquals(1, ledger.unresolved(5, STALE).size());
        assertFalse(ledger.hasUnsavedData());
        assertEquals(1, new StoneLedger(store).unresolved(6, STALE).size());
        assertTrue(ledger.markDelivered("A", rev));
        assertEquals(0, ledger.unresolved(7, STALE).size());
    }

    /** P2-75-32 / P0-75-35 (r9): saturado, retorno desconhecido não vira "distinto descartado", mas invalida a conferência anterior. */
    @Test
    public void saturatedLedgerStillInvalidatesAnEarlierReviewOnUnknownReturn() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "first"), 2);
        for (int i = 1; i <= StoneLedger.MAX_FINGERPRINTS + 5; i++) ledger.receive(ret(a.orderId, "c" + i), 2 + i);
        StoneLedger.Entry before = ledger.get("A");
        assertEquals(StoneLedger.MAX_FINGERPRINTS, before.fingerprints.size());
        assertTrue(before.fpSaturated);
        int droppedBefore = before.conflictsDropped;
        // O gerente conferiu esta versão.
        StoneLedger reopened = new StoneLedger(store);
        assertTrue(reopened.get("A").fpSaturated);
        long reviewed = reopened.get("A").rev;
        // Chega retorno com outra autorização: não foi visto, a impressão saturada não o distingue de uma retransmissão.
        Map<String, String> unknown = ret(a.orderId, "outra-autorizacao");
        StoneLedger.Receive r = reopened.receive(unknown, 99999);
        assertEquals(StoneLedger.Match.CONFLICT, r.match);
        assertTrue(reopened.get("A").rev > reviewed);
        assertEquals(droppedBefore, reopened.get("A").conflictsDropped); // não afirma retorno distinto
        // O retorno mais recente ficou guardado.
        List<Map<String, String>> cs = reopened.get("A").conflicts;
        assertEquals(unknown, cs.get(cs.size() - 1));
        // A resolução da versão anterior é recusada; a conferência da nova vale.
        assertFalse(reopened.settle("A", "", reviewed, "conferido no extrato da adquirente", true));
        assertEquals(1, reopened.unresolved(100000, STALE).size());
        // A retransmissão do que já está guardado é duplicata e não mexe na versão.
        long now = reopened.get("A").rev;
        assertEquals(StoneLedger.Match.DUPLICATE, reopened.receive(unknown, 100001).match);
        assertEquals(now, reopened.get("A").rev);
        // Ack comum recusado; só a resolução do gerente, da versão atual, encerra.
        assertFalse(reopened.markDelivered("A", now));
        assertTrue(reopened.settle("A", "", now, "conferido no extrato da adquirente", true));
        assertEquals(0, reopened.unresolved(100002, STALE).size());
    }

    /** P1-75-27: depois do limite o ack comum é recusado, mas o gerente encerra com nota e o histórico fica. */
    @Test
    public void managerResolutionEndsAnOverflowedConflictKeepingTheHistory() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "first"), 2);
        int total = StoneLedger.MAX_CONFLICTS + 3;
        for (int i = 1; i <= total; i++) ledger.receive(ret(a.orderId, "c" + i), 2 + i);
        long rev = ledger.get("A").rev;
        assertFalse(ledger.markDelivered("A", rev));
        assertFalse(ledger.settle("A", "", rev, "", true));
        assertFalse(ledger.settle("A", "", rev + 1, "conferido", true));
        store.failWrites = true;
        assertFalse(ledger.settle("A", "", rev, "conferido no extrato", true));
        assertEquals(1, ledger.unresolved(1000, STALE).size());
        store.failWrites = false;
        assertTrue(ledger.settle("A", "", rev, "conferido no extrato da adquirente", true));
        assertEquals(0, ledger.unresolved(1001, STALE).size());
        StoneLedger reopened = new StoneLedger(store);
        StoneLedger.Entry kept = reopened.get("A");
        assertEquals(StoneLedger.MAX_CONFLICTS, kept.conflicts.size());
        assertEquals(3, kept.conflictsDropped);
        assertEquals("conferido no extrato da adquirente", kept.resolution);
        assertEquals(0, reopened.unresolved(1002, STALE).size());
    }

    /** P2-75-32: mais de 250 retornos distintos, reinício e retransmissão de um que saiu da lista: continua duplicata. */
    @Test
    public void retransmissionOfAReturnPrunedFromTheListIsStillADuplicateAfterManyReturnsAndARestart() {
        StoneLedger.Entry a = start("A", 1000, 111, 1);
        ledger.receive(ret(a.orderId, "first"), 2);
        for (int i = 1; i <= 260; i++) ledger.receive(ret(a.orderId, "c" + i), 2 + i);
        int dropped = ledger.get("A").conflictsDropped;
        assertEquals(260 - StoneLedger.MAX_CONFLICTS, dropped);
        StoneLedger reopened = new StoneLedger(store);
        assertEquals(StoneLedger.Match.DUPLICATE, reopened.receive(ret(a.orderId, "c5"), 400).match);
        assertEquals(StoneLedger.Match.DUPLICATE, reopened.receive(ret(a.orderId, "c205"), 401).match);
        assertEquals(dropped, reopened.get("A").conflictsDropped);
    }

    // ---- Rodada 12: encerramento por identidade e versão (P0-75-38, P1-75-37) e markOpened transacional (P1-75-39) ----

    private StoneLedger.Entry startKeyed(String req, String key, long order, long now) {
        StoneLedger.Begin b = ledger.begin(req, 1000, "credit", order, now, STALE, key, "comanda-1");
        assertEquals(StoneLedger.Kind.NEW, b.kind);
        assertTrue(ledger.markOpened(req, "com.stone.pay"));
        return b.entry;
    }

    /** O encerramento só vale para a operação com o MESMO id e a MESMA chave, na versão conferida. */
    @Test
    public void settleNeedsTheSameIdKeyAndVersion() {
        StoneLedger.Entry a = startKeyed("A", "chave-A", 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        long rev = ledger.get("A").rev;
        assertFalse(ledger.settle("A", "outra-chave", rev, "conferido", false));
        assertFalse(ledger.settle("B", "chave-A", rev, "conferido", false));
        assertFalse(ledger.settle("", "chave-A", rev, "conferido", false));
        assertFalse(ledger.settle("A", "chave-A", rev - 1, "conferido", false));
        assertFalse(ledger.settle("A", "chave-A", rev + 1, "conferido", false));
        assertFalse(ledger.settle("A", "chave-A", rev, "  ", false));
        assertEquals(1, ledger.unresolved(3, STALE).size());
        assertEquals(0, ledger.status("A", "chave-A").resolvedRev);
        assertTrue(ledger.settle("A", "chave-A", rev, "conferido no extrato", false));
        assertEquals(0, ledger.unresolved(4, STALE).size());
        StoneLedger.Status st = new StoneLedger(store).status("A", "chave-A");
        assertEquals(rev, st.resolvedRev);
        assertEquals(rev + 1, st.rev);
        assertEquals(StoneLedger.DELIVERED, st.state);
        assertTrue(st.durable);
    }

    /** P1-75-37: operação conhecida e com ack comum NÃO é encerramento confirmado; só settle() grava a versão encerrada. */
    @Test
    public void aKnownOperationWithoutSettleHasNoConfirmedResolution() {
        StoneLedger.Entry a = startKeyed("A", "chave-A", 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        long rev = ledger.get("A").rev;
        assertTrue(ledger.markDelivered("A", rev));
        assertNotNull(ledger.findExisting("A", "chave-A"));
        StoneLedger.Status st = ledger.status("A", "chave-A");
        assertEquals(0, st.resolvedRev);
        assertEquals(rev + 1, st.rev);
        // A consulta pela chave (sem id) acha a mesma operação; operação desconhecida não é achada.
        assertEquals("A", ledger.status("", "chave-A").id);
        assertNull(ledger.status("Z", "chave-A"));
        assertNull(ledger.status("", "chave-Z"));
        // Depois do ack daquela versão, sem nada novo, o encerramento confirma a MESMA versão (sem mexer na versão atual).
        assertTrue(ledger.settle("A", "chave-A", rev, "conferido no extrato", false));
        st = ledger.status("A", "chave-A");
        assertEquals(rev, st.resolvedRev);
        assertEquals(rev + 1, st.rev);
        assertTrue(ledger.settle("A", "chave-A", rev, "de novo", false)); // idempotente
    }

    /** P0-75-38: retorno tardio ENTRE o ack e o encerramento: o encerramento da versão antiga é recusado. */
    @Test
    public void aLateReturnBeforeSettleRefusesTheOldVersion() {
        StoneLedger.Entry a = startKeyed("A", "chave-A", 111, 1);
        ledger.unresolved(1 + STALE, STALE); // sem retorno: perdida
        long rev = ledger.get("A").rev;
        assertTrue(ledger.markDelivered("A", rev)); // o app gravou a trava
        assertEquals(StoneLedger.Match.MATCHED, ledger.receive(ret(a.orderId, "aprovada-tarde"), 2 + STALE).match);
        assertFalse(ledger.settle("A", "chave-A", rev, "conferido: não cobrado", true));
        assertEquals(0, ledger.status("A", "chave-A").resolvedRev);
        assertEquals(1, ledger.unresolved(3 + STALE, STALE).size());
    }

    /** P0-75-38: retorno tardio DEPOIS do encerramento (pedido ao servidor em andamento): a confirmação deixa de valer. */
    @Test
    public void aLateReturnAfterSettleIsSeenByTheConfirmation() {
        StoneLedger.Entry a = startKeyed("A", "chave-A", 111, 1);
        ledger.receive(ret(a.orderId, "incerto"), 2);
        long rev = ledger.get("A").rev;
        assertTrue(ledger.settle("A", "chave-A", rev, "conferido: não cobrado", false));
        StoneLedger.Status ok = ledger.status("A", "chave-A");
        assertTrue(ok.resolvedRev == rev && ok.rev == rev + 1 && ok.durable);
        // A Stone devolve uma aprovação enquanto o servidor ainda responde.
        assertEquals(StoneLedger.Match.CONFLICT, ledger.receive(ret(a.orderId, "aprovada-tarde"), 3).match);
        StoneLedger.Status late = ledger.status("A", "chave-A");
        assertEquals(StoneLedger.CONFLICT, late.state);
        assertEquals(rev + 2, late.rev); // não é mais "a versão seguinte à encerrada"
        assertEquals(1, ledger.unresolved(4, STALE).size());
        // A versão antiga não encerra de novo; a nova (conferida) encerra.
        assertFalse(ledger.settle("A", "chave-A", rev, "de novo", true));
        assertTrue(ledger.settle("A", "chave-A", rev + 2, "conferido de novo", false));
        assertEquals(rev + 2, ledger.status("A", "chave-A").resolvedRev);
    }

    /** Cobrança que a Stone ainda não devolveu não encerra; evidência incompleta só encerra com o gerente. */
    @Test
    public void settleRefusesAnOpenChargeAndNeedsTheManagerForIncompleteEvidence() {
        StoneLedger.Entry a = startKeyed("A", "chave-A", 111, 1);
        assertFalse(ledger.settle("A", "chave-A", ledger.get("A").rev, "conferido", true));
        assertEquals(StoneLedger.STARTED, ledger.status("A", "chave-A").state);
        ledger.receive(ret(a.orderId, "first"), 2);
        for (int i = 1; i <= StoneLedger.MAX_CONFLICTS + 3; i++) ledger.receive(ret(a.orderId, "c" + i), 2 + i);
        long rev = ledger.get("A").rev;
        assertFalse(ledger.settle("A", "chave-A", rev, "conferido", false));
        assertEquals(1, ledger.unresolved(1000, STALE).size());
        assertTrue(ledger.settle("A", "chave-A", rev, "gerente conferiu no extrato", true));
        // Já encerrada pelo gerente nesta versão: a confirmação repetida não pede o gerente de novo.
        assertTrue(ledger.settle("A", "chave-A", rev, "confirmação", false));
    }

    /** Falha de gravação no encerramento: nada muda, a pendência continua visível e a consulta não confirma. */
    @Test
    public void settleIsTransactionalWhenStorageFails() {
        StoneLedger.Entry a = startKeyed("A", "chave-A", 111, 1);
        ledger.receive(ret(a.orderId, "x"), 2);
        long rev = ledger.get("A").rev;
        store.failWrites = true;
        store.mutateOnFail = true;
        assertFalse(ledger.settle("A", "chave-A", rev, "conferido", false));
        StoneLedger.Status st = ledger.status("A", "chave-A");
        assertEquals(StoneLedger.RESULT, st.state);
        assertEquals(rev, st.rev);
        assertEquals(0, st.resolvedRev);
        assertFalse(st.durable);
        assertEquals(1, ledger.unresolved(3, STALE).size());
        // Encerrada só na memória também não confirma: o ack passa quando o disco volta, e aí a consulta diz "gravado".
        store.failWrites = false;
        assertTrue(ledger.settle("A", "chave-A", rev, "conferido", false));
        assertTrue(ledger.status("A", "chave-A").durable);
        assertEquals(rev, new StoneLedger(store).status("A", "chave-A").resolvedRev);
    }

    /** Armazenamento que falha só na gravação número `failAt` (1 = a primeira). */
    static final class FailNthStore implements StoneLedger.Store {
        String data = "";
        int writes;
        int failAt;
        boolean mutateOnFail;

        @Override
        public String read() {
            return data;
        }

        @Override
        public boolean write(String all) {
            writes++;
            if (writes == failAt) {
                if (mutateOnFail) data = all;
                return false;
            }
            data = all;
            return true;
        }
    }

    /** P1-75-39: a gravação falha SÓ em markOpened: a cobrança não abre, não fica "possivelmente iniciada" e não vira pendência. */
    @Test
    public void storageFailureOnlyInMarkOpenedLeavesNoPendingCharge() {
        for (boolean mutate : new boolean[] { false, true }) {
            FailNthStore st = new FailNthStore();
            st.failAt = 2; // 1 = begin, 2 = markOpened
            st.mutateOnFail = mutate;
            StoneLedger l = new StoneLedger(st);
            StoneLedger.Begin b = l.begin("A", 1000, "credit", 111, 1, STALE, "chave-A", "comanda-1");
            assertEquals(StoneLedger.Kind.NEW, b.kind);
            assertFalse(l.markOpened("A", "com.stone.pay")); // quem chama NÃO abre o app da Stone
            assertFalse(l.get("A").opened); // o livro não diz "aberta"
            l.discardNotOpened("A"); // o que o StoneBridge faz antes de devolver TF_STORAGE
            assertNull(l.get("A"));
            assertNull(l.findExisting("A", "chave-A")); // não é operação iniciada: known() = false
            assertNull(l.status("A", "chave-A"));
            assertEquals(0, l.unresolved(1 + 10 * STALE, STALE).size()); // nenhuma pendência, nem depois do prazo
            assertFalse(l.hasUnsavedData());
            // A maquininha não fica ocupada e a mesma cobrança pode ser tentada de novo.
            StoneLedger.Begin again = l.begin("A", 1000, "credit", 222, 2, STALE, "chave-A", "comanda-1");
            assertEquals(StoneLedger.Kind.NEW, again.kind);
            assertTrue(l.markOpened("A", "com.stone.pay"));
        }
    }

    /** P1-75-39: o disco continua falhando depois de markOpened e o processo morre: o que ficou gravado não vira pendência. */
    @Test
    public void aChargeNeverOpenedLeftOnDiskIsNotAPendingChargeAfterRestart() {
        MemStore disk = new MemStore();
        StoneLedger l = new StoneLedger(disk);
        assertEquals(StoneLedger.Kind.NEW, l.begin("A", 1000, "credit", 111, 1, STALE, "chave-A", "comanda-1").kind);
        disk.failWrites = true; // daqui em diante nada grava: o disco fica com a cobrança "started", nunca aberta
        assertFalse(l.markOpened("A", "com.stone.pay"));
        l.discardNotOpened("A");
        assertTrue(l.hasUnsavedData());
        assertEquals(0, l.unresolved(2, STALE).size());
        // Enquanto o disco não grava, nenhuma cobrança nova abre.
        assertEquals(StoneLedger.Kind.STORAGE_FAILED, l.begin("B", 500, "debit", 222, 3, STALE, "chave-B", "comanda-1").kind);
        // Processo novo, disco bom de novo, com o conteúdo antigo.
        assertTrue(disk.data.contains("id=A"));
        disk.failWrites = false;
        StoneLedger reopened = new StoneLedger(disk);
        assertNull(reopened.findExisting("A", "chave-A"));
        assertNull(reopened.status("A", "chave-A"));
        assertEquals(0, reopened.unresolved(1 + 10 * STALE, STALE).size());
        assertFalse(disk.data.contains("id=A")); // saiu do disco na primeira leitura
        assertEquals(StoneLedger.Kind.NEW, reopened.begin("B", 500, "debit", 222, 4, STALE, "chave-B", "comanda-1").kind);
    }

    /** O contrário continua valendo: cobrança marcada como aberta e sem retorno é pendência (pode ter sido cobrada). */
    @Test
    public void aChargeMarkedOpenedStillBecomesPendingAfterRestart() {
        startKeyed("A", "chave-A", 111, 1);
        StoneLedger reopened = new StoneLedger(store);
        assertNotNull(reopened.findExisting("A", "chave-A"));
        assertEquals(StoneLedger.Kind.BUSY, reopened.begin("B", 500, "debit", 222, 2, STALE, "chave-B", "comanda-1").kind);
        List<StoneLedger.Snapshot> u = reopened.unresolved(1 + STALE, STALE);
        assertEquals(1, u.size());
        assertEquals(StoneLedger.LOST, u.get(0).state);
    }
}

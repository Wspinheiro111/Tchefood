package food.tche.smartpos;

import java.io.UnsupportedEncodingException;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Livro-razão durável das cobranças da Stone (DeepLink). Java puro, sem Android: o StoneBridge o liga ao
 * SharedPreferences e os testes (StoneLedgerTest) o rodam com um armazenamento em memória.
 *
 * Regras (auditoria #75, P0-01, P0-03 e P0-04):
 *  - cada cobrança tem uma chave única `order_id` (número aleatório de 63 bits, enviado no DeepLink e devolvido pela
 *    Stone). O resultado só vai para a cobrança cujo order_id ele traz. Sem order_id, ou com um desconhecido, o
 *    resultado fica "unmatched" e nunca é entregue a cobrança nenhuma;
 *  - o resultado é gravado ANTES de qualquer entrega; "delivered" só depois de a página confirmar o recebimento;
 *  - uma request_id que já esteve no livro nunca abre outra cobrança (sobrevive a reinício e a expiração);
 *  - só um order_id recebe resultado uma vez: repetição do mesmo retorno é ignorada;
 *  - nada aqui apaga evidência: os registros só saem do livro quando passam de MAX_ENTRIES e já foram entregues.
 */
final class StoneLedger {

    interface Store {
        String read();

        /** true só quando gravou de forma durável (commit() do SharedPreferences). */
        boolean write(String all);
    }

    static final String STARTED = "started";
    static final String RESULT = "result";
    static final String DELIVERED = "delivered";
    static final String LOST = "lost";
    /** Cobrança sem retorno que o operador conferiu: sai da lista, mas um retorno tardio ainda é aceito. */
    static final String LOST_ACKED = "lost_acked";
    static final String UNMATCHED = "unmatched";

    /** Acima disso, o resultado cru das cobranças já entregues é descartado (fica só o rastro do request_id). */
    static final int MAX_ENTRIES = 500;
    /**
     * Rastros (request_id e chave da operação já usados) NUNCA saem do livro (P0-75-12): reenviar uma operação antiga,
     * mesmo depois de anos, continua sendo repetição. Custo: ~150 bytes por cobrança (~8 MB por ano a 150 cobranças/dia).
     */

    static final class Entry {
        String id = "";
        String orderId = "";
        String state = STARTED;
        long amountCents;
        String type = "";
        long startedAt;
        String pkg = "";
        /** Chave da operação financeira do app (uma por tentativa de pagamento) e a comanda a que pertence. */
        String idemKey = "";
        String orderRef = "";
        /** Itens da mesa "por item" que a cobrança quitaria (ids separados por vírgula), para recuperar depois de reiniciar. */
        String itemIds = "";
        boolean opened;
        /** Sobe a cada mudança de estado/resultado: o ack só vale para a versão que o app conferiu (P0-75-20). */
        long rev = 1;
        final Map<String, String> result = new LinkedHashMap<>();
    }

    enum Kind { NEW, REPEATED, BUSY, STORAGE_FAILED }

    static final class Begin {
        final Kind kind;
        final Entry entry;

        Begin(Kind kind, Entry entry) {
            this.kind = kind;
            this.entry = entry;
        }
    }

    enum Match { MATCHED, DUPLICATE, UNMATCHED }

    static final class Receive {
        final Match match;
        final Entry entry;
        /** false = o resultado chegou mas o disco não gravou: entregar mesmo assim e avisar. */
        final boolean persisted;

        Receive(Match match, Entry entry, boolean persisted) {
            this.match = match;
            this.entry = entry;
            this.persisted = persisted;
        }
    }

    private static StoneLedger shared;

    /**
     * O livro é UM por processo: recriar a ponte (Activity nova) reaproveita a mesma instância e, com ela, a evidência
     * que o disco ainda não gravou (P0-75-14). Morte do processo continua perdendo o que só está na memória: a
     * cobrança sem desfecho vira "lost" no próximo início e o gerente a confere (nunca é liberada sozinha).
     */
    static synchronized StoneLedger shared(Store store) {
        if (shared == null) shared = new StoneLedger(store);
        return shared;
    }

    private final Store store;
    private int unmatchedSeq;
    /** Última gravação falhou: o que está aqui é a única cópia e é regravado a cada operação. */
    private List<Entry> unsavedCache;

    StoneLedger(Store store) {
        this.store = store;
    }

    // ---- API -----------------------------------------------------------------------------------------------

    /** Abre a cobrança no livro ANTES de abrir o app da Stone. */
    synchronized Begin begin(String requestId, long amountCents, String type, long orderIdCandidate, long now, long staleMs,
            String idemKey, String orderRef) {
        return begin(requestId, amountCents, type, orderIdCandidate, now, staleMs, idemKey, orderRef, "");
    }

    synchronized Begin begin(String requestId, long amountCents, String type, long orderIdCandidate, long now, long staleMs,
            String idemKey, String orderRef, String itemIds) {
        List<Entry> all = load();
        expire(all, now, staleMs);
        // Operação que já existe vem ANTES de qualquer falha local: nunca vira "não iniciada" (P0-75-21).
        Entry existing = findExistingIn(all, requestId, idemKey);
        if (existing != null) return new Begin(Kind.REPEATED, existing);
        // Sem armazenamento confiável não há como garantir a recuperação: nenhuma cobrança nova.
        if (unsavedCache != null && !save(all)) return new Begin(Kind.STORAGE_FAILED, null);
        for (Entry e : all) {
            if (STARTED.equals(e.state)) return new Begin(Kind.BUSY, e);
        }
        long order = orderIdCandidate <= 0 ? 1 : orderIdCandidate;
        while (orderTaken(all, Long.toString(order))) order = order == Long.MAX_VALUE ? 1 : order + 1;
        Entry n = new Entry();
        n.id = requestId;
        n.orderId = Long.toString(order);
        n.amountCents = amountCents;
        n.type = type;
        n.idemKey = idemKey == null ? "" : idemKey;
        n.orderRef = orderRef == null ? "" : orderRef;
        n.itemIds = itemIds == null ? "" : itemIds;
        n.startedAt = now;
        all.add(n);
        prune(all);
        if (!save(all)) return new Begin(Kind.STORAGE_FAILED, n);
        return new Begin(Kind.NEW, n);
    }

    /** A operação (request_id ou chave financeira) que já esteve no livro, ou null. */
    synchronized Entry findExisting(String requestId, String idemKey) {
        return findExistingIn(load(), requestId, idemKey);
    }

    private static Entry findExistingIn(List<Entry> all, String requestId, String idemKey) {
        for (Entry e : all) {
            if (requestId != null && !requestId.isEmpty() && e.id.equals(requestId)) return e;
            // A mesma operação financeira reenviada com outra request_id também é repetição.
            if (idemKey != null && !idemKey.isEmpty() && idemKey.equals(e.idemKey)) return e;
        }
        return null;
    }

    /** O app da Stone foi aberto de verdade (pacote conferido). */
    synchronized boolean markOpened(String requestId, String pkg) {
        List<Entry> all = load();
        Entry e = find(all, requestId);
        if (e == null) return false;
        e.opened = true;
        e.pkg = pkg == null ? "" : pkg;
        return save(all);
    }

    /** O app da Stone nem abriu: nada foi cobrado, a cobrança sai do livro. Só vale para a que ainda não abriu. */
    synchronized void discardNotOpened(String requestId) {
        List<Entry> all = load();
        Entry e = find(all, requestId);
        if (e == null || e.opened || !STARTED.equals(e.state)) return;
        all.remove(e);
        save(all);
    }

    /** Um retorno de pagamento da Stone. `params` são os parâmetros crus da URL de retorno. */
    synchronized Receive receive(Map<String, String> params, long now) {
        List<Entry> all = load();
        String order = params.get("order_id");
        Entry hit = null;
        if (order != null && !order.trim().isEmpty()) {
            for (Entry e : all) {
                if (order.trim().equals(e.orderId)) {
                    hit = e;
                    break;
                }
            }
        }
        if (hit == null) {
            Entry u = new Entry();
            u.id = "u-" + now + "-" + (++unmatchedSeq);
            u.state = UNMATCHED;
            u.rev = 1;
            u.startedAt = now;
            u.result.putAll(params);
            all.add(u);
            prune(all);
            return new Receive(Match.UNMATCHED, u, save(all));
        }
        if (!STARTED.equals(hit.state) && !LOST.equals(hit.state) && !LOST_ACKED.equals(hit.state)) {
            // Mesmo retorno de novo (ou outro com o mesmo order_id): não vale segunda vez.
            return new Receive(Match.DUPLICATE, hit, true);
        }
        hit.state = RESULT;
        hit.rev++;
        hit.result.clear();
        hit.result.putAll(params);
        return new Receive(Match.MATCHED, hit, save(all));
    }

    /**
     * O app guardou o desfecho da versão `expectedRev` do resultado. Se o resultado mudou desde a leitura (retorno tardio
     * entre a leitura e o ack), o ack é recusado e a pendência volta a aparecer (P0-75-20).
     */
    synchronized boolean markDelivered(String id, long expectedRev) {
        List<Entry> all = load();
        Entry e = find(all, id);
        if (e == null) return false;
        if (e.rev != expectedRev) return false;
        if (RESULT.equals(e.state) || UNMATCHED.equals(e.state)) e.state = DELIVERED;
        else if (LOST.equals(e.state)) e.state = LOST_ACKED; // ainda não chegou resposta: o retorno tardio não pode ser descartado
        else return true; // já entregue/conferido: nada a mudar
        e.rev++;
        return save(all);
    }

    /** O que ainda não foi entregue a uma cobrança: resultado sem dono, resultado não recebido, cobrança sem retorno. */
    synchronized List<Entry> unresolved(long now, long staleMs) {
        List<Entry> all = load();
        if (expire(all, now, staleMs) || unsavedCache != null) save(all);
        List<Entry> out = new ArrayList<>();
        for (Entry e : all) {
            if (RESULT.equals(e.state) || LOST.equals(e.state) || UNMATCHED.equals(e.state)) out.add(e);
        }
        return out;
    }

    synchronized Entry get(String id) {
        return find(load(), id);
    }

    // ---- interno -------------------------------------------------------------------------------------------

    private static boolean orderTaken(List<Entry> all, String order) {
        for (Entry e : all) {
            if (order.equals(e.orderId)) return true;
        }
        return false;
    }

    private static Entry find(List<Entry> all, String id) {
        for (Entry e : all) {
            if (e.id.equals(id)) return e;
        }
        return null;
    }

    private static boolean expire(List<Entry> all, long now, long staleMs) {
        boolean changed = false;
        for (Entry e : all) {
            if (STARTED.equals(e.state) && now - e.startedAt >= staleMs) {
                e.state = LOST;
                e.rev++;
                changed = true;
            }
        }
        return changed;
    }

    /**
     * Passou do limite: o resultado cru de quem já foi entregue sai, mas o request_id e a chave da operação continuam
     * (rastro), porque são eles que impedem abrir outra cobrança com o mesmo pedido. Nunca sai resultado não entregue, perdido ou sem dono.
     */
    private static void prune(List<Entry> all) {
        int withResult = 0;
        for (Entry e : all) {
            if (DELIVERED.equals(e.state) && !e.result.isEmpty()) withResult++;
        }
        while (withResult > MAX_ENTRIES) {
            Entry oldest = null;
            for (Entry e : all) {
                if (DELIVERED.equals(e.state) && !e.result.isEmpty() && (oldest == null || e.startedAt < oldest.startedAt)) oldest = e;
            }
            if (oldest == null) break;
            oldest.result.clear();
            withResult--;
        }
    }

    /** true enquanto o disco não aceitou a última gravação (a evidência está só na memória). */
    synchronized boolean hasUnsavedData() {
        return unsavedCache != null;
    }

    private List<Entry> load() {
        if (unsavedCache != null) return unsavedCache;
        List<Entry> all = new ArrayList<>();
        String raw = store.read();
        if (raw == null || raw.isEmpty()) return all;
        for (String line : raw.split("\n")) {
            if (line.isEmpty()) continue;
            Entry e = new Entry();
            for (String pair : line.split("&")) {
                int i = pair.indexOf('=');
                if (i < 0) continue;
                String k = dec(pair.substring(0, i));
                String v = dec(pair.substring(i + 1));
                switch (k) {
                    case "id": e.id = v; break;
                    case "order": e.orderId = v; break;
                    case "state": e.state = v; break;
                    case "amount": e.amountCents = parseLong(v); break;
                    case "type": e.type = v; break;
                    case "at": e.startedAt = parseLong(v); break;
                    case "pkg": e.pkg = v; break;
                    case "idem": e.idemKey = v; break;
                    case "oref": e.orderRef = v; break;
                    case "items": e.itemIds = v; break;
                    case "opened": e.opened = "1".equals(v); break;
                    case "rev": e.rev = Math.max(1, parseLong(v)); break;
                    default:
                        if (k.startsWith("r.")) e.result.put(k.substring(2), v);
                }
            }
            all.add(e);
        }
        return all;
    }

    private boolean save(List<Entry> all) {
        StringBuilder sb = new StringBuilder();
        for (Entry e : all) {
            put(sb, "id", e.id);
            put(sb, "order", e.orderId);
            put(sb, "state", e.state);
            put(sb, "amount", Long.toString(e.amountCents));
            put(sb, "type", e.type);
            put(sb, "at", Long.toString(e.startedAt));
            put(sb, "pkg", e.pkg);
            put(sb, "idem", e.idemKey);
            put(sb, "oref", e.orderRef);
            put(sb, "items", e.itemIds);
            put(sb, "opened", e.opened ? "1" : "0");
            put(sb, "rev", Long.toString(e.rev));
            for (Map.Entry<String, String> r : e.result.entrySet()) put(sb, "r." + r.getKey(), r.getValue() == null ? "" : r.getValue());
            sb.append('\n');
        }
        boolean ok = store.write(sb.toString());
        unsavedCache = ok ? null : all;
        return ok;
    }

    private static void put(StringBuilder sb, String k, String v) {
        if (sb.length() > 0 && sb.charAt(sb.length() - 1) != '\n') sb.append('&');
        sb.append(enc(k)).append('=').append(enc(v));
    }

    private static long parseLong(String v) {
        try {
            return Long.parseLong(v);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String dec(String s) {
        try {
            return URLDecoder.decode(s, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }
}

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
 *  - só um order_id recebe resultado uma vez: a retransmissão IDÊNTICA do mesmo retorno é ignorada; um retorno
 *    DIFERENTE para o mesmo order_id nunca é descartado: fica guardado como conflito, sobe a versão (rev) e vai
 *    para conferência (estado "conflict"), sem registrar outro pagamento sozinho (P1-75-27);
 *  - só entram no livro os campos da lista de permissões (ALLOWED): PAN completo, PIN, CVV e o resto são descartados
 *    antes de qualquer gravação ou entrega (P2-75-29);
 *  - nada some do livro: os rastros (request_id, chave da operação) são permanentes; só o resultado cru das cobranças
 *    já entregues passa a ser descartado quando excede MAX_ENTRIES (a evidência delas já está no pagamento/trava);
 *  - quem lê (unresolved, receive) recebe Snapshot: cópia imutável feita dentro da seção sincronizada, nunca o
 *    objeto vivo do livro (P0-75-20).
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
    /** Retorno diferente do já guardado para o mesmo order_id: nada é descartado, o gerente confere (P1-75-27). */
    static final String CONFLICT = "conflict";
    /**
     * No máximo estes retornos DISTINTOS ficam guardados por cobrança (retransmissão idêntica não conta). Passou disso, o
     * primeiro e o mais recente ficam, o do meio sai (só a impressão digital dele permanece) e `conflictsDropped` sobe: com
     * evidência não preservada o ack definitivo é recusado e a pendência continua visível (P1-75-27).
     */
    static final int MAX_CONFLICTS = 50;
    /** Limite das impressões digitais guardadas por cobrança (para reconhecer retransmissões depois da poda). */
    static final int MAX_FINGERPRINTS = 2000;

    /** Campos do retorno da Stone que o livro aceita; tudo o mais (PIN, CVV, PAN completo...) é descartado. */
    private static final java.util.Set<String> ALLOWED = new java.util.HashSet<>(java.util.Arrays.asList(
            "order_id", "code", "success", "reason", "response_code", "message", "atk", "itk", "nsu", "authorization_code",
            "brand", "amount", "type", "installment_count", "authorization_date_time", "entry_mode"));
    private static final int MAX_VALUE_LEN = 256;

    /** Só os campos permitidos, com tamanho limitado. Número de cartão (pan) nunca entra, mascarado ou não (P2-75-29). */
    static Map<String, String> sanitize(Map<String, String> params) {
        Map<String, String> out = new LinkedHashMap<>();
        for (Map.Entry<String, String> p : params.entrySet()) {
            String k = p.getKey();
            String v = p.getValue();
            if (k == null || v == null || !ALLOWED.contains(k)) continue;
            if (v.length() > MAX_VALUE_LEN) v = v.substring(0, MAX_VALUE_LEN);
            out.put(k, v);
        }
        return out;
    }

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
        /** Retornos diferentes do primeiro, recebidos depois para o mesmo order_id (P1-75-27). */
        final List<Map<String, String>> conflicts = new ArrayList<>();
        /** Retornos distintos que passaram do limite e não puderam ficar guardados (só a impressão digital resta). */
        int conflictsDropped;
        /** Alguma impressão digital não coube (limite): o livro não distingue mais retransmissão de retorno novo (P2-75-32). */
        boolean fpSaturated;
        /** Impressões digitais (SHA-256) de todo retorno já recebido para esta cobrança: sobrevivem à poda do resultado cru. */
        final java.util.LinkedHashSet<String> fingerprints = new java.util.LinkedHashSet<>();
        /** Nota do encerramento (settle): quem liberou e por quê. O histórico de conflitos fica. */
        String resolution = "";
        /** Versão (a que o app conferiu) confirmada pelo último ack ou encerramento. 0 = nenhuma. */
        long ackRev;
        /** Versão cujo encerramento para liberar a trava foi confirmado por settle(). 0 = nenhuma (P1-75-37). */
        long resolvedRev;
    }

    /** Resposta de status(): o que o livro sabe de uma operação, lido dentro da seção sincronizada. */
    static final class Status {
        final String id;
        final String idemKey;
        final String state;
        final long rev;
        final long resolvedRev;
        /** false = a última gravação falhou: o que está aqui ainda não é durável. */
        final boolean durable;

        Status(Entry e, boolean durable) {
            this.id = e.id;
            this.idemKey = e.idemKey;
            this.state = e.state;
            this.rev = e.rev;
            this.resolvedRev = e.resolvedRev;
            this.durable = durable;
        }
    }

    /** Cópia imutável de uma cobrança, feita dentro da seção sincronizada do livro (P0-75-20). */
    static final class Snapshot {
        final String id;
        final String orderId;
        final String state;
        final long amountCents;
        final String type;
        final String idemKey;
        final String orderRef;
        final String itemIds;
        final long rev;
        final Map<String, String> result;
        final List<Map<String, String>> conflicts;
        final int conflictsDropped;
        final boolean fpSaturated;
        /** O disco não gravou a última mudança: este é o único exemplar da evidência. */
        final boolean storageFailed;

        Snapshot(Entry e, boolean storageFailed) {
            this.id = e.id;
            this.orderId = e.orderId;
            this.state = e.state;
            this.amountCents = e.amountCents;
            this.type = e.type;
            this.idemKey = e.idemKey;
            this.orderRef = e.orderRef;
            this.itemIds = e.itemIds;
            this.rev = e.rev;
            this.result = java.util.Collections.unmodifiableMap(new LinkedHashMap<>(e.result));
            List<Map<String, String>> cs = new ArrayList<>();
            for (Map<String, String> c : e.conflicts) cs.add(java.util.Collections.unmodifiableMap(new LinkedHashMap<>(c)));
            this.conflicts = java.util.Collections.unmodifiableList(cs);
            this.conflictsDropped = e.conflictsDropped;
            this.fpSaturated = e.fpSaturated;
            this.storageFailed = storageFailed;
        }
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

    enum Match { MATCHED, DUPLICATE, UNMATCHED, CONFLICT }

    static final class Receive {
        final Match match;
        /** Cópia do estado logo depois desta operação (nunca o objeto vivo do livro). */
        final Snapshot entry;
        /** false = o resultado chegou mas o disco não gravou: entregar mesmo assim e avisar. */
        final boolean persisted;

        Receive(Match match, Snapshot entry, boolean persisted) {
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
    /**
     * Cobranças que este processo abriu no livro e ainda não marcou como abertas (entre begin e markOpened). Uma cobrança
     * "started" que nunca foi marcada como aberta e não está aqui (processo anterior, ou a gravação de markOpened falhou)
     * nunca teve o DeepLink enviado: nada foi cobrado, e ela não vira pendência nem segura a maquininha (P1-75-39).
     */
    private final java.util.Set<String> opening = new java.util.HashSet<>();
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
        dropNeverOpened(all);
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
        opening.add(n.id);
        if (!save(all)) return new Begin(Kind.STORAGE_FAILED, n);
        return new Begin(Kind.NEW, n);
    }

    /** A operação (request_id ou chave financeira) que já esteve no livro, ou null. */
    synchronized Entry findExisting(String requestId, String idemKey) {
        Entry e = findExistingIn(load(), requestId, idemKey);
        // Cobrança que nunca chegou a abrir o app da Stone (e não está sendo aberta agora) não é operação iniciada.
        return e != null && neverOpened(e) ? null : e;
    }

    private boolean neverOpened(Entry e) {
        return STARTED.equals(e.state) && !e.opened && !opening.contains(e.id);
    }

    /** Tira do livro as cobranças que nunca abriram o app da Stone (nada foi cobrado). true = mudou. */
    private boolean dropNeverOpened(List<Entry> all) {
        boolean changed = false;
        for (java.util.Iterator<Entry> it = all.iterator(); it.hasNext();) {
            if (neverOpened(it.next())) {
                it.remove();
                changed = true;
            }
        }
        return changed;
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
        boolean wasOpened = e.opened;
        String oldPkg = e.pkg;
        e.opened = true;
        e.pkg = pkg == null ? "" : pkg;
        if (save(all)) {
            opening.remove(requestId);
            return true;
        }
        // TRANSACIONAL (P1-75-39): a gravação falhou ANTES de o DeepLink sair, então a cobrança NÃO foi aberta. O livro
        // volta a dizer isso (em memória, que é a fonte de verdade até uma gravação confirmar): quem chama descarta a
        // cobrança (discardNotOpened) e nada fica como "possivelmente iniciada".
        e.opened = wasOpened;
        e.pkg = oldPkg;
        return false;
    }

    /** O app da Stone nem abriu: nada foi cobrado, a cobrança sai do livro. Só vale para a que ainda não abriu. */
    synchronized void discardNotOpened(String requestId) {
        List<Entry> all = load();
        opening.remove(requestId);
        Entry e = find(all, requestId);
        if (e == null || e.opened || !STARTED.equals(e.state)) return;
        all.remove(e);
        // Se o disco recusar de novo, a cópia sem a cobrança fica em memória e é regravada na próxima operação; se o
        // processo morrer antes, o disco ainda tem a cobrança como "started" nunca aberta, e a leitura a descarta.
        save(all);
    }

    /** Um retorno de pagamento da Stone. `rawParams` são os parâmetros crus da URL de retorno (só os permitidos entram). */
    synchronized Receive receive(Map<String, String> rawParams, long now) {
        Map<String, String> params = sanitize(rawParams);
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
            boolean ok = save(all);
            return new Receive(Match.UNMATCHED, new Snapshot(u, !ok), ok);
        }
        if (!STARTED.equals(hit.state) && !LOST.equals(hit.state) && !LOST_ACKED.equals(hit.state)) {
            // Só a retransmissão IDÊNTICA é duplicata. Um retorno diferente (ex.: incerto e depois aprovado, ou outra
            // autorização) é evidência nova: nunca é descartada nem registra pagamento sozinha (P1-75-27).
            String fp = fingerprint(params);
            if (hit.fingerprints.contains(fp)) return new Receive(Match.DUPLICATE, new Snapshot(hit, false), true);
            if (!hit.result.isEmpty() && hit.result.equals(params)) return new Receive(Match.DUPLICATE, new Snapshot(hit, false), true);
            for (Map<String, String> c : hit.conflicts) {
                if (c.equals(params)) return new Receive(Match.DUPLICATE, new Snapshot(hit, false), true);
            }
            if (hit.fingerprints.size() >= MAX_FINGERPRINTS) {
                // Saturado: este retorno pode ser retransmissão antiga ou retorno novo, o livro não sabe. Nunca afirma que é
                // "outro retorno distinto" (não conta como descartado), MAS uma evidência desconhecida invalida qualquer
                // conferência anterior: a versão sobe e o retorno mais recente fica guardado (P2-75-32, P0-75-35).
                hit.fpSaturated = true;
                if (hit.conflicts.size() >= MAX_CONFLICTS) hit.conflicts.remove(1);
                hit.conflicts.add(new LinkedHashMap<>(params));
                hit.state = CONFLICT;
                hit.rev++;
                boolean sat = save(all);
                return new Receive(Match.CONFLICT, new Snapshot(hit, !sat), sat);
            }
            if (hit.conflicts.size() >= MAX_CONFLICTS) {
                // O primeiro e o mais recente ficam; o do meio sai e isso é marcado (nunca some em silêncio).
                hit.conflicts.remove(1);
                hit.conflictsDropped++;
            }
            hit.conflicts.add(new LinkedHashMap<>(params));
            remember(hit, fp);
            hit.state = CONFLICT;
            hit.rev++;
            boolean ok = save(all);
            return new Receive(Match.CONFLICT, new Snapshot(hit, !ok), ok);
        }
        hit.state = RESULT;
        hit.rev++;
        hit.result.clear();
        hit.result.putAll(params);
        remember(hit, fingerprint(params));
        boolean ok = save(all);
        return new Receive(Match.MATCHED, new Snapshot(hit, !ok), ok);
    }

    /**
     * O app guardou o desfecho da versão `expectedRev` do resultado. Se o resultado mudou desde a leitura (retorno tardio
     * entre a leitura e o ack), o ack é recusado e a pendência volta a aparecer (P0-75-20).
     */
    synchronized boolean markDelivered(String id, long expectedRev) {
        return transition(id, expectedRev);
    }

    /**
     * ENCERRAMENTO de uma pendência para liberar a trava (e, depois, a reserva no servidor). Atômico, por IDENTIDADE
     * (id E chave financeira) e VERSÃO: só vale para a versão `rev` que o app mostrou ao operador (P0-75-38, P1-75-37).
     *  - pendência ainda na lista (resultado, sem retorno, sem dono, conflito) na versão `rev`: sai da lista, com a nota;
     *  - pendência que já saiu da lista pelo ack da versão `rev` e não recebeu NADA depois: confirma essa versão;
     *  - qualquer outra coisa (versão mudou, chave diferente, cobrança ainda aberta, gravação falhou): recusa, nada muda.
     * Evidência que não coube no livro (retornos descartados ou impressões saturadas) só encerra com `manager` (o PIN do
     * gerente é conferido pelo app antes de chamar). O histórico de retornos e a nota ficam no livro.
     */
    synchronized boolean settle(String id, String idemKey, long rev, String note, boolean manager) {
        String clean = note == null ? "" : note.replaceAll("[\\r\\n&=]", " ").trim();
        if (clean.length() > 200) clean = clean.substring(0, 200);
        if (clean.isEmpty()) return false; // sem motivo não há encerramento
        List<Entry> all = load();
        Entry e = find(all, id);
        if (e == null || id == null || id.isEmpty()) return false;
        if (!e.idemKey.equals(idemKey == null ? "" : idemKey)) return false;
        boolean exceptional = e.conflictsDropped > 0 || e.fpSaturated;
        boolean pending = RESULT.equals(e.state) || UNMATCHED.equals(e.state) || CONFLICT.equals(e.state) || LOST.equals(e.state);
        boolean acked = DELIVERED.equals(e.state) || LOST_ACKED.equals(e.state);
        String oldState = e.state;
        String oldResolution = e.resolution;
        long oldRev = e.rev;
        long oldAck = e.ackRev;
        long oldResolved = e.resolvedRev;
        if (pending) {
            if (e.rev != rev) return false;
            if (exceptional && !manager) return false;
            e.state = LOST.equals(e.state) ? LOST_ACKED : DELIVERED;
            e.ackRev = rev;
            e.rev++;
        } else if (acked) {
            // Nada chegou depois do ack daquela versão: a versão seguinte é a do próprio ack.
            if (e.rev != rev + 1 || (e.ackRev != 0 && e.ackRev != rev)) return false;
            if (exceptional && !manager && e.resolvedRev != rev) return false;
            if (e.resolvedRev == rev && unsavedCache == null) return true; // já encerrada e gravada
        } else {
            return false; // "started": a Stone ainda não devolveu nada
        }
        e.resolvedRev = rev;
        e.resolution = clean;
        if (save(all)) return true;
        e.state = oldState;
        e.resolution = oldResolution;
        e.rev = oldRev;
        e.ackRev = oldAck;
        e.resolvedRev = oldResolved;
        unsavedCache = all;
        return false;
    }

    /**
     * O que o livro sabe da operação (pelo id; sem id, pela chave financeira), ou null se não a conhece. É a consulta que
     * CONFIRMA um encerramento: `resolvedRev` é a versão encerrada, `rev` diz se chegou algo depois e `durable` diz se
     * está gravado (P1-75-37). Cobrança que nunca abriu o app da Stone não conta como conhecida.
     */
    synchronized Status status(String id, String idemKey) {
        List<Entry> all = load();
        Entry e = null;
        if (id != null && !id.isEmpty()) e = find(all, id);
        else if (idemKey != null && !idemKey.isEmpty()) {
            for (Entry x : all) {
                if (idemKey.equals(x.idemKey)) {
                    e = x;
                    break;
                }
            }
        }
        if (e == null || neverOpened(e)) return null;
        return new Status(e, unsavedCache == null);
    }

    /**
     * A mudança de estado do ack é TRANSACIONAL: se a gravação falha, o estado e a versão voltam ao que estavam (a pendência
     * continua consultável com a sua evidência, P1-75-33) e o ack é recusado.
     */
    private boolean transition(String id, long expectedRev) {
        List<Entry> all = load();
        Entry e = find(all, id);
        if (e == null) return false;
        if (e.rev != expectedRev) return false;
        // Evidência que não coube no livro: o ack comum não vale; só o encerramento com o gerente (settle) encerra.
        if (CONFLICT.equals(e.state) && (e.conflictsDropped > 0 || e.fpSaturated)) return false;
        String oldState = e.state;
        long oldAck = e.ackRev;
        if (RESULT.equals(e.state) || UNMATCHED.equals(e.state) || CONFLICT.equals(e.state)) e.state = DELIVERED;
        else if (LOST.equals(e.state)) e.state = LOST_ACKED; // ainda não chegou resposta: o retorno tardio não pode ser descartado
        else return true; // já entregue/conferido: nada a mudar
        e.ackRev = expectedRev;
        e.rev++;
        if (save(all)) return true;
        e.rev--;
        e.state = oldState;
        e.ackRev = oldAck;
        // O estado anterior vira a fonte de verdade em memória até uma gravação confirmar: o SharedPreferences pode ter mudado
        // o que lê mesmo com commit() falso, então reler dele poderia esconder a pendência (P1-75-33). Enquanto não gravar,
        // a pendência continua visível, marcada como não gravada, e nenhuma cobrança nova abre (begin).
        unsavedCache = all;
        return false;
    }

    /** O que ainda não foi entregue a uma cobrança: resultado sem dono, resultado não recebido, cobrança sem retorno, conflito. Cópias imutáveis. */
    synchronized List<Snapshot> unresolved(long now, long staleMs) {
        List<Entry> all = load();
        boolean dropped = dropNeverOpened(all);
        if (expire(all, now, staleMs) || dropped || unsavedCache != null) save(all);
        boolean unsaved = unsavedCache != null;
        List<Snapshot> out = new ArrayList<>();
        for (Entry e : all) {
            if (RESULT.equals(e.state) || LOST.equals(e.state) || UNMATCHED.equals(e.state) || CONFLICT.equals(e.state)) out.add(new Snapshot(e, unsaved));
        }
        return out;
    }

    synchronized Entry get(String id) {
        return find(load(), id);
    }

    // ---- interno -------------------------------------------------------------------------------------------

    private static void remember(Entry e, String fp) {
        if (e.fingerprints.size() < MAX_FINGERPRINTS) e.fingerprints.add(fp);
        else if (!e.fingerprints.contains(fp)) e.fpSaturated = true;
    }

    /** Impressão digital estável (SHA-256) do retorno já filtrado: mesmos campos e valores, qualquer ordem. */
    static String fingerprint(Map<String, String> params) {
        try {
            java.util.TreeMap<String, String> sorted = new java.util.TreeMap<>(params);
            StringBuilder sb = new StringBuilder();
            for (Map.Entry<String, String> p : sorted.entrySet()) sb.append(p.getKey().length()).append(':').append(p.getKey()).append('=').append(p.getValue().length()).append(':').append(p.getValue()).append('\n');
            byte[] d = java.security.MessageDigest.getInstance("SHA-256").digest(sb.toString().getBytes("UTF-8"));
            StringBuilder hex = new StringBuilder();
            for (byte b : d) hex.append(String.format("%02x", b));
            return hex.substring(0, 16); // 64 bits bastam para reconhecer retransmissão (nunca decide dinheiro sozinho)
        } catch (java.security.NoSuchAlgorithmException | UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }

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
                    case "kres": e.resolution = v; break;
                    case "arev": e.ackRev = Math.max(0, parseLong(v)); break;
                    case "rrev": e.resolvedRev = Math.max(0, parseLong(v)); break;
                    case "ksat": e.fpSaturated = "1".equals(v); break;
                    case "kdrop": e.conflictsDropped = (int) Math.max(0, parseLong(v)); break;
                    case "fps": for (String f : v.split(",")) if (!f.isEmpty()) e.fingerprints.add(f); break;
                    default:
                        if (k.startsWith("r.")) e.result.put(k.substring(2), v);
                        else if (k.matches("k\\d+\\..+")) {
                            int dot = k.indexOf('.');
                            int n = Integer.parseInt(k.substring(1, dot));
                            while (e.conflicts.size() <= n) e.conflicts.add(new LinkedHashMap<>());
                            e.conflicts.get(n).put(k.substring(dot + 1), v);
                        }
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
            if (e.conflictsDropped > 0) put(sb, "kdrop", Integer.toString(e.conflictsDropped));
            if (e.fpSaturated) put(sb, "ksat", "1");
            if (!e.resolution.isEmpty()) put(sb, "kres", e.resolution);
            if (e.ackRev > 0) put(sb, "arev", Long.toString(e.ackRev));
            if (e.resolvedRev > 0) put(sb, "rrev", Long.toString(e.resolvedRev));
            if (!e.fingerprints.isEmpty()) put(sb, "fps", String.join(",", e.fingerprints));
            for (Map.Entry<String, String> r : e.result.entrySet()) put(sb, "r." + r.getKey(), r.getValue() == null ? "" : r.getValue());
            for (int n = 0; n < e.conflicts.size(); n++) {
                for (Map.Entry<String, String> r : e.conflicts.get(n).entrySet()) put(sb, "k" + n + "." + r.getKey(), r.getValue() == null ? "" : r.getValue());
            }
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

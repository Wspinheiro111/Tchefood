package food.tche.smartpos;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import java.security.SecureRandom;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Ponte JS -> app de pagamento da Stone (DeepLink), para a maquininha Android da Stone.
 * Doc: https://sdkandroid.stone.com.br (Integração com Deeplink: Pagamento, Impressão).
 *
 *  - pay(json): abre payment-app://pay com valor em centavos, o tipo (credit|debit|pix), à vista e um `order_id`
 *    aleatório de 63 bits por cobrança. O retorno chega em onNewIntent (host pay-response) e só vai para a cobrança
 *    cujo order_id ele devolve (StoneLedger). Sem order_id, ou com um desconhecido, o resultado NÃO é entregue a
 *    cobrança nenhuma: fica em unresolved() para conferência. Quem decide aprovado / recusado / revisão manual é o
 *    front-end (src/lib/payments/terminalGuard.ts#classifyStoneDeepLink). Nada aqui inventa NSU, autorização,
 *    serial ou valor;
 *  - o order_id é o segredo que prova a origem do retorno: o DeepLink sai por intent EXPLÍCITA para o único app de
 *    pagamento do sistema (ou o pacote configurado em stone_payment_package), então outro app não o vê nem o forja;
 *  - o livro (StoneLedger, SharedPreferences, commit conferido) grava a cobrança antes de abrir o app da Stone e o
 *    resultado antes de entregá-lo; uma request_id que já esteve no livro nunca abre outra cobrança, nem depois de
 *    reiniciar o app. Falhas locais, em que o app da Stone nem chegou a abrir, voltam com code TF_*;
 *  - unresolved() lista (sem apagar) o que não foi entregue; ack(id, rev) só depois de o app guardar o resultado
 *    (a versão rev é a que o app conferiu: um retorno tardio ou conflitante muda a versão e o ack antigo é recusado);
 *  - settle(id, chave, rev, nota, gerente) encerra a pendência daquela versão antes de a trava e a reserva serem
 *    liberadas, e status(id, chave) confirma o encerramento;
 *  - print(json): printer-app://print com linhas de texto simples.
 *
 * Nunca guarda nem expõe PAN completo, PIN ou CVV (a Stone devolve só o PAN mascarado).
 */
final class StoneBridge {

    private static final String PREFS = "stone_bridge";
    private static final String KEY_LEDGER = "ledger";
    private static final long MAX_CENTS = 999_999_999L;
    /** Cobrança sem retorno há mais que isso deixa de segurar a maquininha (a Stone fecha sozinha em 20 s sem toque). */
    private static final long STALE_PENDING_MS = 5 * 60 * 1000L;

    private final Context context;
    private final WebView webView;
    private final SharedPreferences prefs;
    private final StoneLedger ledger;
    private final SecureRandom random = new SecureRandom();

    StoneBridge(Context context, WebView webView) {
        this.context = context;
        this.webView = webView;
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        this.ledger = StoneLedger.shared(new StoneLedger.Store() {
            @Override
            public String read() {
                return prefs.getString(KEY_LEDGER, "");
            }

            @Override
            public boolean write(String all) {
                return prefs.edit().putString(KEY_LEDGER, all).commit();
            }
        });
    }

    private String returnScheme() {
        return context.getString(R.string.stone_return_scheme);
    }

    /** json: {"request_id":"...","amount_cents":1234,"transaction_type":"credit|debit|pix"} */
    @JavascriptInterface
    public void pay(String json) {
        String requestId = "";
        try {
            JSONObject req = new JSONObject(json);
            requestId = req.optString("request_id", "");
            // Operação que já existe: repetição, nunca "não iniciada" (P0-75-21). Vem antes de qualquer outra checagem local.
            if (ledger.findExisting(requestId, req.optString("idempotency_key", "")) != null) {
                deliver(failure(requestId, "TF_REPEATED_REQUEST", "Esta cobrança já foi iniciada; confira o resultado"), null);
                return;
            }
            long cents = req.optLong("amount_cents", -1);
            String type = req.optString("transaction_type", "");
            boolean typeOk = type.equals("credit") || type.equals("debit") || type.equals("pix");
            if (requestId.isEmpty() || cents < 1 || cents > MAX_CENTS || !typeOk) {
                deliver(failure(requestId, "TF_INVALID_REQUEST", "Pedido de cobrança inválido"), null);
                return;
            }
            // Antes de abrir o app da Stone: o app que vai receber o DeepLink precisa ser o de pagamento do sistema.
            String pkg = trustedPaymentPackage();
            if (pkg == null) {
                deliver(failure(requestId, "TF_UNTRUSTED_APP", "App de pagamento da Stone não encontrado ou não confiável"), null);
                return;
            }
            long orderCandidate = random.nextLong() & Long.MAX_VALUE;
            StoneLedger.Begin begin = ledger.begin(requestId, cents, type, orderCandidate, System.currentTimeMillis(), STALE_PENDING_MS,
                    req.optString("idempotency_key", ""), req.optString("order_ref", ""), itemIdsOf(req));
            switch (begin.kind) {
                case REPEATED:
                    // Esta cobrança já foi aberta (talvez cobrada): nunca abre outra com a mesma request_id.
                    deliver(failure(requestId, "TF_REPEATED_REQUEST", "Esta cobrança já foi iniciada; confira o resultado"), null);
                    return;
                case BUSY:
                    deliver(failure(requestId, "TF_BUSY", "Maquininha ocupada com outra cobrança"), null);
                    return;
                case STORAGE_FAILED:
                    ledger.discardNotOpened(requestId);
                    deliver(failure(requestId, "TF_STORAGE", "Não foi possível gravar a cobrança; nada foi cobrado"), null);
                    return;
                default:
                    break;
            }
            Uri uri = new Uri.Builder()
                    .scheme("payment-app")
                    .authority("pay")
                    .appendQueryParameter("return_scheme", returnScheme())
                    .appendQueryParameter("amount", Long.toString(cents))
                    .appendQueryParameter("editable_amount", "0")
                    .appendQueryParameter("transaction_type", type)
                    .appendQueryParameter("installment_type", "none")
                    .appendQueryParameter("order_id", begin.entry.orderId)
                    .build();
            // Marca antes de abrir: se o processo morrer logo depois, o livro já diz que o app pode ter sido aberto.
            if (!ledger.markOpened(requestId, pkg)) {
                // A gravação falhou ANTES de o DeepLink sair: o app da Stone não foi aberto e o livro desfez a marca
                // (markOpened é transacional), então a cobrança sai do livro e não vira pendência (P1-75-39).
                ledger.discardNotOpened(requestId);
                deliver(failure(requestId, "TF_STORAGE", "Não foi possível gravar a cobrança; nada foi cobrado"), null);
                return;
            }
            if (!open(uri, pkg)) {
                // markOpened já valeu: o livro guarda a cobrança como possivelmente aberta (nunca some em silêncio).
                deliver(failure(requestId, "TF_OPEN_FAILED", "Não foi possível abrir o app de pagamento da Stone; confira antes de cobrar de novo"), null);
            }
        } catch (JSONException e) {
            deliver(failure(requestId, "TF_INVALID_REQUEST", "Pedido de cobrança inválido"), null);
        }
    }

    /** item_ids do pedido (mesa "por item"): ids simples separados por vírgula; qualquer coisa estranha é ignorada. */
    private static String itemIdsOf(JSONObject req) {
        JSONArray arr = req.optJSONArray("item_ids");
        if (arr == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < arr.length(); i++) {
            String id = arr.optString(i, "");
            if (id.isEmpty() || !id.matches("[A-Za-z0-9_-]{1,64}")) continue;
            if (sb.length() > 0) sb.append(',');
            sb.append(id);
        }
        return sb.toString();
    }

    /** json: ["linha 1","linha 2",...]. Uma impressão por vez; o retorno (host print) só é registrado. */
    @JavascriptInterface
    public boolean print(String json) {
        try {
            JSONArray lines = new JSONArray(json);
            JSONArray content = new JSONArray();
            for (int i = 0; i < lines.length(); i++) {
                content.put(new JSONObject().put("type", "line").put("content", lines.optString(i, "")));
            }
            Uri uri = new Uri.Builder()
                    .scheme("printer-app")
                    .authority("print")
                    .appendQueryParameter("SHOW_FEEDBACK_SCREEN", "false")
                    .appendQueryParameter("SCHEME_RETURN", returnScheme())
                    .appendQueryParameter("PRINTABLE_CONTENT", content.toString())
                    .build();
            return open(uri, null);
        } catch (JSONException e) {
            return false;
        }
    }

    /**
     * Resultados que ainda não chegaram a uma cobrança (JSON array), sem apagar nada: retorno sem dono, retorno que a
     * página não recebeu, cobrança sem retorno. Cada item tem id, state, request_id (quando há), amount_cents e os
     * parâmetros permitidos. Só ack(id, rev) tira da lista.
     */
    @JavascriptInterface
    public String unresolved() {
        JSONArray out = new JSONArray();
        // Cópias imutáveis feitas dentro da seção sincronizada do livro: o JSON nunca mistura duas versões (P0-75-20).
        for (StoneLedger.Snapshot e : ledger.unresolved(System.currentTimeMillis(), STALE_PENDING_MS)) {
            out.put(entryJson(e));
        }
        return out.toString();
    }

    /**
     * Esta operação (request_id ou chave financeira) já esteve no livro? Só "false" prova que nunca foi iniciada:
     * o app usa isto para só tratar "maquininha ocupada" como não cobrada quando a operação é realmente nova (P0-75-21).
     */
    @JavascriptInterface
    public boolean known(String requestId, String idempotencyKey) {
        return ledger.findExisting(requestId, idempotencyKey) != null;
    }

    /**
     * O app guardou o resultado (ou o operador o conferiu): sai de unresolved(), continua no livro. `rev` é a versão
     * do resultado que o app conferiu (campo "rev" do item/resultado): se mudou, o ack é recusado. Ack sempre com a
     * versão: ack(id, rev).
     */
    @JavascriptInterface
    public boolean ack(String id, String rev) {
        try {
            return ledger.markDelivered(id, Long.parseLong(rev.trim()));
        } catch (NumberFormatException | NullPointerException e) {
            return false;
        }
    }

    /**
     * Encerra a pendência para liberar a trava: só para a operação com este id E esta chave financeira, na versão `rev`
     * que o app mostrou ao operador, e só se nada chegou depois dela (StoneLedger.settle). `manager`: o app conferiu o PIN
     * do gerente (exigido quando o livro não guardou todos os retornos). true = encerrada e gravada. O app chama isto
     * ANTES de pedir ao servidor a liberação da reserva (P0-75-38).
     */
    @JavascriptInterface
    public boolean settle(String id, String idempotencyKey, String rev, String note, boolean manager) {
        try {
            return ledger.settle(id, idempotencyKey, Long.parseLong(rev.trim()), note, manager);
        } catch (NumberFormatException | NullPointerException e) {
            return false;
        }
    }

    /**
     * O que o livro sabe da operação (pelo id; sem id, pela chave financeira): {"found":false} ou id, chave, estado, versão
     * atual, versão encerrada (resolved_rev) e se está gravado (durable). É a confirmação explícita de um encerramento por
     * identidade e versão (P1-75-37): encerrada = resolved_rev é a versão pedida, rev é a seguinte e durable é true.
     */
    @JavascriptInterface
    public String status(String id, String idempotencyKey) {
        JSONObject o = new JSONObject();
        try {
            StoneLedger.Status st = ledger.status(id, idempotencyKey);
            if (st == null) return o.put("found", false).toString();
            o.put("found", true).put("id", st.id).put("idempotency_key", st.idemKey).put("state", st.state)
                    .put("rev", st.rev).put("resolved_rev", st.resolvedRev).put("durable", st.durable);
        } catch (JSONException ignored) {
            // Chaves fixas: não falha.
        }
        return o.toString();
    }

    private JSONObject entryJson(StoneLedger.Snapshot e) {
        JSONObject o = new JSONObject();
        try {
            for (Map.Entry<String, String> r : e.result.entrySet()) o.put(r.getKey(), r.getValue());
            o.remove("request_id");
            o.remove("order_matched");
            o.remove("terminal_serial");
            o.remove("bridge_local");
            o.remove("rev");
            o.remove("item_ids");
            o.put("id", e.id).put("state", e.state).put("amount_cents", e.amountCents).put("rev", e.rev);
            if (!StoneLedger.UNMATCHED.equals(e.state)) {
                o.put("idempotency_key", e.idemKey).put("order_ref", e.orderRef).put("transaction_type", e.type);
                o.put("request_id", e.id);
                o.put("order_matched", "true");
                JSONArray items = new JSONArray();
                if (!e.itemIds.isEmpty()) for (String id : e.itemIds.split(",")) items.put(id);
                o.put("item_ids", items);
            }
            String serial = deviceSerial();
            if (serial != null) o.put("terminal_serial", serial);
            if (e.storageFailed) o.put("storage_failed", "true");
            if (e.conflictsDropped > 0) o.put("conflicts_dropped", Integer.toString(e.conflictsDropped));
            if (e.fpSaturated) o.put("fingerprints_saturated", true);
            if (!e.conflicts.isEmpty()) {
                JSONArray cs = new JSONArray();
                for (Map<String, String> c : e.conflicts) {
                    JSONObject co = new JSONObject();
                    for (Map.Entry<String, String> r : c.entrySet()) co.put(r.getKey(), r.getValue());
                    cs.put(co);
                }
                o.put("conflicts", cs);
            }
        } catch (JSONException ignored) {
            // JSONObject.put só falha com chave nula.
        }
        return o;
    }

    /** O único app que resolve payment-app://, se for do sistema (ou o pacote configurado em stone_payment_package). */
    private String trustedPaymentPackage() {
        PackageManager pm = context.getPackageManager();
        Intent probe = new Intent(Intent.ACTION_VIEW, Uri.parse("payment-app://pay"));
        List<ResolveInfo> found = pm.queryIntentActivities(probe, 0);
        if (found == null || found.isEmpty()) return null;
        String configured = context.getString(R.string.stone_payment_package).trim();
        if (!configured.isEmpty()) {
            // Pacote fixado: só ele serve, mesmo que haja outros que tratem o mesmo esquema.
            for (ResolveInfo info : found) {
                if (info.activityInfo != null && configured.equals(info.activityInfo.packageName)) return configured;
            }
            return null;
        }
        // Sem pacote fixado: precisa haver um único app e ele ser do sistema.
        if (found.size() != 1 || found.get(0).activityInfo == null) return null;
        ApplicationInfo app = found.get(0).activityInfo.applicationInfo;
        boolean system = (app.flags & (ApplicationInfo.FLAG_SYSTEM | ApplicationInfo.FLAG_UPDATED_SYSTEM_APP)) != 0;
        return system ? app.packageName : null;
    }

    private boolean open(Uri uri, String pkg) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            // Intent explícita: só o app conferido recebe o order_id.
            if (pkg != null) intent.setPackage(pkg);
            context.startActivity(intent);
            return true;
        } catch (ActivityNotFoundException e) {
            return false;
        }
    }

    /** Chamado pela MainActivity com a intent de retorno do DeepLink. */
    void handleReturn(Intent intent) {
        Uri data = intent == null ? null : intent.getData();
        if (data == null || !returnScheme().equals(data.getScheme())) return;
        if ("pay-response".equals(data.getHost())) handlePayment(data);
        // host "print": a impressão não carrega dinheiro; nada a entregar.
    }

    private void handlePayment(Uri data) {
        Map<String, String> params = new LinkedHashMap<>();
        for (String name : data.getQueryParameterNames()) {
            // Campos que só a ponte pode preencher nunca vêm da URL de retorno.
            if (name.equals("request_id") || name.equals("order_matched") || name.equals("terminal_serial") || name.equals("bridge_local") || name.equals("rev") || name.equals("item_ids")) continue;
            params.put(name, data.getQueryParameter(name));
        }
        StoneLedger.Receive r = ledger.receive(params, System.currentTimeMillis());
        if (!r.persisted) {
            // O disco recusou a gravação: a evidência fica só na memória do livro (regravada a cada operação) e o
            // resultado casado ainda é entregue; unresolved() avisa com storage_failed.
            android.util.Log.e("StoneBridge", "Livro de cobranças não gravou o retorno da Stone");
        }
        if (r.match != StoneLedger.Match.MATCHED) {
            // Sem dono (order_id ausente ou desconhecido), repetido ou conflitante: fica no livro para conferência
            // (unresolved()); nunca vai a uma cobrança nem registra pagamento sozinho.
            return;
        }
        JSONObject out = new JSONObject();
        try {
            // Só o que o livro aceitou (lista de permissões) e a versão vêm do mesmo Snapshot (P0-75-20, P2-75-29).
            for (Map.Entry<String, String> p : r.entry.result.entrySet()) out.put(p.getKey(), p.getValue());
            out.put("request_id", r.entry.id);
            out.put("order_matched", "true");
            out.put("rev", r.entry.rev);
            if (r.entry.storageFailed) out.put("storage_failed", "true");
            String serial = deviceSerial();
            if (serial != null) out.put("terminal_serial", serial);
        } catch (JSONException ignored) {
            // JSONObject.put só falha com chave nula.
        }
        deliver(out, r.entry.id);
    }

    /** ledgerId != null: resultado de cobrança do livro (só o ack do app o tira de unresolved()). */
    private void deliver(JSONObject result, final String ledgerId) {
        final String payload = safeJs(result.toString());
        // true só quando o app confirma que uma cobrança em espera recebeu o resultado (onStoneResult devolve true).
        final String script = "(function(){try{if(typeof window.onStoneResult!=='function')return false;"
                + "return window.onStoneResult(" + payload + ")===true}catch(e){return false}})()";
        if (!(context instanceof Activity)) return;
        // Receber na página NÃO é guardar o pagamento: o resultado continua no livro (state result, em unresolved())
        // até o app chamar ack(id, rev), depois de gravar o pagamento ou a trava de conferência.
        ((Activity) context).runOnUiThread(() -> webView.evaluateJavascript(script, null));
    }

    private static JSONObject failure(String requestId, String code, String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("request_id", requestId).put("code", code).put("message", message).put("bridge_local", "true");
        } catch (JSONException ignored) {
            // Chaves fixas: não falha.
        }
        return o;
    }

    private static String safeJs(String json) {
        return json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }

    /** Serial do aparelho, quando o Android deixa ler (muitos firmwares bloqueiam). Nunca inventa um. */
    @SuppressWarnings("deprecation")
    private static String deviceSerial() {
        String serial = null;
        try {
            serial = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? Build.getSerial() : Build.SERIAL;
        } catch (SecurityException ignored) {
            // Sem permissão: sem serial; o resultado de crédito/débito/Pix sem serial lido vai para conferência (nunca presume o cadastrado).
        }
        if (serial == null) return null;
        serial = serial.trim();
        return serial.isEmpty() || serial.equalsIgnoreCase("unknown") ? null : serial;
    }
}

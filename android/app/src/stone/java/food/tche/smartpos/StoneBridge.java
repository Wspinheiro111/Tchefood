package food.tche.smartpos;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Ponte JS -> app de pagamento da Stone (DeepLink), para a maquininha Android da Stone.
 * Doc: https://sdkandroid.stone.com.br (Integração com Deeplink: Pagamento, Impressão).
 *
 *  - pay(json): abre payment-app://pay com valor em centavos e o tipo (credit|debit|pix), à vista.
 *    O retorno chega em onNewIntent (host pay-response) e vai para window.onStoneResult(obj),
 *    com os parâmetros da URL de retorno CRUS (code, atk, itk, authorization_code, brand, amount...)
 *    mais request_id e terminal_serial. Quem decide aprovado / recusado / revisão manual é o
 *    front-end (src/lib/payments/terminalGuard.ts#classifyStoneDeepLink). Nada aqui inventa NSU,
 *    autorização, serial ou valor;
 *  - uma cobrança por vez. Falhas locais, em que o app da Stone nem chegou a abrir, voltam com
 *    code TF_*: o front-end trata como recusa, porque nada foi cobrado;
 *  - o estado da cobrança em andamento fica em SharedPreferences. Se o Android recriar a tela, o
 *    resultado que chegar sem a página esperando é guardado em takeOrphan() para conferência,
 *    nunca descartado em silêncio;
 *  - print(json): printer-app://print com linhas de texto simples.
 *
 * Nunca guarda nem expõe PAN completo, PIN ou CVV (a Stone devolve só o PAN mascarado).
 */
final class StoneBridge {

    private static final String PREFS = "stone_bridge";
    private static final String KEY_PENDING = "pending";
    private static final String KEY_ORPHAN = "orphan";
    private static final long MAX_CENTS = 999_999_999L;
    /** Cobrança sem retorno há mais que isso deixa de segurar a maquininha (a Stone fecha sozinha em 20 s sem toque). */
    private static final long STALE_PENDING_MS = 5 * 60 * 1000L;

    private final Context context;
    private final WebView webView;
    private final SharedPreferences prefs;
    private final Object lock = new Object();

    StoneBridge(Context context, WebView webView) {
        this.context = context;
        this.webView = webView;
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Move uma cobrança pendente há mais de maxAgeMs para takeOrphan(), em vez de apagá-la ou segurá-la para sempre. */
    private void expirePending(long maxAgeMs) {
        String pending = prefs.getString(KEY_PENDING, "");
        if (pending.isEmpty()) return;
        try {
            JSONObject p = new JSONObject(pending);
            if (System.currentTimeMillis() - p.optLong("started_at", 0) < maxAgeMs) return;
            JSONObject lost = failure(p.optString("request_id", ""), "TF_LOST_RESULT", "Resultado da cobrança não chegou");
            lost.put("amount_cents", p.optLong("amount_cents", 0));
            addOrphan(lost);
            prefs.edit().remove(KEY_PENDING).commit();
        } catch (JSONException e) {
            prefs.edit().remove(KEY_PENDING).commit();
        }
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
            long cents = req.optLong("amount_cents", -1);
            String type = req.optString("transaction_type", "");
            boolean typeOk = type.equals("credit") || type.equals("debit") || type.equals("pix");
            if (requestId.isEmpty() || cents < 1 || cents > MAX_CENTS || !typeOk) {
                deliver(failure(requestId, "TF_INVALID_REQUEST", "Pedido de cobrança inválido"));
                return;
            }
            synchronized (lock) {
                expirePending(STALE_PENDING_MS);
                if (prefs.contains(KEY_PENDING)) {
                    deliver(failure(requestId, "TF_BUSY", "Maquininha ocupada com outra cobrança"));
                    return;
                }
                prefs.edit().putString(KEY_PENDING, new JSONObject().put("request_id", requestId).put("amount_cents", cents).put("started_at", System.currentTimeMillis()).toString()).commit();
            }
            Uri uri = new Uri.Builder()
                    .scheme("payment-app")
                    .authority("pay")
                    .appendQueryParameter("return_scheme", returnScheme())
                    .appendQueryParameter("amount", Long.toString(cents))
                    .appendQueryParameter("editable_amount", "0")
                    .appendQueryParameter("transaction_type", type)
                    .appendQueryParameter("installment_type", "none")
                    .build();
            if (!open(uri)) {
                synchronized (lock) {
                    prefs.edit().remove(KEY_PENDING).commit();
                }
                deliver(failure(requestId, "TF_APP_NOT_FOUND", "App de pagamento da Stone não encontrado"));
            }
        } catch (JSONException e) {
            deliver(failure(requestId, "TF_INVALID_REQUEST", "Pedido de cobrança inválido"));
        }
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
            return open(uri);
        } catch (JSONException e) {
            return false;
        }
    }

    /** Junta ao que já estava guardado: um resultado perdido nunca apaga outro. Chamar com o lock. */
    private void addOrphan(JSONObject result) {
        JSONArray all;
        try {
            all = new JSONArray(prefs.getString(KEY_ORPHAN, "[]"));
        } catch (JSONException e) {
            all = new JSONArray();
        }
        all.put(result);
        prefs.edit().putString(KEY_ORPHAN, all.toString()).commit();
    }

    /** Resultados de pagamento que chegaram sem a página esperando (tela recriada, cobrança abandonada): JSON array, devolvido uma vez. */
    @JavascriptInterface
    public String takeOrphan() {
        synchronized (lock) {
            String orphan = prefs.getString(KEY_ORPHAN, "[]");
            prefs.edit().remove(KEY_ORPHAN).commit();
            return orphan;
        }
    }

    private boolean open(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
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
        String requestId;
        synchronized (lock) {
            String pending = prefs.getString(KEY_PENDING, "");
            requestId = "";
            if (!pending.isEmpty()) {
                try {
                    requestId = new JSONObject(pending).optString("request_id", "");
                } catch (JSONException ignored) {
                    // Pendência ilegível: o resultado segue sem request_id e vira revisão manual.
                }
            }
            prefs.edit().remove(KEY_PENDING).commit();
        }
        JSONObject out = new JSONObject();
        try {
            for (String name : data.getQueryParameterNames()) {
                out.put(name, data.getQueryParameter(name));
            }
            if (!requestId.isEmpty()) out.put("request_id", requestId);
            String serial = deviceSerial();
            if (serial != null) out.put("terminal_serial", serial);
        } catch (JSONException ignored) {
            // JSONObject.put só falha com chave nula.
        }
        deliver(out);
    }

    private void deliver(JSONObject result) {
        final String payload = safeJs(result.toString());
        // true só quando o app confirma que uma cobrança em espera recebeu o resultado (onStoneResult devolve true).
        // Página ainda carregando, ou sem cobrança correspondente (ex.: depois de abort) = false: o resultado é guardado.
        final String script = "(function(){try{if(typeof window.onStoneResult!=='function')return false;"
                + "return window.onStoneResult(" + payload + ")===true}catch(e){return false}})()";
        final boolean charged = !result.optString("code", "").startsWith("TF_");
        if (!(context instanceof Activity)) {
            if (charged) keepOrphan(result);
            return;
        }
        ((Activity) context).runOnUiThread(() -> webView.evaluateJavascript(script, value -> {
            if (!"true".equals(value) && charged) keepOrphan(result);
        }));
    }

    /** Guarda um resultado de cobrança que a página não recebeu, para o app conferir depois. */
    private void keepOrphan(JSONObject result) {
        synchronized (lock) {
            addOrphan(result);
        }
    }

    private static JSONObject failure(String requestId, String code, String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("request_id", requestId).put("code", code).put("message", message);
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
            // Sem permissão: sem serial; o front-end usa o serial do cadastro da maquininha.
        }
        if (serial == null) return null;
        serial = serial.trim();
        return serial.isEmpty() || serial.equalsIgnoreCase("unknown") ? null : serial;
    }
}

package food.tche.smartpos;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.util.Log;
import android.webkit.WebView;
import android.widget.Toast;

/** APK PagBank: impressoras externas + PlugPag (cobrança e bobina dentro da maquininha). */
final class NativeBridges {

    private NativeBridges() {
    }

    static void install(Context context, WebView webView) {
        webView.addJavascriptInterface(new ExternalPrinterBridge(new SmartPosJsBridge()), "SmartPosNative");
        PlugPagJsBridge plugPag = plugPagOrNull(context);
        if (plugPag != null) {
            webView.addJavascriptInterface(plugPag, "PlugPagBridge");
        } else {
            Toast.makeText(context, "A cobrança PagBank não funciona neste aparelho. O app abriu sem ela.", Toast.LENGTH_LONG).show();
        }
    }

    /**
     * Nulo quando não há como cobrar aqui. Sem a ponte, o sistema trata o aparelho como sem maquininha (nunca aprova nada
     * sozinho), em vez de o app fechar ao abrir (biblioteca que não carrega) ou travar ao cobrar (aparelho comum: sem o
     * serviço da PagBank, o PlugPag espera a conexão para sempre).
     */
    private static PlugPagJsBridge plugPagOrNull(Context context) {
        if (!hasPaymentService(context)) return null;
        try {
            return PlugPagJsBridge.get(context);
        } catch (LinkageError | RuntimeException e) {
            Log.e("TcheFood", "PlugPag indisponível", e);
            return null;
        }
    }

    /**
     * Os dois serviços que o próprio wrapper procura (WrapperCompatibilityFactory); ele já os declara em queries. Instalado
     * mas desativado nas configurações do Android também não atende.
     */
    private static boolean hasPaymentService(Context context) {
        for (String service : new String[]{"br.com.uol.pagseguro.plugpagservice", "br.com.uol.pagseguro.plugpag.libterminal.appservice"}) {
            try {
                if (context.getPackageManager().getApplicationInfo(service, 0).enabled) return true;
            } catch (PackageManager.NameNotFoundException ignored) {
                // Tenta o outro.
            }
        }
        return false;
    }

    /** Sem DeepLink de retorno neste APK. */
    static void onNewIntent(Intent intent) {
    }
}

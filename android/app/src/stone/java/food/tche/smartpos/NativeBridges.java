package food.tche.smartpos;

import android.content.Context;
import android.content.Intent;
import android.webkit.WebView;

/**
 * APK Stone (maquininha Android da Stone): impressoras externas + app de pagamento da Stone por
 * DeepLink (cobrança e bobina dentro da maquininha, pelos apps que a Stone já instala).
 */
final class NativeBridges {

    private static StoneBridge stone;

    private NativeBridges() {
    }

    static void install(Context context, WebView webView) {
        webView.addJavascriptInterface(new ExternalPrinterBridge(new SmartPosJsBridge()), "SmartPosNative");
        stone = new StoneBridge(context, webView);
        webView.addJavascriptInterface(stone, "StoneBridge");
    }

    /** Retorno do DeepLink da Stone (onNewIntent ou a intent que reabriu o app). */
    static void onNewIntent(Intent intent) {
        if (stone != null) stone.handleReturn(intent);
    }
}

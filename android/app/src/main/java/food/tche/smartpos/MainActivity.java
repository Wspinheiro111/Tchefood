package food.tche.smartpos;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.RequiresApi;
import androidx.webkit.WebViewAssetLoader;

import java.util.ArrayList;
import java.util.List;

/**
 * Casca Android do Tchê Food: uma WebView com o sistema web e as pontes nativas.
 *
 *  - Sem TCHEFOOD_APP_URL, o build web vai dentro do APK (assets/www) e é servido em
 *    https://appassets.androidplatform.net, uma origem https de verdade (IndexedDB,
 *    crypto.subtle e fetch funcionam como no navegador). Funciona sem internet.
 *  - Com TCHEFOOD_APP_URL, abre o sistema publicado nesse endereço https.
 *
 * A WebView só navega dentro da origem do app: qualquer outro link (WhatsApp, mapas,
 * consulta da NFC-e) abre fora, para as pontes de pagamento nunca ficarem expostas a
 * uma página de terceiros.
 */
public class MainActivity extends Activity {

    private static final String TAG = "TcheFood";
    private static final int REQUEST_BLUETOOTH = 41;
    private static final int REQUEST_FILE = 42;

    /** Pergunta à página se ela tratou o botão Voltar (src/lib/androidBack.ts). Página que não carregou responde não. */
    private static final String BACK_SCRIPT =
            "(function(){try{return window.tchefoodVoltar()===true}catch(e){return false}})()";
    /** Queda da página: passando de 2 em 1 minuto, para de recarregar sozinho e mostra o botão. */
    private static final int MAX_RENDER_CRASHES = 2;
    private static final long RENDER_CRASH_WINDOW_MS = 60_000;

    private AppOrigin origin;
    /** Nula enquanto a página caiu e ainda não foi refeita. */
    private WebView webView;
    private boolean started;
    private boolean reloadOnStart;
    private final List<Long> renderCrashes = new ArrayList<>();
    private ValueCallback<Uri[]> fileCallback;
    private final BackPress back = new BackPress();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        origin = AppOrigin.fromBuildConfig();
        showWebView();
        requestBluetoothIfNeeded();

        // Sem página no estado salvo (ela tinha caído), abre do começo.
        if (savedInstanceState == null || webView.restoreState(savedInstanceState) == null) {
            webView.loadUrl(origin.startUrl);
        }
        // Só uma abertura nova pode trazer um retorno de pagamento. Com estado salvo a tela foi recriada e
        // getIntent() é a intent antiga, já tratada: repeti-la daria o resultado de uma cobrança à seguinte.
        if (savedInstanceState == null) NativeBridges.onNewIntent(getIntent());
    }

    /** Cria a WebView com as pontes e a coloca na tela, sem carregar nada. */
    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void showWebView() {
        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(false);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/", new WebAppPathHandler(getAssets()))
                .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return origin.bundled ? assetLoader.shouldInterceptRequest(request.getUrl()) : null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (origin.contains(url)) return false;
                openOutside(url);
                return true;
            }

            @RequiresApi(Build.VERSION_CODES.O)
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                Log.e(TAG, "A página caiu (" + (detail.didCrash() ? "erro" : "falta de memória") + ")");
                onPageGone(view);
                return true; // sem isto o Android fecha o app inteiro
            }
        });
        webView.setWebChromeClient(new PageChromeClient());

        NativeBridges.install(this, webView);
    }

    /** O processo da página morreu: esta WebView não serve mais, e o app continua vivo. */
    private void onPageGone(WebView gone) {
        boolean current = gone == webView;
        if (current) {
            webView = null;
            back.pageGone();
            answerFileChooser(null);
        }
        if (gone.getParent() instanceof ViewGroup) ((ViewGroup) gone.getParent()).removeView(gone);
        gone.destroy();
        if (!current || isFinishing()) return;

        long now = SystemClock.elapsedRealtime();
        renderCrashes.removeIf(at -> now - at > RENDER_CRASH_WINDOW_MS);
        renderCrashes.add(now);
        if (renderCrashes.size() > MAX_RENDER_CRASHES) {
            showPageGone();
        } else if (started) {
            reloadPage();
        } else {
            // App em segundo plano (o Android derruba a página para liberar memória): refaz quando ele voltar.
            reloadOnStart = true;
        }
    }

    private void reloadPage() {
        reloadOnStart = false;
        showWebView();
        webView.loadUrl(origin.startUrl);
        // A página pode ter caído no meio de uma cobrança: o que o sistema já gravou volta, o que estava na mão não.
        Toast.makeText(this, "O sistema reiniciou. Confira a última cobrança antes de cobrar de novo.", Toast.LENGTH_LONG).show();
    }

    /** Página caindo sem parar: recarregar sozinho viraria um laço. */
    private void showPageGone() {
        int pad = Math.round(24 * getResources().getDisplayMetrics().density);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(pad, pad, pad, pad);
        TextView text = new TextView(this);
        text.setGravity(Gravity.CENTER);
        text.setTextSize(18);
        text.setPadding(0, 0, 0, pad);
        text.setText("O sistema fechou várias vezes seguidas neste aparelho.\n\nFeche os outros aplicativos e toque em Abrir de novo. Confira a última cobrança antes de cobrar de novo.");
        Button again = new Button(this);
        again.setText("Abrir de novo");
        again.setOnClickListener(v -> {
            renderCrashes.clear();
            reloadPage();
        });
        box.addView(text);
        box.addView(again);
        setContentView(box);
    }

    @Override
    protected void onStart() {
        super.onStart();
        started = true;
        if (reloadOnStart) reloadPage();
    }

    /** Voltou de outro app ou janela: um Voltar de antes, mesmo respondido enquanto o app estava atrás, não conta mais. */
    @Override
    protected void onResume() {
        super.onResume();
        back.interrupted();
    }

    @Override
    protected void onStop() {
        started = false;
        super.onStop();
    }

    /** O que a página pede ao navegador e a WebView sozinha não faz. */
    private final class PageChromeClient extends WebChromeClient {

        /** &lt;input type="file"&gt;: XML da nota de compra e modelos 3D do cardápio. */
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            answerFileChooser(null); // uma escolha anterior sem resposta travaria o campo na página
            fileCallback = callback;
            // Todo tipo de arquivo, e não o que a página filtra: o Android não reconhece ".xml" nem ".glb" como tipo e
            // esconderia o arquivo certo. Quem confere o conteúdo é a página.
            Intent pick = new Intent(Intent.ACTION_GET_CONTENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            try {
                startActivityForResult(pick, REQUEST_FILE);
            } catch (ActivityNotFoundException e) {
                answerFileChooser(null);
                Toast.makeText(MainActivity.this, "Este aparelho não tem aplicativo para escolher arquivos.", Toast.LENGTH_LONG).show();
            }
            return true;
        }

        // alert/confirm/prompt continuam sem abrir e valendo "cancelar", como sempre foi neste APK. Com um WebChromeClient
        // o Android passaria a mostrá-los, e "confirm" protege ações que apagam dados do aparelho. Ligar só junto com a
        // revisão dessas ações.
        @Override
        public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
            result.cancel();
            return true;
        }

        @Override
        public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
            result.cancel();
            return true;
        }

        @Override
        public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
            result.cancel();
            return true;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQUEST_FILE) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        answerFileChooser(resultCode == RESULT_OK ? pickedFiles(data) : null);
    }

    /** Responde à página (nulo = cancelou). Sem resposta, o campo de arquivo não abre mais. */
    private void answerFileChooser(Uri[] files) {
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        if (callback != null) callback.onReceiveValue(files);
    }

    /** Só content://: um file:// devolvido por outro app poderia apontar para os arquivos internos do Tchê Food. */
    private static Uri[] pickedFiles(Intent data) {
        if (data == null) return null;
        List<Uri> files = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) files.add(clip.getItemAt(i).getUri());
        } else {
            files.add(data.getData());
        }
        files.removeIf(uri -> uri == null || !"content".equals(uri.getScheme()));
        return files.isEmpty() ? null : files.toArray(new Uri[0]);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // Sem setIntent(intent): o retorno é tratado aqui, uma vez, e não pode voltar por getIntent().
        NativeBridges.onNewIntent(intent);
    }

    private void openOutside(Uri url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, url));
        } catch (ActivityNotFoundException ignored) {
            // Sem app para abrir o link: fica na tela atual.
        }
    }

    private void requestBluetoothIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT}, REQUEST_BLUETOOTH);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) webView.saveState(outState);
    }

    /**
     * Voltar: primeiro a página (fecha a janela aberta ou volta uma tela). Na tela inicial, o segundo toque manda o app
     * para segundo plano, sem fechá-lo: fechar perderia o login e o que está em andamento.
     */
    @Override
    public void onBackPressed() {
        final WebView asked = webView;
        BackPress.Action action = back.pressed(SystemClock.elapsedRealtime(), asked != null);
        if (action != BackPress.Action.ASK_PAGE) {
            leaveOrWarn(action);
            return;
        }
        asked.evaluateJavascript(BACK_SCRIPT, answer -> {
            if (asked != webView) return;
            boolean handled = "true".equals(answer);
            if (!handled && asked.canGoBack()) {
                asked.goBack();
                handled = true;
            }
            leaveOrWarn(back.answered(SystemClock.elapsedRealtime(), handled));
        });
    }

    private void leaveOrWarn(BackPress.Action action) {
        if (action == BackPress.Action.LEAVE) {
            moveTaskToBack(true);
        } else if (action == BackPress.Action.WARN && started) { // resposta atrasada não avisa por cima de outro app
            Toast.makeText(this, "Toque em Voltar de novo para sair", Toast.LENGTH_SHORT).show();
        }
    }

    /**
     * Tocar na tela entre um Voltar e outro recomeça a conta para sair. ACTION_UP, e não ACTION_DOWN: no Voltar por gesto
     * o app recebe o começo do arrasto e depois ACTION_CANCEL, e dois gestos seguidos nunca sairiam.
     */
    @Override
    public boolean dispatchTouchEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_UP) back.interrupted();
        return super.dispatchTouchEvent(event);
    }

    /** Teclado e leitor de código de barras também navegam no sistema. */
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() != KeyEvent.KEYCODE_BACK) back.interrupted();
        return super.dispatchKeyEvent(event);
    }

    @Override
    protected void onDestroy() {
        if (webView != null) webView.destroy();
        super.onDestroy();
    }

    /** De onde o app carrega o sistema web. */
    static final class AppOrigin {
        static final String BUNDLED_HOST = "appassets.androidplatform.net";

        final boolean bundled;
        final String scheme;
        final String host;
        final int port;
        final String startUrl;

        private AppOrigin(boolean bundled, Uri start) {
            this.bundled = bundled;
            this.scheme = start.getScheme();
            this.host = start.getHost();
            this.port = start.getPort();
            this.startUrl = start.toString();
        }

        static AppOrigin fromBuildConfig() {
            String configured = BuildConfig.TCHEFOOD_APP_URL;
            if (configured == null || configured.isEmpty()) {
                return new AppOrigin(true, Uri.parse("https://" + BUNDLED_HOST + "/index.html"));
            }
            return new AppOrigin(false, Uri.parse(configured + "/"));
        }

        boolean contains(Uri url) {
            return "https".equals(url.getScheme())
                    && host != null && host.equalsIgnoreCase(url.getHost())
                    && port == url.getPort();
        }
    }
}

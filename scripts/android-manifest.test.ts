import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Revisão do APK de 22/12/2026: cada linha daqui, quando faltou, quebrou um APK sem nenhum teste web perceber. O build
// do Android não roda no CI, então a guarda é o texto dos arquivos.
const read = (p: string) => readFileSync(resolve(__dirname, '../android/app', p), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
const main = read('src/main/AndroidManifest.xml');
const stone = read('src/stone/AndroidManifest.xml');
const gradle = read('build.gradle.kts');

describe('APK: configuração que não pode sumir', () => {
  it('PagBank: a biblioteca Kotlin que o PlugPag usa vai junto (sem ela o app fecha ao abrir)', () => {
    const v = gradle.match(/"pagbankImplementation"\("org\.jetbrains\.kotlin:kotlin-stdlib:(\d+)\.(\d+)\./);
    expect(v).not.toBeNull();
    // Conferido no .jar do wrapper: falta kotlin.enums.EnumEntries na 1.7.10 (a que vinha de carona) e não falta na 1.9.22.
    expect(Number(v![1]) * 100 + Number(v![2])).toBeGreaterThanOrEqual(109);
  });

  it('a página consegue saber que está sem internet', () => {
    expect(main).toContain('android.permission.ACCESS_NETWORK_STATE');
  });

  it('tema escuro, letra, idioma, teclado e janela dividida não recriam a tela', () => {
    const changes = main.match(/android:configChanges="([^"]+)"/)![1]!.split('|');
    for (const c of ['orientation', 'screenSize', 'smallestScreenSize', 'screenLayout', 'keyboard', 'keyboardHidden', 'navigation', 'uiMode', 'density', 'fontScale', 'locale', 'layoutDirection']) {
      expect(changes).toContain(c);
    }
  });

  it('Stone: enxerga o app de pagamento e o retorno volta para a mesma tela', () => {
    const queries = stone.match(/<queries>[\s\S]*?<\/queries>/)![0];
    expect(queries).toMatch(/android:scheme="payment-app"\s+android:host="pay"/);
    expect(stone).toContain('android:launchMode="singleTask"');
  });

  // A regra é testada em FileRequestTest.java; aqui, que a tela usa o número do pedido na ida, na volta e na queda da página.
  it('escolha de arquivo: o resultado volta com o número do pedido que abriu o seletor', () => {
    const activity = readFileSync(resolve(__dirname, '../android/app/src/main/java/food/tche/smartpos/MainActivity.java'), 'utf8');
    const body = (name: string) => activity.match(new RegExp(` ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n {4,8}\\}\\n`))![1]!;
    expect(body('onShowFileChooser')).toMatch(/int code = fileRequest\.open\([\s\S]*startActivityForResult\(pick, code\);/);
    expect(body('onActivityResult')).toContain('fileRequest.answer(requestCode, ');
    expect(body('onPageGone')).toContain('fileRequest.cancel();');
    expect(activity.match(/startActivityForResult\(/g)).toHaveLength(1);
  });
});

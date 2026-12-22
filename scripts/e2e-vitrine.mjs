// Teste em navegador REAL (Chromium via Playwright) da vitrine do totem e do painel de TV (PR #95, GPT rodadas 1 a 3).
// Uso: npx vite --port 5199 & node scripts/e2e-vitrine.mjs [url]   (servidor de desenvolvimento: o teste monta a loja pelo store)
// O jsdom não carrega imagem nem calcula altura: aqui as fotos falham de verdade e as senhas são medidas na tela.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.argv[2] ?? 'http://localhost:5199/';
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'OK    ' : 'FALHOU'} ${name}${extra ? ' — ' + extra : ''}`); };

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const CLOUD = 'https://loja.test';
const FOTO = '0b8f1c52-6a1e-4c0a-9d3b-3f0f6a3c1d11';
const browser = await chromium.launch();

/** Loja na nuvem com foto nos produtos dados. `rede.fora`: o Storage não responde; `rede.quebradas`: ids que dão 404. */
async function abrir(pin, codes, rede, photoOf = '') {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  await page.route(`${CLOUD}/**`, (route) => {
    const u = route.request().url();
    if (!u.includes('/object/public/')) return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '[]' });
    if (rede.lenta) return; // nunca responde: só o navegador encerra
    if (rede.fora) return route.abort('internetdisconnected');
    if (rede.quebradas?.some((id) => u.includes(id))) return route.fulfill({ status: 404, body: '{}' });
    return route.fulfill({ status: 200, contentType: 'image/png', headers: { 'cache-control': 'max-age=31536000' }, body: PIXEL });
  });
  await page.goto(url);
  await page.waitForSelector('#root *', { timeout: 20000 });
  await page.waitForTimeout(1500);
  const nomes = await page.evaluate(async ({ pin, codes, CLOUD, FOTO, photoOf }) => {
    const { useTcheStore } = await import('/src/store/useTcheStore.ts');
    const st = () => useTcheStore.getState();
    st().resetDemo();
    useTcheStore.setState({
      outbox: [],
      cloud: { url: CLOUD, anon_key: 'a', email: 'x', access_token: 'jwt', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 36000, tenant_id: st().tenant.id },
      products: st().products.map((p) => (codes.includes(p.code) ? { ...p, photo_path: photoOf || `${p.tenant_id}/${p.id}/${FOTO}.jpg` } : p)),
    });
    st().login(pin);
    return Object.fromEntries(st().products.map((p) => [p.code, { id: p.id, name: p.name }]));
  }, { pin, codes, CLOUD, FOTO, photoOf });
  await page.waitForTimeout(800);
  return { page, nomes, fechar: () => ctx.close() };
}
const vitrine = (page) => page.evaluate(() => {
  const t = [...document.querySelectorAll('div')].find((d) => d.childElementCount === 0 && d.textContent === 'Peça hoje');
  const box = t?.closest('.bg-neutral-950');
  return box ? { prato: t.nextElementSibling.firstElementChild.textContent, foto: !!box.querySelector('img[src*="product-photos"]')?.naturalWidth } : null;
});
const esperaFoto = async (page) => {
  for (let t = 0; t < 4000; t += 100) { if ((await vitrine(page))?.foto) return true; await page.waitForTimeout(100); }
  return false;
};
/** Foto só deste aparelho (101), com a leitura presa: outra gravação aberta no mesmo IndexedDB. Devolve como soltar. */
const prenderArquivo = async (page) => {
  await page.evaluate(async ({ FOTO, PIXEL }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('tchefood-product-photos', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('photos');
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    const loja = db.transaction('photos', 'readwrite').objectStore('photos');
    loja.put(new Blob([Uint8Array.from(atob(PIXEL), (c) => c.charCodeAt(0))], { type: 'image/png' }), FOTO);
    window.__soltar = false;
    const segurar = () => { if (window.__soltar) return db.close(); loja.get('x').onsuccess = segurar; };
    segurar();
    const { useTcheStore } = await import('/src/store/useTcheStore.ts');
    useTcheStore.setState((s) => ({ products: s.products.map((p) => (p.code === '101' ? { ...p, photo_path: `idb:${FOTO}` } : p)) }));
  }, { FOTO, PIXEL: PIXEL.toString('base64') });
  return () => page.evaluate(() => { window.__soltar = true; });
};
/** Prato na vitrine com foto aberta (da nuvem ou do aparelho), ou null. */
const prato = (page) => page.evaluate(() => {
  const box = document.querySelector('.bg-neutral-950.overflow-hidden');
  return box && box.querySelector('img[src^="blob:"], img[src*="product-photos"]')?.naturalWidth ? box.querySelector('.text-5xl').textContent : null;
});
const esperaPrato = async (page, nome, ms) => {
  const inicio = Date.now();
  while (Date.now() - inicio < ms) { if ((await prato(page)) === nome) return Date.now() - inicio; await page.waitForTimeout(100); }
  return null;
};
const painel = (page) => page.getByRole('button', { name: 'Painel TV' }).first().click();

// 1. Foto que não abre não vira vitrine -------------------------------------------------------------------------
const fotos = [
async () => {
  const rede = { fora: true };
  const { page, fechar } = await abrir('8888', ['101', '102'], rede);
  await painel(page);
  await page.waitForTimeout(2500);
  check('TV, Storage fora: tela normal, sem reservar metade para a vitrine', !(await vitrine(page)));
  rede.fora = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  check('TV, a internet voltou: a vitrine aparece com a foto', await esperaFoto(page));
  await fechar();
},
async () => {
  const rede = { fora: true };
  const { page, fechar } = await abrir('4444', ['101'], rede);
  await page.waitForTimeout(2000);
  check('totem, Storage fora: a tela parada de antes', !(await page.locator('.bg-neutral-950').count()) && (await page.getByText('Bem-vindo ao').count()) === 1);
  await fechar();
},
async () => {
  const { page, fechar } = await abrir('8888', ['101'], {}, `idb:${FOTO}`);
  await painel(page);
  await page.waitForTimeout(2500);
  check('TV, arquivo da foto sumiu do aparelho: tela normal', !(await vitrine(page)));
  await fechar();
},
async () => {
  const rede = {};
  const { page, nomes, fechar } = await abrir('8888', ['101', '102', '103'], rede);
  rede.quebradas = [nomes['102'].id];
  await painel(page);
  await esperaFoto(page);
  const vistos = new Map();
  for (let i = 0; i < 60; i++) { const v = await vitrine(page); if (v) vistos.set(v.prato, (vistos.get(v.prato) ?? true) && v.foto); await page.waitForTimeout(500); }
  check('TV, uma das três fotos dá 404: só os outros dois pratos passam, sempre com a foto', !vistos.has(nomes['102'].name) && vistos.has(nomes['101'].name) && vistos.has(nomes['103'].name) && [...vistos.values()].every(Boolean), [...vistos.keys()].join(', '));
  await fechar();
},
// O Chromium não busca de novo a imagem que já está na tela: o erro é avisado no próprio <img>, com o Storage já em 404.
...[['TV', '8888'], ['totem', '4444']].map(([tela, pin]) => async () => {
  const rede = {};
  const { page, nomes, fechar } = await abrir(pin, ['101'], rede);
  if (tela === 'TV') await painel(page);
  const antes = await esperaFoto(page);
  rede.quebradas = [nomes['101'].id];
  const { icone } = await page.evaluate(() => new Promise((resolve) => {
    document.querySelector('img[src*="product-photos"]').dispatchEvent(new Event('error'));
    let icone = 0; const fim = performance.now() + 3000;
    const passo = () => { if (document.querySelector('.bg-neutral-950.overflow-hidden') && !document.querySelector('.bg-neutral-950 img[src*="product-photos"]')) icone++; if (performance.now() < fim) requestAnimationFrame(passo); else resolve({ icone }); };
    requestAnimationFrame(passo);
  }));
  check(`${tela}, a foto única falhou já na tela: volta a tela de antes, sem quadro só com o ícone`, antes && !(await vitrine(page)) && icone === 0, `${icone} quadros com o ícone em 3 s`);
  rede.quebradas = [];
  await page.waitForTimeout(29_000);
  check(`${tela}, a foto voltou a abrir: a vitrine retorna sozinha`, await esperaFoto(page));
  await fechar();
}),
async () => {
  const rede = { lenta: true };
  const { page, fechar } = await abrir('8888', ['101'], rede);
  const foto = (r) => r.url().includes('product-photos');
  let pedidos = 0; let encerrados = 0;
  page.on('request', (r) => { if (foto(r)) pedidos++; });
  page.on('requestfailed', (r) => { if (foto(r)) encerrados++; });
  await painel(page);
  await page.waitForTimeout(600);
  const abertos = pedidos - encerrados;
  for (let i = 0; i < 4; i++) { await page.setViewportSize({ width: i % 2 ? 1920 : 700, height: 1080 }); await page.waitForTimeout(300); }
  await page.setViewportSize({ width: 700, height: 1080 });
  await page.waitForTimeout(500);
  check('TV, vitrine escondida no meio da conferência: o navegador encerra o pedido da foto', abertos === 1 && pedidos > 1 && encerrados === pedidos, `${encerrados} de ${pedidos} encerrados`);
  await fechar();
},
async () => {
  const { page, nomes, fechar } = await abrir('8888', ['102'], {});
  const soltar = await prenderArquivo(page);
  await painel(page);
  const t = await esperaPrato(page, nomes['102'].name, 20_000);
  check('TV, arquivo da foto do aparelho não responde: em 10 s entra o próximo prato', t !== null && t > 8000 && t < 13_000, `${t} ms`);
  await soltar();
  check('TV, o arquivo voltou a responder: o prato dele entra na vez', (await esperaPrato(page, nomes['101'].name, 20_000)) !== null);
  await fechar();
},
async () => {
  const { page, nomes, fechar } = await abrir('4444', [], {});
  const soltar = await prenderArquivo(page);
  await page.waitForTimeout(12_000);
  await soltar();
  await page.waitForTimeout(2000);
  check('totem, só a foto presa: tela parada de antes, e a resposta atrasada não muda a tela', !(await prato(page)) && (await page.getByText('Bem-vindo ao').count()) === 1);
  check('totem, a vitrine entra na tentativa seguinte', (await esperaPrato(page, nomes['101'].name, 32_000)) !== null);
  await fechar();
},
];

// 2. Com a vitrine na tela, toda senha está inteira e visível --------------------------------------------------------
const comVitrine = new Map(); const ruins = []; let casos = 0;
const senhas = (tamanho) => async () => {
  const { page, fechar } = await abrir('8888', ['101'], {});
  await painel(page);
  await esperaFoto(page);
  /** Senhas do totem (número), pedidos do QR ("Mesa 12"), e apps com etiqueta do entregador; nomes compridos. */
  const fila = (tipo, prontas, preparo) => page.evaluate(async ({ tipo, prontas, preparo }) => {
    const { useTcheStore } = await import('/src/store/useTcheStore.ts');
    const { useDeliveryOrders } = await import('/src/lib/deliveryDemo.ts');
    const s = useTcheStore.getState();
    const now = new Date().toISOString();
    const orders = []; const items = []; const apps = [];
    const base = s.orders[0]; const item = s.orderItems.find((i) => i.sector !== 'NONE');
    for (let i = 0; i < prontas + preparo; i++) {
      const id = `e2e-${tipo}-${i}`; const pronto = i < prontas;
      if (tipo === 'app') {
        apps.push({ cancellationPending: false, lastEventAt: now, order: { channel: 'ifood', externalId: id, displayId: String(1000 + i), status: pronto ? 'ready_for_pickup' : 'preparing', fulfillment: 'delivery', customer: { name: 'Maximiliano' } } });
        continue;
      }
      const table = s.tables.filter((t) => t.kind !== 'COUNTER')[i % 12];
      orders.push({ ...base, id, table_id: table.id, status: 'OPEN', pickup_number: null });
      items.push({ ...item, id: `${id}-i`, order_id: id, origin: 'QRCODE_TABLE', status: pronto ? 'READY' : 'PREPARING', created_at: now, prepared_at: now, sector: item.sector });
    }
    window.__e2eItens ??= { orders: s.orders, items: s.orderItems };
    useTcheStore.setState({ orders: [...window.__e2eItens.orders.filter((o) => o.pickup_number === null), ...orders], orderItems: [...window.__e2eItens.items.filter((x) => x.origin !== 'QRCODE_TABLE'), ...items] });
    useDeliveryOrders.setState({ orders: apps });
  }, { tipo, prontas, preparo });
  const medir = () => page.evaluate(() => {
    const cheia = document.fullscreenElement !== null;
    const senhas = [...document.querySelectorAll('main section .grid > div')];
    const cortadas = senhas.filter((c) => { const r = c.getBoundingClientRect(); return r.bottom + (cheia ? 0 : scrollY) > innerHeight + 1 || r.right > innerWidth + 1 || c.scrollWidth > c.clientWidth + 1; });
    return { cheia, vitrine: !!document.querySelector('main .bg-neutral-950'), senhas: senhas.length, cortadas: cortadas.length };
  });
  if (tamanho) {
    const [w, h, cheia] = tamanho;
    await page.setViewportSize({ width: w, height: h });
    if (cheia) { await page.getByRole('button', { name: 'Tela cheia' }).click(); await page.waitForTimeout(300); }
    for (const fonte of [16, 20, 24]) {
      await page.evaluate((f) => { document.documentElement.style.fontSize = `${f}px`; }, fonte);
      for (const tipo of ['qr', 'app']) {
        for (const [pr, pp] of [[0, 0], [1, 1], [2, 3], [3, 3], [3, 6], [6, 6], [9, 3], [12, 12]]) {
          await fila(tipo, pr, pp);
          // A letra mudou sem mudar a fila: a medida seguinte sai em até 1 s.
          await page.waitForTimeout(pr + pp ? 260 : 1100);
          const m = await medir(); casos++;
          const nome = `${w}x${h}${cheia ? ' tela cheia' : ''} fonte ${fonte} ${tipo} ${pr}+${pp}`;
          if (cheia && !m.cheia) ruins.push(`${nome}: não entrou em tela cheia`);
          if (m.vitrine) comVitrine.set(nome, m.senhas);
          if (m.vitrine && m.cortadas) ruins.push(`${nome}: ${m.cortadas} de ${m.senhas}`);
        }
      }
    }
    return fechar();
  }

  // Faixa "Sem internet" empurra o painel para baixo sem mudar a janela.
  await page.setViewportSize({ width: 1280, height: 720 });
  await fila('app', 3, 6);
  await esperaFoto(page);
  await page.context().setOffline(true);
  await page.waitForTimeout(1600);
  const semRede = await medir();
  check('TV, a faixa "Sem internet" apareceu: nenhuma senha cortada com a vitrine', (await page.getByRole('alert').count()) > 0 && !(semRede.vitrine && semRede.cortadas), JSON.stringify(semRede));
  await page.context().setOffline(false);
  check('TV, a faixa saiu: a vitrine volta', await esperaFoto(page));

  // Sem piscar: com a fila parada no limite, a tela não alterna entre os dois formatos.
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '20px'; });
  await fila('qr', 3, 3);
  await page.waitForTimeout(600);
  const trocas = await page.evaluate(() => new Promise((resolve) => {
    let antes = !!document.querySelector('main .bg-neutral-950'); let n = 0; const fim = performance.now() + 4000;
    const passo = () => { const agora = !!document.querySelector('main .bg-neutral-950'); if (agora !== antes) { n++; antes = agora; } if (performance.now() < fim) requestAnimationFrame(passo); else resolve(n); };
    requestAnimationFrame(passo);
  }));
  check('TV, fila parada no limite: a tela não fica alternando', trocas === 0, `${trocas} trocas em 4 s`);
  await fechar();
};

await Promise.all(fotos.map((f) => f()));
await Promise.all([[1920, 1080], [1920, 1080, true], [1366, 768], [1280, 720], [1024, 768], null].map((t) => senhas(t)()));
check(`TV, ${casos} combinações de tela, letra e fila: com a vitrine, nenhuma senha cortada (vitrine em ${comVitrine.size})`, ruins.length === 0, ruins.slice(0, 6).join(' | ') + (ruins.length > 6 ? ` | +${ruins.length - 6}` : ''));
check('TV, fila pequena em 1920x1080 e 1280x720: a vitrine continua aparecendo', comVitrine.has('1920x1080 fonte 16 app 3+3') && comVitrine.has('1280x720 fonte 16 app 1+1'));

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `\n${failed} verificação(ões) falharam` : '\nTodas as verificações passaram');
process.exit(failed ? 1 : 0);

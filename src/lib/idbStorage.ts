/**
 * Adaptador de armazenamento IndexedDB para o middleware persist do Zustand.
 * Mantém a comanda viva no aparelho mesmo sem Wi-Fi (Offline-First).
 * Cai para localStorage em ambientes sem IndexedDB (ex.: testes, WebView antiga).
 */
import type { StateStorage } from 'zustand/middleware';

const DB_NAME = 'tchefood';
const STORE = 'kv';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    const opening = openDb();
    dbPromise = opening;
    // Abertura recusada (sem espaço, por exemplo) não fica guardada: a próxima gravação tenta abrir de novo.
    opening.catch(() => {
      if (dbPromise === opening) dbPromise = null;
    });
  }
  return dbPromise;
}

/**
 * Resolve só quando a transação termina (oncomplete): o pedido pode dar certo e a transação abortar depois,
 * e aí nada foi gravado (GPT, rodada 18 do PR #54). Aborto e erro rejeitam.
 */
function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const t = d.transaction(STORE, mode);
        let result: T;
        let done = false;
        const fail = (e: unknown) => {
          if (done) return;
          done = true;
          reject(e ?? new Error('IndexedDB: transação abortada'));
        };
        t.oncomplete = () => {
          if (done) return;
          done = true;
          resolve(result);
        };
        t.onabort = () => fail(t.error);
        t.onerror = () => fail(t.error);
        const req = run(t.objectStore(STORE));
        const prev = req.onsuccess;
        req.onsuccess = (ev) => {
          prev?.call(req, ev);
          result = req.result;
        };
        req.onerror = () => fail(req.error);
      }),
  );
}

const hasIndexedDB = typeof indexedDB !== 'undefined';

const memory = new Map<string, string>();
const memoryListeners = new Set<() => void>();
/** Avisado quando uma chave passa a existir só na memória ou deixa de ser assim (ver `storedOnlyInMemory`). */
export function subscribeStoredOnlyInMemory(f: () => void): () => void {
  memoryListeners.add(f);
  return () => memoryListeners.delete(f);
}
function keepInMemory(k: string, v: string) {
  const isNew = !memory.has(k);
  memory.set(k, v);
  if (isNew) for (const f of [...memoryListeners]) f();
}
function forgetMemory(k: string) {
  if (memory.delete(k)) for (const f of [...memoryListeners]) f();
}
const fallback: StateStorage = {
  getItem: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return memory.get(k) ?? null;
    }
  },
  setItem: (k, v) => {
    try {
      localStorage.setItem(k, v);
      forgetMemory(k);
    } catch {
      keepInMemory(k, v);
    }
  },
  removeItem: (k) => {
    forgetMemory(k);
    try {
      localStorage.removeItem(k);
    } catch {
      // nada a apagar fora da memória
    }
  },
};

/**
 * A última gravação desta chave ficou só na memória (IndexedDB e localStorage recusaram, por exemplo sem espaço):
 * some ao fechar o app. O adaptador não lança nesse caso (o persist do Zustand grava sem esperar); quem precisa
 * saber antes de uma chamada à nuvem que não pode se perder (acerto com o entregador) confere aqui (Codex no PR #54).
 */
export function storedOnlyInMemory(k: string): boolean {
  return memory.has(k);
}

/**
 * COPIAS DE EMERGENCIA (gravação que o IndexedDB recusou) e a regra que as protege.
 *
 * MODELO (simplificado na rodada 27 do PR #54, depois de oito rodadas de casos de concorrência entre abas):
 *
 *  A. UM ÚNICO ESCRITOR POR APARELHO. Só a instância que obtém o lock exclusivo `navigator.locks` grava, recupera ou
 *     apaga qualquer coisa. Outra aba ou instância do app no mesmo aparelho só LÊ (devolve o mais novo que vê, não
 *     muda nada, não grava). Onde `navigator.locks` não existe, a instância é a escritora (APK: uma WebView por aparelho).
 *     Isso fecha a classe inteira de concorrência entre escritores do app novo; o que resta é só o texto que uma
 *     VERSÃO ANTERIOR do app deixa (ver "foreign" abaixo) e a chave antiga `<nome>::copia`.
 *  B. NENHUM CONTEÚDO É APAGADO SEM ANTES TER SIDO PROVADO INCLUÍDO NO ESTADO QUE FICA, OU GUARDADO EM `::conflito`.
 *     Toda exclusão passa por `retire`: a cópia sai sem registro só se tem o mesmo conteúdo do estado que vale ou se é
 *     de uma gravação ANTERIOR DO MESMO ESCRITOR (a mesma instância; o estado dela só avança, então o mais novo inclui o
 *     mais velho); qualquer outra, de conteúdo diferente, é guardada em `<nome>::conflito::…` antes e só é apagada se a
 *     guarda deu certo. A chave antiga única `<nome>::copia` (mutável, escrita por versões anteriores) NUNCA é apagada
 *     automaticamente: só é lida como candidata e, se perder, o conteúdo dela continua lá.
 *  C. `getItem` só dá o resultado por concluído numa seleção estável: depois de qualquer espera (recuperação no
 *     IndexedDB, com sucesso ou erro) confere se apareceu ou mudou cópia, ou se o próprio IndexedDB mudou, e escolhe de
 *     novo. Esgotadas as tentativas (ou com o IndexedDB ilegível depois de uma recuperação recusada) o resultado é
 *     PROVISÓRIO: devolve o mais novo visto (nunca null, que hidrataria loja vazia), não apaga nada, e QUALQUER
 *     GRAVAÇÃO é recusada até uma nova seleção estável devolver exatamente o que foi hidratado; se devolver outra coisa
 *     (uma cópia mais nova), a gravação continua recusada e a próxima abertura do app hidrata o estado certo.
 *
 * Formato da cópia: { seq, id, v, base }, chave `<nome>::copia::<seq>.<instância>` (uma por gravação, nunca trocada).
 * `base` é a impressão do texto que o IndexedDB tinha quando a cópia foi feita (null: não se sabe); ver `pick`.
 * `blind` marca a cópia feita sem ter lido o IndexedDB na sessão; ver `unread`. As versões anteriores não conhecem o campo
 * e decidem só pelo número: por isso a cópia `blind` sem `base` conta a partir do que a sessão abriu (1, 2, 3… quando
 * abriu do zero), e não pela hora. Assim, se o app voltar para uma versão anterior, ela também não cobre a loja.
 */
const FALLBACK_SUFFIX = '::copia';
const CONFLICT_SUFFIX = '::conflito';
interface Stamped {
  seq: number;
  v: string;
  base?: string | null;
  blind?: boolean;
}
/** Cópia no localStorage: `key` é a chave exata, `raw` o texto lido dela, `id` a instância que gravou ('' na chave antiga). */
interface Entry extends Stamped {
  id: string;
  key: string;
  raw: string;
}
const INSTANCE = (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36)).slice(0, 12);
let lastSeq = 0;
const nextSeq = () => (lastSeq = Math.max(lastSeq + 1, Date.now()));
const seen = (seq: number) => {
  if (seq > lastSeq) lastSeq = seq;
};
const memorySeq = new Map<string, number>();
/** De onde veio o texto que ficou só na memória: a mesma `base` e o mesmo `blind` de uma cópia. */
const memoryFrom = new Map<string, { base: string | null; blind: boolean }>();
/** Impressão do texto que o IndexedDB tinha na última leitura ou gravação boa desta chave (ausente: não se sabe). */
const dbKnown = new Map<string, string | null>();
/** Cópias vistas na última seleção (o `retire` age só sobre elas). */
const seenCopies = new Map<string, Entry[]>();
/** Seleção não concluída: o que foi hidratado e que nenhuma gravação pode promover a estado definitivo. */
const provisional = new Set<string>();
const provisionalValue = new Map<string, string | null>();
/**
 * LEITURA QUE FALHOU NÃO É APARELHO VAZIO (GPT, rodada 1 do PR #92). Chaves abertas nesta sessão sem o IndexedDB ter
 * sido lido, com o texto que está na memória (`v`; null: nada, o app abriu do zero) e a `base` da cópia de onde ele
 * veio (`seq` é o número dela; 0: nenhuma). Enquanto a chave estiver aqui nada entra nem sai do IndexedDB: as gravações vão só para a cópia. Quando ele
 * volta a ser lido, a chave só sai daqui se a seleção devolver exatamente o texto da memória; se devolver outro, a
 * sessão fica provisória (tela bloqueada) e a próxima abertura mostra o que estava no IndexedDB.
 */
const unread = new Map<string, { v: string | null; base: string | null; seq: number }>();
/**
 * Situação do armazenamento, para a tela (GPT, rodada 27 do PR #54, P1-02): 'ok'; 'readonly' (outra instância é a
 * escritora: esta não pode gravar); 'blocked' (a hidratação foi provisória: gravar poderia cobrir um estado mais novo);
 * 'failed' (o que está salvo não pôde ser aberto: gravar cobriria os dados da loja com a demonstração).
 * Fora de 'ok' a tela fica bloqueada (StorageGuard) até recarregar; nada pode parecer gravado.
 */
export type StorageStatus = 'ok' | 'readonly' | 'blocked' | 'failed';
let writerKnown: boolean | null = null;
/**
 * Por que o que está salvo não abriu: 'corrupt' (foi lido, mas não dá para usar); 'unreadable' (não foi lido, e este
 * aparelho já teve dados); 'unknown' (não foi lido, e não dá para saber se já teve); 'missing' (foi lido, está vazio, e
 * este aparelho já teve dados). Só nos ajustes auxiliares: 'blocked' (o que foi aberto não era o mais novo).
 */
export type LoadFailureReason = 'corrupt' | 'unreadable' | 'unknown' | 'missing' | 'blocked';
/** Chaves cujo conteúdo salvo não pôde ser aberto nesta sessão, com o motivo: nada grava nem apaga por cima delas. */
const loadFailures = new Map<string, { reason: LoadFailureReason; detail: string }>();
/**
 * AJUSTES AUXILIARES (metas e taxas do dono, cardápio AR; chaves abertas por `idbSettingsStorage`). Cada um tem a própria
 * trava e a própria situação (`settingsFailure`): o que falha neles para só a parte da tela que usa aquele ajuste e não
 * entra em `getStorageStatus`, que é da operação (GPT, rodada 2 do PR #92, P1-92-R2-02).
 */
const settingsKeys = new Set<string>();
const ofOperation = (k: string) => !settingsKeys.has(k);
let status: StorageStatus = 'ok';
const statusListeners = new Set<() => void>();
export const getStorageStatus = (): StorageStatus => status;
export function subscribeStorageStatus(f: () => void): () => void {
  statusListeners.add(f);
  return () => statusListeners.delete(f);
}
function refreshStatus() {
  status = writerKnown === false ? 'readonly' : [...loadFailures.keys()].some(ofOperation) ? 'failed' : [...provisional].some(ofOperation) ? 'blocked' : 'ok';
  for (const f of [...statusListeners]) f(); // sempre: pode ter mudado só o motivo, ou só a situação de um ajuste
}
const NOT_WRITABLE = {
  readonly: 'Outra instância do app é a escritora neste aparelho: esta só lê.',
  blocked: 'O estado hidratado não era o mais novo: reabra o app.',
  undeleted: 'O aparelho não confirmou a exclusão: nada foi apagado.',
} as const;
/** Erro de `setItem` e `removeItem` quando não dá para gravar ou apagar: o chamador (ex.: `awaitPersisted`) vê a falha. */
export class StorageNotWritableError extends Error {
  constructor(reason: keyof typeof NOT_WRITABLE, cause?: unknown) {
    super(cause instanceof Error ? `${NOT_WRITABLE[reason]} (${cause.message})` : NOT_WRITABLE[reason]);
    this.name = 'StorageNotWritableError';
  }
}
/**
 * A hidratação de `k` falhou (texto corrompido, migração que lança, banco ilegível): o app em memória tem só a
 * demonstração, então toda gravação e exclusão de `k` passa a ser recusada (auditoria geral de 22/12/2026, P1-22).
 */
export function markLoadFailed(k: string, cause: unknown) {
  loadFailures.set(k, {
    reason: cause instanceof StorageUnreadableError ? cause.reason : 'corrupt',
    detail: (cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)).slice(0, 200),
  });
  refreshStatus();
}
/** O estado de `k` foi aberto: o que está em memória volta a ser o da loja. */
export function clearLoadFailed(k: string) {
  if (loadFailures.delete(k)) refreshStatus();
}
/** Falha ao abrir os dados da operação, para a tela cheia: o motivo e o texto técnico para o suporte. */
export const loadFailure = (): { reason: LoadFailureReason; detail: string } | null => [...loadFailures].find(([k]) => ofOperation(k))?.[1] ?? null;
/** Ajustes auxiliares com abertura em andamento, e quantas: do início da hidratação até o estado lido ser aplicado. */
const settingsOpening = new Map<string, number>();
const LOADING = { reason: 'loading', detail: '' } as const;
/** O ajuste auxiliar `k` não pode ser usado nem mudado agora, e por quê (null: está aberto). */
export const settingsFailure = (k: string): { reason: LoadFailureReason | 'loading'; detail: string } | null =>
  settingsOpening.has(k) ? LOADING : loadFailures.get(k) ?? null;
/** Resposta das ações que mudam um ajuste auxiliar enquanto ele não abre. */
export const SETTINGS_LOCKED = 'O que está salvo aqui não abriu neste aparelho. Nada foi mudado: toque em Tentar de novo na tela ou reabra o app.';
export const SETTINGS_LOADING = 'Ainda abrindo o que está salvo neste aparelho. Nada foi mudado: espere um instante e tente de novo.';
/** Por que as ações de `k` são recusadas agora (null: pode mudar). */
export function settingsLocked(k: string): string | null {
  const failure = settingsFailure(k);
  if (!failure) return null;
  return failure.reason === 'loading' ? SETTINGS_LOADING : SETTINGS_LOCKED;
}
/** Chaves que alguém confirmou, na tela, que começam do zero (ver `confirmNewDevice`). */
const confirmedNewKeys = new Set<string>();
/**
 * A chave começa do zero por decisão de quem está no aparelho, nunca sozinha: a PRÓXIMA abertura dela sem dados devolve
 * vazio em vez de falhar. Vale só para essa chave e só para essa abertura, dê ela certo ou não (`getItem` consome). Não
 * apaga nem libera nada: se o IndexedDB não foi lido, a sessão continua sem gravar nele (`unread`).
 */
export function confirmNewDevice(k: string) {
  confirmedNewKeys.add(k);
  unread.delete(k); // a chave vai ser aberta de novo agora
}
function markProvisional(k: string, v: string | null) {
  const held = unread.get(k);
  if (!provisional.has(k)) provisionalValue.set(k, held ? held.v : v); // o que vale é o que foi hidratado primeiro
  provisional.add(k);
  if (settingsKeys.has(k)) loadFailures.set(k, { reason: 'blocked', detail: NOT_WRITABLE.blocked }); // parado até abrir de novo
  refreshStatus();
}
/**
 * Uma seleção estável só encerra o estado provisório se devolve exatamente o que foi hidratado. Se devolve outra coisa
 * (uma cópia mais nova), o estado em memória segue velho: continua provisório (gravação bloqueada) até reabrir o app,
 * mesmo que outra leitura (ex.: a conferência do `awaitPersisted`) já devolva o estado certo.
 */
function settleProvisional(k: string, v: string | null) {
  if (provisional.has(k) && provisionalValue.get(k) !== v) return;
  clearProvisional(k);
}
/**
 * Fim de uma seleção que vale `v`. `read`: o IndexedDB foi lido nela. Se a chave tinha sido aberta sem leitura, é aqui
 * que o texto da memória é conferido com o que o aparelho tem (ver `unread`).
 */
function conclude(k: string, v: string | null, read: boolean, base: string | null = null, seq = 0): string | null {
  const held = unread.get(k);
  if (!read) {
    if (!held && !dbKnown.has(k)) unread.set(k, { v, base, seq });
  } else if (held && held.v !== v) markProvisional(k, v);
  else unread.delete(k);
  settleProvisional(k, v);
  return v;
}
const writerAvailableListeners = new Set<() => void>();
/** A fila do lock já recebeu o lock (a escritora fechou): guardado para quem se inscrever DEPOIS (GPT, rodada 29, P2-01). */
let writerFreed = false;
/**
 * Chamado quando a instância escritora fechou e esta (só leitura) pode assumir: quem escuta recarrega o app. Quem se
 * inscreve depois de o lock já ter sido concedido é avisado na hora (a notificação não se perde).
 */
export function onWriterAvailable(f: () => void): () => void {
  if (writerFreed) {
    f();
    return () => undefined;
  }
  writerAvailableListeners.add(f);
  return () => writerAvailableListeners.delete(f);
}
const WRITER_LOCK = 'tchefood-idb-writer';
let writerPromise: Promise<boolean> | null = null;
/**
 * Esta instância é a única escritora do aparelho? Lock exclusivo `navigator.locks`. Rejeição do pedido do lock NÃO
 * autoriza escrita (GPT, rodada 27, P1-01): só quem obteve o lock grava. Sem `navigator.locks` (contexto sem a API), a
 * instância é a escritora: no APK há uma WebView por aparelho (Chromium 69+ tem Web Locks em contexto seguro); em
 * navegador sem a API vale só a regra de conflito/leitura estável das rodadas anteriores.
 */
export function isStorageWriter(): Promise<boolean> {
  if (writerPromise) return writerPromise;
  const locks = typeof navigator !== 'undefined' ? (navigator as { locks?: LockManager }).locks : undefined;
  if (!locks) {
    writerKnown = true;
    return (writerPromise = Promise.resolve(true));
  }
  writerPromise = (async () => {
    for (let i = 0; i < 4; i++) {
      const got = await new Promise<boolean>((resolve) => {
        locks
          .request(WRITER_LOCK, { ifAvailable: true }, (lock) => {
            if (!lock) {
              resolve(false);
              return undefined;
            }
            resolve(true);
            return new Promise<void>(() => undefined); // segura o lock até a página fechar
          })
          .catch((e: unknown) => {
            console.error('[idbStorage] o pedido do lock de escritor foi rejeitado; esta instância não grava', e);
            resolve(false);
          });
      });
      if (got) return true;
      await new Promise((r) => setTimeout(r, 200)); // a instância anterior pode estar fechando
    }
    return false;
  })().then((ok) => {
    writerKnown = ok;
    refreshStatus();
    if (!ok) {
      // Fila pelo lock: quando a escritora fecha, esta instância (só leitura) é avisada e recarrega para assumir.
      try {
        void locks
          .request(WRITER_LOCK, () => {
            writerFreed = true;
            for (const f of [...writerAvailableListeners]) f();
            return new Promise<void>(() => undefined);
          })
          .catch(() => undefined);
      } catch {
        // sem como esperar: o botão Recarregar da tela continua valendo
      }
    }
    return ok;
  });
  return writerPromise;
}

/**
 * No IndexedDB o valor continua sendo o texto puro da chave `k`, como nas versões anteriores (voltar o app
 * para uma versão anterior lê o mesmo registro; GPT, rodada 19 do PR #54). O número da gravação fica numa
 * chave ao lado (`k::seq`), gravada na mesma transação, no formato `<número>:<impressão do texto>`.
 * Se o texto de `k` não bate com a impressão, ele foi gravado por uma versão anterior do app (que não mexe
 * em `k::seq`) depois da última gravação desta versão: é o mais novo, a não ser que haja uma cópia feita em
 * cima dele (`base`). Sem `k::seq`, vale 0.
 */
const SEQ_SUFFIX = '::seq';
interface Candidate extends Stamped {
  /** Texto gravado por versão que não conhece `k::seq`. */
  foreign?: boolean;
  /** Cópia do localStorage, quando é uma. */
  entry?: Entry;
  /** Estado em memória desta aba (as duas gravações recusadas). */
  mem?: boolean;
  id?: string;
}
/** Duas somas de 53 bits (cyrb53, sementes diferentes) e o tamanho: colisão por acaso é praticamente impossível. */
function cyrb53(str: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
export const fingerprint = (v: string): string => `${cyrb53(v, 0).toString(16)}.${cyrb53(v, 1).toString(16)}.${v.length}`;
const seqRecord = (seq: number, v: string) => `${seq}:${fingerprint(v)}`;
/** Lê `k::seq` (texto `<número>:<impressão>`, ou só o número de uma versão intermediária) para o texto `v`. */
function parseSeq(raw: unknown, v: string): { seq: number; foreign: boolean } {
  if (typeof raw === 'number') return { seq: raw, foreign: false };
  if (typeof raw === 'string') {
    const i = raw.indexOf(':');
    const n = Number(raw.slice(0, i));
    if (i > 0 && Number.isFinite(n)) return { seq: n, foreign: raw.slice(i + 1) !== fingerprint(v) };
  }
  return { seq: 0, foreign: false };
}
/** O envelope { seq, v } gravado direto no IndexedDB pela versão intermediária. */
function unpack(raw: unknown): Stamped | null {
  if (raw && typeof raw === 'object' && typeof (raw as Stamped).v === 'string' && typeof (raw as Stamped).seq === 'number') return raw as Stamped;
  return null;
}
const entryKey = (k: string, seq: number, id: string) => `${k}${FALLBACK_SUFFIX}::${seq.toString(36)}.${id}`;
const conflictKey = (k: string, seq: number, id: string, v: string) => `${k}${CONFLICT_SUFFIX}::${seq.toString(36)}.${id}.${fingerprint(v)}`;
/** Todas as cópias desta chave no localStorage (a chave antiga única e as de uma gravação cada). */
function listEntries(k: string): Entry[] {
  const out: Entry[] = [];
  try {
    const prefix = k + FALLBACK_SUFFIX;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key === null || !(key === prefix || key.startsWith(prefix + '::'))) continue;
      try {
        const raw = localStorage.getItem(key);
        if (raw === null) continue;
        const parsed = JSON.parse(raw) as unknown;
        const st = unpack(parsed);
        if (!st) continue;
        const extra = parsed as { id?: unknown };
        out.push({ ...st, id: typeof extra.id === 'string' ? extra.id : '', key, raw });
      } catch {
        // cópia ilegível: fica onde está, não é lida
      }
    }
  } catch {
    // sem localStorage
  }
  return out;
}
/** Ordem total das cópias: número e, no empate, id da instância. */
const compare = (a: { seq: number; id?: string }, b: { seq: number; id?: string }) => a.seq - b.seq || ((a.id ?? '') < (b.id ?? '') ? -1 : (a.id ?? '') > (b.id ?? '') ? 1 : 0);
const signature = (e: Entry) => `${e.key}\0${e.raw}`;
/** Chegou ou mudou cópia desde a leitura `seenNow`? */
function copiesChanged(k: string, seenNow: Entry[]): boolean {
  const known = new Set(seenNow.map(signature));
  return listEntries(k).some((e) => !known.has(signature(e)));
}
/**
 * ÚNICO caminho que apaga cópias. A chave antiga única nunca é apagada. Cada outra cópia lida (`covered`) sai sem
 * registro só se tem o mesmo conteúdo do estado que vale (`winnerV`) ou é de uma gravação anterior do mesmo escritor
 * (`winnerId`, número menor ou igual): o estado de um escritor só avança, então o mais novo inclui o mais velho. Qualquer
 * outra, de conteúdo diferente, é guardada em `::conflito` primeiro, e só é apagada se a guarda deu certo. Confere que a
 * chave ainda tem o texto lido.
 */
function retire(k: string, covered: Entry[], winnerV: string, winnerId: string | null, winnerSeq: number) {
  for (const e of covered) {
    try {
      if (e.key === k + FALLBACK_SUFFIX) continue; // chave antiga: mutável por versões anteriores, só preservada
      if (localStorage.getItem(e.key) !== e.raw) continue; // trocada ou já removida: não é a que foi lida
      const superseded = e.v === winnerV || (winnerId !== null && e.id === winnerId && e.seq <= winnerSeq);
      if (!superseded) {
        localStorage.setItem(conflictKey(k, e.seq, e.id, e.v), JSON.stringify({ seq: e.seq, id: e.id, v: e.v, base: e.base ?? null } satisfies Stamped & { id: string }));
      }
      localStorage.removeItem(e.key);
    } catch {
      // sem como guardar ou apagar: a cópia fica onde está e é lida de novo
    }
  }
}
function dropMemory(k: string) {
  forgetMemory(k);
  memorySeq.delete(k);
  memoryFrom.delete(k);
}
function clearProvisional(k: string) {
  provisionalValue.delete(k);
  if (provisional.delete(k)) refreshStatus();
}
async function writeDb(k: string, v: string, seq: number) {
  await tx('readwrite', (s) => {
    s.put(seqRecord(seq, v), k + SEQ_SUFFIX);
    return s.put(v, k);
  });
  dbKnown.set(k, fingerprint(v));
  markSaved(k);
  dropMemory(k);
  // As cópias lidas saem pelo `retire` (as do mesmo escritor sem registro, as outras guardadas); a que esta instância ainda não leu fica.
  retire(k, seenCopies.get(k) ?? [], v, INSTANCE, seq);
  seenCopies.delete(k);
}

/** O que o IndexedDB tinha em `k` e `k::seq`, lido na mesma transação (nunca o texto de uma gravação com o número de outra). */
interface Snapshot {
  text: unknown;
  seqRaw: unknown;
}
async function readSnapshot(k: string): Promise<Snapshot> {
  let seqReq: IDBRequest<unknown> | undefined;
  const text = await tx<unknown>('readonly', (st) => {
    seqReq = st.get(k + SEQ_SUFFIX) as IDBRequest<unknown>;
    return st.get(k) as IDBRequest<unknown>;
  });
  return { text, seqRaw: seqReq?.result };
}
const same = (a: unknown, b: unknown) => (typeof a === 'string' || typeof b === 'string' ? a === b : JSON.stringify(a) === JSON.stringify(b));

/**
 * O mais novo entre o IndexedDB (`db`) e o que está fora dele (cópias, memória): o IndexedDB com texto de versão anterior
 * (foreign) vale mais, a não ser que a cópia tenha sido feita em cima desse mesmo texto (`base`), e então a cópia é
 * posterior; sem texto de versão anterior, vale o número maior (empate: o IndexedDB). A cópia feita sem ter lido o
 * IndexedDB (`blind`, ou `base` null nas versões anteriores) não sabe o que ele tinha: o número maior não basta, e ela só
 * vale mais se a `base` for o texto de agora (GPT, rodada 1 do PR #92). As que perdem não somem: `retire` guarda em
 * `::conflito` o que o estado escolhido não inclui.
 */
function pick(db: Candidate | null, outside: Candidate[]): Candidate | null {
  const top = (list: Candidate[]) => list.reduce<Candidate | null>((a, b) => (a && compare(a, b) >= 0 ? a : b), null);
  if (!db) return top(outside);
  const fp = fingerprint(db.v);
  if (db.foreign) return top(outside.filter((c) => c.base === fp)) ?? db;
  const newer = top(outside.filter((c) => c.base === fp || !(c.blind || c.base === null)));
  return newer && newer.seq > db.seq ? newer : db;
}

/**
 * A cópia é mais nova que o IndexedDB e ele voltou a funcionar: a cópia entra no IndexedDB (o registro que a versão
 * anterior do app lê), na mesma transação em que `k` e `k::seq` são lidos de novo, e só se continuarem exatamente
 * como na leitura que escolheu a cópia: se outra versão gravou nesse meio tempo, nada é sobrescrito (devolve false e
 * quem chamou lê de novo; GPT, rodada 21 do PR #54).
 */
async function healFromCopy(k: string, copy: Stamped, snap: Snapshot): Promise<boolean> {
  let applied = false;
  await tx('readwrite', (s) => {
    const text = s.get(k);
    const seq = s.get(k + SEQ_SUFFIX);
    seq.onsuccess = () => {
      if (same(text.result, snap.text) && same(seq.result, snap.seqRaw)) {
        s.put(seqRecord(copy.seq, copy.v), k + SEQ_SUFFIX);
        s.put(copy.v, k);
        applied = true;
      }
    };
    return seq;
  });
  if (applied) dbKnown.set(k, fingerprint(copy.v));
  return applied;
}

/** Quantas seleções seguidas `select` faz até ficar estável; esgotadas, o resultado é provisório (ver acima, item C). */
const MAX_SELECTIONS = 6;

/**
 * Marca no localStorage: este aparelho já teve `k` gravado no IndexedDB. Sai só depois de o IndexedDB confirmar que apagou
 * (`removeItem`). A falta dela não prova nada quando o IndexedDB não foi lido: ela não existe na primeira abertura depois
 * da atualização que a criou.
 */
const SAVED_SUFFIX = '::gravado';
const savedMarked = new Set<string>();
function markSaved(k: string) {
  if (savedMarked.has(k)) return;
  try {
    localStorage.setItem(k + SAVED_SUFFIX, '1');
    savedMarked.add(k);
  } catch {
    // sem localStorage: fica sem a marca, como antes dela
  }
}
/** A marca existe? null: o localStorage não deixou ler, então não se sabe. */
function savedMark(k: string): boolean | null {
  try {
    if (typeof localStorage === 'undefined') return false; // ambiente sem localStorage (testes em Node)
    return localStorage.getItem(k + SAVED_SUFFIX) !== null;
  } catch {
    return null;
  }
}
/** Não há o que abrir, e isso não prova que o aparelho é novo: quem decide é a pessoa, na tela (StorageGuard). */
export class StorageUnreadableError extends Error {
  constructor(
    readonly reason: Exclude<LoadFailureReason, 'corrupt' | 'blocked'>,
    what: string,
    cause?: unknown,
  ) {
    const why = (cause as { message?: string } | null | undefined)?.message;
    super(why ? `${what} (${why})` : what);
    this.name = 'StorageUnreadableError';
  }
}
/**
 * Página dentro de outra (iframe) em que o navegador nega o armazenamento por política: é a demonstração embutida, não o
 * aparelho de uma loja, e nada pode ser lido nem gravado. Abre sem perguntar, só na memória; a trava de `unread` continua.
 */
function deniedInFrame(): boolean {
  if (typeof window === 'undefined' || window.self === window.top) return false;
  try {
    localStorage.getItem(SAVED_SUFFIX);
    return false;
  } catch (e) {
    return e instanceof DOMException && e.name === 'SecurityError';
  }
}

/** `confirmedNew`: quem está no aparelho confirmou, para esta abertura, que a chave começa do zero. */
async function select(k: string, confirmedNew = false): Promise<string | null> {
  const writer = await isStorageWriter();
  let last: Candidate | null = null;
  for (let attempt = 0; attempt < MAX_SELECTIONS; attempt++) {
    let snap: Snapshot | null = null;
    let fromDb: Candidate | null = null;
    let readError: unknown = null;
    try {
      snap = await readSnapshot(k);
    } catch (e) {
      readError = e;
    }
    if (snap) {
      if (typeof snap.text === 'string') {
        const r = parseSeq(snap.seqRaw, snap.text);
        fromDb = { seq: r.seq, v: snap.text, foreign: r.foreign };
        dbKnown.set(k, fingerprint(snap.text));
      } else {
        fromDb = unpack(snap.text);
        dbKnown.set(k, fromDb && fingerprint(fromDb.v));
      }
    }
    const entries = listEntries(k);
    const mem = memory.get(k);
    const outside: Candidate[] = entries.map((e) => ({ seq: e.seq, v: e.v, base: e.base, blind: e.blind, id: e.id, entry: e }));
    if (mem !== undefined) outside.push({ seq: memorySeq.get(k) ?? 0, v: mem, ...memoryFrom.get(k), id: INSTANCE, mem: true });
    const best = pick(fromDb, outside);
    if (writer && fromDb) markSaved(k);
    if (!best) {
      // Só é aparelho novo com o IndexedDB lido, vazio e sem a marca. Nos outros casos devolver null abriria a
      // demonstração no lugar da loja, então a abertura falha e a tela pergunta (GPT, rodada 1 do PR #92).
      const plain = snap ? null : (fallback.getItem(k) as string | null);
      if (plain === null && !confirmedNew) {
        const mark = savedMark(k);
        if (!snap) conclude(k, null, false); // mesmo com a falha, quem gravar depois confere antes
        if (snap && mark) throw new StorageUnreadableError('missing', 'o banco do aparelho abriu vazio, mas já teve dados');
        if (snap && mark === null) throw new StorageUnreadableError('unknown', 'o banco do aparelho abriu vazio e o localStorage não abriu');
        if (!snap && !deniedInFrame()) throw new StorageUnreadableError(mark ? 'unreadable' : 'unknown', 'o banco do aparelho não abriu', readError);
      }
      return conclude(k, plain, snap !== null);
    }
    last = best;
    if (!writer) return best.v; // instância só de leitura: não grava, não recupera, não apaga
    for (const c of [fromDb, ...outside]) if (c && !c.foreign) seen(c.seq);
    seenCopies.set(k, entries);
    if (best.entry && snap) {
      let healed = false;
      try {
        // A cópia foi feita em cima de OUTRO texto do IndexedDB que não é o de agora: o de agora é uma bifurcação
        // e sobrescrevê-lo só vale se ele ficar guardado antes.
        if (fromDb && !fromDb.foreign && typeof snap.text === 'string' && best.base != null && best.base !== fingerprint(snap.text)) {
          localStorage.setItem(conflictKey(k, fromDb.seq, 'db', snap.text), JSON.stringify({ seq: fromDb.seq, id: 'db', v: snap.text, base: null }));
        }
        healed = await healFromCopy(k, best, snap);
      } catch {
        // A recuperação foi recusada. Durante a espera pode ter mudado cópia OU o próprio IndexedDB: só é resultado
        // concluído se tudo continua como na leitura; se o IndexedDB não puder ser relido, o resultado é provisório.
        let again: Snapshot | null = null;
        try {
          again = await readSnapshot(k);
        } catch {
          again = null;
        }
        if (again === null) {
          markProvisional(k, best.v);
          return best.v;
        }
        if (!same(again.text, snap.text) || !same(again.seqRaw, snap.seqRaw) || copiesChanged(k, entries)) continue;
        return conclude(k, best.v, true);
      }
      if (!healed) continue; // o IndexedDB mudou: lê de novo
      retire(k, entries, best.v, best.entry.id, best.seq);
      seenCopies.delete(k);
      // Seleção estável: se apareceu ou mudou cópia durante a recuperação, é mais um candidato; recomeça.
      if (copiesChanged(k, entries)) continue;
      return conclude(k, best.v, true);
    }
    if (best === fromDb && snap) {
      // O IndexedDB já é o mais novo: as cópias lidas que ele não inclui vão para `::conflito`. Se esta sessão ainda não o
      // tinha lido, o texto não é dela, e as cópias dela também são guardadas.
      retire(k, entries, best.v, fromDb.foreign || unread.has(k) ? null : INSTANCE, best.seq);
      seenCopies.delete(k);
    }
    return conclude(k, best.v, snap !== null, best.base, best.seq);
  }
  // Seleção que não ficou estável: devolve o mais novo visto (null hidrataria uma loja vazia), sem apagar nada,
  // e nenhuma gravação é aceita até uma seleção estável devolver exatamente isto.
  if (last) markProvisional(k, last.v);
  return last?.v ?? null;
}

/**
 * Esta sessão pode mexer no IndexedDB em `k`? Só depois de ter lido o que ele tem: se a abertura não conseguiu ler, lê
 * agora e confere com a memória (`conclude`). Falso: continua ilegível, e a gravação vai só para a cópia. Lança quando o
 * que está na memória não é o que vale no aparelho.
 */
async function mayTouchDb(k: string): Promise<boolean> {
  const readable = unread.has(k) && (await readSnapshot(k).then(() => true, () => false));
  // Provisório: só grava se agora a seleção estável devolve o mesmo que foi hidratado; ilegível agora, continua provisório.
  if (readable || provisional.has(k)) await select(k).catch(() => null);
  if (provisional.has(k)) throw new StorageNotWritableError('blocked');
  return !unread.has(k);
}

/** Sem IndexedDB (WebView antiga) o localStorage é o armazenamento, com a mesma regra: não ler não prova que está vazio. */
const localOnly: StateStorage = {
  getItem: (k) => {
    const confirmedNew = confirmedNewKeys.delete(k);
    if (memory.has(k)) return fallback.getItem(k);
    try {
      return typeof localStorage === 'undefined' ? null : localStorage.getItem(k);
    } catch (e) {
      unread.set(k, { v: null, base: null, seq: 0 });
      if (confirmedNew || deniedInFrame()) return null;
      throw new StorageUnreadableError('unknown', 'o localStorage não abriu', e);
    }
  },
  setItem: (k, v) => {
    if (unread.has(k)) {
      let found: string | null;
      try {
        found = localStorage.getItem(k);
      } catch {
        return keepInMemory(k, v);
      }
      if (found !== null) {
        markProvisional(k, found);
        throw new StorageNotWritableError('blocked');
      }
      unread.delete(k);
    }
    return fallback.setItem(k, v);
  },
  removeItem: (k) => {
    if (unread.has(k)) throw new StorageNotWritableError('undeleted');
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(k);
    } catch (e) {
      throw new StorageNotWritableError('undeleted', e);
    }
    forgetMemory(k);
  },
};

export const idbStorage: StateStorage = hasIndexedDB
  ? {
      getItem: (k) => select(k, confirmedNewKeys.delete(k)),
      setItem: async (k, v) => {
        if (!(await isStorageWriter())) throw new StorageNotWritableError('readonly');
        const touch = await mayTouchDb(k);
        let seq = nextSeq();
        try {
          if (!touch) throw new Error('IndexedDB não lido nesta sessão');
          await writeDb(k, v, seq);
        } catch {
          const held = unread.get(k);
          const base = held ? held.base : (dbKnown.get(k) ?? null);
          if (held && base === null) seq = held.seq + 1; // ver o formato da cópia
          if (held) unread.set(k, { v, base, seq }); // a memória avançou: é com este texto que a volta do IndexedDB é conferida
          const key = entryKey(k, seq, INSTANCE);
          const raw = JSON.stringify({ seq, id: INSTANCE, v, base, ...(held ? { blind: true } : {}) });
          try {
            // Chave própria desta gravação: não troca a de outra aba, mesmo com o mesmo número.
            localStorage.setItem(key, raw);
            dropMemory(k);
            retire(k, seenCopies.get(k) ?? [], v, INSTANCE, seq);
            seenCopies.set(k, [{ seq, id: INSTANCE, v, base, key, raw }]);
          } catch {
            memorySeq.set(k, seq);
            memoryFrom.set(k, { base, blind: held !== undefined });
            keepInMemory(k, v);
          }
        }
      },
      /**
       * Apagar o estado é decisão explícita (sair da loja) e só acontece inteiro: primeiro o IndexedDB confirma, e só então
       * saem a memória, as cópias de emergência, os conflitos guardados e a marca. Sem ler ou sem apagar o IndexedDB, nada
       * muda, porque a cópia pode ser o único lugar com as vendas mais novas, e quem chamou recebe o erro (GPT, rodada 2 do
       * PR #92, P0-92-R2-01).
       */
      removeItem: async (k) => {
        if (!(await isStorageWriter())) throw new StorageNotWritableError('readonly');
        if (provisional.has(k)) throw new StorageNotWritableError('blocked'); // apagar agora poderia apagar um estado mais novo
        if (!(await mayTouchDb(k))) throw new StorageNotWritableError('undeleted');
        try {
          await tx('readwrite', (s) => {
            s.delete(k + SEQ_SUFFIX);
            return s.delete(k);
          });
        } catch (e) {
          throw new StorageNotWritableError('undeleted', e);
        }
        dbKnown.set(k, null);
        dropMemory(k);
        seenCopies.delete(k);
        savedMarked.delete(k);
        try {
          const doomed: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key !== null && (key.startsWith(k + FALLBACK_SUFFIX) || key.startsWith(k + CONFLICT_SUFFIX + '::'))) doomed.push(key);
          }
          for (const key of [...doomed, k + SAVED_SUFFIX]) localStorage.removeItem(key);
        } catch {
          // localStorage negado: o que houver lá fica
        }
      },
    }
  : localOnly;

/**
 * Chaves que o persist já abriu. Antes disso a memória tem só o estado inicial, e uma mudança de estado que caia nessa
 * janela mandaria a demonstração para o disco: não é gravada (a abertura troca o estado inteiro logo em seguida).
 */
const openedKeys = new Set<string>();

/**
 * Armazenamento do persist do Zustand: a gravação automática que o `idbStorage` recusa (instância sem lock, hidratação
 * provisória ou que falhou) não vira rejeição solta (`void setItem()` do persist). A recusa já está publicada em `getStorageStatus`
 * (tela bloqueada) e quem precisa saber antes de uma operação que não pode se perder confere por `awaitPersisted`, que lê
 * de volta e só aceita o que voltou igual.
 */
export const idbPersistStorage: StateStorage = {
  getItem: (k) => {
    const found = idbStorage.getItem(k);
    if (!(found instanceof Promise)) {
      openedKeys.add(k);
      return found;
    }
    return found.then((v) => {
      openedKeys.add(k);
      return v;
    });
  },
  removeItem: async (k) => {
    if (loadFailures.has(k) || !openedKeys.has(k)) return;
    try {
      await idbStorage.removeItem(k);
    } catch (e) {
      if (!(e instanceof StorageNotWritableError)) throw e;
      console.error('[idbStorage] exclusão recusada', e); // o `clearStorage` do persist não espera nem devolve o erro
    }
  },
  setItem: async (k, v) => {
    if (loadFailures.has(k) || !openedKeys.has(k)) return;
    try {
      await idbStorage.setItem(k, v);
    } catch (e) {
      if (!(e instanceof StorageNotWritableError)) throw e;
    }
  },
};

/**
 * Para os ajustes auxiliares (ver `settingsKeys`). Sem conseguir ler, o ajuste abre com o padrão na memória e a falha fica
 * registrada só para ele: nada dele é gravado, as mudanças são recusadas (`settingsFailure`) e a parte da tela que o usa
 * mostra o aviso (SettingsGate) até uma nova abertura conseguir ler.
 */
export const idbSettingsStorage: StateStorage = {
  ...idbPersistStorage,
  getItem: (k) => {
    settingsKeys.add(k);
    // Só a abertura do ajuste passa por aqui: o que está na memória vai ser trocado pelo que for lido agora. Se ele estava
    // parado, a falha registrada continua até lá, e nada é gravado no meio do caminho.
    unread.delete(k);
    clearProvisional(k);
    const opened = (v: string | null) => {
      if (!provisional.has(k)) clearLoadFailed(k);
      return v;
    };
    const orDefault = (e: unknown) => {
      if (!(e instanceof StorageUnreadableError)) throw e;
      markLoadFailed(k, e);
      return null;
    };
    try {
      const found = idbPersistStorage.getItem(k);
      return found instanceof Promise ? found.then(opened, orDefault) : opened(found);
    } catch (e) {
      return orDefault(e);
    }
  },
};

/**
 * Para o `onRehydrateStorage` de um ajuste auxiliar: chamada no início de cada abertura, devolve o que o persist chama no
 * fim (recebe só o erro), depois de ler, migrar e aplicar o estado. Entre os dois o ajuste está ABRINDO: ninguém o usa nem
 * o muda, porque a memória ainda não tem o que está salvo, e a mudança seria trocada por ele sem aviso (GPT, rodada 3 do
 * PR #92). O que foi lido mas não dá para usar trava o ajuste, como o que não foi lido. O persist chama de novo com o erro
 * de um ouvinte depois de uma abertura boa: aí ela já terminou.
 */
export function settingsRehydration(k: string): (error: unknown) => void {
  settingsKeys.add(k);
  settingsOpening.set(k, (settingsOpening.get(k) ?? 0) + 1);
  refreshStatus();
  let finished = false;
  return (error) => {
    if (finished) return;
    finished = true;
    const others = settingsOpening.get(k)! - 1;
    if (others > 0) settingsOpening.set(k, others);
    else settingsOpening.delete(k);
    if (error) markLoadFailed(k, error);
    else refreshStatus();
  };
}

/**
 * Pede ao navegador para não apagar os dados do site quando o aparelho ficar sem espaço. Sem a API, ou com o pedido
 * negado, nada muda: é só uma proteção a mais.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    const manager = typeof navigator !== 'undefined' ? (navigator as { storage?: StorageManager }).storage : undefined;
    if (!manager?.persist) return false;
    if (await manager.persisted?.()) return true;
    return await manager.persist();
  } catch {
    return false;
  }
}

/**
 * Cobranças com resultado incerto (MANUAL_REVIEW) por comanda. Persistidas
 * fora da tela de fechamento: sair e voltar ao caixa, ou recarregar o app,
 * não libera nova cobrança na maquininha. Só a conferência explícita do
 * operador (clearReviewHold) remove a trava.
 *
 * Uma trava por PAGAMENTO (chave do pagamento), várias por comanda (r7 P1/P2-D):
 * qualquer trava da comanda bloqueia; tirar uma nunca tira outra. Travas antigas
 * (uma por comanda, sem chave) são migradas e ficam com a chave "order:<id>".
 */
export interface ReviewHold {
  order_id: string;
  amount: number;
  reason: string;
  code: string;
  created_at: string;
  /**
   * Contexto da cobrança incerta, para o gerente registrar a aprovação que a
   * maquininha mostrou sem cobrar de novo. Opcional: travas gravadas antes
   * desta versão não têm esses campos e o gerente informa forma e adquirente.
   */
  method?: 'CREDIT' | 'DEBIT' | 'PIX';
  acquirer?: 'STONE' | 'PAGBANK' | 'MERCADO_PAGO' | 'EXTERNAL';
  terminal_id?: string | null;
  terminal_serial?: string | null;
  /** Mesma chave da cobrança enviada à maquininha: o registro manual nunca duplica. */
  idempotency_key?: string;
  /** Mesa "por item consumido": itens que a cobrança incerta quitaria. */
  item_ids?: string[];
  /** Evidência financeira que a maquininha devolveu (NSU, autorização, ATK, valor...), só o que veio; nunca o PAN. */
  evidence?: Record<string, string>;
  /**
   * Trava de pagamento que não entrou no servidor (CLAIM_RELEASED / PAYMENT_REJECTED): como devolver ao
   * cliente. 'CASH' = devolver o dinheiro; ausente ou 'TERMINAL' = estornar na maquininha.
   */
  refund?: 'TERMINAL' | 'CASH';
  /** ACQUIRER_MISMATCH: chave nova da reserva trocada para a adquirente real (o segredo fica no claimLedger). */
  reclaim_key?: string;
  /**
   * Stone nativa (auditoria #75, rodada 13): o que este aparelho já relatou ao servidor do livro da maquininha para esta
   * cobrança (stoneCentral.ts). `token`: o segredo da reserva, guardado aqui porque a liberação apaga o registro local
   * dela e o relato de um retorno tardio ainda precisa dele. `seen`/`settled`: versões já relatadas. `covered`: no
   * retorno depois da liberação, se o valor voltou a ficar reservado. `refused`: versão que o servidor recusou de vez.
   */
  central?: { token: string; native_id: string; seen: number; settled: number; covered?: boolean; refused?: number };
}

/** Chave da trava: a do pagamento; sem ela (versões antigas), a da comanda. */
export function reviewHoldKey(h: Pick<ReviewHold, 'order_id' | 'idempotency_key'>): string {
  return h.idempotency_key ?? `order:${h.order_id}`;
}

/** Adquirente gravado na trava: Mercado Pago, PagBank e maquininha separada pelo nome; o resto como antes (Stone). */
export function holdAcquirer(acquirer: string): NonNullable<ReviewHold['acquirer']> {
  return acquirer === 'PAGBANK' || acquirer === 'MERCADO_PAGO' || acquirer === 'EXTERNAL' ? acquirer : 'STONE';
}

/**
 * Uma chave do localStorage por trava (auditoria GPT r10, "a verificar 1"): ler a lista inteira, mudar e regravar
 * numa chave só não é atômico entre abas (duas abas gravando juntas, a última apagava a trava da outra). Com uma
 * chave por trava, cada gravação só troca a própria trava.
 */
const PREFIX = 'tchefood.paymentReviewHolds.v3:';
/** Formatos anteriores: a lista inteira numa chave (v2) e uma trava por comanda (v1). Migrados na leitura. */
const LEGACY_LIST_KEY = 'tchefood.paymentReviewHolds.v2';
const LEGACY_KEY = 'tchefood.paymentReviewHolds.v1';
const memory = new Map<string, ReviewHold>();
/**
 * Travas que esta aba mudou e não conseguiu gravar (armazenamento cheio, Safari privado antigo): valem por cima do
 * que for lido, e cada nova mudança tenta gravar de novo. null = tirada aqui.
 */
const unsaved = new Map<string, ReviewHold | null>();
let loaded = false;
const listeners = new Set<(orderId: string) => void>();

/** Avisa a tela quando uma trava muda fora dela (ex.: reserva liberada antes do pagamento chegar ao servidor). */
export function subscribeReviewHolds(fn: (orderId: string) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function notify(orderId: string) {
  for (const fn of [...listeners]) {
    try {
      fn(orderId);
    } catch {
      // Uma tela com erro não impede as outras.
    }
  }
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

const isHold = (h: unknown): h is ReviewHold => typeof h === 'object' && h !== null && typeof (h as ReviewHold).order_id === 'string';

/** Lista no formato antigo (v1/v2). null = leitura bloqueada ou conteúdo corrompido. */
function readList(key: string): ReviewHold[] | null {
  try {
    const st = storage();
    if (!st) return null;
    const raw = st.getItem(key);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter(isHold) : [];
  } catch {
    return null;
  }
}

/** As travas gravadas (uma chave cada). null = leitura bloqueada: fica com a cópia em memória. */
function readStored(): Map<string, ReviewHold> | null {
  const st = storage();
  if (!st) return null;
  try {
    const out = new Map<string, ReviewHold>();
    const keys: string[] = [];
    for (let i = 0; i < st.length; i++) {
      const k = st.key(i);
      if (k && k.startsWith(PREFIX)) keys.push(k);
    }
    for (const k of keys) {
      const key = k.slice(PREFIX.length);
      const raw = st.getItem(k);
      if (raw === null) continue; // outra aba tirou entre a lista e a leitura
      let h: unknown = null;
      try {
        h = JSON.parse(raw);
      } catch {
        h = null;
      }
      // Corrompida: a cópia da última leitura (se houver).
      const v = isHold(h) && reviewHoldKey(h) === key ? h : memory.get(key);
      if (v) out.set(key, v);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Atualiza a cópia em memória com o que está guardado agora (outra aba pode ter gravado uma trava). Lido a cada
 * uso; cada mudança grava só a trava que mudou, na própria chave.
 */
function load() {
  const stored = readStored();
  if (stored) {
    memory.clear();
    for (const [k, h] of stored) memory.set(k, h);
    for (const [k, h] of unsaved) {
      if (h) memory.set(k, h);
      else memory.delete(k);
    }
    migrateLegacy(LEGACY_LIST_KEY);
  }
  if (loaded) return;
  loaded = true;
  listenOtherTabs();
  migrateLegacy(LEGACY_KEY);
}

/**
 * Travas no formato antigo (também as de uma aba que ainda roda a versão anterior): cada uma que não existe no
 * formato novo é gravada nele; a chave antiga só sai depois que todas foram gravadas (sem isso a trava se perderia
 * ao reabrir o app).
 */
function migrateLegacy(legacyKey: string) {
  try {
    if (storage()?.getItem(legacyKey) == null) return;
  } catch {
    return;
  }
  const legacy = readList(legacyKey);
  if (!legacy || legacy.length === 0) {
    if (legacy) {
      try {
        storage()?.removeItem(legacyKey);
      } catch {
        // Sem armazenamento.
      }
    }
    return;
  }
  const migrated: Array<[string, ReviewHold]> = [];
  for (const h of legacy) {
    const k = reviewHoldKey(h);
    if (memory.has(k) || unsaved.has(k)) continue;
    memory.set(k, h);
    migrated.push([k, h]);
  }
  if (!persist(migrated)) return;
  try {
    storage()?.removeItem(legacyKey);
  } catch {
    // Sem armazenamento.
  }
}

/** Outra aba mudou as travas: a tela desta aba se atualiza. */
function listenOtherTabs() {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  window.addEventListener('storage', (e) => {
    if (e.key !== null && !e.key.startsWith(PREFIX) && e.key !== LEGACY_LIST_KEY) return;
    const before = new Set([...memory.values()].map((h) => h.order_id));
    load();
    for (const h of memory.values()) before.add(h.order_id);
    for (const orderId of before) notify(orderId);
  });
}

/**
 * Grava as travas mudadas agora (`changed`) e as que ficaram sem gravar antes, cada uma na própria chave.
 * true = as mudadas agora ficaram gravadas (as que falham ficam por cima, em memória, e a próxima mudança tenta).
 */
function persist(changed: Array<[string, ReviewHold | null]> = []): boolean {
  for (const [k, h] of changed) unsaved.set(k, h);
  const st = storage();
  if (!st) return false;
  for (const [k, h] of [...unsaved]) {
    try {
      if (h) st.setItem(PREFIX + k, JSON.stringify(h));
      else st.removeItem(PREFIX + k);
      unsaved.delete(k);
    } catch {
      // Cheio ou bloqueado: a trava continua em memória (por cima do que for lido) e a próxima mudança tenta de novo.
    }
  }
  return changed.every(([k]) => !unsaved.has(k));
}

/** Contas com trava não gravada neste aparelho (para o aviso dizer quais). */
export function unsavedReviewHoldOrders(): string[] {
  if (!reviewHoldsUnsaved()) return [];
  const ids = new Set<string>();
  for (const [k, h] of unsaved) {
    const order = h?.order_id ?? memory.get(k)?.order_id;
    if (order) ids.add(order);
  }
  return [...ids];
}

/**
 * Há trava que não ficou gravada neste aparelho (some se o app fechar): a tela mostra um aviso fixo até gravar.
 * Fora do navegador (sem localStorage) não há onde gravar: não conta.
 */
export function reviewHoldsUnsaved(): boolean {
  if (unsaved.size === 0) return false;
  try {
    return typeof localStorage !== 'undefined';
  } catch {
    // Acesso bloqueado (SecurityError): o navegador tem o armazenamento e a trava não ficou gravada.
    return true;
  }
}

/**
 * A trava `key` está gravada no aparelho? Tenta gravar de novo antes de responder. false = o aparelho tem armazenamento
 * e a trava está só na memória (some se o app fechar). Fora do navegador não há onde gravar: conta como gravada.
 */
export function reviewHoldSaved(key: string): boolean {
  if (!unsaved.has(key)) return true;
  persist();
  return !unsaved.has(key) || !reviewHoldsUnsaved();
}

/** Todas as travas da comanda, da mais antiga para a mais nova. */
export function getReviewHolds(orderId: string): ReviewHold[] {
  load();
  return [...memory.values()].filter((h) => h.order_id === orderId).sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Todas as travas deste aparelho (para o relato das pendências da Stone ao servidor). */
export function allReviewHolds(): ReviewHold[] {
  load();
  return [...memory.values()];
}

/** A trava da comanda mostrada agora (a mais antiga); resolvida, aparece a próxima. null = nenhuma. */
export function getReviewHold(orderId: string): ReviewHold | null {
  return getReviewHolds(orderId)[0] ?? null;
}

/** A trava do pagamento com esta chave. */
export function getReviewHoldByKey(key: string): ReviewHold | null {
  load();
  return memory.get(key) ?? null;
}

/**
 * O relato ao servidor (segredo da reserva e versões) das travas da Stone que já saíram, por chave do pagamento (Codex
 * em f121fe0, PR #75): a Stone pode mandar outro retorno DEPOIS de a trava sair, a recuperação recria a trava sem o
 * segredo, e sem ele o servidor não ficaria sabendo. Guardado fora da trava, no mesmo armazenamento; ficam os
 * RETIRED_MAX mais novos (o livro nativo também guarda por quantidade, não por tempo).
 */
const RETIRED_PREFIX = 'tchefood.stoneCentralRetired.v1:';
const RETIRED_MAX = 500;
type Central = NonNullable<ReviewHold['central']>;
/** Só quando não há armazenamento (ou a gravação falhou): vale até o app fechar. */
const retiredMemory = new Map<string, Central>();

/**
 * Guarda o relato da trava que vai sair. false = o aparelho TEM armazenamento e não aceitou a gravação (cheio ou
 * bloqueado): quem chama não tira a trava, porque depois de um reinício não sobraria o segredo (Codex em dd959a2).
 * Sem armazenamento nenhum (fora do navegador) não há o que gravar: fica na memória.
 */
function retireCentral(h: ReviewHold): boolean {
  if (!h.idempotency_key || !h.central) return true;
  // `refused` é da versão que a trava mostrava; a trava nova mostra outra.
  const { refused: _refused, ...central } = h.central;
  const st = storage();
  if (!st) {
    retiredMemory.set(h.idempotency_key, central);
    return true;
  }
  try {
    st.setItem(RETIRED_PREFIX + h.idempotency_key, JSON.stringify({ at: Date.now(), central }));
  } catch {
    retiredMemory.set(h.idempotency_key, central);
    return false;
  }
  retiredMemory.delete(h.idempotency_key);
  try {
    const all: Array<[string, number]> = [];
    for (let i = 0; i < st.length; i++) {
      const k = st.key(i);
      if (!k || !k.startsWith(RETIRED_PREFIX)) continue;
      let at = 0;
      try {
        at = Number((JSON.parse(st.getItem(k) ?? '{}') as { at?: unknown }).at) || 0;
      } catch {
        at = 0;
      }
      all.push([k, at]);
    }
    all.sort((x, y) => y[1] - x[1]);
    for (const [k] of all.slice(RETIRED_MAX)) st.removeItem(k);
  } catch {
    // A limpeza dos mais antigos fica para a próxima saída.
  }
  return true;
}

let clearBlockedByStorage = false;
/** A última saída de trava foi recusada porque o aparelho não gravou o segredo do relato da Stone. */
export function reviewHoldClearBlockedByStorage(): boolean {
  return clearBlockedByStorage;
}
export const HOLD_CENTRAL_UNSAVED =
  'Este aparelho não conseguiu gravar os dados desta pendência da Stone (armazenamento cheio ou bloqueado). A trava continua: libere espaço no aparelho e tente de novo, ou chame o suporte.';

function retiredCentral(key: string): Central | undefined {
  const mem = retiredMemory.get(key);
  if (mem) return mem;
  try {
    const raw = storage()?.getItem(RETIRED_PREFIX + key);
    if (!raw) return undefined;
    const c = (JSON.parse(raw) as { central?: Partial<Central> }).central;
    if (!c || typeof c.token !== 'string' || !c.token || typeof c.native_id !== 'string' || !Number.isSafeInteger(c.seen) || !Number.isSafeInteger(c.settled)) return undefined;
    return { token: c.token, native_id: c.native_id, seen: c.seen as number, settled: c.settled as number, ...(typeof c.covered === 'boolean' ? { covered: c.covered } : {}) };
  } catch {
    return undefined;
  }
}

/** Grava (ou troca) a trava DESTE pagamento; as outras travas da comanda ficam. */
export function setReviewHold(hold: Omit<ReviewHold, 'created_at'> & { created_at?: string }): ReviewHold {
  load();
  const key = reviewHoldKey(hold);
  const prev = memory.get(key);
  // O relato ao servidor (central) não se perde quando a trava é regravada por quem não o conhece (recuperação, telas).
  // Trava recriada depois de ter saído (retorno tardio visto pela recuperação): o segredo guardado na saída volta.
  const central = hold.central ?? prev?.central ?? (hold.idempotency_key ? retiredCentral(hold.idempotency_key) : undefined);
  const full = { ...hold, ...(central ? { central } : {}), created_at: prev?.created_at ?? new Date().toISOString() };
  memory.set(key, full);
  persist([[key, full]]);
  notify(hold.order_id);
  return full;
}

/**
 * `authorized`: a liberação passou pela autorização do gerente (PIN conferido). `examined`: a versão da evidência que o
 * gerente efetivamente conferiu, capturada quando a conferência COMEÇOU (a recuperação pode atualizar a trava depois).
 */
export interface ClearOptions {
  authorized?: boolean;
  examined?: { ledger_id: string; ledger_rev: string } | null;
  /** Só pergunta às guardas se a trava sairia: nada é removido e nenhuma guarda executa efeito definitivo. */
  dryRun?: boolean;
  /**
   * Prepara a saída sem remover: as guardas rodam por inteiro (inclusive o efeito definitivo, como a resolução nativa
   * da Stone), mas a trava fica. Para quem ainda vai gravar algo (o pagamento, o registro do estorno) antes de a trava
   * sair: o passo que pode falhar acontece ANTES, e a saída de verdade vem depois, com as mesmas opções.
   */
  prepareOnly?: boolean;
}

const clearGuards = new Set<(h: ReviewHold, opts: ClearOptions) => boolean>();
/**
 * Quem precisa aprovar antes de a trava sair (ex.: a ponte da Stone só deixa sair a trava de uma pendência que ela mesma
 * encerrou, para a versão conferida). A trava só é removida se TODOS aprovarem; a aprovação vem ANTES da remoção.
 */
export function onBeforeReviewHoldCleared(fn: (h: ReviewHold, opts: ClearOptions) => boolean): void {
  clearGuards.add(fn);
}

/**
 * Limpeza ADMINISTRATIVA do armazenamento local (testes e reinício da demonstração): apaga as travas da comanda sem
 * perguntar às guardas. NÃO é liberação financeira e nenhuma tela chama isto; liberar é sempre clearReviewHold.
 */
export function purgeReviewHolds(orderId: string): void {
  load();
  const removed: Array<[string, null]> = [];
  for (const [k, h] of [...memory.entries()]) {
    if (h.order_id !== orderId) continue;
    retireCentral(h);
    memory.delete(k);
    removed.push([k, null]);
  }
  if (removed.length === 0) return;
  persist(removed);
  notify(orderId);
}

/**
 * Tira a trava do pagamento `key` (reviewHoldKey). Sem `key`: tira todas as travas da comanda (só para limpeza e testes;
 * as telas sempre dizem qual trava resolveram). Devolve false (e a trava fica) se uma guarda não aprova a saída.
 */
export function clearReviewHold(orderId: string, key?: string, opts: ClearOptions = {}): boolean {
  load();
  clearBlockedByStorage = false;
  const removed: Array<[string, null]> = [];
  const cleared: ReviewHold[] = [];
  if (key !== undefined) {
    const h = memory.get(key);
    if (h && h.order_id === orderId) cleared.push(h);
  } else {
    for (const h of memory.values()) if (h.order_id === orderId) cleared.push(h);
  }
  // Nenhuma trava sai sem a aprovação das guardas (resolução nativa confirmada ANTES da remoção).
  for (const h of cleared) {
    for (const guard of clearGuards) {
      let ok = false;
      try {
        ok = guard(h, opts);
      } catch {
        ok = false;
      }
      if (!ok) return false;
    }
  }
  if (opts.dryRun || opts.prepareOnly) return true;
  // O segredo do relato da Stone fica gravado ANTES de a trava sair (a versão de agora: uma guarda pode tê-la regravado).
  // Sem a gravação, a trava fica: um retorno depois de reiniciar o app não teria como ser relatado ao servidor.
  for (const h of cleared) {
    if (!retireCentral(memory.get(reviewHoldKey(h)) ?? h)) {
      clearBlockedByStorage = true;
      return false;
    }
  }
  // Pela chave, não pelo objeto: uma guarda pode ter regravado a trava (evidência nova) antes de aprovar a saída.
  for (const h of cleared) {
    const k = reviewHoldKey(h);
    if (memory.delete(k)) removed.push([k, null]);
  }
  persist(removed);
  notify(orderId);
  return true;
}

/**
 * Reservas de pagamento (payment_claims) do ponto de vista deste aparelho, guardadas fora da tela:
 *  - em andamento AQUI agora (memória): a tela não oferece "Liberar reserva" para a cobrança que ela mesma
 *    está fazendo;
 *  - tomadas e ainda sem fim conhecido (persistido): reserva feita e o app caiu antes de terminar a cobrança.
 *    A reserva aparece na lista de reservas presas (vinda do servidor) com o aviso de que foi este aparelho;
 *  - liberação pendente (persistido): a maquininha recusou, mas a liberação não chegou ao servidor. O laço
 *    de sincronização tenta de novo; até lá a reserva aparece na lista para o gerente.
 *  - cobrança terminada aguardando o servidor (persistido, estado 'settled'): o pagamento foi registrado aqui
 *    e a reserva precisa continuar viva (batimento pelo laço de sincronização) até o servidor consumi-la.
 *
 * O segredo da reserva (release_token) é gerado AQUI, gravado antes de chamar o servidor e nunca mostrado.
 */
export interface LocalClaim {
  key: string;
  order_id: string;
  started_at: string;
  /** Segredo da reserva (32 bytes em hex). Ausente em registros de versões anteriores. */
  release_token?: string | null;
  /** 'charging': cobrança em andamento (ou o app caiu no meio). 'settled': fim conhecido, aguardando o servidor. */
  state?: 'charging' | 'settled';
  /** Leituras do servidor em que a reserva não apareceu (para limpar registros de cobranças que caíram). */
  absent_count?: number;
  absent_first_at?: number;
  /** Termos da reserva pedida (o pagamento registrado com a chave precisa bater). Ausente em registros antigos. */
  terms?: ClaimTerms;
}

export interface ClaimTerms {
  method: string;
  acquirer: string;
  amount_cents: number;
  /** Reserva pedida depois, para um pagamento já registrado que a nuvem recusou sem reserva (claimRecovery). */
  recovery?: true;
}

/** Segredo novo da reserva: 32 bytes aleatórios em hex (64 caracteres). */
export function generateReleaseToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface PendingRelease {
  key: string;
  order_id: string;
  reason: string;
  created_at: string;
  last_error: string | null;
  /** Segredo da reserva para liberar sem PIN (nunca mostrado). null = só o gerente libera. */
  release_token: string | null;
  /** O servidor recusou de vez (ou falta o segredo): não tenta mais sozinho; só o gerente libera. */
  final?: boolean;
  /**
   * A chamada da reserva ficou sem resposta: o servidor pode gravá-la depois. "Não existe" (TF005) não encerra;
   * só depois de 3 respostas "não existe" espaçadas por 2 min ou mais.
   */
  unknown_claim?: boolean;
  not_found_count?: number;
  not_found_first_at?: number;
}

interface Ledger {
  inFlight: LocalClaim[];
  pendingReleases: PendingRelease[];
}

/**
 * Uma chave do localStorage por entrada (auditoria GPT r10, "a verificar 1"): ler a lista inteira, mudar e regravar
 * numa chave só não é atômico entre abas (duas abas gravando juntas, a última apagava a reserva da outra, com o
 * segredo). Com uma chave por reserva, cada gravação só troca a própria entrada; a operação continua síncrona (a
 * reserva é gravada antes de chamar o servidor), sem depender de navigator.locks.
 */
const PREFIX = 'tchefood.paymentClaims.v2:';
const CLAIM_PREFIX = `${PREFIX}c:`;
const RELEASE_PREFIX = `${PREFIX}r:`;
/** Formato anterior: o registro inteiro numa chave (migrado na leitura; só sai depois de gravado no novo). */
const LEGACY_KEY = 'tchefood.paymentClaims.v1';
const active = new Set<string>();
let ledger: Ledger | null = null;

/**
 * 'none': ambiente sem localStorage (fora do navegador): o registro vive só na memória, como sempre foi.
 * 'blocked': o navegador tem o armazenamento, mas o acesso falha. 'ok': lê e grava.
 */
type Access = { kind: 'none' } | { kind: 'blocked' } | { kind: 'ok'; st: Storage };

function access(): Access {
  try {
    return typeof localStorage === 'undefined' ? { kind: 'none' } : { kind: 'ok', st: localStorage };
  } catch {
    return { kind: 'blocked' };
  }
}

const emptyLedger = (): Ledger => ({ inFlight: [], pendingReleases: [] });

/**
 * Entradas que esta aba mudou e não conseguiu gravar (armazenamento cheio, Safari privado antigo): valem por cima
 * do que for lido, e cada nova mudança tenta gravá-las de novo. null = apagada aqui.
 */
const unsavedClaims = new Map<string, LocalClaim | null>();
const unsavedReleases = new Map<string, PendingRelease | null>();

function overlay<T extends { key: string }>(list: T[], unsaved: Map<string, T | null>): T[] {
  if (unsaved.size === 0) return list;
  const out = list.filter((x) => !unsaved.has(x.key));
  for (const v of unsaved.values()) if (v) out.push(v);
  return out;
}

const isEntry = (v: unknown, key: string): boolean =>
  typeof v === 'object' && v !== null && (v as { key?: unknown }).key === key && typeof (v as { order_id?: unknown }).order_id === 'string';

/** Ordem estável entre abas (a ordem das chaves do localStorage não é a da gravação). */
function byTime<T>(list: T[], at: (x: T) => string): T[] {
  return list
    .map((x, i) => [x, i] as const)
    .sort(([a, i], [b, j]) => at(a).localeCompare(at(b)) || i - j)
    .map(([x]) => x);
}

/** Lê as entradas gravadas (uma chave cada). Lança se o acesso falhar. Entrada corrompida: a da última leitura. */
function readStored(st: Storage): Ledger {
  const prevClaims = new Map((ledger?.inFlight ?? []).map((c) => [c.key, c]));
  const prevReleases = new Map((ledger?.pendingReleases ?? []).map((r) => [r.key, r]));
  const out = emptyLedger();
  const keys: string[] = [];
  for (let i = 0; i < st.length; i++) {
    const k = st.key(i);
    if (k && k.startsWith(PREFIX)) keys.push(k);
  }
  for (const k of keys) {
    const isClaim = k.startsWith(CLAIM_PREFIX);
    if (!isClaim && !k.startsWith(RELEASE_PREFIX)) continue;
    const key = k.slice(isClaim ? CLAIM_PREFIX.length : RELEASE_PREFIX.length);
    const raw = st.getItem(k);
    if (raw === null) continue; // outra aba apagou entre a lista e a leitura
    let v: unknown = null;
    try {
      v = JSON.parse(raw);
    } catch {
      v = null;
    }
    if (!isEntry(v, key)) v = (isClaim ? prevClaims.get(key) : prevReleases.get(key)) ?? null;
    if (!v) continue;
    if (isClaim) out.inFlight.push(v as LocalClaim);
    else out.pendingReleases.push(v as PendingRelease);
  }
  migrateLegacy(st, out);
  return out;
}

/**
 * Registro no formato antigo (uma chave só; também o de uma aba que ainda roda a versão anterior): cada entrada que
 * não existe no formato novo é gravada nele; a chave antiga só sai depois que todas foram gravadas.
 */
function migrateLegacy(st: Storage, out: Ledger) {
  const raw = st.getItem(LEGACY_KEY);
  if (raw === null) return;
  let parsed: Partial<Ledger>;
  try {
    parsed = JSON.parse(raw) as Partial<Ledger>;
  } catch {
    return; // corrompido: fica onde está
  }
  let all = true;
  const move = <T extends { key: string }>(list: unknown, have: T[], prefix: string) => {
    if (!Array.isArray(list)) return;
    for (const e of list as T[]) {
      if (!e || typeof e.key !== 'string' || !isEntry(e, e.key) || have.some((x) => x.key === e.key)) continue;
      have.push(e);
      try {
        st.setItem(prefix + e.key, JSON.stringify(e));
      } catch {
        all = false; // vale pela leitura; tenta de novo na próxima
      }
    }
  };
  move(parsed?.inFlight, out.inFlight, CLAIM_PREFIX);
  move(parsed?.pendingReleases, out.pendingReleases, RELEASE_PREFIX);
  if (!all) return;
  try {
    st.removeItem(LEGACY_KEY);
  } catch {
    // fica para a próxima leitura (as entradas já existem no formato novo e não são copiadas de novo)
  }
}

/**
 * O registro como está guardado agora, com as mudanças desta aba que não foram gravadas por cima. Lido do
 * armazenamento a cada uso (não de uma cópia desta aba): outra aba pode ter gravado uma reserva no meio.
 * Fora do navegador: a cópia em memória.
 */
function load(): Ledger {
  const a = access();
  if (a.kind === 'none') return (ledger ??= emptyLedger());
  let base = emptyLedger();
  if (a.kind === 'ok') {
    try {
      base = readStored(a.st);
    } catch {
      // Leitura bloqueada: a última leitura (o servidor ainda lista as reservas abertas).
      base = ledger ? { inFlight: [...ledger.inFlight], pendingReleases: [...ledger.pendingReleases] } : emptyLedger();
    }
  }
  const out = {
    inFlight: byTime(overlay(base.inFlight, unsavedClaims), (c) => c.started_at ?? ''),
    pendingReleases: byTime(overlay(base.pendingReleases, unsavedReleases), (r) => r.created_at ?? ''),
  };
  ledger = out;
  return out;
}

function byKey<T extends { key: string }>(list: T[]): Map<string, string> {
  return new Map(list.map((x) => [x.key, JSON.stringify(x)]));
}

function noteChanges<T extends { key: string }>(before: Map<string, string>, after: T[], unsaved: Map<string, T | null>, changed: Set<string>) {
  const now = new Map(after.map((x) => [x.key, x]));
  for (const [k, v] of now) {
    if (before.get(k) !== JSON.stringify(v)) {
      unsaved.set(k, v);
      changed.add(k);
    }
  }
  for (const k of before.keys()) {
    if (!now.has(k)) {
      unsaved.set(k, null);
      changed.add(k);
    }
  }
}

/** Grava (ou apaga) cada entrada pendente na própria chave; a que grava sai de `unsaved`. */
function flush<T>(st: Storage, prefix: string, unsaved: Map<string, T | null>) {
  for (const [k, v] of [...unsaved]) {
    try {
      if (v) st.setItem(prefix + k, JSON.stringify(v));
      else st.removeItem(prefix + k);
      unsaved.delete(k);
    } catch {
      // Cheio ou bloqueado: fica por cima, em memória, e tenta de novo na próxima mudança.
    }
  }
}

/**
 * Lê, muda e grava SÓ as entradas que mudaram, cada uma na própria chave, no mesmo passo síncrono: duas abas
 * mudando reservas diferentes ao mesmo tempo não apagam uma a outra (o segredo de cada uma fica). Síncrono de
 * propósito: a reserva é gravada antes da chamada ao servidor.
 * Gravação que falha: a mudança fica por cima do que for lido (unsaved*) e a próxima mudança tenta de novo.
 * Devolve se as entradas mudadas agora ficaram gravadas (fora do navegador, sempre true: não há onde gravar).
 */
function mutate<T>(change: (l: Ledger) => T): { value: T; durable: boolean } {
  const l = load();
  const beforeClaims = byKey(l.inFlight);
  const beforeReleases = byKey(l.pendingReleases);
  const value = change(l);
  ledger = l;
  const a = access();
  if (a.kind === 'none') return { value, durable: true };
  const changedClaims = new Set<string>();
  const changedReleases = new Set<string>();
  noteChanges(beforeClaims, l.inFlight, unsavedClaims, changedClaims);
  noteChanges(beforeReleases, l.pendingReleases, unsavedReleases, changedReleases);
  if (a.kind === 'ok') {
    flush(a.st, CLAIM_PREFIX, unsavedClaims);
    flush(a.st, RELEASE_PREFIX, unsavedReleases);
  }
  const durable = a.kind === 'ok' && ![...changedClaims].some((k) => unsavedClaims.has(k)) && ![...changedReleases].some((k) => unsavedReleases.has(k));
  return { value, durable };
}

/**
 * Desfaz a mudança não gravada desta reserva (volta ao que está guardado). Para a reserva nova que não pôde ser
 * gravada: nada foi pedido ao servidor, e um registro anterior com a mesma chave (gravado) continua valendo.
 */
export function forgetUnsavedClaim(key: string): void {
  unsavedClaims.delete(key);
  active.delete(key);
  if (access().kind !== 'none') load();
}

/** Contas com reserva ou liberação não gravada neste aparelho (para o aviso dizer quais). */
export function unsavedClaimOrders(): string[] {
  const ids = new Set<string>();
  for (const v of unsavedClaims.values()) if (v) ids.add(v.order_id);
  for (const v of unsavedReleases.values()) if (v) ids.add(v.order_id);
  return [...ids];
}

/** Há mudança do registro de reservas que não foi gravada neste aparelho. */
export function claimLedgerUnsaved(): boolean {
  return unsavedClaims.size > 0 || unsavedReleases.size > 0;
}

/**
 * A reserva vai ser pedida; a cobrança vai começar. Gravado ANTES de chamar o servidor (com o segredo): se a
 * resposta se perder, o aparelho ainda consegue liberar a reserva que o servidor criou.
 * Devolve false quando não ficou gravado no aparelho (cheio ou bloqueado): quem chama não pede a reserva.
 */
export function beginLocalClaim(key: string, orderId: string, releaseToken: string | null = null, terms?: ClaimTerms): boolean {
  active.add(key);
  return mutate((l) => {
    l.inFlight = [...l.inFlight.filter((c) => c.key !== key), { key, order_id: orderId, started_at: new Date().toISOString(), release_token: releaseToken, state: 'charging', ...(terms ? { terms } : {}) }];
  }).durable;
}

/** Fim conhecido (pago ou em conferência): o registro fica, com o segredo, até o servidor consumir ou liberar. */
export function settleLocalClaim(key: string): void {
  active.delete(key);
  mutate((l) => {
    l.inFlight = l.inFlight.map((c) => (c.key === key ? { ...c, state: 'settled' as const } : c));
  });
}

/** Todos os registros de reserva deste aparelho. */
export function inFlightClaims(): LocalClaim[] {
  return [...load().inFlight];
}

/**
 * Leitura do servidor sem a reserva (`nowMs`) ou com ela (null, zera a contagem). Devolve a contagem atual.
 */
export function markClaimAbsent(key: string, nowMs: number | null): { count: number; firstAt: number } | null {
  return mutate((l) => {
    let out: { count: number; firstAt: number } | null = null;
    l.inFlight = l.inFlight.map((c) => {
      if (c.key !== key) return c;
      if (nowMs === null) return { ...c, absent_count: 0, absent_first_at: undefined };
      const count = (c.absent_count ?? 0) + 1;
      const firstAt = c.absent_first_at ?? nowMs;
      out = { count, firstAt };
      return { ...c, absent_count: count, absent_first_at: firstAt };
    });
    return out as { count: number; firstAt: number } | null;
  }).value;
}

/** Reservas terminadas aqui que aguardam o servidor (batimento e limpeza pelo laço de sincronização). */
export function settledClaims(): LocalClaim[] {
  return load().inFlight.filter((c) => c.state === 'settled');
}

/**
 * O segredo das reservas que já terminaram neste aparelho, por chave do pagamento (Codex em 23868da, PR #75): a Stone
 * pode mandar uma aprovação DEPOIS de a recusa comum ter liberado a reserva (sem trava nenhuma); a recuperação do livro
 * cria a trava, e o relato ao servidor precisa do segredo que a liberação apagava daqui. Ficam os ENDED_MAX mais novos.
 * O segredo de uma reserva terminada só serve para falar DELA ao servidor. Gravação por melhor esforço: sem ela vale a
 * cópia em memória até o app fechar (não há trava que segure a recusa comum).
 */
const ENDED_PREFIX = 'tchefood.claimEndedToken.v1:';
const ENDED_MAX = 500;
const endedMemory = new Map<string, string>();

function keepEndedToken(key: string, token: string | null | undefined): void {
  if (!token) return;
  endedMemory.set(key, token);
  if (endedMemory.size > ENDED_MAX) endedMemory.delete(endedMemory.keys().next().value as string);
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(ENDED_PREFIX + key, JSON.stringify({ at: Date.now(), token }));
    const all: Array<[string, number]> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(ENDED_PREFIX)) continue;
      let at = 0;
      try {
        at = Number((JSON.parse(localStorage.getItem(k) ?? '{}') as { at?: unknown }).at) || 0;
      } catch {
        at = 0;
      }
      all.push([k, at]);
    }
    all.sort((x, y) => y[1] - x[1]);
    for (const [k] of all.slice(ENDED_MAX)) localStorage.removeItem(k);
  } catch {
    // Cheio ou bloqueado: fica a cópia em memória.
  }
}

/** O segredo de uma reserva que este aparelho tomou e já terminou (liberada ou paga). null = não há. */
export function endedClaimToken(key: string): string | null {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(ENDED_PREFIX + key);
    const token = raw ? (JSON.parse(raw) as { token?: unknown }).token : null;
    if (typeof token === 'string' && token) return token;
  } catch {
    // Leitura bloqueada ou conteúdo corrompido: a cópia em memória.
  }
  return endedMemory.get(key) ?? null;
}

/** A cobrança terminou (com qualquer resultado já tratado pela tela). */
export function endLocalClaim(key: string): void {
  active.delete(key);
  keepEndedToken(key, load().inFlight.find((c) => c.key === key)?.release_token);
  mutate((l) => {
    l.inFlight = l.inFlight.filter((c) => c.key !== key);
  });
}

/**
 * A tela saiu sem saber o fim (erro inesperado no meio): a cobrança deixa de contar como "rodando aqui", mas o
 * registro persistido fica, e a reserva aparece na lista de presas com o aviso de que foi este aparelho.
 */
export function detachLocalClaim(key: string): void {
  active.delete(key);
}

/** A cobrança desta chave está rodando neste aparelho agora. */
export function isClaimActiveHere(key: string): boolean {
  return active.has(key);
}

/** Reserva que este aparelho tomou e não viu terminar (app caiu no meio). */
export function localClaim(key: string): LocalClaim | null {
  return load().inFlight.find((c) => c.key === key) ?? null;
}

export function addPendingRelease(
  p: Omit<PendingRelease, 'created_at' | 'last_error' | 'release_token' | 'final'> & { last_error?: string | null; release_token?: string | null; final?: boolean },
): void {
  mutate((l) => {
    const prev = l.pendingReleases.find((r) => r.key === p.key);
    l.pendingReleases = [
      ...l.pendingReleases.filter((r) => r.key !== p.key),
      {
        key: p.key, order_id: p.order_id, reason: p.reason, created_at: prev?.created_at ?? new Date().toISOString(), last_error: p.last_error ?? null,
        release_token: p.release_token ?? prev?.release_token ?? null,
        final: Boolean(p.final),
        ...((p.unknown_claim ?? prev?.unknown_claim) ? { unknown_claim: true } : {}),
        ...(p.not_found_count !== undefined ? { not_found_count: p.not_found_count, not_found_first_at: p.not_found_first_at } : prev?.not_found_count !== undefined ? { not_found_count: prev.not_found_count, not_found_first_at: prev.not_found_first_at } : {}),
      },
    ];
  });
}

export function removePendingRelease(key: string): void {
  keepEndedToken(key, load().pendingReleases.find((r) => r.key === key)?.release_token);
  mutate((l) => {
    l.pendingReleases = l.pendingReleases.filter((r) => r.key !== key);
  });
}

export function pendingReleases(): PendingRelease[] {
  return [...load().pendingReleases];
}

export function pendingRelease(key: string): PendingRelease | null {
  return load().pendingReleases.find((r) => r.key === key) ?? null;
}

/** Só para testes. */
export function resetClaimLedger(): void {
  active.clear();
  endedMemory.clear();
  unsavedClaims.clear();
  unsavedReleases.clear();
  ledger = emptyLedger();
  mutate((l) => {
    l.inFlight = [];
    l.pendingReleases = [];
  });
}

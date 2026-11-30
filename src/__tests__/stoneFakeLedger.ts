/**
 * Livro nativo da Stone SIMULADO para os testes do app (auditoria #75, rodada 12). Guarda estado e segue as mesmas
 * regras do StoneLedger.java que importam para a saída da trava: versão que sobe a cada mudança, ack por versão,
 * encerramento (settle) por identificador + chave + versão, consulta (status) e retorno tardio da Stone. As regras do
 * livro de verdade são testadas em StoneLedgerTest.java; aqui o que se testa é o que o app FAZ com as respostas.
 */

export interface FakeEntry {
  id: string;
  key: string;
  state: 'started' | 'result' | 'delivered' | 'lost' | 'lost_acked' | 'unmatched' | 'conflict';
  rev: number;
  ackRev: number;
  resolvedRev: number;
  dropped: number;
  saturated: boolean;
}

const PENDING = new Set(['result', 'lost', 'unmatched', 'conflict']);

export class FakeStoneLedger {
  entries: FakeEntry[] = [];
  /** A próxima gravação do livro falha (SharedPreferences.commit() falso). */
  saveFails = false;
  /** A última gravação falhou: status() responde durable=false até gravar. */
  unsaved = false;
  /** `${id}|${chave}@${versão}:${gerente ? 'gerente' : 'caixa'}:${nota}` de cada settle() recebido. */
  settleCalls: string[] = [];
  statusCalls: string[] = [];
  /** Roda dentro de settle(), antes de o livro decidir (ex.: a Stone devolve outro retorno neste instante). */
  beforeSettle: (() => void) | null = null;
  /** Roda dentro de settle(), depois de o livro encerrar. */
  afterSettle: (() => void) | null = null;
  /** settle() lança depois de fazer o que faria. */
  settleThrows = false;
  /** settle() responde true sem encerrar nada (ponte com defeito): só a confirmação por status() pode valer. */
  settleLies = false;
  /** Resposta crua de unresolved() / status(), no lugar da de verdade. */
  rawUnresolved: string | null = null;
  rawStatus: string | (() => string) | null = null;

  put(e: Partial<FakeEntry> & { id: string }): FakeEntry {
    const full: FakeEntry = { key: '', state: 'conflict', rev: 1, ackRev: 0, resolvedRev: 0, dropped: 0, saturated: false, ...e };
    this.entries = this.entries.filter((x) => x.id !== full.id).concat(full);
    return full;
  }

  get(id: string): FakeEntry | undefined {
    return this.entries.find((x) => x.id === id);
  }

  /** A Stone devolve OUTRO retorno desta cobrança (aprovação tardia, por exemplo): a versão sobe e vira pendência. */
  lateReturn(id: string): void {
    const e = this.get(id);
    if (!e) throw new Error(`sem registro ${id}`);
    e.state = e.state === 'started' || e.state === 'lost' || e.state === 'lost_acked' ? 'result' : 'conflict';
    e.rev++;
  }

  private save(): boolean {
    if (this.saveFails) {
      this.unsaved = true;
      return false;
    }
    this.unsaved = false;
    return true;
  }

  unresolved(): string {
    if (this.rawUnresolved !== null) return this.rawUnresolved;
    return JSON.stringify(this.entries.filter((e) => PENDING.has(e.state)).map((e) => ({
      id: e.id, request_id: e.id, state: e.state, rev: e.rev,
      ...(e.key ? { idempotency_key: e.key } : {}),
      ...(e.dropped > 0 ? { conflicts_dropped: e.dropped } : {}),
      ...(e.saturated ? { fingerprints_saturated: true } : {}),
    })));
  }

  ack(id: string, rev: string): boolean {
    const e = this.get(id);
    if (!e || e.rev !== Number(rev)) return false;
    if (e.state === 'conflict' && (e.dropped > 0 || e.saturated)) return false;
    if (!PENDING.has(e.state)) return true;
    const before = { ...e };
    e.state = e.state === 'lost' ? 'lost_acked' : 'delivered';
    e.ackRev = Number(rev);
    e.rev++;
    if (this.save()) return true;
    Object.assign(e, before);
    return false;
  }

  settle(id: string, key: string, rev: string, note: string, manager: boolean): boolean {
    this.settleCalls.push(`${id}|${key}@${rev}:${manager ? 'gerente' : 'caixa'}:${note}`);
    this.beforeSettle?.();
    const ok = this.settleLies ? true : this.doSettle(id, key, Number(rev), note, manager);
    this.afterSettle?.();
    if (this.settleThrows) throw new Error('a ponte caiu');
    return ok;
  }

  private doSettle(id: string, key: string, rev: number, note: string, manager: boolean): boolean {
    if (note.trim() === '') return false;
    const e = this.get(id);
    if (!e || e.key !== key) return false;
    const exceptional = e.dropped > 0 || e.saturated;
    const before = { ...e };
    if (PENDING.has(e.state)) {
      if (e.rev !== rev) return false;
      if (exceptional && !manager) return false;
      e.state = e.state === 'lost' ? 'lost_acked' : 'delivered';
      e.ackRev = rev;
      e.rev++;
    } else if (e.state === 'delivered' || e.state === 'lost_acked') {
      if (e.rev !== rev + 1 || (e.ackRev !== 0 && e.ackRev !== rev)) return false;
      if (exceptional && !manager && e.resolvedRev !== rev) return false;
      if (e.resolvedRev === rev && !this.unsaved) return true;
    } else {
      return false;
    }
    e.resolvedRev = rev;
    if (this.save()) return true;
    Object.assign(e, before);
    return false;
  }

  status(id: string, key: string): string {
    this.statusCalls.push(`${id}|${key}`);
    if (this.rawStatus !== null) return typeof this.rawStatus === 'function' ? this.rawStatus() : this.rawStatus;
    const e = id !== '' ? this.get(id) : key !== '' ? this.entries.find((x) => x.key === key) : undefined;
    if (!e) return JSON.stringify({ found: false });
    return JSON.stringify({ found: true, id: e.id, idempotency_key: e.key, state: e.state, rev: e.rev, resolved_rev: e.resolvedRev, durable: !this.unsaved });
  }

  /** O objeto que o app enxerga em window.StoneBridge. `without` tira métodos (aplicativo antigo). */
  bridge(without: Array<'settle' | 'status' | 'ack'> = []): Record<string, unknown> {
    const b: Record<string, unknown> = {
      unresolved: () => this.unresolved(),
      ack: (id: string, rev: string) => this.ack(id, rev),
      settle: (id: string, key: string, rev: string, note: string, manager: boolean) => this.settle(id, key, rev, note, manager),
      status: (id: string, key: string) => this.status(id, key),
    };
    for (const m of without) delete b[m];
    return b;
  }
}

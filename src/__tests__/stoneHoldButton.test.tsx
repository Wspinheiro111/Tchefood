// @vitest-environment jsdom
/**
 * "Conferi no extrato: não foi cobrado" numa trava com pendência nativa da Stone (auditoria #75, rodadas 11 e 12).
 *  - A política da trava é perguntada ANTES de qualquer liberação no servidor.
 *  - P0-75-38: a pendência nativa é ENCERRADA e CONFIRMADA no livro da maquininha antes de a liberação da reserva ser
 *    pedida ao servidor. Se a Stone manda outro retorno antes, nada vai ao servidor e a reserva continua lá, protegendo a
 *    conta em todos os aparelhos. Se manda enquanto o servidor responde, a trava não sai: vira estorno obrigatório.
 *  - O aparelho sem reserva no servidor tem o caminho do PIN do gerente para a pendência excepcional.
 * O livro nativo é o simulado com estado (stoneFakeLedger.ts).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeStoneLedger, type FakeEntry } from './stoneFakeLedger';
import { FakeStoneCentral } from './stoneFakeCentral';

const releasePaymentClaim = vi.fn();
const releasePaymentClaimManager = vi.fn();
/** O servidor simulado da resolução central (rodada 13): recebe os relatos do livro nativo (tchefood_report_stone_native). */
const centralRef: { current: FakeStoneCentral | null } = { current: null };
/** A lista de valores retidos (tchefood_list_stone_retained) como o servidor simulado a devolveria para a conta do teste. */
const retainedState = { overdue: false };
function retainedRows(c: FakeStoneCentral) {
  if (!c.row || c.status !== 'released' || !(c.retained || c.row.seen > c.row.settled)) return [];
  return [{ idempotency_key: 'k-btn', order_id: 'o-btn', amount_cents: 1200, method: 'CREDIT', native_id: c.row.native, seen_rev: c.row.seen, settled_rev: c.row.settled, pending: c.row.seen > c.row.settled, retained: c.retained, retained_at: 'x', after_release: c.row.after, covered: c.row.covered, overdue: retainedState.overdue }];
}
vi.mock('../lib/payments/paymentClaim', async (orig) => {
  const real = await orig<typeof import('../lib/payments/paymentClaim')>();
  return {
    ...real,
    releasePaymentClaim: (...a: unknown[]) => releasePaymentClaim(...a),
    releasePaymentClaimManager: (...a: unknown[]) => releasePaymentClaimManager(...a),
    callRpc: (async (cfg, fn, body, deps) => {
      const c = centralRef.current;
      if (c && fn === 'tchefood_report_stone_native') return c.rpc(body);
      if (c && fn === 'tchefood_release_stone_risk') return c.risk(body);
      if (c && fn === 'tchefood_list_stone_retained') {
        if (c.offline) return { kind: 'offline' };
        const rows = retainedRows(c);
        return { kind: 'ok', body: rows, text: JSON.stringify(rows) };
      }
      return real.callRpc(cfg, fn, body, deps);
    }) as typeof real.callRpc,
    defaultClaimDeps: () => ({ ...real.defaultClaimDeps(), config: async () => ({ url: 'https://x.supabase.co/', anonKey: 'anon', accessToken: 'jwt' }), staff: async () => 'staff-1' }),
  };
});

const realClaim = await vi.importActual<typeof import('../lib/payments/paymentClaim')>('../lib/payments/paymentClaim');
const { useTcheStore } = await import('../store/useTcheStore');
const { HoldNotChargedButton, StuckClaimsPanel, StoneRetainedPanel, STONE_RETAINED_TITLE, STONE_RETAINED_PENDING } = await import('../components/StuckClaims');
const holds = await import('../lib/payments/reviewHolds');
const ledger = await import('../lib/payments/claimLedger');
const { stoneEvidence, STONE_RETURN_AFTER_RELEASE } = await import('../lib/payments/drivers');
const { STONE_RETURN_COVERED, STONE_RETURN_NOT_COVERED, STONE_CENTRAL_REFUND_REQUIRED, STONE_VALUE_RETAINED } = await import('../lib/payments/stoneCentral');
const { confirmClaimRefunded } = await import('../lib/payments/claimFlow');
const { CLAIM_RELEASED_REGISTER_ERROR } = await import('../store/useTcheStore');
const { useToast } = await import('../components/ui');
const { ConfirmReviewedChargeSheet, REVIEW_HOLD_NOT_SAVED } = await import('../components/ConfirmReviewedChargeSheet');

const g = globalThis as unknown as { window: Record<string, unknown> };
const st = () => useTcheStore.getState();
const toasts = () => useToast.getState().toasts.map((t) => t.text);
const ORDER = 'o-btn';
const KEY = 'k-btn';
const ID = 'r9';
const TOKEN = 'ab'.repeat(32);
const item = (rev: number, extra: Record<string, unknown> = {}) => ({ id: ID, request_id: ID, state: 'conflict', rev, idempotency_key: KEY, ...extra });
const DROPPED = { conflicts_dropped: 2 };

let f: FakeStoneLedger;
let central: FakeStoneCentral;
/** A liberação no servidor simulado, com a resposta que o app recebe (TF014 quando há retorno pendente relatado). */
const serverRelease = () => (central.release().ok ? { ok: true as const } : { ok: false as const, transient: true, stoneReturn: true as const, error: 'TF014' });
/** Livro simulado com a pendência da trava (conflito na versão 4, salvo o que `entry` trocar). */
function book(entry: Partial<FakeEntry> = {}) {
  f = new FakeStoneLedger();
  f.put({ id: ID, key: KEY, state: 'conflict', rev: 4, ...entry });
  g.window.StoneBridge = f.bridge();
}
const settled = () => f.settleCalls.map((c) => c.split(':').slice(0, 2).join(':'));
function nativeHold(it: Record<string, unknown>, code = 'STONE_RECOVERED_CONFLICT') {
  return holds.setReviewHold({ order_id: ORDER, amount: 12, reason: 'x', code, method: 'CREDIT', acquirer: 'STONE', idempotency_key: KEY, item_ids: [], evidence: stoneEvidence(it as never) });
}
const clickButton = () => fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' }));
function typePin(pin: string) {
  const pad = screen.getByRole('group', { name: 'PIN do gerente' });
  for (const d of pin) fireEvent.click(within(pad).getByRole('button', { name: d }));
}
/** PIN na folha de liberação da reserva (teclado próprio, sem o rótulo "PIN do gerente"). O quarto dígito já envia. */
function typePinIn(pin: string) {
  for (const d of pin) fireEvent.click(screen.getAllByRole('button', { name: d })[0]!);
}
/** Este aparelho fez a reserva no servidor e não viu a cobrança terminar (tem o segredo, não está rodando aqui). */
function ownClaim() {
  ledger.beginLocalClaim(KEY, ORDER, TOKEN);
  ledger.detachLocalClaim(KEY);
}
/** Promessa que o teste resolve quando quiser: o servidor "demora" a responder. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  localStorage.clear();
  ledger.resetClaimLedger();
  st().resetDemo();
  expect(st().login('4444').ok).toBe(true);
  releasePaymentClaim.mockReset();
  releasePaymentClaimManager.mockReset();
  useToast.setState({ toasts: [] });
  book();
  central = new FakeStoneCentral();
  central.pin = '9999'; // o PIN do gerente da loja de demonstração
  centralRef.current = central;
});
afterEach(() => {
  cleanup();
  holds.purgeReviewHolds(ORDER);
  delete g.window.StoneBridge;
  useTcheStore.setState({ cloud: null } as never);
});

describe('aparelho sem reserva no servidor', () => {
  it('pendência comum, trava na versão do livro: sai sem PIN, depois de o livro encerrar e confirmar essa versão', () => {
    const hold = nativeHold(item(4));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    expect(onCleared).toHaveBeenCalledTimes(1);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
    expect(settled()).toEqual([`${ID}|${KEY}@4:caixa`]);
    expect(f.get(ID)).toMatchObject({ state: 'delivered', resolvedRev: 4 });
  });

  it('pendência EXCEPCIONAL: não sai no toque; pede o PIN do gerente e só então o livro encerra a versão conferida', async () => {
    book({ dropped: 2 });
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    expect(onCleared).not.toHaveBeenCalled();
    expect(f.settleCalls).toHaveLength(0);
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
    expect(screen.getByText('Não foi cobrado: liberar a pendência da Stone')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    typePin('9999');
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(settled()).toEqual([`${ID}|${KEY}@4:gerente`]);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
  });

  it('PIN errado: nada é encerrado na maquininha e a trava fica', async () => {
    book({ dropped: 2 });
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    typePin('0000');
    await waitFor(() => expect(st().managerPinFailures).toBe(1));
    expect(f.settleCalls).toHaveLength(0);
    expect(onCleared).not.toHaveBeenCalled();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('a Stone devolve outro retorno enquanto o gerente digita o PIN: a autorização da versão antiga não vale e a trava mostra a nova', async () => {
    book({ dropped: 2 });
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    f.lateReturn(ID);
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    typePin('9999');
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5'));
    expect(f.settleCalls).toHaveLength(0);
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('P2-75-09 o livro não grava o encerramento: a trava fica; nada foi encerrado', async () => {
    book({ dropped: 2 });
    f.saveFails = true;
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    typePin('9999');
    await waitFor(() => expect(f.settleCalls).toHaveLength(1));
    expect(onCleared).not.toHaveBeenCalled();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
    expect(f.get(ID)).toMatchObject({ state: 'conflict', rev: 4, resolvedRev: 0 });
  });

  it('livro numa versão que a tela não mostra: nem abre o PIN; avisa e a trava passa a mostrar a versão atual', () => {
    book({ rev: 5 });
    const hold = nativeHold(item(4));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    expect(onCleared).not.toHaveBeenCalled();
    expect(screen.queryByText('Não foi cobrado: liberar a pendência da Stone')).toBeNull();
    expect(toasts().some((t) => /confira a versão atual/.test(t))).toBe(true);
    expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5');
  });

  it('cobrança que a Stone ainda não devolveu: a trava não sai e a tela manda conferir a maquininha', () => {
    book({ state: 'started', rev: 1 });
    const hold = holds.setReviewHold({ order_id: ORDER, amount: 12, reason: 'x', code: 'TIMEOUT', method: 'CREDIT', acquirer: 'STONE', idempotency_key: KEY, item_ids: [], evidence: { ledger_id: ID } });
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    expect(onCleared).not.toHaveBeenCalled();
    expect(toasts().some((t) => /ainda não devolveu o resultado/.test(t))).toBe(true);
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('ponte ausente com pendência nativa: a trava fica e a tela diz onde liberar', () => {
    const hold = nativeHold(item(4));
    delete g.window.StoneBridge;
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={() => undefined} />);
    clickButton();
    expect(toasts().some((t) => /própria maquininha/.test(t))).toBe(true);
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });
});

describe('loja na nuvem, reserva deste aparelho (liberação pelo segredo)', () => {
  beforeEach(() => useTcheStore.setState({ cloud: { url: 'x' } } as never));

  it('P0-75-38 ordem: o livro encerra e confirma a versão ANTES de a liberação ser pedida ao servidor; depois a trava sai', async () => {
    ownClaim();
    let nativeAtServerCall: unknown = null;
    releasePaymentClaim.mockImplementation(async () => { nativeAtServerCall = { ...f.get(ID) }; return serverRelease(); });
    const hold = nativeHold(item(4), 'TIMEOUT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(releasePaymentClaim).toHaveBeenCalledTimes(1);
    expect(releasePaymentClaim.mock.calls[0]).toEqual([KEY, 'Conferido no extrato: não foi cobrado', TOKEN]);
    expect(nativeAtServerCall).toMatchObject({ state: 'delivered', rev: 5, resolvedRev: 4 });
    expect(settled()).toEqual([`${ID}|${KEY}@4:caixa`]);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
    // Rodada 14 (P0-75-38): o servidor soube da versão encerrada ANTES da liberação. A trava sai, mas o valor continua
    // RETIDO na conta: o encerramento local não prova que a Stone não cobrou. O caixa é avisado; só o gerente libera.
    expect(central.log).toEqual(['report 4/4', 'release']);
    expect(central.tokens).toEqual([TOKEN]);
    expect(central.reserved()).toBe(true);
    expect(toasts().some((t) => t.includes(STONE_VALUE_RETAINED))).toBe(true);
  });

  it('rodada 13: sem a confirmação do servidor para o relato, a liberação NÃO é pedida; a trava fica e a nova tentativa segue de onde parou', async () => {
    ownClaim();
    central.offline = true;
    releasePaymentClaim.mockImplementation(async () => serverRelease());
    const hold = nativeHold(item(4), 'TIMEOUT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(toasts().some((t) => /Sem conexão|servidor/i.test(t))).toBe(true));
    expect(releasePaymentClaim).not.toHaveBeenCalled();
    expect(central.status).toBe('open');
    expect(holds.getReviewHoldByKey(KEY)?.code).toBe('TIMEOUT');
    expect(f.get(ID)).toMatchObject({ state: 'delivered', resolvedRev: 4 });
    expect(onCleared).not.toHaveBeenCalled();
    // A conexão volta: o livro já confirma o encerramento (não encerra de novo), o relato passa e a reserva sai.
    central.offline = false;
    clickButton();
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(f.settleCalls).toHaveLength(1);
    expect(central.log).toEqual(['report 4/4', 'report 4/4', 'release']);
    expect(central.reserved()).toBe(true);
  });

  it('rodada 13: o servidor já sabe de um retorno pendente (relatado pela recuperação) e recusa a liberação (TF014): a trava fica', async () => {
    ownClaim();
    central.row = { native: ID, seen: 6, settled: 0, after: false, covered: false };
    releasePaymentClaim.mockImplementation(async () => serverRelease());
    const hold = nativeHold(item(4), 'TIMEOUT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(toasts().some((t) => /outro retorno desta cobrança/.test(t))).toBe(true));
    expect(releasePaymentClaim).not.toHaveBeenCalled();
    expect(central.status).toBe('open');
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('P0-75-38 a Stone devolve a aprovação NO INSTANTE do encerramento: o servidor NÃO é chamado, a reserva continua lá e a trava mostra a versão nova', async () => {
    ownClaim();
    f.beforeSettle = () => f.lateReturn(ID);
    const hold = nativeHold(item(4), 'TIMEOUT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5'));
    expect(releasePaymentClaim).not.toHaveBeenCalled();
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(ledger.localClaim(KEY)?.release_token).toBe(TOKEN); // o segredo e o registro da reserva continuam
    expect(holds.getReviewHoldByKey(KEY)?.code).toBe('TIMEOUT');
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('P0-75-38 a Stone devolve a aprovação logo DEPOIS do encerramento, antes da confirmação: o servidor NÃO é chamado', async () => {
    ownClaim();
    f.afterSettle = () => f.lateReturn(ID);
    const hold = nativeHold(item(4), 'TIMEOUT');
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={() => undefined} />);
    clickButton();
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('6'));
    expect(releasePaymentClaim).not.toHaveBeenCalled();
  });

  it.each([
    ['o livro diz que encerrou mas a consulta não confirma', () => { f.settleLies = true; }],
    ['o livro não grava o encerramento (P2-75-09)', () => { f.saveFails = true; }],
    ['a consulta de confirmação não responde', () => { f.rawStatus = 'lixo'; }],
  ])('P1-75-37 pedido de encerramento feito mas não confirmado (%s): o servidor NÃO é chamado e a trava fica', async (_name, arrange) => {
    ownClaim();
    arrange();
    const hold = nativeHold(item(4), 'TIMEOUT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(toasts().length).toBeGreaterThan(0));
    expect(f.settleCalls).toHaveLength(1);
    expect(releasePaymentClaim).not.toHaveBeenCalled();
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('P0-75-38 a Stone devolve a aprovação ENQUANTO o servidor libera: a trava NÃO sai, vira estorno obrigatório e não pode mais ser registrada como pagamento', async () => {
    ownClaim();
    const server = deferred<{ ok: true }>();
    releasePaymentClaim.mockReturnValue(server.promise);
    const hold = nativeHold(item(4), 'TIMEOUT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(releasePaymentClaim).toHaveBeenCalledTimes(1));
    expect(f.get(ID)).toMatchObject({ state: 'delivered', resolvedRev: 4 }); // encerrado antes do pedido
    f.lateReturn(ID); // aprovação tardia com o pedido de liberação em andamento
    central.release();
    server.resolve({ ok: true });
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.code).toBe('CLAIM_RELEASED'));
    // Rodada 13: o servidor soube do retorno novo e o valor VOLTOU a ficar reservado: o aparelho B não cobra este saldo.
    await waitFor(() => expect(central.log).toEqual(['report 4/4', 'release', 'report 6/0']));
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.reason).toBe(STONE_RETURN_COVERED));
    expect(central.row).toMatchObject({ seen: 6, settled: 4, after: true, covered: true });
    expect(central.reserved()).toBe(true);
    expect(central.tokens.at(-1)).toBe(TOKEN); // o segredo ficou na trava: o registro local da reserva já foi apagado
    expect(ledger.localClaim(KEY)).toBeNull();
    const kept = holds.getReviewHoldByKey(KEY)!;
    expect(kept.central).toMatchObject({ seen: 6, settled: 4, covered: true });
    expect(kept.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '6' });
    expect(onCleared).not.toHaveBeenCalled();
    expect(toasts().some((t) => t.includes(STONE_RETURN_AFTER_RELEASE))).toBe(true);
    expect(toasts().some((t) => t.includes(STONE_RETURN_NOT_COVERED))).toBe(false);
    // Registrar pelo comprovante é recusado: a reserva saiu do servidor; só o estorno tira a trava.
    const reg = st().confirmReviewedCharge({ orderId: ORDER, nsu: '004512', authorization_code: 'a1b2c3', card_brand: 'VISA', holdKey: KEY }, { managerPin: '9999', reason: 'Conferido no comprovante da Stone' });
    expect(reg).toEqual({ ok: false, error: CLAIM_RELEASED_REGISTER_ERROR });
    expect(f.settleCalls).toHaveLength(1); // a versão nova não foi encerrada por ninguém
  });

  it('rodada 14, limite documentado: retorno tardio depois de o gerente LIBERAR o valor retido e outro pagamento ocupar o saldo: fica NÃO coberto e a tela exige o estorno', async () => {
    ownClaim();
    const server = deferred<{ ok: true }>();
    releasePaymentClaim.mockReturnValue(server.promise);
    const hold = nativeHold(item(4), 'TIMEOUT');
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={vi.fn()} />);
    clickButton();
    await waitFor(() => expect(releasePaymentClaim).toHaveBeenCalledTimes(1));
    f.lateReturn(ID);
    central.release();
    central.retained = false; // o gerente liberou o valor retido (em outro aparelho)
    central.free = false; // e o aparelho B já cobrou o saldo
    server.resolve({ ok: true });
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.reason).toBe(STONE_RETURN_NOT_COVERED));
    expect(holds.getReviewHoldByKey(KEY)).toMatchObject({ code: 'CLAIM_RELEASED', central: { seen: 6, covered: false } });
    expect(central.row).toMatchObject({ after: true, covered: false });
    await waitFor(() => expect(toasts().some((t) => t.includes(STONE_RETURN_NOT_COVERED))).toBe(true));
  });

  it('retorno tardio enquanto o servidor responde, e o servidor NÃO liberou (sem resposta): a reserva continua e a trava fica como estava', async () => {
    ownClaim();
    const server = deferred<{ ok: false; transient: true; error: string }>();
    releasePaymentClaim.mockReturnValue(server.promise);
    const hold = nativeHold(item(4), 'TIMEOUT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(releasePaymentClaim).toHaveBeenCalledTimes(1));
    f.lateReturn(ID);
    server.resolve({ ok: false, transient: true, error: 'Sem resposta do servidor.' });
    await waitFor(() => expect(toasts().some((t) => /Sem resposta do servidor/.test(t))).toBe(true));
    expect(holds.getReviewHoldByKey(KEY)?.code).toBe('TIMEOUT');
    expect(ledger.localClaim(KEY)?.release_token).toBe(TOKEN);
    expect(onCleared).not.toHaveBeenCalled();
    // Nova tentativa: a pendência mudou, a liberação não é pedida de novo e a trava passa a mostrar a versão nova.
    clickButton();
    expect(releasePaymentClaim).toHaveBeenCalledTimes(1);
    expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('6');
    // A reserva continua aberta no servidor (protege o saldo) e nada foi confirmado lá.
    expect(central.status).toBe('open');
    expect(central.log).toEqual(['report 4/4']);
  });

  it('o servidor não tinha a reserva (TF005): nada foi liberado lá; a trava sai normalmente', async () => {
    ownClaim();
    releasePaymentClaim.mockResolvedValue({ ok: true, notFound: true });
    central.status = null;
    const hold = nativeHold(item(4), 'TIMEOUT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
  });

  it('pendência EXCEPCIONAL: não libera pelo código; vai para o gerente', async () => {
    ownClaim();
    book({ dropped: 2 });
    const hold = nativeHold(item(4, DROPPED), 'TIMEOUT');
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={() => undefined} />);
    clickButton();
    await waitFor(() => expect(screen.getByText('Não foi cobrado: liberar a reserva')).toBeTruthy());
    expect(releasePaymentClaim).not.toHaveBeenCalled();
    expect(f.settleCalls).toHaveLength(0);
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('trava recuperada com APROVAÇÃO na evidência (código 0, ATK, autorização): não libera pelo código; vai para o gerente', async () => {
    for (const [code, extra] of [
      ['STONE_RECOVERED_RESULT', { code: '0', atk: 'ATK1', authorization_code: 'AB12' }],
      ['TIMEOUT', { atk: 'ATK1' }], // aprovação que chegou depois de a trava de tempo esgotado existir
      ['STONE_RECOVERED_RESULT', { success: 'true' }],
      ['STONE_RECOVERED_CONFLICT', { code: '1005', conflicts: [{ authorization_code: 'AB12' }] }],
    ] as const) {
      cleanup();
      releasePaymentClaim.mockClear();
      ownClaim();
      book();
      const hold = nativeHold({ ...item(4), ...extra }, code);
      render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={() => undefined} />);
      clickButton();
      await waitFor(() => expect(screen.getByText('Não foi cobrado: liberar a reserva')).toBeTruthy());
      expect(releasePaymentClaim).not.toHaveBeenCalled();
      expect(f.settleCalls).toHaveLength(0);
      expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
    }
  });

  it('trava recuperada de retorno NEGADO (sem sinal de aprovação): continua liberando pelo código', async () => {
    ownClaim();
    book();
    releasePaymentClaim.mockImplementation(async () => ({ ok: true }));
    const hold = nativeHold({ ...item(4), code: '1005', success: 'false', reason: 'negada' }, 'STONE_RECOVERED_RESULT');
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(releasePaymentClaim).toHaveBeenCalledTimes(1);
  });

  it('livro numa versão nova: o servidor NÃO é chamado e a trava fica', () => {
    ownClaim();
    book({ rev: 5 });
    const hold = nativeHold(item(4), 'TIMEOUT');
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={() => undefined} />);
    clickButton();
    expect(releasePaymentClaim).not.toHaveBeenCalled();
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(screen.queryByText('Não foi cobrado: liberar a reserva')).toBeNull();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });
});

describe('loja na nuvem, liberação pelo gerente (PIN na folha da reserva)', () => {
  beforeEach(() => useTcheStore.setState({ cloud: { url: 'x' } } as never));
  const openSheet = async (hold: ReturnType<typeof nativeHold>, onCleared = vi.fn()) => {
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(screen.getByText('Não foi cobrado: liberar a reserva')).toBeTruthy());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Conferido no extrato da Stone' } });
    return onCleared;
  };

  it('P0-75-38 ordem: PIN conferido aqui, o livro encerra como gerente e confirma, e SÓ ENTÃO o servidor é chamado', async () => {
    book({ dropped: 2 });
    let nativeAtServerCall: unknown = null;
    ownClaim();
    releasePaymentClaimManager.mockImplementation(async () => { nativeAtServerCall = { ...f.get(ID) }; return serverRelease(); });
    const onCleared = await openSheet(nativeHold(item(4, DROPPED)));
    typePinIn('9999');
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(releasePaymentClaimManager).toHaveBeenCalledTimes(1);
    expect(nativeAtServerCall).toMatchObject({ state: 'delivered', rev: 5, resolvedRev: 4 });
    expect(settled()).toEqual([`${ID}|${KEY}@4:gerente`]);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
    // Rodada 14: relato da versão encerrada antes da liberação pelo gerente; com o MESMO PIN e motivo, o gerente libera o
    // valor retido (liberação manual de risco), e só então o saldo fica livre.
    await waitFor(() => expect(central.log).toEqual(['report 4/4', 'release', `risk ${ID}@4`]));
    expect(central.reserved()).toBe(false);
    expect(toasts().some((t) => t.includes(STONE_VALUE_RETAINED))).toBe(false);
  });

  it('pendência excepcional com PIN errado: nada é encerrado na maquininha e o servidor NÃO é chamado', async () => {
    book({ dropped: 2 });
    const onCleared = await openSheet(nativeHold(item(4, DROPPED)));
    typePinIn('0000');
    await waitFor(() => expect(st().managerPinFailures).toBe(1));
    expect(f.settleCalls).toHaveLength(0);
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(onCleared).not.toHaveBeenCalled();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('a Stone devolve outro retorno enquanto o gerente digita o PIN: a reserva NÃO é liberada no servidor', async () => {
    book({ dropped: 2 });
    const onCleared = await openSheet(nativeHold(item(4, DROPPED)));
    f.lateReturn(ID);
    typePinIn('9999');
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5'));
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(f.settleCalls).toHaveLength(0);
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('a Stone devolve outro retorno no instante do encerramento: a reserva NÃO é liberada no servidor', async () => {
    book({ dropped: 2 });
    f.beforeSettle = () => f.lateReturn(ID);
    const onCleared = await openSheet(nativeHold(item(4, DROPPED)));
    typePinIn('9999');
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5'));
    expect(f.settleCalls).toHaveLength(1);
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('o livro não grava o encerramento (P2-75-09): a reserva NÃO é liberada no servidor', async () => {
    book({ dropped: 2 });
    f.saveFails = true;
    const onCleared = await openSheet(nativeHold(item(4, DROPPED)));
    typePinIn('9999');
    await waitFor(() => expect(f.settleCalls).toHaveLength(1));
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('P0-75-38 a Stone devolve a aprovação ENQUANTO o servidor libera pelo gerente: a trava vira estorno obrigatório', async () => {
    book({ dropped: 2 });
    ownClaim();
    const server = deferred<{ ok: true }>();
    releasePaymentClaimManager.mockReturnValue(server.promise);
    const onCleared = await openSheet(nativeHold(item(4, DROPPED)));
    typePinIn('9999');
    await waitFor(() => expect(releasePaymentClaimManager).toHaveBeenCalledTimes(1));
    f.lateReturn(ID);
    central.release();
    ledger.endLocalClaim(KEY); // a liberação pelo gerente apaga o registro local da reserva
    server.resolve({ ok: true });
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.code).toBe('CLAIM_RELEASED'));
    // Rodada 13: o retorno novo foi relatado com o segredo guardado na trava, e o valor voltou a ficar reservado.
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)).toMatchObject({ reason: STONE_RETURN_COVERED, evidence: { ledger_rev: '6' } }));
    // Rodada 14: com o retorno novo no livro, o PIN do gerente NÃO libera o valor retido (nenhum pedido de risco sai).
    expect(central.log).toEqual(['report 4/4', 'release', 'report 6/0']);
    expect(central.risked).toEqual([]);
    expect(central.reserved()).toBe(true);
    expect(toasts().some((t) => t.includes(STONE_RETURN_AFTER_RELEASE))).toBe(true);
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('rodada 13: o relato ao servidor fica sem resposta: a liberação pelo gerente NÃO é pedida e a folha mostra o motivo', async () => {
    ownClaim();
    central.offline = true;
    await openSheet(nativeHold(item(4, DROPPED)));
    typePinIn('9999');
    await waitFor(() => expect(central.log).toEqual(['report 4/4']));
    await waitFor(() => expect(screen.getByText(/Sem conexão|servidor/i)).toBeTruthy());
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('pendência comum com a reserva de outro aparelho: o gerente libera; o livro encerra (como caixa) antes do servidor', async () => {
    let resolvedAtServerCall = -1;
    releasePaymentClaimManager.mockImplementation(async () => { resolvedAtServerCall = f.get(ID)!.resolvedRev; return { ok: true }; });
    const onCleared = await openSheet(nativeHold(item(4)));
    typePinIn('9999');
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(resolvedAtServerCall).toBe(4);
    expect(settled()).toEqual([`${ID}|${KEY}@4:caixa`]);
    // Limite documentado: sem o segredo da reserva este aparelho não relata nada ao servidor (como na rodada 12).
    expect(central.log).toEqual([]);
  });
});

describe('estorno de pagamento recusado pelo servidor (PAYMENT_REJECTED) com pendência nativa da Stone', () => {
  const AUTH = { managerPin: '9999', reason: 'Estornado na maquininha Stone' };
  const cfg = { url: 'https://x.supabase.co/', anonKey: 'anon', accessToken: 'jwt' };
  function deps(seq: Array<[number, string]>) {
    const calls: string[] = [];
    return {
      calls,
      d: {
        config: async () => cfg,
        fetch: async (url: string, init?: { body?: string }) => {
          const fn = url.split('/rpc/')[1] ?? url;
          calls.push(fn);
          const [status, body] = seq.shift() ?? [503, ''];
          // O servidor simulado acompanha o que o servidor "de verdade" (a sequência) respondeu.
          if (fn === 'tchefood_release_payment_claim' && status < 300) central.release();
          if (fn === 'tchefood_authorize_stone_refund' && status < 300) central.refund(JSON.parse(init?.body ?? '{}'));
          return { ok: status < 300, status, text: async () => body };
        },
        prepareOrder: async () => ({ ok: true as const, balance_cents: 8000 }),
        staff: async () => 'staff-1',
        timer: () => new Promise<void>(() => undefined),
      },
    };
  }
  const OPEN: [number, string] = [400, '{"code":"TF007","message":"aberta"}'];
  beforeEach(() => {
    useTcheStore.setState({ cloud: { url: 'https://x.supabase.co' } } as never);
    ledger.beginLocalClaim(KEY, ORDER, TOKEN);
    ledger.settleLocalClaim(KEY);
    // Aqui a liberação é a de verdade (vai ao servidor simulado por `deps`).
    releasePaymentClaim.mockImplementation((...a: unknown[]) => (realClaim.releasePaymentClaim as (...x: unknown[]) => unknown)(...a));
  });

  it('reserva ainda aberta e outro retorno da Stone no instante do encerramento: a liberação NÃO é pedida ao servidor', async () => {
    f.beforeSettle = () => f.lateReturn(ID);
    const hold = nativeHold(item(4), 'PAYMENT_REJECTED');
    const { d, calls } = deps([OPEN]);
    const r = await confirmClaimRefunded(hold, AUTH, d as never);
    expect(r.ok).toBe(false);
    expect(calls).toEqual(['tchefood_authorize_stone_refund']);
    expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5');
    expect(central.log).toEqual([]);
  });

  it('reserva ainda aberta: o livro encerra a versão conferida ANTES de a liberação ser pedida; depois o estorno é confirmado e a trava sai', async () => {
    const hold = nativeHold(item(4), 'PAYMENT_REJECTED');
    const AUDIT = '11111111-2222-4333-8444-555555555555';
    const { d, calls } = deps([OPEN, [200, `{"status":"released","idempotency_key":"${KEY}"}`], [200, JSON.stringify(AUDIT)]]);
    let callsAtSettle = -1;
    f.afterSettle = () => { callsAtSettle = calls.length; };
    const r = await confirmClaimRefunded(hold, AUTH, d as never);
    expect(r.ok).toBe(true);
    expect(callsAtSettle).toBe(1); // só a primeira tentativa (recusada) tinha ido ao servidor
    expect(calls).toEqual(['tchefood_authorize_stone_refund', 'tchefood_release_payment_claim', 'tchefood_authorize_stone_refund']);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
    // Rodada 13: relato antes da liberação; depois do estorno registrado, relato de novo (idempotente) e a confirmação.
    await waitFor(() => expect(central.log).toEqual(['report 4/4', 'release', `refund ${ID}@4`, 'report 4/4']));
    expect(central.attested).toEqual([`${ID}@4`]);
    expect(central.reserved()).toBe(false);
  });

  it('Codex em 6eb94b9: recusa registrada com a chave, aprovação depois e a reserva ainda ABERTA: a trava de estorno libera a reserva pelo mesmo caminho e o estorno é confirmado', async () => {
    const declined = { id: 'p-recusa', order_id: ORDER, idempotency_key: KEY, status: 'DECLINED' };
    const before = st().payments;
    useTcheStore.setState({ payments: [...before, declined] } as never);
    try {
      const hold = holds.setReviewHold({ ...nativeHold(item(4), 'STONE_RESULT_CHANGED'), code: 'CLAIM_RELEASED' });
      const AUDIT = '11111111-2222-4333-8444-555555555555';
      const { d, calls } = deps([OPEN, [200, `{"status":"released","idempotency_key":"${KEY}"}`], [200, JSON.stringify(AUDIT)]]);
      const r = await confirmClaimRefunded(hold, AUTH, d as never);
      expect(r.ok, r.ok ? '' : r.error).toBe(true);
      expect(calls).toEqual(['tchefood_authorize_stone_refund', 'tchefood_release_payment_claim', 'tchefood_authorize_stone_refund']);
      expect(f.get(ID)).toMatchObject({ state: 'delivered', resolvedRev: 4 });
      expect(holds.getReviewHoldByKey(KEY)).toBeNull();
      await waitFor(() => expect(central.log).toEqual(['report 4/4', 'release', `refund ${ID}@4`, 'report 4/4']));
      expect(central.reserved()).toBe(false);
    } finally {
      useTcheStore.setState({ payments: before } as never);
    }
  });

  it('trava CLAIM_RELEASED da Stone SEM recusa registrada e com a reserva aberta no servidor: nada é liberado por aqui (como antes)', async () => {
    const hold = holds.setReviewHold({ ...nativeHold(item(4), 'TIMEOUT'), code: 'CLAIM_RELEASED' });
    const { d, calls } = deps([OPEN]);
    const r = await confirmClaimRefunded(hold, AUTH, d as never);
    expect(r.ok).toBe(false);
    expect(calls).toEqual(['tchefood_authorize_stone_refund']);
    expect(central.status).toBe('open');
    expect(f.settleCalls).toHaveLength(0);
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('rodada 13: reserva aberta e o relato ao servidor fica sem resposta: a liberação NÃO é pedida e a trava fica', async () => {
    central.offline = true;
    const hold = nativeHold(item(4), 'PAYMENT_REJECTED');
    const { d, calls } = deps([OPEN]);
    const r = await confirmClaimRefunded(hold, AUTH, d as never);
    expect(r.ok).toBe(false);
    expect(calls).toEqual(['tchefood_authorize_stone_refund']);
    expect(central.status).toBe('open');
    expect(holds.getReviewHoldByKey(KEY)?.code).toBe('PAYMENT_REJECTED');
  });

  it('rodadas 13 e 14: retorno tardio coberto depois da liberação (CLAIM_RELEASED): o valor só deixa de ficar reservado com o estorno DESTA versão registrado no servidor e o encerramento relatado', async () => {
    // Estado depois de "a Stone devolve a aprovação ENQUANTO o servidor libera": reserva liberada, versão 6 pendente e coberta.
    f.put({ id: ID, key: KEY, state: 'conflict', rev: 6, ackRev: 4, resolvedRev: 4 });
    central.status = 'released';
    central.retained = true;
    central.row = { native: ID, seen: 6, settled: 4, after: true, covered: true };
    const hold = holds.setReviewHold({ ...nativeHold(item(6), 'CLAIM_RELEASED'), central: { token: TOKEN, native_id: ID, seen: 6, settled: 4, covered: true } });
    ledger.endLocalClaim(KEY);
    const AUDIT = '11111111-2222-4333-8444-555555555555';
    // O servidor não respondeu ao registro do estorno: nada muda, o valor segue reservado.
    const off = deps([[503, '']]);
    expect((await confirmClaimRefunded(hold, AUTH, off.d as never)).ok).toBe(false);
    expect(central.reserved()).toBe(true);
    expect(f.settleCalls).toHaveLength(0);
    // Estorno registrado, mas o relato do encerramento fica sem resposta: a trava fica e o valor segue reservado.
    central.offline = true;
    const half = deps([[200, JSON.stringify(AUDIT)]]);
    expect((await confirmClaimRefunded(hold, AUTH, half.d as never)).ok).toBe(false);
    expect(holds.getReviewHoldByKey(KEY)?.code).toBe('CLAIM_RELEASED');
    expect(central.reserved()).toBe(true);
    // Reenvio com conexão: o mesmo registro do estorno, o relato passa, a trava sai e o saldo fica livre.
    central.offline = false;
    const ok = deps([[200, JSON.stringify(AUDIT)]]);
    const r = await confirmClaimRefunded(holds.getReviewHoldByKey(KEY)!, AUTH, ok.d as never);
    expect(r.ok).toBe(true);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
    expect(f.get(ID)).toMatchObject({ state: 'delivered', resolvedRev: 6 });
    // P0-75-40: o estorno foi atestado para a operação e a VERSÃO conferida (6), e só então o encerramento foi aceito.
    await waitFor(() => expect(central.log.slice(-2)).toEqual([`refund ${ID}@6`, 'report 6/6']));
    expect(central.attested).toEqual([`${ID}@6`]);
    expect(central.row).toMatchObject({ seen: 6, settled: 6 });
    expect(central.reserved()).toBe(false);
  });

  it('rodada 13: o servidor não aceita "resolvido" depois da liberação sem o estorno registrado (TF007 refund_required): a trava fica', async () => {
    f.put({ id: ID, key: KEY, state: 'conflict', rev: 6, ackRev: 4, resolvedRev: 4 });
    central.status = 'released';
    central.row = { native: ID, seen: 6, settled: 4, after: true, covered: true };
    const hold = holds.setReviewHold({ ...nativeHold(item(6), 'CLAIM_RELEASED'), central: { token: TOKEN, native_id: ID, seen: 6, settled: 4, covered: true } });
    // O registro do estorno "passou" numa resposta que o servidor simulado não viu (nenhuma versão atestada).
    const { d } = deps([[200, JSON.stringify('11111111-2222-4333-8444-555555555555')]]);
    central.retained = true;
    expect(central.attested).toEqual([]);
    const lie = { ...d, fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify('11111111-2222-4333-8444-555555555555') }) };
    const r = await confirmClaimRefunded(hold, AUTH, lie as never);
    expect(r).toEqual({ ok: false, error: STONE_CENTRAL_REFUND_REQUIRED });
    expect(holds.getReviewHoldByKey(KEY)?.code).toBe('CLAIM_RELEASED');
    expect(central.reserved()).toBe(true);
  });
});

describe('rodada 14: painel do valor retido da Stone (StoneRetainedPanel)', () => {
  const stoneStore = () => useTcheStore.setState({ cloud: { url: 'x' }, terminals: [...st().terminals.filter((t) => t.acquirer !== 'STONE'), { ...st().terminals[0]!, id: 't-stone', acquirer: 'STONE' }] } as never);
  beforeEach(() => {
    retainedState.overdue = false;
    stoneStore();
    central.status = 'released';
    central.retained = true;
    central.row = { native: ID, seen: 4, settled: 4, after: false, covered: false };
  });

  it('valor retido sem retorno pendente: qualquer aparelho mostra o aviso; o gerente libera com PIN e motivo e o aviso some', async () => {
    retainedState.overdue = true;
    const onReleased = vi.fn();
    render(<StoneRetainedPanel orderId={ORDER} label="Mesa 1" onReleased={onReleased} />);
    await waitFor(() => expect(screen.getByText(STONE_RETAINED_TITLE)).toBeTruthy());
    expect(screen.getByText(/Retido há mais de 5 minutos/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato da Stone: não foi cobrado' }));
    await waitFor(() => expect(screen.getByText('Liberar valor retido da Stone')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    // PIN errado: o servidor não libera e o valor continua retido.
    typePin('1234');
    await waitFor(() => expect(central.log).toEqual([`risk ${ID}@4`]));
    expect(central.reserved()).toBe(true);
    expect(onReleased).not.toHaveBeenCalled();
    typePin('9999');
    await waitFor(() => expect(onReleased).toHaveBeenCalledTimes(1));
    expect(central.risked).toEqual([`${ID}@4`]);
    expect(central.reserved()).toBe(false);
    await waitFor(() => expect(screen.queryByText(STONE_RETAINED_TITLE)).toBeNull());
  });

  it('retorno pendente da Stone: sem botão de liberar; o caminho é o estorno no aparelho que cobrou', async () => {
    central.row = { native: ID, seen: 6, settled: 4, after: true, covered: true };
    render(<StoneRetainedPanel orderId={ORDER} label="Mesa 1" />);
    await waitFor(() => expect(screen.getByText(STONE_RETAINED_PENDING)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Conferi no extrato da Stone: não foi cobrado' })).toBeNull();
  });

  it('nada a mostrar: outra conta, nada retido, loja sem maquininha Stone ou sem nuvem (nem consulta o servidor)', async () => {
    const { unmount } = render(<StoneRetainedPanel orderId="o-outra" label="Mesa 2" />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(STONE_RETAINED_TITLE)).toBeNull();
    unmount();
    central.retained = false;
    render(<StoneRetainedPanel orderId={ORDER} label="Mesa 1" />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(STONE_RETAINED_TITLE)).toBeNull();
    cleanup();
    central.retained = true;
    useTcheStore.setState({ terminals: st().terminals.filter((t) => t.acquirer !== 'STONE') } as never);
    render(<StoneRetainedPanel orderId={ORDER} label="Mesa 1" />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(STONE_RETAINED_TITLE)).toBeNull();
    cleanup();
    // APK da Stone sem maquininha cadastrada: a cobrança embarcada não usa o cadastro, o aviso tem de aparecer.
    const w = window as unknown as { StoneBridge?: unknown };
    const before = w.StoneBridge;
    w.StoneBridge = { pay: () => true };
    try {
      render(<StoneRetainedPanel orderId={ORDER} label="Mesa 1" />);
      expect(await screen.findByText(STONE_RETAINED_TITLE)).toBeTruthy();
    } finally {
      cleanup();
      w.StoneBridge = before;
    }
  });
});

describe('lista de reservas presas (StuckClaimsPanel)', () => {
  const claim = (key: string) => ({ idempotencyKey: key, amountCents: 1200, method: 'CREDIT', acquirer: 'STONE', createdAt: null, createdBy: null, createdByName: null, activeUntil: null, releasableAt: null });
  beforeEach(() => useTcheStore.setState({ cloud: { url: 'x' } } as never));
  afterEach(() => holds.purgeReviewHolds('o-outra'));

  it('reserva de cobrança Stone com trava de conferência neste aparelho NÃO aparece para liberar (sai pela trava, que encerra a maquininha antes)', () => {
    nativeHold(item(4));
    render(<StuckClaimsPanel claims={[claim(KEY)]} label="Mesa 1" />);
    expect(screen.queryByRole('button', { name: 'Liberar reserva' })).toBeNull();
  });

  it('reserva sem trava local, ou com trava de outra adquirente, continua na lista', () => {
    holds.setReviewHold({ order_id: 'o-outra', amount: 5, reason: 'x', code: 'TIMEOUT', method: 'CREDIT', acquirer: 'PAGBANK', idempotency_key: 'k-pag', item_ids: [] });
    render(<StuckClaimsPanel claims={[claim('k-livre'), { ...claim('k-pag'), acquirer: 'PAGBANK' }]} label="Mesa 1" />);
    expect(screen.getAllByRole('button', { name: 'Liberar reserva' })).toHaveLength(2);
  });
});

describe('registro pelo comprovante (ConfirmReviewedChargeSheet) com pendência nativa da Stone: a trava espera a gravação do pagamento', () => {
  /** Conta de verdade, em pagamento, com a trava da cobrança Stone que o livro tem como pendência (versão 4). */
  function orderWithHold() {
    const r = st().openTable(st().tables.find((t) => t.number === 1)!.id, 2, null);
    if (!r.ok) throw new Error(r.error);
    const p = st().products.find((x) => x.code === '101')!;
    const t = st().addToTray({
      order_id: r.data.id, product_id: p.id, half_product_ids: [], quantity: 1, unit_price: p.price, modifiers: [], modifiers_unit_price: 0,
      meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null, quick_tags: [], free_notes: '', sector: p.sector,
    });
    if (!t.ok) throw new Error(t.error);
    st().dispatchTray(r.data.id);
    expect(st().startCheckout(r.data.id).ok).toBe(true);
    const hold = holds.setReviewHold({
      order_id: r.data.id, amount: st().orders.find((o) => o.id === r.data.id)!.remaining_balance, reason: 'x', code: 'STONE_RECOVERED_CONFLICT', method: 'CREDIT',
      acquirer: 'STONE', terminal_id: null, terminal_serial: 'STONE-01', idempotency_key: KEY, item_ids: [], evidence: stoneEvidence(item(4) as never),
    });
    return { orderId: r.data.id, hold };
  }
  async function register(hold: ReturnType<typeof orderWithHold>['hold']) {
    const onSuccess = vi.fn();
    render(<ConfirmReviewedChargeSheet open onClose={() => undefined} hold={hold} label="Mesa 1" onSuccess={onSuccess} />);
    fireEvent.change(screen.getByPlaceholderText('Só números'), { target: { value: '004512' } });
    fireEvent.change(screen.getByPlaceholderText('Letras e números'), { target: { value: 'A1B2C3' } });
    for (const d of '9999') fireEvent.click(screen.getByRole('button', { name: d }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  }
  const paid = (orderId: string) => st().payments.filter((p) => p.order_id === orderId && p.status === 'APPROVED');

  it('pagamento gravado no aparelho: a trava sai depois da gravação', async () => {
    const { orderId, hold } = orderWithHold();
    try {
      await register(hold);
      expect(paid(orderId)).toHaveLength(1);
      expect(f.get(ID)).toMatchObject({ state: 'delivered', resolvedRev: 4 });
      await waitFor(() => expect(holds.getReviewHoldByKey(KEY)).toBeNull());
      expect(toasts()).not.toContain(REVIEW_HOLD_NOT_SAVED);
    } finally {
      holds.purgeReviewHolds(orderId);
    }
  });

  it('a gravação no aparelho falha: o pagamento fica registrado, a trava CONTINUA e a tela avisa', async () => {
    const { orderId, hold } = orderWithHold();
    const spy = vi.spyOn(useTcheStore.persist.getOptions().storage!, 'setItem').mockImplementation(async () => { throw new Error('sem espaço'); });
    try {
      await register(hold);
      expect(paid(orderId)).toHaveLength(1);
      await waitFor(() => expect(toasts()).toContain(REVIEW_HOLD_NOT_SAVED));
      expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
    } finally {
      spy.mockRestore();
      holds.purgeReviewHolds(orderId);
    }
  });
});

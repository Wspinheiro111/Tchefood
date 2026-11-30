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

const releasePaymentClaim = vi.fn();
const releasePaymentClaimManager = vi.fn();
vi.mock('../lib/payments/paymentClaim', async (orig) => ({
  ...(await orig<typeof import('../lib/payments/paymentClaim')>()),
  releasePaymentClaim: (...a: unknown[]) => releasePaymentClaim(...a),
  releasePaymentClaimManager: (...a: unknown[]) => releasePaymentClaimManager(...a),
}));

const realClaim = await vi.importActual<typeof import('../lib/payments/paymentClaim')>('../lib/payments/paymentClaim');
const { useTcheStore } = await import('../store/useTcheStore');
const { HoldNotChargedButton, StuckClaimsPanel } = await import('../components/StuckClaims');
const holds = await import('../lib/payments/reviewHolds');
const ledger = await import('../lib/payments/claimLedger');
const { stoneEvidence, STONE_RETURN_AFTER_RELEASE } = await import('../lib/payments/drivers');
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
    releasePaymentClaim.mockImplementation(async () => { nativeAtServerCall = { ...f.get(ID) }; return { ok: true }; });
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
    server.resolve({ ok: true });
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.code).toBe('CLAIM_RELEASED'));
    const kept = holds.getReviewHoldByKey(KEY)!;
    expect(kept.reason).toBe(STONE_RETURN_AFTER_RELEASE);
    expect(kept.evidence).toMatchObject({ ledger_id: ID, ledger_rev: '6' });
    expect(onCleared).not.toHaveBeenCalled();
    expect(toasts().some((t) => t.includes(STONE_RETURN_AFTER_RELEASE))).toBe(true);
    // Registrar pelo comprovante é recusado: a reserva saiu do servidor; só o estorno tira a trava.
    const reg = st().confirmReviewedCharge({ orderId: ORDER, nsu: '004512', authorization_code: 'a1b2c3', card_brand: 'VISA', holdKey: KEY }, { managerPin: '9999', reason: 'Conferido no comprovante da Stone' });
    expect(reg).toEqual({ ok: false, error: CLAIM_RELEASED_REGISTER_ERROR });
    expect(f.settleCalls).toHaveLength(1); // a versão nova não foi encerrada por ninguém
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
  });

  it('o servidor não tinha a reserva (TF005): nada foi liberado lá; a trava sai normalmente', async () => {
    ownClaim();
    releasePaymentClaim.mockResolvedValue({ ok: true, notFound: true });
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
    releasePaymentClaimManager.mockImplementation(async () => { nativeAtServerCall = { ...f.get(ID) }; return { ok: true }; });
    const onCleared = await openSheet(nativeHold(item(4, DROPPED)));
    typePinIn('9999');
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(releasePaymentClaimManager).toHaveBeenCalledTimes(1);
    expect(nativeAtServerCall).toMatchObject({ state: 'delivered', rev: 5, resolvedRev: 4 });
    expect(settled()).toEqual([`${ID}|${KEY}@4:gerente`]);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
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
    const server = deferred<{ ok: true }>();
    releasePaymentClaimManager.mockReturnValue(server.promise);
    const onCleared = await openSheet(nativeHold(item(4, DROPPED)));
    typePinIn('9999');
    await waitFor(() => expect(releasePaymentClaimManager).toHaveBeenCalledTimes(1));
    f.lateReturn(ID);
    server.resolve({ ok: true });
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.code).toBe('CLAIM_RELEASED'));
    expect(holds.getReviewHoldByKey(KEY)).toMatchObject({ reason: STONE_RETURN_AFTER_RELEASE, evidence: { ledger_rev: '6' } });
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('pendência comum com a reserva de outro aparelho: o gerente libera; o livro encerra (como caixa) antes do servidor', async () => {
    let resolvedAtServerCall = -1;
    releasePaymentClaimManager.mockImplementation(async () => { resolvedAtServerCall = f.get(ID)!.resolvedRev; return { ok: true }; });
    const onCleared = await openSheet(nativeHold(item(4)));
    typePinIn('9999');
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(resolvedAtServerCall).toBe(4);
    expect(settled()).toEqual([`${ID}|${KEY}@4:caixa`]);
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
        fetch: async (url: string) => {
          calls.push(url.split('/rpc/')[1] ?? url);
          const [status, body] = seq.shift() ?? [503, ''];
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
    expect(calls).toEqual(['tchefood_authorize_claim_refunded']);
    expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5');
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
    expect(calls).toEqual(['tchefood_authorize_claim_refunded', 'tchefood_release_payment_claim', 'tchefood_authorize_claim_refunded']);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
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

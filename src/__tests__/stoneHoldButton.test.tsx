// @vitest-environment jsdom
/**
 * "Conferi no extrato: não foi cobrado" numa trava com pendência nativa da Stone (auditoria #75, rodada 11): a política
 * da trava é perguntada ANTES de qualquer liberação no servidor, e o aparelho sem reserva no servidor tem o caminho do
 * PIN do gerente para a pendência excepcional.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const releasePaymentClaim = vi.fn();
const releasePaymentClaimManager = vi.fn();
vi.mock('../lib/payments/paymentClaim', async (orig) => ({
  ...(await orig<typeof import('../lib/payments/paymentClaim')>()),
  releasePaymentClaim: (...a: unknown[]) => releasePaymentClaim(...a),
  releasePaymentClaimManager: (...a: unknown[]) => releasePaymentClaimManager(...a),
}));

const { useTcheStore } = await import('../store/useTcheStore');
const { HoldNotChargedButton } = await import('../components/StuckClaims');
const holds = await import('../lib/payments/reviewHolds');
const ledger = await import('../lib/payments/claimLedger');
const { stoneEvidence } = await import('../lib/payments/drivers');
const { STONE_RESOLUTION_MARK } = await import('../lib/payments/stoneHoldRelease');
const { useToast } = await import('../components/ui');

const g = globalThis as unknown as { window: Record<string, unknown> };
const st = () => useTcheStore.getState();
const toasts = () => useToast.getState().toasts.map((t) => t.text);
const ORDER = 'o-btn';
const KEY = 'k-btn';
const ID = 'r9';
const TOKEN = 'ab'.repeat(32);
const item = (rev: number, extra: Record<string, unknown> = {}) => ({ id: ID, request_id: ID, state: 'conflict', rev, idempotency_key: KEY, ...extra });
const DROPPED = { conflicts_dropped: 2 };

let book: unknown[] = [];
let resolveCalls: string[] = [];
let resolveAnswer = true;
function stoneBridge() {
  g.window.StoneBridge = {
    unresolved: () => JSON.stringify(book),
    known: () => true,
    resolve: (id: string, rev: string) => { resolveCalls.push(`${id}@${rev}`); if (resolveAnswer) book = []; return resolveAnswer; },
  };
}
function nativeHold(it: Record<string, unknown>, code = 'STONE_RECOVERED_CONFLICT') {
  return holds.setReviewHold({ order_id: ORDER, amount: 12, reason: 'x', code, method: 'CREDIT', acquirer: 'STONE', idempotency_key: KEY, item_ids: [], evidence: stoneEvidence(it as never) });
}
const clickButton = () => fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' }));
function typePin(pin: string) {
  const pad = screen.getByRole('group', { name: 'PIN do gerente' });
  for (const d of pin) fireEvent.click(within(pad).getByRole('button', { name: d }));
}

beforeEach(() => {
  localStorage.clear();
  ledger.resetClaimLedger();
  st().resetDemo();
  expect(st().login('4444').ok).toBe(true);
  book = [];
  resolveCalls = [];
  resolveAnswer = true;
  releasePaymentClaim.mockReset();
  releasePaymentClaimManager.mockReset();
  useToast.setState({ toasts: [] });
  stoneBridge();
});
afterEach(() => {
  cleanup();
  holds.purgeReviewHolds(ORDER);
  delete g.window.StoneBridge;
  useTcheStore.setState({ cloud: null } as never);
});

describe('aparelho sem reserva no servidor', () => {
  it('pendência comum, trava na versão do livro: sai sem PIN, como sempre', () => {
    book = [item(4)];
    const hold = nativeHold(item(4));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    expect(onCleared).toHaveBeenCalledTimes(1);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
    expect(resolveCalls).toHaveLength(0);
  });

  it('pendência EXCEPCIONAL: não sai no toque; pede o PIN do gerente e só então a ponte resolve a versão conferida', async () => {
    book = [item(4, DROPPED)];
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    expect(onCleared).not.toHaveBeenCalled();
    expect(resolveCalls).toHaveLength(0);
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
    expect(screen.getByText('Não foi cobrado: liberar a pendência da Stone')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    typePin('9999');
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(resolveCalls).toEqual([`${ID}@4`]);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
  });

  it('PIN errado: a ponte não é chamada e a trava fica', async () => {
    book = [item(4, DROPPED)];
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    typePin('0000');
    await waitFor(() => expect(st().managerPinFailures).toBe(1));
    expect(resolveCalls).toHaveLength(0);
    expect(onCleared).not.toHaveBeenCalled();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('o livro muda enquanto o gerente digita o PIN: a autorização da versão antiga não vale e a trava mostra a nova', async () => {
    book = [item(4, DROPPED)];
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    book = [item(5, DROPPED)];
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    typePin('9999');
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5'));
    expect(resolveCalls).toHaveLength(0);
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('a ponte recusa a resolução: a trava fica, sem pedido marcado', async () => {
    book = [item(4, DROPPED)];
    resolveAnswer = false;
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    fireEvent.click(screen.getByRole('button', { name: 'Conferido no extrato da Stone: não foi cobrado' }));
    typePin('9999');
    await waitFor(() => expect(resolveCalls).toEqual([`${ID}@4`]));
    expect(onCleared).not.toHaveBeenCalled();
    expect(holds.getReviewHoldByKey(KEY)?.evidence?.[STONE_RESOLUTION_MARK]).toBeUndefined();
  });

  it('livro numa versão que a tela não mostra: nem abre o PIN; avisa e a trava passa a mostrar a versão atual', () => {
    book = [item(5)];
    const hold = nativeHold(item(4));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    expect(onCleared).not.toHaveBeenCalled();
    expect(screen.queryByText('Não foi cobrado: liberar a pendência da Stone')).toBeNull();
    expect(toasts().some((t) => /confira a versão atual/.test(t))).toBe(true);
    expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5');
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

describe('loja na nuvem: nenhuma reserva é liberada no servidor se a trava local não puder sair', () => {
  beforeEach(() => useTcheStore.setState({ cloud: { url: 'x' } } as never));

  it('reserva deste aparelho + pendência EXCEPCIONAL: não libera pelo código; vai para o gerente', async () => {
    ledger.beginLocalClaim(KEY, ORDER, TOKEN);
    ledger.detachLocalClaim(KEY);
    book = [item(4, DROPPED)];
    const hold = nativeHold(item(4, DROPPED), 'TIMEOUT');
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={() => undefined} />);
    clickButton();
    await waitFor(() => expect(screen.getByText('Não foi cobrado: liberar a reserva')).toBeTruthy());
    expect(releasePaymentClaim).not.toHaveBeenCalled();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('reserva deste aparelho + livro numa versão nova: o servidor NÃO é chamado e a trava fica', () => {
    ledger.beginLocalClaim(KEY, ORDER, TOKEN);
    ledger.detachLocalClaim(KEY);
    book = [item(5)];
    const hold = nativeHold(item(4), 'TIMEOUT');
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={() => undefined} />);
    clickButton();
    expect(releasePaymentClaim).not.toHaveBeenCalled();
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(screen.queryByText('Não foi cobrado: liberar a reserva')).toBeNull();
    expect(holds.getReviewHoldByKey(KEY)).not.toBeNull();
  });

  it('gerente: o livro muda enquanto ele digita o PIN => a reserva NÃO é liberada no servidor', async () => {
    book = [item(4, DROPPED)];
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(screen.getByText('Não foi cobrado: liberar a reserva')).toBeTruthy());
    book = [item(5, DROPPED)];
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Conferido no extrato da Stone' } });
    typePinIn('9999'); // o quarto dígito já envia
    await waitFor(() => expect(holds.getReviewHoldByKey(KEY)?.evidence?.ledger_rev).toBe('5'));
    expect(releasePaymentClaimManager).not.toHaveBeenCalled();
    expect(resolveCalls).toHaveLength(0);
    expect(onCleared).not.toHaveBeenCalled();
  });

  it('gerente, versão conferida igual: o servidor libera e a ponte resolve a versão conferida', async () => {
    book = [item(4, DROPPED)];
    releasePaymentClaimManager.mockResolvedValue({ ok: true });
    const hold = nativeHold(item(4, DROPPED));
    const onCleared = vi.fn();
    render(<HoldNotChargedButton hold={hold} label="Mesa 1" onCleared={onCleared} />);
    clickButton();
    await waitFor(() => expect(screen.getByText('Não foi cobrado: liberar a reserva')).toBeTruthy());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Conferido no extrato da Stone' } });
    typePinIn('9999'); // o quarto dígito já envia
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(releasePaymentClaimManager).toHaveBeenCalledTimes(1);
    expect(resolveCalls).toEqual([`${ID}@4`]);
    expect(holds.getReviewHoldByKey(KEY)).toBeNull();
  });
});

/** PIN na folha de liberação da reserva (teclado próprio, sem o rótulo "PIN do gerente"). */
function typePinIn(pin: string) {
  for (const d of pin) fireEvent.click(screen.getAllByRole('button', { name: d })[0]!);
}

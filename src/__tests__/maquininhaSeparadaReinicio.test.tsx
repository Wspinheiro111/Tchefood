// @vitest-environment jsdom
/**
 * Maquininha separada com o app reiniciado de verdade no meio da cobrança (GPT, rodada 2 do PR #99, P2-99-R2-01): cada
 * "abertura" carrega os módulos do zero e só enxerga o que ficou gravado (IndexedDB com a loja, localStorage com as travas e
 * as reservas). Nada da memória anterior sobrevive e nenhum estado é montado à mão.
 */
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const claimPayment = vi.fn();
const releaseOwn = vi.fn();
const releaseClaim = vi.fn();
vi.mock('../lib/payments/paymentClaim', async (orig) => ({
  ...(await orig<typeof import('../lib/payments/paymentClaim')>()),
  claimPayment: (...a: unknown[]) => claimPayment(...a),
  releasePaymentClaim: (...a: unknown[]) => releaseOwn(...a),
  releaseClaimAfterNoCharge: (...a: unknown[]) => releaseClaim(...a),
  touchPaymentClaim: async () => ({ ok: true, status: 'open', activeUntil: null }),
}));
vi.mock('../lib/payments/externalReceipt', async (orig) => ({
  ...(await orig<typeof import('../lib/payments/externalReceipt')>()),
  externalReceiptUsedOnServer: async () => null,
}));
vi.mock('../lib/sync/cloudPull', async (orig) => ({
  ...(await orig<typeof import('../lib/sync/cloudPull')>()),
  fetchPointReservation: async () => ({ reservedCents: 0, openCharges: 0, manualReview: false, charges: [], claims: [] }),
}));
vi.mock('../lib/sync/useCloudSync', async (orig) => ({
  ...(await orig<typeof import('../lib/sync/useCloudSync')>()),
  useCloudSync: () => undefined,
  freshCloudConfig: async () => ({ url: 'https://x.supabase.co', anonKey: 'anon', accessToken: 'jwt' }),
}));

const STATE = 'tchefood-state-v1';
const HOLD = 'tchefood.paymentReviewHolds.v3:';
/** O disco: a única coisa que passa de uma abertura para a outra, junto com o localStorage. */
const disk = new Map<string, unknown>();
let stateWritesFail = false;
let holdWritesFail = false;
let holdRemovalsFail = false;
const tick = (ms = 30) => new Promise((r) => { setTimeout(r, ms); });

function fakeIndexedDB() {
  type Req = { onsuccess?: () => void; onerror?: () => void; result?: unknown; error?: unknown };
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => undefined,
    transaction: (_s: string, mode: IDBTransactionMode) => {
      const t: Record<string, unknown> & { oncomplete?: () => void; onabort?: () => void; onerror?: () => void } = { error: null };
      let left = 0;
      const request = (run: () => unknown) => {
        left += 1;
        const req: Req = {};
        setTimeout(() => {
          if (t.error) return;
          if (mode === 'readwrite' && stateWritesFail) {
            req.error = t.error = new DOMException('disco cheio', 'QuotaExceededError');
            req.onerror?.(); t.onerror?.(); t.onabort?.();
            return;
          }
          req.result = run();
          req.onsuccess?.();
          setTimeout(() => { left -= 1; if (left === 0) t.oncomplete?.(); }, 0);
        }, 0);
        return req;
      };
      t.objectStore = () => ({
        get: (k: string) => request(() => disk.get(k)),
        put: (v: unknown, k: string) => request(() => void disk.set(k, v)),
        delete: (k: string) => request(() => void disk.delete(k)),
      });
      return t;
    },
  };
  return { open: () => { const req: Req = {}; setTimeout(() => { req.result = db; req.onsuccess?.(); }, 0); return req; } };
}

async function openApp() {
  vi.resetModules();
  const store = await import('../store/useTcheStore');
  const holds = await import('../lib/payments/reviewHolds');
  const { CheckoutScreen } = await import('../screens/CheckoutScreen');
  const { ExternalChargeSheet } = await import('../components/ExternalChargeSheet');
  const { ToastHost } = await import('../components/ui');
  const pickup = await import('../lib/pickupCharge');
  const S = store.useTcheStore;
  await waitFor(() => expect(S.getState().hydrated).toBe(true));
  return {
    S, store, holds, pickup,
    login: () => { act(() => { expect(S.getState().login('1111').ok).toBe(true); }); },
    table: (id: string) => render(createElement('div', null, createElement(CheckoutScreen, { orderId: id, onBack: () => undefined, onClosed: () => undefined }), createElement(ExternalChargeSheet), createElement(ToastHost))),
    sheetOnly: () => render(createElement(ExternalChargeSheet)),
    approved: (id: string) => S.getState().payments.filter((p) => p.order_id === id && p.status === 'APPROVED'),
    order: (id: string) => S.getState().orders.find((o) => o.id === id)!,
  };
}
type App = Awaited<ReturnType<typeof openApp>>;

/** Fecha o app (a tela e a memória somem) e abre de novo, depois da trava de 5 min da cobrança em andamento. */
async function restart(): Promise<App> {
  cleanup();
  await tick(60);
  stateWritesFail = holdWritesFail = holdRemovalsFail = false;
  vi.setSystemTime(Date.now() + 6 * 60_000);
  const before = (await import('../store/useTcheStore')).useTcheStore;
  const next = await openApp();
  expect(next.S).not.toBe(before);
  next.login();
  return next;
}

const sheet = () => within(screen.getByRole('dialog'));
const press = async (name: RegExp | string) => { await act(async () => { fireEvent.click(sheet().getByRole('button', { name })); await Promise.resolve(); }); };
const type = (label: RegExp, value: string) => fireEvent.change(sheet().getByLabelText(label), { target: { value } });
const pin = () => { for (const d of '9999') fireEvent.click(sheet().getByRole('button', { name: d })); };
const money = (v: number) => v.toFixed(2).replace('.', ',');

/** Loja do plano de R$ 99 na nuvem, gravada no disco, com uma conta de dois itens no caixa. */
async function newStore(extra: string[] = []) {
  const app = await openApp();
  const { S } = app;
  const { modulesOfPlan } = await import('../lib/plans/modules');
  act(() => { S.getState().resetDemo(); });
  app.login();
  const opened = S.getState().openTable(S.getState().tables.find((t) => t.status === 'FREE')!.id, 2, null);
  if (!opened.ok) throw new Error(opened.error);
  const p = S.getState().products.find((x) => x.code === '101')!;
  expect(S.getState().addToTray({
    order_id: opened.data.id, product_id: p.id, half_product_ids: [], quantity: 2, unit_price: p.price, modifiers: [], modifiers_unit_price: 0,
    meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null, quick_tags: [], free_notes: '', sector: p.sector,
  }).ok).toBe(true);
  S.getState().dispatchTray(opened.data.id);
  expect(S.getState().startCheckout(opened.data.id).ok).toBe(true);
  act(() => S.setState({
    pullStatus: { last_pull_at: '2026-12-24T10:00:00Z', last_error: null, cloud_staff_unknown: 0 },
    cloud: { url: 'https://x.supabase.co', anon_key: 'anon', email: 'a@b', access_token: 'jwt', refresh_token: 'r', expires_at: 9_999_999_999, tenant_id: S.getState().tenant.id },
    storePlan: { tenant_id: S.getState().tenant.id, plan_id: 'bistro', plan_name: 'bistro', modules: [...modulesOfPlan('bistro'), ...extra], plans: [] },
  } as never));
  expect(await app.store.awaitPersisted()).toBe(true);
  return { app, id: opened.data.id };
}

async function startCharge(app: App, id: string) {
  app.table(id);
  fireEvent.click(screen.getByRole('button', { name: 'Crédito' }));
  const button = () => screen.getByRole('button', { name: /^Cobrar R\$/ }) as HTMLButtonElement;
  await waitFor(() => expect(button().disabled).toBe(false));
  await act(async () => { fireEvent.click(button()); await Promise.resolve(); });
  await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
  return (claimPayment.mock.calls.at(-1)![0] as { key: string }).key;
}
const fillReceipt = (amount: number, nsu = '001234') => {
  type(/Valor no comprovante/, money(amount));
  type(/NSU/, nsu);
  type(/autorização/, 'A1B2C3');
};
/** O gerente registra pelo comprovante, com PIN, na conta reaberta. */
async function managerRegisters(app: App, id: string, amount: number) {
  app.table(id);
  fireEvent.click(await screen.findByRole('button', { name: 'Maquininha aprovou: registrar comprovante' }));
  fillReceipt(amount);
  pin();
  await waitFor(() => expect(app.approved(id)).toHaveLength(1));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T15:00:00Z') });
  disk.clear();
  localStorage.clear();
  stateWritesFail = holdWritesFail = holdRemovalsFail = false;
  vi.stubGlobal('indexedDB', fakeIndexedDB());
  const [set, remove] = [Storage.prototype.setItem, Storage.prototype.removeItem];
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    if ((stateWritesFail && k.startsWith(STATE)) || (holdWritesFail && k.startsWith(HOLD))) throw new DOMException('cheio', 'QuotaExceededError');
    set.call(this, k, v);
  });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) {
    if (holdRemovalsFail && k.startsWith(HOLD)) throw new DOMException('bloqueado', 'SecurityError');
    remove.call(this, k);
  });
  claimPayment.mockReset().mockImplementation(async (i: { key: string; amount: number }) => ({ ok: true, claim: { id: 'c', idempotency_key: i.key, status: 'open', amount_cents: Math.round(i.amount * 100) } }));
  releaseOwn.mockReset().mockResolvedValue({ ok: true });
  releaseClaim.mockReset().mockResolvedValue({ ok: true });
});
afterEach(async () => {
  cleanup();
  await tick(40);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  vi.resetModules();
});

describe('app reiniciado no meio da cobrança da mesa', () => {
  it.each([
    ['antes da resposta', 'EXTERNAL_INTERRUPTED'],
    ['depois do "Aprovou"', 'EXTERNAL_APPROVED_NO_RECEIPT'],
    ['com o comprovante pela metade', 'EXTERNAL_APPROVED_NO_RECEIPT'],
  ])('%s: a conta volta travada, não cobra de novo e o gerente registra uma vez só', async (when, code) => {
    const { app, id } = await newStore();
    const due = app.order(id).remaining_balance;
    const key = await startCharge(app, id);
    if (when !== 'antes da resposta') await press('Aprovou');
    if (when === 'com o comprovante pela metade') { type(/Valor no comprovante/, money(due)); type(/NSU/, '0012'); }

    const again = await restart();
    expect(again.holds.getReviewHolds(id)).toMatchObject([{ code, acquirer: 'EXTERNAL', method: 'CREDIT', amount: due, idempotency_key: key }]);
    expect(again.approved(id)).toHaveLength(0);
    expect(again.order(id).remaining_balance).toBe(due);
    await managerRegisters(again, id, due);
    expect(again.approved(id)[0]).toMatchObject({ acquirer: 'EXTERNAL', nsu: '001234', amount: due, idempotency_key: key });
    expect(claimPayment).toHaveBeenCalledTimes(1);

    const last = await restart();
    expect(last.approved(id)).toHaveLength(1);
    expect(last.holds.getReviewHolds(id)).toEqual([]);
  }, 30_000);

  it('o pagamento não chegou a ser gravado: a trava volta com a conta em aberto e o gerente registra', async () => {
    const { app, id } = await newStore();
    const due = app.order(id).remaining_balance;
    const key = await startCharge(app, id);
    await press('Aprovou');
    fillReceipt(due);
    await tick(60);
    stateWritesFail = true;
    await press(/^Registrar R\$/);
    await waitFor(() => expect(app.approved(id)).toHaveLength(1));
    await tick(80);

    const again = await restart();
    expect(again.approved(id)).toHaveLength(0);
    expect(again.holds.getReviewHolds(id)).toMatchObject([{ code: 'EXTERNAL_APPROVED_NO_RECEIPT', idempotency_key: key }]);
    await managerRegisters(again, id, due);
    expect(claimPayment).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('o registro do gerente não chegou a ser gravado: a trava só sai com o pagamento no disco', async () => {
    const { app, id } = await newStore();
    const due = app.order(id).remaining_balance;
    await startCharge(app, id);
    await press('Aprovou');
    const second = await restart();
    await tick(60);
    stateWritesFail = true;
    await managerRegisters(second, id, due);
    await tick(80);

    const third = await restart();
    expect(third.approved(id)).toHaveLength(0);
    expect(third.holds.getReviewHolds(id)).toHaveLength(1);
    await managerRegisters(third, id, due);
    expect(third.order(id).remaining_balance).toBe(0);
  }, 30_000);

  it('gravou o pagamento e fechou antes de tirar a trava: fica um pagamento só e a trava sai sozinha ao abrir', async () => {
    const { app, id } = await newStore(['dividir_conta']);
    const total = app.order(id).remaining_balance;
    // Uma cota de duas: a conta continua aberta, e uma trava esquecida impediria de receber o resto.
    await startCharge(app, id);
    const part = (claimPayment.mock.calls.at(-1)![0] as { amount: number }).amount;
    expect(part).toBeLessThan(total);
    await press('Aprovou');
    fillReceipt(part);
    holdRemovalsFail = true;
    await press(/^Registrar R\$/);
    await waitFor(() => expect(app.approved(id)).toHaveLength(1));
    await tick(80);

    const again = await restart();
    expect(again.approved(id)).toHaveLength(1);
    expect(again.holds.getReviewHolds(id)).toHaveLength(1);
    // Antes de a limpeza rodar, "não foi cobrado" não pode soltar a reserva de um pagamento registrado.
    const view = again.table(id);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' })); await tick(60); });
    expect(releaseOwn).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(again.approved(id)).toHaveLength(1);
    view.unmount();

    const third = await restart();
    const { default: App } = await import('../App');
    render(createElement(App));
    await waitFor(() => expect(third.holds.getReviewHolds(id)).toEqual([]));
    expect(third.approved(id)).toHaveLength(1);
    expect(third.order(id).remaining_balance).toBeCloseTo(total - part, 2);
  }, 30_000);

  it('o "Aprovou" não coube no aparelho: ao reabrir, ninguém diz "não foi cobrado" sem o gerente', async () => {
    const { app, id } = await newStore();
    const key = await startCharge(app, id);
    holdWritesFail = true;
    await press('Aprovou');

    const again = await restart();
    // A resposta se perdeu, a trava gravada antes de cobrar não.
    expect(again.holds.getReviewHolds(id)).toMatchObject([{ code: 'EXTERNAL_INTERRUPTED', idempotency_key: key }]);
    again.table(id);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Conferi no extrato: não foi cobrado' })); await tick(20); });
    expect(releaseOwn).not.toHaveBeenCalled();
    expect(sheet().getByText('Não foi cobrado: liberar a reserva')).toBeTruthy();
    expect(again.holds.getReviewHolds(id)).toHaveLength(1);
  }, 30_000);

  it('a trava não coube no aparelho antes de cobrar: a cobrança nem abre', async () => {
    const { app, id } = await newStore();
    holdWritesFail = true;
    app.table(id);
    fireEvent.click(screen.getByRole('button', { name: 'Crédito' }));
    const button = () => screen.getByRole('button', { name: /^Cobrar R\$/ }) as HTMLButtonElement;
    await waitFor(() => expect(button().disabled).toBe(false));
    await act(async () => { fireEvent.click(button()); await tick(40); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(releaseClaim).toHaveBeenCalledTimes(1);
    const again = await restart();
    expect(again.approved(id)).toHaveLength(0);
    expect(again.order(id).remaining_balance).toBeGreaterThan(0);
  }, 30_000);
});

describe('app reiniciado no meio da cobrança do PDV com senha', () => {
  it.each([['antes da resposta', 'EXTERNAL_INTERRUPTED'], ['depois do "Aprovou"', 'EXTERNAL_APPROVED_NO_RECEIPT']])('%s: a senha volta travada e nem dinheiro entra antes da conferência', async (when, code) => {
    const { app } = await newStore();
    act(() => app.S.setState({ currentUserId: app.S.getState().staff.find((u) => u.role === 'CASHIER')!.id }));
    const p = app.S.getState().products.find((x) => x.code === '222')!;
    const made = app.S.getState().createPickupOrder({ lines: [{ product_id: p.id, quantity: 1, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' }], fulfillment: 'TAKEOUT', customerName: 'Ana' });
    if (!made.ok) throw new Error(made.error);
    const id = made.data.id;
    app.sheetOnly();
    act(() => { void app.pickup.chargePickupOrder({ orderId: id, method: 'PIX', chassis: 'STONE', kitchenPreview: false }); });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    if (when !== 'antes da resposta') await press('Aprovou');

    const again = await restart();
    expect(again.holds.getReviewHolds(id)).toMatchObject([{ code, acquirer: 'EXTERNAL', method: 'PIX' }]);
    for (const method of ['CASH', 'CREDIT'] as const)
      expect((await again.pickup.chargePickupOrder({ orderId: id, method, chassis: 'STONE', kitchenPreview: false })).status).toBe('MANUAL_REVIEW');
    expect(again.approved(id)).toHaveLength(0);
    expect(claimPayment).toHaveBeenCalledTimes(1);
  }, 30_000);
});

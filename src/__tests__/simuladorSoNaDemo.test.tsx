// @vitest-environment jsdom
/**
 * Auditoria geral de 22/12/2026, P0-1 e P1-11: a maquininha simulada aprovava cartão (NSU sorteado) e a balança
 * simulada lançava peso sorteado em qualquer loja. Só a loja de demonstração simula.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDemoStore, useTcheStore } from '../store/useTcheStore';
import { createDriver, deviceChassis, useTerminalBus, type ChargeRequest, type Chassis } from '../lib/payments/drivers';
import { chargePickupOrder } from '../lib/pickupCharge';
import { CheckoutScreen } from '../screens/CheckoutScreen';
import { FichaRapidaScreen } from '../screens/FichaRapidaScreen';
import { ScaleSheet } from '../components/ScaleSheet';
import { useToast } from '../components/ui';
import { SEED_TERMINALS } from '../data/seed';
import { uuid } from '../lib/ids';
import type { OperationMode, PosTerminal } from '../types';

const st = () => useTcheStore.getState();
const w = window as unknown as Record<string, unknown>;
const bus = () => useTerminalBus.getState();
const toasts = () => useToast.getState().toasts.map((t: { text?: string; message?: string }) => t.text ?? t.message ?? JSON.stringify(t)).join('\n');
const req = (): ChargeRequest => ({ request_id: uuid(), idempotency_key: uuid(), amount: 10, method: 'CREDIT', table_label: 'Mesa 1', description: 'x', order_id: uuid() });

/** Mesma loja em uso, com o id de uma loja de verdade (aparelho sem nuvem). */
const realStore = () => act(() => useTcheStore.setState({ tenant: { ...st().tenant, id: uuid() } }));

beforeEach(() => {
  st().resetDemo();
  try { localStorage.clear(); } catch { /* sem armazenamento */ }
  useTerminalBus.setState({ pending: null, printQueue: [], simulatorOpen: false, chassis: 'STONE' });
  useToast.setState({ toasts: [] } as never);
});
afterEach(() => {
  cleanup();
  delete w.StoneBridge;
  delete w.PlugPagBridge;
});

function openCheckout(): string {
  expect(st().login('1111').ok).toBe(true);
  const r = st().openTable(st().tables.find((t) => t.number === 1)!.id, 2, null);
  if (!r.ok) throw new Error(r.error);
  const p = st().products.find((x) => x.code === '101')!;
  const t = st().addToTray({
    order_id: r.data.id, product_id: p.id, half_product_ids: [], quantity: 2, unit_price: p.price, modifiers: [], modifiers_unit_price: 0,
    meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null, quick_tags: [], free_notes: '', sector: p.sector,
  });
  if (!t.ok) throw new Error(t.error);
  st().dispatchTray(r.data.id);
  expect(st().startCheckout(r.data.id).ok).toBe(true);
  return r.data.id;
}
const chargeButton = () => screen.getByRole('button', { name: /^(Enviar para maquininha|Cobrar na SmartPOS|Receber) R\$/ });
const line = () => {
  const p = st().products.find((x) => x.code === '101')!;
  return { product_id: p.id, quantity: 1, modifiers: [], meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' as const : null, half_product_ids: [], quick_tags: [], free_notes: '' };
};

describe('driver: sem maquininha de verdade, só a demonstração simula', () => {
  const wireless = SEED_TERMINALS.find((t) => t.acquirer === 'STONE')!;
  const pagbank = SEED_TERMINALS.find((t) => t.acquirer === 'PAGBANK')!;
  const cases: [string, PosTerminal | null, Chassis, OperationMode][] = [
    ['Stone embarcada', null, 'STONE', 'SMARTPOS_EMBEDDED'],
    ['PagBank embarcada', null, 'PAGBANK', 'SMARTPOS_EMBEDDED'],
    ['Stone sem fio', wireless, 'STONE', 'TEF_POS_WIRELESS'],
    ['PagBank sem fio', pagbank, 'PAGBANK', 'TEF_POS_WIRELESS'],
  ];
  it.each(cases)('%s em loja real: avisa, não abre o simulador e nunca aprova', async (_n, terminal, chassis, mode) => {
    const d = createDriver({ terminal, chassis, mode, demoStore: false });
    expect(d.chargeUnavailable?.()).toMatch(/Nada foi cobrado/);
    const r = await d.charge(req()); // mesmo sem perguntar antes
    expect(r.status).toBe('DECLINED');
    expect(bus().simulatorOpen).toBe(false);
    expect(bus().pending).toBeNull();
  });
  it.each(cases)('%s na demonstração: o simulador abre e aprova como antes', async (_n, terminal, chassis, mode) => {
    const d = createDriver({ terminal, chassis, mode, demoStore: true });
    expect(d.chargeUnavailable?.()).toBeNull();
    const p = d.charge(req());
    expect(bus().simulatorOpen).toBe(true);
    bus().closeSimulator();
    expect((await p).status).toBe('DECLINED');
  });
  it('com a ponte do APK a loja real cobra na maquininha', () => {
    w.StoneBridge = { pay: vi.fn() };
    w.PlugPagBridge = { doPayment: vi.fn() };
    for (const chassis of ['STONE', 'PAGBANK'] as const) {
      expect(createDriver({ terminal: null, chassis, mode: 'SMARTPOS_EMBEDDED', demoStore: false }).chargeUnavailable?.()).toBeNull();
      // A ponte cobra no próprio aparelho, nunca na maquininha sem fio escolhida.
      expect(createDriver({ terminal: chassis === 'STONE' ? wireless : pagbank, chassis, mode: 'TEF_POS_WIRELESS', demoStore: false }).chargeUnavailable?.()).toMatch(/Nada foi cobrado/);
    }
  });
  it('a impressão na tela continua valendo em loja real', async () => {
    await createDriver({ terminal: null, chassis: 'STONE', mode: 'SMARTPOS_EMBEDDED', demoStore: false }).print(['linha']);
    expect(bus().printQueue).toHaveLength(1);
  });
  it('no APK do PagBank a marca inicial é PagBank', () => {
    expect(deviceChassis()).toBe('STONE');
    w.PlugPagBridge = { doPayment: vi.fn() };
    expect(deviceChassis()).toBe('PAGBANK');
    w.StoneBridge = { pay: vi.fn() };
    expect(deviceChassis()).toBe('STONE');
  });
});

describe('telas em loja real sem maquininha', () => {
  const nothingRecorded = (orderId: string) => {
    expect(st().payments.filter((p) => p.order_id === orderId)).toEqual([]);
    expect(st().orders.find((o) => o.id === orderId)!.status).toBe('PAYING');
    expect(bus().simulatorOpen).toBe(false);
    // Sem trava presa: a conta segue livre para o dinheiro.
    const lock = st().beginTerminalCharge(orderId, uuid(), 1);
    expect(lock.ok).toBe(true);
  };

  it.each(['TEF_POS_WIRELESS', 'SMARTPOS_EMBEDDED'] as const)('conta da mesa (%s): avisa e não registra nada', async (mode) => {
    const id = openCheckout();
    realStore();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: mode === 'TEF_POS_WIRELESS' ? /TEF POS Sem Fio/ : /SmartPOS Embarcado/ }));
    await act(async () => { fireEvent.click(chargeButton()); });
    await waitFor(() => expect(toasts()).toContain('Nada foi cobrado'));
    nothingRecorded(id);
  });

  it('conta da mesa na demonstração: o simulador abre', async () => {
    const id = openCheckout();
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    await act(async () => { fireEvent.click(chargeButton()); });
    expect(bus().simulatorOpen).toBe(true);
    await act(async () => bus().closeSimulator());
  });

  it('loja sem maquininha cadastrada abre no SmartPOS e explica o modo sem fio', () => {
    const id = openCheckout();
    realStore();
    act(() => useTcheStore.setState({ terminals: [] }));
    render(<CheckoutScreen orderId={id} onBack={() => undefined} onClosed={() => undefined} />);
    expect(chargeButton().textContent).toMatch(/Cobrar na SmartPOS/);
    fireEvent.click(screen.getByRole('button', { name: /TEF POS Sem Fio/ }));
    expect(screen.getByText(/Nenhuma maquininha cadastrada nesta loja/)).toBeTruthy();
  });

  it('senha e totem: erro com o motivo, nada registrado', async () => {
    expect(st().login('1111').ok).toBe(true);
    const o = st().createPickupOrder({ lines: [line()], fulfillment: 'TAKEOUT', customerName: 'Ana' });
    if (!o.ok) throw new Error(o.error);
    realStore();
    for (const chassis of ['STONE', 'PAGBANK'] as const) {
      const r = await chargePickupOrder({ orderId: o.data.id, method: 'PIX', chassis, kitchenPreview: false });
      expect(r).toMatchObject({ status: 'ERROR', reason: expect.stringContaining('Nada foi cobrado') });
    }
    nothingRecorded(o.data.id);
  });

  it('ficha rápida: avisa e não registra nada', async () => {
    expect(st().login('1111').ok).toBe(true);
    const sale = st().createCounterSale([line()]);
    if (!sale.ok) throw new Error(sale.error);
    realStore();
    render(<FichaRapidaScreen />);
    const box = await screen.findByText('Vendas aguardando pagamento');
    const btns = box.parentElement!.querySelectorAll('button');
    fireEvent.click(btns[btns.length - 1]!);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Cobrar R\$/ })); });
    await waitFor(() => expect(toasts()).toContain('Nada foi cobrado'));
    nothingRecorded(sale.data.id);
  });

  it('balança: o peso sorteado só existe na demonstração', () => {
    const { rerender } = render(<ScaleSheet orderId="o" open onClose={() => undefined} />);
    expect(screen.getByRole('button', { name: /Ler balança \(simulada\)/ })).toBeTruthy();
    realStore();
    rerender(<ScaleSheet orderId="o" open onClose={() => undefined} />);
    expect(screen.queryByRole('button', { name: /simulada/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Balança USB\/Serial/ })).toBeTruthy();
    expect(screen.getByText(/Digitar o peso/)).toBeTruthy();
  });
});

describe('quem é a demonstração', () => {
  it('loja de exemplo sem nuvem; qualquer outro id, sessão ou vínculo da nuvem é loja real', () => {
    expect(isDemoStore(st())).toBe(true);
    expect(isDemoStore({ ...st(), cloudTenantId: st().tenant.id })).toBe(false);
    expect(isDemoStore({ ...st(), cloud: { tenant_id: st().tenant.id } as never })).toBe(false);
    expect(isDemoStore({ ...st(), tenant: { id: uuid() } })).toBe(false);
  });
});

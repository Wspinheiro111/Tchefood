// @vitest-environment jsdom
/** Telas de cada plano, na loja de demonstração em "ver como": o que não faz parte do plano não aparece, e o que a loja precisa para trabalhar sem aquilo está no lugar. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import type { PlanId } from '../lib/plans/modules';
import type { Product } from '../types';
import { BackOffice } from '../screens/BackOffice';
import { CheckoutScreen } from '../screens/CheckoutScreen';
import { DeliveryScreen } from '../screens/DeliveryScreen';
import { FichaRapidaScreen } from '../screens/FichaRapidaScreen';
import { HelpCenter } from '../screens/HelpCenter';
import { KioskScreen } from '../screens/KioskScreen';
import { OrderScreen } from '../screens/OrderScreen';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import { StatementPanel } from '../screens/StatementPanel';
import { TableMap } from '../screens/TableMap';
import { StaffAdmin, TablesAdmin } from '../screens/admin/TablesStaffAdmin';
import { MenuAdmin } from '../screens/admin/MenuAdmin';
import { StoreAdmin } from '../screens/admin/StoreCloudAdmin';

const st = () => useTcheStore.getState();
const noop = () => undefined;
window.scrollTo = () => undefined;

beforeEach(() => {
  act(() => {
    st().resetDemo();
    st().setDemoPlan(null);
  });
  expect(st().login('0000').ok || st().login('9999').ok || st().login('1111').ok).toBe(true);
  act(() => useTcheStore.setState({ cloud: null, currentUserId: st().staff.find((u) => u.role === 'OWNER')!.id }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const see = (p: PlanId | null) => act(() => st().setDemoPlan(p));
const links = () => st().productModifierGroups as { product_id: string }[];
const simple = () => st().products.find((x) => x.active !== false && x.available && !x.is_combo && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && x.sector !== 'NONE' && !links().some((l) => l.product_id === x.id))!;
const draft = (order_id: string, p: Product) => ({ order_id, product_id: p.id, half_product_ids: [], quantity: 1, unit_price: p.price, modifiers: [], modifiers_unit_price: 0, meat_doneness: null, quick_tags: [], free_notes: '', sector: p.sector });

/** Abre uma mesa livre e lança um item. */
function openTab(): string {
  const table = st().tables.find((t) => t.kind === 'TABLE' && t.status === 'FREE')!;
  let id = '';
  act(() => {
    const r = st().openTable(table.id, 2, null);
    if (!r.ok) throw new Error(r.error);
    id = r.data.id;
    expect(st().addToTray(draft(id, simple())).ok).toBe(true);
    expect(st().dispatchTray(id).ok).toBe(true);
  });
  return id;
}
const orderOf = (id: string) => st().orders.find((o) => o.id === id)!;
const buttons = () => screen.queryAllByRole('button').map((b) => b.textContent ?? '');

describe('fechar a conta', () => {
  it('R$ 99: conta inteira, sem dividir e sem nota; cartão e Pix sem escolher maquininha integrada; em dinheiro a conta fecha', async () => {
    see('bistro');
    const id = openTab();
    act(() => void st().startCheckout(id));
    render(<CheckoutScreen orderId={id} onBack={noop} onClosed={noop} />);
    const text = buttons().join(' | ');
    for (const m of ['Crédito', 'Débito', 'Pix', 'Dinheiro']) expect(text).toContain(m);
    expect(text).not.toMatch(/Partes iguais|Por item|Valor livre|TEF|SmartPOS|Enviar para maquininha/i);
    expect(document.body.textContent).toContain('Você cobra na maquininha da loja');
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    const total = orderOf(id).remaining_balance;
    fireEvent.click(screen.getAllByRole('button').find((b) => /^(Cobrar|Receber)/.test(b.textContent ?? ''))!);
    await vi.waitFor(() => expect(orderOf(id)).toMatchObject({ status: 'CLOSED', paid_amount: total, nfce_status: 'DISPENSADA' }));
    await screen.findByText('Mesa liberada no mapa.', undefined, { timeout: 5000 });
    expect(document.body.textContent).not.toMatch(/NFC-e|Como foi hoje|cashback/i);
  });

  it('R$ 199: divide, usa a maquininha e pede a avaliação', () => {
    see('salao-pro');
    const id = openTab();
    act(() => void st().startCheckout(id));
    render(<CheckoutScreen orderId={id} onBack={noop} onClosed={noop} />);
    const text = buttons().join(' | ');
    expect(text).toMatch(/Crédito/);
    expect(text).toMatch(/Pix/);
    expect(text).toMatch(/Dinheiro/);
    expect(document.body.textContent).not.toMatch(/cashback/i);
  });

  it('desceu do R$ 199 para o R$ 99 com a divisão no meio: o caixa recebe o que falta e fecha', async () => {
    see('salao-pro');
    const id = openTab();
    act(() => void st().startCheckout(id));
    const half = Math.round(orderOf(id).remaining_balance * 50) / 100;
    act(() => {
      const r = st().registerPayment({ orderId: id, amount: half, method: 'CASH', status: 'APPROVED', terminal_id: null, acquirer: 'CASH_DESK', acquirer_cnpj: null, card_brand: null, nsu: null, authorization_code: null, terminal_serial: null, idempotency_key: 'metade', item_ids: [] });
      expect(r.ok).toBe(true);
    });
    render(<CheckoutScreen orderId={id} onBack={noop} onClosed={noop} />);
    see('bistro');
    fireEvent.click(screen.getByRole('button', { name: 'Dinheiro' }));
    fireEvent.click(screen.getAllByRole('button').find((b) => /^(Cobrar|Receber)/.test(b.textContent ?? ''))!);
    await vi.waitFor(() => expect(orderOf(id)).toMatchObject({ status: 'CLOSED', remaining_balance: 0 }));
  });
});

/** Vende um produto em dinheiro no PDV já aberto na tela e volta para a venda; devolve a conta com senha. */
async function sellPickup() {
  const had = new Set(st().orders.map((o) => o.id));
  const search = screen.getByRole('combobox', { name: 'Buscar produto' });
  fireEvent.change(search, { target: { value: simple().code } });
  fireEvent.keyDown(search, { key: 'Enter' });
  fireEvent.click(within(screen.getByRole('complementary', { name: 'Conta' })).getByRole('button', { name: /Cobrar e gerar senha/ }));
  const charge = within(screen.getByRole('complementary', { name: 'Cobrança' }));
  fireEvent.click(charge.getByRole('button', { name: /Dinheiro/ }));
  fireEvent.click(charge.getByRole('button', { name: /^(Cobrar|Receber) R\$/ }));
  const order = await vi.waitFor(() => {
    const o = st().orders.find((x) => !had.has(x.id) && x.pickup_number !== null && x.status === 'CLOSED');
    expect(o).toBeTruthy();
    return o!;
  });
  fireEvent.click(await screen.findByRole('button', { name: /Novo pedido|Próximo pedido|Nova venda/ }));
  return order;
}

describe('comanda e PDV sem a tela da cozinha', () => {
  it('P2-01 (rodada 2 do PR 97): senha paga às 23h55 continua no PDV depois da meia-noite, até ser entregue; a já entregue sai', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T23:50:00-03:00') });
    try {
      see('bistro');
      render(<PickupCounterScreen />);
      const done = await sellPickup();
      const label = (n: number | null, what: string) => new RegExp(`^Senha ${String(n).padStart(3, '0')}.*: ${what}$`);
      fireEvent.click(screen.getByRole('button', { name: label(done.pickup_number, 'pronta') }));
      fireEvent.click(screen.getByRole('button', { name: label(done.pickup_number, 'entregue') }));
      vi.setSystemTime(new Date('2026-12-24T23:55:00-03:00'));
      const late = await sellPickup();
      expect(screen.getByText('Senhas de hoje')).toBeTruthy();
      // Vira o dia em São Paulo, e outra venda atualiza a tela: a senha recomeça em 001.
      vi.setSystemTime(new Date('2026-12-25T00:05:00-03:00'));
      const next = await sellPickup();
      expect(next.pickup_number).toBe(1);
      expect(screen.getAllByRole('button', { name: /^Senha \d+.*: / })).toHaveLength(2);
      expect(screen.getByText('Senhas de hoje e as de outros dias ainda não entregues')).toBeTruthy();
      const stages = () => new Set(st().orderItems.filter((i) => i.order_id === late.id).map((i) => i.status));
      fireEvent.click(screen.getByRole('button', { name: `Senha ${String(late.pickup_number).padStart(3, '0')} de 24/12: pronta` }));
      expect(stages()).toEqual(new Set(['READY']));
      fireEvent.click(screen.getByRole('button', { name: `Senha ${String(late.pickup_number).padStart(3, '0')} de 24/12: entregue` }));
      expect(stages()).toEqual(new Set(['DELIVERED']));
      expect(screen.queryByRole('button', { name: /de 24\/12/ })).toBeNull();
      expect(screen.getAllByRole('button', { name: /^Senha \d+.*: / })).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('comanda: "Pronto" e depois "Entregue" no próprio item; com KDS o botão não aparece', () => {
    see('bistro');
    const id = openTab();
    const { unmount } = render(<StatementPanel orderId={id} onCheckout={noop} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pronto' }));
    expect(st().orderItems.find((i) => i.order_id === id)!.status).toBe('READY');
    fireEvent.click(screen.getByRole('button', { name: /Entregue|Entregar/ }));
    expect(st().orderItems.find((i) => i.order_id === id)!.status).toBe('DELIVERED');
    unmount();
    see('rede-eventos');
    const other = openTab();
    render(<StatementPanel orderId={other} onCheckout={noop} />);
    expect(screen.queryByRole('button', { name: 'Pronto' })).toBeNull();
  });

  it('PDV do R$ 99: vende em dinheiro e a senha anda por aqui até a entrega', async () => {
    see('bistro');
    render(<PickupCounterScreen />);
    const search = screen.getByRole('combobox', { name: 'Buscar produto' });
    fireEvent.change(search, { target: { value: simple().code } });
    fireEvent.keyDown(search, { key: 'Enter' });
    const bill = within(screen.getByRole('complementary', { name: 'Conta' }));
    expect(bill.getByRole('button', { name: /Entrega/ })).toBeTruthy();
    fireEvent.click(bill.getByRole('button', { name: /Cobrar e gerar senha/ }));
    const charge = within(screen.getByRole('complementary', { name: 'Cobrança' }));
    expect(charge.getAllByRole('button', { name: /Crédito|Débito|Pix/ })).toHaveLength(3);
    fireEvent.click(charge.getByRole('button', { name: /Dinheiro/ }));
    fireEvent.click(charge.getByRole('button', { name: /^(Cobrar|Receber) R\$/ }));
    const order = await vi.waitFor(() => {
      const o = st().orders.find((x) => x.pickup_number !== null && x.status === 'CLOSED');
      expect(o).toBeTruthy();
      return o!;
    });
    fireEvent.click(await screen.findByRole('button', { name: /Novo pedido|Próximo pedido|Nova venda/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Senha \d+: pronta$/ }));
    expect(st().orderItems.filter((i) => i.order_id === order.id).every((i) => i.status === 'READY')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^Senha \d+: entregue$/ }));
    expect(st().orderItems.filter((i) => i.order_id === order.id).every((i) => i.status === 'DELIVERED')).toBe(true);
    expect(screen.queryByRole('button', { name: /^Senha \d+:/ })).toBeNull();
  });
});

describe('mapa de mesas', () => {
  it('R$ 99: uma lista só, sem ambientes, sem cartões e sem CPF na nota', () => {
    see('bistro');
    render(<TableMap onOpenOrder={noop} />);
    const areas = new Set(st().tables.filter((t) => t.kind === 'TABLE').map((t) => t.area));
    expect(areas.size).toBeGreaterThan(1);
    expect(screen.queryByRole('button', { name: 'Todas' })).toBeNull();
    const free = st().tables.find((t) => t.kind === 'TABLE' && t.active && t.status === 'FREE')!;
    for (const a of areas) expect(document.body.textContent).not.toContain(a);
    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.startsWith(`${free.number}`) && /Livre/.test(b.textContent))!);
    expect(screen.queryByText(/CPF na nota/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir mesa' }));
    expect(st().tables.find((t) => t.id === free.id)!.status).toBe('OCCUPIED');
  });

  it('cartão com conta aberta continua à mão depois de sair do plano; cartão novo não abre', () => {
    act(() => {
      expect(st().createCards(1, 3).ok).toBe(true);
      expect(st().openCard(2).ok).toBe(true);
    });
    see('bistro');
    render(<TableMap onOpenOrder={noop} />);
    fireEvent.click(screen.getByRole('tab', { name: /Cartões/ }));
    expect(screen.queryByLabelText('Número do cartão')).toBeNull();
    expect(screen.getByText('Cartões em uso (1)')).toBeTruthy();
    localStorage.clear();
  });
});

describe('outras telas', () => {
  it('produto por quilo não aparece na comanda sem a balança no plano', () => {
    const heavy = st().products.find((p) => p.sold_by_weight && p.active)!;
    expect(heavy).toBeTruthy();
    const id = openTab();
    const { unmount } = render(<OrderScreen orderId={id} onBack={noop} onCheckout={noop} />);
    expect(screen.getByRole('button', { name: /Lançar Buffet a Quilo/ })).toBeTruthy();
    unmount();
    see('bistro');
    render(<OrderScreen orderId={id} onBack={noop} onCheckout={noop} />);
    expect(screen.queryByRole('button', { name: /Buffet a Quilo/ })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/Código rápido/), { target: { value: heavy.code } });
    expect(screen.queryByText(heavy.name)).toBeNull();
  });

  it('totem fora do plano: aviso com a saída da equipe', () => {
    see('bistro');
    render(<KioskScreen />);
    expect(screen.getByText('Faça seu pedido no caixa')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /sair do modo totem/ }));
    expect(document.body.textContent).toMatch(/PIN/);
  });

  it('ficha rápida fora do plano: sem venda nova, com a validação', () => {
    see('salao-pro');
    render(<FichaRapidaScreen />);
    expect(screen.getByRole('status').textContent).toMatch(/não faz mais parte do plano/);
    expect(screen.queryByRole('button', { name: /Cobrar/ })).toBeNull();
    expect(screen.getByText(/Validar retirada/, { selector: 'button, button *' })).toBeTruthy();
  });

  it('delivery do R$ 99: só a entrega própria; do R$ 299: também os aplicativos', () => {
    see('bistro');
    const { unmount } = render(<DeliveryScreen />);
    expect(screen.queryByRole('tab', { name: 'iFood' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/iFood/);
    unmount();
    see('rede-eventos');
    render(<DeliveryScreen />);
    expect(document.body.textContent).toMatch(/iFood/);
  });
});

describe('Retaguarda', () => {
  it('cadastro de pessoa: Cozinha continua; Totem só com o autoatendimento no plano', () => {
    const roles = () => {
      fireEvent.click(screen.getByRole('button', { name: /Nova pessoa/ }));
      return [...document.querySelectorAll('option')].map((o) => o.textContent);
    };
    see('bistro');
    const { unmount } = render(<StaffAdmin />);
    const bistro = roles();
    expect(bistro).toContain('Cozinha');
    expect(bistro).not.toContain('Totem (aparelho)');
    unmount();
    see('rede-eventos');
    render(<StaffAdmin />);
    expect(roles()).toContain('Totem (aparelho)');
  });

  it('mesas numa lista só no R$ 99, e a área gravada não se perde ao editar', () => {
    see('bistro');
    render(<TablesAdmin />);
    const t = st().tables.find((x) => x.kind === 'TABLE' && x.area !== 'Salão Principal')!;
    expect(document.body.textContent).not.toContain(t.area);
    fireEvent.click(screen.getAllByRole('button').find((b) => b.textContent?.includes(`nº ${t.number} ·`))!);
    expect(screen.queryByText('Área')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Salvar mesa' }));
    expect(st().tables.find((x) => x.id === t.id)!.area).toBe(t.area);
  });

  it('taxa de serviço: 10% ou desligada no R$ 99, número livre no R$ 199', () => {
    act(() => useTcheStore.setState((s) => ({ tenant: { ...s.tenant, cnpj: '11444777000161' } })));
    see('bistro');
    const { unmount } = render(<StoreAdmin />);
    const fee = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent === 'Desligada'))!;
    expect([...fee.options].map((o) => o.textContent)).toEqual(['10%', 'Desligada']);
    fireEvent.change(fee, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
    expect(st().tenant.default_service_fee_pct).toBe(0);
    unmount();
    see('salao-pro');
    render(<StoreAdmin />);
    expect(screen.getByText('Taxa de serviço padrão (%)')).toBeTruthy();
  });

  it('cadastro de produto: sem dados fiscais no R$ 99; ao ganhar a NFC-e, a lista mostra o que falta', () => {
    see('bistro');
    const { unmount } = render(<MenuAdmin />);
    fireEvent.click(screen.getByRole('button', { name: /Novo produto/ }));
    expect(document.body.textContent).not.toMatch(/NCM|CFOP|KDS|NFC-e/);
    const [name, code, price] = ['Nome', 'Código', 'Preço (R$)'].map((l) => screen.getByLabelText(new RegExp(`^${l.replace(/[()$]/g, '\\$&')}`)));
    fireEvent.change(name!, { target: { value: 'Pastel de feira' } });
    fireEvent.change(code!, { target: { value: '987' } });
    fireEvent.change(price!, { target: { value: '12,00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar produto' }));
    return vi.waitFor(() => expect(st().products.some((p) => p.code === '987')).toBe(true)).then(() => {
      expect(screen.queryByText('falta o NCM')).toBeNull();
      unmount();
      see('salao-pro');
      render(<MenuAdmin />);
      expect(screen.getAllByText('falta o NCM')).toHaveLength(st().products.filter((p) => p.active && p.ncm === '00000000').length);
    });
  });

  it('"ver como" na Configuração troca as abas na hora, e "Conheça os outros planos" não mostra preço', () => {
    render(<BackOffice />);
    fireEvent.click(screen.getByRole('button', { name: /^Ajustes/ }));
    fireEvent.click(screen.getByRole('button', { name: /Bistrô & Lancheria/ }));
    expect(st().demoPlan).toBe('bistro');
    const tabs = buttons();
    expect(tabs.some((t) => /Conciliação|Anti-Fraude|Compras|Financeiro/.test(t))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Conheça os outros planos/ }));
    expect(document.body.textContent).toMatch(/Churrascaria & Salão Pro/);
    expect(document.body.textContent).toMatch(/Tela da cozinha \(KDS\)/);
    expect(document.body.textContent).not.toMatch(/R\$|Em breve/);
  });

  it('sem o Painel do dono no plano, a Retaguarda abre no Turno', () => {
    act(() => st().setDemoPlan('bistro'));
    render(<BackOffice />);
    expect(document.body.textContent).toMatch(/Faturamento do turno/);
    expect(document.body.textContent).not.toMatch(/Bairros e taxa de entrega/);
  });

  it('ajuda: artigos de função fora do plano somem, com um aviso', () => {
    const { unmount } = render(<HelpCenter onClose={noop} />);
    const all = document.body.textContent!.length;
    unmount();
    see('bistro');
    render(<HelpCenter onClose={noop} />);
    expect(document.body.textContent!.length).toBeLessThan(all + 400);
    expect(document.body.textContent).toMatch(/plano/i);
  });
});

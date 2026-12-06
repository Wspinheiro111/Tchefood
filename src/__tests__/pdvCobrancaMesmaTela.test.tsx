// @vitest-environment jsdom
/** Cobrança na mesma tela do PDV: a conta vira o pagamento e o cardápio fica parado; a regra de cobrança não muda. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { PickupCounterScreen } from '../screens/PickupCounterScreen';
import type { Product } from '../types';

const st = () => useTcheStore.getState();
const links = () => (st().productModifierGroups ?? []) as { product_id: string }[];
const simple = (n: number) => st().products.filter((x) => x.active !== false && x.available && !x.sold_by_weight && !x.requires_meat_doneness && !x.allows_half_and_half && !links().some((l) => l.product_id === x.id)).slice(0, n);
const line = (p: Product) => ({ product_id: p.id, quantity: 1, modifiers: [], meat_doneness: null, half_product_ids: [], quick_tags: [], free_notes: '' });
const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);
const pickupOrders = () => st().orders.filter((o) => o.pickup_number !== null);

beforeEach(() => {
  st().resetDemo();
  expect(st().login('1111').ok).toBe(true);
  act(() => useTcheStore.setState({ cloud: null } as never));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Lança um produto pela busca e aperta Cobrar. */
function lancarECobrar(p: Product) {
  const busca = screen.getByRole('combobox', { name: 'Buscar produto' });
  fireEvent.change(busca, { target: { value: p.code } });
  fireEvent.keyDown(busca, { key: 'Enter' });
  fireEvent.click(within(screen.getByRole('complementary', { name: 'Conta' })).getByRole('button', { name: /Cobrar e gerar senha/ }));
}

describe('cobrança na mesma tela', () => {
  it('ao cobrar, o cardápio continua na tela e a conta vira a cobrança da senha criada', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    expect(pickupOrders()).toHaveLength(1);
    const cobranca = screen.getByRole('complementary', { name: 'Cobrança' });
    expect(within(cobranca).getByText('Senha')).toBeTruthy();
    expect(within(cobranca).getByRole('button', { name: /^Cobrar R\$/ })).toBeTruthy();
    expect(screen.queryByRole('complementary', { name: 'Conta' })).toBeNull();
    // cardápio ainda montado, mas parado
    expect(screen.getByLabelText('Buscar produto')).toBeTruthy();
    expect((screen.getByLabelText('Buscar produto') as HTMLInputElement).disabled).toBe(true);
  });

  it('em cobrança, F9 e Alt+1 não mexem no lançamento: ao voltar a conta está vazia e o modo é o mesmo', () => {
    const [a, b] = simple(2) as [Product, Product];
    // histórico pago: b é o mais vendido, então Alt+1 lançaria b se o atalho do lançamento estivesse ativo
    const base = st().orderItems[0]!;
    const hist = { ...st().orders[0]!, id: 'ord-hist', status: 'CLOSED' as const };
    const itens = [{ ...base, id: 'h1', order_id: hist.id, product_id: b.id, quantity: 9, status: 'DELIVERED' as const, is_paid: true, created_at: new Date().toISOString() }];
    act(() => useTcheStore.setState({ orders: [hist], orderItems: itens } as never));
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    const antes = st().orders.length;
    key({ key: 'F9' });
    key({ key: '1', code: 'Digit1', altKey: true });
    expect(st().orders).toHaveLength(antes);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Cobrança' })).getByRole('button', { name: /Voltar \(fica pendente\)/ }));
    const conta = within(screen.getByRole('complementary', { name: 'Conta' }));
    expect(conta.getByText('vazia')).toBeTruthy();
    expect(conta.getByRole('button', { name: /Para levar/ }).className).toContain('bg-brasa');
  });

  it('F7 escolhe dinheiro, F2 cobra exatamente uma vez a senha certa: pago, saldo zero, pedido encerrado', async () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    const ordem = pickupOrders()[0]!;
    const total = ordem.remaining_balance;
    expect(total).toBeGreaterThan(0);
    key({ key: 'F7' });
    fireEvent.change(screen.getByPlaceholderText('Valor recebido (para troco)'), { target: { value: String(Math.ceil(total)) } });
    await act(async () => { key({ key: 'F2' }); });
    const depois = st().orders.find((o) => o.id === ordem.id)!;
    expect(depois.status).toBe('CLOSED');
    expect(depois.remaining_balance).toBe(0);
    const pagos = st().payments.filter((x) => x.order_id === ordem.id);
    expect(pagos).toHaveLength(1);
    expect(pagos[0]!.amount).toBe(total);
    expect(pagos[0]!.method).toBe('CASH');
    expect(pickupOrders()).toHaveLength(1);
  });

  it('cobrando uma senha da fila com o carrinho cheio: F2 cobra a da fila, não cria outro pedido e o carrinho continua', async () => {
    const [a, b] = simple(2) as [Product, Product];
    const fila = st().createPickupOrder({ lines: [line(b)], fulfillment: 'TAKEOUT', customerName: 'Beto' });
    if (!fila.ok) throw new Error(fila.error);
    render(<PickupCounterScreen />);
    const busca = screen.getByRole('combobox', { name: 'Buscar produto' });
    fireEvent.change(busca, { target: { value: a.code } });
    fireEvent.keyDown(busca, { key: 'Enter' });
    expect(within(screen.getByRole('complementary', { name: 'Conta' })).getByText('1 item')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button').find((x) => x.textContent?.includes('Beto'))!);
    expect(screen.getByRole('complementary', { name: 'Cobrança' })).toBeTruthy();
    const total = fila.data.remaining_balance;
    key({ key: 'F7' });
    fireEvent.change(screen.getByPlaceholderText('Valor recebido (para troco)'), { target: { value: String(Math.ceil(total)) } });
    await act(async () => { key({ key: 'F2' }); });
    expect(st().orders.find((o) => o.id === fila.data.id)!.status).toBe('CLOSED');
    expect(pickupOrders()).toHaveLength(1);
    expect(st().payments.filter((x) => x.order_id === fila.data.id)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Novo pedido' }));
    expect(within(screen.getByRole('complementary', { name: 'Conta' })).getByText('1 item')).toBeTruthy();
  });

  it('cardápio parado em cobrança: inert, aria-hidden e busca desligada; ao sair tudo volta', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    const menu = () => screen.getByLabelText('Buscar produto', { selector: 'input' }).closest('[aria-hidden], .min-w-0') as HTMLElement;
    lancarECobrar(a);
    const bloco = menu().closest('div.min-w-0') as HTMLElement;
    expect(bloco.hasAttribute('inert')).toBe(true);
    expect(bloco.getAttribute('aria-hidden')).toBe('true');
    expect((screen.getByLabelText('Buscar produto') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Cobrança' })).getByRole('button', { name: /Voltar \(fica pendente\)/ }));
    const livre = screen.getByLabelText('Buscar produto').closest('div.min-w-0') as HTMLElement;
    expect(livre.hasAttribute('inert')).toBe(false);
    expect(livre.hasAttribute('aria-hidden')).toBe(false);
    expect((screen.getByLabelText('Buscar produto') as HTMLInputElement).disabled).toBe(false);
  });

  it('cobrança sobe para o topo em tela estreita (order-first) e fica ao lado só em tela larga', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    const cls = screen.getByRole('complementary', { name: 'Cobrança' }).className;
    expect(cls).toContain('order-first');
    expect(cls).toContain('lg:order-none');
    // a rolagem automática para a cobrança não pode parar embaixo do cabeçalho fixo do app (altura medida em --equipe-topo)
    expect(cls).toContain('scroll-mt-[calc(var(--equipe-topo,56px)+8px)]');
  });

  it('próximo atendimento começa do zero: entrega preenchida, trocada para retirada e paga não volta com os dados', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    const conta = () => within(screen.getByRole('complementary', { name: 'Conta' }));
    fireEvent.click(conta().getByRole('button', { name: /Entrega/ }));
    fireEvent.change(conta().getByLabelText('Telefone do cliente'), { target: { value: '55999990000' } });
    fireEvent.change(conta().getByLabelText('Endereço'), { target: { value: 'Rua A, 10' } });
    fireEvent.change(conta().getByLabelText('Referência'), { target: { value: 'Perto da praça' } });
    fireEvent.click(conta().getByRole('button', { name: /Comer aqui/ }));
    lancarECobrar(a);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Cobrança' })).getByRole('button', { name: /Voltar \(fica pendente\)/ }));
    // voltou: modo e nome zerados, e os dados de entrega do cliente anterior não reaparecem
    expect(conta().getByRole('button', { name: /Para levar/ }).className).toContain('bg-brasa');
    fireEvent.click(conta().getByRole('button', { name: /Entrega/ }));
    expect((conta().getByLabelText('Telefone do cliente') as HTMLInputElement).value).toBe('');
    expect((conta().getByLabelText('Endereço') as HTMLInputElement).value).toBe('');
    expect((conta().getByLabelText('Referência') as HTMLInputElement).value).toBe('');
  });

  it('senha aguardando na fila não troca a cobrança em andamento', () => {
    const [a, b] = simple(2) as [Product, Product];
    const outra = st().createPickupOrder({ lines: [line(b)], fulfillment: 'TAKEOUT', customerName: 'Beto' });
    expect(outra.ok).toBe(true);
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    const cobranca = screen.getByRole('complementary', { name: 'Cobrança' });
    const numero = cobranca.textContent;
    const botaoFila = screen.getAllByRole('button', { hidden: true }).find((x) => x.textContent?.includes('Beto'));
    expect(botaoFila).toBeTruthy();
    fireEvent.click(botaoFila!);
    expect(screen.getByRole('complementary', { name: 'Cobrança' }).textContent).toBe(numero);
  });

  it('"Voltar (fica pendente)" devolve a conta nova e o cardápio, com a senha ainda aguardando pagamento', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Cobrança' })).getByRole('button', { name: /Voltar \(fica pendente\)/ }));
    expect(screen.getByRole('complementary', { name: 'Conta' })).toBeTruthy();
    expect((screen.getByLabelText('Buscar produto') as HTMLInputElement).disabled).toBe(false);
    expect(pickupOrders()[0]!.status).toBe('PAYING');
  });
});

/** O jsdom não aplica `inert`; este espião faz o que o navegador faz: foco dentro de área inerte não pega. */
function emularInertNoFoco() {
  const original = HTMLElement.prototype.focus;
  const chamadas: { el: Element; inertNaHora: boolean }[] = [];
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, ...args: Parameters<HTMLElement['focus']>) {
    const inertNaHora = this.closest('[inert]') !== null;
    chamadas.push({ el: this, inertNaHora });
    if (inertNaHora) return;
    original.apply(this, args);
  });
  return chamadas;
}

describe('foco da busca ao sair da cobrança', () => {
  const busca = () => screen.getByLabelText('Buscar produto') as HTMLInputElement;
  const sair = {
    'Voltar (fica pendente)': () => fireEvent.click(within(screen.getByRole('complementary', { name: 'Cobrança' })).getByRole('button', { name: /Voltar \(fica pendente\)/ })),
    'Esc': () => key({ key: 'Escape' }),
  } as const;
  for (const [nome, fn] of Object.entries(sair)) {
    it(`depois de ${nome} a busca recebe o foco (leitor de código de barras segue valendo)`, () => {
      const chamadas = emularInertNoFoco();
      const [a] = simple(1) as [Product];
      render(<PickupCounterScreen />);
      lancarECobrar(a);
      chamadas.length = 0;
      (document.activeElement as HTMLElement | null)?.blur();
      fn();
      expect(chamadas.some((c) => c.el === busca() && c.inertNaHora)).toBe(false);
      // e o foco foi pedido de fato, com a área já destravada
      expect(chamadas.some((c) => c.el === busca() && !c.inertNaHora)).toBe(true);
      expect(document.activeElement).toBe(busca());
    });
  }

  it('depois de pagar e apertar "Novo pedido" a busca recebe o foco', async () => {
    const chamadas = emularInertNoFoco();
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    lancarECobrar(a);
    const total = pickupOrders()[0]!.remaining_balance;
    key({ key: 'F7' });
    fireEvent.change(screen.getByPlaceholderText('Valor recebido (para troco)'), { target: { value: String(Math.ceil(total)) } });
    await act(async () => { key({ key: 'F2' }); });
    chamadas.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Novo pedido' }));
    expect(chamadas.some((c) => c.el === busca() && c.inertNaHora)).toBe(false);
      // e o foco foi pedido de fato, com a área já destravada
      expect(chamadas.some((c) => c.el === busca() && !c.inertNaHora)).toBe(true);
    expect(document.activeElement).toBe(busca());
    // e o código lido logo em seguida cai na busca
    fireEvent.change(busca(), { target: { value: a.code } });
    expect(busca().value).toBe(a.code);
  });

  it('durante a cobrança o foco não volta para a busca', () => {
    const [a] = simple(1) as [Product];
    render(<PickupCounterScreen />);
    const chamadas = emularInertNoFoco();
    lancarECobrar(a);
    key({ key: 'F1' });
    expect(chamadas.some((c) => c.el === busca())).toBe(false);
  });
});

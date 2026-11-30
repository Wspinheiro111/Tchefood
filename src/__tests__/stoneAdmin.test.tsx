// @vitest-environment jsdom
/** Cadastro da maquininha Stone pela nuvem (aba "Stone nuvem" da Retaguarda). Só cadastro, nada de cobrança. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTcheStore } from '../store/useTcheStore';
import { StoneAdmin } from '../screens/admin/StoneAdmin';

const st = () => useTcheStore.getState();
const CLOUD = { url: 'https://x.supabase.co', anon_key: 'anon', email: 'a@b', access_token: 'jwt', refresh_token: 'r', expires_at: 9_999_999_999 };
// A demonstração já traz duas Stone simuladas (STONE-01/02): os testes olham só as cadastradas aqui.
const stones = () => st().terminals.filter((t) => t.acquirer === 'STONE' && !/^STONE-0\d$/.test(t.serial_number));
const events = () => st().outbox.filter((e) => e.table === 'pos_terminals');
function withCloud() {
  act(() => {
    useTcheStore.setState({ cloud: { ...CLOUD, tenant_id: st().tenant.id } } as never);
  });
}

beforeEach(() => {
  st().resetDemo();
  useTcheStore.setState({ outbox: [] } as never);
});
afterEach(() => cleanup());

describe('saveStoneTerminal', () => {
  it('cadastra com a série em maiúsculas e sobe INSERT para a nuvem', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const r = st().saveStoneTerminal({ name: ' Stone Caixa ', serial_number: ' abc12345 ', active: true });
    expect(r.ok).toBe(true);
    expect(stones()).toEqual([expect.objectContaining({ name: 'Stone Caixa', serial_number: 'ABC12345', acquirer: 'STONE', mode: 'TEF_POS_WIRELESS', online: true, tenant_id: st().tenant.id })]);
    expect(events().map((e) => e.op)).toEqual(['INSERT']);
  });

  it('exige nuvem, permissão, série válida e série nova (sem diferenciar maiúsculas)', () => {
    expect(st().login('8888').ok).toBe(true);
    expect(st().saveStoneTerminal({ name: 'S', serial_number: 'ABC12345', active: false }).ok).toBe(false);
    withCloud();
    expect(st().saveStoneTerminal({ name: '', serial_number: 'ABC12345', active: false }).ok).toBe(false);
    expect(st().saveStoneTerminal({ name: 'S', serial_number: 'a b', active: false }).ok).toBe(false);
    expect(st().saveStoneTerminal({ name: 'S', serial_number: 'ABC12345', active: false }).ok).toBe(true);
    const dup = st().saveStoneTerminal({ name: 'Outra', serial_number: 'abc12345', active: false });
    expect(dup.ok).toBe(false);
    expect(stones()).toHaveLength(1);
  });

  it('a série não muda; nome e ativação sobem só os campos mudados; sem mudança não sobe evento', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const created = st().saveStoneTerminal({ name: 'Stone', serial_number: 'ABC12345', active: false });
    if (!created.ok) throw new Error('falhou');
    useTcheStore.setState({ outbox: [] } as never);
    expect(st().saveStoneTerminal({ id: created.data.id, name: 'Stone', serial_number: 'OUTRA999', active: false }).ok).toBe(false);
    expect(st().saveStoneTerminal({ id: created.data.id, name: 'Stone', serial_number: 'abc12345', active: false }).ok).toBe(true);
    expect(events()).toHaveLength(0);
    expect(st().saveStoneTerminal({ id: created.data.id, name: 'Stone', serial_number: 'ABC12345', active: true }).ok).toBe(true);
    expect(events().map((e) => (e as { terminal_edit_fields?: string[] }).terminal_edit_fields)).toEqual([['online']]);
  });

  it('não mexe numa Point (acquirer MERCADO_PAGO) nem a Point mexe numa Stone', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const point = st().savePointTerminal({ name: 'Point', serial_number: 'NEWLAND_N950__X1', active: false });
    if (!point.ok) throw new Error('falhou');
    expect(st().saveStoneTerminal({ id: point.data.id, name: 'x', serial_number: 'NEWLAND_N950__X1', active: false }).ok).toBe(false);
    const stone = st().saveStoneTerminal({ name: 'Stone', serial_number: 'ABC12345', active: false });
    if (!stone.ok) throw new Error('falhou');
    expect(st().savePointTerminal({ id: stone.data.id, name: 'x', serial_number: 'ABC12345', active: false }).ok).toBe(false);
  });
});

describe('tela Stone nuvem', () => {
  it('sem nuvem explica e não mostra o cadastro', () => {
    expect(st().login('8888').ok).toBe(true);
    render(<StoneAdmin />);
    expect(screen.getByText(/cobra pelo servidor/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cadastrar maquininha' })).toBeNull();
  });

  it('cadastra desativada, ativa e desativa pela lista', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    render(<StoneAdmin />);
    expect(screen.queryByTestId('stone-ABC12345')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/1234567890/), { target: { value: 'abc12345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar maquininha' }));
    const row = () => screen.getByTestId('stone-ABC12345');
    expect(within(row()).getByText('Desativada')).toBeTruthy();
    expect(stones()[0]!.online).toBe(false);
    fireEvent.click(within(row()).getByRole('switch', { name: /Ativa no caixa/ }));
    expect(stones()[0]!.online).toBe(true);
    fireEvent.click(within(row()).getByRole('switch', { name: /Ativa no caixa/ }));
    expect(stones()[0]!.online).toBe(false);
  });

  it('cadastro com série inválida mostra o erro e não cria', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    render(<StoneAdmin />);
    fireEvent.change(screen.getByPlaceholderText(/1234567890/), { target: { value: 'a b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar maquininha' }));
    expect(screen.getByText(/Número de série inválido/)).toBeTruthy();
    expect(stones()).toHaveLength(0);
  });
});

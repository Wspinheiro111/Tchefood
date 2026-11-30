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
  it('cadastra (desativada) com a série em maiúsculas e sobe INSERT para a nuvem', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const r = st().saveStoneTerminal({ name: ' Stone Caixa ', serial_number: ' abc12345 ', active: false });
    expect(r.ok).toBe(true);
    expect(stones()).toEqual([expect.objectContaining({ name: 'Stone Caixa', serial_number: 'ABC12345', acquirer: 'STONE', mode: 'TEF_POS_WIRELESS', online: false, tenant_id: st().tenant.id })]);
    expect(events().map((e) => e.op)).toEqual(['INSERT']);
  });

  it('exige nuvem, série válida e série nova (sem diferenciar maiúsculas)', () => {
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
    expect(st().saveStoneTerminal({ id: created.data.id, name: 'Stone 2', serial_number: 'ABC12345', active: false }).ok).toBe(true);
    expect(events().map((e) => (e as { terminal_edit_fields?: string[] }).terminal_edit_fields)).toEqual([['name']]);
  });

  it('Codex P1: enquanto o driver da nuvem não existe, NENHUMA Stone pode ser ativada (cairia no simulador); desativar sempre pode', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    // Cadastrar já ativa: recusado e nada é criado.
    const r = st().saveStoneTerminal({ name: 'Stone', serial_number: 'ABC12345', active: true });
    expect(r.ok).toBe(false);
    expect(stones()).toHaveLength(0);
    // Religar uma desativada: recusado.
    const created = st().saveStoneTerminal({ name: 'Stone', serial_number: 'ABC12345', active: false });
    if (!created.ok) throw new Error('falhou');
    expect(st().saveStoneTerminal({ id: created.data.id, name: 'Stone', serial_number: 'ABC12345', active: true }).ok).toBe(false);
    expect(stones()[0]!.online).toBe(false);
    // Desativar uma ativa (a demonstração traz STONE-01 ligada) continua permitido e sobe só `online`.
    const demo = st().terminals.find((t) => t.serial_number === 'STONE-01')!;
    useTcheStore.setState({ outbox: [] } as never);
    expect(st().saveStoneTerminal({ id: demo.id, name: demo.name, serial_number: demo.serial_number, active: false }).ok).toBe(true);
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

describe('permissão STORE_SETTINGS no store (sem depender da tela)', () => {
  it('quem não tem Loja (caixa 5555) não cadastra, não renomeia e não desativa: nada muda e nada vai para a outbox', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const created = st().saveStoneTerminal({ name: 'Stone', serial_number: 'ABC12345', active: false });
    if (!created.ok) throw new Error('falhou');
    const demo = st().terminals.find((t) => t.serial_number === 'STONE-01')!;
    st().logout();
    expect(st().login('5555').ok).toBe(true);
    useTcheStore.setState({ outbox: [] } as never);
    const before = JSON.stringify(st().terminals);
    expect(st().saveStoneTerminal({ name: 'Outra', serial_number: 'ZZZ99999', active: false }).ok).toBe(false);
    expect(st().saveStoneTerminal({ id: created.data.id, name: 'Renomeada', serial_number: 'ABC12345', active: false }).ok).toBe(false);
    expect(st().saveStoneTerminal({ id: demo.id, name: demo.name, serial_number: demo.serial_number, active: false }).ok).toBe(false);
    expect(JSON.stringify(st().terminals)).toBe(before);
    expect(events()).toHaveLength(0);
  });
});

describe('tela Stone nuvem', () => {
  it('sem nuvem explica e não mostra o cadastro', () => {
    expect(st().login('8888').ok).toBe(true);
    render(<StoneAdmin />);
    expect(screen.getByText(/cobra pelo servidor/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cadastrar maquininha' })).toBeNull();
  });

  it('cadastra desativada e o botão de ativar fica travado com o aviso (driver da nuvem ainda não ligado)', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    render(<StoneAdmin />);
    expect(screen.getByRole('note').textContent).toMatch(/ainda não está ligada/);
    expect(screen.queryByTestId('stone-ABC12345')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/1234567890/), { target: { value: 'abc12345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar maquininha' }));
    const row = screen.getByTestId('stone-ABC12345');
    expect(within(row).getByText('Desativada')).toBeTruthy();
    const toggle = within(row).getByRole('switch', { name: /Ativa no caixa/ }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(stones()[0]!.online).toBe(false);
  });

  it('P2-01: o campo do nome acompanha uma atualização vinda de outro aparelho, sem habilitar Salvar nem gerar evento', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const r = st().saveStoneTerminal({ name: 'Stone Caixa', serial_number: 'ABC12345', active: false });
    if (!r.ok) throw new Error('falhou');
    render(<StoneAdmin />);
    const row = () => screen.getByTestId('stone-ABC12345');
    const input = () => within(row()).getByDisplayValue(/Stone/) as HTMLInputElement;
    expect(input().value).toBe('Stone Caixa');
    useTcheStore.setState({ outbox: [] } as never);
    // Outro aparelho renomeou (chega pela sincronização: sem evento local).
    act(() => useTcheStore.setState((s) => ({ terminals: s.terminals.map((t) => (t.id === r.data.id ? { ...t, name: 'Stone Balcão' } : t)) })));
    expect(input().value).toBe('Stone Balcão');
    expect((within(row()).getByRole('button', { name: 'Salvar nome' }) as HTMLButtonElement).disabled).toBe(true);
    expect(events()).toHaveLength(0);
  });

  it('P2-01: atualização concorrente NÃO apaga a edição em andamento e avisa o conflito; salvar é explícito', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const r = st().saveStoneTerminal({ name: 'Stone Caixa', serial_number: 'ABC12345', active: false });
    if (!r.ok) throw new Error('falhou');
    render(<StoneAdmin />);
    const row = () => screen.getByTestId('stone-ABC12345');
    fireEvent.change(within(row()).getByDisplayValue('Stone Caixa'), { target: { value: 'Minha edição' } });
    act(() => useTcheStore.setState((s) => ({ terminals: s.terminals.map((t) => (t.id === r.data.id ? { ...t, name: 'Stone Balcão' } : t)) })));
    expect((within(row()).getByDisplayValue('Minha edição') as HTMLInputElement).value).toBe('Minha edição');
    expect(screen.getByTestId('stone-name-conflict').textContent).toMatch(/Stone Balcão/);
    useTcheStore.setState({ outbox: [] } as never);
    fireEvent.click(within(row()).getByRole('button', { name: 'Salvar nome' }));
    expect(stones()[0]!.name).toBe('Minha edição');
    expect(events().map((e) => (e as { terminal_edit_fields?: string[] }).terminal_edit_fields)).toEqual([['name']]);
  });

  it('P2-03: desativar com o nome em edição preserva o texto digitado; sobe só `online`, e salvar depois sobe só `name`', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const demo = st().terminals.find((t) => t.serial_number === 'STONE-01')!;
    expect(demo.online).toBe(true);
    render(<StoneAdmin />);
    const row = () => screen.getByTestId('stone-STONE-01');
    fireEvent.change(within(row()).getByDisplayValue(demo.name), { target: { value: 'Stone Frente' } });
    useTcheStore.setState({ outbox: [] } as never);
    fireEvent.click(within(row()).getByRole('switch', { name: /Ativa no caixa/ }));
    const after = () => st().terminals.find((t) => t.id === demo.id)!;
    expect(after().online).toBe(false);
    expect(after().name).toBe(demo.name);
    expect((within(row()).getByDisplayValue('Stone Frente') as HTMLInputElement).value).toBe('Stone Frente');
    expect(events().map((e) => (e as { terminal_edit_fields?: string[] }).terminal_edit_fields)).toEqual([['online']]);
    const saveBtn = within(row()).getByRole('button', { name: 'Salvar nome' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    expect(after().name).toBe('Stone Frente');
    expect(after().online).toBe(false);
    expect(events().map((e) => (e as { terminal_edit_fields?: string[] }).terminal_edit_fields)).toEqual([['online'], ['name']]);
  });

  it('P2-04: edição desfeita não é edição pendente: o campo acompanha a renomeação de outro aparelho, sem aviso, sem Salvar e sem evento', () => {
    withCloud();
    expect(st().login('8888').ok).toBe(true);
    const r = st().saveStoneTerminal({ name: 'Stone Caixa', serial_number: 'ABC12345', active: false });
    if (!r.ok) throw new Error('falhou');
    render(<StoneAdmin />);
    const row = () => screen.getByTestId('stone-ABC12345');
    const input = () => within(row()).getByRole('textbox') as HTMLInputElement;
    const saveBtn = () => within(row()).getByRole('button', { name: 'Salvar nome' }) as HTMLButtonElement;
    fireEvent.change(input(), { target: { value: 'Stone Frente' } });
    expect(saveBtn().disabled).toBe(false);
    // Desfaz (com espaço sobrando: o salvamento também corta).
    fireEvent.change(input(), { target: { value: 'Stone Caixa ' } });
    expect(saveBtn().disabled).toBe(true);
    useTcheStore.setState({ outbox: [] } as never);
    act(() => useTcheStore.setState((s) => ({ terminals: s.terminals.map((t) => (t.id === r.data.id ? { ...t, name: 'Stone Balcão' } : t)) })));
    expect(input().value).toBe('Stone Balcão');
    expect(screen.queryByTestId('stone-name-conflict')).toBeNull();
    expect(saveBtn().disabled).toBe(true);
    expect(events()).toHaveLength(0);
    // E continua dando para editar a partir do nome novo (o espaço no fim não some enquanto se digita).
    fireEvent.change(input(), { target: { value: 'Stone Balcão ' } });
    expect(input().value).toBe('Stone Balcão ');
    fireEvent.change(input(), { target: { value: 'Stone Balcão 2' } });
    expect(saveBtn().disabled).toBe(false);
    expect(screen.queryByTestId('stone-name-conflict')).toBeNull();
  });

  // P2-05 (GPT, rodada 4): a edição que convergiu com o cadastro precisa ENCERRAR de verdade; senão volta depois.
  describe('P2-05: edição que convergiu com o cadastro encerra', () => {
    function setup() {
      withCloud();
      expect(st().login('8888').ok).toBe(true);
      const r = st().saveStoneTerminal({ name: 'Stone A', serial_number: 'ABC12345', active: false });
      if (!r.ok) throw new Error('falhou');
      render(<StoneAdmin />);
      const row = () => screen.getByTestId('stone-ABC12345');
      const input = () => within(row()).getByRole('textbox') as HTMLInputElement;
      const saveBtn = () => within(row()).getByRole('button', { name: 'Salvar nome' }) as HTMLButtonElement;
      const sync = (name: string) => act(() => useTcheStore.setState((s) => ({ terminals: s.terminals.map((t) => (t.id === r.data.id ? { ...t, name } : t)) })));
      useTcheStore.setState({ outbox: [] } as never);
      return { input, saveBtn, sync };
    }

    it('A, digita B, sincroniza B, sincroniza C: o campo mostra C, sem conflito, sem Salvar e sem evento', () => {
      const { input, saveBtn, sync } = setup();
      fireEvent.change(input(), { target: { value: 'Stone B' } });
      expect(saveBtn().disabled).toBe(false);
      sync('Stone B');
      expect(input().value).toBe('Stone B');
      expect(saveBtn().disabled).toBe(true);
      sync('Stone C');
      expect(input().value).toBe('Stone C');
      expect(saveBtn().disabled).toBe(true);
      expect(screen.queryByTestId('stone-name-conflict')).toBeNull();
      expect(events()).toHaveLength(0);
    });

    it('A, digita B, sincroniza B, digita D: a base é B, sem falso conflito; salvar sobe só o nome', () => {
      const { input, saveBtn, sync } = setup();
      fireEvent.change(input(), { target: { value: 'Stone B' } });
      sync('Stone B');
      fireEvent.change(input(), { target: { value: 'Stone D' } });
      expect(saveBtn().disabled).toBe(false);
      expect(screen.queryByTestId('stone-name-conflict')).toBeNull();
      expect(events()).toHaveLength(0);
      fireEvent.click(saveBtn());
      expect(stones()[0]!.name).toBe('Stone D');
      expect(events().map((e) => (e as { terminal_edit_fields?: string[] }).terminal_edit_fields)).toEqual([['name']]);
    });

    it('A, digita B, sincroniza C (conflito genuíno), sincroniza B (convergiu), sincroniza D: o campo mostra D', () => {
      const { input, saveBtn, sync } = setup();
      fireEvent.change(input(), { target: { value: 'Stone B' } });
      sync('Stone C');
      expect(input().value).toBe('Stone B');
      expect(screen.getByTestId('stone-name-conflict').textContent).toMatch(/Stone C/);
      expect(saveBtn().disabled).toBe(false);
      sync('Stone B');
      expect(screen.queryByTestId('stone-name-conflict')).toBeNull();
      expect(saveBtn().disabled).toBe(true);
      sync('Stone D');
      expect(input().value).toBe('Stone D');
      expect(screen.queryByTestId('stone-name-conflict')).toBeNull();
      expect(saveBtn().disabled).toBe(true);
      expect(events()).toHaveLength(0);
    });

    it('edição genuinamente pendente e espaços digitados continuam preservados', () => {
      const { input, saveBtn, sync } = setup();
      // Espaço no fim sobre o nome atual não some enquanto se digita (a edição ainda é a mesma base).
      fireEvent.change(input(), { target: { value: 'Stone A ' } });
      expect(input().value).toBe('Stone A ');
      fireEvent.change(input(), { target: { value: 'Stone A 2' } });
      expect(saveBtn().disabled).toBe(false);
      // Outro aparelho renomeou para outro nome: a edição pendente fica e o conflito aparece.
      sync('Stone Z');
      expect(input().value).toBe('Stone A 2');
      expect(screen.getByTestId('stone-name-conflict').textContent).toMatch(/Stone Z/);
      // Convergir com o texto digitado COM espaço sobrando também encerra (o salvamento corta).
      fireEvent.change(input(), { target: { value: 'Stone Y ' } });
      sync('Stone Y');
      expect(saveBtn().disabled).toBe(true);
      sync('Stone X');
      expect(input().value).toBe('Stone X');
      expect(events()).toHaveLength(0);
    });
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

// @vitest-environment jsdom
/**
 * Revisão do APK de 22/12/2026: o botão Voltar do Android fechava o app em qualquer tela, no meio de uma cobrança e no
 * totem. A casca pergunta à página por window.tchefoodVoltar(): true = a página tratou, false = tela inicial.
 */
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import App from '../App';
import { Sheet, useToast } from '../components/ui';
import { clearLoadFailed, markLoadFailed, StorageUnreadableError } from '../lib/idbStorage';
import { useTerminalBus } from '../lib/payments/drivers';
import { useTcheStore } from '../store/useTcheStore';
import type { UserRole } from '../types';

const st = () => useTcheStore.getState();
const back = () => {
  let handled: boolean | undefined;
  act(() => { handled = window.tchefoodVoltar!(); });
  return handled;
};
const toasts = () => useToast.getState().toasts.map((t) => t.text).join('\n');

function openApp(role?: UserRole) {
  if (role) act(() => { useTcheStore.setState({ currentUserId: st().staff.find((u) => u.role === role)!.id }); });
  render(<App />);
}
const nav = (name: string) => fireEvent.click(screen.getAllByRole('button', { name })[0]!);

beforeEach(() => {
  window.scrollTo = () => undefined;
  HTMLImageElement.prototype.decode = async () => undefined; // o jsdom não tem
  st().resetDemo();
  act(() => { useTcheStore.setState({ hydrated: true }); });
  useTerminalBus.setState({ pending: null, printQueue: [], simulatorOpen: false, chassis: 'STONE' });
  useToast.setState({ toasts: [] });
});
afterEach(cleanup);

const chargeButton = () => screen.queryByRole('button', { name: /^(Enviar para maquininha|Cobrar na SmartPOS|Receber) R\$/ });

/** Mesa 1 com um item na cozinha, já na tela de cobrança, pelo caminho do garçom. */
function openCheckout() {
  act(() => {
    const r = st().openTable(st().tables.find((t) => t.number === 1)!.id, 2, null);
    if (!r.ok) throw new Error(r.error);
    const p = st().products.find((x) => x.code === '101')!;
    const t = st().addToTray({
      order_id: r.data.id, product_id: p.id, half_product_ids: [], quantity: 1, unit_price: p.price, modifiers: [], modifiers_unit_price: 0,
      meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' : null, quick_tags: [], free_notes: '', sector: p.sector,
    });
    if (!t.ok) throw new Error(t.error);
    st().dispatchTray(r.data.id);
  });
  fireEvent.click(screen.getByText('1', { selector: '.text-2xl' }).closest('button')!);
  fireEvent.click(screen.getByRole('button', { name: 'Extrato da mesa' }));
  fireEvent.click(screen.getByRole('button', { name: 'Fechar / Cobrar' }));
  expect(chargeButton()).toBeTruthy();
}

describe('Voltar do Android', () => {
  it('login e tela inicial: quem decide é o app Android', () => {
    openApp();
    expect(back()).toBe(false);
    cleanup();
    openApp('WAITER');
    expect(back()).toBe(false);
  });

  it('cozinha: a tela inicial é o KDS', () => {
    openApp('KITCHEN');
    expect(back()).toBe(false);
    nav('Chopp');
    expect(back()).toBe(true);
    expect(back()).toBe(false);
  });

  it('ajuda aberta: fecha a ajuda e fica na mesma tela', () => {
    openApp('MANAGER');
    nav('Caixa');
    fireEvent.click(screen.getByRole('button', { name: 'Central de ajuda' }));
    expect(back()).toBe(true); // fecha a ajuda
    expect(back()).toBe(true); // Caixa -> Mesas
    expect(back()).toBe(false);
  });

  it('cobrança -> comanda -> mapa, uma tela por toque', () => {
    openApp('MANAGER');
    openCheckout();
    expect(back()).toBe(true);
    expect(chargeButton()).toBeNull();
    expect(screen.getByRole('button', { name: 'Extrato da mesa' })).toBeTruthy(); // comanda
    expect(back()).toBe(true);
    expect(screen.queryByRole('button', { name: 'Extrato da mesa' })).toBeNull(); // mapa
    expect(back()).toBe(false);
  });

  it('cobrança em andamento: não troca de tela, e volta ao normal quando ela termina', async () => {
    openApp('MANAGER');
    openCheckout();
    await act(async () => { fireEvent.click(chargeButton()!); });
    expect(useTerminalBus.getState().pending).not.toBeNull();
    // Com a maquininha simulada por cima, o toque não a fecha (fechar seria cancelar a cobrança).
    expect(back()).toBe(true);
    expect(useTerminalBus.getState().pending).not.toBeNull();
    // Numa maquininha de verdade não há essa janela: quem segura é a tela de cobrança.
    act(() => useTerminalBus.setState({ simulatorOpen: false }));
    expect(back()).toBe(true);
    expect(toasts()).toContain('Cobrança em andamento');
    expect(screen.queryByRole('button', { name: 'Extrato da mesa' })).toBeNull(); // continua na cobrança
    await act(async () => { useTerminalBus.getState().closeSimulator(); });
    await waitFor(() => { expect(back()).toBe(true); expect(screen.getByRole('button', { name: 'Extrato da mesa' })).toBeTruthy(); });
  });

  it('PDV e Ficha Rápida: cobrança volta para a lista com a conta pendente', async () => {
    for (const [tela, criar] of [['PDV / Caixa', 'createPickupOrder'], ['Ficha Rápida', 'createCounterSale']] as const) {
      openApp('MANAGER');
      const p = st().products.find((x) => x.code === '101')!;
      const line = { product_id: p.id, quantity: 1, modifiers: [], meat_doneness: p.requires_meat_doneness ? 'Ao Ponto' as const : null, half_product_ids: [], quick_tags: [], free_notes: '' };
      let id = '';
      act(() => {
        const r = criar === 'createPickupOrder' ? st().createPickupOrder({ lines: [line], fulfillment: 'TAKEOUT', customerName: 'Ana' }) : st().createCounterSale([line]);
        if (!r.ok) throw new Error(r.error);
        id = r.data.id;
      });
      nav(tela);
      fireEvent.click(screen.getByText(/aguardando pagamento$/).parentElement!.querySelector('button:last-of-type')!);
      const cobranca = () => screen.queryByRole('button', { name: 'Voltar (fica pendente)' });
      expect(cobranca(), tela).toBeTruthy();
      expect(back()).toBe(true);
      expect(cobranca(), tela).toBeNull();
      expect(st().orders.find((o) => o.id === id)!.status).toBe('PAYING');
      expect(back()).toBe(true); // mapa
      expect(back()).toBe(false);
      cleanup();
    }
  });

  it('janela aberta fecha antes de qualquer tela, a de cima primeiro', () => {
    openApp('MANAGER');
    const closed: string[] = [];
    const view = render(<Sheet open onClose={() => closed.push('baixo')} title="Baixo">x</Sheet>);
    const top = render(<Sheet open onClose={() => closed.push('cima')} title="Cima">x</Sheet>);
    expect(back()).toBe(true);
    top.unmount();
    expect(back()).toBe(true);
    view.rerender(<Sheet open={false} onClose={() => closed.push('baixo')} title="Baixo">x</Sheet>);
    expect(closed).toEqual(['cima', 'baixo']);
    expect(back()).toBe(false);
  });

  it('dados do aparelho que não abriram: o Voltar desfaz a confirmação de começar do zero e nada atrás dela reage', () => {
    openApp('MANAGER');
    nav('Caixa');
    act(() => { markLoadFailed('teste-voltar', new StorageUnreadableError('missing', 'vazio')); });
    try {
      expect(back()).toBe(false); // a tela cheia não fecha, e o Caixa atrás dela não volta ao mapa
      fireEvent.click(screen.getByRole('button', { name: 'Começar de novo neste aparelho' }));
      expect(screen.getByRole('button', { name: 'Começar sem os dados antigos' })).toBeTruthy();
      expect(back()).toBe(true);
      expect(screen.queryByRole('button', { name: 'Começar sem os dados antigos' })).toBeNull();
      expect(screen.getByRole('alertdialog')).toBeTruthy();
      expect(back()).toBe(false);
    } finally {
      act(() => { clearLoadFailed('teste-voltar'); });
    }
    expect(back()).toBe(true); // liberada, o Caixa volta ao mapa
    expect(back()).toBe(false);
  });

  it('totem: o Voltar nunca sai do app', () => {
    openApp('KIOSK');
    expect(back()).toBe(true);
    expect(back()).toBe(true);
  });
});

describe('o lado Android chama o mesmo nome', () => {
  const activity = readFileSync('android/app/src/main/java/food/tche/smartpos/MainActivity.java', 'utf8');

  it('MainActivity usa window.tchefoodVoltar', () => {
    expect(activity).toContain('window.tchefoodVoltar()===true');
  });

  // A regra dos dois toques é testada em BackPressTest.java; aqui, que a tela avisa a regra quando algo acontece no meio.
  it('tocar na tela, digitar ou voltar de outro app recomeça a conta para sair', () => {
    const body = (name: string) => activity.match(new RegExp(`(?:public|protected) \\w+ ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n    \\}`))![1]!;
    // ACTION_DOWN quebraria o Voltar por gesto: o app recebe o começo do arrasto e depois ACTION_CANCEL.
    expect(body('dispatchTouchEvent')).toMatch(/ACTION_UP\) back\.interrupted\(\);/);
    expect(body('dispatchKeyEvent')).toMatch(/!= KeyEvent\.KEYCODE_BACK\) back\.interrupted\(\);/);
    expect(body('onResume')).toContain('back.interrupted();');
  });
});

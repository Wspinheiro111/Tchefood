// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNow } from '../lib/useNow';

const T0 = new Date('2026-12-01T12:00:00Z');
const setVisibility = (v: 'visible' | 'hidden') => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(T0);
  setVisibility('visible');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(new Date(T0.getTime() + ms));

describe('useNow', () => {
  it('atualiza pelo intervalo (5 min por padrão) e não antes', () => {
    const { result } = renderHook(() => useNow());
    act(() => void vi.advanceTimersByTime(4 * 60_000)); // o relógio falso anda junto
    expect(result.current.getTime()).toBe(T0.getTime());
    act(() => void vi.advanceTimersByTime(60_000));
    expect(result.current.getTime()).toBe(T0.getTime() + 5 * 60_000);
  });

  it('atualiza quando a janela ganha foco', () => {
    const { result } = renderHook(() => useNow());
    later(60_000);
    act(() => void window.dispatchEvent(new Event('focus')));
    expect(result.current.getTime()).toBe(T0.getTime() + 60_000);
  });

  it('atualiza ao voltar a aba para visível e ignora a aba indo para oculta', () => {
    const { result } = renderHook(() => useNow());
    later(60_000);
    setVisibility('hidden');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(result.current.getTime()).toBe(T0.getTime());
    later(120_000);
    setVisibility('visible');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(result.current.getTime()).toBe(T0.getTime() + 120_000);
  });

  it('ao desmontar remove os ouvintes e o intervalo (nada mais atualiza)', () => {
    const rmWin = vi.spyOn(window, 'removeEventListener');
    const rmDoc = vi.spyOn(document, 'removeEventListener');
    const clear = vi.spyOn(globalThis, 'clearInterval');
    const { unmount } = renderHook(() => useNow());
    unmount();
    expect(rmWin).toHaveBeenCalledWith('focus', expect.any(Function));
    expect(rmDoc).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(clear).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

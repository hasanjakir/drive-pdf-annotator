import { useEffect, useState } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';
const KEY = 'theme';
const mq = window.matchMedia('(prefers-color-scheme: dark)');

function resolve(mode: ThemeMode): 'light' | 'dark' {
  return mode === 'system' ? (mq.matches ? 'dark' : 'light') : mode;
}

export function applyTheme(mode: ThemeMode = (localStorage.getItem(KEY) as ThemeMode) || 'system') {
  const t = resolve(mode);
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#17181c' : '#ffffff');
}

export function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(() => (localStorage.getItem(KEY) as ThemeMode) || 'system');
  const [resolved, setResolved] = useState(resolve(mode));
  useEffect(() => {
    localStorage.setItem(KEY, mode);
    const update = () => {
      applyTheme(mode);
      setResolved(resolve(mode));
    };
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, [mode]);
  const cycle = () => setMode((m) => (m === 'system' ? (resolve('system') === 'dark' ? 'light' : 'dark') : m === 'light' ? 'dark' : 'system'));
  return { mode, resolved, cycle };
}

export const THEME_LABEL: Record<ThemeMode, string> = { system: 'Theme: match device', light: 'Theme: light', dark: 'Theme: dark' };

import { useEffect, useState } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark' | 'dim';
const KEY = 'theme';
const mq = window.matchMedia('(prefers-color-scheme: dark)');

function resolve(mode: ThemeMode): 'light' | 'dark' {
  return mode === 'system' ? (mq.matches ? 'dark' : 'light') : mode === 'light' ? 'light' : 'dark';
}

export function applyTheme(mode: ThemeMode = (localStorage.getItem(KEY) as ThemeMode) || 'system') {
  const t = resolve(mode);
  document.documentElement.dataset.theme = t;
  // Dim is a softer, grey-blue variant of dark.
  if (mode === 'dim') document.documentElement.dataset.tone = 'dim';
  else delete document.documentElement.dataset.tone;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', mode === 'dim' ? '#2a2f38' : t === 'dark' ? '#17181c' : '#ffffff');
}

const NEXT: Record<ThemeMode, ThemeMode> = { system: 'light', light: 'dim', dim: 'dark', dark: 'system' };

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
  const cycle = () => setMode((m) => NEXT[m]);
  return { mode, resolved, cycle };
}

export const THEME_LABEL: Record<ThemeMode, string> = { system: 'Theme: match device', light: 'Theme: light', dark: 'Theme: dark', dim: 'Theme: dim' };
export const THEME_ICON = { system: 'auto', light: 'sun', dark: 'moon', dim: 'dim' } as const;

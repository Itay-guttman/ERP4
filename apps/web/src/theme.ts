import { useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';
const KEY = 'erp4.theme';

const current = (): Theme =>
  document.documentElement.classList.contains('dark') ? 'dark' : 'light';

/** Light or dark, saved per browser; index.html applies it before the first paint. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(current);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);
  const toggle = () =>
    setTheme((t) => {
      const next = t === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(KEY, next);
      } catch {
        // Private mode: the choice lasts for this page only.
      }
      return next;
    });
  return [theme, toggle];
}

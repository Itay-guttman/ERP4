import { useEffect } from 'react';

/**
 * Priority-style keyboard shortcuts (Priority web, edition 17 key table). Users coming from
 * Priority keep their muscle memory; each key does the closest ERP4 equivalent. Toggle in Settings.
 */

const KEY = 'erp4.priorityKeys';

export const priorityKeysEnabled = (): boolean => {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
};

export const setPriorityKeys = (on: boolean): void => {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {
    // Private mode: lasts for this page only.
  }
};

/** Events the global handler sends to whichever screen is mounted. */
export type ShortcutEvent =
  'tab-next' | 'tab-prev' | 'new-record' | 'query-mode' | 'escape' | 'copy-previous';

export function emit(e: ShortcutEvent): void {
  window.dispatchEvent(new CustomEvent('erp4:shortcut', { detail: e }));
}

/** Subscribes a screen to shortcut events while it is mounted. */
export function useShortcut(handler: (e: ShortcutEvent) => void): void {
  useEffect(() => {
    const fn = (ev: Event) => handler((ev as CustomEvent<ShortcutEvent>).detail);
    window.addEventListener('erp4:shortcut', fn);
    return () => window.removeEventListener('erp4:shortcut', fn);
  }, [handler]);
}

/** The key table shown by F1, as [keys, he, en]. */
export const KEY_TABLE: [string, string, string][] = [
  ['Ctrl+] · Ctrl+/', 'חיפוש מסך, דוח או פעולה', 'Search a screen, report or action'],
  ['F1', 'לוח מקשים (המסך הזה)', 'Key table (this screen)'],
  ['Ctrl+M · Ctrl+F11', 'רענון מסך', 'Refresh screen'],
  ['Ctrl+↓ · Ctrl+↑', 'מסך הבא / הקודם בתפריט', 'Next / previous screen in the menu'],
  ['Shift+← · Shift+→', 'לשונית הבאה / הקודמת', 'Next / previous tab'],
  ['Alt+← · Alt+→', 'מסך בן הבא / הקודם', 'Next / previous sub-screen'],
  ['F11', 'מצב שאילתה: סינון הרשימה', 'Query mode: filter the list'],
  ['Ctrl+Enter', 'פתח רשומה חדשה', 'Open a new record'],
  ['Enter', 'בצע (שמור)', 'Execute (save)'],
  ['Esc', 'צא / בטל', 'Exit / cancel'],
  ['F10', 'העתק עמודה מהרשומה הקודמת', 'Copy the field from the previous record'],
  ['Ctrl+F9 · F9', 'אחסן ערך / הדבק ערך', 'Store value / paste value'],
  ['+ · −', 'בשדה תאריך: התאריך הבא / הקודם', 'In a date field: next / previous date'],
];

let stored = '';

/** Sets a form control's value the way React notices (for F9 paste). */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

const shiftDate = (value: string, days: number): string => {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : new Date();
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
};

/** Global handler: app-level keys run here; screen-level keys are sent as events. */
export function useGlobalShortcuts(app: {
  openPalette: () => void;
  openHelp: () => void;
  refresh: () => void;
  moveScreen: (delta: 1 | -1) => void;
  isRtl: () => boolean;
}): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!priorityKeysEnabled()) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const el = document.activeElement as HTMLElement | null;
      const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
      const stop = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      // Physical keys (e.code), so shortcuts work on a Hebrew keyboard layout too.
      if (ctrl && (['BracketRight', 'Slash'].includes(e.code) || [']', '/'].includes(e.key)))
        return (stop(), app.openPalette());
      if (e.key === 'F1') return (stop(), app.openHelp());
      if ((ctrl && (e.code === 'KeyM' || e.key.toLowerCase() === 'm')) || (ctrl && e.key === 'F11'))
        return (stop(), app.refresh());
      if (ctrl && e.key === 'ArrowDown') return (stop(), app.moveScreen(1));
      if (ctrl && e.key === 'ArrowUp') return (stop(), app.moveScreen(-1));
      if ((e.shiftKey || e.altKey) && !ctrl && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        if (field && e.shiftKey) return; // Shift+arrows select text inside a field
        // In Hebrew (RTL) the next tab is to the left, as in Priority.
        const forward = (e.key === 'ArrowLeft') === app.isRtl();
        return (stop(), emit(forward ? 'tab-next' : 'tab-prev'));
      }
      if (e.key === 'F11') return (stop(), emit('query-mode'));
      if (ctrl && e.key === 'Enter') return (stop(), emit('new-record'));
      if (e.key === 'F10') return (stop(), emit('copy-previous'));
      if (ctrl && e.key === 'F9' && field) return (stop(), void (stored = field.value));
      if (e.key === 'F9' && !ctrl && field && stored)
        return (stop(), setNativeValue(field, stored));
      if (
        field instanceof HTMLInputElement &&
        field.type === 'date' &&
        (e.key === '+' || e.key === '-')
      ) {
        return (stop(), setNativeValue(field, shiftDate(field.value, e.key === '+' ? 1 : -1)));
      }
      if (e.key === 'Escape') emit('escape');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [app]);
}

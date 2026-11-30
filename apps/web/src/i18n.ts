import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { dirOf, resources, type Locale } from '@erp4/i18n';

/** The language chosen in this browser, if any. */
export function savedLocale(): Locale | null {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem('erp4.locale') : null;
    return v === 'he' || v === 'en' ? v : null;
  } catch {
    return null;
  }
}
export const initialLocale: Locale = savedLocale() === 'he' ? 'he' : 'en';

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLocale,
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
});

/**
 * Shows the app in a language. `remember` (a person's own choice) keeps it in this browser and
 * saves it as their language on the server, so e-mails and pages the server writes follow it
 * (refused before login; api.ts saves it once logged in). Without `remember` it only shows it.
 */
export function applyLocale(locale: Locale, remember = true): void {
  void i18n.changeLanguage(locale);
  document.documentElement.lang = locale;
  document.documentElement.dir = dirOf(locale);
  if (!remember) return;
  try {
    localStorage.setItem('erp4.locale', locale);
  } catch {
    // storage unavailable: the choice lasts for this tab only
  }
  void fetch('/v1/auth/me/locale', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-erp4-csrf': '1' },
    body: JSON.stringify({ locale }),
  }).catch(() => undefined);
}

export default i18n;

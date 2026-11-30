import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { dirOf, resources, type Locale } from '@erp4/i18n';

const saved = (typeof localStorage !== 'undefined' &&
  localStorage.getItem('erp4.locale')) as Locale | null;
export const initialLocale: Locale = saved === 'he' ? 'he' : 'en';

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLocale,
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
});

export function applyLocale(locale: Locale): void {
  void i18n.changeLanguage(locale);
  document.documentElement.lang = locale;
  document.documentElement.dir = dirOf(locale);
  try {
    localStorage.setItem('erp4.locale', locale);
  } catch {
    // storage unavailable: the choice lasts for this tab only
  }
}

export default i18n;

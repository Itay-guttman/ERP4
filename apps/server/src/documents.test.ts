import { describe, expect, it } from 'vitest';
import { ctx, renderPage, renderSheet, sampleDoc, type Profile } from './documents.ts';
import { DOC_TYPES } from './archive.ts';
import { pageLang } from './oauth.ts';

const HEBREW = /[֐-׿]/;

const profile = (name: string): Profile => ({
  name,
  vat_id: '514000000',
  legal_id: '514000001',
  address: null,
  phone: '03-0000000',
  email: 'office@example.com',
  website: null,
  logo: null,
  accent: '#15803d',
  footer: null,
  bank_details: 'Bank 12, branch 345, account 678',
});

describe('printed documents in Hebrew and English', () => {
  it('prints an English document left to right with no Hebrew at all', () => {
    const page = renderPage(
      'Sample',
      '#15803d',
      [renderSheet(profile('Demo Ltd'), sampleDoc('en'), 'original', true, 'en')],
      'en',
    );
    expect(page).toContain('<html lang="en" dir="ltr">');
    expect(page).toContain('Tax invoice');
    expect(page).toContain('>Original<');
    expect(page).toContain('Licensed dealer no. 514000000');
    expect(page).toContain('Company no. 514000001');
    expect(page).toContain('Allocation number');
    expect(page).toContain('Bank transfer details:');
    expect(page).toContain('Computer-generated document');
    expect(page).toContain('Print / Save as PDF');
    expect(page).toContain('8,142.00 ₪');
    expect(page).not.toMatch(HEBREW);
  });

  it('marks a later print of a legal document as a true copy, in either language', () => {
    expect(renderSheet(profile('Demo Ltd'), sampleDoc('en'), 'copy', false, 'en')).toContain(
      'True copy of the original',
    );
    expect(renderSheet(profile('דמו'), sampleDoc('he'), 'copy')).toContain('העתק נאמן למקור');
  });

  it('keeps the Hebrew document as it was (right to left, Hebrew labels) by default', () => {
    const page = renderPage('דוגמה', '#15803d', [
      renderSheet(profile('חברת דמו'), sampleDoc('he'), 'original', true),
    ]);
    expect(page).toContain('<html lang="he" dir="rtl">');
    expect(page).toContain('חשבונית מס');
    expect(page).toContain('>מקור<');
    expect(page).toContain('עוסק מורשה 514000000');
    expect(page).toContain('ח.פ 514000001');
    expect(page).toContain('הדפסה / שמירה כ-PDF');
    expect(page).toContain('8,142.00 ₪');
    expect(page).not.toContain('Tax invoice');
  });

  it('keeps genuinely Hebrew data (a Hebrew customer) and escapes it in English prints', () => {
    const d = sampleDoc('en');
    d.party = { label: 'To', name: 'לקוח <b>', details: [] };
    const sheet = renderSheet(profile('Demo Ltd'), d, null, false, 'en');
    expect(sheet).toContain('לקוח &lt;b&gt;');
    // The only Hebrew is the data.
    expect(sheet.replace('לקוח', '')).not.toMatch(HEBREW);
  });

  it('names rows in the language, with English falling back to Hebrew', () => {
    expect(ctx('he').nm('c')).toBe('c.name_he');
    expect(ctx('en').nm('c')).toBe("coalesce(nullif(c.name_en, ''), c.name_he)");
    expect(ctx('en').amt('1234.5')).toBe('1,234.50');
    expect(ctx('en').money('-10', 'USD')).toBe('-10.00 $');
  });
});

describe('archive document types', () => {
  it('has an English name for every unified-file type', () => {
    for (const [code, v] of Object.entries(DOC_TYPES)) {
      expect(code).toMatch(/^\d{3}$/);
      expect(v.he).toMatch(HEBREW);
      expect(v.en, code).toMatch(/^[A-Za-z][A-Za-z ()/-]+$/);
    }
    expect(DOC_TYPES['305']).toEqual({ he: 'חשבונית מס', en: 'Tax invoice' });
  });
});

describe('OAuth consent page language', () => {
  it("uses the person's language, else Hebrew only for a Hebrew browser", () => {
    expect(pageLang('en', 'he-IL')).toBe('en');
    expect(pageLang('he', 'en-US')).toBe('he');
    expect(pageLang(null, 'he-IL,he;q=0.9')).toBe('he');
    expect(pageLang(null, 'he')).toBe('he');
    expect(pageLang(undefined, 'en-US,he;q=0.5')).toBe('en');
    expect(pageLang(null, 'fr-FR')).toBe('en');
    expect(pageLang(null, undefined)).toBe('en');
    expect(pageLang(null, 'hex')).toBe('en');
  });
});

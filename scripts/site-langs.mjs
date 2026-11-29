#!/usr/bin/env node
/* global process, URL, console */
/**
 * Builds the translated pages of the ERP4 site from the English page: site/index.html stays the
 * one source, and site/i18n/<lang>.json maps each English text to its translation. Writes
 * site/<lang>/index.html. Run after changing the English page or a translation:
 *
 *   node scripts/site-langs.mjs
 *
 * Fails if a translation file has a text the page no longer contains, so stale strings show up.
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';

const root = new URL('../site/', import.meta.url);
const english = readFileSync(new URL('index.html', root), 'utf8');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let failed = false;

for (const file of readdirSync(new URL('i18n/', root)).filter((f) => f.endsWith('.json'))) {
  const lang = file.replace(/\.json$/, '');
  const map = JSON.parse(readFileSync(new URL(`i18n/${file}`, root), 'utf8'));
  let html = english;
  // Longest first, so "Inventory and banking" is translated before "Inventory".
  for (const en of Object.keys(map).sort((a, b) => b.length - a.length)) {
    const words = en.split(/\s+/).map(esc).join('\\s+');
    const text = new RegExp(`(>\\s*)${words}(\\s*<)`, 'g');
    const attr = new RegExp(`(="\\s*)${words}(\\s*")`, 'g');
    const found = new RegExp(text.source).test(html) || new RegExp(attr.source).test(html);
    html = html.replace(text, `$1${map[en]}$2`).replace(attr, `$1${map[en]}$2`);
    if (!found) {
      console.error(`${lang}: not on the page: "${en}"`);
      failed = true;
    }
  }
  html = html
    .replace('<html lang="en">', `<html lang="${lang}">`)
    .replaceAll('href="./', 'href="../')
    .replaceAll('href="assets/', 'href="../assets/')
    .replaceAll('src="assets/', 'src="../assets/')
    .replaceAll('href="privacy.html"', 'href="../privacy.html"')
    .replace('content="https://erp-4.com/"', `content="https://erp-4.com/${lang}/"`)
    .replace(' aria-current="page"', '')
    .replace(new RegExp(`(hreflang="${lang}" lang="${lang}")`), '$1 aria-current="page"')
    .replace(
      /(<summary aria-label="Language">[\s\S]*?<span>)EN(<\/span>)/,
      `$1${lang.toUpperCase()}$2`,
    );
  mkdirSync(new URL(`${lang}/`, root), { recursive: true });
  writeFileSync(new URL(`${lang}/index.html`, root), html);
  console.log(`site/${lang}/index.html`);
}
if (failed) process.exit(1);

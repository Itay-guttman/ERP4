#!/usr/bin/env node
// npm create erp4-app@latest my-app: copies the template into ./my-app with the app's name.

import { cp, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2];
if (!dir || dir.startsWith('-')) {
  console.error('usage: npm create erp4-app@latest <folder>');
  process.exit(1);
}
const target = resolve(dir);
try {
  if ((await readdir(target)).length) {
    console.error(`${dir} exists and is not empty`);
    process.exit(1);
  }
} catch {
  // Does not exist: good.
}
const base = target.split(/[\\/]/).pop() ?? 'my-app';
const key =
  base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 40) || 'my-app';
// A plain name (letters, digits, spaces): it goes into JS, JSON and HTML as is.
const name =
  base
    .replace(/[-_]+/g, ' ')
    .replace(/[^A-Za-z0-9 ]+/g, '')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .slice(0, 60) || 'My App';
if (!/^[a-z][a-z0-9-]{1,40}$/.test(key)) {
  console.error('use a folder name that starts with a letter, like my-app');
  process.exit(1);
}

const template = fileURLToPath(new URL('./template', import.meta.url));
await cp(template, target, { recursive: true });
// npm drops dotfiles from packages; they ship without the dot.
await rename(join(target, 'gitignore'), join(target, '.gitignore'));
await rename(join(target, 'env.example'), join(target, '.env.example'));
for (const f of await readdir(target)) {
  const p = join(target, f);
  if (!(await stat(p)).isFile()) continue;
  const text = await readFile(p, 'utf8');
  await writeFile(p, text.replaceAll('{{name}}', name).replaceAll('{{key}}', key));
}
console.log(`
Created ${name} in ${dir}

  cd ${dir}
  ERP4_URL=http://localhost:5173 npm start

Then open http://localhost:4310 and sign in with ERP4.
Add it to ERP4's menu: Apps → Install from a manifest (erp4-app.json).
`);

import type { FieldDef, Localized } from '@erp4/entities';

export const L = (he: string, en: string): Localized => ({ he, en });

type Opt = Omit<FieldDef, 'key' | 'type' | 'label'>;
const f =
  (type: FieldDef['type']) =>
  (key: string, he: string, en: string, o: Opt = {}): FieldDef => ({
    key,
    type,
    label: L(he, en),
    ...o,
  });

export const text = f('text');
export const longtext = f('longtext');
export const num = f('number');
export const money = f('money');
export const date = f('date');
export const bool = f('bool');
export const email = f('email');
export const phone = f('phone');
export const ref = (
  key: string,
  he: string,
  en: string,
  target: string,
  o: Opt = {},
): FieldDef => ({
  key,
  type: 'ref',
  label: L(he, en),
  ref: target,
  ...o,
});
export const status = (
  key: string,
  he: string,
  en: string,
  options: [string, string, string][],
  o: Opt = {},
): FieldDef => ({
  key,
  type: 'status',
  label: L(he, en),
  options: options.map(([value, h, e]) => ({ value, label: L(h, e) })),
  ...o,
});

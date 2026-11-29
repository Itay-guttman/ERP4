/** v1 column types (spec 5.5). `sql` is the column type; `null` means no stored column. */
export interface FieldTypeSpec {
  sql: string | null;
  /** Options this type accepts in a plan. */
  options: readonly string[];
}

export const FIELD_TYPES = {
  short_text: { sql: 'text', options: ['maxLength'] },
  long_text: { sql: 'text', options: [] },
  integer: { sql: 'bigint', options: ['min', 'max'] },
  decimal: { sql: 'numeric(20,6)', options: ['scale'] },
  money: { sql: 'numeric(20,6)', options: ['currency'] },
  percent: { sql: 'numeric(9,4)', options: [] },
  status: { sql: 'text', options: ['choices'] },
  priority: { sql: 'text', options: ['choices'] },
  dropdown: { sql: 'text', options: ['choices'] },
  multi_dropdown: { sql: 'text[]', options: ['choices'] },
  checkbox: { sql: 'boolean', options: [] },
  date: { sql: 'date', options: [] },
  datetime: { sql: 'timestamptz', options: [] },
  person: { sql: 'uuid', options: [] },
  link: { sql: 'uuid', options: ['entity'] },
  email: { sql: 'text', options: [] },
  phone: { sql: 'text', options: [] },
  url: { sql: 'text', options: [] },
  file: { sql: 'uuid', options: [] },
  rating: { sql: 'smallint', options: [] },
  tags: { sql: 'text[]', options: [] },
  location: { sql: 'jsonb', options: [] },
  auto_number: { sql: 'bigint', options: [] },
  formula: { sql: null, options: ['expression'] },
} as const satisfies Record<string, FieldTypeSpec>;

export type FieldType = keyof typeof FIELD_TYPES;
export const FIELD_TYPE_KEYS = Object.keys(FIELD_TYPES) as FieldType[];

/** Default choices for priority, editable per field. */
export const DEFAULT_PRIORITY_CHOICES = [
  { key: 'low', he: 'נמוכה', en: 'Low', color: 'gray' },
  { key: 'medium', he: 'בינונית', en: 'Medium', color: 'blue' },
  { key: 'high', he: 'גבוהה', en: 'High', color: 'orange' },
  { key: 'critical', he: 'קריטית', en: 'Critical', color: 'red' },
] as const;

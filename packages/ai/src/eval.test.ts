import { describe, expect, it } from 'vitest';
import type { MetaSnapshot } from '@erp4/metadata';
import { EVAL_PROMPTS } from './eval.ts';
import { checkPlan, planFromPrompt } from './planner.ts';
import { scriptedLlm } from './providers.ts';

/** An install with one custom entity, `vendor`, and its form. */
const snap: MetaSnapshot = {
  version: 3,
  entities: new Map([
    [
      'vendor',
      {
        key: 'vendor',
        table: 'x_vendor',
        storage: 'ext',
        isSystem: false,
        fields: new Set(['name']),
      },
    ],
    [
      'customer',
      {
        key: 'customer',
        table: 'ar.customer',
        storage: 'system',
        isSystem: true,
        fields: new Set(['code']),
      },
    ],
  ]),
  forms: new Map([['vendor', { entity: 'vendor', depth: 1 }]]),
  parents: new Map(),
};
const label = { he: 'ש', en: 'N' };

/** Gate G6, second half: 100% of invalid plans are rejected before any DDL exists. */
const INVALID: unknown[] = [
  { title: 'x', operations: [] },
  { title: 'x', operations: [{ op: 'drop_table', entity: 'vendor' }] },
  { title: 'x', operations: [{ op: 'add_entity', entity: 'Vendor!', label, fields: [] }] },
  { title: 'x', operations: [{ op: 'add_entity', entity: 'vendor', label, fields: [] }] },
  {
    title: 'x',
    operations: [
      { op: 'add_field', entity: 'nope', field: { key: 'a1', type: 'short_text', label } },
    ],
  },
  {
    title: 'x',
    operations: [
      { op: 'add_field', entity: 'vendor', field: { key: 'name', type: 'short_text', label } },
    ],
  },
  {
    title: 'x',
    operations: [
      {
        op: 'add_field',
        entity: 'vendor',
        field: { key: 'company_id', type: 'short_text', label },
      },
    ],
  },
  {
    title: 'x',
    operations: [
      { op: 'add_field', entity: 'vendor', field: { key: 'owner_id', type: 'short_text', label } },
    ],
  },
  {
    title: 'x',
    operations: [
      { op: 'add_field', entity: 'vendor', field: { key: 'select', type: 'short_text', label } },
    ],
  },
  {
    title: 'x',
    operations: [
      { op: 'add_field', entity: 'vendor', field: { key: 'st', type: 'status', label } },
    ],
  },
  {
    title: 'x',
    operations: [{ op: 'add_field', entity: 'vendor', field: { key: 'st', type: 'sql', label } }],
  },
  {
    title: 'x',
    operations: [
      { op: 'add_field', entity: 'customer', field: { key: 'extra', type: 'short_text', label } },
    ],
  },
  {
    title: 'x',
    operations: [{ op: 'add_child_entity', parent: 'customer', entity: 'kid', label, fields: [] }],
  },
  {
    title: 'x',
    operations: [
      { op: 'add_field', entity: 'vendor', field: { key: 'a__b', type: 'short_text', label } },
    ],
  },
  {
    title: 'x',
    operations: [
      {
        op: 'add_field',
        entity: 'vendor',
        field: { key: 'n', type: 'short_text', label: { he: 'x' } },
      },
    ],
  },
  {
    title: 'x',
    operations: [
      {
        op: 'add_field',
        entity: 'vendor',
        field: { key: 'f1', type: 'formula', label, options: { expression: 'drop table x' } },
      },
    ],
  },
  { title: 'x', operations: [{ op: 'add_form', form: 'vendor', entity: 'vendor', label }] },
  { title: 'x', operations: [{ op: 'rename_label', entity: 'vendor', field: 'missing', label }] },
  {
    title: 'x; drop table meta.entity',
    operations: [
      { op: 'add_field', entity: 'vendor; drop', field: { key: 'k1', type: 'short_text', label } },
    ],
  },
  'not even an object',
];

describe('G6: the planner', () => {
  it('has 30 scripted requests in Hebrew and English', () => {
    expect(EVAL_PROMPTS).toHaveLength(30);
    expect(EVAL_PROMPTS.some((p) => /[א-ת]/.test(p.prompt))).toBe(true);
    expect(EVAL_PROMPTS.some((p) => /^[A-Za-z]/.test(p.prompt))).toBe(true);
  });

  it('rejects every invalid plan before DDL (100%)', () => {
    for (const p of INVALID) expect(checkPlan(p, snap).ok, JSON.stringify(p)).toBe(false);
  });

  it('a model that keeps answering with an invalid plan ends rejected, never proposed', async () => {
    for (const bad of INVALID.slice(0, 10)) {
      const llm = scriptedLlm([
        JSON.stringify({
          kind: 'plan',
          title: 't',
          questions: [],
          reason: '',
          plan_json: JSON.stringify(bad),
        }),
      ]);
      const r = await planFromPrompt(llm, 'add something', snap);
      expect(r.kind).toBe('rejected');
    }
  });

  it('accepts a valid plan as is', () => {
    const ok = checkPlan(
      {
        title: 'Vehicles',
        operations: [
          {
            op: 'add_entity',
            entity: 'vehicle',
            label: { he: 'רכב', en: 'Vehicle' },
            fields: [
              {
                key: 'plate',
                type: 'short_text',
                label: { he: 'רישוי', en: 'Plate' },
                required: true,
              },
            ],
          },
        ],
      },
      snap,
    );
    expect(ok.ok).toBe(true);
  });
});

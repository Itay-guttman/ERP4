import { describe, expect, it } from 'vitest';
import { changesetPlan } from './dsl.ts';
import { generateDdl } from './generate.ts';
import type { MetaSnapshot } from './snapshot.ts';
import { validatePlan } from './validate.ts';

const empty: MetaSnapshot = {
  version: 0,
  entities: new Map(),
  forms: new Map(),
  parents: new Map(),
};
const L = (en: string) => ({ he: en, en });

describe('changeset DSL', () => {
  it('rejects identifiers that could carry SQL', () => {
    const r = changesetPlan.safeParse({
      title: 'x',
      operations: [{ op: 'add_entity', entity: 'a"; drop table x; --', label: L('A') }],
    });
    expect(r.success).toBe(false);
  });

  it('rejects unknown column types and unknown options', () => {
    expect(
      changesetPlan.safeParse({
        title: 'x',
        operations: [
          {
            op: 'add_entity',
            entity: 'thing',
            label: L('T'),
            fields: [{ key: 'f', type: 'blob', label: L('F') }],
          },
        ],
      }).success,
    ).toBe(false);
  });
});

describe('validatePlan', () => {
  const plan = (operations: unknown[]) => changesetPlan.parse({ title: 't', operations });

  it('accepts a 3-level tree with forms in one plan', () => {
    const p = plan([
      {
        op: 'add_entity',
        entity: 'vendor',
        label: L('Vendor'),
        fields: [{ key: 'name', type: 'short_text', label: L('Name'), required: true }],
      },
      {
        op: 'add_child_entity',
        parent: 'vendor',
        entity: 'po',
        label: L('PO'),
        fields: [
          {
            key: 'state',
            type: 'status',
            label: L('Status'),
            options: { choices: [{ key: 'open', he: 'פתוח', en: 'Open' }] },
          },
        ],
      },
      {
        op: 'add_child_entity',
        parent: 'po',
        entity: 'po_line',
        label: L('Line'),
        fields: [{ key: 'qty', type: 'integer', label: L('Qty') }],
      },
      { op: 'add_form', form: 'vendors', entity: 'vendor', label: L('Vendors') },
      { op: 'add_form', form: 'vendor_pos', entity: 'po', label: L('POs'), parentForm: 'vendors' },
      {
        op: 'add_form',
        form: 'po_lines',
        entity: 'po_line',
        label: L('Lines'),
        parentForm: 'vendor_pos',
      },
    ]);
    expect(validatePlan(p, empty)).toEqual([]);
  });

  it('rejects a sub-screen that is not a real child', () => {
    const p = plan([
      { op: 'add_entity', entity: 'aa', label: L('A') },
      { op: 'add_entity', entity: 'bb', label: L('B') },
      { op: 'add_form', form: 'fa', entity: 'aa', label: L('A') },
      { op: 'add_form', form: 'fb', entity: 'bb', label: L('B'), parentForm: 'fa' },
    ]);
    expect(
      validatePlan(p, empty)
        .map((i) => i.message)
        .join(),
    ).toMatch(/not a child/);
  });

  it('rejects reserved keys, duplicates, missing choices and dangling links', () => {
    const p = plan([
      {
        op: 'add_entity',
        entity: 'thing',
        label: L('T'),
        fields: [
          { key: 'company_id', type: 'short_text', label: L('X') },
          { key: 'select', type: 'short_text', label: L('X') },
          { key: 'qty', type: 'integer', label: L('N') },
          { key: 'qty', type: 'integer', label: L('N') },
          { key: 'st', type: 'status', label: L('S') },
          { key: 'lk', type: 'link', label: L('L'), options: { entity: 'nowhere' } },
        ],
      },
    ]);
    const msgs = validatePlan(p, empty).map((i) => i.message);
    expect(msgs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/"company_id" is reserved/),
        expect.stringMatching(/"select" is reserved/),
        expect.stringMatching(/"qty" already exists/),
        expect.stringMatching(/needs choices/),
        expect.stringMatching(/does not exist/),
      ]),
    );
  });

  it('limits form trees to 4 levels', () => {
    const ops: unknown[] = [{ op: 'add_entity', entity: 'l1', label: L('1') }];
    for (let i = 2; i <= 5; i++)
      ops.push({ op: 'add_child_entity', parent: `l${i - 1}`, entity: `l${i}`, label: L(`${i}`) });
    ops.push({ op: 'add_form', form: 'f1', entity: 'l1', label: L('1') });
    for (let i = 2; i <= 5; i++)
      ops.push({
        op: 'add_form',
        form: `f${i}`,
        entity: `l${i}`,
        label: L(`${i}`),
        parentForm: `f${i - 1}`,
      });
    expect(
      validatePlan(plan(ops), empty)
        .map((i) => i.message)
        .join(),
    ).toMatch(/deeper than 4/);
  });
});

describe('generateDdl', () => {
  it('creates RLS-protected tables and archives on down', () => {
    const p = changesetPlan.parse({
      title: 't',
      operations: [
        {
          op: 'add_entity',
          entity: 'vendor',
          label: L('V'),
          fields: [{ key: 'rating', type: 'rating', label: L('R') }],
        },
      ],
    });
    const { up, down } = generateDdl(p, 7);
    expect(up.join('\n')).toMatch(/enable row level security/);
    expect(up.join('\n')).toMatch(/between 1 and 5/);
    expect(down).toEqual([
      'revoke all on ext."t_vendor" from erp4_app',
      'alter table ext."t_vendor" rename to "t_vendor__archived_v7"',
    ]);
  });

  it('rejects double underscores, which are reserved for archive names', () => {
    expect(
      changesetPlan.safeParse({
        title: 't',
        operations: [{ op: 'add_entity', entity: 'foo__archived_v7', label: L('X') }],
      }).success,
    ).toBe(false);
  });
});

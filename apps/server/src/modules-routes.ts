import type { PoolClient } from 'pg';
import { z } from 'zod';
import { EntityNotFound } from '@erp4/entities';
import {
  MODULES,
  applyCostsInput,
  applyImportCosts,
  completeInput,
  completeWorkOrder,
  depreciationInput,
  runDepreciation,
} from '@erp4/foundations';
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';
import { registerModules } from './entity-routes.ts';
import { FORMS } from './forms.ts';

/** The status palette, by name (the web maps names to colours). */
const STATUS_COLORS = [
  'gray',
  'blue',
  'green',
  'yellow',
  'orange',
  'red',
  'purple',
  'pink',
  'teal',
  'navy',
  'brown',
  'lime',
  'grass',
  'saffron',
  'sunset',
  'peach',
  'berry',
  'magenta',
  'bubble',
  'lavender',
  'violet',
  'indigo',
  'plum',
  'royal',
  'sky',
  'steel',
  'aqua',
  'slate',
  'smoke',
  'graphite',
  'chocolate',
  'rose',
  'tan',
  'ice',
  'sienna',
  'cobalt',
  'sea',
  'lilac',
  'powder',
  'mauve',
  'coffee',
  'dark_red',
  'sand',
] as const;

export const fieldLabel = z.object({
  he: z.string().min(1).max(80),
  en: z.string().min(1).max(80),
});
export const addFieldInput = z.object({
  companyId: z.uuid(),
  entity: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
  type: z.enum([
    'text',
    'longtext',
    'number',
    'money',
    'date',
    'checkbox',
    'status',
    'email',
    'phone',
    'url',
    'rating',
    'people',
  ]),
  label: fieldLabel,
  options: z
    .array(
      z.object({
        value: z.string().regex(/^[a-z0-9_]{1,40}$/),
        label: fieldLabel,
        color: z.enum(STATUS_COLORS).optional(),
      }),
    )
    .max(30)
    .optional(),
});
export const entityNames = new Set([
  ...MODULES.flatMap((m) => m.entities.filter((e) => e.customizable !== false).map((e) => e.name)),
  ...FORMS.filter((f) => f.customTable).map((f) => f.name),
]);

/** One column change at a time per screen, so the 100-column limit and positions hold. */
export const lockColumns = (c: PoolClient, companyId: string, entity: string) =>
  c.query("select pg_advisory_xact_lock(hashtext('ui.custom_field:' || $1 || ':' || $2))", [
    companyId,
    entity,
  ]);

/** Adds a company column to a screen (the "+" on a board, or an app being installed). */
export async function addCustomField(
  c: PoolClient,
  x: z.infer<typeof addFieldInput>,
  by: string,
): Promise<{ key: string; entity: string }> {
  if (!entityNames.has(x.entity)) throw new EntityNotFound(`${x.entity} cannot take new columns`);
  await lockColumns(c, x.companyId, x.entity);
  if (x.type === 'status' && !x.options?.length)
    throw new EntityNotFound('a status column needs at least one option');
  if (new Set((x.options ?? []).map((o) => o.value)).size !== (x.options ?? []).length)
    throw new EntityNotFound('status options must be distinct');
  const n = await c.query<{ n: string }>(
    'select count(*)::text as n from ui.custom_field where company_id = $1 and entity = $2 and archived_at is null',
    [x.companyId, x.entity],
  );
  if (Number(n.rows[0]?.n ?? 0) >= 100)
    throw new EntityNotFound('a screen has at most 100 added columns');
  const base =
    x.label.en
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 30) || 'col';
  const key = `c_${base}_${Math.random().toString(36).slice(2, 7)}`;
  // After the last column ever added (removed ones keep their place for a restore).
  const last = await c.query<{ p: number | null }>(
    'select max(position) as p from ui.custom_field where company_id = $1 and entity = $2',
    [x.companyId, x.entity],
  );
  const next = (last.rows[0]?.p ?? -1) + 1;
  await c.query(
    `insert into ui.custom_field (company_id, entity, key, type, label, options, position, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      x.companyId,
      x.entity,
      key,
      x.type,
      JSON.stringify(x.label),
      JSON.stringify(x.options ?? []),
      next,
      by,
    ],
  );
  return { key, entity: x.entity };
}

/**
 * Module foundations: entity CRUD for every module, plus the domain actions that make them
 * real (depreciation to the ledger, work orders through assembly, import costs into stock,
 * automations). Everything is in the catalog, so REST, OpenAPI and MCP expose it.
 */
export function registerFoundations(deps: Deps): void {
  registerModules(deps, MODULES);

  defineCommand(deps, {
    name: 'fa.runDepreciation',
    module: 'fa',
    summary: 'Post straight-line depreciation for one month (YYYY-MM), once per asset.',
    input: depreciationInput,
    operationKey: true,
    entity: 'fa.depreciation',
    handle: (c, x, by) => runDepreciation(c, x, by),
    recordId: (r) => r.period,
  });
  defineCommand(deps, {
    name: 'mfg.completeWorkOrder',
    module: 'mfg',
    summary:
      'Complete a work order: consume components from the BOM and receive the item at rolled-up cost.',
    input: completeInput,
    operationKey: true,
    entity: 'mfg.work_order',
    handle: (c, x, by) => completeWorkOrder(c, x, by),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'imp.applyCosts',
    module: 'imp',
    summary: "Apply an import file's costs as landed cost to its purchase order's receipts.",
    input: applyCostsInput,
    operationKey: true,
    entity: 'imp.import_file',
    handle: (c, x, by) => applyImportCosts(c, x, by),
    recordId: (r) => r.id,
  });

  // Screens show required fields only; these are the fields added with "+" (or by an agent).
  const viewInput = z.object({
    companyId: z.uuid(),
    view: z.string().regex(/^[a-z][a-z0-9_.]{0,100}$/),
    fields: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/)).max(100),
  });
  defineCommand(deps, {
    name: 'ui.setView',
    module: 'ui',
    summary:
      'Choose which optional fields a screen shows (beyond the required ones), for the whole company.',
    input: viewInput,
    operationKey: false,
    entity: 'ui.view',
    handle: async (c, x, by) => {
      await c.query(
        `insert into ui.view (company_id, view, fields, updated_by) values ($1,$2,$3,$4)
         on conflict (company_id, view) do update set fields = excluded.fields, updated_by = excluded.updated_by, updated_at = now()`,
        [x.companyId, x.view, [...new Set(x.fields)], by],
      );
      return { view: x.view, fields: [...new Set(x.fields)] };
    },
    recordId: (r) => r.view,
  });
  defineCommand(deps, {
    name: 'ui.setHidden',
    module: 'ui',
    summary:
      'Hide columns on a screen, or modules in the menu (view "menu"), for the whole company. Hiding never deletes data; required fields still appear in forms.',
    input: z.object({
      companyId: z.uuid(),
      view: z.string().regex(/^[a-z][a-z0-9_.]{0,100}$/),
      hidden: z.array(z.string().regex(/^[a-z][a-z0-9_.:]{0,80}$/)).max(200),
    }),
    operationKey: false,
    entity: 'ui.view',
    handle: async (c, x, by) => {
      const hidden = [...new Set(x.hidden)];
      await c.query(
        `insert into ui.view (company_id, view, hidden, updated_by) values ($1,$2,$3,$4)
         on conflict (company_id, view) do update set hidden = excluded.hidden, updated_by = excluded.updated_by, updated_at = now()`,
        [x.companyId, x.view, hidden, by],
      );
      return { view: x.view, hidden };
    },
    recordId: (r) => r.view,
  });
  /** The table that holds an entity's added values (its custom column). */
  const statusTable = (entity: string): string | null => {
    const form = FORMS.find((f) => f.name === entity && f.customTable);
    if (form) return form.customTable as string;
    const e = MODULES.flatMap((m) => m.entities).find((x) => x.name === entity);
    return e
      ? e.name
          .split('.')
          .map((p) => `"${p}"`)
          .join('.')
      : null;
  };
  defineCommand(deps, {
    name: 'ui.addField',
    module: 'ui',
    summary:
      'Add a column of a given type to a screen for the whole company (the "+" at the end of the header); values are stored with each record.',
    input: addFieldInput,
    operationKey: false,
    entity: 'ui.custom_field',
    handle: (c, x, by) => addCustomField(c, x, by),
    recordId: (r) => `${r.entity}.${r.key}`,
  });
  defineCommand(deps, {
    name: 'ui.setStatusOptions',
    module: 'ui',
    summary:
      'Edit the labels of an added status column: rename, recolour, add, reorder or remove labels no record uses.',
    input: z.object({
      companyId: z.uuid(),
      entity: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
      key: z.string().regex(/^c_[a-z0-9_]{1,40}$/),
      options: addFieldInput.shape.options.unwrap().min(1),
    }),
    operationKey: false,
    entity: 'ui.custom_field',
    handle: async (c, x) => {
      if (new Set(x.options.map((o) => o.value)).size !== x.options.length)
        throw new EntityNotFound('status labels must be distinct');
      const f = (
        await c.query<{ options: { value: string }[] }>(
          "select options from ui.custom_field where company_id = $1 and entity = $2 and key = $3 and type = 'status' and archived_at is null for update",
          [x.companyId, x.entity, x.key],
        )
      ).rows[0];
      if (!f) throw new EntityNotFound('status column not found');
      // A label still on records cannot be removed (rename it instead).
      const removed = f.options
        .map((o) => o.value)
        .filter((v) => !x.options.some((o) => o.value === v));
      const table = statusTable(x.entity);
      if (removed.length && table) {
        const used = await c.query(
          `select 1 from ${table} where company_id = $1 and custom ->> $2 = any ($3::text[]) limit 1`,
          [x.companyId, x.key, removed],
        );
        if (used.rowCount)
          throw new EntityNotFound(
            'a label that records still use cannot be removed; rename it or move those records first',
          );
      }
      await c.query(
        'update ui.custom_field set options = $4 where company_id = $1 and entity = $2 and key = $3',
        [x.companyId, x.entity, x.key, JSON.stringify(x.options)],
      );
      return { entity: x.entity, key: x.key };
    },
    recordId: (r) => `${r.entity}.${r.key}`,
  });
  const fieldRef = {
    companyId: z.uuid(),
    entity: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
    key: z.string().regex(/^c_[a-z0-9_]{1,40}$/),
  };
  defineCommand(deps, {
    name: 'ui.renameField',
    module: 'ui',
    summary: 'Rename a column the company added (from the column header).',
    input: z.object({ ...fieldRef, label: fieldLabel }),
    operationKey: false,
    entity: 'ui.custom_field',
    handle: async (c, x) => {
      const r = await c.query(
        'update ui.custom_field set label = $4 where company_id = $1 and entity = $2 and key = $3 and archived_at is null',
        [x.companyId, x.entity, x.key, JSON.stringify(x.label)],
      );
      if (!r.rowCount) throw new EntityNotFound('column not found');
      return { entity: x.entity, key: x.key };
    },
    recordId: (r) => `${r.entity}.${r.key}`,
  });
  for (const [verb, archived, what] of [
    [
      'removeField',
      'now()',
      'Remove a column the company added; its values are kept and it can be restored',
    ],
    ['restoreField', 'null', 'Restore a removed column with its values'],
  ] as const)
    defineCommand(deps, {
      name: `ui.${verb}`,
      module: 'ui',
      summary: `${what}.`,
      input: z.object(fieldRef),
      operationKey: false,
      entity: 'ui.custom_field',
      handle: async (c, x) => {
        if (verb === 'restoreField') {
          await lockColumns(c, x.companyId, x.entity);
          const live = await c.query<{ n: string }>(
            'select count(*)::text as n from ui.custom_field where company_id = $1 and entity = $2 and key <> $3 and archived_at is null',
            [x.companyId, x.entity, x.key],
          );
          if (Number(live.rows[0]?.n ?? 0) >= 100)
            throw new EntityNotFound('a screen has at most 100 added columns');
        }
        const r = await c.query(
          `update ui.custom_field set archived_at = ${archived} where company_id = $1 and entity = $2 and key = $3`,
          [x.companyId, x.entity, x.key],
        );
        if (!r.rowCount) throw new EntityNotFound('column not found');
        return { entity: x.entity, key: x.key };
      },
      recordId: (r) => `${r.entity}.${r.key}`,
    });
  defineQuery(deps, {
    name: 'ui.fields',
    module: 'ui',
    summary: 'Columns the company added to screens.',
    path: '/v1/ui/fields',
    run: async (c, p) =>
      (
        await c.query(
          'select entity, key, type, label, options from ui.custom_field where company_id = $1 and archived_at is null order by entity, position',
          [p.companyId],
        )
      ).rows,
  });
  defineCommand(deps, {
    name: 'ui.setLayout',
    module: 'ui',
    summary:
      'Choose how a screen shows its records for the company: table, cards or kanban (grouped by a status column).',
    input: z.object({
      companyId: z.uuid(),
      view: z.string().regex(/^[a-z][a-z0-9_.]{0,100}$/),
      layout: z.enum(['table', 'cards', 'kanban']),
      groupBy: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,62}$/)
        .optional(),
    }),
    operationKey: false,
    entity: 'ui.view',
    handle: async (c, x, by) => {
      await c.query(
        `insert into ui.view (company_id, view, layout, group_by, updated_by) values ($1,$2,$3,$4,$5)
         on conflict (company_id, view) do update set layout = excluded.layout, group_by = excluded.group_by,
           updated_by = excluded.updated_by, updated_at = now()`,
        [x.companyId, x.view, x.layout, x.groupBy ?? null, by],
      );
      return { view: x.view, layout: x.layout };
    },
    recordId: (r) => r.view,
  });
  defineCommand(deps, {
    name: 'ui.setColumns',
    module: 'ui',
    summary:
      "Remember the order and widths (pixels) of a screen's table columns, for the whole company.",
    input: z.object({
      companyId: z.uuid(),
      view: z.string().regex(/^[a-z][a-z0-9_.]{0,100}$/),
      order: z
        .array(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/))
        .max(300)
        .optional(),
      widths: z
        .record(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/), z.number().int().min(40).max(1200))
        .refine((w) => Object.keys(w).length <= 300)
        .optional(),
      /** Kanban columns in order: "<group field>=<value>". */
      lanes: z
        .array(z.string().regex(/^[a-z][a-z0-9_]{0,62}=[A-Za-z0-9_.-]{0,60}$/))
        .max(300)
        .optional(),
      /** Built-in status labels: the company's names and colours (values stay). */
      labels: z
        .record(
          z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
          z
            .record(
              z.string().max(60),
              z.object({
                he: z.string().trim().min(1).max(60),
                en: z.string().trim().min(1).max(60),
                color: z.enum(STATUS_COLORS).optional(),
              }),
            )
            .refine((m) => Object.keys(m).length <= 100),
        )
        .refine((m) => Object.keys(m).length <= 50)
        .optional(),
      /** Ignored: kept so older callers still validate (statuses always show as a pill). */
      styles: z
        .record(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/), z.enum(['fill', 'pill']))
        .refine((w) => Object.keys(w).length <= 300)
        .optional(),
    }),
    operationKey: false,
    entity: 'ui.view',
    handle: async (c, x, by) => {
      const order = x.order ? [...new Set(x.order)] : null;
      await c.query(
        `insert into ui.view (company_id, view, col_order, widths, styles, lanes, labels, updated_by)
         values ($1,$2,coalesce($3, '{}'::text[]),coalesce($4::jsonb, '{}'::jsonb),coalesce($6::jsonb, '{}'::jsonb),coalesce($7::text[], '{}'::text[]),coalesce($8::jsonb, '{}'::jsonb),$5)
         on conflict (company_id, view) do update set col_order = coalesce($3, ui.view.col_order),
           widths = coalesce($4::jsonb, ui.view.widths), styles = coalesce($6::jsonb, ui.view.styles),
           lanes = coalesce($7::text[], ui.view.lanes), labels = ui.view.labels || coalesce($8::jsonb, '{}'::jsonb),
           updated_by = excluded.updated_by, updated_at = now()`,
        [
          x.companyId,
          x.view,
          order,
          x.widths ? JSON.stringify(x.widths) : null,
          by,
          x.styles ? JSON.stringify(x.styles) : null,
          x.lanes ?? null,
          x.labels ? JSON.stringify(x.labels) : null,
        ],
      );
      return { view: x.view };
    },
    recordId: (r) => r.view,
  });
  const childKey = z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]{0,62}$/);
  defineCommand(deps, {
    name: 'ui.setChildren',
    module: 'ui',
    summary:
      "Arrange a screen's sub-screens for the company (its sub-levels): their order, and which are hidden.",
    input: z.object({
      companyId: z.uuid(),
      view: z.string().regex(/^[a-z][a-z0-9_.]{0,100}$/),
      order: z.array(childKey).max(100),
      hidden: z.array(childKey).max(100),
    }),
    operationKey: false,
    entity: 'ui.view',
    handle: async (c, x, by) => {
      const order = [...new Set(x.order)];
      const hidden = [...new Set(x.hidden)];
      await c.query(
        `insert into ui.view (company_id, view, child_order, child_hidden, updated_by) values ($1,$2,$3,$4,$5)
         on conflict (company_id, view) do update set child_order = excluded.child_order,
           child_hidden = excluded.child_hidden, updated_by = excluded.updated_by, updated_at = now()`,
        [x.companyId, x.view, order, hidden, by],
      );
      return { view: x.view };
    },
    recordId: (r) => r.view,
  });
  defineQuery(deps, {
    name: 'ui.views',
    module: 'ui',
    summary: 'Optional fields each screen shows.',
    path: '/v1/ui/views',
    run: async (c, p) =>
      (
        await c.query(
          'select view, fields, layout, group_by, hidden, col_order, widths, styles, lanes, labels, child_order, child_hidden from ui.view where company_id = $1',
          [p.companyId],
        )
      ).rows,
  });
  defineQuery(deps, {
    name: 'core.companies',
    module: 'core',
    summary:
      'Companies this caller can see, with functional currency (real companies first, then the demo company).',
    path: '/v1/core/companies',
    run: async (c) =>
      (
        await c.query(
          'select id, code, name_he, name_en, country, functional_currency, demo, demo_loaded_at is not null as demo_loaded from core.company where id = any (core.current_company_ids()) order by demo nulls first, code',
        )
      ).rows,
  });
  defineQuery(deps, {
    name: 'purch.pos',
    module: 'purch',
    summary: 'Purchase orders (headers).',
    path: '/v1/purch/pos',
    run: async (c, p) =>
      (
        await c.query(
          "select id, doc_no, vendor_id, to_char(po_date, 'YYYY-MM-DD') as po_date, currency from purch.po where company_id = $1 order by doc_no desc limit 1000",
          [p.companyId],
        )
      ).rows,
  });
  defineQuery(deps, {
    name: 'fa.depreciation',
    module: 'fa',
    summary: 'Depreciation posted, by asset and month.',
    path: '/v1/fa/depreciation',
    run: async (c, p) =>
      (
        await c.query(
          'select asset_id, period, amount, journal_entry_id from fa.depreciation where company_id = $1 order by period desc, asset_id limit 2000',
          [p.companyId],
        )
      ).rows,
  });
}

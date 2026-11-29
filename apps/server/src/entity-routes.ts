import { IDS } from './forms.ts';
import type { PoolClient } from 'pg';
import {
  checkEntity,
  createRow,
  createSchema,
  listRows,
  updateRow,
  updateSchema,
  type CustomFieldDef,
  type EntityDef,
  type ModuleDef,
} from '@erp4/entities';
import { z } from 'zod';

/** The company's own columns on an entity. */
async function customDefs(
  c: PoolClient,
  companyId: string,
  e: EntityDef,
): Promise<CustomFieldDef[]> {
  if (e.customizable === false) return [];
  return (
    await c.query<CustomFieldDef>(
      'select key, type, label, options from ui.custom_field where company_id = $1 and entity = $2',
      [companyId, e.name],
    )
  ).rows;
}
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';

/** How screens show references to core tables (query to list them, field to display). */
export const CORE_REFS: Record<string, { query: string; display: string }> = {
  'ar.customer': { query: 'ar.customers', display: 'name' },
  'ap.vendor': { query: 'ap.vendors', display: 'name' },
  'inv.item': { query: 'inv.items', display: 'sku' },
  'inv.warehouse': { query: 'inv.warehouses', display: 'name' },
  'ledger.account': { query: 'ledger.accounts', display: 'code' },
  'purch.po': { query: 'purch.pos', display: 'doc_no' },
};

/**
 * Registers module entities: `<entity>.create`, `<entity>.update` (bus: validated, company
 * scoped, idempotent, audited) and `<entity>.list` (GET /v1/e/<entity>). All land in the catalog,
 * so REST, OpenAPI and MCP expose them. GET /v1/ui/modules describes the pages.
 */
export function registerModules(deps: Deps, modules: ModuleDef[]): void {
  for (const m of modules) {
    for (const e of m.entities) {
      checkEntity(e);
      defineCommand(deps, {
        name: `${e.name}.create`,
        module: m.key,
        summary: `Create a ${e.label.en.toLowerCase()}.`,
        input: createSchema(e),
        operationKey: false,
        entity: e.name,
        handle: async (c: PoolClient, x, by) =>
          createRow(c, e, x, by, await customDefs(c, x.companyId, e)),
        recordId: (r) => r.id,
        after: (_r, x) => x,
      });
      defineCommand(deps, {
        name: `${e.name}.update`,
        module: m.key,
        summary: `Update a ${e.label.en.toLowerCase()} (send only the fields to change).`,
        input: updateSchema(e),
        operationKey: false,
        entity: e.name,
        handle: async (c: PoolClient, x) => updateRow(c, e, x, await customDefs(c, x.companyId, e)),
        recordId: (r) => r.id,
        after: (_r, x) => x,
      });
      defineQuery(deps, {
        name: `${e.name}.list`,
        module: m.key,
        summary: `${e.plural.en} (latest 1,000).`,
        path: `/v1/e/${e.name}`,
        params: z.object({
          companyId: z.uuid(),
          /** A child screen: the reference field and the selected parent's id. */
          parentField: z
            .string()
            .regex(/^[a-z][a-z0-9_]{0,62}$/)
            .optional(),
          parentId: z.uuid().optional(),
          q: z.string().max(100).optional(),
          all: z.enum(['1']).optional(),
          ids: IDS.optional(),
        }),
        run: (c, p) =>
          listRows(
            c,
            e,
            p.companyId,
            p.parentField && p.parentId ? { field: p.parentField, id: p.parentId } : undefined,
            p.q || undefined,
            p.all ? 50_000 : 1000,
            p.ids?.split(','),
          ),
      });
    }
  }
  deps.app.get('/v1/ui/modules', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    // Every screen can show where a record came from (id in the previous system).
    const legacy = {
      key: 'legacy_id',
      type: 'text',
      label: { he: 'מזהה במערכת הקודמת', en: 'ID in previous system' },
      readonly: true,
      list: false,
    };
    return {
      modules: modules.map((m) => ({
        ...m,
        entities: m.entities.map((e) => ({ ...e, fields: [...e.fields, legacy] })),
      })),
      refs: CORE_REFS,
    };
  });
}

import { IDS } from './forms.ts';
import type { PoolClient } from 'pg';
import {
  checkEntity,
  checkPeople,
  createRow,
  countRows,
  createSchema,
  EntityNotFound,
  listRows,
  updateRow,
  updateSchema,
  type CustomFieldDef,
  type EntityDef,
  type ModuleDef,
} from '@erp4/entities';
import { z } from 'zod';

const tableOf = (name: string) =>
  name
    .split('.')
    .map((p) => `"${p}"`)
    .join('.');

/** The company's own columns on an entity. */
async function customDefs(
  c: PoolClient,
  companyId: string,
  e: EntityDef,
): Promise<CustomFieldDef[]> {
  if (e.customizable === false) return [];
  return (
    await c.query<CustomFieldDef>(
      'select key, type, label, options from ui.custom_field where company_id = $1 and entity = $2 and archived_at is null',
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
  const all = modules.flatMap((m) => m.entities);
  const byName = new Map(all.map((e) => [e.name, e]));
  /** Nothing new hangs under an archived record (a sub-item under an archived task). */
  const liveRefs = async (c: PoolClient, e: EntityDef, x: Record<string, unknown>) => {
    for (const f of e.fields) {
      const target = f.type === 'ref' && f.ref ? byName.get(f.ref) : undefined;
      if (!target?.archivable || typeof x[f.key] !== 'string') continue;
      const r = await c.query(
        `select 1 from ${tableOf(target.name)} where id = $1 and company_id = $2 and archived_at is null for share`,
        [x[f.key], x['companyId']],
      );
      if (!r.rowCount) throw new EntityNotFound(`${target.label.en} not found (or archived)`);
    }
  };
  /** Archiving a record archives what hangs under it, with the same time, so restore brings back exactly those. */
  const childrenOf = (e: EntityDef) =>
    all.flatMap((ch) =>
      ch.archivable
        ? ch.fields
            .filter((f) => f.type === 'ref' && f.ref === e.name)
            .map((f) => ({ table: tableOf(ch.name), field: f.key }))
        : [],
    );
  for (const m of modules) {
    for (const e of m.entities) {
      checkEntity(e);
      if (!e.readonly)
        defineCommand(deps, {
          name: `${e.name}.create`,
          module: m.key,
          summary: `Create a ${e.label.en.toLowerCase()}.`,
          input: createSchema(e),
          operationKey: false,
          entity: e.name,
          handle: async (c: PoolClient, x, by) => {
            const defs = await customDefs(c, x.companyId, e);
            await liveRefs(c, e, x);
            await checkPeople(c, x.companyId, x['custom'] as Record<string, unknown>, defs);
            return createRow(c, e, x, by, defs);
          },
          recordId: (r) => r.id,
          after: (_r, x) => x,
        });
      if (!e.readonly)
        defineCommand(deps, {
          name: `${e.name}.update`,
          module: m.key,
          summary: `Update a ${e.label.en.toLowerCase()} (send only the fields to change).`,
          input: updateSchema(e),
          operationKey: false,
          entity: e.name,
          handle: async (c: PoolClient, x) => {
            const defs = await customDefs(c, x.companyId, e);
            await liveRefs(c, e, x);
            await checkPeople(c, x.companyId, x['custom'] as Record<string, unknown>, defs);
            return updateRow(c, e, x, defs);
          },
          recordId: (r) => r.id,
          after: (_r, x) => x,
        });
      if (e.archivable && !e.readonly)
        for (const [verb, what] of [
          ['archive', 'Archive a'],
          ['restore', 'Restore an archived'],
        ] as const)
          defineCommand(deps, {
            name: `${e.name}.${verb}`,
            module: m.key,
            summary: `${what} ${e.label.en.toLowerCase()} (archived records are hidden from lists, never deleted).`,
            input: z.object({ companyId: z.uuid(), id: z.uuid() }),
            operationKey: false,
            entity: e.name,
            handle: async (c: PoolClient, x) => {
              const table = tableOf(e.name);
              const before = await c.query<{ archived_at: Date | null }>(
                `select archived_at from ${table} where id = $1 and company_id = $2 for update`,
                [x.id, x.companyId],
              );
              const row = before.rows[0];
              if (!row) throw new EntityNotFound(`${e.label.en} not found`);
              const cascaded: string[] = [];
              if (verb === 'archive') {
                // Already archived: keep its time (its sub-items were archived with it).
                if (row.archived_at) return { id: x.id, cascaded: [] as string[] };
                await c.query(
                  `update ${table} set archived_at = now() where id = $1 and company_id = $2`,
                  [x.id, x.companyId],
                );
                for (const ch of childrenOf(e))
                  for (const r of (
                    await c.query<{ id: string }>(
                      `update ${ch.table} set archived_at = now() where company_id = $1 and "${ch.field}" = $2 and archived_at is null returning id`,
                      [x.companyId, x.id],
                    )
                  ).rows)
                    cascaded.push(`${ch.table}:${r.id}`);
              } else {
                if (!row.archived_at) return { id: x.id, cascaded: [] as string[] };
                // A sub-item comes back only under a live parent.
                const whole = await c.query<{ r: Record<string, unknown> }>(
                  `select to_jsonb(t) as r from ${table} t where id = $1 and company_id = $2`,
                  [x.id, x.companyId],
                );
                await liveRefs(c, e, { ...whole.rows[0]?.r, companyId: x.companyId });
                // Children archived at the parent's exact time (compared in SQL, to the microsecond).
                for (const ch of childrenOf(e))
                  for (const r of (
                    await c.query<{ id: string }>(
                      `update ${ch.table} set archived_at = null where company_id = $1 and "${ch.field}" = $2
                       and archived_at = (select archived_at from ${table} where id = $2 and company_id = $1) returning id`,
                      [x.companyId, x.id],
                    )
                  ).rows)
                    cascaded.push(`${ch.table}:${r.id}`);
                await c.query(
                  `update ${table} set archived_at = null where id = $1 and company_id = $2`,
                  [x.id, x.companyId],
                );
              }
              return { id: x.id, cascaded };
            },
            recordId: (r) => r.id,
            after: (r, x) => ({ ...x, cascaded: r.cascaded }),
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
          /** count=1 with a parent: just how many rows (the number on a sub-screen tab). */
          count: z.enum(['1']).optional(),
        }),
        run: async (c, p) =>
          p.count && p.parentField && p.parentId
            ? {
                count: await countRows(c, e, p.companyId, {
                  field: p.parentField,
                  id: p.parentId,
                }),
              }
            : listRows(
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

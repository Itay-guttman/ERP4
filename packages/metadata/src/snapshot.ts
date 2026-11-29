import type { PoolClient } from 'pg';

export interface EntitySnap {
  key: string;
  table: string;
  storage: 'system' | 'ext';
  isSystem: boolean;
  fields: Set<string>;
}

export interface MetaSnapshot {
  version: number;
  entities: Map<string, EntitySnap>;
  /** form key -> entity key and depth in its form tree (root = 1) */
  forms: Map<string, { entity: string; depth: number }>;
  /** child entity key -> parent entity key */
  parents: Map<string, string>;
}

/** Reads the live (non-archived) metadata. */
export async function loadSnapshot(client: PoolClient): Promise<MetaSnapshot> {
  const v = await client.query<{ version: number }>('select version from meta.state where id = 1');
  const e = await client.query<{
    id: string;
    key: string;
    table_name: string;
    storage: 'system' | 'ext';
    is_system: boolean;
  }>('select id, key, table_name, storage, is_system from meta.entity where archived_at is null');
  const f = await client.query<{ entity_id: string; key: string }>(
    'select entity_id, key from meta.field where archived_at is null',
  );
  const forms = await client.query<{ key: string; entity: string; depth: number }>(
    `with recursive tree as (
       select id, key, entity_id, 1 as depth from meta.form
        where parent_form_id is null and archived_at is null
       union all
       select f.id, f.key, f.entity_id, t.depth + 1 from meta.form f
         join tree t on f.parent_form_id = t.id
        where f.archived_at is null and t.depth < 16
     )
     select t.key, e.key as entity, t.depth from tree t join meta.entity e on e.id = t.entity_id`,
  );
  const rels = await client.query<{ child: string; parent: string }>(
    `select c.key as child, p.key as parent from meta.relation r
     join meta.entity c on c.id = r.child_entity_id join meta.entity p on p.id = r.parent_entity_id
     where r.archived_at is null`,
  );
  const byId = new Map<string, EntitySnap>();
  const entities = new Map<string, EntitySnap>();
  for (const row of e.rows) {
    const snap: EntitySnap = {
      key: row.key,
      table: row.table_name,
      storage: row.storage,
      isSystem: row.is_system,
      fields: new Set(),
    };
    byId.set(row.id, snap);
    entities.set(row.key, snap);
  }
  for (const row of f.rows) byId.get(row.entity_id)?.fields.add(row.key);
  return {
    version: v.rows[0]?.version ?? 0,
    entities,
    forms: new Map(forms.rows.map((r) => [r.key, { entity: r.entity, depth: r.depth }])),
    parents: new Map(rels.rows.map((r) => [r.child, r.parent])),
  };
}

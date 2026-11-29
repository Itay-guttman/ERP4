import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyAuditChain, withSession } from '../../kernel/src/index.ts';
import {
  createTestDb,
  seedSynthetic,
  type SeedResult,
  type TestDb,
} from '../../testing/src/index.ts';
import {
  applyChangeset,
  approveChangeset,
  ChangesetStateError,
  dryRunChangeset,
  proposeChangeset,
  rollbackChangeset,
} from './engine.ts';

let db: TestDb;
let seed: SeedResult;
const L = (he: string, en: string) => ({ he, en });

const treePlan = {
  title: 'Vendors with purchase orders and lines',
  operations: [
    {
      op: 'add_entity',
      entity: 'vendor',
      label: L('ספק', 'Vendor'),
      fields: [
        { key: 'name', type: 'short_text', label: L('שם', 'Name'), required: true },
        { key: 'rating', type: 'rating', label: L('דירוג', 'Rating') },
      ],
    },
    {
      op: 'add_child_entity',
      parent: 'vendor',
      entity: 'purchase_order',
      label: L('הזמנת רכש', 'Purchase order'),
      fields: [
        {
          key: 'state',
          type: 'status',
          label: L('סטטוס', 'Status'),
          options: {
            choices: [
              { key: 'open', he: 'פתוחה', en: 'Open' },
              { key: 'closed', he: 'סגורה', en: 'Closed' },
            ],
          },
        },
      ],
    },
    {
      op: 'add_child_entity',
      parent: 'purchase_order',
      entity: 'po_line',
      label: L('שורה', 'Line'),
      fields: [{ key: 'qty', type: 'integer', label: L('כמות', 'Qty'), required: true }],
    },
    { op: 'add_form', form: 'vendors', entity: 'vendor', label: L('ספקים', 'Vendors') },
    {
      op: 'add_form',
      form: 'vendor_pos',
      entity: 'purchase_order',
      label: L('הזמנות', 'Orders'),
      parentForm: 'vendors',
    },
    {
      op: 'add_form',
      form: 'po_lines',
      entity: 'po_line',
      label: L('שורות', 'Lines'),
      parentForm: 'vendor_pos',
    },
  ],
};

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
});
afterAll(async () => {
  await db.drop();
});

async function proposeApproveApply(plan: unknown): Promise<{ id: string; version: number }> {
  const p = await proposeChangeset(db.studioPool, {
    title: 't',
    source: 'prompt',
    plan,
    createdBy: seed.users.owner,
  });
  expect(p.issues).toEqual([]);
  const id = p.id as string;
  expect(await dryRunChangeset(db.studioPool, id)).toEqual({ ok: true });
  await approveChangeset(db.studioPool, id, seed.users.owner, p.planHash as string);
  const version = await applyChangeset(db.studioPool, id, seed.users.owner, p.planHash as string);
  return { id, version };
}

describe('changeset lifecycle (G1 core)', () => {
  let treeId: string;

  it('builds a 3-level form tree from a plan, and data is company-isolated', async () => {
    const { id, version } = await proposeApproveApply(treePlan);
    treeId = id;
    expect(version).toBe(1);
    const forms = await db.adminPool.query<{ key: string; parent: string | null }>(
      `select f.key, p.key as parent from meta.form f left join meta.form p on p.id = f.parent_form_id order by f.key`,
    );
    expect(forms.rows).toEqual([
      { key: 'po_lines', parent: 'vendor_pos' },
      { key: 'vendor_pos', parent: 'vendors' },
      { key: 'vendors', parent: null },
    ]);
    const il = seed.companies.il;
    const us = seed.companies.us;
    await withSession(db.pool, { principalId: seed.users.owner, companyIds: [il] }, async (c) => {
      const v = await c.query<{ id: string }>(
        "insert into ext.t_vendor (company_id, name, rating) values ($1, 'ספק הדגמה', 5) returning id",
        [il],
      );
      const po = await c.query<{ id: string }>(
        "insert into ext.t_purchase_order (company_id, vendor_id, state) values ($1, $2, 'open') returning id",
        [il, v.rows[0]?.id],
      );
      await c.query(
        'insert into ext.t_po_line (company_id, purchase_order_id, qty) values ($1, $2, 10)',
        [il, po.rows[0]?.id],
      );
    });
    const fromUs = await withSession(
      db.pool,
      { principalId: seed.users.owner, companyIds: [us] },
      (c) => c.query('select 1 from ext.t_vendor'),
    );
    expect(fromUs.rowCount).toBe(0);
    await expect(
      withSession(db.pool, { principalId: seed.users.owner, companyIds: [il] }, (c) =>
        c.query(
          "insert into ext.t_purchase_order (company_id, vendor_id, state) values ($1, gen_random_uuid(), 'bogus')",
          [il],
        ),
      ),
    ).rejects.toThrow();
  });

  it("a child row cannot point at another company's parent row", async () => {
    const il = seed.companies.il;
    const us = seed.companies.us;
    const ilVendor = await withSession(
      db.pool,
      { principalId: seed.users.owner, companyIds: [il] },
      async (c) =>
        (
          await c.query<{ id: string }>(
            "insert into ext.t_vendor (company_id, name) values ($1, 'IL vendor') returning id",
            [il],
          )
        ).rows[0]?.id,
    );
    await expect(
      withSession(db.pool, { principalId: seed.users.owner, companyIds: [us] }, (c) =>
        c.query(
          "insert into ext.t_purchase_order (company_id, vendor_id, state) values ($1, $2, 'open')",
          [us, ilVendor],
        ),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('never executes SQL stored on the changeset row', async () => {
    const p = await proposeChangeset(db.studioPool, {
      title: 't',
      source: 'api',
      plan: {
        title: 'x',
        operations: [{ op: 'add_entity', entity: 'carrier', label: L('מוביל', 'Carrier') }],
      },
      createdBy: seed.users.owner,
    });
    await dryRunChangeset(db.studioPool, p.id as string);
    await approveChangeset(db.studioPool, p.id as string, seed.users.owner, p.planHash as string);
    await db.adminPool.query(
      `update meta.changeset set ddl_up = '["create table core.pwned (x int)"]' where id = $1`,
      [p.id],
    );
    await applyChangeset(db.studioPool, p.id as string, seed.users.owner, p.planHash as string);
    const pwned = await db.adminPool.query(
      "select 1 from pg_tables where schemaname = 'core' and tablename = 'pwned'",
    );
    expect(pwned.rowCount).toBe(0);
    const carrier = await db.adminPool.query(
      "select 1 from pg_tables where schemaname = 'ext' and tablename = 't_carrier'",
    );
    expect(carrier.rowCount).toBe(1);
  });

  it('the runtime role cannot read or write changesets', async () => {
    await expect(
      withSession(
        db.pool,
        { principalId: seed.users.owner, companyIds: [seed.companies.il] },
        (c) => c.query("update meta.changeset set status = 'approved'"),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('adds a column to an existing table; required on an existing table is refused for now', async () => {
    await proposeApproveApply({
      title: 'Add tax ref',
      operations: [
        {
          op: 'add_field',
          entity: 'vendor',
          field: { key: 'tax_ref', type: 'short_text', label: L('ח.פ', 'Tax ref') },
        },
      ],
    });
    const col = await db.adminPool.query(
      "select 1 from information_schema.columns where table_schema = 'ext' and table_name = 't_vendor' and column_name = 'tax_ref'",
    );
    expect(col.rowCount).toBe(1);
    const p = await proposeChangeset(db.studioPool, {
      title: 't',
      source: 'click',
      plan: {
        title: 'x',
        operations: [
          {
            op: 'add_field',
            entity: 'vendor',
            field: { key: 'iban', type: 'short_text', label: L('IBAN', 'IBAN'), required: true },
          },
        ],
      },
      createdBy: seed.users.owner,
    });
    expect(p.status).toBe('rejected');
  });

  it('refuses stale or tampered approvals', async () => {
    const p = await proposeChangeset(db.studioPool, {
      title: 't',
      source: 'click',
      plan: {
        title: 'x',
        operations: [{ op: 'add_entity', entity: 'warehouse', label: L('מחסן', 'Warehouse') }],
      },
      createdBy: seed.users.owner,
    });
    await expect(
      approveChangeset(db.studioPool, p.id as string, seed.users.owner, p.planHash as string),
    ).rejects.toThrow(/dry-run/);
    expect(await dryRunChangeset(db.studioPool, p.id as string)).toEqual({ ok: true });
    await expect(
      approveChangeset(db.studioPool, p.id as string, seed.users.owner, 'deadbeef'),
    ).rejects.toBeInstanceOf(ChangesetStateError);
    await approveChangeset(
      db.studioPool,
      p.id as string,
      seed.users.owner,
      p.planHash as string,
      0,
    );
    await expect(
      applyChangeset(db.studioPool, p.id as string, seed.users.owner, p.planHash as string),
    ).rejects.toThrow(/expired/);
  });

  it('only the latest changeset can roll back, and rollback archives data instead of dropping it', async () => {
    await expect(rollbackChangeset(db.studioPool, treeId, seed.users.owner)).rejects.toThrow(
      /latest/,
    );
    // Roll back newest-first down to and including the tree.
    const applied = await db.adminPool.query<{ id: string }>(
      "select id from meta.changeset where status = 'applied' order by applied_version desc",
    );
    for (const r of applied.rows) await rollbackChangeset(db.studioPool, r.id, seed.users.owner);
    // Archived rows are kept: read them as the owning studio role inside the IL company context.
    const sc = await db.studioPool.connect();
    await sc.query('begin');
    await sc.query("select set_config('app.company_ids', $1, true)", [`{${seed.companies.il}}`]);
    const archived = await sc.query<{ n: number }>(
      'select count(*)::int as n from ext."t_vendor__archived_v1"',
    );
    await sc.query('commit');
    sc.release();
    expect(archived.rows[0]?.n).toBe(2);
    const live = await db.adminPool.query(
      "select 1 from meta.entity where key = 'vendor' and archived_at is null",
    );
    expect(live.rowCount).toBe(0);
    // The same key can be built again after a rollback.
    await proposeApproveApply(treePlan);
    expect(await verifyAuditChain(db.adminPool)).toBeNull();
  });

  it('rejects an invalid plan before any DDL exists', async () => {
    const p = await proposeChangeset(db.studioPool, {
      title: 't',
      source: 'prompt',
      plan: {
        title: 'x',
        operations: [
          {
            op: 'add_field',
            entity: 'nothing_here',
            field: { key: 'f1', type: 'integer', label: L('א', 'A') },
          },
        ],
      },
      createdBy: seed.users.owner,
    });
    expect(p.status).toBe('rejected');
    expect(p.preview).toBeNull();
  });
});

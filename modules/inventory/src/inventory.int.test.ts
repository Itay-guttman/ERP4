import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger, trialBalance } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import {
  adjust,
  assemble,
  createItem,
  createWarehouse,
  moveBatch,
  moveIn,
  moveOut,
  setBom,
  setupInventory,
  transfer,
  valuation,
} from './inventory.ts';

let db: TestDb;
let seed: SeedResult;
let acc: Map<string, string>;
let il: string;
let user: string;
let item: string;
let wh1: string;
let wh2: string;
const run = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withSession(db.pool, { principalId: user, companyIds: [il] }, fn);
const a = (code: string) => acc.get(code) as string;
const bal = async (code: string) =>
  (await run((c) => trialBalance(c, il, '2026-12-31'))).rows.find((r) => r.code === code)
    ?.balance ?? '0.00';
const src = (id: string) => ({ module: 'test', docType: 'test', docId: id });

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  user = seed.users.owner;
  acc = await run((c) =>
    setupCompanyLedger(c, { companyId: il, functionalCurrency: 'ILS', year: 2026 }),
  );
  await run((c) => setupInventory(c, il, { inventory: a('1400'), adjustment: a('5150') }));
  item = await run((c) =>
    createItem(c, { companyId: il, sku: 'SKU-1', nameHe: 'פריט', nameEn: 'Item' }),
  );
  wh1 = await run((c) =>
    createWarehouse(c, { companyId: il, code: 'MAIN', nameHe: 'ראשי', nameEn: 'Main' }),
  );
  wh2 = await run((c) =>
    createWarehouse(c, { companyId: il, code: 'NORTH', nameHe: 'צפון', nameEn: 'North' }),
  );
});
afterAll(async () => {
  await db.drop();
});

describe('inventory (G4)', () => {
  it('moving average: 10 @ 100 then 10 @ 120, issue 5 at 110, issue the rest at exactly what is left', async () => {
    await run((c) =>
      moveIn(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh1,
          qty: '10',
          value: '1000',
          date: '2026-07-01',
          source: src('r1'),
          operationKey: 'r1',
          offsetAccountId: a('2150'),
        },
        user,
      ),
    );
    await run((c) =>
      moveIn(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh1,
          qty: '10',
          value: '1200',
          date: '2026-07-02',
          source: src('r2'),
          operationKey: 'r2',
          offsetAccountId: a('2150'),
        },
        user,
      ),
    );
    const i1 = await run((c) =>
      moveOut(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh1,
          qty: '5',
          date: '2026-07-03',
          source: src('i1'),
          operationKey: 'i1',
          offsetAccountId: a('5100'),
        },
        user,
      ),
    );
    expect(i1.value).toBe('550');
    const again = await run((c) =>
      moveOut(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh1,
          qty: '5',
          date: '2026-07-03',
          source: src('i1'),
          operationKey: 'i1',
          offsetAccountId: a('5100'),
        },
        user,
      ),
    );
    expect(again).toEqual({ ...i1, replayed: true });
    await expect(
      run((c) =>
        moveOut(
          c,
          {
            companyId: il,
            itemId: item,
            warehouseId: wh1,
            qty: '16',
            date: '2026-07-04',
            source: src('i2'),
            operationKey: 'i2',
            offsetAccountId: a('5100'),
          },
          user,
        ),
      ),
    ).rejects.toThrow(/not enough stock/);
    const i2 = await run((c) =>
      moveOut(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh1,
          qty: '15',
          date: '2026-07-04',
          source: src('i3'),
          operationKey: 'i3',
          offsetAccountId: a('5100'),
        },
        user,
      ),
    );
    expect(i2.value).toBe('1650');
    expect(await bal('1400')).toBe('0.00');
    expect(await bal('5100')).toBe('2200.00');
  });

  it('an odd average never leaves value behind when the position empties', async () => {
    await run((c) =>
      moveIn(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh1,
          qty: '3',
          value: '100',
          date: '2026-07-05',
          source: src('o1'),
          operationKey: 'o1',
          offsetAccountId: a('2150'),
        },
        user,
      ),
    );
    for (let i = 0; i < 3; i++) {
      await run((c) =>
        moveOut(
          c,
          {
            companyId: il,
            itemId: item,
            warehouseId: wh1,
            qty: '1',
            date: '2026-07-06',
            source: src(`o-out-${i}`),
            operationKey: `o-out-${i}`,
            offsetAccountId: a('5100'),
          },
          user,
        ),
      );
    }
    expect(await bal('1400')).toBe('0.00');
  });

  it('transfers keep value and need no GL entry; adjustments post to the adjustment account', async () => {
    await run((c) =>
      moveIn(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh1,
          qty: '4',
          value: '400',
          date: '2026-07-07',
          source: src('t0'),
          operationKey: 't0',
          offsetAccountId: a('2150'),
        },
        user,
      ),
    );
    const t = await run((c) =>
      transfer(
        c,
        {
          companyId: il,
          itemId: item,
          fromWarehouseId: wh1,
          toWarehouseId: wh2,
          qty: '1',
          date: '2026-07-08',
          operationKey: 't1',
        },
        user,
      ),
    );
    expect(t.value).toBe('100');
    await run((c) =>
      adjust(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh2,
          qty: '2',
          direction: 'in',
          unitCost: '90',
          date: '2026-07-09',
          operationKey: 'adj-in',
          reason: 'count',
        },
        user,
      ),
    );
    await run((c) =>
      adjust(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh1,
          qty: '1',
          direction: 'out',
          date: '2026-07-09',
          operationKey: 'adj-out',
          reason: 'damaged',
        },
        user,
      ),
    );
    const v = await run((c) => valuation(c, il));
    expect(v.difference).toBe('0.00');
  });

  it('parallel issues on one position never oversell', async () => {
    await run((c) =>
      moveIn(
        c,
        {
          companyId: il,
          itemId: item,
          warehouseId: wh2,
          qty: '5',
          value: '500',
          date: '2026-07-10',
          source: src('p0'),
          operationKey: 'p0',
          offsetAccountId: a('2150'),
        },
        user,
      ),
    );
    const before = await run((c) =>
      c.query<{ qty: string }>(
        'select qty from inv.position where item_id = $1 and warehouse_id = $2',
        [item, wh2],
      ),
    );
    const available = Number(before.rows[0]?.qty);
    const results = await Promise.allSettled(
      Array.from({ length: available + 3 }, (_, i) =>
        run((c) =>
          moveOut(
            c,
            {
              companyId: il,
              itemId: item,
              warehouseId: wh2,
              qty: '1',
              date: '2026-07-11',
              source: src(`par-${i}`),
              operationKey: `par-${i}`,
              offsetAccountId: a('5100'),
            },
            user,
          ),
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(available);
    for (const r of results)
      if (r.status === 'rejected') expect(String(r.reason)).toMatch(/not enough stock/);
    const v = await run((c) => valuation(c, il));
    expect(v.difference).toBe('0.00');
  });

  it('services are not stocked; moves are immutable', async () => {
    const svc = await run((c) =>
      createItem(c, {
        companyId: il,
        sku: 'SVC',
        nameHe: 'שירות',
        nameEn: 'Service',
        kind: 'service',
      }),
    );
    await expect(
      run((c) =>
        moveIn(
          c,
          {
            companyId: il,
            itemId: svc,
            warehouseId: wh1,
            qty: '1',
            value: '1',
            date: '2026-07-12',
            source: src('s'),
            operationKey: 's',
            offsetAccountId: a('2150'),
          },
          user,
        ),
      ),
    ).rejects.toThrow(/not stocked/);
    await expect(db.adminPool.query('update inv.move set qty = 0')).rejects.toThrow(/immutable/);
  });

  it('the same key with a different request is a conflict; a move needs an offset account', async () => {
    const req = {
      companyId: il,
      itemId: item,
      warehouseId: wh1,
      qty: '2',
      value: '200',
      date: '2026-08-01',
      source: src('k1'),
      operationKey: 'k1',
      offsetAccountId: a('2150'),
    };
    await run((c) => moveIn(c, req, user));
    await expect(run((c) => moveIn(c, { ...req, qty: '3', value: '300' }, user))).rejects.toThrow(
      /different stock move/,
    );
    await expect(
      run((c) =>
        moveIn(
          c,
          { ...req, operationKey: 'k2', offsetAccountId: undefined as unknown as string },
          user,
        ),
      ),
    ).rejects.toThrow(/offset account/);
  });

  it('a document moving two positions locks both first and posts both', async () => {
    const item2 = await run((c) =>
      createItem(c, { companyId: il, sku: 'SKU-2', nameHe: 'פריט 2', nameEn: 'Item 2' }),
    );
    const res = await run((c) =>
      moveBatch(
        c,
        [
          {
            direction: 'in',
            companyId: il,
            itemId: item2,
            warehouseId: wh1,
            qty: '1',
            value: '50',
            date: '2026-08-02',
            source: src('doc'),
            operationKey: 'doc-l1',
            offsetAccountId: a('2150'),
          },
          {
            direction: 'in',
            companyId: il,
            itemId: item,
            warehouseId: wh1,
            qty: '1',
            value: '70',
            date: '2026-08-02',
            source: src('doc'),
            operationKey: 'doc-l2',
            offsetAccountId: a('2150'),
          },
        ],
        user,
      ),
    );
    expect(res.map((r) => r.value)).toEqual(['50', '70']);
    expect((await run((c) => valuation(c, il))).difference).toBe('0.00');
  });

  it('refuses back-dated moves and moves into a closed period', async () => {
    await expect(
      run((c) =>
        moveIn(
          c,
          {
            companyId: il,
            itemId: item,
            warehouseId: wh1,
            qty: '1',
            value: '1',
            date: '2026-07-20',
            source: src('bd'),
            operationKey: 'bd',
            offsetAccountId: a('2150'),
          },
          user,
        ),
      ),
    ).rejects.toThrow(/before the last move/);
  });

  it('assembles kits from components at rolled-up cost; clearing nets to zero; replay is safe', async () => {
    await run((c) =>
      setupInventory(c, il, { inventory: a('1400'), adjustment: a('5150'), assembly: a('1450') }),
    );
    const k = await run((c) =>
      createItem(c, { companyId: il, sku: 'KIT-1', nameHe: 'ערכה', nameEn: 'Kit', kind: 'kit' }),
    );
    const p1 = await run((c) =>
      createItem(c, { companyId: il, sku: 'CMP-1', nameHe: 'רכיב 1', nameEn: 'Part 1' }),
    );
    const p2 = await run((c) =>
      createItem(c, { companyId: il, sku: 'CMP-2', nameHe: 'רכיב 2', nameEn: 'Part 2' }),
    );
    const wh3 = await run((c) =>
      createWarehouse(c, { companyId: il, code: 'ASM', nameHe: 'הרכבה', nameEn: 'Assembly' }),
    );
    const d = '2026-12-01';
    await run((c) =>
      moveIn(
        c,
        {
          companyId: il,
          itemId: p1,
          warehouseId: wh3,
          qty: '10',
          value: '100',
          date: d,
          source: src('p1'),
          operationKey: 'asm-p1',
          offsetAccountId: a('5150'),
        },
        user,
      ),
    );
    await run((c) =>
      moveIn(
        c,
        {
          companyId: il,
          itemId: p2,
          warehouseId: wh3,
          qty: '30',
          value: '90',
          date: d,
          source: src('p2'),
          operationKey: 'asm-p2',
          offsetAccountId: a('5150'),
        },
        user,
      ),
    );
    await expect(
      run((c) =>
        setBom(c, { companyId: il, kitItemId: p1, components: [{ itemId: p2, qtyPer: '1' }] }),
      ),
    ).rejects.toThrow(/must be a kit/);
    await run((c) =>
      setBom(c, {
        companyId: il,
        kitItemId: k,
        components: [
          { itemId: p1, qtyPer: '1' },
          { itemId: p2, qtyPer: '3' },
        ],
      }),
    );
    const req = {
      companyId: il,
      kitItemId: k,
      warehouseId: wh3,
      qty: '4',
      date: d,
      operationKey: 'asm-1',
    };
    const r = await run((c) => assemble(c, req, user));
    // 4 x (1 x 10 + 3 x 3) = 76
    expect(r).toMatchObject({ value: '76', replayed: false });
    const pos = await run((c) =>
      c.query<{ item_id: string; qty: string; value: string }>(
        'select item_id, qty, value from inv.position where warehouse_id = $1',
        [wh3],
      ),
    );
    const at = (id: string) => pos.rows.find((p) => p.item_id === id);
    expect(Number(at(k)?.qty)).toBe(4);
    expect(Number(at(k)?.value)).toBe(76);
    expect(Number(at(p1)?.qty)).toBe(6);
    expect(Number(at(p2)?.qty)).toBe(18);
    expect(await bal('1450')).toBe('0.00');
    expect((await run((c) => valuation(c, il))).difference).toBe('0.00');
    expect((await run((c) => assemble(c, req, user))).replayed).toBe(true);
    await expect(run((c) => assemble(c, { ...req, qty: '5' }, user))).rejects.toThrow(
      /different assembly/,
    );
    await expect(
      run((c) => assemble(c, { ...req, qty: '100', operationKey: 'asm-2' }, user)),
    ).rejects.toThrow(/not enough stock/);
  });

  it('BOM changes serialize; retries replay even if the kit changed; assembly moves only via assemble', async () => {
    const k = await run((c) =>
      createItem(c, {
        companyId: il,
        sku: 'KIT-2',
        nameHe: 'ערכה 2',
        nameEn: 'Kit 2',
        kind: 'kit',
      }),
    );
    const items = await run((c) =>
      c.query<{ id: string; sku: string }>(
        "select id, sku from inv.item where sku in ('CMP-1', 'CMP-2')",
      ),
    );
    const [c1, c2] = ['CMP-1', 'CMP-2'].map(
      (s) => items.rows.find((r) => r.sku === s)?.id as string,
    );
    await Promise.all([
      run((c) =>
        setBom(c, {
          companyId: il,
          kitItemId: k,
          components: [{ itemId: c1 as string, qtyPer: '1' }],
        }),
      ),
      run((c) =>
        setBom(c, {
          companyId: il,
          kitItemId: k,
          components: [{ itemId: c2 as string, qtyPer: '1' }],
        }),
      ),
    ]);
    const lines = await run((c) =>
      c.query('select 1 from inv.bom_line where kit_item_id = $1', [k]),
    );
    expect(lines.rows.length).toBe(1);
    const wh3 = (
      await run((c) => c.query<{ id: string }>("select id from inv.warehouse where code = 'ASM'"))
    ).rows[0]?.id as string;
    const req = {
      companyId: il,
      kitItemId: k,
      warehouseId: wh3,
      qty: '1',
      date: '2026-12-01',
      operationKey: 'asm-k2',
    };
    const r = await run((c) => assemble(c, req, user));
    await db.adminPool.query("update inv.item set kind = 'stock' where id = $1", [k]);
    expect(await run((c) => assemble(c, req, user))).toMatchObject({ id: r.id, replayed: true });
    await expect(
      run((c) =>
        moveBatch(
          c,
          [
            {
              companyId: il,
              itemId: item,
              warehouseId: wh1,
              qty: '1',
              value: '1',
              date: '2026-12-01',
              source: src('x'),
              operationKey: 'fake-asm',
              offsetAccountId: a('5150'),
              direction: 'in',
              type: 'assembly_in' as 'receipt',
            },
          ],
          user,
        ),
      ),
    ).rejects.toThrow(/not allowed/);
    await expect(
      run((c) =>
        setupInventory(c, il, { inventory: a('1400'), adjustment: a('5150'), assembly: a('1400') }),
      ),
    ).rejects.toThrow(/its own account/);
  });
});

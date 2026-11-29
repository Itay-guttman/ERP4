import fc from 'fast-check';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '@erp4/kernel';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { realizedFx, revalue, saveRate } from './fx.ts';
import { post, reverse, PostingError } from './post.ts';
import { balanceSheet, profitAndLoss, trialBalance } from './reports.ts';
import { closePeriod, setupCompanyLedger } from './setup.ts';

let db: TestDb;
let seed: SeedResult;
let acc: Map<string, string>;
let il: string;
let user: string;
let opKey = 0;
const key = () => `op-${++opKey}`;

const run = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withSession(db.pool, { principalId: user, companyIds: [il] }, fn);
const a = (code: string): string => acc.get(code) as string;

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  user = seed.users.owner;
  acc = await run((c) =>
    setupCompanyLedger(c, { companyId: il, functionalCurrency: 'ILS', year: 2026 }),
  );
  // Rates are reference data written by the import job (owner side), not by tenants.
  const admin = await db.adminPool.connect();
  await saveRate(admin, {
    date: '2026-03-01',
    from: 'USD',
    to: 'ILS',
    type: 'spot',
    rate: '3.60',
    source: 'test',
  });
  await saveRate(admin, {
    date: '2026-03-31',
    from: 'USD',
    to: 'ILS',
    type: 'closing',
    rate: '3.70',
    source: 'test',
  });
  admin.release();
});
afterAll(async () => {
  await db.drop();
});

const usd = (value: string) => ({
  value,
  type: 'spot' as const,
  source: 'test',
  date: '2026-03-01',
});

describe('ledger.post', () => {
  it('posts a balanced ILS entry with a gapless number and replays the same operation key', async () => {
    const req = {
      companyId: il,
      operationKey: 'capital-1',
      accountingDate: '2026-01-05',
      source: { module: 'test', docType: 'manual', docId: '1' },
      lines: [
        { accountId: a('1200'), side: 'debit' as const, amount: '100000.00', currency: 'ILS' },
        { accountId: a('3100'), side: 'credit' as const, amount: '100000.00', currency: 'ILS' },
      ],
    };
    const first = await run((c) => post(c, req, user));
    const again = await run((c) => post(c, req, user));
    expect(again).toEqual({ ...first, replayed: true });
    expect(first.entryNo).toBe(1);
    await expect(
      run((c) =>
        post(
          c,
          {
            ...req,
            lines: [
              { ...req.lines[0]!, amount: '1.00' },
              { ...req.lines[1]!, amount: '1.00' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/different posting/);
  });

  it('rejects unbalanced entries, missing rates, foreign accounts and wrong decimals', async () => {
    const base = {
      companyId: il,
      accountingDate: '2026-01-06',
      source: { module: 'test', docType: 'manual', docId: 'x' },
    };
    await expect(
      run((c) =>
        post(
          c,
          {
            ...base,
            operationKey: key(),
            lines: [
              { accountId: a('1200'), side: 'debit', amount: '10.00', currency: 'ILS' },
              { accountId: a('4100'), side: 'credit', amount: '9.00', currency: 'ILS' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/does not balance/);
    await expect(
      run((c) =>
        post(
          c,
          {
            ...base,
            operationKey: key(),
            lines: [
              { accountId: a('1210'), side: 'debit', amount: '10.00', currency: 'USD' },
              { accountId: a('4100'), side: 'credit', amount: '36.00', currency: 'ILS' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/exchange rate is required/);
    await expect(
      run((c) =>
        post(
          c,
          {
            ...base,
            operationKey: key(),
            lines: [
              { accountId: a('1210'), side: 'debit', amount: '10.00', currency: 'ILS' },
              { accountId: a('4100'), side: 'credit', amount: '10.00', currency: 'ILS' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/only accepts USD/);
    await expect(
      run((c) =>
        post(
          c,
          {
            ...base,
            operationKey: key(),
            lines: [
              { accountId: a('1200'), side: 'debit', amount: '10.001', currency: 'ILS' },
              { accountId: a('4100'), side: 'credit', amount: '10.001', currency: 'ILS' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/decimal places/);
  });

  it('the database refuses unbalanced or edited entries even without ledger.post', async () => {
    await expect(
      run(async (c) => {
        const p = await c.query<{ id: string }>(
          "select id from ledger.period where company_id = $1 and starts_on = '2026-01-01'",
          [il],
        );
        const e = await c.query<{ id: string }>(
          `insert into ledger.journal_entry (company_id, entry_no, operation_key, request_hash, accounting_date, period_id,
             functional_currency, source_module, source_doc_type, source_doc_id, posted_by)
           values ($1, 999, 'raw', 'h', '2026-01-07', $2, 'ILS', 'raw', 'raw', '1', $3) returning id`,
          [il, p.rows[0]?.id, user],
        );
        await c.query(
          `insert into ledger.journal_line (entry_id, company_id, line_no, account_id, debit_txn, credit_txn, txn_currency, rate, rate_type, rate_source, rate_date, debit_func, credit_func)
           values ($1, $2, 1, $3, 5, 0, 'ILS', 1, 'spot', 'x', '2026-01-07', 5, 0),
                  ($1, $2, 2, $4, 0, 4, 'ILS', 1, 'spot', 'x', '2026-01-07', 0, 4)`,
          [e.rows[0]?.id, il, a('1200'), a('4100')],
        );
      }),
    ).rejects.toThrow(/does not balance/);
    // The runtime role has no UPDATE/DELETE at all; even the owner is stopped by the trigger.
    await expect(
      run((c) => c.query('update ledger.journal_line set memo = $1', ['edited'])),
    ).rejects.toThrow(/permission denied/);
    await expect(
      db.adminPool.query('update ledger.journal_line set memo = $1', ['edited']),
    ).rejects.toThrow(/immutable/);
    await expect(db.adminPool.query('delete from ledger.journal_entry')).rejects.toThrow(
      /immutable/,
    );
  });

  it('golden case: $100 bill at 3.60, paid ₪370, gives ₪10 realized FX loss', async () => {
    const bill = await run((c) =>
      post(
        c,
        {
          companyId: il,
          operationKey: 'bill-100',
          accountingDate: '2026-03-01',
          source: { module: 'ap', docType: 'vendor_bill', docId: 'B-100' },
          lines: [
            {
              accountId: a('5200'),
              side: 'debit',
              amount: '100.00',
              currency: 'USD',
              rate: usd('3.60'),
            },
            {
              accountId: a('2110'),
              side: 'credit',
              amount: '100.00',
              currency: 'USD',
              rate: usd('3.60'),
            },
          ],
        },
        user,
      ),
    );
    const loss = realizedFx({ itemFunctional: '360.00', settledFunctional: '370.00' });
    expect(loss.toFixed(2)).toBe('10.00');
    await run((c) =>
      post(
        c,
        {
          companyId: il,
          operationKey: 'pay-100',
          accountingDate: '2026-03-10',
          source: { module: 'ap', docType: 'payment', docId: 'P-100' },
          lines: [
            {
              accountId: a('2110'),
              side: 'debit',
              amount: '100.00',
              currency: 'USD',
              rate: usd('3.70'),
              functionalAmount: '360.00',
            },
            { accountId: a('6900'), side: 'debit', amount: loss.toFixed(2), currency: 'ILS' },
            { accountId: a('1200'), side: 'credit', amount: '370.00', currency: 'ILS' },
          ],
        },
        user,
      ),
    );
    const lines = await run((c) =>
      c.query(
        'select debit_func, credit_func from ledger.journal_line where entry_id = $1 order by line_no',
        [bill.id],
      ),
    );
    expect(lines.rows).toEqual([
      { debit_func: '360.000000', credit_func: '0.000000' },
      { debit_func: '0.000000', credit_func: '360.000000' },
    ]);
    const tb = await run((c) => trialBalance(c, il, '2026-03-31'));
    const row = (code: string) => tb.rows.find((r) => r.code === code)?.balance;
    expect(row('2110')).toBe('0.00');
    expect(row('6900')).toBe('10.00');
  });

  it('reverses with a linked mirror entry, once only', async () => {
    const e = await run((c) =>
      post(
        c,
        {
          companyId: il,
          operationKey: 'to-reverse',
          accountingDate: '2026-02-02',
          source: { module: 'test', docType: 'manual', docId: 'R1' },
          lines: [
            { accountId: a('6100'), side: 'debit', amount: '50.00', currency: 'ILS' },
            { accountId: a('1100'), side: 'credit', amount: '50.00', currency: 'ILS' },
          ],
        },
        user,
      ),
    );
    await run((c) =>
      reverse(c, e.id, { operationKey: 'rev-1', accountingDate: '2026-02-03' }, user),
    );
    await expect(
      run((c) => reverse(c, e.id, { operationKey: 'rev-2', accountingDate: '2026-02-04' }, user)),
    ).rejects.toThrow();
    const tb = await run((c) => trialBalance(c, il, '2026-02-28'));
    expect(tb.rows.find((r) => r.code === '6100')?.balance ?? '0.00').toBe('0.00');
  });

  it('revalues open USD balances at the closing rate and auto-reverses next day', async () => {
    // Open USD receivable of $200 at 3.60 = ₪720; closing 3.70 -> ₪740, unrealized gain ₪20.
    await run((c) =>
      post(
        c,
        {
          companyId: il,
          operationKey: 'inv-200',
          accountingDate: '2026-03-05',
          source: { module: 'ar', docType: 'invoice', docId: 'I-200' },
          lines: [
            {
              accountId: a('1310'),
              side: 'debit',
              amount: '200.00',
              currency: 'USD',
              rate: usd('3.60'),
            },
            {
              accountId: a('4100'),
              side: 'credit',
              amount: '200.00',
              currency: 'USD',
              rate: usd('3.60'),
            },
          ],
        },
        user,
      ),
    );
    const r = await run((c) =>
      revalue(c, { companyId: il, periodEnd: '2026-03-31', postedBy: user }),
    );
    expect(r.entry && r.reversal).toBeTruthy();
    const march = await run((c) => trialBalance(c, il, '2026-03-31'));
    expect(march.rows.find((x) => x.code === '1310')?.balance).toBe('740.00');
    expect(march.rows.find((x) => x.code === '6910')?.balance).toBe('-20.00');
    const april = await run((c) => trialBalance(c, il, '2026-04-01'));
    expect(april.rows.find((x) => x.code === '1310')?.balance).toBe('720.00');
  });

  it('closed periods reject postings and do not reopen', async () => {
    await run((c) => closePeriod(c, il, '2026-01-01', user));
    await expect(
      run((c) =>
        post(
          c,
          {
            companyId: il,
            operationKey: key(),
            accountingDate: '2026-01-20',
            source: { module: 'test', docType: 'manual', docId: 'late' },
            lines: [
              { accountId: a('6100'), side: 'debit', amount: '1.00', currency: 'ILS' },
              { accountId: a('1100'), side: 'credit', amount: '1.00', currency: 'ILS' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toBeInstanceOf(PostingError);
    await expect(
      run((c) =>
        c.query(
          "update ledger.period set status = 'open' where company_id = $1 and starts_on = '2026-01-01'",
          [il],
        ),
      ),
    ).rejects.toThrow(/does not reopen/);
  });

  it('a posted entry never grows: later transactions cannot add lines', async () => {
    const e = await run((c) =>
      post(
        c,
        {
          companyId: il,
          operationKey: 'grow-1',
          accountingDate: '2026-04-03',
          source: { module: 'test', docType: 'manual', docId: 'G1' },
          lines: [
            { accountId: a('6100'), side: 'debit', amount: '5.00', currency: 'ILS' },
            { accountId: a('1100'), side: 'credit', amount: '5.00', currency: 'ILS' },
          ],
        },
        user,
      ),
    );
    await expect(
      run((c) =>
        c.query(
          `insert into ledger.journal_line (entry_id, company_id, line_no, account_id, debit_txn, credit_txn, txn_currency, rate, rate_type, rate_source, rate_date, debit_func, credit_func)
           values ($1, $2, 3, $3, 100, 0, 'ILS', 1, 'spot', 'x', '2026-04-03', 100, 0), ($1, $2, 4, $4, 0, 100, 'ILS', 1, 'spot', 'x', '2026-04-03', 0, 100)`,
          [e.id, il, a('6100'), a('1100')],
        ),
      ),
    ).rejects.toThrow(/while their entry is being posted/);
  });

  it('reversals only through reverse(), and never across companies', async () => {
    const us = seed.companies.us;
    await expect(
      run((c) =>
        post(
          c,
          {
            companyId: il,
            operationKey: key(),
            accountingDate: '2026-04-04',
            reversalOfId: '00000000-0000-4000-8000-000000000001',
            source: { module: 'test', docType: 'manual', docId: 'fake-rev' },
            lines: [
              { accountId: a('6100'), side: 'debit', amount: '1.00', currency: 'ILS' },
              { accountId: a('1100'), side: 'credit', amount: '1.00', currency: 'ILS' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/use reverse/);
    expect(us).toBeTruthy();
  });

  it('an entry with an FX rounding line can be reversed', async () => {
    // 10.01 USD vs 5.00 + 5.01 at 3.333: 33.36 vs 16.67 + 16.70 = 33.37, so a 0.01 rounding line is added.
    const r = { value: '3.333', type: 'spot' as const, source: 'test', date: '2026-04-05' };
    const e = await run((c) =>
      post(
        c,
        {
          companyId: il,
          operationKey: 'round-1',
          accountingDate: '2026-04-05',
          source: { module: 'test', docType: 'manual', docId: 'RND' },
          lines: [
            { accountId: a('1300'), side: 'debit', amount: '10.01', currency: 'USD', rate: r },
            { accountId: a('4100'), side: 'credit', amount: '5.00', currency: 'USD', rate: r },
            { accountId: a('4100'), side: 'credit', amount: '5.01', currency: 'USD', rate: r },
          ],
        },
        user,
      ),
    );
    const rounding = await run((c) =>
      c.query("select 1 from ledger.journal_line where entry_id = $1 and memo = 'FX rounding'", [
        e.id,
      ]),
    );
    expect(rounding.rowCount).toBe(1);
    await run((c) =>
      reverse(c, e.id, { operationKey: 'round-1-rev', accountingDate: '2026-04-06' }, user),
    );
  });

  it("cannot reverse another company's entry", async () => {
    const us = seed.companies.us;
    const e = await withSession(db.pool, { principalId: user, companyIds: [il] }, (c) =>
      c.query<{ id: string }>(
        "select id from ledger.journal_entry where operation_key = 'capital-1'",
      ),
    );
    await expect(
      withSession(db.pool, { principalId: user, companyIds: [us] }, (c) =>
        reverse(
          c,
          e.rows[0]?.id as string,
          { operationKey: 'x-rev', accountingDate: '2026-04-06' },
          user,
        ),
      ),
    ).rejects.toThrow(/not found/);
  });

  it('two clients with the same operation key post once', async () => {
    const req = {
      companyId: il,
      operationKey: 'race-1',
      accountingDate: '2026-04-02',
      source: { module: 'test', docType: 'manual', docId: 'race' },
      lines: [
        { accountId: a('6100'), side: 'debit' as const, amount: '7.00', currency: 'ILS' },
        { accountId: a('1100'), side: 'credit' as const, amount: '7.00', currency: 'ILS' },
      ],
    };
    const [x, y] = await Promise.all([
      run((c) => post(c, req, user)),
      run((c) => post(c, req, user)),
    ]);
    // Both callers get the same entry: one posted it, the other replayed it.
    expect(x.id).toBe(y.id);
    expect([x.replayed, y.replayed].sort()).toEqual([false, true]);
    const count = await run((c) =>
      c.query("select 1 from ledger.journal_entry where operation_key = 'race-1'"),
    );
    expect(count.rowCount).toBe(1);
  });
});

describe('ledger properties (G2)', () => {
  it('random balanced multi-currency postings always balance; TB and balance sheet tie out', async () => {
    // Accounts without a currency restriction, so both ILS and USD lines are allowed.
    const codes = ['1100', '1300', '1400', '2100', '4100', '5100', '6100'];
    const ilsAmount = fc.integer({ min: 1, max: 5_000_000 }).map((n) => (n / 100).toFixed(2));
    const posting = fc.record({
      debitCode: fc.constantFrom(...codes),
      creditCode: fc.constantFrom(...codes),
      amount: ilsAmount,
      usd: fc.boolean(),
      rate: fc.integer({ min: 300, max: 420 }).map((n) => (n / 100).toFixed(2)),
      day: fc.integer({ min: 1, max: 28 }),
    });
    let n = 0;
    await fc.assert(
      fc.asyncProperty(posting, async (p) => {
        n++;
        const date = `2026-05-${String(p.day).padStart(2, '0')}`;
        const lines = p.usd
          ? [
              {
                accountId: a(p.debitCode),
                side: 'debit' as const,
                amount: p.amount,
                currency: 'USD',
                rate: { ...usd(p.rate), date },
              },
              {
                accountId: a(p.creditCode),
                side: 'credit' as const,
                amount: p.amount,
                currency: 'USD',
                rate: { ...usd(p.rate), date },
              },
            ]
          : [
              {
                accountId: a(p.debitCode),
                side: 'debit' as const,
                amount: p.amount,
                currency: 'ILS',
              },
              {
                accountId: a(p.creditCode),
                side: 'credit' as const,
                amount: p.amount,
                currency: 'ILS',
              },
            ];
        await run((c) =>
          post(
            c,
            {
              companyId: il,
              operationKey: `prop-${n}`,
              accountingDate: date,
              source: { module: 'prop', docType: 'random', docId: String(n) },
              lines,
            },
            user,
          ),
        );
      }),
      { numRuns: Number(process.env['ERP4_PROPERTY_RUNS'] ?? 300) },
    );
    const tb = await run((c) => trialBalance(c, il, '2026-12-31'));
    expect(tb.totalDebit).toBe(tb.totalCredit);
    const bs = await run((c) => balanceSheet(c, il, '2026-12-31'));
    expect(bs.balanced).toBe(true);
    const pl = await run((c) => profitAndLoss(c, il, '2026-01-01', '2026-12-31'));
    expect(pl.profit).toBe(bs.currentEarnings);
  }, 120_000);
});

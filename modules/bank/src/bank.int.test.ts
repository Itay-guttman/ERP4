import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '@erp4/kernel';
import { closePeriod, post, setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import {
  autoMatch,
  importStatement,
  matchManually,
  parseStatementCsv,
  reconciliation,
  unmatch,
} from './bank.ts';

let db: TestDb;
let seed: SeedResult;
let acc: Map<string, string>;
let il: string;
let user: string;
const run = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withSession(db.pool, { principalId: user, companyIds: [il] }, fn);
const a = (code: string) => acc.get(code) as string;
const pair = (
  key: string,
  date: string,
  dr: string,
  cr: string,
  amount: string,
  currency = 'ILS',
) =>
  run((c) =>
    post(
      c,
      {
        companyId: il,
        operationKey: key,
        accountingDate: date,
        source: { module: 'test', docType: 'manual', docId: key },
        lines: [
          {
            accountId: a(dr),
            side: 'debit',
            amount,
            currency,
            ...(currency === 'ILS'
              ? {}
              : { rate: { value: '3.6', type: 'spot' as const, source: 't', date } }),
          },
          {
            accountId: a(cr),
            side: 'credit',
            amount,
            currency,
            ...(currency === 'ILS'
              ? {}
              : { rate: { value: '3.6', type: 'spot' as const, source: 't', date } }),
          },
        ],
      },
      user,
    ),
  );

const JUNE = [
  'date,description,amount,reference',
  '2026-06-01,"Capital, initial",1000.00,DEP1',
  '02/06/2026,Payment to supplier,-200.00,CHQ7',
  '2026-06-30,Bank fee,-10.00,',
].join('\n');
const JULY = [
  'date,description,amount,reference',
  '2026-07-02,Cheque 88 cleared,-55.00,CHQ88',
  '2026-07-15,Interest,3.00,',
].join('\n');

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  user = seed.users.owner;
  acc = await run((c) =>
    setupCompanyLedger(c, { companyId: il, functionalCurrency: 'ILS', year: 2026 }),
  );
  await pair('cap', '2026-06-01', '1200', '3100', '1000.00');
  await pair('pay', '2026-06-03', '2100', '1200', '200.00');
  await pair('chq88', '2026-06-29', '6100', '1200', '55.00'); // cleared on the July statement
  await pair('usd-noise', '2026-06-02', '1210', '3100', '200.00', 'USD'); // other currency, other account
});
afterAll(async () => {
  await db.drop();
});

describe('bank reconciliation (G3)', () => {
  let june: string;

  it('parses quoted fields and both date formats, and rejects impossible dates', () => {
    const rows = parseStatementCsv(JUNE);
    expect(rows.map((r) => [r.valueDate, r.amount])).toEqual([
      ['2026-06-01', '1000'],
      ['2026-06-02', '-200'],
      ['2026-06-30', '-10'],
    ]);
    expect(rows[0]?.description).toBe('Capital, initial');
    expect(() => parseStatementCsv('date,d,a\n31/02/2026,x,1')).toThrow(/unreadable date/);
    expect(() => parseStatementCsv('date,d,a\n2026-01-01,x,"1,234.50"')).toThrow(/thousands/);
  });

  it('refuses non-bank accounts, bad totals, a missing first flag and re-saved duplicates', async () => {
    const base = {
      companyId: il,
      periodStart: '2026-06-01',
      statementDate: '2026-06-30',
      openingBalance: '0',
      closingBalance: '790.00',
      csv: JUNE,
    };
    await expect(
      run((c) => importStatement(c, { ...base, bankAccountId: a('1300'), isFirst: true }, user)),
    ).rejects.toThrow(/not a bank account/);
    await expect(
      run((c) =>
        importStatement(
          c,
          { ...base, bankAccountId: a('1200'), closingBalance: '800.00', isFirst: true },
          user,
        ),
      ),
    ).rejects.toThrow(/does not add up/);
    await expect(
      run((c) => importStatement(c, { ...base, bankAccountId: a('1200') }, user)),
    ).rejects.toThrow(/isFirst/);
    june = (
      await run((c) =>
        importStatement(c, { ...base, bankAccountId: a('1200'), isFirst: true }, user),
      )
    ).id;
    const resaved = JUNE.replace(/\n/g, '\r\n').replace('Bank fee', 'Bank   fee') + '\n';
    await expect(
      run((c) => importStatement(c, { ...base, bankAccountId: a('1200'), csv: resaved }, user)),
    ).rejects.toThrow(/already imported|already has/);
  });

  it('June: matches what cleared, lists the uncleared cheque and the unbooked fee, difference zero', async () => {
    expect(await run((c) => autoMatch(c, il, june, user))).toBe(2);
    const rec = await run((c) => reconciliation(c, il, june));
    expect(rec.unmatchedOnStatement.map((r) => r.amount)).toEqual(['-10.000000']);
    expect(rec.unmatchedInBooks.map((r) => r.amount)).toEqual(['-55.000000']);
    expect(rec.difference).toBe('0.00');
  });

  it('July chains to June; matching the cheque in July does not change June after the fact', async () => {
    const base = {
      companyId: il,
      bankAccountId: a('1200'),
      statementDate: '2026-07-31',
      closingBalance: '738.00',
      csv: JULY,
    };
    await expect(
      run((c) =>
        importStatement(c, { ...base, openingBalance: '700.00', closingBalance: '648.00' }, user),
      ),
    ).rejects.toThrow(/does not continue/);
    const july = (await run((c) => importStatement(c, { ...base, openingBalance: '790.00' }, user)))
      .id;
    // The cheque is 3 days from its July line, so it matches manually (outside the ±3 day auto window).
    const sl = await run((c) =>
      c.query<{ id: string }>(
        "select id from bank.statement_line where description = 'Cheque 88 cleared'",
      ),
    );
    const jl = await run((c) =>
      c.query<{ id: string }>(
        "select jl.id from ledger.journal_line jl join ledger.journal_entry je on je.id = jl.entry_id where je.operation_key = 'chq88' and jl.account_id = $1",
        [a('1200')],
      ),
    );
    await run((c) =>
      matchManually(c, il, sl.rows[0]?.id as string, jl.rows[0]?.id as string, user),
    );
    expect((await run((c) => reconciliation(c, il, june))).difference).toBe('0.00');
    const rec = await run((c) => reconciliation(c, il, july));
    expect(rec.unmatchedOnStatement.map((r) => r.amount).sort()).toEqual([
      '-10.000000',
      '3.000000',
    ]);
    expect(rec.difference).toBe('0.00');
  });

  it('a first statement with a non-zero opening ignores ledger lines from before its period', async () => {
    // USD account 1210: $200 booked 2026-06-02 (before this statement's period), statement starts 2026-08-01.
    const csv = ['date,description,amount', '2026-08-03,Deposit,200.00'].join('\n');
    const st = await run((c) =>
      importStatement(
        c,
        {
          companyId: il,
          bankAccountId: a('1210'),
          periodStart: '2026-08-01',
          statementDate: '2026-08-31',
          openingBalance: '200.00',
          closingBalance: '400.00',
          isFirst: true,
          csv,
        },
        user,
      ),
    );
    await pair('usd-aug', '2026-08-03', '1210', '3100', '200.00', 'USD');
    expect(await run((c) => autoMatch(c, il, st.id, user))).toBe(1);
    expect((await run((c) => reconciliation(c, il, st.id))).difference).toBe('0.00');
    const old = await run((c) =>
      c.query<{ id: string }>(
        "select jl.id from ledger.journal_line jl join ledger.journal_entry je on je.id = jl.entry_id where je.operation_key = 'usd-noise' and jl.account_id = $1",
        [a('1210')],
      ),
    );
    const csv2 = ['date,description,amount', '2026-09-01,Late,200.00'].join('\n');
    const st2 = await run((c) =>
      importStatement(
        c,
        {
          companyId: il,
          bankAccountId: a('1210'),
          statementDate: '2026-09-30',
          openingBalance: '400.00',
          closingBalance: '600.00',
          csv: csv2,
        },
        user,
      ),
    );
    const sl = await run((c) =>
      c.query<{ id: string }>('select id from bank.statement_line where statement_id = $1', [
        st2.id,
      ]),
    );
    await expect(
      run((c) => matchManually(c, il, sl.rows[0]?.id as string, old.rows[0]?.id as string, user)),
    ).rejects.toThrow(/another account|different amount/);
  });

  it("unmatching is refused once the ledger line's period is closed", async () => {
    const sl = await run((c) =>
      c.query<{ id: string }>(
        "select id from bank.statement_line where description = 'Payment to supplier'",
      ),
    );
    await run((c) => closePeriod(c, il, '2026-06-01', user));
    await expect(run((c) => unmatch(c, il, sl.rows[0]?.id as string, user))).rejects.toThrow(
      /closed period/,
    );
  });
});

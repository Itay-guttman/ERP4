import type { PoolClient } from 'pg';
import { z } from 'zod';
import { defineCommand, type Deps } from './api-surface.ts';

/**
 * The archive of the previous system (Priority, from its unified file): past documents with their
 * lines, and every journal line. Read only for people: these commands only load it (a migration
 * step), and loading again updates the same rows by their key in the old system. Nothing here
 * posts to the books or to VAT.
 */

const amount = z
  .string()
  .regex(/^-?\d{1,15}(\.\d{1,6})?$/)
  .nullish();
const day = z.iso.date().nullish();
const short = (n: number) => z.string().trim().max(n).nullish();

/**
 * Sales and receipt document types of the unified file (מבנה אחיד 1.31), by code, in Hebrew and
 * English. The archive stores the Hebrew name (as before); screens show the name by the app's
 * language from the form's options (forms.ts, arch.document).
 */
export const DOC_TYPES: Record<string, { he: string; en: string }> = {
  '100': { he: 'הזמנה', en: 'Order' },
  '200': { he: 'תעודת משלוח', en: 'Delivery note' },
  '210': { he: 'תעודת החזרה', en: 'Return note' },
  '300': { he: 'חשבונית / חשבונית עסקה', en: 'Invoice / pro-forma invoice' },
  '305': { he: 'חשבונית מס', en: 'Tax invoice' },
  '310': { he: 'חשבונית ריכוז', en: 'Summary invoice' },
  '320': { he: 'חשבונית מס קבלה', en: 'Tax invoice / receipt' },
  '330': { he: 'חשבונית מס זיכוי', en: 'Tax credit invoice' },
  '340': { he: 'חשבונית שריון', en: 'Reservation invoice' },
  '345': { he: 'חשבונית סוכן', en: 'Agent invoice' },
  '400': { he: 'קבלה', en: 'Receipt' },
  '405': { he: 'קבלה על תרומות', en: 'Donation receipt' },
  '410': { he: 'יציאה מקופה', en: 'Cash withdrawal' },
  '420': { he: 'הפקדה בבנק', en: 'Bank deposit' },
  '500': { he: 'הזמנת רכש', en: 'Purchase order' },
  '600': { he: 'יבוא', en: 'Import' },
  '700': { he: 'יצוא', en: 'Export' },
  '710': { he: 'יצוא (חשבונית)', en: 'Export (invoice)' },
  '800': { he: 'כניסה למלאי', en: 'Stock receipt' },
  '810': { he: 'יציאה מהמלאי', en: 'Stock issue' },
  '820': { he: 'העברה בין מחסנים', en: 'Warehouse transfer' },
  '830': { he: 'עדכון ספירה', en: 'Stock count update' },
  '840': { he: 'יציאה מייצור', en: 'Production output' },
  '900': { he: 'מסמך אחר', en: 'Other document' },
};

const documentInput = z.object({
  companyId: z.uuid(),
  source: z.string().trim().min(1).max(60),
  documents: z
    .array(
      z.object({
        type: z.string().trim().min(1).max(10),
        number: z.string().trim().min(1).max(60),
        date: day,
        partyKey: short(60),
        partyName: short(200),
        vatId: short(20),
        currency: short(10),
        amountBeforeVat: amount,
        vat: amount,
        total: amount,
        lines: z
          .array(
            z.object({
              item: short(60),
              description: short(300),
              qty: amount,
              price: amount,
              total: amount,
            }),
          )
          .max(2000)
          .default([]),
      }),
    )
    .min(1)
    .max(2000),
});

const journalInput = z.object({
  companyId: z.uuid(),
  source: z.string().trim().min(1).max(60),
  lines: z
    .array(
      z.object({
        entry: z.string().trim().min(1).max(60),
        line: z.number().int().min(0).max(1_000_000),
        date: day,
        valueDate: day,
        account: z.string().trim().min(1).max(60),
        side: z.enum(['debit', 'credit']),
        amount: z.string().regex(/^-?\d{1,15}(\.\d{1,6})?$/),
        currency: short(10),
        foreignAmount: amount,
        reference: short(60),
        details: short(300),
      }),
    )
    .min(1)
    .max(5000),
});

/** The customer, vendor or GL account a key from the old system belongs to in ERP4. */
async function parties(c: PoolClient, companyId: string, keys: string[]) {
  const uniq = [...new Set(keys.filter(Boolean))];
  const map = new Map<string, { customer?: string; vendor?: string; account?: string }>();
  if (!uniq.length) return map;
  const set = (k: string, f: 'customer' | 'vendor' | 'account', id: string) =>
    map.set(k, { ...map.get(k), [f]: id });
  for (const r of (
    await c.query<{ code: string; id: string }>(
      'select code, id from ar.customer where company_id = $1 and code = any ($2)',
      [companyId, uniq],
    )
  ).rows)
    set(r.code, 'customer', r.id);
  for (const r of (
    await c.query<{ code: string; id: string }>(
      'select code, id from ap.vendor where company_id = $1 and code = any ($2)',
      [companyId, uniq],
    )
  ).rows)
    set(r.code, 'vendor', r.id);
  for (const r of (
    await c.query<{ code: string; id: string }>(
      'select code, id from ledger.account where company_id = $1 and code = any ($2)',
      [companyId, uniq],
    )
  ).rows)
    set(r.code, 'account', r.id);
  return map;
}

export function registerArchive(deps: Deps): void {
  defineCommand(deps, {
    name: 'arch.importDocuments',
    module: 'migration',
    summary:
      'Load past documents from the previous system into the read-only archive (invoices, receipts, credit notes with their lines). Loading again updates by type and number; nothing posts to the books.',
    input: documentInput,
    operationKey: false,
    entity: 'arch.document',
    handle: async (c, x) => {
      const who = await parties(
        c,
        x.companyId,
        x.documents.map((d) => d.partyKey ?? ''),
      );
      let created = 0;
      let updated = 0;
      const docs = [...new Map(x.documents.map((d) => [`${d.type}:${d.number}`, d])).values()];
      for (const d of docs) {
        const p = d.partyKey ? who.get(d.partyKey) : undefined;
        const row = (
          await c.query<{ id: string; inserted: boolean }>(
            `insert into arch.document (company_id, source, doc_type, doc_type_name, number, doc_date, party_key, party_name,
                                        customer_id, vendor_id, vat_id, currency, amount_before_vat, vat, total, line_count)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
             on conflict (company_id, source, doc_type, number) do update set
               doc_type_name = excluded.doc_type_name, doc_date = excluded.doc_date, party_key = excluded.party_key,
               party_name = excluded.party_name, customer_id = excluded.customer_id, vendor_id = excluded.vendor_id,
               vat_id = excluded.vat_id, currency = excluded.currency, amount_before_vat = excluded.amount_before_vat,
               vat = excluded.vat, total = excluded.total, line_count = excluded.line_count, loaded_at = now()
             returning id, (xmax = 0) as inserted`,
            [
              x.companyId,
              x.source,
              d.type,
              (Object.hasOwn(DOC_TYPES, d.type) ? DOC_TYPES[d.type]?.he : null) ?? null,
              d.number,
              d.date ?? null,
              d.partyKey ?? null,
              d.partyName ?? null,
              p?.customer ?? null,
              p?.customer ? null : (p?.vendor ?? null),
              d.vatId ?? null,
              d.currency ?? null,
              d.amountBeforeVat ?? null,
              d.vat ?? null,
              d.total ?? null,
              d.lines.length,
            ],
          )
        ).rows[0] as { id: string; inserted: boolean };
        if (row.inserted) created++;
        else updated++;
        await c.query('delete from arch.document_line where document_id = $1', [row.id]);
        if (d.lines.length)
          await c.query(
            `insert into arch.document_line (company_id, document_id, line_no, item_key, description, quantity, unit_price, line_total)
             select $1, $2, l.no, l.item, l.description, l.qty::numeric, l.price::numeric, l.total::numeric
               from jsonb_to_recordset($3::jsonb) as l(no int, item text, description text, qty text, price text, total text)`,
            [
              x.companyId,
              row.id,
              JSON.stringify(
                d.lines.map((l, i) => ({
                  no: i + 1,
                  item: l.item ?? null,
                  description: l.description ?? null,
                  qty: l.qty ?? null,
                  price: l.price ?? null,
                  total: l.total ?? null,
                })),
              ),
            ],
          );
      }
      const linked = docs.filter((d) => d.partyKey && who.has(d.partyKey)).length;
      return { created, updated, linked, total: docs.length };
    },
    recordId: () => 'archive',
    // The audit keeps the counts, not thousands of documents.
    after: (r, x) => ({ ...r, source: x.source }),
  });

  defineCommand(deps, {
    name: 'arch.importJournal',
    module: 'migration',
    summary:
      'Load journal lines from the previous system into the read-only archive (every line, by entry and line number). Loading again updates; nothing posts to the books.',
    input: journalInput,
    operationKey: false,
    entity: 'arch.journal_line',
    handle: async (c, x) => {
      const who = await parties(
        c,
        x.companyId,
        x.lines.map((l) => l.account),
      );
      // One row per entry and line (a repeated pair in one batch keeps the last).
      const unique = [...new Map(x.lines.map((l) => [`${l.entry}:${l.line}`, l])).values()];
      const rows = unique.map((l) => {
        const p = who.get(l.account);
        return {
          entry: l.entry,
          line: l.line,
          date: l.date ?? null,
          value_date: l.valueDate ?? null,
          account: l.account,
          account_id: p?.account ?? null,
          customer_id: p?.customer ?? null,
          vendor_id: p?.customer ? null : (p?.vendor ?? null),
          debit: l.side === 'debit' ? l.amount : '0',
          credit: l.side === 'credit' ? l.amount : '0',
          currency: l.currency ?? null,
          foreign_amount: l.foreignAmount ?? null,
          reference: l.reference ?? null,
          details: l.details ?? null,
        };
      });
      const r = await c.query<{ inserted: boolean }>(
        `insert into arch.journal_line (company_id, source, entry_no, line_no, entry_date, value_date, account_key, account_id,
                                        customer_id, vendor_id, debit, credit, currency, foreign_amount, reference, details)
         select $1, $2, l.entry, l.line, l.date, l.value_date, l.account, l.account_id, l.customer_id, l.vendor_id,
                l.debit::numeric, l.credit::numeric, l.currency, l.foreign_amount::numeric, l.reference, l.details
           from jsonb_to_recordset($3::jsonb) as l(entry text, line int, date date, value_date date, account text,
                account_id uuid, customer_id uuid, vendor_id uuid, debit text, credit text, currency text,
                foreign_amount text, reference text, details text)
         on conflict (company_id, source, entry_no, line_no) do update set
           entry_date = excluded.entry_date, value_date = excluded.value_date, account_key = excluded.account_key,
           account_id = excluded.account_id, customer_id = excluded.customer_id, vendor_id = excluded.vendor_id,
           debit = excluded.debit, credit = excluded.credit, currency = excluded.currency,
           foreign_amount = excluded.foreign_amount, reference = excluded.reference, details = excluded.details,
           loaded_at = now()
         returning (xmax = 0) as inserted`,
        [x.companyId, x.source, JSON.stringify(rows)],
      );
      const created = r.rows.filter((x) => x.inserted).length;
      return {
        created,
        updated: r.rows.length - created,
        linked: rows.filter((l) => l.account_id || l.customer_id || l.vendor_id).length,
        total: rows.length,
      };
    },
    recordId: () => 'archive',
    after: (r, x) => ({ ...r, source: x.source }),
  });
}

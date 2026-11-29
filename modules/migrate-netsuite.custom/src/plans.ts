/**
 * What to read from NetSuite and where it goes in ERP4, in migration order (master data first).
 * SuiteQL tables and columns are from NetSuite's Records Catalog [VERIFY per account: custom
 * forms and features change what exists]. Every query orders by the internal id and takes the
 * last id read, so pages never overlap. The internal id is the source key: re-runs never
 * duplicate, and renames in NetSuite update the ERP4 row.
 */
export interface Plan {
  key: string;
  table: string;
  target: string;
  he: string;
  en: string;
  keyColumn: string;
  /** ERP4 input field → SuiteQL column alias. */
  mapping: Record<string, string>;
  constants?: Record<string, unknown>;
  query: (after: number) => string;
}

const page = (select: string, from: string, after: number, where = '') =>
  `SELECT ${select} FROM ${from} WHERE ${where ? `${where} AND ` : ''}t.id > ${Math.trunc(after)} ORDER BY t.id`;

export const PLANS: Plan[] = [
  {
    key: 'customers',
    table: 'customer',
    target: 'ar.createCustomer',
    he: 'לקוחות',
    en: 'Customers',
    keyColumn: 'id',
    mapping: {
      code: 'entityid',
      nameHe: 'name',
      nameEn: 'name',
      vatId: 'vatregnumber',
      currency: 'currency',
    },
    query: (after) =>
      page(
        't.id, t.entityid, NVL(t.companyname, t.entityid) AS name, t.vatregnumber, cur.symbol AS currency',
        'customer t LEFT JOIN currency cur ON cur.id = t.currency',
        after,
        "t.isinactive = 'F'",
      ),
  },
  {
    key: 'vendors',
    table: 'vendor',
    target: 'ap.createVendor',
    he: 'ספקים',
    en: 'Vendors',
    keyColumn: 'id',
    mapping: {
      code: 'entityid',
      nameHe: 'name',
      nameEn: 'name',
      vatId: 'vatregnumber',
      currency: 'currency',
    },
    // Withholding status must be confirmed per vendor after import (IL-Q4).
    constants: { withholdingStatus: 'subject' },
    query: (after) =>
      page(
        't.id, t.entityid, NVL(t.companyname, t.entityid) AS name, t.vatregnumber, cur.symbol AS currency',
        'vendor t LEFT JOIN currency cur ON cur.id = t.currency',
        after,
        "t.isinactive = 'F'",
      ),
  },
  {
    key: 'items',
    table: 'item',
    target: 'inv.createItem',
    he: 'פריטים',
    en: 'Items',
    keyColumn: 'id',
    mapping: { sku: 'itemid', nameHe: 'name', nameEn: 'name' },
    query: (after) =>
      page(
        't.id, t.itemid, NVL(t.displayname, t.itemid) AS name',
        'item t',
        after,
        "t.isinactive = 'F'",
      ),
  },
  {
    key: 'warehouses',
    table: 'location',
    target: 'inv.createWarehouse',
    he: 'מחסנים (מיקומים)',
    en: 'Warehouses (locations)',
    keyColumn: 'id',
    mapping: { code: 'code', nameHe: 'name', nameEn: 'name' },
    query: (after) =>
      page("t.id, 'NS' || t.id AS code, t.name", 'location t', after, "t.isinactive = 'F'"),
  },
];

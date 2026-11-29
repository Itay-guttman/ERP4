/**
 * What to read from Priority and where it goes in ERP4, in migration order (master data first).
 * Keys are confirmed in docs/research/priority-deep-dive.md. Other columns (currency, payment
 * terms, English names) are [VERIFY] there, so only confirmed columns are read and the rest are
 * fixed values the user reviews after import (currency defaults to ILS until mapped, T40).
 */
export interface Plan {
  key: string;
  form: string;
  target: string;
  he: string;
  en: string;
  /** Priority column that identifies the row (re-runs never duplicate). */
  keyColumn: string;
  /** ERP4 input field → Priority column. */
  mapping: Record<string, string>;
  /** Fixed values for required ERP4 fields Priority does not have. */
  constants?: Record<string, unknown>;
  select: string[];
}

export const PLANS: Plan[] = [
  {
    key: 'customers',
    form: 'CUSTOMERS',
    target: 'ar.createCustomer',
    he: 'לקוחות',
    en: 'Customers',
    keyColumn: 'CUSTNAME',
    mapping: { code: 'CUSTNAME', nameHe: 'CUSTDES', nameEn: 'CUSTDES', vatId: 'VATNUM' },
    constants: { currency: 'ILS' },
    select: ['CUSTNAME', 'CUSTDES', 'VATNUM'],
  },
  {
    key: 'vendors',
    form: 'SUPPLIERS',
    target: 'ap.createVendor',
    he: 'ספקים',
    en: 'Vendors',
    keyColumn: 'SUPNAME',
    mapping: { code: 'SUPNAME', nameHe: 'SUPDES', nameEn: 'SUPDES', vatId: 'VATNUM' },
    // Withholding status must be confirmed per vendor after import (IL-Q4).
    constants: { currency: 'ILS', withholdingStatus: 'subject' },
    select: ['SUPNAME', 'SUPDES', 'VATNUM'],
  },
  {
    key: 'items',
    form: 'LOGPART',
    target: 'inv.createItem',
    he: 'פריטים',
    en: 'Items',
    keyColumn: 'PARTNAME',
    mapping: { sku: 'PARTNAME', nameHe: 'PARTDES', nameEn: 'PARTDES' },
    select: ['PARTNAME', 'PARTDES'],
  },
  {
    key: 'warehouses',
    form: 'WAREHOUSES',
    target: 'inv.createWarehouse',
    he: 'מחסנים',
    en: 'Warehouses',
    keyColumn: 'WARHSNAME',
    mapping: { code: 'WARHSNAME', nameHe: 'WARHSDES', nameEn: 'WARHSDES' },
    select: ['WARHSNAME', 'WARHSDES'],
  },
];

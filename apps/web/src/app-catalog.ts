/**
 * The app catalog: community apps built on ERP4's API, each in its own repository and run on the
 * company's own servers. A listing carries the app's manifest (erp4-app.json), so installing
 * needs no download; the company sets where it runs the app before installing.
 *
 * To list an app, open a pull request that adds it here (see docs/apps.md).
 */
import type { AppManifest } from './Apps.tsx';

export interface CatalogApp {
  manifest: AppManifest;
  /** The app's source code. */
  repo: string;
  /** Who maintains it. */
  by: string;
  /** Built and maintained with ERP4 itself (the reference apps). */
  official?: boolean;
  category: { he: string; en: string };
  /** What it does, in the catalog's languages. */
  blurb: { he: string; en: string };
}

export const CATALOG: CatalogApp[] = [
  {
    official: true,
    by: 'ERP4',
    repo: 'https://github.com/Itay-guttman/ERP4/tree/main/examples/wms',
    category: { he: 'מחסן ולוגיסטיקה', en: 'Warehouse & logistics' },
    blurb: {
      he: 'מיקומי מדף, רשימות ליקוט להזמנות לקוח פתוחות ומלאי לפי מחסן, לעובדי המחסן (עובד גם בטלפון).',
      en: 'Bin locations, pick lists for open sales orders and stock by warehouse, for the people on the warehouse floor (works on a phone).',
    },
    manifest: {
      manifestVersion: 1,
      key: 'wms',
      name: 'ERP4 WMS',
      description:
        'Bin locations, pick lists for open sales orders and stock by warehouse, for the people on the warehouse floor (works on a phone).',
      version: '1.0.0',
      author: 'ERP4',
      homepage: 'https://github.com/Itay-guttman/ERP4/tree/main/examples/wms',
      url: 'http://localhost:4310',
      access: 'write',
      menu: [
        { label: { he: 'ליקוט', en: 'Picking' }, path: '/pick' },
        { label: { he: 'מלאי לפי מחסן', en: 'Stock' }, path: '/stock' },
      ],
      fields: [
        { entity: 'inv.item', type: 'text', label: { he: 'מיקום במחסן', en: 'Bin' } },
        {
          entity: 'sales.so',
          type: 'status',
          label: { he: 'ליקוט', en: 'Pick status' },
          options: [
            { value: 'to_pick', label: { he: 'ללקט', en: 'To pick' }, color: 'gray' },
            { value: 'picking', label: { he: 'בליקוט', en: 'Picking' }, color: 'orange' },
            { value: 'picked', label: { he: 'לוקט', en: 'Picked' }, color: 'green' },
          ],
        },
      ],
    },
  },
];

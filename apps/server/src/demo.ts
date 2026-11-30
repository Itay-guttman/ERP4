import { withSession } from '@erp4/kernel';
import { z } from 'zod';
import { principalOf, runCommand, type Actor, type Deps } from './api-surface.ts';
import { setupBooks } from './db/provision.ts';
import { loadSpendDemo } from './demo-spend.ts';

/**
 * The demo company's sample data: a small, believable company to try ERP4 on and to show
 * customers. American names when the account is in English, Israeli names in Hebrew.
 *
 * Everything is created through the same commands people use (validated, posted, audited), with
 * fixed idempotency keys, so a load that stops half-way finishes on the next try without
 * duplicates. It only ever runs in a company marked as a demo (core.company.demo), never in a
 * real company: posted books cannot be deleted.
 */

type Lang = 'he' | 'en';
interface Person {
  name: string;
  title: string;
  email: string;
}
interface DemoSet {
  currency: string;
  taxCode: string;
  warehouse: [string, string];
  customers: [string, string][];
  vendors: [string, string][];
  /** sku, he, en, kind, purchase price, sale price */
  items: [string, string, string, 'stock' | 'service', string, string][];
  employees: Person[];
  leads: { name: string; company: string; email: string; source: string; status: string }[];
  project: { name: string; groups: [string, string]; tasks: [string, string, string, string][] };
  subitems: string[];
}

const SETS: Record<Lang, DemoSet> = {
  en: {
    currency: 'USD',
    taxCode: 'ZERO',
    warehouse: ['מחסן ראשי', 'Main warehouse'],
    customers: [
      ['ברוקלין קופי', 'Brooklyn Coffee Roasters'],
      ['סאמיט אאוטדור', 'Summit Outdoor Supply'],
      ['לייקסייד דנטל', 'Lakeside Dental Group'],
      ['רדווד הארדוור', 'Redwood Hardware'],
      ['גולדן גייט בייקרי', 'Golden Gate Bakery'],
    ],
    vendors: [
      ['פסיפיק פקג׳ינג', 'Pacific Packaging Co.'],
      ['מידווסט סטיל', 'Midwest Steel Works'],
      ['אטלס אופיס', 'Atlas Office Supply'],
    ],
    items: [
      ['ESP-100', 'מכונת אספרסו', 'Espresso machine', 'stock', '420', '749'],
      ['GRD-200', 'מטחנת קפה', 'Coffee grinder', 'stock', '95', '179'],
      ['CUP-1000', 'כוסות נייר (1,000)', 'Paper cups (pack of 1,000)', 'stock', '38', '64'],
      ['SHF-300', 'מדף נירוסטה', 'Stainless steel shelf', 'stock', '110', '219'],
      ['CHR-400', 'כיסא משרדי', 'Office chair', 'stock', '130', '259'],
      ['SRV-INST', 'שירות התקנה', 'Installation service', 'service', '0', '150'],
    ],
    employees: [
      { name: 'Emily Johnson', title: 'Operations Manager', email: 'emily.johnson@example.com' },
      { name: 'Michael Smith', title: 'Sales Lead', email: 'michael.smith@example.com' },
      { name: 'Sarah Davis', title: 'Accountant', email: 'sarah.davis@example.com' },
      { name: 'David Miller', title: 'Warehouse Lead', email: 'david.miller@example.com' },
      { name: 'Jessica Wilson', title: 'Customer Success', email: 'jessica.wilson@example.com' },
    ],
    leads: [
      {
        name: 'Chris Anderson',
        company: 'Maple Street Cafe',
        email: 'chris@example.com',
        source: 'website',
        status: 'new',
      },
      {
        name: 'Ashley Thompson',
        company: 'Riverside Fitness',
        email: 'ashley@example.com',
        source: 'referral',
        status: 'contacted',
      },
      {
        name: 'Brian Martinez',
        company: 'Harbor View Hotel',
        email: 'brian@example.com',
        source: 'event',
        status: 'qualified',
      },
      {
        name: 'Megan Clark',
        company: 'Pine Ridge Clinic',
        email: 'megan@example.com',
        source: 'outbound',
        status: 'new',
      },
    ],
    project: {
      name: 'New store opening',
      groups: ['This week', 'Next up'],
      tasks: [
        ['Sign the lease', 'done', 'high', '0'],
        ['Order espresso machines', 'in_progress', 'critical', '1'],
        ['Hire two baristas', 'in_progress', 'medium', '4'],
        ['Install shelving', 'stuck', 'high', '3'],
        ['Launch social media page', 'todo', 'low', '1'],
        ['Grand opening event', 'todo', 'medium', '0'],
      ],
    },
    subitems: ['Get three quotes', 'Approve the budget', 'Schedule delivery'],
  },
  he: {
    currency: 'ILS',
    taxCode: 'VAT',
    warehouse: ['מחסן ראשי', 'Main warehouse'],
    customers: [
      ['קפה נחת בע"מ', 'Nachat Cafe Ltd'],
      ['ציוד שטח הגליל', 'Galil Outdoor'],
      ['מרפאת שיניים רמת אביב', 'Ramat Aviv Dental'],
      ['חומרי בניין כהן ובניו', 'Cohen & Sons Hardware'],
      ['מאפיית השכונה', 'Haschuna Bakery'],
    ],
    vendors: [
      ['אריזות הצפון בע"מ', 'Hatzafon Packaging'],
      ['פלדת השרון', 'Sharon Steel'],
      ['אטלס ציוד משרדי', 'Atlas Office'],
    ],
    items: [
      ['ESP-100', 'מכונת אספרסו', 'Espresso machine', 'stock', '1450', '2690'],
      ['GRD-200', 'מטחנת קפה', 'Coffee grinder', 'stock', '340', '620'],
      ['CUP-1000', 'כוסות נייר (1,000)', 'Paper cups (pack of 1,000)', 'stock', '130', '220'],
      ['SHF-300', 'מדף נירוסטה', 'Stainless steel shelf', 'stock', '390', '760'],
      ['CHR-400', 'כיסא משרדי', 'Office chair', 'stock', '460', '890'],
      ['SRV-INST', 'שירות התקנה', 'Installation service', 'service', '0', '450'],
    ],
    employees: [
      { name: 'נועה כהן', title: 'מנהלת תפעול', email: 'noa.cohen@example.co.il' },
      { name: 'יוסי לוי', title: 'מנהל מכירות', email: 'yossi.levi@example.co.il' },
      { name: 'מיכל אברהם', title: 'מנהלת חשבונות', email: 'michal.avraham@example.co.il' },
      { name: 'דניאל פרץ', title: 'אחראי מחסן', email: 'daniel.peretz@example.co.il' },
      { name: 'שירה מזרחי', title: 'שירות לקוחות', email: 'shira.mizrahi@example.co.il' },
    ],
    leads: [
      {
        name: 'אבי שפירא',
        company: 'בית קפה הרחוב הראשי',
        email: 'avi@example.co.il',
        source: 'website',
        status: 'new',
      },
      {
        name: 'רונית בן דוד',
        company: 'סטודיו כושר הנהר',
        email: 'ronit@example.co.il',
        source: 'referral',
        status: 'contacted',
      },
      {
        name: 'עומר גולן',
        company: 'מלון חוף הים',
        email: 'omer@example.co.il',
        source: 'event',
        status: 'qualified',
      },
      {
        name: 'טל אשכנזי',
        company: 'מרפאת האורנים',
        email: 'tal@example.co.il',
        source: 'outbound',
        status: 'new',
      },
    ],
    project: {
      name: 'פתיחת סניף חדש',
      groups: ['השבוע', 'הבא בתור'],
      tasks: [
        ['חתימה על חוזה השכירות', 'done', 'high', '0'],
        ['הזמנת מכונות אספרסו', 'in_progress', 'critical', '1'],
        ['גיוס שני בריסטות', 'in_progress', 'medium', '4'],
        ['התקנת מדפים', 'stuck', 'high', '3'],
        ['עמוד ברשתות החברתיות', 'todo', 'low', '1'],
        ['אירוע פתיחה', 'todo', 'medium', '0'],
      ],
    },
    subitems: ['לקבל שלוש הצעות מחיר', 'לאשר תקציב', 'לתאם אספקה'],
  },
};

/** Dates `days` before the anchor (the first load's day), never before 1 January of its year. */
const daysBefore =
  (anchor: string) =>
  (days: number): string => {
    const a = new Date(`${anchor}T00:00:00Z`);
    const d = new Date(a.getTime() - days * 86_400_000);
    const jan1 = new Date(Date.UTC(a.getUTCFullYear(), 0, 1));
    return (d < jan1 ? jan1 : d).toISOString().slice(0, 10);
  };

/** Creates the sample data in a demo company through the bus. Returns what it created. */
export async function loadDemoData(
  deps: Pick<Deps, 'bus' | 'catalog'>,
  actor: Actor,
  companyId: string,
  lang: Lang,
  /** The day of the first load: every date is relative to it, so a retry replays the same bodies. */
  anchor: string,
): Promise<Record<string, number>> {
  const s = SETS[lang];
  const ago = daysBefore(anchor);
  // The main name (name_he, which every list and document shows) is in the demo's language; the
  // other language goes in name_en. An English demo has no Hebrew in it.
  const main = (he: string, en: string) => (lang === 'he' ? he : en);
  let n = 0;
  const run = async (name: string, body: Record<string, unknown>) => {
    const r = await runCommand(
      deps,
      actor,
      name,
      { companyId, ...body },
      `demo:${companyId}:${++n}`,
    );
    return r.result as { id: string };
  };

  const wh = await run('inv.createWarehouse', {
    code: 'MAIN',
    nameHe: main(s.warehouse[0], s.warehouse[1]),
    nameEn: s.warehouse[1],
  });
  const items = [];
  for (const [sku, he, en, kind, cost, price] of s.items)
    items.push({
      ...(await run('inv.createItem', {
        sku,
        nameHe: main(he, en),
        nameEn: en,
        kind,
        purchasePrice: cost,
        salePrice: price,
      })),
      cost,
      price,
      kind,
    });
  const stock = items.filter((i) => i.kind === 'stock');

  const customers = [];
  for (const [i, [he, en]] of s.customers.entries())
    customers.push(
      await run('ar.createCustomer', {
        code: `C${100 + i}`,
        nameHe: main(he, en),
        nameEn: en,
        currency: s.currency,
        termsDays: 30,
      }),
    );
  const vendors = [];
  for (const [i, [he, en]] of s.vendors.entries())
    vendors.push(
      await run('ap.createVendor', {
        code: `V${100 + i}`,
        nameHe: main(he, en),
        nameEn: en,
        currency: s.currency,
        withholdingStatus: 'exempt',
      }),
    );

  // Buying: two orders, received in full, so there is stock to sell.
  const buys: [number, number[]][] = [
    [0, [0, 1, 2]],
    [1, [3, 4]],
  ];
  for (const [i, [v, which]] of buys.entries()) {
    const po = await run('purch.createPO', {
      vendorId: vendors[v]?.id,
      poDate: ago(40 - i * 5),
      currency: s.currency,
      lines: which.map((k) => ({
        itemId: stock[k]?.id,
        warehouseId: wh.id,
        qty: k === 2 ? '60' : '12',
        unitPrice: stock[k]?.cost,
      })),
    });
    await run('purch.receiveOpen', { poId: po.id, receiptDate: ago(36 - i * 5) });
  }
  // A third order still open (on its way).
  await run('purch.createPO', {
    vendorId: vendors[2]?.id,
    poDate: ago(3),
    currency: s.currency,
    lines: [{ itemId: stock[4]?.id, warehouseId: wh.id, qty: '8', unitPrice: stock[4]?.cost }],
  });

  // Selling: invoiced, delivered but not invoiced, and open orders.
  const sells: { c: number; lines: [number, string][]; step: 'invoice' | 'deliver' | 'open' }[] = [
    {
      c: 0,
      lines: [
        [0, '2'],
        [1, '2'],
        [2, '10'],
      ],
      step: 'invoice',
    },
    {
      c: 1,
      lines: [
        [3, '4'],
        [4, '3'],
      ],
      step: 'invoice',
    },
    {
      c: 2,
      lines: [
        [4, '2'],
        [2, '5'],
      ],
      step: 'invoice',
    },
    {
      c: 3,
      lines: [
        [3, '2'],
        [1, '1'],
      ],
      step: 'deliver',
    },
    {
      c: 4,
      lines: [
        [0, '1'],
        [2, '8'],
      ],
      step: 'open',
    },
  ];
  for (const [i, o] of sells.entries()) {
    const so = await run('sales.createSO', {
      customerId: customers[o.c]?.id,
      soDate: ago(30 - i * 6),
      lines: o.lines.map(([k, qty]) => ({
        itemId: stock[k]?.id,
        warehouseId: wh.id,
        qty,
        unitPrice: stock[k]?.price,
        taxCode: s.taxCode,
      })),
    });
    if (o.step === 'open') continue;
    await run('sales.deliverOpen', { soId: so.id, deliveryDate: ago(28 - i * 6) });
    if (o.step === 'invoice')
      await run('sales.invoiceOpen', { soId: so.id, issueDate: ago(27 - i * 6) });
  }

  // People, leads and a project board.
  const people = [];
  for (const [i, p] of s.employees.entries())
    people.push(
      await run('hr.employee.create', {
        full_name: p.name,
        employee_no: String(1001 + i),
        email: p.email,
        job_title: p.title,
        start_date: ago(30 + i * 20),
      }),
    );
  for (const l of s.leads)
    await run('crm.lead.create', {
      name: l.name,
      company_name: l.company,
      email: l.email,
      source: l.source,
      status: l.status,
    });
  const project = await run('proj.project.create', {
    name: s.project.name,
    status: 'active',
    owner_id: people[0]?.id,
    start_date: ago(20),
  });
  const groups = [];
  for (const [i, g] of s.project.groups.entries())
    groups.push(
      await run('proj.group.create', { name: g, project_id: project.id, position: String(i) }),
    );
  let first: { id: string } | undefined;
  for (const [i, [title, status, priority, who]] of s.project.tasks.entries()) {
    const t = await run('proj.task.create', {
      title,
      project_id: project.id,
      group_id: groups[i < 4 ? 0 : 1]?.id,
      assignee_id: people[Number(who)]?.id,
      status,
      priority,
      due_date: ago(-(i * 4 + 2)),
      progress: status === 'done' ? '100' : status === 'todo' ? '0' : '40',
    });
    if (i === 1) first = t;
  }
  if (first)
    for (const [i, title] of s.subitems.entries())
      await run('proj.subtask.create', {
        title,
        task_id: first.id,
        status: i === 0 ? 'done' : 'todo',
      });

  // Procurement, vendor invoices and expenses (the Spend apps).
  const spend = await loadSpendDemo({
    lang,
    currency: s.currency,
    ago,
    run: async (name, body) => (await run(name, body)) as Record<string, unknown> & { id: string },
    internal: async (name, body) =>
      (
        (await deps.bus.execute(
          name,
          { companyId, ...body },
          { principal: principalOf(actor), companyIds: [companyId] },
          `demo:${companyId}:${++n}`,
        )) as { result: Record<string, unknown> & { id: string } }
      ).result,
    vendors: vendors.map((v, i) => ({ id: v.id, nameEn: s.vendors[i]?.[1] ?? '' })),
    stock,
    people,
  });

  return {
    ...spend,
    customers: customers.length,
    vendors: vendors.length,
    items: items.length,
    purchaseOrders: buys.length + 1,
    salesOrders: sells.length,
    employees: people.length,
    leads: s.leads.length,
    tasks: s.project.tasks.length,
  };
}

export function registerDemo(deps: Deps): void {
  const { app, runtime } = deps;
  /**
   * Loads the demo company's sample data the first time someone opens it. Only in a company
   * marked as a demo, once (claimed in the database), by a person (not an API token).
   */
  /**
   * The demo company in the language of the screen: the person's demo company whose sample data is
   * in that language, made (with its books) the first time they switch. Its data loads on first
   * visit, like any demo company.
   */
  app.post('/v1/demo/language', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    const x = z.object({ lang: z.enum(['he', 'en']) }).safeParse(req.body);
    if (!x.success) return reply.code(400).send({ error: 'bad_request' });
    if (actor.agent) return reply.code(403).send({ error: 'forbidden' });
    let made: { company_id: string; created: boolean } | undefined;
    try {
      made = await withSession(
        runtime,
        { principalId: actor.userId, companyIds: actor.companyIds },
        async (c) =>
          (
            await c.query<{ company_id: string; created: boolean }>(
              'select * from core.demo_for_lang($1, $2)',
              [actor.userId, x.data.lang],
            )
          ).rows[0],
      );
    } catch (err) {
      if (String((err as Error).message ?? '').startsWith('demo:'))
        return reply.code(422).send({ error: 'invalid', message: (err as Error).message });
      throw err;
    }
    if (!made) return reply.code(422).send({ error: 'invalid' });
    // Its books, made with it; or now, if making them failed the first time (no accounts yet).
    const id = made.company_id;
    await withSession(runtime, { principalId: actor.userId, companyIds: [id] }, async (c) => {
      const has = await c.query('select 1 from ledger.account where company_id = $1 limit 1', [id]);
      if (made.created || !has.rows.length)
        await setupBooks(c, id, x.data.lang === 'he' ? 'ILS' : 'USD');
    });
    return { id: made.company_id, created: made.created };
  });

  app.post('/v1/demo/load', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    const x = z.object({ companyId: z.uuid() }).safeParse(req.body);
    if (!x.success) return reply.code(400).send({ error: 'bad_request' });
    if (actor.agent || !actor.companyIds.includes(x.data.companyId))
      return reply.code(403).send({ error: 'forbidden' });
    const session = { principalId: actor.userId, companyIds: [x.data.companyId] };
    const claim = await withSession(runtime, session, async (c) => {
      const r = await c.query<{ lang: Lang; anchor: string; loader: string }>(
        "select lang, to_char(anchor, 'YYYY-MM-DD') as anchor, loader from core.demo_claim($1, $2)",
        [x.data.companyId, actor.userId],
      );
      return r.rows[0];
    });
    if (!claim) return { loaded: false };
    try {
      // As the person who started the first load, so a retry replays their commands.
      const created = await loadDemoData(
        deps,
        { userId: claim.loader, companyIds: [x.data.companyId] },
        x.data.companyId,
        claim.lang,
        claim.anchor,
      );
      await withSession(runtime, session, (c) =>
        c.query('select core.demo_done($1)', [x.data.companyId]),
      );
      return { loaded: true, created };
    } catch (err) {
      await withSession(runtime, session, (c) =>
        c.query('select core.demo_release($1)', [x.data.companyId]),
      );
      throw err;
    }
  });
}

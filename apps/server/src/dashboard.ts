import { z } from 'zod';
import { widgetSpec } from '@erp4/ai';
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';

/**
 * Key figures for the home screen, in the company's functional currency: what is open in sales
 * and purchasing, what customers owe and what is owed to vendors, stock value and this month's
 * sales. One read, under the caller's session (RLS).
 */
export function registerDashboard(deps: Deps): void {
  defineCommand(deps, {
    name: 'dash.save',
    module: 'dash',
    summary:
      'Save a dashboard (its widgets: key figures, bar, line and pie charts, tables over screen lists).',
    input: z.object({
      companyId: z.uuid(),
      id: z.uuid().optional(),
      name: z.string().min(1).max(120),
      widgets: z.array(widgetSpec.extend({ id: z.string().max(40) })).max(30),
    }),
    operationKey: false,
    entity: 'dash.dashboard',
    handle: async (c, x, by) => {
      if (x.id) {
        const r = await c.query<{ id: string }>(
          'update dash.dashboard set name = $3, widgets = $4, updated_at = now() where id = $1 and company_id = $2 returning id',
          [x.id, x.companyId, x.name, JSON.stringify(x.widgets)],
        );
        if (!r.rowCount) throw Object.assign(new Error('dashboard not found'), { statusCode: 404 });
        return { id: x.id };
      }
      const r = await c.query<{ id: string }>(
        'insert into dash.dashboard (company_id, name, widgets, created_by) values ($1,$2,$3,$4) returning id',
        [x.companyId, x.name, JSON.stringify(x.widgets), by],
      );
      return { id: r.rows[0]?.id as string };
    },
    recordId: (r) => r.id,
  });
  defineQuery(deps, {
    name: 'dash.dashboards',
    module: 'dash',
    summary: 'Saved dashboards and their widgets.',
    path: '/v1/dash/dashboards',
    run: async (c, p) =>
      (
        await c.query(
          'select id, name, widgets, updated_at from dash.dashboard where company_id = $1 order by updated_at desc',
          [p.companyId],
        )
      ).rows,
  });

  defineQuery(deps, {
    name: 'dash.kpis',
    module: 'dash',
    summary:
      'Key figures: open sales orders, open purchase orders, receivables (overdue too), payables due, stock value, sales this month.',
    path: '/v1/dash/kpis',
    run: async (c, p) => {
      const r = await c.query<Record<string, string>>(
        `with so as (
           select s.id, sum(l.qty * l.unit_price) as value, sum(l.qty) as qty,
                  sum((select coalesce(sum(k.qty), 0) from sales.invoice_link k where k.so_line_id = l.id)) as invoiced
             from sales.so s join sales.so_line l on l.so_id = s.id
            where s.company_id = $1 and s.cancelled_at is null group by s.id),
         po as (
           select p.id, sum(l.qty * l.unit_price) as value, sum(l.qty) as qty,
                  sum((select coalesce(sum(r.qty), 0) from purch.receipt_line r where r.po_line_id = l.id)) as received
             from purch.po p join purch.po_line l on l.po_id = p.id
            where p.company_id = $1 group by p.id),
         ar_open as (
           select i.due_date,
                  (i.total - coalesce((select sum(a.amount) from ar.allocation a where a.invoice_id = i.id), 0)) * i.rate as open
             from ar.invoice i where i.company_id = $1 and i.doc_type <> 'credit_note'),
         ap_open as (
           select b.due_date,
                  (b.total - coalesce((select sum(a.amount) from ap.allocation a where a.bill_id = b.id), 0)) * b.rate as open
             from ap.bill b where b.company_id = $1)
         select
           (select count(*) from so where invoiced < qty)::text as open_orders,
           (select coalesce(sum(value), 0) from so where invoiced < qty)::numeric(20,2)::text as open_orders_value,
           (select count(*) from po where received < qty)::text as open_pos,
           (select coalesce(sum(value), 0) from po where received < qty)::numeric(20,2)::text as open_pos_value,
           (select coalesce(sum(open), 0) from ar_open where open > 0)::numeric(20,2)::text as receivables,
           (select coalesce(sum(open), 0) from ar_open where open > 0 and due_date < current_date)::numeric(20,2)::text as overdue,
           (select coalesce(sum(open), 0) from ap_open where open > 0)::numeric(20,2)::text as payables,
           (select coalesce(sum(open), 0) from ap_open where open > 0 and due_date <= current_date + 7)::numeric(20,2)::text as payables_week,
           (select coalesce(sum(value), 0) from inv.position where company_id = $1)::numeric(20,2)::text as stock_value,
           (select coalesce(sum(i.subtotal * i.rate * case when i.doc_type = 'credit_note' then -1 else 1 end), 0)
              from ar.invoice i where i.company_id = $1 and i.doc_type in ('tax_invoice', 'credit_note')
               and i.issue_date >= date_trunc('month', current_date))::numeric(20,2)::text as sales_month,
           (select functional_currency from core.company where id = $1) as currency`,
        [p.companyId],
      );
      return r.rows[0] ?? {};
    },
  });
}

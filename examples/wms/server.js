// ERP4 WMS: the reference ERP4 app. Pick lists for open sales orders (sorted by bin), a pick
// status on each order, and stock by item with its bin. It works with ERP4 only through the API:
// it reads orders, items and stock, and writes two columns ERP4 created when the app was
// installed (Bin on items, Pick status on sales orders).
//
//   ERP4_URL=http://localhost:5173 APP_URL=http://localhost:4310 npm start

import { esc, lang, startApp } from './app.js';

const T = {
  en: {
    picking: 'Picking',
    stock: 'Stock',
    open: 'Open orders to pick',
    none: 'Nothing to pick: every open order is delivered.',
    order: 'Order',
    customer: 'Customer',
    date: 'Date',
    lines: 'Lines',
    status: 'Pick status',
    bin: 'Bin',
    item: 'Item',
    toPick: 'To pick',
    onHand: 'On hand',
    start: 'Start picking',
    done: 'Mark picked',
    reset: 'Back to "to pick"',
    saved: 'Saved.',
    pending: 'Sent to ERP4 for approval: a person approves it there.',
    notInstalled:
      'Install ERP4 WMS in ERP4 first (Apps): it creates the Bin and Pick status columns this app uses.',
    save: 'Save',
    short: 'short',
    backToList: 'All orders',
  },
  he: {
    picking: 'ליקוט',
    stock: 'מלאי',
    open: 'הזמנות פתוחות ללקט',
    none: 'אין מה ללקט: כל ההזמנות הפתוחות סופקו.',
    order: 'הזמנה',
    customer: 'לקוח',
    date: 'תאריך',
    lines: 'שורות',
    status: 'סטטוס ליקוט',
    bin: 'מיקום',
    item: 'פריט',
    toPick: 'ללקט',
    onHand: 'במלאי',
    start: 'התחלת ליקוט',
    done: 'סימון כלוקט',
    reset: 'חזרה ל"ללקט"',
    saved: 'נשמר.',
    pending: 'נשלח לאישור ב-ERP4: מישהו מאשר שם.',
    notInstalled:
      'קודם מתקינים את ERP4 WMS ב-ERP4 (אפליקציות): ההתקנה יוצרת את העמודות מיקום וסטטוס ליקוט שהאפליקציה משתמשת בהן.',
    save: 'שמירה',
    short: 'חסר',
    backToList: 'כל ההזמנות',
  },
}[lang];

const STATUS = {
  to_pick: { he: 'ללקט', en: 'To pick', color: '#888' },
  picking: { he: 'בליקוט', en: 'Picking', color: '#e8912d' },
  picked: { he: 'לוקט', en: 'Picked', color: '#2e9d5b' },
};
const pill = (v) => {
  const s = STATUS[v] ?? STATUS.to_pick;
  return `<span class="pill" style="border-color:${s.color};color:${s.color}">${esc(s[lang])}</span>`;
};
const name = (row) => (lang === 'he' ? row.name_he : row.name_en) || row.name_en || row.name_he;
/** Quantities stay exact decimal strings (ERP4 never uses floats for amounts): shown trimmed. */
const qty = (v) => {
  const raw = String(v ?? '0');
  const neg = raw.startsWith('-');
  const [i = '0', f = ''] = raw.replace('-', '').split('.');
  const frac = f.replace(/0+$/, '');
  const shown = `${BigInt(i || '0').toLocaleString(lang === 'he' ? 'he-IL' : 'en-US')}${frac ? `.${frac}` : ''}`;
  return neg && shown !== '0' ? `-${shown}` : shown;
};
/** a - b and a < b on decimal strings, in millionths (ERP4 keeps six decimals). */
const micro = (v) => {
  const [i = '0', f = ''] = String(v ?? '0')
    .replace('-', '')
    .split('.');
  const n = BigInt(i || '0') * 1000000n + BigInt((f + '000000').slice(0, 6));
  return String(v ?? '').startsWith('-') ? -n : n;
};
const fromMicro = (n) => {
  const neg = n < 0n;
  const a = neg ? -n : n;
  const f = (a % 1000000n).toString().padStart(6, '0');
  return `${neg ? '-' : ''}${a / 1000000n}.${f}`;
};

/** The columns this app owns in ERP4 (created on install), found by screen and English name. */
async function columns(erp4, session) {
  const fields = await erp4.get(session.tokens, '/v1/ui/fields', session.companyId);
  const find = (entity, en) => fields.find((f) => f.entity === entity && f.label.en === en)?.key;
  return { bin: find('inv.item', 'Bin'), pick: find('sales.so', 'Pick status') };
}

const screen = (nav, handler) => Object.assign(handler, { nav });
const notice = (url) =>
  url.searchParams.get('ok') === 'pending'
    ? `<p class="card">${esc(T.pending)}</p>`
    : url.searchParams.get('ok')
      ? `<p class="muted">${esc(T.saved)}</p>`
      : '';

/** A write: ERP4 may hold it for a person's approval (tokens in approval mode). */
async function setCustom(erp4, session, form, id, custom) {
  const r = await erp4.run(session.tokens, 'form.setCustom', session.companyId, {
    form,
    id,
    custom,
  });
  return r?.result?.approvalTask ? 'pending' : '1';
}

startApp({
  name: 'ERP4 WMS',
  styles: `.bin{font:600 13px ui-monospace,monospace;padding:2px 6px;border-radius:6px;background:var(--panel);border:1px solid var(--line)}
.short{color:#d33;font-size:12px}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
@media (max-width:640px){th:nth-child(3),td:nth-child(3){display:none}td,th{padding:12px 6px}}`,
  routes: {
    'GET /': async () => ({ redirect: '/pick' }),

    'GET /pick': screen(T.picking, async ({ erp4, session, page, url }) => {
      const c = await columns(erp4, session);
      if (!c.pick) return page(T.picking, `<p class="card">${esc(T.notInstalled)}</p>`);
      const [orders, customers] = await Promise.all([
        erp4.get(session.tokens, '/v1/f/sales.so', session.companyId, { all: '1' }),
        erp4.get(session.tokens, '/v1/ar/customers', session.companyId),
      ]);
      // Waiting for the warehouse: open or partly delivered (not cancelled, not delivered).
      const open = orders
        .filter((o) => o.status === 'open' || o.status === 'partial')
        .sort((a, b) => String(a.so_date).localeCompare(String(b.so_date)));
      const who = Object.fromEntries(customers.map((x) => [x.id, x]));
      return page(
        T.picking,
        `${notice(url)}<h1>${esc(T.open)}</h1>
        ${
          open.length
            ? `<div class="card"><table><tr><th>${esc(T.order)}</th><th>${esc(T.customer)}</th><th>${esc(T.date)}</th><th>${esc(T.status)}</th></tr>
          ${open
            .map(
              (o) =>
                `<tr><td><a href="/pick/${esc(o.id)}">#${esc(o.doc_no)}</a></td><td>${esc(who[o.customer_id] ? name(who[o.customer_id]) : '')}</td><td>${esc(o.so_date)}</td><td>${pill(o.custom?.[c.pick])}</td></tr>`,
            )
            .join('')}</table></div>`
            : `<p class="muted">${esc(T.none)}</p>`
        }`,
      );
    }),

    'GET /pick/:id': async ({ erp4, session, page, params, url }) => {
      const c = await columns(erp4, session);
      if (!c.pick) return page(T.picking, `<p class="card">${esc(T.notInstalled)}</p>`);
      if (!/^[0-9a-f-]{36}$/.test(params.id)) return page(T.picking, `<p>${esc(T.none)}</p>`);
      const [[so], lines] = await Promise.all([
        erp4.get(session.tokens, '/v1/f/sales.so', session.companyId, { ids: params.id }),
        erp4.get(session.tokens, '/v1/f/sales.so_line', session.companyId, {
          parentField: 'so_id',
          parentId: params.id,
        }),
      ]);
      if (!so) return page(T.picking, `<p>${esc(T.none)}</p>`);
      const itemIds = [...new Set(lines.map((l) => l.item_id))];
      const items = itemIds.length
        ? await erp4.get(session.tokens, '/v1/f/inv.item', session.companyId, {
            ids: itemIds.join(','),
          })
        : [];
      const byId = Object.fromEntries(items.map((i) => [i.id, i]));
      const rows = lines
        .map((l) => ({ ...l, item: byId[l.item_id], left: micro(l.qty) - micro(l.delivered) }))
        .filter((l) => l.left > 0n)
        // Walk the warehouse once: sorted by bin.
        .sort((a, b) =>
          String(a.item?.custom?.[c.bin] ?? '~').localeCompare(
            String(b.item?.custom?.[c.bin] ?? '~'),
          ),
        );
      const status = so.custom?.[c.pick] ?? 'to_pick';
      const button = (to, label, primary) =>
        `<form method="post" action="/pick/${esc(so.id)}/status"><input type="hidden" name="csrf" value="${esc(session.csrf)}"><input type="hidden" name="status" value="${to}"><button class="${primary ? 'primary' : ''}">${esc(label)}</button></form>`;
      return page(
        `#${so.doc_no}`,
        `${notice(url)}<p><a href="/pick" class="muted">← ${esc(T.backToList)}</a></p>
        <div class="row"><h1 style="margin:0">${esc(T.order)} #${esc(so.doc_no)}</h1>${pill(status)}</div>
        <div class="card" style="margin-top:12px"><table><tr><th>${esc(T.bin)}</th><th>${esc(T.item)}</th><th>${esc(T.onHand)}</th><th>${esc(T.toPick)}</th></tr>
        ${rows
          .map((r) => {
            const have = micro(r.item?.on_hand ?? '0');
            return `<tr><td>${r.item?.custom?.[c.bin] ? `<span class="bin">${esc(r.item.custom[c.bin])}</span>` : '—'}</td>
            <td><b>${esc(r.item?.sku)}</b><br><span class="muted">${esc(r.item ? name(r.item) : '')}</span></td>
            <td>${qty(fromMicro(have))}</td><td><b>${qty(fromMicro(r.left))}</b>${have < r.left ? ` <span class="short">${esc(T.short)}</span>` : ''}</td></tr>`;
          })
          .join('')}</table></div>
        <div class="row" style="margin-top:12px">
          ${status !== 'picking' && status !== 'picked' ? button('picking', T.start, true) : ''}
          ${status !== 'picked' ? button('picked', T.done, status === 'picking') : button('to_pick', T.reset, false)}
        </div>`,
      );
    },

    'POST /pick/:id/status': async ({ erp4, session, params, body }) => {
      if (!STATUS[body.status] || !/^[0-9a-f-]{36}$/.test(params.id)) return { redirect: '/pick' };
      const c = await columns(erp4, session);
      if (!c.pick) return { redirect: '/pick' };
      const ok = await setCustom(erp4, session, 'sales.so', params.id, { [c.pick]: body.status });
      return { redirect: `/pick/${encodeURIComponent(params.id)}?ok=${ok}` };
    },

    'GET /stock': screen(T.stock, async ({ erp4, session, page, url }) => {
      const c = await columns(erp4, session);
      if (!c.bin) return page(T.stock, `<p class="card">${esc(T.notInstalled)}</p>`);
      const items = (
        await erp4.get(session.tokens, '/v1/f/inv.item', session.companyId, { all: '1' })
      )
        .filter((i) => i.kind !== 'service')
        .sort((a, b) => String(a.sku).localeCompare(String(b.sku)));
      return page(
        T.stock,
        `${notice(url)}<h1>${esc(T.stock)}</h1><div class="card"><table>
        <tr><th>${esc(T.item)}</th><th>${esc(T.onHand)}</th><th></th><th>${esc(T.bin)}</th></tr>
        ${items
          .map(
            (i) => `<tr><td><b>${esc(i.sku)}</b><br><span class="muted">${esc(name(i))}</span></td>
            <td>${qty(i.on_hand ?? 0)}</td><td></td>
            <td><form method="post" action="/stock/${esc(i.id)}/bin" class="row">
              <input type="hidden" name="csrf" value="${esc(session.csrf)}">
              <input name="bin" value="${esc(i.custom?.[c.bin] ?? '')}" maxlength="40" size="8" placeholder="A-01-2" aria-label="${esc(T.bin)}">
              <button>${esc(T.save)}</button></form></td></tr>`,
          )
          .join('')}</table></div>`,
      );
    }),

    'POST /stock/:id/bin': async ({ erp4, session, params, body }) => {
      if (!/^[0-9a-f-]{36}$/.test(params.id)) return { redirect: '/stock' };
      const c = await columns(erp4, session);
      if (!c.bin) return { redirect: '/stock' };
      const bin = String(body.bin ?? '')
        .trim()
        .slice(0, 40);
      const ok = await setCustom(erp4, session, 'inv.item', params.id, { [c.bin]: bin || null });
      return { redirect: `/stock?ok=${ok}` };
    },
  },
});

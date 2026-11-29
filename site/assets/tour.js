/* global document, window, IntersectionObserver, ResizeObserver, setInterval, clearInterval */
/* ERP4 site: the module tour and the table map. The system shown is in English on every page.
   Table names are ERP4's real schema (db/migrations); the rows are demo data. */
(() => {
  const MODULES = [
    {
      name: 'General ledger',
      path: 'Books / Journal',
      schema: 'ledger',
      tables: ['journal_entry', 'journal_line', 'account', 'period', 'fx_rate'],
      meta: 'Posted entries never change. Corrections are reversals.',
      cols: ['Entry', 'Date', 'Account', 'Debit', 'Credit'],
      rows: [
        ['JE-1042', 'Dec 31', '1300 Accounts receivable', '14,400.00', ''],
        ['JE-1042', 'Dec 31', '4100 Revenue', '', '12,000.00'],
        ['JE-1042', 'Dec 31', '2200 VAT payable', '', '2,400.00'],
        ['JE-1043', 'Dec 31', '6100 Depreciation', '833.33', ''],
      ],
    },
    {
      name: 'Sales',
      path: 'Sales / Orders',
      schema: 'sales',
      tables: ['so', 'so_line', 'delivery', 'delivery_line', 'invoice_link'],
      meta: 'Order, deliver, invoice. Every step keeps its source.',
      cols: ['Order', 'Customer', 'Status', 'Delivered', 'Total'],
      rows: [
        ['SO-2026-0311', 'Globex', 'Invoiced', '12 / 12', '14,400.00'],
        ['SO-2026-0312', 'Initech', 'Partly delivered', '4 / 10', '8,250.00'],
        ['SO-2026-0313', 'Umbrella', 'Open', '0 / 3', '2,970.00'],
        ['SO-2026-0314', 'Hooli', 'Open', '0 / 25', '31,000.00'],
      ],
    },
    {
      name: 'Receivables',
      path: 'Sales / Invoices',
      schema: 'ar',
      tables: ['invoice', 'invoice_line', 'receipt', 'allocation', 'customer'],
      meta: 'Invoices, receipts and credit notes, matched to the cent.',
      cols: ['Invoice', 'Customer', 'Due', 'Open', 'Status'],
      rows: [
        ['INV-2026-0418', 'Globex', 'Jan 30', '14,400.00', 'Open'],
        ['INV-2026-0417', 'Initech', 'Jan 22', '0.00', 'Paid'],
        ['INV-2026-0416', 'Hooli', 'Jan 15', '3,100.00', 'Partial'],
        ['CN-2026-0021', 'Umbrella', '', '-450.00', 'Credit'],
      ],
    },
    {
      name: 'Purchasing',
      path: 'Purchasing / Orders',
      schema: 'purch',
      tables: ['po', 'po_line', 'receipt', 'bill_match', 'landed_cost'],
      meta: 'Three-way match: order, receipt, vendor bill.',
      cols: ['PO', 'Vendor', 'Received', 'Matched', 'Total'],
      rows: [
        ['PO-2026-0207', 'Northwind', '100%', 'Bill matched', '9,800.00'],
        ['PO-2026-0208', 'Contoso', '60%', 'Waiting', '22,400.00'],
        ['PO-2026-0209', 'Fabrikam', '0%', 'Waiting', '4,150.00'],
        ['PO-2026-0210', 'Tailspin', '100%', 'Bill matched', '1,260.00'],
      ],
    },
    {
      name: 'Payables',
      path: 'Purchasing / Vendor bills',
      schema: 'ap',
      tables: ['bill', 'bill_line', 'payment', 'allocation', 'vendor'],
      meta: 'Vendor bills, payment runs and withholding tax.',
      cols: ['Bill', 'Vendor', 'Due', 'Withholding', 'Open'],
      rows: [
        ['BILL-0912', 'Northwind', 'Jan 10', '294.00', '9,506.00'],
        ['BILL-0913', 'Tailspin', 'Jan 12', '0.00', '1,260.00'],
        ['BILL-0914', 'Contoso', 'Jan 28', '672.00', '13,440.00'],
        ['BILL-0915', 'Litware', 'Feb 02', '0.00', '780.00'],
      ],
    },
    {
      name: 'Inventory',
      path: 'Inventory / Stock',
      schema: 'inv',
      tables: ['item', 'warehouse', 'move', 'position', 'bom_line'],
      meta: 'Every move is a record. Positions are always derived.',
      cols: ['SKU', 'Item', 'Warehouse', 'On hand', 'Value'],
      rows: [
        ['DRL-1', 'Cordless drill', 'Main', '142', '12,070.00'],
        ['SAW-2', 'Circular saw', 'Main', '38', '5,320.00'],
        ['BIT-10', 'Drill bit set', 'East', '410', '2,460.00'],
        ['KIT-3', 'Starter kit (BOM)', 'Main', '25', '6,875.00'],
      ],
    },
    {
      name: 'Banking',
      path: 'Books / Bank',
      schema: 'bank',
      tables: ['statement', 'statement_line', 'match'],
      meta: 'Statements in, matched to receipts and payments.',
      cols: ['Date', 'Description', 'Amount', 'Matched to', 'State'],
      rows: [
        ['Jan 02', 'GLOBEX TRANSFER', '14,400.00', 'INV-2026-0418', 'Matched'],
        ['Jan 03', 'NORTHWIND LTD', '-9,506.00', 'BILL-0912', 'Matched'],
        ['Jan 03', 'CARD FEES', '-38.20', '', 'To review'],
        ['Jan 04', 'HOOLI INC', '3,100.00', 'INV-2026-0416', 'Matched'],
      ],
    },
    {
      name: 'Projects',
      path: 'Projects / Board',
      schema: 'proj',
      tables: ['project', 'task', 'subtask', 'update', 'time_entry'],
      meta: 'Boards with groups, owners, statuses and updates.',
      cols: ['Task', 'Owner', 'Status', 'Due', 'Updates'],
      rows: [
        ['Year-end close', 'Dana', 'Working on it', 'Jan 10', '4'],
        ['Migrate customers', 'Avi', 'Done', 'Dec 20', '7'],
        ['Price list 2027', 'Maya', 'Stuck', 'Jan 05', '2'],
        ['Audit pack', 'Yoni', 'Not started', 'Feb 01', '0'],
      ],
    },
    {
      name: 'CRM',
      path: 'CRM / Opportunities',
      schema: 'crm',
      tables: ['lead', 'opportunity', 'activity'],
      meta: 'Leads to opportunities to sales orders.',
      cols: ['Opportunity', 'Account', 'Stage', 'Owner', 'Value'],
      rows: [
        ['Fleet renewal', 'Hooli', 'Proposal', 'Dana', '31,000.00'],
        ['Annual licenses', 'Globex', 'Won', 'Avi', '14,400.00'],
        ['Pilot', 'Massive Dynamic', 'Discovery', 'Maya', '6,000.00'],
        ['Expansion', 'Initech', 'Negotiation', 'Dana', '18,500.00'],
      ],
    },
    {
      name: 'Fixed assets',
      path: 'Books / Assets',
      schema: 'fa',
      tables: ['asset', 'category', 'depreciation'],
      meta: 'Monthly straight-line depreciation, posted once.',
      cols: ['Asset', 'Category', 'Cost', 'Accumulated', 'Book value'],
      rows: [
        ['Delivery van', 'Vehicles', '60,000.00', '15,000.00', '45,000.00'],
        ['Laptops (12)', 'IT', '24,000.00', '8,000.00', '16,000.00'],
        ['CNC machine', 'Machinery', '140,000.00', '23,333.33', '116,666.67'],
        ['Office fit-out', 'Furniture', '18,000.00', '3,600.00', '14,400.00'],
      ],
    },
    {
      name: 'Manufacturing',
      path: 'Manufacturing / Work orders',
      schema: 'mfg',
      tables: ['work_order', 'work_center'],
      meta: 'Work orders consume the BOM and produce stock.',
      cols: ['Work order', 'Item', 'Qty', 'Center', 'Status'],
      rows: [
        ['WO-0331', 'Starter kit', '25', 'Assembly', 'Done'],
        ['WO-0332', 'Starter kit', '40', 'Assembly', 'In progress'],
        ['WO-0333', 'Pro kit', '10', 'Assembly', 'Planned'],
        ['WO-0334', 'Drill + case', '60', 'Packing', 'Planned'],
      ],
    },
    {
      name: 'Contracts',
      path: 'Sales / Contracts',
      schema: 'sub',
      tables: ['contract', 'contract_line', 'usage', 'bill_run'],
      meta: 'Recurring billing and usage, invoiced on schedule.',
      cols: ['Contract', 'Customer', 'Plan', 'Next bill', 'MRR'],
      rows: [
        ['CT-0101', 'Globex', 'Annual', 'Jan 01', '1,200.00'],
        ['CT-0102', 'Hooli', 'Monthly', 'Jan 15', '2,580.00'],
        ['CT-0103', 'Initech', 'Usage', 'Jan 31', '940.00'],
        ['CT-0104', 'Umbrella', 'Monthly', 'Feb 01', '310.00'],
      ],
    },
    {
      name: 'AI agents',
      path: 'AI agents / Activity',
      schema: 'core',
      tables: ['api_token', 'approval_task', 'agent_action'],
      meta: 'Agents act through the same commands, audited in their name.',
      cols: ['Agent', 'Action', 'Record', 'State', 'When'],
      rows: [
        ['ops-bot', 'ar.issueInvoice', 'INV-2026-0418', 'Approved', '09:41'],
        ['ops-bot', 'ap.recordBill', 'BILL-0915', 'Waiting', '09:44'],
        ['close-bot', 'ledger.trialBalance', 'Dec 31', 'Read', '09:52'],
        ['sales-bot', 'crm.opportunity.update', 'Fleet renewal', 'Done', '10:03'],
      ],
    },
  ];

  const STEP = 2600;
  const tour = document.querySelector('[data-tour]');
  if (tour) {
    const tabs = tour.querySelector('.tour-tabs');
    const title = tour.querySelector('[data-tour-title]');
    const meta = tour.querySelector('[data-tour-meta]');
    const path = tour.querySelector('[data-tour-path]');
    const tables = tour.querySelector('[data-tour-tables]');
    const grid = tour.querySelector('[data-tour-grid]');
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let i = 0;
    let timer = null;

    MODULES.forEach((m, n) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.role = 'tab';
      b.innerHTML = `<span>${m.name}</span><i></i>`;
      b.addEventListener('click', () => {
        show(n);
        restart();
      });
      tabs.appendChild(b);
    });

    const isNum = (v) => /^-?[\d,]+(\.\d+)?$|^\d+ \/ \d+$|^\d+%$/.test(v);
    function show(n) {
      i = n;
      const m = MODULES[n];
      [...tabs.children].forEach((b, k) => {
        b.classList.toggle('on', k === n);
        b.setAttribute('aria-selected', String(k === n));
      });
      title.textContent = m.name;
      meta.textContent = m.meta;
      path.textContent = `erp.acme.com / ${m.path}`;
      tables.innerHTML = m.tables.map((t) => `<span>${m.schema}.${t}</span>`).join('');
      grid.innerHTML =
        `<thead><tr>${m.cols.map((c, k) => `<th class="${k > 2 ? 'num' : ''}">${c}</th>`).join('')}</tr></thead>` +
        `<tbody>${m.rows
          .map(
            (r, k) =>
              `<tr style="animation-delay:${k * 70}ms">${r
                .map(
                  (v, c) =>
                    `<td class="${c > 2 && isNum(v.replace('-', '')) ? 'num' : ''}">${v}</td>`,
                )
                .join('')}</tr>`,
          )
          .join('')}</tbody>`;
      // On narrow screens the tabs scroll sideways: keep the current one in view.
      if (tabs.scrollWidth > tabs.clientWidth)
        tabs.scrollTo({ left: tabs.children[n].offsetLeft - 8, behavior: 'smooth' });
      tour.classList.remove('run');
      void tour.offsetWidth;
      tour.classList.add('run');
    }
    function restart() {
      clearInterval(timer);
      if (!reduce) timer = setInterval(() => show((i + 1) % MODULES.length), STEP);
    }
    tour.style.setProperty('--step', `${STEP}ms`);
    show(0);
    // Start when visible, pause when off screen.
    new IntersectionObserver(([e]) => (e.isIntersecting ? restart() : clearInterval(timer)), {
      threshold: 0.2,
    }).observe(tour);
  }

  /* Table map: schemas as boxes, flows as lines. */
  const GROUPS = [
    { id: 'crm', label: 'crm', tables: ['lead', 'opportunity', 'activity'] },
    { id: 'sales', label: 'sales', tables: ['so', 'so_line', 'delivery', 'delivery_line'] },
    {
      id: 'ar',
      label: 'ar',
      tables: ['customer', 'invoice', 'invoice_line', 'receipt', 'allocation'],
    },
    { id: 'bank', label: 'bank', tables: ['statement', 'statement_line', 'match'] },
    {
      id: 'purch',
      label: 'purch',
      tables: ['po', 'po_line', 'receipt', 'bill_match', 'landed_cost'],
    },
    { id: 'ap', label: 'ap', tables: ['vendor', 'bill', 'bill_line', 'payment', 'allocation'] },
    { id: 'inv', label: 'inv', tables: ['item', 'warehouse', 'move', 'position', 'bom_line'] },
    {
      id: 'ledger',
      label: 'ledger',
      tables: ['account', 'journal_entry', 'journal_line', 'period', 'fx_rate'],
    },
    { id: 'mfg', label: 'mfg', tables: ['work_order', 'work_center'] },
    { id: 'fa', label: 'fa', tables: ['asset', 'category', 'depreciation'] },
    { id: 'sub', label: 'sub', tables: ['contract', 'contract_line', 'usage', 'bill_run'] },
    { id: 'proj', label: 'proj', tables: ['project', 'task', 'subtask', 'update'] },
    { id: 'tax', label: 'tax', tables: ['tax_code', 'withholding_default'] },
    { id: 'core', label: 'core', tables: ['company', 'app_user', 'role', 'api_token'] },
    { id: 'audit', label: 'audit', tables: ['command_log'] },
  ];
  // [from, to, highlighted]: the highlighted path is an order turning into cash in the books.
  const LINKS = [
    ['crm.opportunity', 'sales.so', 1],
    ['sales.delivery', 'inv.move', 1],
    ['sales.so', 'ar.invoice', 1],
    ['ar.invoice', 'ledger.journal_entry', 1],
    ['bank.statement_line', 'ar.receipt', 1],
    ['ar.receipt', 'ledger.journal_entry', 1],
    ['purch.receipt', 'inv.move', 0],
    ['purch.bill_match', 'ap.bill', 0],
    ['ap.bill', 'ledger.journal_entry', 0],
    ['bank.statement_line', 'ap.payment', 0],
    ['mfg.work_order', 'inv.move', 0],
    ['fa.depreciation', 'ledger.journal_entry', 0],
    ['sub.bill_run', 'ar.invoice', 0],
    ['tax.tax_code', 'ar.invoice_line', 0],
  ];
  const map = document.querySelector('[data-map]');
  if (!map) return;
  const svg = map.querySelector('[data-map-lines]');
  for (const g of GROUPS) {
    const box = document.createElement('div');
    box.className = `map-box g-${g.id}`;
    box.innerHTML =
      `<div class="map-schema mono">${g.label}</div>` +
      g.tables.map((t) => `<div class="map-table mono" data-t="${g.id}.${t}">${t}</div>`).join('');
    map.appendChild(box);
  }
  function draw() {
    const r = map.getBoundingClientRect();
    svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
    svg.innerHTML = '';
    const at = (key) => {
      const el = map.querySelector(`[data-t="${key}"]`);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: b.left - r.left, y: b.top - r.top + b.height / 2, w: b.width };
    };
    LINKS.forEach(([a, b, hot], n) => {
      const p = at(a);
      const q = at(b);
      if (!p || !q) return;
      const fromRight = p.x + p.w < q.x;
      const x1 = fromRight ? p.x + p.w : p.x;
      const x2 = fromRight ? q.x : q.x + q.w;
      const dx = Math.max(40, Math.abs(x2 - x1) / 2) * (fromRight ? 1 : -1);
      const d = `M${x1},${p.y} C${x1 + dx},${p.y} ${x2 - dx},${q.y} ${x2},${q.y}`;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('class', hot ? 'hot' : '');
      path.style.animationDelay = `${n * 120}ms`;
      svg.appendChild(path);
      if (hot) {
        map.querySelector(`[data-t="${a}"]`).classList.add('hot');
        map.querySelector(`[data-t="${b}"]`).classList.add('hot');
      }
    });
  }
  draw();
  new ResizeObserver(draw).observe(map);
  new IntersectionObserver(([e]) => map.classList.toggle('live', e.isIntersecting), {
    threshold: 0.15,
  }).observe(map);
})();

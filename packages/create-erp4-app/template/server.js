// {{name}}: an ERP4 app. Add your screens here; erp4.js signs in and calls ERP4's API.
//
//   ERP4_URL=https://erp.example.com APP_URL=http://localhost:4310 npm start
//
// Every read is a GET from ERP4's catalog (GET {ERP4_URL}/v1/catalog lists them) and every write
// is a command (erp4.run). Writes follow ERP4's rules: they may wait for a person's approval.

import { esc, startApp } from './app.js';

/** A screen in the app's menu. */
const screen = (nav, handler) => Object.assign(handler, { nav });

startApp({
  name: '{{name}}',
  routes: {
    'GET /': screen('Home', async ({ erp4, session, page }) => {
      const companies = await erp4.get(session.tokens, '/v1/core/companies', session.companyId);
      return page(
        'Home',
        `<h1>Hello from {{name}}</h1>
         <p class="muted">Signed in to ERP4. This app sees these companies:</p>
         <div class="card"><table><tr><th>Code</th><th>Name</th><th>Currency</th></tr>
         ${companies.map((c) => `<tr><td>${esc(c.code)}</td><td>${esc(c.name_en)}</td><td>${esc(c.functional_currency)}</td></tr>`).join('')}
         </table></div>`,
      );
    }),

    'GET /customers': screen('Customers', async ({ erp4, session, page }) => {
      const rows = await erp4.get(session.tokens, '/v1/ar/customers', session.companyId);
      return page(
        'Customers',
        `<h1>Customers</h1><div class="card"><table><tr><th>Code</th><th>Name</th><th>Currency</th></tr>
         ${rows.map((c) => `<tr><td>${esc(c.code)}</td><td>${esc(c.name_en)}</td><td>${esc(c.currency)}</td></tr>`).join('')}
         </table></div>`,
      );
    }),
  },
});

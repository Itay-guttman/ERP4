# ERP4 WMS

The reference [ERP4 app](../../docs/apps.md): the warehouse floor's view of ERP4, on a phone.

- **Picking**: open sales orders, and for each one its lines sorted by bin, with what is on hand
  and what is short. Mark an order "picking" or "picked" (written to ERP4's _Pick status_ column on
  the sales order).
- **Stock**: every stocked item with its quantity on hand and its bin (written to ERP4's _Bin_
  column on the item).

## Run

```bash
ERP4_URL=http://localhost:5173 APP_URL=http://localhost:4310 npm start
```

Then in ERP4: **Apps → ERP4 WMS → Install**, with the address where the app runs. Installing
creates the _Bin_ and _Pick status_ columns. Open http://localhost:4310 and sign in with ERP4.
`LANG_UI=he` runs it in Hebrew.

With `docker build -t erp4-wms . && docker run -p 4310:4310 -e ERP4_URL=… -e APP_URL=https://… erp4-wms`
it runs anywhere; use https for `APP_URL` in production.

Writes follow ERP4's rules: if the person signed in with approval mode, a change waits for
approval in ERP4.

Tested end to end against a running ERP4 in `apps/server/src/wms.int.test.ts`.

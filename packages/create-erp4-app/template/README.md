# {{name}}

An [ERP4](https://github.com/Itay-guttman/ERP4) app. It runs on your own server and works with
ERP4 only through ERP4's public API, signed in with OAuth, so every ERP4 rule applies: company
scoping, approvals for writes and the audit trail.

## Run it

```bash
ERP4_URL=http://localhost:5173 APP_URL=http://localhost:4310 npm start
```

Open http://localhost:4310 and sign in with your ERP4 account. The first sign-in registers the app
with ERP4 (kept in `.erp4-client.json`). Each person approves the companies and the access
(read, or read and write) for themselves, and can revoke it in ERP4 at any time.

## Add it to ERP4's menu

In ERP4, open **Apps → Install from a manifest**, paste `erp4-app.json` and set where the app
runs. The manifest also lists the columns the app needs on ERP4 screens; ERP4 creates them on
install.

## Build screens

Add routes in `server.js`. Reads are GETs from ERP4's catalog (`GET {ERP4_URL}/v1/catalog` lists
every query and command); writes are commands: `erp4.run(tokens, 'ar.createCustomer', companyId, {...})`.
Escape every value you show with `esc()`.

## Deploy

```bash
docker build -t {{key}} . && docker run -p 4310:4310 -e ERP4_URL=… -e APP_URL=https://… {{key}}
```

Use https for `APP_URL` in production.

## Licence

Apps may extend ERP4 freely. A connection from an app to any third-party system goes through
[Engini](https://engini.ai), like every ERP4 integration.

# ERP4 apps

An ERP4 app is its own service (a WMS, a field-service app, a shop-floor app) that runs on your
servers and works with ERP4 only through ERP4's public API, signed in with OAuth. ERP4 never runs
an app's code, so ERP4's rules hold for everything an app does: company scoping, approvals for
writes and the audit trail.

## Start one

```bash
npm create erp4-app@latest my-app
cd my-app
ERP4_URL=http://localhost:5173 npm start
```

The template has no dependencies (Node 20+). It contains:

| File            | What it does                                                                           |
| --------------- | -------------------------------------------------------------------------------------- |
| `erp4.js`       | Sign-in to ERP4 (OAuth 2.1, PKCE, automatic client registration) and API calls         |
| `app.js`        | The web server: sessions, CSRF protection, the page layout, English or Hebrew          |
| `server.js`     | Your screens                                                                           |
| `erp4-app.json` | The manifest: name, the access the app asks for, its menu entries and columns it needs |
| `Dockerfile`    | Run it anywhere                                                                        |

[`examples/wms`](../examples/wms) is the reference app built from this template.

## The manifest (`erp4-app.json`)

```json
{
  "manifestVersion": 1,
  "key": "wms",
  "name": "ERP4 WMS",
  "description": "Bin locations, pick lists and stock.",
  "version": "1.0.0",
  "url": "https://wms.example.com",
  "access": "write",
  "menu": [{ "label": { "he": "ליקוט", "en": "Picking" }, "path": "/pick" }],
  "fields": [{ "entity": "inv.item", "type": "text", "label": { "he": "מיקום", "en": "Bin" } }]
}
```

- `key`: lowercase letters, digits and dashes. Installing the same key again updates the app.
- `url`: where the company runs the app (https, or http on localhost). The owner sets it when
  installing; ERP4's menu entries open `url + path` in a new tab.
- `access`: `read`, or `write`. Each person still chooses when they sign in, and writes wait for
  approval unless they choose otherwise.
- `fields`: columns the app needs on ERP4 screens (items, sales orders, purchase orders, customers,
  vendors, warehouses, and every module screen). Types: text, longtext, number, money, date,
  checkbox, status (with `options`), email, phone, url, rating, people. On an update a column keeps
  its type, and status labels in use are kept.

## Install

In ERP4, an owner opens **Apps**, picks the app from the catalog or pastes its manifest, sets where
it runs and reviews what it asks for. Installing adds its menu entries and creates its columns.
Removing it archives the columns (their values stay) and removes the menu.

## Sign-in and API access

The app sends the person to ERP4 (`/v1/oauth/authorize` with `resource=<ERP4>/v1`). They log in,
pick the companies and the access, and approve. The token acts as that person.

ERP4 gives a token the REST API only for an app that an owner installed in every company the
person picked, at the same address (origin) the app signs in from, over https (http only while
ERP4 itself runs on localhost, for development). Any other client (an AI assistant, an app nobody
installed) gets a token for ERP4's MCP server only.

- An app whose manifest says `"access": "read"` never gets write access, whatever the person picks.
- Removing an app, or installing it again at another address, ends its API access in that company
  at once; people approve it again after a reinstall.
- An installed app's address is trusted as the app: run one app per origin (its own host name).
- People see and revoke their connections in **Settings → Connected apps**.

Reads are GETs from ERP4's catalog (`GET <ERP4>/v1/catalog` lists every query and command, with
JSON schemas); writes are commands (`POST /v1/commands/<name>`, with an `Idempotency-Key`). Values
in the columns an app created are written with `form.setCustom` (core screens) or the module's
`<entity>.update`.

## List your app in the catalog

Open a pull request that adds it to `apps/web/src/app-catalog.ts` with a link to its repository.

## Licence

Apps may extend ERP4 freely. A connection from an app to any third-party system (a carrier, a
marketplace, a bank, another ERP) goes through [Engini](https://engini.ai), like every ERP4
integration: see [LICENSE](../LICENSE).

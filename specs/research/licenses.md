# ERP4 license research (verified 2026-11-28)

Method: every row below was checked at a primary source on 2026-11-28. For GitHub repos the LICENSE file was read raw (`raw.githubusercontent.com`) or through the GitHub license API, which reads the repo's own LICENSE file. Web pages were fetched directly. "Commercial closed product OK?" means: may we build and sell a closed or source-available product that uses it as a dependency, or sits alongside it. This is not legal advice. Have counsel confirm anything we plan to depend on.

## 1. License models (texts we might adopt or must respect)

| Item | Exact license / version | Primary source opened | Key quote / paraphrase | Closed commercial product OK? |
|---|---|---|---|---|
| n8n core | Sustainable Use License, Version 1.0 (SUL) | https://github.com/n8n-io/n8n/blob/master/LICENSE.md | "You may use or modify the software only for your own internal business purposes or for non-commercial or personal use. You may distribute the software or provide it to others only if you do so free of charge for non-commercial purposes." | **No** for embedding or reselling n8n. A separate commercial agreement with n8n is needed. Calling a customer's own n8n over its API is fine. |
| n8n `.ee` files | n8n Enterprise License (LICENSE_EE.md) | https://github.com/n8n-io/n8n/blob/master/LICENSE_EE.md | Production use only with a valid n8n Enterprise license. Dev and test use is free. "it is forbidden to copy, merge, publish, distribute, sublicense, and/or sell the Software." | **No** |
| n8n `.ee` convention | (part of LICENSE.md) | same LICENSE.md | Files with ".ee." in the filename or ".ee" in the dirname are NOT under SUL. They need an n8n Enterprise License. Branches other than `master` are "not licensed". Third-party parts keep their own licenses. | n/a. It is a pattern we could copy for our own open-core split. |
| n8n docs / FAQ on SUL adoption | n/a | https://docs.n8n.io/sustainable-use-license/ (now redirects to https://docs.n8n.io/n8n-community-license) | FAQ "Can I use n8n's Sustainable Use License for my own project?" answers "Yes! We're excited to see more software use the Sustainable Use License." Also: "We encourage anyone who wants to use the Sustainable Use License." It notes n8n was Apache 2.0 + Commons Clause until 17 March 2022. | **Yes**, we may adopt SUL text for our own product, per n8n's own FAQ. |
| fair-code | Not a license, a model | https://faircode.io/ | "Fair-code is not a software license." Software that is free to use, source-available, extensible by anyone, "commercially restricted by its authors". | n/a |
| Elastic License 2.0 | ELv2 | https://www.elastic.co/licensing/elastic-license | Three limitations: (1) no providing it "as a hosted or managed service" exposing a substantial set of features; (2) no circumventing or removing license-key functionality; (3) no removing licensing, copyright or other notices. | Using an ELv2 dependency inside a self-hosted product we sell: generally yes. Offering it as a managed service: no. We can also adopt ELv2 for our own code. |
| Business Source License | BSL 1.1 (MariaDB) | https://mariadb.com/bsl11/ | Rights convert to the Change License "on the Change Date, or the fourth anniversary of the first publicly available distribution of a specific version ... whichever comes first". This happens per version. The Change License must be GPLv2-or-later or GPL-compatible. The Additional Use Grant may permit limited production use. Otherwise there is no production use without a commercial license. | Depends on the licensor's Additional Use Grant. By default production use needs a commercial license. 4 years is the maximum. |
| Functional Source License | FSL-1.1-ALv2 / FSL-1.1-MIT | https://fsl.software/ ; Sentry's https://github.com/getsentry/sentry/blob/master/LICENSE.md | "a Fair Source license that converts to Apache 2.0 or MIT after two years". Each version converts separately. A different change license is not allowed under the FSL name. Sentry's LICENSE.md is "FSL-1.1-Apache-2.0". Competing Use = a commercial product that "substitutes for the Software" or for the licensor's existing product. | Yes, unless the product competes with or substitutes for the licensor's product. Suitable for our own code. |
| AGPLv3 | GNU AGPL v3, 19 Nov 2007 | https://www.gnu.org/licenses/agpl-3.0.txt | Section 13: "if you modify the Program, your modified version must prominently offer all users interacting with it remotely through a computer network ... an opportunity to receive the Corresponding Source". | Only if we do not modify or combine AGPL code into our product. Keep it as a separate, unmodified service. Otherwise our source must be offered to network users. |
| LGPLv3 | GNU LGPL v3, 29 June 2007 | https://www.gnu.org/licenses/lgpl-3.0.txt | Confirmed from the full text (165 lines): no occurrence of "network" or "remote". **No network-use clause.** LGPLv3 = GPLv3 + additional permissions. The AGPL s13 trigger does not exist. | Yes for using it as a library ("Application" that uses its interface). Changes to the library itself stay LGPL, and users must be able to relink or replace it. |

## 2. ERP / platform projects

| Project | Exact license | Primary source opened | Key quote / paraphrase | Closed commercial product OK? |
|---|---|---|---|---|
| Odoo 19 Community | LGPLv3 | https://www.odoo.com/documentation/19.0/legal/licenses.html ; https://github.com/odoo/odoo/blob/19.0/LICENSE | "Odoo 19 Community Edition is licensed under LGPL version 3". LICENSE on branch 19.0: "Odoo is published under the GNU LESSER GENERAL PUBLIC LICENSE, Version 3". The GitHub default branch is now **20.0**. | Yes for modules or apps that use it as a library. Changes to Odoo core stay LGPL. |
| Odoo 19 Enterprise | Odoo Enterprise Edition License v1.0 | same docs page | Use only "with a valid Odoo Enterprise Subscription for the correct number of users". "It is forbidden to publish, distribute, sublicense, or sell copies of the Software". You may write modules under a compatible license (LGPL, MIT, proprietary). | Modules only. Enterprise itself cannot be redistributed. |
| Odoo Apps by Odoo SA | Odoo Proprietary License v1.0 | same docs page | Use only with a purchased license or written agreement. | No |
| Odoo trademark policy | **UNVERIFIED** | No standalone trademark policy page found on odoo.com (`/trademark` returns 404; search found none) | The Partnership Agreement grants partners "Right to use 'Odoo' trademark" (secondary search result only). | Assume "Odoo" may not be used in our product name. |
| Frappe Framework | MIT | https://github.com/frappe/frappe/blob/develop/LICENSE | "The MIT License. Copyright (c) 2016-2021 Frappe Technologies Pvt. Ltd." | **Yes** |
| Frappe trademark | Frappe "License and Trademark" policy, updated 28 June 2026 | https://docs.frappe.io/legal/others/license-and-trademark.md | The license covers code only, not marks. Written permission is needed to "Use a Frappe trademark as part of a company, product, or service name". "Built for / Compatible with ERPNext" is allowed without permission. Frappe CRM and Helpdesk are AGPLv3. | Yes, if we do not use Frappe or ERPNext in our product name. |
| Frappe database | MariaDB primary. PostgreSQL is a supported second backend. | https://github.com/frappe/frappe (README; `frappe/database/` has `mariadb`, `postgres`, `sqlite`, `duckdb`); https://github.com/frappe/frappe/blob/develop/.github/workflows/server-tests.yml ; https://docs.frappe.io/framework/user/en/guides/database-settings/postgres-database-setup.md | README: "uses Python and MariaDB on the server side". CI comment: "Always run against postgres too -- it is a supported backend". CI tests mariadb:11.8 + postgres:18.0. Docs: `bench new-site --db-type postgres`. ERPNext (the app) on Postgres was NOT verified at a primary source. Forum posts say it is not supported. | n/a |
| ERPNext | GPLv3 | https://github.com/frappe/erpnext/blob/develop/license.txt | "GNU GENERAL PUBLIC LICENSE Version 3, 29 June 2007" | Not as a distributed closed derivative. |
| Tryton | GPLv3 or later | https://github.com/tryton/tryton (official mirror, monorepo) trytond/LICENSE + trytond/COPYRIGHT | "either version 3 of the License, or (at your option) any later version". The old `tryton/trytond` repo is archived. | Not as a distributed closed derivative. |
| Apache OFBiz | Apache-2.0 | https://github.com/apache/ofbiz-framework/blob/trunk/LICENSE | Apache License 2.0 | **Yes** (keep NOTICE) |
| iDempiere | GPLv2 | https://github.com/idempiere/idempiere/blob/master/LICENSE.md | LICENSE.md is "GNU General Public License Version 2, June 1991". The README badge says GPL-2.0. | Not as a distributed closed derivative. |
| Dolibarr | GPLv3 or later | https://github.com/Dolibarr/dolibarr/blob/develop/COPYING (+ COPYRIGHT) | COPYRIGHT: "either version 3 of the License, or (at your option) any later version (GPL-3+)" | Not as a distributed closed derivative. |
| **Akaunting** | **BSL 1.1** (no longer GPL) | https://github.com/akaunting/akaunting/blob/master/LICENSE.txt | Additional Use Grant: production use is allowed except (1) more than two users, one company or 1,000 invoices, (2) rebranding or white-labelling, (3) an "Accounting Service" for third parties. Change Date: 4 years after publication. Change License: GPLv3. Git history: GPLv3 from 2017, switched to BSL in the "akaunting 3.1" commit of 2023-10-03. | **No** without a commercial license. |
| metasfresh | GPLv2 | https://github.com/metasfresh/metasfresh/blob/master/LICENSE.md ; backend/LICENSE.md on default branch `new_dawn_uat` | "GNU GENERAL PUBLIC LICENSE Version 2, June 1991". There is no root LICENSE on the default branch, so the GitHub API reports none. The README badge says GPL. | Not as a distributed closed derivative. |
| **NocoBase** | **NocoBase License Agreement** (updated 16 Nov 2026, applies to v3+): Community = Apache-2.0 **plus supplementary terms that prevail** | https://github.com/nocobase/nocobase/blob/v3/LICENSE.txt (default branch v3); main branch version dated 24 Feb 2026 | 5.1: Community "can be used for commercial purposes". 5.2: you may not remove the "AI + NocoBase" / "Build reliable business systems" statement and link from the app UI. 5.4: no public AI-app or agent-platform SaaS. 5.5: no public plugins that clone Commercial features. Commercial-edition features are not Apache. | Restricted. Not plain Apache-2.0: branding stays and certain products are barred. Removing branding needs the Commercial license. |
| **Directus** | **Monospace Sustainable Core License 1.0 (MSCL-1.0-GPL)**, no longer BSL | https://github.com/directus/directus/blob/main/license | Permitted for any purpose except a "Competing Use", meaning offering it to parties in competition with the Licensor's paid offerings. No circumventing the license key. Becomes GPL-3.0 4 years after release. Git history: BSL 1.1 (Monospace) until the April/May 2026 commits "Update license" and "Add licensing (#27417)". | Yes as a backend inside our product, provided we do not compete with Directus' own commercial offering. Get legal review. |
| Twenty CRM | AGPLv3 + "Twenty Application Exception" (s7 additional permission); `/* @license Enterprise */` files are commercial; SDK/CLI/twenty-ui/apps are MIT | https://github.com/twentyhq/twenty/blob/main/LICENSE | Apps built only against Twenty's published APIs, SDKs and manifests "may [be licensed] under terms of your choice, including proprietary terms". Modifying Twenty itself brings in full AGPL including s13. Added 2026-07-30 with a trademark policy (.github/TRADEMARK.md). | Yes for separate apps on its APIs. No for a modified core shipped closed. |

## 3. Libraries we plan to use

| Library | License | Primary source opened | Closed commercial OK? |
|---|---|---|---|
| Kysely | MIT | https://github.com/kysely-org/kysely/blob/master/LICENSE | Yes |
| pg-boss | MIT | https://github.com/timgit/pg-boss/blob/master/LICENSE | Yes |
| Fastify | MIT | https://github.com/fastify/fastify/blob/main/LICENSE | Yes |
| Zod | MIT | https://github.com/colinhacks/zod/blob/main/LICENSE | Yes |
| TanStack Table | MIT | https://github.com/TanStack/table/blob/main/LICENSE | Yes |
| TanStack Router | MIT | https://github.com/TanStack/router/blob/main/LICENSE | Yes |
| TanStack Query | MIT | https://github.com/TanStack/query/blob/main/LICENSE | Yes |
| Radix UI Primitives | MIT | https://github.com/radix-ui/primitives/blob/main/LICENSE | Yes |
| shadcn/ui | MIT | https://github.com/shadcn-ui/ui/blob/main/LICENSE.md | Yes |
| Tailwind CSS | MIT | https://github.com/tailwindlabs/tailwindcss/blob/main/LICENSE | Yes (Tailwind Plus/UI templates are separate and paid; not checked) |
| i18next | MIT | https://github.com/i18next/i18next/blob/master/LICENSE | Yes |
| decimal.js | MIT | https://github.com/MikeMcl/decimal.js/blob/master/LICENCE.md | Yes |
| Vitest | MIT | https://github.com/vitest-dev/vitest/blob/main/LICENSE | Yes |
| Playwright | Apache-2.0 | https://github.com/microsoft/playwright/blob/main/LICENSE | Yes |
| fast-check | MIT | https://github.com/dubzzz/fast-check/blob/main/LICENSE | Yes |
| Testcontainers (node) | MIT | https://github.com/testcontainers/testcontainers-node/blob/main/LICENSE | Yes |
| **MCP TypeScript SDK** | **Mixed: Apache-2.0 (new contributions) + MIT (un-relicensed older contributions); docs CC-BY-4.0** | https://github.com/modelcontextprotocol/typescript-sdk/blob/main/LICENSE | Yes. Both are permissive. Ship both notices. Changed 2026-01-13. |
| Drizzle ORM | Apache-2.0 | https://github.com/drizzle-team/drizzle-orm/blob/main/LICENSE | Yes |
| Medici | MIT | https://github.com/flash-oss/medici/blob/master/LICENSE | Yes (note: it is a MongoDB/Mongoose ledger, not Postgres) |
| TigerBeetle | Apache-2.0 | https://github.com/tigerbeetle/tigerbeetle/blob/main/LICENSE | Yes |
| Supabase (main repo) | Apache-2.0 | https://github.com/supabase/supabase/blob/master/LICENSE | Yes (sub-projects such as Realtime and Auth have their own repos and licenses; not checked) |
| PostgreSQL | PostgreSQL License (BSD/MIT-like) | https://github.com/postgres/postgres/blob/master/COPYRIGHT | Yes. "Permission to use, copy, modify, and distribute this software ... for any purpose, without fee". |
| Turborepo | MIT | https://github.com/vercel/turborepo/blob/main/LICENSE | Yes |
| pnpm | MIT | https://github.com/pnpm/pnpm/blob/main/LICENSE | Yes |

## Notes and surprises

1. **Directus is no longer BSL.** Since April/May 2026 it uses the Monospace Sustainable Core License 1.0 (MSCL-1.0-GPL). It bars "Competing Use" and license-key circumvention, and converts to GPL-3.0 after 4 years.
2. **Akaunting is BSL 1.1, not GPL.** The switch came with v3.1 (2023-10-03). Free production use is capped at 2 users, 1 company or 1,000 invoices. White-labelling is barred.
3. **NocoBase is not plain Apache-2.0.** The Nov 2026 agreement adds terms that override Apache: a mandatory in-app NocoBase attribution, and bans on AI-platform SaaS and on cloning Commercial features.
4. **Twenty is AGPL with a new Application Exception** (July 2026). Proprietary apps built against its APIs and SDKs are explicitly allowed. Its SDK and UI packages are MIT.
5. **MCP TypeScript SDK is in transition from MIT to Apache-2.0** (dual notice). Both are permissive. Include both.
6. **n8n explicitly invites other projects to adopt SUL.** It is still not open source per OSI, and n8n says so itself. The docs URL moved to /n8n-community-license.
7. **Frappe supports PostgreSQL in CI** (postgres:18.0 alongside mariadb:11.8), but MariaDB is primary per the README. ERPNext on Postgres was not verified at a primary source.
8. **Odoo GitHub default branch is now 20.0.** The 19.0 branch LICENSE is LGPLv3. No Odoo trademark policy page was found (UNVERIFIED).
9. Medici is a MongoDB-based double-entry library. Flag this if the stack is Postgres-only.
10. GitHub's API reports "NOASSERTION" for SUL, BSL, MSCL, NocoBase, Twenty and the MCP SDK. Always read the file itself.

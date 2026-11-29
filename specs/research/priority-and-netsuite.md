# Priority and NetSuite: screen model and migration sources

Research date: 2026-11-28. Read-only web research from primary sources.

ERP4 copies Priority's screen model as **behavior only**. We do not copy Priority's code, screens, text, icons or any other assets. The Priority entity names below are listed only so a migration tool can map *from* Priority. They are not names for ERP4.

**Legend:** Each fact carries the URL it came from. **UNVERIFIED** means I could not open a primary source that confirms it, so treat it as a lead and check it on a live tenant (`$metadata`) before relying on it.

## Sources read

| # | Source | Status |
|---|---|---|
| S1 | Priority SDK PDF, "PDF last generated: Aug. 16, 2026" (covers up to SDK 26.0). https://cdn.priority-software.com/docs/PrioritySDK.pdf | Read in full (text extracted, 17.7k lines) |
| S2 | Priority REST API intro (fair use, licensing, limits). https://prioritysoftware.github.io/restapi/ | Read |
| S3 | REST API, Requesting Data. https://prioritysoftware.github.io/restapi/request/ | Read |
| S4 | REST API, Querying Data. https://prioritysoftware.github.io/restapi/query/ | Read |
| S5 | REST API, Authenticating. https://prioritysoftware.github.io/restapi/authenticate/ | Read |
| S6 | REST API, Modifying Data ($batch etc.). https://prioritysoftware.github.io/restapi/modify/ | Read (batch and composite-key sections) |
| S7 | REST API, Release Notes. https://prioritysoftware.github.io/restapi/releasenotes/ | Read |
| S8 | Priority ODBC driver. https://prioritysoftware.github.io/odbc | Read |
| S9 | Priority MCP Server. https://prioritysoftware.github.io/mcp/ | Read (intro and tool list) |
| S10 | Priority Webhooks. https://prioritysoftware.github.io/webhooks | Read |
| S11 | Priority Web SDK. https://prioritysoftware.github.io/api | Table of contents only |
| S12 | Priority pricing / plans. https://www.priority-software.com/pricing/ (reached via https://www.priority-software.com/?p=48823) | Read |
| S13 | Priority Wholesale & Logistics. https://www.priority-software.com/erp/wholesale-logistics/ | Read |
| S14 | Priority Manufacturing ERP landing page. https://www.priority-software.com/lp/manufacturing-erp/ | Read |
| S15 | Priority Commercial License Module (marketplace). https://market.priority-software.com/p/55-commercial-license-module/ | **Could not open** (TLS certificate error). Search snippet only. |
| N1 | SuiteQL through REST. https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_157909186990.html | Read |
| N2 | REST Collection Paging. https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_156414087576.html | Read |
| N3 | Concurrency limits by service tier. https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/bridgehead_1500275603.html | Read |
| N4 | Extracting Data from NetSuite. https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_N464759.html | Read |
| N5 | OAuth 2.0 for REST Web Services. https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_157780312610.html | Read |
| N6 | SOAP Removal Plans FAQ. https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/article_2104046421.html | Read |
| N7 | Concurrency governance pages (search snippets only): https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_164095787873.html, https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/bridgehead_1502455060.html | Snippets |
| N8 | Metadata catalog (snippets): https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_1540810174.html, https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_1545126526.html | Snippets |
| N9 | Supported records (snippets): https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/chapter_1558962745.html, https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/article_3100712104.html | Snippets. The table did not render. |
| N10 | Export search results / Persist (CSV) (snippets): https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_N663983.html, https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/article_1029112142.html, https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_N464443.html | Snippets |

---

## 1. Priority SDK: the form model (S1)

### 1.1 Forms, base tables and form trees

- **A form is a window onto exactly one base table.** It shows the table's rows, and every insert, update or delete in the form writes back to that table. The form inherits column names, widths, titles and types from the table. The SDK advises giving a form the same name as its base table and creating a new base table for each new form (S1, "Forms → Base Table").
- Form attributes: internal name, title, base table, **application** (a code that groups forms, for example FNC, and is also used for target-form resolution) and **module** (a licensing unit: users see only the forms of the modules they bought; custom forms use "Internal Development"). (S1)
- **Query forms** are read-only, for example Warehouse Balances (WARHSBAL), which is computed from transactions. Forms can also block deletion, or be "insert/update only" (S1).
- **Form capacities:** 600 columns, 100 Actions, 100 sub-level forms, zoom (drill-down) depth of 10 forms, upper-level auto-refresh up to 10 levels, 10 sort columns, 78 tables in one form (S1, "Form Capacities").

### 1.2 Sub-level forms ("sons") and the form tree

- Forms form a **tree**. The **root form** opens from a menu (for example, Sales Orders) and has no upper-level form. Its branches are sub-level forms, which can have their own sub-levels. One form can have several sibling sub-levels, for example Order Items and Tasks under Sales Orders (S1, "Sub-level Forms").
- The relationship is **one-to-many** by default. Set "One-to-Many = N" to make it **one-to-one** (S1).
- **Parent-child link rule:** "If the upper-level form has an autounique key, the link is made through the column comprising that key. Otherwise, the link is made through each column of its unique key." The link is written as a **condition on the child's column**: `:ORDERS.ORD` for an updatable child. A query child uses `=:formname.column`, and the leading `=` lets the parent be deleted even though child rows show. Wildcards: `:$$.ORD` means "my upper-level form", and `:$$.@` means "same column name" (S1, "Linking Upper-level and Sub-level Forms").
- **Position in the tree:** each sub-level has an integer order. The lowest integer is the **default sub-level**. The root form is linked to a menu with its own position integer (stored in the MENU table), or it can be opened from another form through an Action (S1, "Creating a Form Tree", "Linking the Tree to a Menu").
- **Conditions:** a column condition is either a plain **query condition** (filters which rows are retrieved) or an **Assign condition** (filters *and* puts the value on new rows). Assign conditions are how one table serves several forms. For example, DOCUMENTS is filtered by TYPE into Customer Shipments (DOCUMENTS_D), Goods Receiving Vouchers (DOCUMENTS_P) and Warehouse Transfers (DOCUMENTS_T), and a new row inserted in DOCUMENTS_D gets TYPE = D automatically (S1, "Conditions of Record Display and Insertion").

### 1.3 Keys and automatic key assignment

- **Autounique key:** one per table at most. It is a single INT column, must be key #1 and works like an identity column. It is assigned on insert ("increasing the counter by 1"). Every table also needs **at least one unique key** (the user-facing key, for example ORDNAME or CUSTNAME). If an autounique key exists, a unique key must be key #2 (S1, "Rules for Keys", "The Autounique Key").
- Tables are joined on the internal autounique number, not the user code. For example, ORDERS stores CUST, the internal number of CUSTOMERS. The user types the customer *code*, and the built-in fill trigger finds the internal number (S1, "Join Columns").
- **Why link on the internal number:** built-in update triggers forbid changing a column that links forms, so linking on the user code would freeze that code (the SDK's PART/PARTARC example). Linking on the system-assigned key avoids this (S1, "Update Triggers").
- **Record links** (deep links) are built from the autounique key, or from the unique key, depending on which keys exist and what the form shows (S1, "Keys and record links").

### 1.4 Imported (join) columns, zoom and target forms

- A form shows columns **imported** from join tables. For example, ORDERS shows the customer name from CUSTOMERS. The join must use *all* columns of the join table's unique or autounique key. Imported columns are usually read-only and are filled by built-in fill triggers when the user enters the key. **Multiple joins** (the same table twice, told apart by Join ID and Column ID, as with send and receive warehouses in DOCUMENTS_T) and **outer joins** (`?`, at most 10 per form) are supported (S1, "Imported Data", "Join Columns", "Special Joins").
- **Zoom / target form:** from any imported column, the user can jump to the **target form**. By default this is the root form whose name equals the join table's name. It can be overridden by a "main target" (M), an "application target" (Z, same application code only) or a per-column target. Precedence: column > application > main > default. The NULL form disables the jump. When column names differ between forms, a ZOOMCOLUMNS mapping is used (S1, "Accessing Related Forms").
- **Dynamic zoom:** a hidden column ZOOM1 holds the target form's internal ID for each row. For example, the Audit Trail opens the correct document form for each row's document type, using the DOCTYPES.EXEC column (S1, "Dynamic Access").

### 1.5 Triggers (the behavior layer)

- **Built-in triggers** (automatic, not code):
  - check that unique-key columns are filled, insert the row and assign the autounique key;
  - when a user types an existing unique key, **load that row and switch from insert to update mode**;
  - check that imported values exist and auto-fill the other imported columns;
  - enforce referential integrity: a row whose key is imported elsewhere, including a parent with children, cannot be deleted;
  - check privileges.

  Field triggers run when the user leaves a column. Row triggers run when the user leaves a row. Built-in insert, update and delete triggers affect only the base table (S1, "Built-in Triggers").
- **Custom triggers** are SQL code:
  - column triggers: CHECK-FIELD, POST-FIELD, CHOOSE-FIELD, SEARCH-FIELD, SEARCH-ALL-FIELD;
  - row triggers: PRE- and POST- versions of INSERT, UPDATE and DELETE;
  - form triggers: PRE-FORM, POST-FORM.

  Order: CHECK before POST, built-in before custom, PRE → built-in → POST. Triggers with the same event run **alphabetically by name**. ERRMSG or END stops the chain, and WRNMSG does not. If a CHECK-FIELD fails, the POST-FIELD triggers are skipped (S1, "Order of Trigger Execution").
- **Actions** (the "direct activations"): from the current row, run a root form (with its tree), a report or a procedure, in the foreground or background. The current row is passed as input. The revision codes TAKEDIRECTACT and DELDIRECTACT show that the internal name is "Direct Activation" (S1, "Actions", revision codes).
- **Procedures:** step-based programs with parameters, user input, flow control and messages. They can run a processed report or a program. **Reports** have their own column and grouping model (S1, table of contents; not studied in depth).
- **Form refresh:** a timed auto-refresh per tree node, the REFRESH command, and `:ACTIVATEREFRESH = 1` to refresh after an Action (S1, "Form Refresh").
- **Webhooks** are fired from BPM (status business rules) per document type. The payload is the form fields you choose, and the headers include `priority-form-name` (S10).

### 1.6 Dictionary

- Table Dictionary, Column dictionary and Keys are each edited through forms (Table Generator → Columns, Keys, Key Columns). DBI scripts handle `CREATE TABLE … AUTOUNIQUE(col) UNIQUE(col)` and key changes (S1, "Tables", "DBI"). Column types include CHAR, INT, REAL, DATE, TIME and DAY. CHAR columns are at most 120 characters (S1, "Rules for Columns"). Example DDL from S1: `ORDSTATUS (INT,13,…) … AUTOUNIQUE (ORDSTATUS) UNIQUE (ORDSTATUSDES);`.

### 1.7 How customizations are named and survive upgrades

- **Four-letter prefix** on every custom entity (tables, forms, procedures, reports, triggers, functions, interfaces) and on every sub-entity added to a standard entity (a new column in a standard form or table), for example `XXXX_CUSTOMERS` or `XXXX_LOADFNC`. Custom code variables also use the prefix, so they never collide with future system variables. Names are at most 20 characters, alphanumeric or `_`, start with a letter and are not reserved words (S1, "Names").
- Custom triggers carry a prefix or suffix, and the first letter controls alphabetical order, for example `ZXXX_POST-INSERT` to run after the standard trigger. **Exception:** SEARCH-FIELD triggers cannot be renamed, so a future standard revision may overwrite a customization there (S1, "Forms" rules).
- Custom form messages are numbered above 500. Labels have 4+ digits. Use a join or column ID above 5 for custom multiple joins (S1).
- **Hard rules:** never INSERT or UPDATE standard tables directly (use form interfaces); never base a custom form on a standard table; never change standard columns or unique keys; never add a standard form as a sub-level (S1, "Code", "Tables", "Forms").
- **Moving customizations:** the system logs every dictionary change per user. A developer bundles changes into a **Version Revision** (Revision Steps with codes such as DBI, TAKEDIRECTACT, DELFORMCOL, TAKEENTHEADER) and runs "Prepare Upgrade", which produces a shell file `NN.sh` that installs on another system (S1, "Installing your Customizations").

### 1.8 Concepts ERP4 should copy (as behavior)

1. **Metadata-driven screens:** a screen = entity + columns + conditions + child screens, all stored as data, not code.
2. **The screen tree:** root screen → ordered child screens, with the first child as the default. The parent-child link is declared as "child column = parent key". A one-to-one child is a flag on the link.
3. **Internal surrogate key plus a user-facing unique key** on every entity. Links and foreign keys always use the surrogate key, so user codes stay renameable.
4. **Typing an existing key loads that record (insert → update)**, and typing a foreign code auto-fills the joined columns.
5. **Zoom from any reference field** to the master record's screen, with default, app-level and column-level overrides, plus dynamic zoom by document type.
6. **Assign conditions:** one table serves many screens (document types), and a new row inherits the filter value.
7. **Actions on a row:** run a report, procedure or child screen tree, in the foreground or background.
8. A **declarative row and column event pipeline** (validate → built-in → after) with deterministic ordering.
9. **Customization isolation:** a namespace prefix for tenant extensions, extensions on standard screens kept as separate records, and a revision bundle that can be exported and replayed.
10. **Form interfaces as the only write path for bulk loads:** imports run the same validations a user would trigger.

### 1.9 Pitfalls not to repeat

- **SQL triggers as the customization layer:** arbitrary SQL runs inside the UI transaction. Ordering depends on alphabetical names. A trigger can be overwritten by vendor upgrades (SEARCH-FIELD). Variables can collide with future system variables. Interfaces fired from triggers can loop (S1 warns about this). ERP4 should use a typed, sandboxed extension API with explicit order and versioned hooks.
- **Hard limits:** 600 columns, 10 outer joins, 20-character names, CHAR ≤120 (S1).
- **Business logic lives in form triggers, not in the table.** A direct table write skips validation, which is why the rule says "never write to standard tables". ERP4 should put validation in the domain or service layer so the UI, the API and imports all share it.
- **The API ignores data privileges:** "user requests via REST API are not subject to data privilege restrictions" (row-level), although field-level permissions are respected since 22.1 (S3, S7). ERP4 must apply one authorization model to every channel.
- **$batch has no rollback** ("batch operations do not support rollback") (S6). ERP4 should offer real transactional batches.

---

## 2. Priority REST API and other extraction channels

### 2.1 REST (OData v4)

- **Service root:** `https://<host>/odata/Priority/<tabula.ini>/<company>`. Demo example: `https://t.eu.priority-connect.online/odata/Priority/tabbtd38.ini/usdemo`. For a language, add `,<code>` after the ini, for example `tabula.ini,3` for English (S2, S3). The admin can send the root with the "Send Program Activation Link" program (S2).
- **Model mapping:** EntityType = form, Property = form field, **NavigationProperty = sub-level form**, named `<FORM>_SUBFORM` (S3). Collection subforms (for example `ORDERITEMS_SUBFORM`) are arrays. One-to-one subforms (for example `SHIPTO2_SUBFORM`) are single objects (S3).
- **Only upper-level forms enabled in "Limited Access / API Forms"** are exposed. Their sub-levels come with them (S2).
- **Read patterns** (S3, S4):
  - `GET root/` lists the entity sets; `GET root/$metadata` returns the full EDMX (slow); `GET root/GetMetadataFor(entity='CUSTOMERS')` returns one entity (25.0+, top-level only; warm it first with `?$top=1`).
  - The metadata annotates `Priority.OData.Description` (the field title) and, from 25.1, `Priority.OData.Mandatory`.
  - Types used: Edm.String, Edm.Int64, Edm.Decimal, Edm.DateTimeOffset.
  - Fetch one record by key: `LOGPART('111-012')`; a composite key looks like `AINVOICES(IVNUM='T9696',IVTYPE='A',DEBIT='D')` (S6).
  - Navigate: `FAMILY_LOG('001')/FAMILY_LOGPART_SUBFORM`.
  - Expand inline: `ORDERS('X')?$expand=ORDERITEMS_SUBFORM,ORDERSTEXT_SUBFORM`, nested `$expand=ORDERITEMS_SUBFORM($expand=ORDERITEMSTEXT_SUBFORM)`, with per-level options separated by `;`, for example `ORDERITEMS_SUBFORM($filter=PRICE gt 3;$select=PARTNAME,TQUANT,PRICE)`. When expanding a subform with composite keys, `$select` must include all of the parent's key fields.
  - Query options: `$filter` (eq/ne/gt/ge/lt/le, and/or, contains/startswith/endswith/tolower; substringof gives a 400), `$orderby`, `$top`, `$skip` (19.1+), `$select`, `$format=…odata.metadata=full`.
  - Text subforms (`*TEXT_SUBFORM`) return HTML in `TEXT`. Attachments (`EXTFILES_SUBFORM`) come back as base64 data URIs (21.0+).
  - Functions: `GetPriorityVersion()`, `GetODataVersion()` (returns "4.0") and `GetLoginName`.
- **Incremental extraction:** `?$since=2020-01-01T07:25:00Z` works only on forms that have BPM (document forms), and it carries over to expanded subforms. Lookup forms without BPM (ACCOUNTS, WAREHOUSES, BUDGETS, FNCPART, SUPPLIERPARTS, ICOSTCENTERS, PROFITCENTERS, ACCOUNTS_GENERAL, FNCWARHS, **FNCTRANS**) gained `UDATE` and `USERLOGIN` columns in 25.0 with the latest CU and BIN, and in 26.1. Filter with `$filter=UDATE ge …` (S4). Use UTC `Z` timestamps (S4).
- **Authentication** (S5):
  - **Basic** uses a separate "API User Name" from the Personnel File. It cannot be used while External ID is on.
  - **PAT** (19.1+) uses Basic with username = token and password = the literal `PAT`. Tokens are managed in the "REST Interface Access Tokens" form. This is the recommended method for server-to-server work.
  - **OAuth2** uses Authorization Code + PKCE only, with scope `openid rest_api`, endpoints `https://<domain>/accounts/connect/authorize|token` and discovery at `/accounts/.well-known/openid-configuration`. It requires the External ID module and is meant for interactive apps.
  - Licensing headers: `X-App-Id` and `X-App-Key`. Without them, generic API licensing applies (S2).
- **Limits** (S2, S4, S6, S7):
  - **MAXAPILINES** (default 2,000 rows per response, 25.1+); earlier versions use **MAXFORMLINES**. Paginate with `$top/$skip`. The docs do not mention server-driven `@odata.nextLink`, so do not rely on one.
  - Response cap: 350 MB.
  - Priority Cloud fair-use policy: **100 calls per minute per tenant**; **10 concurrent requests + 5 queued**; requests over **3 minutes** are dropped; a sliding window of **5,000 requests per 300 s**; throttled requests get HTTP **429**.
  - Login lock: 3 failures in 10 minutes locks the account for 30 minutes, and the lock returns 429 (26.1).
  - Transactions are licensed: since 25.1 all API users share one transaction pool, and an order with 5 lines counts as 6 transactions.
  - `$batch` takes at most **100 operations** and has no rollback.
  - Requests are case-sensitive, and form and field names are uppercase (the exception is `DOCUMENTS_p`).
  - Decimals always use a dot. Dates are DateTimeOffset, shifted by the TZSERVER setting.
- **Autounique key fields are read-only in the API** (21.1+), so records are addressed by their user-facing unique key (S7). For migration, capture both the internal number (often exposed, for example `PART`, `FAMILY`) and the user key.

### 2.2 ODBC driver (S8), the best bulk-read path on Priority

- Since 22.1 (BIN95 22.1.21). It is a separate licensed module, and the user needs an **API User license**. It authenticates with username/password or a PAT.
- Each **company is a separate database** (named by DNAME). Top-level forms appear as tables with the same name. **A subform must be qualified by its parent: `ORDERS_sep_ORDERITEMS`**, because some subforms have several possible parents.
- Only forms listed in "Define ODBC Forms" are exposed. ODBC **respects user privileges**. Rows are capped by MAXFORMLINES (default 10,000), so paginate. The driver is 64-bit Windows only (version 1.02) and also works for cloud tenants.
- It reads forms, not raw tables, so the data matches the UI, including computed and imported columns.

### 2.3 Form Load interfaces (S1, "Form Loads", "Loading from/to a Load Table")

- Form interfaces **import into and export from** forms, together with their subforms, in one process, running every trigger like a user would. Sources and targets: a load table (standard **GENERALLOAD**, or a custom one), or **XML, JSON, tab-separated or fixed-width files**. They are defined in the Form Load Designer (System Management → Database Interface → Form Load (EDI)) and run by the **INTERFACE** program. Options: "Do Not Skip Lines", "Ignore Warnings", "HTML Text". Results return the keys of loaded rows and the errors (S1). Custom interfaces follow the prefix rule, for example `XXXX_LOADFNC`.
- Use for migration *out of* Priority: a partner with SDK rights can define export interfaces to JSON or TSV files for whole document trees. This needs development access on the customer's system.
- Also documented: table loads (DBLOAD) and file import/export (S1 table of contents; not read in depth).

### 2.4 Other channels

- **Web SDK** (JavaScript). It drives forms the way the UI does: `login`, `formStart`, `startSubForm`, `getRows`, `setSearchFilter`, `newRow`, `fieldUpdate`, `saveRow`, `activateStart` and file upload (S11, table of contents only). It is useful for replaying UI logic, not for bulk reads.
- **MCP Server** (Priority Cloud, version 26.0+, PAT or OAuth2). Tools: `form_tree`, `form_columns`, `form_fetch`, `form_update`, `procedure_start/continue`, `entity_search`, `enterprise_search` (S9). `form_tree` and `form_columns` give an easy way to discover a tenant's form structure, including customizations, when planning a migration.
- **Webhooks** from BPM rules can feed changes during a parallel-run period (S10).
- Removed forms per version are listed at https://prioritysoftware.github.io/restapi/removed-forms/ and in S1 "Removed Entities". Check the target tenant's version.

---

## 3. Priority editions and modules

### 3.1 What priority-software.com says (S12)

The ERP plans are **"Commercial"** and **"Manufacturing"**. The site does not use the label "Industrial" on the pages I read. "Priority Industrial" is **UNVERIFIED** as a current official name; it may be an older or Hebrew market name. Prices are not published.

| Commercial | Manufacturing |
|---|---|
| GL and Financials, CRM, Sales, Purchasing and procurement planning, Inventory Control, Human Resources, Analytics and management reports, Built-in AI and MFA | Everything in Commercial **plus** Manufacturing, Production planning, Engineering (ECO / revision control; marked "Add-On" in the table), Fixed Assets (marked "Add-On"), Purchase Planning |

Add-ons listed (S12):
- **Logistics:** WMS, Project Management, Customer Service, Preventive Maintenance, Rental, Delivery Scheduling, QA, Label Printing Connectors, **Matrix Items and Assortments**, Proof of Delivery.
- **Finance:** Revenue Recognition, Billing, Payments, Outgoing Shipping Vouchers Connector, Loan Management, Leasing.
- **Other:** Portal Generator, Mobile App Generator Premium, External Identity Management, MDM, Localizations, Languages, **API**, **ODBC Driver**, Time & Attendance.

The marketplace "Commercial License Module" bundles financials, CRM, sales, purchasing, inventory, project management and manufacturing applications (S15, **UNVERIFIED**: page blocked, search snippet only).

### 3.2 Distribution / trade features

| Feature | Evidence | Status |
|---|---|---|
| Import/export with **allocation of shipping and customs costs to imported goods**, customs-broker info, international expense tracking (landed cost; in Hebrew, "import files", תיקי יבוא) | S13 | Verified as marketing. The screen and entity names for the import-file object are **UNVERIFIED** (no public user guide found). |
| Costing: FIFO, moving average, standard or actual cost runs, cost scenarios | S13 | Verified (marketing) |
| BOM control in inventory | S13 | Verified (marketing) |
| **Simple assembly without a work order:** "Warehouse Assemblies" menu (WAREASSM) with the document form **DOCUMENTS_H** ("Warehouse Assembly") | S1 removed-entities table (CLIPDOCUMENTS_H "Warehouse Assembly Clip" under menu WAREASSM "Warehouse Assemblies") | Name verified. How it behaves is **UNVERIFIED**. |
| Part trees / BOM: **PARTARC** "stores child parts" | S1 ("Update Triggers") | Verified |
| Kits issued to work orders: **KITITEMS**, sub-level "Issues to Kits", form TRANSORDER_K, flag SERIAL.KITFLAG ("Missing Components") | S1 | Verified (manufacturing context) |
| Price lists: the ORDERITEMS POST-FIELD trigger prices from "the customer's price list"; forms PRICECOST ("Prices and Discounts") and CUSTPRICESWIZARD are mentioned | S1 | Names verified. Price-list entity names are **UNVERIFIED**. |
| Delivery documents: Customer Shipments **DOCUMENTS_D**; GRV **DOCUMENTS_P**; Warehouse Transfers **DOCUMENTS_T**; all on table DOCUMENTS split by TYPE | S1 | Verified. Note: the webhooks page example labels DOCUMENTS_P as a shipping document (S10), which conflicts with S1. Trust S1 and confirm with `$metadata`. |
| Warehouses and bins: WAREHOUSES table (WARHS, WARHSNAME); bin number is a joined column; WARHSBAL query form (balances per part per warehouse) | S1 | Verified |
| WMS (put-away, picking, packing, replenishment, cycle count, mobile app) | S12, S13 | Verified (marketing; add-on) |
| Lots and serials: SERNUMBERS ("Catalogue of Parts w/ Serial Nos.") | S1, S3 | Verified. The lot entity name is **UNVERIFIED**. |
| Delivery planning (ADP), routes, carriers, POD app, returns | S13 | Verified (marketing) |
| EDI, 150+ connectors | S13 | Verified (marketing) |

### 3.3 Manufacturing features

| Feature | Evidence | Status |
|---|---|---|
| MRP (lead times, dates), production scheduling and shop floor control (work orders, labor, machines), PDM, ECO/revision, QA/QC, lot/serial, multi-level and variant BOM, multi-site | S14 | Verified (marketing) |
| **Work orders = table SERIAL** (fields PEDATE, CLOSEDATE, KITFLAG), with ORDSERIAL linking order items to work orders | S1 (`FROM ORDSERIAL, SERIAL … SERIAL.CLOSEDATE = 0`; "Work Orders form") | Verified |
| MRP reports menu (MRPREPORTS, MRPDEMAND "Analysis of MRP Results (ATP)"); PRDPART "Purchase/MRP Parameters for Part" | S1 removed-entities table | Verified |
| Routings / operations | Not named on any page I read | **UNVERIFIED** |

---

## 4. Priority entity names for migration mapping

Confirm every name against the tenant's `$metadata`, because customers may rename forms or add prefixed forms.

| Domain | Name | Meaning | Evidence |
|---|---|---|---|
| Customers | `CUSTOMERS` (key CUSTNAME, max length 16; internal CUST) | Customers | S1, S3 |
| Vendors | `SUPPLIERS` (key SUPNAME; internal SUP); menu `SUPPLY` "Vendors" | Vendors | S1 |
| Parts | `LOGPART` "Part Catalogue" (key PARTNAME; internal PART); `PART` "Parts"; `FNCPART` financial params; `PRDPART` purchase/MRP params; `SUPPLIERPARTS` / `SUPPART` vendor parts; `FAMILY_LOG` part families | Items | S1, S3, S4 |
| BOM | `PARTARC` | Child parts (BOM) | S1 |
| Sales orders | `ORDERS` (key ORDNAME; internal ORD) → `ORDERITEMS_SUBFORM` (internal ORDI), `ORDERSTEXT_SUBFORM`, `SHIPTO2_SUBFORM`, `EXTFILES_SUBFORM`, `ORDISTATUSLOG_SUBFORM` | Sales orders | S1, S3, S4 |
| Purchase orders | `PORDERS` → `PORDERITEMS` | Purchase orders | S1 |
| Shipments / receipts / transfers | `DOCUMENTS_D`, `DOCUMENTS_P`, `DOCUMENTS_T`; also `DOCUMENTS_N`, `DOCUMENTS_C`, `DOCUMENTS_Q` (service calls), `DOCUMENTS_H` (warehouse assembly) | Inventory documents | S1 (`_N/_C` meaning **UNVERIFIED**) |
| Sales invoices | `AINVOICES` (composite key IVNUM, IVTYPE, DEBIT) → `AINVOICEITEMS_SUBFORM`; `CINVOICES` | Invoice forms (A = "relevant type of invoice") | S1, S6 |
| Purchase invoices | `PINVOICES` (menu "Purchase Invoices") | Vendor invoices | S1 (S1 names it as a menu; that it is also a form is **UNVERIFIED**) |
| Other invoice forms | `EINVOICES`, `TINVOICES`, `YINVOICES` ("YINVOIVES" in the brief), `QINVOICES` | | **UNVERIFIED**: not found in any source. `CLIPINVOICES_Q` "Bank Transfers" and `CLIPINVOICES_H` "Check Payment" in S1 suggest that `INVOICES_Q` and `INVOICES_H` are payment documents. |
| Invoices table | `INVOICES` (column IV) | Shared table behind the invoice forms | S1 |
| GL accounts | `ACCOUNTS` (ACCNAME, ACCDES, UDATE), `ACCOUNTS_GENERAL` | Chart of accounts | S1, S4 |
| Journal entries | `FNCTRANS` "Entry Journal" (has UDATE); journal lines table `FNCITEMS` (+ `FNCITEMSB`, joined on FNCTRANS + KLINE) | Journal | S1, S4. The REST subform name for lines is **UNVERIFIED**. |
| Fiscal periods / balances | `FNCBAL` (menu "Fiscal Periods") | | S1 |
| Warehouses / balances | `WAREHOUSES`, `WARHSBAL` | | S1, S4 |
| Serial numbers | `SERNUMBERS` | | S1, S3 |
| Work orders | `SERIAL`, `ORDSERIAL`, `KITITEMS`, `TRANSORDER_K` | | S1 |
| Customer tasks / notes | `CUSTNOTES`, `CUSTNOTESA` | | S1, S4 |
| Budgets, cost / profit centers | `BUDGETS`, `ICOSTCENTERS`, `PROFITCENTERS`, `FNCWARHS` | | S4 |
| Audit trail | `LOGFILE` (dynamic zoom via ZOOM1, DOCTYPES.EXEC) | | S1 |

**Balances and history:** open AR/AP should be taken from the open invoice and payment forms, or from a report. GL opening balances should come from `FNCTRANS`/`FNCITEMS` summed per account and period, or from a trial-balance report exported through a procedure. The specific balance-report entity names are **UNVERIFIED**.

---

## 5. NetSuite extraction

### 5.1 Channels

| Channel | Use | Key limits | Source |
|---|---|---|---|
| **SuiteQL through REST** `POST https://<acct>.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql?limit=&offset=`, header **`Prefer: transient`**, body `{"q": "...", "params": [...]}` | Primary bulk read: SQL-like joins over records and transaction lines | **Maximum 100,000 results per query.** For more, use SuiteAnalytics Connect (NetSuite2.com). Responses include `count`, `offset`, `totalResults`, `hasMore` and `links`. | N1 |
| **REST Record Service** `GET /services/rest/record/v1/<type>/<id>` (+ sublists, subresources) | Full record detail, custom fields, sublists, addresses | Paging: default and maximum `limit` 1000; `offset` must be a multiple of `limit`; at most 1000 pages; **100,000 results** without Connect; links self/next/prev/first/last | N2 |
| **Metadata catalog** `GET /services/rest/record/v1/metadata-catalog?select=<types>` with `Accept: application/swagger+json` (OpenAPI 3.0) or `application/schema+json` | Find record types, fields and **custom fields** for each account | Full catalog is slow, so select specific types | N8 (snippets) |
| **SuiteAnalytics Connect** (ODBC/JDBC/ADO.NET, NetSuite2.com data source) | Very large tables: transaction lines, history | Paid add-on | N1, N2, N4 |
| **Full CSV Export** (Setup > Import/Export > Export Tasks > Full CSV Export) | Customer-run snapshot without integration setup | Administrator only; runs saved searches; one failing search can fail the whole export; "does not currently export all data" | N4, N10 |
| **Saved search → CSV**, and **Persist (CSV)** (asynchronous, up to 3 h, file kept 7 days) | Customer self-service export of any record type | Export Internal IDs to keep relationships; split large reports by date | N4, N10 |
| **Report export** (for example Transaction Detail, Trial Balance) | Totals that must reconcile (TB, AR/AP aging) | Long runtimes; split by date | N4 |
| SOAP web services | **Avoid** | 2025.2 is the last planned endpoint; no new SOAP/TBA integrations from 2027.1; **full removal in 2028.2** | N6 |

### 5.2 Authentication

- REST supports **OAuth 2.0** (REST and RESTlets only; SOAP does not support it), sent as `Authorization: Bearer`. The Authorization Code grant is documented (N5). **Client Credentials (machine-to-machine, JWT signed with a certificate)** is described in Oracle's developer blog (https://blogs.oracle.com/developers/how-to-programmatically-manage-oauth-20-machine-to-machine-client-credentials-certificates); the official help page for it is **UNVERIFIED**. Token lifetime of about 60 minutes is only inferred from a sample (N5).
- Sandbox and preview accounts need their own authorization, repeated after each refresh (N5).
- TBA: no new integrations from 2027.1, and Oracle prefers OAuth 2.0 (N6).

### 5.3 Governance and concurrency (N3, N7)

- An account-wide **concurrency limit** covers web services and RESTlets together. Legacy tiers: Shared/3 = 5, 2 = 10, 1/1+ = 15, 0 = 20. New tiers: **Standard 5, Premium 15, Enterprise 20, Ultimate 20**. Each **SuiteCloud Plus** license adds **+10**. Development and partner accounts are fixed at 5.
- Requests over the limit are rejected, so the client must retry with backoff. Part of the limit can be reserved per integration record. Requests time out at 15 minutes. With TBA or OAuth there are no per-user limits (N7, snippets).
- The migration tool should read Setup > Integration > Integration Governance and use at most roughly half the free concurrency, so it does not starve the customer's live integrations.

### 5.4 Record types to extract

From REST or SuiteQL record names (verify per account in the metadata catalog):
- **Setup:** `subsidiary` (REST is **read-only** for it: GET only, N9), `department`, `classification`, `location`, `currency`, `accountingperiod`, `account`, `term`, tax codes (REST requires **SuiteTax**; legacy tax is not supported, N9).
- **Entities:** `customer` (plus `customerSubsidiaryRelationship` in OneWorld), `vendor` (plus `vendorSubsidiaryRelationship`), `contact`, `employee`.
- **Items:** `inventoryitem`, `noninventoryitem` (sale/purchase/resale), `serviceitem`, `assemblyitem`, `kititem`, `itemgroup`, `lotnumberedinventoryitem`, `serializedinventoryitem`, price levels, `inventorynumber`, bins.
- **Transactions:** `salesorder`, `purchaseorder`, `itemfulfillment`, `itemreceipt`, `invoice`, `creditmemo`, `vendorbill`, `vendorcredit`, `customerpayment`, `vendorpayment`, `journalentry` (N9 confirms the ID `journalentry`), `inventoryadjustment`, `inventorytransfer`, `workorder`, `assemblybuild`.
- **SuiteQL transaction model:** `transaction` (header), `transactionline` (lines) and `transactionaccountingline` (GL impact per accounting book). Community and CData sources describe these tables; an Oracle reference page is **UNVERIFIED**.

The record IDs not explicitly quoted above are from general NetSuite knowledge and are **UNVERIFIED** against the supported-records table, which did not render (N9).

---

## 6. Recommended extraction approach

### From Priority

1. **Discover:** call `GET root/` and `GetMetadataFor(entity=…)` for each needed form (or the MCP `form_tree`/`form_columns` on cloud 26.0+) to list the tenant's real forms, subforms, mandatory fields and **prefixed custom columns**.
2. **Bulk master data and history:** prefer **ODBC** (licensed; `ORDERS_sep_ORDERITEMS` style; privileges respected; paginate under MAXFORMLINES) when the customer has it. Otherwise use **REST** with `$select` + `$expand` per document tree, pages of `$top/$skip` ≤ MAXAPILINES (2,000), and **throttle to ≤100 calls per minute and ≤10 concurrent**, with backoff on 429. Budget for API transaction consumption.
3. **Order:** setup and lookups (ACCOUNTS, WAREHOUSES, families, currencies) → CUSTOMERS / SUPPLIERS / LOGPART (+ PARTARC) → open documents (ORDERS, PORDERS, DOCUMENTS_*, open invoices) → GL history (FNCTRANS + lines) → balances, reconciled against trial-balance and aging reports.
4. **Delta during cutover:** `$since` on BPM document forms; `UDATE` filters on lookup forms (25.0 CU+). Webhooks are optional.
5. **Fallback for very large tenants:** a partner-built **Form Load export interface** to JSON or TSV.
6. **Keep both keys:** the user key (CUSTNAME, ORDNAME, IVNUM+IVTYPE+DEBIT) for matching, and the internal number for line and parent relationships.

### From NetSuite

1. **Auth:** OAuth 2.0 client credentials (M2M) on an integration record with a dedicated role. Never SOAP.
2. **Discover:** pull the metadata catalog for the selected record types to capture custom fields, custom records and custom segments. List the subsidiaries (OneWorld).
3. **Bulk:** **SuiteQL** for headers, lines and accounting lines, using **keyset slicing** (`WHERE id > :last ORDER BY id`, or date windows) so each query stays under the **100,000-row cap**, with page `limit` 1000. Use the REST Record Service only for records or sublists that SuiteQL does not expose well (addresses, pricing matrices). If the customer has **SuiteAnalytics Connect**, use NetSuite2.com over JDBC for the large tables.
4. **Concurrency:** stay within the governance limit (Standard tier = 5 total, shared with live integrations), and retry rejected requests.
5. **Zero-integration fallback:** a guided **Full CSV Export** or saved-search **Persist (CSV)** pack that the customer runs, with Internal IDs included. Reconcile against exported Trial Balance and AR/AP aging reports.

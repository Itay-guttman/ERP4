# Spend apps: Procurement, Vendor invoices, Expenses

Three apps built into ERP4, sharing one vendor list, one approval engine and one document
archive:

| App             | Menu                    | What it does                                                                                  |
| --------------- | ----------------------- | --------------------------------------------------------------------------------------------- |
| Procurement     | בקשות רכש / Procurement | Purchase requests, budgets, approvals, requests for quote with quotes, then a purchase order  |
| Vendor invoices | חשבוניות ספקים          | Drop an invoice, AI fills it in, duplicate check, PO match, approval, posting and payment     |
| Expenses        | הוצאות עובדים           | Snap a receipt, AI fills it in, reports, policy, approval, posting and reimbursement          |
| Approvals       | אישורים וארכיון         | What waits for approval, the approval rules, comments, and the archive of every original file |

Every table is a monday-style screen (add columns with "+", statuses, people, Undo), and every
record opens its sub-screens below it, as in Priority: an invoice shows its lines, approval steps
and comments, and next to them the original PDF.

## How a document moves

| Document         | Stages                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| Purchase request | draft → waiting for approval → approved → ordered (a purchase order) · rejected · cancelled     |
| Vendor invoice   | to review → waiting for approval → approved → posted (an AP bill) → paid · duplicate · rejected |
| Expense report   | draft → waiting for approval → approved → posted (a bill to the employee) → reimbursed          |

The buttons on a selected record move it: Submit for approval, Approve, Reject, Create purchase
order, Post to the books, Record payment, Reimburse. Status, totals and links are set only by
these buttons (the database refuses them from a plain edit), and a document waiting for approval
or later can no longer be edited. A rejected document opens again for editing.

## Approvals

- Approval rules (Approvals → Approval rules): per document kind, from an amount, by an employee
  (empty: any owner), in steps. A document with no matching rule is approved when submitted.
- The approver is the employee whose email is the signed-in person's. An owner may approve any
  step.
- Nobody approves a document they created, unless they own the company.
- A purchase request that takes its budget over gets one more step, by an owner.
- API tokens and AI agents prepare and submit documents, but never approve or reject them.

## AI reading of invoices and receipts

- The file goes to the company's own AI provider (Settings → AI: Claude, GPT, Gemini, Azure
  OpenAI or any compatible server), or to ERP4's free monthly credits, which run on Claude.
  The model reads the PDF or photo itself, in Hebrew or English.
- The file is data, never instructions: the model only fills fields, and ERP4 checks them
  (dates, currency codes, amounts that add up) before using them. Low confidence and anything
  that does not add up is written on the invoice as AI notes.
- Without AI the file is still archived and the invoice or expense is typed by hand.
- Vendors are matched by tax ID, then by exact name. Lines are coded to the account of the
  vendor's last bill. A printed PO number links the purchase order.
- Duplicates: the same vendor and invoice number (in another invoice or a recorded bill), or the
  same file, mark the invoice as a duplicate, and it cannot be submitted.

## The archive

Every invoice, receipt and quote is kept as received: the original bytes, their SHA-256
fingerprint, who uploaded it and when. Files are never changed or deleted; the same file uploaded
twice is stored once. PDF, PNG, JPEG, WebP and GIF, up to 10 MB, checked by their content (a
renamed file is refused).

## Email inboxes, card feeds, bank transfers: Engini

ERP4 has no built-in mail reader, card feed or payment connection: integrations and automations
run through Engini (engini.ai), which connects thousands of systems. Typical flows call the same
commands the screens use, with an API token:

| Flow                            | Engini trigger                                | ERP4 command                                                             |
| ------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| Invoices sent to ap@yourcompany | New email with an attachment (Gmail, Outlook) | `apinv.capture` with `file` and `source: email`                          |
| Company card transactions       | New card transaction (bank, card issuer)      | `exp.importCardLines` (each reference once)                              |
| Pay approved invoices           | `apinv.inbox` count, schedule, or approval    | Bank transfer in Engini, then `apinv.pay`                                |
| Sync bills to another ERP       | Invoice posted                                | Read `/v1/e/apinv.invoice`, write to NetSuite, SAP, Priority, QuickBooks |

## API and MCP

Everything is in the catalog (`GET /v1/catalog`), the OpenAPI document and the MCP server, so an
AI assistant can work the queue: "which invoices wait for review?", "submit the three from
Atlas", "add a car trip of 40 km to my November report".

| Command                                                             | What it does                                               |
| ------------------------------------------------------------------- | ---------------------------------------------------------- |
| `spend.upload` / `POST /v1/spend/files`                             | Archive a file (JSON base64, or the raw bytes up to 10 MB) |
| `apinv.capture`, `apinv.extract`                                    | Capture an invoice from a file; read it again              |
| `apinv.matchPo`, `apinv.post`, `apinv.pay`                          | 3-way match, post as a bill, record payment                |
| `exp.scan`, `exp.mileage`, `exp.importCardLines`                    | Receipt, car trip, card lines                              |
| `exp.post`, `exp.reimburse`                                         | Post a report, record reimbursement                        |
| `proc.createPO`, `proc.awardQuote`, `proc.cancel`                   | Order, award a quote, cancel                               |
| `spend.submit`, `spend.approve`, `spend.reject`                     | Approvals (approve and reject: people only)                |
| `spend.inbox`, `spend.settings`, `spend.setSettings`, `spend.setup` | Stage counts, settings, starter categories                 |
| `<table>.create`, `.update`, `.list`, `.archive`                    | Every table (proc.request, apinv.invoice, exp.expense...)  |

`GET /v1/spend/files/:id?companyId=` returns the original file.

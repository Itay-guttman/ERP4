# ERP rules ERP4 enforces

An ERP is a regulated system of record, not a CRM that bends like plasticine. Screens, columns and automations are flexible; these rules are not. Each rule names where it is enforced, so it holds for people, agents, imports and automations alike.

## Books and documents

- **Posted documents never change.** Journal entries, invoices, credit notes, receipts, bills, payments, deliveries, goods receipts and their lines have database triggers that refuse updates and deletes. Corrections are new documents (credit note, reversal). (`db/migrations/system/0007`-`0015`)
- **Every entry balances** in transaction and functional currency; closed periods refuse postings. (`packages/ledger`)
- **Issued invoices keep the customer as invoiced**: name and VAT number are stored on the invoice, so a reprint matches the original. (`0034`)
- **The first print is the original (מקור), every later print a copy (העתק)**, and every print is logged. (`apps/server/src/documents.ts`)
- **Allocation numbers**: one ITA request per invoice at a time; never a second number after a cancel decision. (`modules/reg-il.custom`)
- **Opening balances**: one opening entry per company; control and customer/vendor accounts open only through documents. (`packages/ledger/src/opening.ts`)

## Master data

- **Codes and currencies are fixed** once created (customer, vendor, item, warehouse); update commands do not accept them. (`apps/server/src/forms.ts`)
- **A withholding certificate needs its rate and its validity**, or it is refused (payments would fail). (`forms.ts`)
- **An item with stock cannot become a service**; a kit cannot contain itself or loop. (`0011`, `inventory.ts`)

## Contracts and billing

- **A period is billed once** (unique per contract and period, and the invoice's operation key); billed usage never changes; usage reported twice with the same reference counts once; nothing is billed while a contract is paused, and resuming skips the periods that ended while paused. Periods count from the start date, so month ends never drift. After the end, one closing bill carries the last period's usage. No invoice is dated in the future; a foreign-currency contract bills at that day's rate or is refused, and failures in a bill run notify the person who ran it. (`0038`, `0042`, `contracts.ts`)

## Flexibility with limits

- **Hiding never deletes**: hidden columns and menu modules keep their data and rules; required fields still appear in forms. (`0035`)
- **Added columns** are validated by type on every write; links are https only. (`packages/entities`)
- **Integrations and automations run only through Engini** (engini.ai). ERP4 has no integration or automation engine of its own: an Engini automation receives ERP4's changes by a signed webhook and acts in ERP4 through the API with its own token, under the same rules as any agent. (`apps/server/src/engini.ts`)
- **Schema changes** go through Studio changesets: validated, previewed, approved by an owner, reversible. AI only proposes plans in the changeset language and never writes SQL. (`packages/metadata`, `packages/ai`)

## People, agents and secrets

- **Agents (API tokens)** never create tokens, change screens, configure AI, integrations or automations, and never decide on refusals; in approval mode they only request, and a person approves. (`apps/server/src/api-surface.ts`, `governance.ts`)
- **Secrets** (AI keys, the Engini key, webhook secrets, ITA and connector credentials) are sealed with `ERP4_SECRET_KEY` and never returned; webhooks go only to public https hosts (checked on every connection, so DNS rebinding is refused) and every delivery is signed. Only a company owner connects Engini; webhook payloads hide personal values (ID numbers, bank details, pay). (`packages/kernel/src/secrets.ts`, `integrations.ts`)
- **Every write is audited** (who, on whose behalf, before/after), in an append-only hash chain. (`audit.command_log`)
- **Company isolation**: row-level security on every company table. (`core.tenant_table`)

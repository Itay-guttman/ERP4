# ADR-0005: Posting contract v0

Status: accepted (2026-11-28); Finance owns, Architect approves changes.

## Decision

Modules post only through `ledger.post(request)`:

```ts
interface PostingRequest {
  companyId: string;
  bookId?: string; // default primary book
  operationKey: string; // unique per company/book; same key + same payload returns the original entry
  accountingDate: string; // ISO date, local to the company
  source: { module: string; docType: string; docId: string; revision: number };
  memo?: string;
  lines: Array<{
    accountId: string;
    side: 'debit' | 'credit';
    amount: string; // decimal string, transaction currency
    currency: string; // ISO 4217
    rate?: {
      value: string;
      type: 'spot' | 'average' | 'historical' | 'budget';
      source: string;
      date: string;
    };
    dimensions?: Record<string, string>;
    partner?: { type: 'customer' | 'vendor' | 'employee'; id: string };
    taxCodeId?: string;
    memo?: string;
  }>;
}
```

The engine validates period, accounts, company, balance in transaction and functional currency, and authority; then writes header, lines, audit and outbox in one transaction. Same key with a different payload is a conflict. Posted entries are immutable; `ledger.reverse(entryId, reason)` creates a linked reversal.

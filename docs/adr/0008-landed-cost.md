# ADR-0008: Landed cost allocation

Status: accepted (2026-11-28)

## Context

Importers pay freight, customs and insurance after goods are received. The cost belongs in the
inventory value of goods still in stock, and in cost of goods sold for goods already sold.
Inventory is valued at moving average per item and warehouse, so individual receipt layers
cannot be traced once stock moves.

## Decision

- A landed cost names receipts, an amount in functional currency and a clearing account (the
  account the forwarder's or customs bill was posted to through AP).
- The amount is allocated to receipt lines by functional value. Each line is rounded to the
  currency's minor unit; the line with the largest value takes the remainder.
- Per item and warehouse: on hand = min(position quantity, quantity these receipts brought in).
  The on-hand fraction of each line's share is capitalized (`addValue`: Dr inventory / Cr clearing);
  the rest goes to COGS (Dr COGS / Cr clearing). This assumes the newest units are the ones still
  on hand, which is the usual approximation under moving average.
- Refused: a cost dated before its receipts or before the last move of an involved position; stock
  that left by transfer or assembly since the first receipt (it is still owned, so expensing it
  would be wrong). Apply landed cost before moving such stock.
- One document per call, request-hash idempotent, immutable; journal entries cite the document id.

## Consequences

- Follow-up (T36b): follow transfers and assembly consumption so landed cost can reach the
  destination position or the assembled kit, instead of refusing.
- Scrap (adjustment out) after receipt is treated like a sale: its share goes to COGS.

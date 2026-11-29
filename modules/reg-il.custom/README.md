# @erp4/reg-il (ERP4 Custom)

Israeli regulation pack: allocation numbers from the ITA (Israel Invoices), the unified file 1.31
and its API transmission, and the PCN874 VAT report. Licensed under `LICENSE_CUSTOM.md`.

Core code never imports this package (ESLint enforces it). The server loads it at start-up
through `apps/server/src/custom-modules.ts` when the feature is enabled (ADR-0009).

Requirements and sources: `docs/regulation/il/`.

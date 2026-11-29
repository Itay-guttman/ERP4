# ERP4: Israeli and US invoicing and tax rules, checked against primary sources

Research date: 2026-11-28. Every source marked **OPENED** was actually loaded: gov.il pages in a real browser, gov.il PDFs downloaded and converted with pdftotext, irs.gov and streamlinedsalestax.org fetched directly. Quotes from Hebrew sources are translated or paraphrased unless shown in Hebrew.

Status key: **CONFIRMED** = matches the claim. **CORRECTED** = the primary source differs from the claim. **UNVERIFIED** = no primary source found; secondary sources listed.

---

## Israel

> **Corrections (2026-11-28, from a full read of the ITA PDFs; details in `docs/regulation/il/ita-invoices-api.md`):** the MinimumAmount path is `general-information/v2/MinimumAmount` (with a hyphen) and returns the minimum **VAT** amount (900 NIS from 1.6.2026), not the pre-VAT threshold; the 2.2025 addendum is a customer-side retrieval service, not supplier-side multiple approval; the edition 1.0 emergency-number services are gone in 2.0.

### 1. Allocation-number threshold schedule (חשבוניות ישראל): CONFIRMED, plus history and the 2027 question

| Period | Threshold (pre-VAT, invoice must be *above* it) | Source |
|---|---|---|
| 2024 (pilot; in force from 5.5.2024) | above 25,000 NIS | FAQ; VAT instruction 01/2025 |
| 2025 | above 20,000 NIS | FAQ; VAT instruction 01/2025 |
| 1.1.2026 | above 10,000 NIS | press release pa301225-2; VAT instruction 01/2025 |
| 1.6.2026 | above 5,000 NIS | press release pa240525-1; service page; VAT instruction 01/2025 |
| 2027 and later | **No further step published.** | FAQ updated 27.05.2026 and service page list none |

- **OPENED** https://www.gov.il/he/pages/pa240525-1 (press release, published 24.05.2026). Title: "החל מה-1 ביוני 2026: חובת מספר הקצאה בניכוי מס תשומות תחול מ-5,000 ₪". It says transactions above 5,000 NIS before VAT need an allocation number from 1.6.2026, and that until then the requirement applies above 10,000 NIS.
- **OPENED** https://www.gov.il/he/service/request-assignment-number-for-tax-invoice. It says allocation numbers are required for input-tax deduction above the statutory ceiling: "(20,000 ₪ לשנת 2025) 10,000 החל מה-1 בינואר 2026 ו-5,000 ₪ החל מה-1 ביוני 2026". The service is for amounts "לפני מע"מ גבוה מ-5,000 ₪ (מעודכן לשנת 2026)".
- **OPENED** https://www.gov.il/he/pages/pa301225-2 (published 30.12.2025): 10,000 NIS from 1.1.2026 and 5,000 NIS from 1.6.2026.
- **OPENED** VAT instruction 01/2025 (הוראת ביצוע מע"מ 01/2025, dated 7.12.2025): https://www.gov.il/BlobFolder/policy/inst-071225-1/he/vat_inst-071225-1.pdf. It says "בשנת 2026 הסכום החייב במספר הקצאה ירד בשתי פעימות": 01.01.2026 above 10,000 NIS and 01.06.2026 above 5,000 NIS, both "ללא מע"מ". The allocation number has 9 digits. The obligation started 01.01.2024 and, after an extension, applied from 05.05.2024.
- **OPENED** FAQ https://www.gov.il/he/pages/faq_israel_invoice (updated 27.05.2026) lists the same schedule: 25,000 / 20,000 / 10,000 from 1.1.2026 / 5,000 from 1.6.2026.
- **History, and a trap for the spec:** the ITA's own API spec, *Israel Invoice Model, Description of APIs*, edition 2.0 (7.2024) (https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/vat_software-houses-180724.pdf), and the English edition 1.0 (7.2023) (https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_software-houses-en-040723.pdf) still show the **original** schedule: 2026 at 15,000, 2027 at 10,000, 2028 at 5,000. That schedule was **brought forward** to 10,000 (1.1.2026) and 5,000 (1.6.2026). Do not build from the older API PDF's table.
- **Do not hard-code the threshold.** The ITA publishes a service that returns it by date. *Israel Invoice Model: service returning the minimum amount for invoice allocation*, addendum to edition 2.0, 8.2025 (**OPENED** https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/vat_software-houses-260825.pdf). Endpoint `general-information/v2/MinimumAmount`, sandbox `https://ita-api.taxes.gov.il/shaam/tsandbox/generalinformation/v2/MinimumAmount`, production `https://openapi.taxes.gov.il/shaam/production/generalinformation/v2/MinimumAmount`. Optional input `date` (yyyy-mm-dd); output `minimum_amount` (int). Note that the doc's field description says "minimum **VAT** amount requiring allocation", and its sample response is 3600 (which equals 18% of 20,000). Treat the returned unit as unclear until tested in the sandbox.

### 2. When an allocation number is required: CONFIRMED, with refinements

From VAT instruction 01/2025 §1 (OPENED, see the link above). The instruction says "four conditions" and lists them as:

- (a) The tax invoice amount **before VAT** exceeds the threshold (2025: 20,000; from 01.01.2026: 10,000; from 01.06.2026: 5,000), **and** the invoice includes a VAT component.
- (b) The customer (invoice recipient) is a **licensed dealer** (עוסק מורשה).
- (c) The customer requested an allocation number.
- An invoice containing only exempt or zero-rated transactions does not need an allocation number, and none will be issued.
- A dealer may request an allocation number for an invoice of **any** amount.

The legal consequence is on the **buyer's side**: without the number, input VAT cannot be deducted (pa240525-1: "ללא מספר הקצאה לא תאפשר רשות המסים לנכות את מס התשומות"). The press release adds that the ITA may refuse a number when it suspects an unlawful invoice. Refusals have been possible since 2025, and pa301225-2 lists four options after a refusal: cancel; continue without a number (no input deduction); reverse charge ("היפוך חיוב", buyer must be a licensed dealer); or a hearing. API spec 2.0 §1.2 lists the same four conditions as the API "disclosure obligation" (amount above threshold; non-zero VAT; customer is a licensed dealer; customer requested a number).

The FAQ adds that the supplier must send the customer's dealer/company number. Omitting it returns **error 432**. No allocation number is needed for a cancellation document.

### 3. Israel Invoices API: CONFIRMED (OAuth2, document codes, spec URLs), with corrections

- **Authentication:** "OAuth2: User Restricted" on every endpoint. Developer portal and user guide: https://secapp.taxes.gov.il/OpenApiUserGuide/OpenApiUserGuide.pdf (English: `.../OpenApiUserGuide_EN.pdf`). The guide is cited in every spec. I did not open the guide itself. API support: ApiSupport@taxes.gov.il, 02-5688444. Israel Invoices questions: invoices@taxes.gov.il.
- **Hosts:** sandbox `https://ita-api.taxes.gov.il/shaam/tsandbox/...`, production `https://openapi.taxes.gov.il/shaam/production/...`.
- **Endpoints in spec 2.0 (7.2024):** `Invoices/v2/Approval`, `Multi-invoices/v2/MultiApproval`, `invoice-information/v1/details`, `invoice-information/v1/confirmationNumber`, and `Invoice-decision/v1/Cancel|Continue|FurtherObjection` (handling refusals).
- **Later addenda:**
  - multiple invoices, 2.2025: `vat_software-houses-080425.pdf`
  - invoices received from suppliers for a period, 6.2025: `MultiInvoiceInformationApi/v1/Details`, `vat_software-houses-140725.pdf`
  - minimum amount, 8.2025: `vat_software-houses-260825.pdf`
- **Index of all ITA software-house specs (OPENED, updated 25.11.2026):** https://www.gov.il/he/pages/hor-software-other
- **Main spec, current edition found:** *Israel Invoice Model, Description of APIs*, edition 2.0 / 7.2024: https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/vat_software-houses-180724.pdf. The English edition 1.0 / 7.2023 is at `.../IncomeTax_software-houses-en-040723.pdf`. I found no English 2.0.
- **Document type codes, Table 2.5 of spec 2.0 (OPENED). CORRECTED: the list is longer than claimed, and credit notes do not need allocation:**

| Code | Document | Allocation number? |
|---|---|---|
| 300 | Invoice / transaction invoice (חשבונית/חשבונית עסקה) | No |
| 305 | Tax invoice | **Yes** |
| (306 in edition 1.0) | Tax invoice I (to a Palestinian customer), future, not in the unified file | No |
| 310 | Consolidated / periodic tax invoice (ריכוז) | **Yes** |
| 320 | Tax invoice / receipt | **Yes** |
| 330 | Credit tax invoice | **No** in edition 2.0 (edition 1.0 said Yes) |
| 331 | Credit tax invoice I, future | No |
| 332 | Transaction account / pro forma, see §3.5 | **Yes** (advance "approval number"; the allocation number is printed only when the pro forma is converted to tax invoices, linked using action=4) |
| 345 (new in 2.0) | Agent tax invoice (חשבונית מס סוכן) | Yes |
| 348 (new in 2.0) | Journal entry (פקודת יומן), so an accountant can request allocation from a journal voucher | Yes |

### 4. VAT rate 18% from 1.1.2025: CONFIRMED

- **OPENED** https://www.gov.il/he/pages/vat-history (updated 26.12.2024): "1.1.25 עלה המע"מ ל-18%" (previously 17% from 01.10.15). It shows no later change.
- Supporting document, not opened: Government Decision 1270, https://www.gov.il/he/pages/dec1270-2024. Transition rules are in Tax Interpretation Instruction 01/2025 (5.12.2024), https://www.gov.il/BlobFolder/dynamiccollectorresultitem/represent-info-051224-2/he/vat_represent-info-051224-2.pdf (not opened).

> **Correction (2026-11-29, see `docs/regulation/il/unified-file-131.md` §5.1):** the "Regex" (`150726-1`) and "RC" (`150726-2`) files are generic JSON-API files for the annual-report annex services, not unified-file validators. The unified-file rules are the 153 checks published by the new simulator.

### 5. Unified file (מבנה אחיד: INI.TXT plus BKMVDATA.TXT): version CONFIRMED; API mandate CONFIRMED; the 1.1.2027 date is UNVERIFIED at a primary source

- **Spec version 1.31: CONFIRMED.** **OPENED** *Instructions for producing files in the unified format*, "גרסה 1.31", dated 10.05.2009 (footer 01/05/2009): https://www.gov.il/BlobFolder/service/registration-software-designed-managing-computerized-accounting-system/he/Service_Pages_Income_tax_horaot-131.pdf. The simulator page (**OPENED** https://www.gov.il/he/service/file-review-simulator) says: "יש לטעון קבצים בגרסה 1.31 בלבד". The file must have at least 2,000 records and be at most 4MB.
- **API transmission: CONFIRMED.** **OPENED** *Guidelines for transmitting a unified-format file: description of the APIs*, edition 1.0, 3.2026 ("Addendum No. 1 to the unified-file instructions"): https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_software-houses-100326-1.pdf.
  - §1.2: every computerized-accounting software that must be registered and must produce the unified file "תידרש לשדר את הקובץ לרשות המיסים מיד עם סיום הפקתו, באמצעות קריאה לשירות ה־API החדש", and "עמידה בתוספת זאת הינה תנאי לרישום התוכנה". Middleware is allowed.
  - Flow:
    1. POST `UniStructFileUploadLinksApi/v1/UploadingFile/GetUrlsForUploadingFiles` (OAuth2 User Restricted; inputs `caseNumber`, `startPeriod`, `endPeriod`, optional `representorCompanyId`), which returns signed Google Cloud Storage URLs for the INI and BKM files.
    2. POST to start a resumable upload.
    3. PUT the file.
    4. GET-FILE-STATUS using `fileUniqueId`. See also *Getting document status via API*, edition 1.0, 09-2026, `IncomeTax_software-houses-230926-1.pdf`.
  - §1.6: when published, only the SANDBOX was available, and production would be "announced soon".
- **The "mandatory from 1.1.2027" date is UNVERIFIED.** The 3.2026 PDF contains **no** effective date: it mentions neither 2027 nor 2026 apart from its edition and examples. I could not find the ITA publication that sets the date.
  - Secondary: the KPMG Israel tax newsletter, September 2026 (https://kpmg.co.il/catalog/tax_sep_26/index.html), article 6: "חובת שידור קובץ במבנה אחיד באמצעות API החל מינואר 2027". It says the ITA published an update to the Director's Instructions on the effective date of unified-file transmission on **16.7.2026**, applying to registrable accounting and ERP software, with compliance as a condition for registration.
  - Secondary: a web search summary also mentions "from 1.1.2027 the file must be transmitted immediately when produced following a demand letter".
  - Action: ask the ITA (Rishumtochnot@taxes.gov.il) or the KPMG source for the 16.7.2026 document.
- Related, **OPENED** https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_IncomeTaxSoftwareHousesInfo_software-houses-251126-1.pdf (25.11.2026): a new unified-file simulator (files up to 50MB). "Soon", software registration will require uploading unified files to the registration system, and software that fails validation cannot proceed. Until then, attach output from the old simulator. The index also lists a Regex validation file (`IncomeTax_software-houses-150726-1.pdf`) and an RC error-code file (`...150726-2.pdf`), both 7.2026.

### 6. Software registration (רישום תוכנה): CONFIRMED; registration is per edition

- **OPENED** https://www.gov.il/he/service/registration-software-designed-managing-computerized-accounting-system
  - Requests can be made "לרישום תוכנה חדשה, להוספת מהדורה חדשה לתוכנה רשומה או בקשה להארכת תוקף לתעודת רישום שתוקפה פג". So each new edition (מהדורה) of registered software needs its own request, and certificates expire and must be renewed.
  - Who must register: producers of computerized-accounting software intended for sale, rental or use by others, including free use.
  - What to attach: simulator output, a printout per §2.6 of the unified-file instructions, and a printout per Appendix 4 (§5.4). The software must include the unified-file module, with a declaration.
  - Response within 90 days. Contact: Rishumtochnot@taxes.gov.il.
  - The registry search and FAQ are at https://secapp.taxes.gov.il/mm-find-tochna/main/sheelotTshuvot (not opened).

### 7. PCN874 detailed VAT report: CORRECTED. The relevant figure is 500,000 NIS (for individuals), not 5,000,000.

- **OPENED** https://www.gov.il/he/pages/pa280825-1 (28.08.2025):
  - The obligation for a dealer **who is an individual** with turnover **above 500,000 NIS** applies from **1.1.2026** (instead of 1.9.2025), for period 1/2026 onward.
  - Individuals may skip itemizing invoices of ≤5,000 NIS pre-VAT if they report the total. Inputs use the fixed supplier number 777777772.
  - On request, the start could move to 1.1.2027 if 90% of inputs are ≤5,000 NIS invoices.
  - The reliefs do not apply to companies or to anyone already filing.
- **OPENED** https://www.gov.il/he/pages/pa251026-1 (25.10.2026, second update):
  - For individuals above 500,000 NIS, the obligation now applies from **1.1.2028** if either 90% condition is met (share of input-invoice amount, or share of input-invoice count, from invoices ≤5,000 NIS).
  - The relief is applied automatically.
  - It does not apply to companies or to those who started filing earlier.
- **OPENED** https://www.gov.il/he/service/detailed-vat-reporting: the service is for dealers required to file detailed reports, volunteers, and refund filers above the amount in regulation 23(ג). Filing and payment are due by the 23rd of the month.
- **Not found at a primary source:** the full statutory list of obligated filers. The wording of the notices implies companies are already obligated, but I did not open the regulation text, and no gov.il page I opened states the general turnover threshold for non-individuals. No source supports 5,000,000 NIS. A search snippet mentions older thresholds of 1.5M / 2.5M NIS (unverified).

### 8. Withholding tax default without a certificate: UNVERIFIED at a primary source (secondary sources say 30%)

- **OPENED** https://www.gov.il/he/service/itc-gmishurim: the page gives no rate, only access to supplier-specific rates through the online system (System 1000, https://www.gov.il/he/service/system1000).
- Secondary (Israel Hayom; kolzchut): the general rate under the Income Tax (Deduction from Payments for Services or Assets) Regulations, 1977 is **30%** of the payment, or 20% if the payee presents a bookkeeping certificate. Some specific regulations (e.g. certain works such as construction and transport) set 20% conditional on books.
- Spec recommendation: model the rate per supplier from the ITA withholding certificate or System 1000 data. Default to 30% when there is no certificate, pending legal confirmation.

---

## United States

### 9. Form 1099-NEC / 1099-MISC thresholds: CONFIRMED ($2,000 for 2026 payments)

- **OPENED** https://www.irs.gov/instructions/i1099mec ("Revised: 12/2026"; use these to file 2026 information in early 2027).
  - "For tax years beginning after 2025, the minimum threshold amount for reporting certain payments… increased to $2,000 and may be adjusted for inflation beginning in calendar year 2027."
  - 1099-NEC box 1a nonemployee compensation: "$2,000 or more". Attorneys' fees in 1a: $2,000.
  - 1099-MISC rents (box 1) and other income (box 3): $2,000.
  - **Unchanged:** royalties (box 2) **$10**; gross proceeds paid to an attorney (box 10) **$600**; fish purchased for resale (box 11) $600; direct sales of $5,000 or more (checkbox).
  - The instructions do not name the act for this change. They cite P.L. 119-21 only for the new tips and overtime reporting. The law is commonly attributed to P.L. 119-21 (the "One Big Beautiful Bill Act").

### 10. Form 1099-K: CONFIRMED (more than $20,000 AND more than 200 transactions, restored retroactively)

- **OPENED** https://www.irs.gov/newsroom/form-1099-k-faqs-general-information (reviewed 24-Nov-2026): "The One, Big, Beautiful Bill retroactively reinstated the reporting threshold in effect prior to the passage [of ARPA]… third party settlement organizations are not required to file Forms 1099-K unless the gross amount of reportable payment transactions to a payee exceeds $20,000 and the number of transactions exceeds 200."
- **OPENED** https://www.irs.gov/businesses/understanding-your-form-1099-k: "exceeds $20,000 in more than 200 transactions". TPSOs may still issue a form below the threshold.
- From IRS search snippets, not opened: there is no threshold for payment-card transactions, and states may set lower thresholds.

### 11. IRIS and the e-file requirement: CONFIRMED (10 or more returns, counted in aggregate)

- **OPENED** https://www.irs.gov/filing/e-file-information-returns-with-iris (reviewed 26-Oct-2026): "Starting tax year 2023, if you have 10 or more information returns, you must file them electronically." W-2s filed with SSA count toward the total.
- **OPENED** i1099mec: T.D. 9972 "lowered the e-file threshold to 10 (calculated by aggregating all information returns), effective for information returns required to be filed on or after January 1, 2024."
- The IRIS page does not mention a FIRE retirement date.

### 12. Wayfair economic nexus: CONFIRMED in general, with a nuance for NY

- **OPENED** https://www.streamlinedsalestax.org/for-businesses/remote-seller-faqs/remote-seller-state-guidance. The chart is headed "as of January 11, 2023", but the page carries "updated 9-26-25" and includes 2025 and 2026 changes. It was read through a summarizing fetch, so check individual rows before relying on them.
- **$500,000:** California, Texas, New York. **NY is $500,000 gross receipts AND more than 100 sales**, not a pure dollar test.
- **Other non-$100k figures:** Alabama $250,000; Mississippi $250,000. Arizona has been at $100,000 since 2021. Tennessee was $500,000 earlier and has been $100,000 since 10/1/2020.
- **Most states:** $100,000.
- **Removed the 200-transaction test, per the page:**
  - Alaska (1/1/2025)
  - Illinois (1/1/2026)
  - Indiana (1/1/2024)
  - North Carolina (7/1/2024)
  - North Dakota (7/1/2019)
  - South Dakota (7/1/2023)
  - Utah (7/1/2025)
  - Wisconsin (2/20/2021)
  - Wyoming (7/1/2024)
  - Washington applied a transaction test only from 10/2018 to 3/2019.
- **Still list a 200-transaction test** (as of that page): AR, CT (combined test: $100k **and** 200), DC, GA, HI, KY, ME, MD, MI, MN, NE, NV, NJ, OH, RI, VT, VA, WV.
- Changes after September 2025 may not be reflected. Confirm against each state's revenue department before go-live.

### 13. US federal B2B e-invoicing mandate: CONFIRMED that none exists (from secondary sources plus the absence of any primary mandate)

- **OPENED** https://dbnalliance.org/: it describes itself as a network that "enables a secure and efficient exchange of B2B e-invoices and e-documents for companies in the United States", with opt-in membership. It mentions no government mandate.
- No primary government source creating a B2B mandate was found. Secondary sources (Avalara, Integra, Vertex and others) agree there is no federal B2B mandate. DBNAlliance came out of the Federal Reserve-coordinated Business Payments Coalition (established January 2024) and is voluntary. The exception is federal procurement: OMB guidance since 2015 (M-15-19) pushes electronic invoicing for vendors to federal agencies, through Treasury's IPP and similar platforms. That is secondary information; I did not open the memo.

---

## Spec implications (summary)

1. Store the allocation threshold as dated configuration, or call `MinimumAmount` by invoice date. Current value: above 5,000 NIS pre-VAT since 1.6.2026. No 2027 step has been published.
2. Request an allocation number only for document types 305/310/320/332/345/348, when the customer is a licensed dealer, VAT is non-zero and the amount is above the threshold. Always send the customer's dealer number (error 432 otherwise). Support the refusal flows (Cancel / Continue / FurtherObjection, and reverse charge).
3. Credit tax invoices (330) do not need allocation under spec 2.0.
4. Unified file v1.31 export, plus the transmission API (GCS signed URLs and status polling) as a registration condition. Plan for it to be mandatory around 1.1.2027 (date unverified).
5. Software registration is per edition: every new ERP release that needs registration requires a new edition request.
6. PCN874 must support the individual relief (fixed number 777777772, unitemized ≤5,000 NIS inputs) and allocation numbers in the "future" field.
7. US: 1099-NEC/MISC at $2,000 (indexed from 2027), royalties $10, attorney gross proceeds $600; 1099-K at $20k/200; e-file once there are 10 or more returns in aggregate; nexus thresholds as dated per-state configuration.

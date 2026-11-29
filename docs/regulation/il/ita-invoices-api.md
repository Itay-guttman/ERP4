# ITA "Israel Invoices" (חשבוניות ישראל) API: field-level specification

Research date: 2026-11-28. All sources were retrieved on 2026-11-28 and read in full: the PDFs as page images and as text (pdftotext), the gov.il HTML pages in a browser. Field names are copied exactly from the source tables, with the source's casing. Where sources disagree, both versions are shown. **[VERIFY]** marks anything the sources do not settle. Check those items in the sandbox before you rely on them.

Source keys used below (full list in [Sources](#sources)):

| Key                | Document                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| **S2**             | _Israel Invoice Model: description of the APIs_, edition 2.0 / 7.2024 (Hebrew). This is the current main spec. |
| **MA**             | MinimumAmount addendum to edition 2.0, 8.2025                                                                  |
| **E1**             | English edition 1.0 / 7.2023 (cross-check only; superseded)                                                    |
| **H1b**            | Hebrew edition 1.0 / 8.2023 (superseded; checked only for error-code examples)                                 |
| **MI25**, **MI26** | Customer-side multi-invoice retrieval addenda, 2.2025 and 6.2025                                               |
| **UG**             | _Open API login instructions_, version 1.0 / 5.2023 (English and Hebrew)                                       |
| **DECK**           | _Tax Authority Open API_: SHAAM onboarding deck for software houses (Hebrew, 68 slides, file dated 14.1.2024)  |
| **FAQ**            | gov.il FAQ _Israel Invoices_ (updated 27.05.2026)                                                              |
| **I0125**          | VAT implementation instruction 01/2025 (7.12.2025)                                                             |
| **GH**             | ITA public sample code: github.com/isrtaxesopenapi/nodejsexample and /-postmanexample                          |

**Is there a newer edition?** No. The index page (updated 25.11.2026) lists edition 2.0 / 7.2024 as the latest main invoices spec. After it come only addenda: 2.2025 and 6.2025 (customer-side multi-invoice retrieval) and 8.2025 (MinimumAmount). No separate error-code list or refusal-handling spec for invoices is published. The refusal service (Invoice-decision) is chapter 4 of S2. The "Regex" and "RC error codes" files on the index (7.2026) belong to the unified-file transmission, not to invoices.

> Correction to `specs/research/regulation-il-us.md` §3: `vat_software-houses-080425.pdf` (2.2025) is **not** a supplier-side "multiple invoices" approval addendum. It is the first version of the **customer-side** service `MultiInvoiceInformationApi/v1/Details`, which 6.2025 then reissued. MultiApproval itself is in S2 §2.5–2.7.

---

## 1. OAuth2 and onboarding

### 1.1 Parties and consent

- **Software house:** registers its software for API services at `https://secapp.taxes.gov.il/mm-rishum-tochna/confirm-api/init-id-av` (DECK slides 36–40). It then signs up an _organization_ in the developer portal, which requires signed registration documents and ITA approval by email. Next it creates an _app_ there, with a name, a description and one or more OAuth redirect URIs (`http://localhost:...` is allowed for locally installed software). Finally it _subscribes_ the app to the product (UG pp. 4–12; DECK slides 41–54).
  - The portal issues a `client id (key)` and a `client secret`. The secret cannot be retrieved later, only reset (UG p. 9).
  - A token can be issued only after the app subscribes to the service (DECK slide 56).
- **Portals:** sandbox `https://openapi-portal.taxes.gov.il/sandbox`, production `https://openapi-portal.taxes.gov.il/shaam/production` (UG-he p. 3 and "useful links").
- **Business (end user):** the dealer gives a person a digital authorization for the topic "חשבוניות ישראל" in the ITA personal area, under "הרשאות לפעולות דיגיטליות". The dealer here means the registered directors of a company, the representative partner of a partnership, or the directors of each company in a dealer union. The person must accept the authorization.
  - Both parties must first register for the personal area.
  - An authorization lasts at most **one year**, or until either side revokes it (I0125 §ב). Both sides get a reminder two weeks before it expires (FAQ Q4).
  - The authorized person then signs in on the ITA login page during the OAuth authorize step: ID number, permanent password, one-time code (UG pp. 3–5, 13).
- **Who signs in for automated issuing:** FAQ Q37 says the token is "planted" in the software and must be renewed every few months.
  - For fully automated billing, one organizational token may be enough.
  - When several people issue invoices, each should sign in with their own token.
  - The API fields `user_id` / `user_name` identify the human who actually issued the invoice when the token belongs to a "general" user (S2 Table 2.1, footnote 2).

### 1.2 Endpoints

| Step                              | Sandbox                                                                      | Production                                                                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Authorize (browser redirect, GET) | `https://openapi.taxes.gov.il/shaam/tsandbox/longtimetoken/oauth2/authorize` | **[VERIFY]** Not in any source I read. Presumably `https://openapi.taxes.gov.il/shaam/production/longtimetoken/oauth2/authorize`. |
| Token (POST)                      | `https://openapi.taxes.gov.il/shaam/tsandbox/longtimetoken/oauth2/token`     | **[VERIFY]** Presumably `.../shaam/production/longtimetoken/oauth2/token`.                                                        |

Sources: UG p. 13; DECK slides 58–59 and 63; GH postman collection.

The environment segment is written inconsistently across sources: `tsandbox` (DECK, GH postman), `Tsandbox` (UG-en) and `sandbox` (GH nodejs `index.js`). Use `tsandbox`, which matches every invoices endpoint. DECK writes the token URL with `http://`; use `https://`.

### 1.3 Flow (authorization code grant)

1. **Authorize.** Open in a browser: `GET .../oauth2/authorize?response_type=code&client_id=<client id>&scope=scope&redirect_uri=<registered uri>`.
   - `redirect_uri` appears in the GH postman request but not in UG.
   - The ITA login screen opens. On success, the browser is sent to the redirect URI with the authorization code in the URL (DECK slide 58).
2. **Exchange the code.** `POST .../oauth2/token` with:
   - Header `authorization: Basic base64(clientId + ":" + clientSecret)`
   - Header `content-type: application/x-www-form-urlencoded`
   - Body: `grant_type=authorization_code&code=<code>&redirect_uri=<redirectUri>&scope=<scope>` (UG p. 13; DECK slide 59)
3. **Token response** (DECK slide 60, sample):

| Field                      | Sample / meaning                                                                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `token_type`               | `"Bearer"`                                                                                                                                                                                             |
| `access_token`             | opaque string                                                                                                                                                                                          |
| `scope`                    | `"scope"`                                                                                                                                                                                              |
| `expires_in`               | `601`: access-token lifetime in seconds (about 10 minutes)                                                                                                                                             |
| `consented_on`             | DECK says it is "the number of times a new refresh token can be generated without the user signing in". The sample value is `1697447399`, which looks like a Unix timestamp (16.10.2023). **[VERIFY]** |
| `refresh_token`            | opaque string                                                                                                                                                                                          |
| `refresh_token_expires_in` | `7776000`: refresh-token lifetime in seconds (90 days)                                                                                                                                                 |

4. **Refresh.** `POST .../oauth2/token`, form-urlencoded body `client_id`, `scope`, `refresh_token`, `grant_type=refresh_token`, `client_secret` (DECK slide 63; GH `createRequestForRefreshToken.js`). The response has the same shape: a new access token and a **new** refresh token.
   - Refresh tokens are **single use**. Store the new one each time.
   - You can refresh without the user signing in until the `consented_on` count runs out or **3 months** pass, whichever comes first. After that the user must sign in again (DECK slide 61).
   - An old access token stays valid until it expires, even after a new one is issued (DECK slide 63).
   - Suggested logic: an API call returns `401`, so refresh and retry (DECK slide 62).
   - DECK slide 65 recommends a separate "re-authenticate" function, plus reminders to the authorized people before the long-time token expires.
5. **Calling an API:** headers `Authorization: Bearer <access_token>` and `Content-Type: application/json` (DECK slide 64; GH `createRequestWithToken.js`). Every invoices endpoint lists `Accept` and `Content-Type` as optional headers.

### 1.4 Open OAuth points

- **Scope [VERIFY]:** every example uses the literal value `scope`. No source names a product-specific scope.
- **Client ID header [VERIFY]:** DECK slide 47 says every call to an ITA API must send the client ID that identifies the app. No source names a header for it (for example `X-IBM-Client-Id`), and the GH samples send only the Bearer token. Check this on the portal's API page for the Invoices product.
- **Token type [VERIFY]:** the portal offers open, one-time and long-time token services (UG p. 12; DECK slide 55). Every invoices spec says only `OAuth2: User Restricted`. The `longtimetoken` path in all the examples suggests the long-time token. The portal's page for each service states which token it needs.
- **Sandbox test users:** UG p. 14 lists two demo users. They are not copied here; see the guide.

---

## 2. Common conventions

- **Host names are not uniform.** Use each URL exactly as listed below.
  - Supplier-side production URLs in S2 (Approval, MultiApproval, Invoice-decision) use `ita-api.taxes.gov.il/shaam/production/...`.
  - Customer-side production URLs (`invoice-information`, MinimumAmount, MI26) use `openapi.taxes.gov.il/shaam/production/...`.
  - All sandbox URLs in S2 and MA use `ita-api.taxes.gov.il/shaam/tsandbox/...`.
  - Editions 1.0 used `openapi.taxes.gov.il/shaam/tsandbox/...` and `Invoices/v1/...`.
- **HTTP method [VERIFY]:** no invoices spec states the method. Every endpoint has `Request Body Schema: Application/json`, and the GH sample posts to the API with `axios.post`, so assume `POST` for all of them, MinimumAmount included.
- **Retired versions:** `v1` of Approval and MultiApproval ran in parallel with `v2` only until **31/12/2024**, then was withdrawn (S2 §1.1.2). Use `v2`.
- **Type notation:**
  - `A<n>` = alphanumeric, up to n characters.
  - `N<n>` = numeric, up to n digits.
  - `N12.2` = numeric with 2 decimal places (S2 does not say whether the 12 includes the decimals).
  - Dates are the string `YYYY-MM-DD`.
- **Requirement codes (S2 Table 2.3):**
  - `M` (ח) = mandatory; if missing, the transaction is not recorded.
  - `R` (ר or ח/ר) = send if your system holds it.
  - `CM` (חמ) = conditionally mandatory.
  - `F` (ע) = future, not required now.
- **Unified-file number:** the matching field number in the unified file (מבנה אחיד), given for mapping. `*` means the field is not yet in the unified file.
- **Key casing:** S2 mixes casing within one table, for example `Discount` and `Action` beside `invoice_id`. E1 used Title_Case for everything (`Invoice_ID`, `Vat_Number`, …). The customer-side responses in S2 use Title_Case (`Customer_VAT_Number`, `Confirmation_Number`). Whether the server matches keys case-insensitively is **[VERIFY]**. Send keys exactly as written in S2.

---

## 3. Approval: request an allocation number for one invoice (supplier side)

|            |                                                                      |
| ---------- | -------------------------------------------------------------------- |
| Version    | `V2.0(beta)`                                                         |
| Sandbox    | `https://ita-api.taxes.gov.il/shaam/tsandbox/Invoices/v2/Approval`   |
| Production | `https://ita-api.taxes.gov.il/shaam/production/Invoices/v2/Approval` |
| Auth       | `OAuth2: User Restricted`                                            |
| Method     | POST **[VERIFY]**, JSON body                                         |

Source: S2 §2.3, pp. 5–12.

**When to call** (S2 §1.3, §2.1): call once per invoice, after the invoice already has its document (reference) number. Every request must carry a unique `invoice_id`. From 2025 the document reference number is mandatory.

### 3.1 Request: header fields (S2 Table 2.1)

| #   | Field                          | Type  | Req | Meaning / notes                                                                                                                                                                                                    | Unified-file no. |
| --- | ------------------------------ | ----- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| 1   | `invoice_id`                   | A50   | M   | Your internal ID. It must be unique for each invoice (see §11).                                                                                                                                                    | 1243*            |
| 2   | `invoice_type`                 | N4    | M   | Document type, from the Table 2.5 codes in §9.                                                                                                                                                                     | 1203             |
| 3   | `vat_number`                   | N9    | M   | Issuer's licensed-dealer number. In a dealer union, the member's own number, not the union's.                                                                                                                      | 1202             |
| 4   | `union_vat_number`             | N9    | CM  | The issuer's VAT-reporting number when it reports inside a dealer union, a partnership, etc.                                                                                                                       | 1236*            |
| 5   | `authorized_company`           | N9    | CM  | Number of the corporation or authorized body (for example a third party) that received authorization to act for the dealer. Include it when that body issues the invoices. See taxes.gov.il/hasmacha. (New in 2.0) | *                |
| 6   | `user_id`                      | N9    | CM  | ID number of the user who actually requests the allocation. Mandatory if `user_name` is not sent. (New in 2.0)                                                                                                     | *                |
| 7   | `user_name`                    | A25   | CM  | Name or internal user ID of that user. Mandatory if `user_id` is not sent. Send at least one of the two; otherwise you get error 446. (New in 2.0)                                                                 | *                |
| 8   | `invoice_reference_number`     | A20   | M   | Document number (אסמכתא). Mandatory in 2.0; it was CM in 1.0.                                                                                                                                                      | 1204             |
| 9   | `customer_vat_number`          | N9    | M   | Customer's dealer or company number. See error 432 and the value `999999998` in §10.                                                                                                                               | 1215             |
| 10  | `customer_name`                | A25   | R   | Customer name.                                                                                                                                                                                                     | 1207             |
| 11  | `customer_country_code`        | A3    | F   | Customer country code, ISO 3166, for foreign residents. Future use. (New)                                                                                                                                          | —                |
| 12  | `invoice_date`                 | A10   | M   | Date printed on the document, `YYYY-MM-DD`.                                                                                                                                                                        | 1230             |
| 13  | `invoice_issuance_date`        | A10   | M   | Issuance date: generated by the system, and the user cannot change it. `YYYY-MM-DD`.                                                                                                                               | 1205             |
| 14  | `branch_id`                    | A7    | R   | Branch ID.                                                                                                                                                                                                         | 1231             |
| 15  | `accounting_software_number`   | N9    | M   | Registration-certificate number of the software that produced the document. With no certificate, send the issuer's company or ID number (new in 2.0). Edition 1.0 had N8 and `99999999` instead.                   | 1006             |
| 16  | `client_software_key`          | A50   | R   | The issuer's customer key at the software house.                                                                                                                                                                   | 1244*            |
| 17  | `amount_before_discount`       | N12.2 | M   | Amount before the document discount.                                                                                                                                                                               | 1219             |
| 18  | `Discount`                     | N12.2 | M   | Document discount, as an absolute value (no minus sign).                                                                                                                                                           | 1220             |
| 19  | `payment_amount`               | N12.2 | M   | Total excluding VAT.                                                                                                                                                                                               | 1221             |
| 20  | `vat_amount`                   | N12.2 | M   | VAT amount.                                                                                                                                                                                                        | 1222             |
| 21  | `payment_amount_including_vat` | N12.2 | M   | Total including VAT.                                                                                                                                                                                               | 1223             |
| 22  | `invoice_note`                 | A100  | R   | Note.                                                                                                                                                                                                              | —                |
| 23  | `Action`                       | N3    | CM  | Selected action. `3` = reverse charge, and VAT must then be 0 (new in 2.0). `4` = tax invoice that originates from a transaction account or pro forma.                                                             | —                |
| 24  | `vehicle_license_number`       | N10   | F   | Future use.                                                                                                                                                                                                        | —                |
| 25  | `phone_of_driver`              | A10   | F   | Future use.                                                                                                                                                                                                        | —                |
| 26  | `arrival_date`                 | A10   | F   | Future use, `YYYY-MM-DD`.                                                                                                                                                                                          | —                |
| 27  | `estimated_arrival_time`       | A5    | F   | Future use, `HH:MM`.                                                                                                                                                                                               | —                |
| 28  | `transition_location`          | N2    | F   | Future use; code from a codes table.                                                                                                                                                                               | —                |
| 29  | `delivery_address`             | A60   | F   | Future use.                                                                                                                                                                                                        | —                |
| 30  | `additional_information`       | N4    | F   | Future use.                                                                                                                                                                                                        | —                |
| 31  | `additional_information_1`     | A50   | F   | Future use. (New)                                                                                                                                                                                                  | —                |
| 32  | `additional_information_2`     | A50   | F   | Future use. (New)                                                                                                                                                                                                  | —                |
| 33  | `additional_information_3`     | N50   | F   | Future use. (New)                                                                                                                                                                                                  | —                |

### 3.2 Request: line items (S2 Table 2.2)

Table 2.2 is headed "פריטים N\*" (items × N). **[VERIFY]** S2 does not give the JSON key of the array. The customer-side responses call it `Items` (S2 §3.2) or `items` (MI25, MI26); assume `items`.

Line items are optional for Israel Invoices (FAQ Q31). There is a limit of about **400 lines** per invoice (FAQ Q32).

| #   | Field                      | Type  | Req | Meaning / notes                                                                                                                                             | Unified-file no. |
| --- | -------------------------- | ----- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| 1   | `Index`                    | N6    | R   | Line number in the document.                                                                                                                                | 1255             |
| 2   | `catalog_id`               | A13   | R   | Item number (SKU). For a consolidated invoice built from delivery notes, put the delivery-note numbers here.                                                | 1259             |
| 3   | `Category`                 | N6    | R   | Digit 1: goods `1`, services `2`, goods credit `3`, services credit `4`. Then 5 digits of sub-category from Table 2.4 (`00001`…`00021`, HS-style chapters). | 1276*            |
| 4   | `Description`              | A30   | R   | Item description.                                                                                                                                           | 1260             |
| 5   | `measure_unit_description` | A20   | R   | Unit of measure.                                                                                                                                            | 1263             |
| 6   | `Quantity`                 | N12.2 | R   | Quantity. For an item credit, send a negative quantity and a positive (absolute) unit price.                                                                | 1264             |
| 7   | `price_per_unit`           | N12.2 | R   | Unit price.                                                                                                                                                 | 1265             |
| 8   | `Discount`                 | N12.2 | R   | Line discount.                                                                                                                                              | 1266             |
| 9   | `total_amount`             | N12.2 | R   | Line total, excluding VAT, after the line discount.                                                                                                         | 1267             |
| 10  | `vat_rate`                 | N2.2  | R   | VAT rate.                                                                                                                                                   | 1268             |
| 11  | `vat_amount`               | N12.2 | R   | Line VAT amount.                                                                                                                                            | 1277*            |

Other notes from S2 p. 9:

- A consolidated invoice based on delivery notes has no item detail.
- Licensed-dealer number and customer name are mandatory when the law requires them.

### 3.3 Response

Every business result comes back as **HTTP 200**, and the body tells you whether the invoice was approved. Data errors come back as **HTTP 400** (S2 pp. 10–11).

| Field                 | Type              | Meaning                                                                                                                                                                             |
| --------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`              | int               | Echoes the HTTP code (`200` / `400`).                                                                                                                                               |
| `message`             | string, or object | On approval, a string (`"Invoice approved"`). Otherwise an object `{ "errors": [ { "code", "message", "param", "location" } ] }`.                                                   |
| `confirmation_number` | string            | The allocation number, for example `"20240627231846297178091822"`. The samples have 25 or 26 digits, so do not assume a fixed length. It is `"0"` when the invoice is not approved. |
| `approved`            | boolean           | `true` / `false`.                                                                                                                                                                   |

| HTTP                    | Situation (S2)                                                                                    | Example `errors[].code`             |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 200                     | Approved                                                                                          | — (`approved: true`)                |
| 200                     | Data is valid but the invoice is **refused** (substantive). Show the user the four options in §8. | 460, `location: "approval"`         |
| 200                     | The refused invoice exists, but no decision was sent. Show the four options again.                | 461, `param: "invoice_id"`          |
| 200                     | The refused invoice exists and a decision was already sent. No further action.                    | 462                                 |
| 400                     | Bad data; check the error list.                                                                   | 434, 431, … (`location: "request"`) |
| 401/403/404/406/422/500 | See §10.1                                                                                         | —                                   |

**What to do on approval** (S2 §2.2.1):

- Save the number in the invoice record.
- Print it on the invoice under the caption "הקצאה מספר:", stressing the **9 rightmost digits**. You may print only those 9 digits.
- Report the 9 rightmost digits in the PCN874 field (see §12).

---

## 4. MultiApproval: allocation numbers for a list of invoices

|            |                                                                                 |
| ---------- | ------------------------------------------------------------------------------- |
| Version    | `V2.0(beta)`                                                                    |
| Sandbox    | `https://ita-api.taxes.gov.il/shaam/tsandbox/Multi-invoices/v2/MultiApproval`   |
| Production | `https://ita-api.taxes.gov.il/shaam/production/Multi-invoices/v2/MultiApproval` |

Source: S2 §2.5–2.7, pp. 13–19. Editions 1.0 / 8.2023 used `Invoices/v1/MultiApproval`.

### 4.1 Request

The header fields are in Table 2.6, below. The body also carries a list of invoices, each made of the fields in Tables 2.1 and 2.2 (S2 §2.5).

**[VERIFY]** S2 §2.5 calls the list "INVOICES_LIST" in small caps and does not give its exact casing. MI25 uses `invoices_list` for its own response list. The maximum number of invoices per call is not stated **[VERIFY]**.

| #   | Field                     | Type  | Req | Meaning                                                                    |
| --- | ------------------------- | ----- | --- | -------------------------------------------------------------------------- |
| 1   | `vat_number`              | N9    | M   | Issuer's dealer number (the member's, not the union's). Unified file 1202. |
| 2   | `union_vat_number`        | N9    | CM  | Union / partnership reporting number. Unified file 1236*.                  |
| 3   | `authorized_company`      | N9    | CM  | Authorized corporation that issues the invoices.                           |
| 4   | `user_id`                 | N9    | CM  | Required if `user_name` is not sent.                                       |
| 5   | `user_name`               | A25   | CM  | Required if `user_id` is not sent.                                         |
| 6   | `invoices_amount`         | N9    | M   | **Count** of invoices in the list. A mismatch returns error 438.           |
| 7   | `invoices_payment_amount` | N12.2 | M   | Total excluding VAT of all the invoices.                                   |
| 8   | `invoices_vat_amount`     | N12.2 | M   | Total VAT of all the invoices.                                             |

### 4.2 Response

| Field                            | Meaning                                                                                                                                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                         | 200 / 400                                                                                                                                                                                                                       |
| `transaction_id`                 | Server ID of the batch (string, 25 digits).                                                                                                                                                                                     |
| `is_error_in_main`               | `true` = the header (Table 2.6) is wrong, so nothing was processed. `false` = the header is fine.                                                                                                                               |
| `vat_number`, `union_vat_number` | Echoed.                                                                                                                                                                                                                         |
| `message.errors[]`               | One entry per invoice that was not approved: `invoice_id`, `message.errors[]` (`code`, `message`, `param`, `location`), `confirmation_number` (`"0"`), `approved` (`false`). A header error is reported with `invoice_id: "0"`. |
| `message.success[]`              | One entry per approved invoice: `invoice_id`, `confirmation_number`, `approved` (`true`).                                                                                                                                       |

| HTTP                           | When                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| 200                            | At least one invoice approved, or at least one refused for reasons **other** than bad data. Read both lists. |
| 400, `is_error_in_main: false` | No invoice approved, and every failure is due to bad invoice data.                                           |
| 400, `is_error_in_main: true`  | Bad header data (Table 2.6), for example 438.                                                                |

For each approved invoice, act as for Approval. For each invoice with an error, fix it and resend that invoice **on its own** (S2 §2.6).

---

## 5. invoice-information/v1/details: invoice details by allocation number (customer side)

|            |                                                                                |
| ---------- | ------------------------------------------------------------------------------ |
| Version    | `V1.0(beta)`                                                                   |
| Sandbox    | `https://ita-api.taxes.gov.il/shaam/tsandbox/invoice-information/v1/details`   |
| Production | `https://openapi.taxes.gov.il/shaam/production/invoice-information/v1/details` |

Source: S2 §3.1–3.2, pp. 20–23. The **invoice recipient** uses this service to pull a supplier invoice into its own books.

**Request (S2 Table 3.1)**

| #   | Field                 | Type | Req | Meaning                                                                                                             |
| --- | --------------------- | ---- | --- | ------------------------------------------------------------------------------------------------------------------- |
| 1   | `Customer_VAT_Number` | N9   | M   | The recipient's own dealer number. Unified file 1215.                                                               |
| 2   | `Confirmation_Number` | A30  | M   | The allocation number: either the short 9-digit form or the full number.                                            |
| 3   | `Vat_Number`          | N9   | CM  | Supplier's dealer number. Needed only if the reply asks for it; S2 recommends always sending it. Unified file 1202. |

**Response 200:**

```
{
  "Status": 200,
  "Message": {
    Invoice_Type, Vat_Number, Union_Vat_Number, Invoice_Reference_Number,
    Customer_VAT_Number, Customer_Name, Invoice_Date, Invoice_Issuance_Date,
    Amount_Before_Discount, Discount, Payment_Amount, VAT_Amount,
    Payment_Amount_Including_VAT, Invoice_Note,
    Items: [ { Index, Catalog_ID, Category, Description, Measure_Unit_Description,
               Quantity, Price_Per_Unit, Discount, Total_Amount, VAT_Rate, VAT_Amount } ]
  }
}
```

The header field types match the Approval fields of the same name (S2 Table 3.2).

Other results, all HTTP 200:

- `"Message": "Cannot retrieve information"`
- A case described as "For correct information please send VAT number", for which S2 gives no body. Resend with `Vat_Number`.

---

## 6. invoice-information/v1/confirmationNumber: allocation number by invoice details (customer side)

|            |                                                                                           |
| ---------- | ----------------------------------------------------------------------------------------- |
| Version    | `V1.0(beta)`                                                                              |
| Sandbox    | `https://ita-api.taxes.gov.il/shaam/tsandbox/invoice-information/v1/confirmationNumber`   |
| Production | `https://openapi.taxes.gov.il/shaam/production/invoice-information/v1/confirmationNumber` |

Source: S2 §3.3, pp. 24–25.

**Request (S2 Table 3.3)**

| #   | Field                      | Type  | Req | Meaning                                                 |
| --- | -------------------------- | ----- | --- | ------------------------------------------------------- |
| 1   | `Customer_VAT_Number`      | N9    | M   | Recipient's dealer number. Unified file 1215.           |
| 2   | `Vat_Number`               | N9    | M   | Supplier's dealer number. Unified file 1202.            |
| 3   | `Payment_Amount`           | N12.2 | M   | Total excluding VAT. Unified file 1221.                 |
| 4   | `VAT_Amount`               | N12.2 | M   | VAT amount. Unified file 1222.                          |
| 5   | `Invoice_Date`             | A10   | M   | Date printed on the document. Unified file 1230.        |
| 6   | `Invoice_Reference_Number` | A20   | R   | Document number; recommended always. Unified file 1204. |

**Response 200:**

- Found: `{ "Status": 200, "Message": "Invoice confirmation number for the received data is: <n>", "Confirmation_Number": "<n>" }`
- Not found: `{ "Status": 200, "Message": "Cannot retrieve information", "Confirmation_Number": 0 }`. Note that this `0` is numeric, not a string.

Both invoice-information services are described as **customer-side**. The 406 row in §10.1 says to check permission for `customer_vat_number` in "paragraph 3", so the token presumably needs an authorization for the **customer's** file. Whether a supplier can use this service to recover an allocation number it lost (for example after a timeout) is **[VERIFY]**.

---

## 7. Invoice-decision: Cancel / Continue / FurtherObjection (supplier side, after a refusal)

|            |                                                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| Version    | `V1.0(beta)`                                                                                                           |
| Sandbox    | `https://ita-api.taxes.gov.il/shaam/tsandbox/Invoice-decision/v1/Cancel`, `.../v1/Continue`, `.../v1/FurtherObjection` |
| Production | `https://ita-api.taxes.gov.il/shaam/production/Invoice-decision/v1/Cancel`, `.../Continue`, `.../FurtherObjection`     |

Source: S2 §4, pp. 26–28. The spelling `FurtherObjection` is from the URLs; the §4.1 text misspells it "FURHEROBJECTION".

Use this service only when the ITA refuses or holds an allocation (error 460 or 461). Do not use it for a technical error or an invalid invoice (§4.1).

**Request (S2 Table 4.1). The body is the same for all three paths.**

| #   | Field                        | Type | Req | Meaning                                                                                            |
| --- | ---------------------------- | ---- | --- | -------------------------------------------------------------------------------------------------- |
| 1   | `invoice_id`                 | A50  | M   | The same unique `invoice_id` that was sent in the refused allocation request. Unified file 1243*.  |
| 2   | `vat_number`                 | N9   | M   | Dealer number sent in that request. Unified file 1202.                                             |
| 3   | `authorized_company`         | N9   | CM  | Authorized corporation, when it issues the invoices.                                               |
| 4   | `user_id`                    | N9   | CM  | Required if `user_name` is not sent.                                                               |
| 5   | `user_name`                  | A25  | CM  | Required if `user_id` is not sent.                                                                 |
| 6   | `accounting_software_number` | N9   | M   | Software registration number. With no certificate, the issuer's company number. Unified file 1006. |

**Response:**

- 200: `{ "status": 200, "message": "Decision accepted" }`
- 400: `errors[]` with code **463** "No matching unapproved invoice found", `param: "invoice_id"`, `location: "request"`.

---

## 8. Refusals end to end

Sources: S2 §1.4, §2.2.2 and §4.1; I0125 §ד; FAQ Q47 and Q58.

1. **Refusal.** Approval returns HTTP 200, `approved: false`, `confirmation_number: "0"`, error **460**.
   - This is a substantive refusal, possible since 2025, not a technical one.
   - The ITA does not disclose the reason, because its risk model is secret (FAQ Q47).
   - In parallel, the dealer gets an online notice that states the grounds and sets a hearing date (I0125 §ד.א).
2. **The software must present exactly four options** and report the user's choice to the ITA:

| #   | Option                                                                                     | API call                                   | Effect (S2 §2.2.2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Cancel** (נטישה/ביטול החשבונית)                                                          | `Invoice-decision/v1/Cancel`               | Cancel the invoice in the normal way (a reversing / storno entry for a tax invoice). The dealer may not ask for a hearing about the cancelled invoice. Do not include the invoice or its cancellation in PCN874.                                                                                                                                                                                                                                                                                                      |
| 2   | **Continue without an allocation number**                                                  | `Invoice-decision/v1/Continue`             | Finish issuing the invoice into the permanent file. It must carry, prominently, the sentence "אין לנכות מס תשומות בגין חשבונית זו" (no input VAT may be deducted for this invoice). The dealer may later ask for a hearing through the service portal. If the hearing releases the invoice, send a **new Approval request with the same `invoice_id`** as the original. The number received is then updated in the system. The book-keeping rules are to be amended so the number can be added to the permanent file. |
| 3   | **Reverse charge** (היפוך חיוב), allowed only if the buyer is a licensed dealer and agrees | `Invoices/v2/Approval` with `Action` = `3` | Send the same details as the original (except the reference number), with `vat_amount` = 0 and the same `invoice_id`. The ITA returns a special allocation number. Then: storno the original; issue a zero-rate invoice carrying that number, printed with "בגין חשבונית זו לקוח חייב לדווח חשבונית עצמית"; the buyer issues a self-invoice with the same number and pays the VAT. FAQ Q58 adds that the new invoice gets a different document number.                                                                |
| 4   | **Hearing request** (בקשה לשימוע)                                                          | `Invoice-decision/v1/FurtherObjection`     | The dealer asks for a hearing through the ITA service channels. When this option is chosen, show the user a link to the service portal. If the hearing releases the invoice, send a new Approval request (same `invoice_id`).                                                                                                                                                                                                                                                                                         |

3. **Re-sending a refused `invoice_id` to Approval** returns:
   - **461** if no decision has been sent yet: show the options again.
   - **462** if a decision was already sent: do nothing.
4. **Deadlines** (I0125 §ד.ב–ג; these are not in S2):
   - The hearing is set within **2 business days** of the online notice.
   - No allocation number is given until the hearing, unless the director decides otherwise.
   - If the dealer does not attend, the preliminary decision becomes final.
   - After the hearing, the director must send a refusal decision within **1 business day**. Otherwise the request counts as approved, and a number must be allocated.
   - The dealer can file an objection (השגה) within **30 days** of the hearing (or of the scheduled date, if it did not attend). The director decides within **21 business days**, or the objection counts as accepted. An appeal then goes to the District Court.
   - Dealers who chose reverse charge or "continue" may still ask for a hearing.
   - S2 sets **no deadline** for sending the Invoice-decision call itself **[VERIFY]**.
5. **Refused pro forma "allocation approval":** all the options except reverse charge are available (S2 §2.4).

---

## 9. Document types, action codes, credit notes, pro forma

**Document types: S2 Table 2.5**

| Code   | Document                                                                                                    | Allocation number?    |
| ------ | ----------------------------------------------------------------------------------------------------------- | --------------------- |
| `300`  | Invoice / transaction invoice                                                                               | No                    |
| `305`  | Tax invoice                                                                                                 | Yes                   |
| (none) | Tax invoice I (to a Palestinian customer). Future use; not in the unified file. Edition 1.0 coded it `306`. | No                    |
| `310`  | Consolidated tax invoice (ריכוז)                                                                            | Yes                   |
| `320`  | Tax invoice / receipt                                                                                       | Yes                   |
| `330`  | Credit tax invoice                                                                                          | **No** (1.0 said Yes) |
| `331`  | Credit tax invoice I. Future use; not in the unified file.                                                  | No                    |
| `332`  | Transaction account / pro forma. See §2.4.                                                                  | Yes                   |
| `345`  | Agent tax invoice. (New in 2.0)                                                                             | Yes                   |
| `348`  | Journal entry, so an accountant can get numbers from a journal voucher. (New in 2.0)                        | Yes                   |

For `348`, the mandatory fields are the dealer (supplier) number, document type, document number, invoice date, customer number, VAT amount and amount before VAT (S2 p. 10).

**`Action` codes.** These are the only values documented anywhere:

- `3`: reverse charge. VAT must be 0. Used only after a refusal (§8).
- `4`: a tax invoice that originates from a `332` transaction account / pro forma.

Not sending `Action` means an ordinary request. No other values are defined **[VERIFY]** whether `0` is accepted.

**Pro forma flow** (S2 §2.4; FAQ Q27 and Q28):

1. Send a `332` document to Approval. You get an "allocation approval" number. Print it on the preliminary document with "לא ניתן לקזז מס תשומות בגין מסמך זה" (no input VAT may be offset for this document). The customer can check in its personal area that the number exists.
2. For **each** tax invoice later issued against it, send a separate Approval request with `Action` = `4` and the **`invoice_id` of the preliminary document**. Only these tax invoices get the number that is printed for deduction.
3. Several tax invoices may be issued against one pro forma, as long as their total stays within the approved amount. FAQ Q27 allows an invoice up to **5% above** the approved amount (for example because of an exchange-rate change). The buyer can never deduct more VAT than the amount reported in Israel Invoices.

**Credit notes and cancellations** (FAQ Q9 and Q38; S2 §2.2.2 and §6):

- Credit notes need **no** allocation number, for any amount or reason.
- If you request one anyway, SHAAM returns a number. The same happens for requests below the threshold or for private customers.
- Cancelling a payment demand (pro forma) needs no allocation number.
- No API call cancels an allocation number.
  - A computerized invoice already in the permanent file is neutralized with a counter-document: a negative invoice or a credit note (FAQ Q56).
  - A number obtained in the web application that turns out wrong is simply not used (FAQ Q9).
- PCN874: it is recommended that the credit's row carry the cancelled invoice's allocation number, if you report the pair at all.

---

## 10. Status and error codes

### 10.1 HTTP status codes (S2 ch. 5, p. 29; same table in MA, MI25, MI26)

| HTTP | Meaning                                                  | Action                                                                                                                                                                       |
| ---- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200  | OK. **This includes business refusals and "not found".** | Read `approved` and the body.                                                                                                                                                |
| 400  | Bad request: logically incorrect data.                   | Check the JSON and `errors[]`.                                                                                                                                               |
| 401  | Unauthorized: failed the security checks.                | Refresh or re-acquire the token.                                                                                                                                             |
| 403  | Forbidden: no permission for this service.               | Check the app's subscription and the user's authorization.                                                                                                                   |
| 404  | Not found: no resource matches the URI.                  | Check the URL.                                                                                                                                                               |
| 406  | Not acceptable.                                          | Check permission for `vat_number` (or `customer_vat_number` for the customer-side services in S2 ch. 3), i.e. whether the signed-in user is authorized for that dealer file. |
| 422  | Unprocessable entity: does not match the schema.         | Validate against the schema.                                                                                                                                                 |
| 500  | Internal server error; returns `Error_Id`.               | Check permissions before contacting support.                                                                                                                                 |

### 10.2 Business error codes in `errors[].code`

The ITA publishes **no complete list**. The table below collects every code that appears in the sources.

| Code | `message` (as in source)                                                                  | `param` / `location`                      | Source            | Meaning and handling                                                                                                                                                                                                                                                                              |
| ---- | ----------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 431  | "VAT Number is incorrect"                                                                 | `vat_number` / `request`                  | S2 p. 11          | Issuer number is invalid (for example a bad check digit).                                                                                                                                                                                                                                         |
| 432  | "Customer VAT Number is incorrect"                                                        | `Customer_VAT_Number` / `validation`      | E1 p. 10; FAQ Q55 | Customer number missing, invalid, or equal to the supplier's own number. Enforced from 09.05.2024. For a customer that does not deduct input VAT, send `999999998`. Customers that are not dealers (non-profits, individuals) are accepted if their ID or registration number is valid (FAQ Q18). |
| 434  | "Invoice date is too old for approval". In 1.0: "Invoice date is more than two weeks old" | `invoice_date`                            | S2 pp. 11, 16; E1 | Too far back. FAQ Q10 and Q41 allow a request up to **one year** after the invoice date.                                                                                                                                                                                                          |
| 435  | "Invoice date is more than a month ahead"                                                 | `invoice_date` / `request`                | S2 p. 16          | FAQ Q41 allows an invoice date up to **30 days** after the request.                                                                                                                                                                                                                               |
| 437  | "VAT amount is greater than 0"                                                            | `VAT_Amount` / `validation`               | H1b (8.2023) only | The trigger is not explained **[VERIFY]**. It may relate to a rule that VAT must be 0.                                                                                                                                                                                                            |
| 438  | "Invoices amount is not the same as actual invoices amount"                               | `invoices_amount` / `request`             | S2 p. 18          | MultiApproval: `invoices_amount` does not equal the number of invoices in the list. Comes with `is_error_in_main: true`.                                                                                                                                                                          |
| 446  | "Requeried one of the two fields: user ID or user name" (sic)                             | `user_id / user_name` / `request`         | S2 p. 15          | Send `user_id` or `user_name`.                                                                                                                                                                                                                                                                    |
| 460  | "Invoice not approved"                                                                    | `vat_number` / `approval`                 | S2 p. 10          | Substantive refusal; follow §8.                                                                                                                                                                                                                                                                   |
| 461  | "The unapproved invoice exists. No decision was sent"                                     | `invoice_id` / `approval`                 | S2 p. 11          | `invoice_id` was already refused and no decision was sent; follow §8.                                                                                                                                                                                                                             |
| 462  | "The unapproved invoice exists and decision was sent."                                    | `vat_number` or `invoice_id` / `approval` | S2 pp. 11, 15     | Already decided; no action.                                                                                                                                                                                                                                                                       |
| 463  | "No matching unapproved invoice found"                                                    | `invoice_id` / `request`                  | S2 p. 27          | Invoice-decision was sent for an `invoice_id` that has no pending refusal.                                                                                                                                                                                                                        |

---

## 11. Idempotency, retries and uniqueness

What the sources state:

- `invoice_id` (A50) is "a single-valued unique identifier" that every request must carry (S2 §1.3, §2.1).
- The ITA **reuses** that `invoice_id` as the link key in three places:
  - the refusal decision (§7),
  - a re-request after a hearing or "continue" (§8),
  - pro forma conversion with `Action` = `4` (§9).

  So it must be stable for the life of the document and must not be regenerated on retry.

- A refused `invoice_id` sent again returns 461 or 462 instead of a new evaluation.
- In a MultiApproval batch, invoices that failed are resent individually (S2 §2.6).

What the sources do **not** state **[VERIFY]**:

- What happens when an **approved** `invoice_id` is sent again. Does the ITA return the same `confirmation_number`, an error, or a second number? Test this in the sandbox before building retry-after-timeout logic on it.
- Whether uniqueness is enforced per `vat_number` or globally.
- Rate limits, maximum MultiApproval batch size, and response-time SLA. FAQ Q24 says only that the number is issued "immediately, like credit-card response times".

**Outages.** The emergency-number services of editions 1.0 (`emergency-invoices/v1/confirmationNumbers`, `emergency-invoices/v1/Approval`) are **gone from 2.0**. FAQ Q43 says the law defines no emergency stack. For a local failure, the issuer may do any of these:

- request the number in the ITA web application;
- wait, within the legal 14 days from the tax point;
- issue the invoice without a number and request one retroactively.

---

## 12. PCN874 changes (S2 ch. 6, p. 30)

Both the sales and the input records must carry a new field, **"short allocation number"** (מספר הקצאה קצר): N(9), mandatory, equal to the **last 9 characters** of the allocation number. The table on p. 30 also repeats the existing record fields:

| Field                   | Format                                 |
| ----------------------- | -------------------------------------- |
| Record type             | A(1)                                   |
| Counterparty VAT number | N(9)                                   |
| Date                    | N(8), `YYYYMMDD`                       |
| Reference group         | A(4)                                   |
| Reference number        | N(9), rightmost 9 digits               |
| VAT amount              | N(9), whole shekels                    |
| Sign                    | A(1), `-` for a cancellation or credit |
| Invoice amount          | N(10), positive, whole shekels         |

If a customer cancels an input invoice that was already in PCN874 and was rejected for an allocation mismatch, remove both the input and the cancellation (storno) record from the file.

---

## 13. MinimumAmount

|             |                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------- |
| Name in doc | `general-information/v2/MinimumAmount`                                                         |
| Version     | `V2`                                                                                           |
| Sandbox     | `https://ita-api.taxes.gov.il/shaam/tsandbox/general-information/v2/MinimumAmount`             |
| Production  | `https://openapi.taxes.gov.il/shaam/production/general-information/v2/MinimumAmount`           |
| Auth        | `OAuth2: User Restricted`. §1.1 nevertheless calls it a service "open to all invoice issuers". |
| Method      | POST **[VERIFY]**, JSON body                                                                   |

Source: MA §1, pp. 2–3.

The hyphen in `general-information` is on a line break in the PDF. The text layer drops it, which is how `regulation-il-us.md` ended up with `generalinformation`. The service title shows the hyphen, so use `general-information`. **[VERIFY]** in the sandbox.

**Request (MA Table 1.1)**

| #   | Field  | Type         | Req          | Meaning                                                                                                 |
| --- | ------ | ------------ | ------------ | ------------------------------------------------------------------------------------------------------- |
| 1   | `date` | `Yyyy-mm-dd` | R (optional) | The date the invoice is entered in the system. If omitted, the amount for the current date is returned. |

**Response (MA Table 1.2)**

| #   | Field            | Type | Meaning                                                                                              |
| --- | ---------------- | ---- | ---------------------------------------------------------------------------------------------------- |
| 1   | `status`         | int  | `200` = OK                                                                                           |
| 2   | `minimum_amount` | int  | "The minimum **VAT** amount requiring invoice allocation" (סכום המע"מ המינימלי המחייב הקצאת חשבונית) |

Sample: `{ "status": 200, "minimum_amount": 3600 }`.

The Hebrew text layer of the PDF shows the key reversed as `amount_minimum`. The rendered table and the sample both show `minimum_amount`.

**Unit: what the sources say.**

- The addendum describes the value as a **VAT amount**, both in §1.2 ("will return the minimum VAT amount requiring allocation") and in Table 1.2.
- The sample, 3600, equals 18% × 20,000, the 2025 pre-VAT threshold.
- FAQ Q48 confirms that the ITA tests the **VAT amount** "as a derivative of the amount set in law". It requires an allocation number only when the VAT is above **3,600 NIS** (2025), **1,800 NIS** from 1.1.2026, and **900 NIS** from 1.6.2026. Those figures are 18% of 20,000, 10,000 and 5,000.

**Conclusion:** `minimum_amount` is a **VAT amount in whole NIS**, not the pre-VAT amount. On 2026-11-28 the expected value is **900**.

Still unclear:

- **[VERIFY]** whether the comparison is strictly "greater than". FAQ Q48 says "גבוה מ" (above), which matches the "above" wording of the pre-VAT thresholds.
- **[VERIFY]** whether `date` means the invoice date or the date of entry. The addendum says "date the invoice was entered in the system".
- The type `int` suggests the amount is always whole shekels.

---

## 14. Customer-side bulk retrieval (for completeness)

`MultiInvoiceInformationApi/v1/Details` returns the invoices that suppliers issued to the caller during a period (MI26, 6.2025, supersedes MI25):

- Sandbox: `https://ita-api.taxes.gov.il/shaam/tsandbox/MultiInvoiceInformationApi/v1/Details`
- Production: `https://openapi.taxes.gov.il/shaam/production/MultiInvoiceInformationApi/v1/Details`

MI25 printed a production URL without the `production` segment.

Inputs per MI25 Table 2.1:

| Field                 | Type         | Req | Meaning                                  |
| --------------------- | ------------ | --- | ---------------------------------------- |
| `customer_vat_number` | N9           | M   | The caller's own dealer number.          |
| `authorized_company`  | N9           | R   | Authorized corporation, when it acts.    |
| `start_date`          | `Yyyy-mm-dd` | M   | Start of the date range.                 |
| `end_date`            | `Yyyy-mm-dd` | M   | End of the date range.                   |
| `vat_number`          | N9           | R   | Supplier's number; `0` is allowed.       |
| `action`              | N2           | M   | `1` = invoice date, `2` = issuance date. |
| `sw_items`            | N5           | M   | `0` = no items, `99999` = with items.    |

- The response is `message.invoices_list[]`, with header fields plus `has_more_items` and `items[]`.
- The period is limited to about one or two months, depending on the recipient's reporting cycle.
- The table above follows MI25 field by field. MI26 was read only to confirm the endpoint and that it supersedes MI25 **[VERIFY]** its field table before implementing.
- This service is not needed to issue invoices. It is listed here because ERP4's purchase side may use it.

---

## 15. Implementation notes and gotchas

1. **HTTP 200 does not mean approved.** Always check `approved === true` and that `confirmation_number` is not `"0"`. Refusals (460–462) come back as 200.
2. **`confirmation_number` is a string of 25–26 digits.** Store the full value as text. Print it, and send it to PCN874 as the **last 9 digits**. In one customer-side "not found" response the number comes back as a numeric `0`.
3. **Use the URLs exactly as listed.** Production hosts differ between services (`ita-api.taxes.gov.il` for the supplier side, `openapi.taxes.gov.il` for the customer side and MinimumAmount). Keep them in configuration, not built from one base URL.
4. **Generate `invoice_id` once per document and keep it forever.** The refusal, re-request and pro forma flows all use it as the link key. Never regenerate it on retry.
5. **Never omit `customer_vat_number`** and never send your own number in it (error 432). For a customer that does not deduct input VAT, send `999999998`.
6. **Send `user_id` or `user_name` on every supplier call** (error 446), so the person who actually issued the invoice is identified even when a shared organizational token is used.
7. **`accounting_software_number` is N9 in 2.0.** Until ERP4 has a registration certificate, send the issuer's company number. Edition 1.0's `99999999` is obsolete.
8. **`Discount` is always positive** (an absolute value). For item credits, the quantity is negative and the unit price positive.
9. **Date windows:** the invoice date may be at most 30 days in the future (435) and at most one year in the past (434).
10. **Threshold:** call MinimumAmount, and compare the invoice's **VAT** amount to `minimum_amount`. Keep the dated table in `regulation-il-us.md` §1 as a fallback. Request a number also when the customer asks for one, at any amount (allowed for any invoice). Do not request one for 330 credits or for cancellations.
11. **Refusal UI:** the software must offer the four options, and send Cancel / Continue / FurtherObjection, or Approval with `Action` = `3`. For "continue", print the no-deduction sentence. For reverse charge, set VAT to 0 with a new reference number, and print the self-invoice sentence.
12. **Pro forma:** send each tax invoice converted from a `332` with `Action` = `4` and the pro forma's `invoice_id`. Keep a running total against the approved amount (tolerance +5%).
13. **Tokens:** the access token lives about 10 minutes; the refresh token 90 days and is single use and rotated; a sign-in is needed at least every 3 months. Store refresh tokens encrypted, refresh on 401, and remind the authorized people before the 3-month sign-in falls due. The user's authorization in the ITA personal area also expires after at most one year.
14. **Key casing is inconsistent** in the spec (`Discount`, `Action`, `Index`, `Category`, `Quantity`, `Description` capitalized; the rest snake_case). Send keys exactly as in S2, and confirm in the sandbox whether casing matters.
15. **Do not implement the emergency-number endpoints** from edition 1.0; they are not in 2.0. For outages, queue the invoice and request the number retroactively, within one year.
16. **About 400 line items** is the stated maximum per invoice, and items are optional.
17. **Still open [VERIFY]:**
    - HTTP method (assumed POST);
    - JSON key names of the item array and of the MultiApproval list;
    - production OAuth URLs and scope;
    - whether a client-ID header is required;
    - the response to a duplicate approved `invoice_id`;
    - MultiApproval batch limit and rate limits.

---

## Sources

All retrieved 2026-11-28.

1. **S2.** _מודל חשבוניות ישראל – תיאור ה-API's_, edition 2.0 / 7.2024, 31 pp. https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/vat_software-houses-180724.pdf. Used §1.1–1.5 (pp. 2–3), §2.1–2.2 (pp. 4–5), §2.3 Approval with Tables 2.1–2.5 (pp. 5–12), §2.4 (p. 13), §2.5–2.7 MultiApproval with Table 2.6 (pp. 13–19), §3 invoice-information with Tables 3.1–3.3 (pp. 20–25), §4 Invoice-decision with Table 4.1 (pp. 26–28), ch. 5 errors (p. 29), ch. 6 PCN874 (p. 30), ch. 7 support (p. 31).
2. **MA.** _שרות להחזרת סכום מינימום להקצאת חשבונית_, addendum to edition 2.0 / 8.2025, 5 pp. https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/vat_software-houses-260825.pdf. Used §1.1–1.2, Tables 1.1–1.2 (pp. 2–3), ch. 2 (p. 4), ch. 3 (p. 5).
3. **E1.** _Israel Invoice Model – Description of API's_, edition 7.2023 / 1.0 (English), 24 pp. https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_software-houses-en-040723.pdf. Cross-check only: §1–2 (pp. 2–11), §3 (pp. 12–14), §4 emergency numbers (pp. 14–21), §5–6 (pp. 22–23).
4. **H1b.** Hebrew edition 1.0 / 8.2023. https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_software-houses-100923.pdf. Used only for the MultiApproval v1 example and error 437 (pp. 9–11).
5. **MI25.** _שרות לקבלת חשבוניות מרובות_, addendum to edition 2.0 / 2.2025. https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/vat_software-houses-080425.pdf. Tables 2.1–2.3 (pp. 3–6).
6. **MI26.** _שרות להחזרת חשבוניות שנתקבלו מספקים לתקופה_, addendum to edition 2.0 / 6.2025. https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/vat_software-houses-140725.pdf. Endpoint URLs only (p. 2).
7. **Index.** _יצרני תוכנות – הוראות ופרסומים אחרים_ (updated 25.11.2026). https://www.gov.il/he/pages/hor-software-other. Checked for newer editions; none found.
8. **UG.** _Israel Tax Authority – Login Instructions_, version 1.0 / 5.2023. English: https://secapp.taxes.gov.il/OpenApiUserGuide/OpenApiUserGuide_EN.pdf (pp. 2–15). Hebrew: https://secapp.taxes.gov.il/OpenApiUserGuide/OpenApiUserGuide.pdf (portal URLs; support email openapi@taxes.gov.il).
9. **DECK.** _Tax Authority Open API – שע"ם_, onboarding deck (PDF created 14.1.2024). https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/Service_Pages_shaam_connection-work-process-software-houses.pdf. Slides 15–17 and 24–34 (business authorizations), 35–54 (software house onboarding), 55–66 (tokens, refresh, recommendations).
10. **GH.** ITA sample code: https://github.com/isrtaxesopenapi/nodejsexample (`getToken.js`, `createRequestForRefreshToken.js`, `createRequestWithToken.js`, `index.js`) and https://github.com/isrtaxesopenapi/-postmanexample (`ISLTaxesOpenAPI.postman_collection.json`).
11. **FAQ.** _שאלות ותשובות – חשבוניות ישראל_ (updated 27.05.2026). https://www.gov.il/he/pages/faq_israel_invoice. Questions 3, 4, 9, 10, 18, 24, 27, 28, 29, 31, 32, 36, 37, 38, 41, 43, 44, 47, 48, 53, 55, 56, 58.
12. **I0125.** VAT implementation instruction 01/2025 (7.12.2025). https://www.gov.il/BlobFolder/policy/inst-071225-1/he/vat_inst-071225-1.pdf. §ב authorizations (p. 3), §ג submission (p. 4), §ד refusal, hearing and objection (pp. 5–6).

Support contacts: ApiSupport@taxes.gov.il, 02-5688444 (S2 ch. 7; MA ch. 3). Israel Invoices questions: invoices@taxes.gov.il (E1 ch. 7). SHAAM support hours are Sun–Thu 8:00–17:00 (DECK).

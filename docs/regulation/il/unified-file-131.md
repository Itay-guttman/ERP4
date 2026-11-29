# Israel unified file (מבנה אחיד), instructions 1.31: field-level specification

Retrieval date for every source: **2026-11-29**. Sources are listed at the end with IDs [S1] to [S11].
This file is a paraphrase for building a byte-exact exporter. The ITA PDF [S1] is the legal source. Where the
ITA's newer simulator [S6] disagrees with [S1], both are shown.

Facts already verified elsewhere (IL-R6, IL-R7, IL-R8 in `evidence-matrix.md`, section 5 of
`specs/research/regulation-il-us.md`) are not repeated. This file adds the field-level detail.

Legend used in the tables:

| Column | Meaning                                                                                                                                                                                                                                         |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Req    | **M** = mandatory (ח). **C** = conditional, mandatory when the stated condition holds (חמ). **O** = mandatory if the software manages the field and the user entered a value (ח/ר) [S1 §2.3(ז)]. **-** = cancelled field (שדה מבוטל), length 0. |
| Type   | **X(n)** = alphanumeric. **9(n)** = numeric, digits only. **S(n,d)** = signed amount `X9(n)v9(d)`: 1 sign character + n integer digits + d decimal digits, no decimal point. **9(n)v9(d)** = unsigned numeric with d implied decimals.          |
| Len    | Field length in bytes (the file is single-byte, so bytes = characters).                                                                                                                                                                         |
| Pos    | Start and end column, 1-based, inclusive [S1]. Every position below was cross-checked against the record schema that the new ITA simulator publishes [S6]: all positions and lengths match.                                                     |

---

## 1. File set, packaging, encoding

### 1.1 Files

| Item           | Rule                                                                                                                                                                              | Source                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Files produced | Two: `INI.TXT` (one A000 header record plus one summary record per record type present in BKMVDATA) and `BKMVDATA.TXT` (one A100, data records, one Z900).                        | [S1 §2.1(א), §2.5]                        |
| Module name    | The export module is called "ממשק פתוח" / "OPEN FORMAT". It must be at most one step from the main menu (for example under Reports, Maintenance or Tools), or a separate program. | [S1 §2.1(א)-(ב)]                          |
| User input     | Target drive, business (if needed), and either a date range (multi-year software) or a tax year (single-year software).                                                           | [S1 §2.1(ג), §5.4]                        |
| Record order   | No sort order is required inside BKMVDATA, apart from A100 first and Z900 last.                                                                                                   | [S4 FAQ 0402], [S6 checks 966, 967, 3006] |
| INI line limit | The new simulator fails an INI file with more than 10 lines. A000 plus 6 summary lines = 7.                                                                                       | [S6 check 3003]                           |
| File extension | Both files must have the `.txt` extension.                                                                                                                                        | [S6 check 3000]                           |

### 1.2 Directory path

Under the root of the chosen drive [S1 §2.2]:

```
<drive>:\OPENFRMT\<first 8 digits of the VAT number, without the check digit>.<YY>\<MMDDhhmm>\
```

- `YY` = the last two digits of the **year of production** (not the audited tax year). The tax year appears only inside INI.TXT [S1 §2.2(ב)].
- `MMDDhhmm` = month, day, hour, minute of production [S1 §2.2(ג)].
- Example from the source: VAT number 002233445, produced 11 September 2008 at 10:25, gives `F:\OPENFRMT\00223344.08\09111025` [S1 §2.2].
- Two productions in the same minute: use the next minute for the second one [S1 §2.2].
- On Unix/Linux, create the files where possible and then move them to this path [S1 §2.2(ה)].
- INI field 1012 (path, X(50)) must hold this path. The simulator checks that the path matches the VAT number and date/time fields [S6 check 105], [S4 FAQ on field 1012].

### 1.3 Compression

- [S1 §2.2(ד), §2.5(ד)]: BKMVDATA.TXT is compressed into an archive named `BKMVDATA` with any common compression tool. The extension follows the tool (for example `BKMVDATA.zip`). INI.TXT is **not** compressed. INI field 1030 holds the name of the compression software.
- The new simulator takes `INI.TXT` and `BKMVDATA.TXT` as separate **uncompressed TXT** uploads (BKMVDATA up to 50 MB) [S6 upload screen].
- The API transmission addendum [S7] does not say whether the BKM file is sent compressed. Its sample names end in `.txt` (`FROMBKM_..._BKMVDATA.txt`). **[VERIFY]** whether the API expects the raw TXT or the archive. Working assumption: raw TXT for the API and the simulator; the ZIP on disk for the user, as [S1] requires.

### 1.4 Encoding and Hebrew direction

| Item                                     | Rule                                                                                                                                                                                                                                                                                                                      | Source                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Character set (Windows)                  | **ISO-8859-8-i**, "logical Hebrew" (עברית לוגית). INI field 1029 = `1`.                                                                                                                                                                                                                                                   | [S1 §2.4(ח)], [S1 field 1029] |
| Character set (DOS / IBM / AS400 / Unix) | CP-862. Field 1029 = `2`.                                                                                                                                                                                                                                                                                                 | [S1 §2.4(ח)], [S4 FAQ 1031]   |
| FAQ wording                              | The simulator FAQ (2007) says the encoding should be "ANSI", meaning the Windows Hebrew code page 1255.                                                                                                                                                                                                                   | [S4 FAQ 0422]                 |
| Text direction                           | **Logical order.** Store Hebrew in reading order, as typed. Do **not** reverse strings into visual order. ISO-8859-8-i is the logical-order form; plain ISO-8859-8 (without `-i`) implies visual order, which is wrong here.                                                                                              | [S1 §2.4(ח)]                  |
| Recommendation                           | Emit bytes that mean the same thing in both ISO-8859-8 and Windows-1255: ASCII 0x20-0x7E plus the Hebrew letters 0xE0-0xFA. Strip niqqud (0xC0-0xD2 in Windows-1255, not in ISO-8859-8) and map other characters (₪, curly quotes, en dash) to ASCII or `?`. Never write UTF-8: multi-byte characters break fixed widths. | Inference from [S1] and [S4]  |

### 1.5 Lines and records

| Item                 | Rule                                                                                                                                                           | Source                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| End of record        | Every record ends with CR (ASCII 13) + LF (ASCII 10). The record lengths in the tables **exclude** these two bytes.                                            | [S1 §2.4(ט)(2)]                  |
| Fixed width          | Every record type has a fixed length; optional fields must still be present.                                                                                   | [S1 §2.3(ז)]                     |
| Lengths              | A000 = 466, INI summary = 19, A100 = 95, B100 = 317, B110 = 376, C100 = 444, D110 = 339, D120 = 222, M100 = 298, Z900 = 110.                                   | [S1 §2.5(ה)]                     |
| Length check         | A wrong length for A000, A100, Z900, C100, D110, D120, B100, B110 or M100 is a critical error that stops checking.                                             | [S6 checks 950-958]              |
| Running number       | The second field of every BKMVDATA record is "record number in file": a running number 1, 2, 3, ... over the whole BKMVDATA file, A100 = 1. Gaps are an error. | [S1 §2.4(י)], [S6 check 126]     |
| First and last lines | INI line 1 must start with `A000`. BKMVDATA must start with A100 and end with Z900.                                                                            | [S6 checks 3004, 966, 967, 3006] |
| Record code          | Every line must start with a valid record code.                                                                                                                | [S6 check 511]                   |

### 1.6 Padding and empty values

| Field kind                                    | Rule                                                                                                                                                                                                                               | Source              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Numeric `9(n)`                                | Right-aligned, padded with leading zeros. Example: `9(4)` holding 5 = `0005`. Digits only.                                                                                                                                         | [S1 §2.3(ה), (ו)]   |
| Alphanumeric `X(n)`                           | Left-aligned, padded with trailing spaces.                                                                                                                                                                                         | [S1 §2.3(ה)]        |
| Empty numeric                                 | All zeros.                                                                                                                                                                                                                         | [S1 §2.3(ז)]        |
| Empty alphanumeric                            | All spaces, or all `!`.                                                                                                                                                                                                            | [S1 §2.3(ז)]        |
| Empty signed amount                           | `+` followed by zeros (for example `+00000000000000`).                                                                                                                                                                             | [S4 FAQ 0455, 0460] |
| Reserved "future data" fields                 | Spaces or `!`.                                                                                                                                                                                                                     | [S1 §2.4(ט)(1)]     |
| Cancelled fields                              | Length 0: they take no bytes. The next field starts at the same column.                                                                                                                                                            | [S1 field tables]   |
| Mandatory field not supported by the software | Legacy FAQ: write the agreed marker `~#9~` and pad the rest with spaces. **[VERIFY]** the exact marker (the PDF renders it right-to-left) and whether the new simulator still accepts it (check 103 flags empty mandatory fields). | [S4 FAQ 0450]       |

Recommendation: always use spaces, never `!`, for empty alphanumeric fields, so output is deterministic and byte-exact.

### 1.7 Numbers, signs, dates, times

| Item                 | Rule                                                                                                                                                   | Source                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| Implied decimals     | `v99` = 2 digits after an implied decimal point. Do not write the point.                                                                               | [S1 §2.3(ו)]                  |
| Signed amounts       | Leading sign character `+` or `-`, then zero-padded digits. For `X9(5)v99` (8 bytes): 1245.65 → `+0124565`; 1245 → `+0124500`; -12345.65 → `-1234565`. | [S1 §2.3(ו), examples]        |
| Zero                 | Written as positive: `+000...0`.                                                                                                                       | [S1 §2.4(יא)], [S4 FAQ 0460]  |
| Sign must be present | A signed field without `+` or `-` is a critical error that stops checking.                                                                             | [S6 check 119]                |
| Unsigned decimal     | `9(2)v99` for the VAT rate: 17% = `1700`, 18% = `1800`; the source example is `1550` = 15.50%.                                                         | [S1 field 1268]               |
| Dates                | Numeric, 8 digits, `YYYYMMDD`.                                                                                                                         | [S1 §2.4(ב)]                  |
| Times                | Numeric, 4 digits, `hhmm` (24 h).                                                                                                                      | [S1 §2.4(ג)], [S1 field 1206] |
| Future dates         | A future date is a critical error that stops checking. Field 1026 must not be in the future.                                                           | [S6 checks 9001, 102]         |

Sign rules by record type [S1 §2.4(יא)-(יג)], [S1 appendix 5, clarifications 1, 4, 5, 8]:

- **B100** (fields 1368, 1369): debits and credits are both written as **positive**. The side comes from field 1366 (1 = debit, 2 = credit). A negative amount reduces that side.
- **B110** field 1414 (opening balance): debit balance positive, credit balance **negative**, zero positive.
- **C100, D110**: values are always positive, **except** fields that reduce the document or line amount, which are negative. Document discount (1220) and line discount (1266) are negative. Withholding tax (1224) is positive.
- What a document means for the books and stock comes from its **document type**, not from its sign. A positive credit note (330) reduces income and returns stock.
- **M100**: a positive 1461 means stock in; a positive 1462 means stock out.

---

## 2. INI.TXT

### 2.1 A000: header record (one only), length 466 [S1 §3.1, pp. 10]

| No.  | Name (paraphrased)                             | Type  | Len | Pos     | Req | Values / notes                                                                                                                                                                  |
| ---- | ---------------------------------------------- | ----- | --- | ------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1000 | Record code                                    | X(4)  | 4   | 1-4     | M   | `A000`                                                                                                                                                                          |
| 1001 | Reserved for future use                        | X(5)  | 5   | 5-9     | M   | spaces                                                                                                                                                                          |
| 1002 | Total records in BKMVDATA                      | 9(15) | 15  | 10-24   | M   | Must equal Z900 field 1155 [S6 check 968]                                                                                                                                       |
| 1003 | VAT dealer number (עוסק מורשה) of the business | 9(9)  | 9   | 25-33   | M   | Check digit validated [S6 check 104]; must equal the VAT number in every record [S6 check 22]                                                                                   |
| 1004 | Primary ID (מזהה ראשי)                         | 9(15) | 15  | 34-48   | M   | Random 15 digits, new for every production; same value in 1103 and 1153 [S1 §2.4(א), clarification 2], [S6 checks 1200, 21]                                                     |
| 1005 | System constant                                | X(8)  | 8   | 49-56   | M   | `&OF1.31&` **[VERIFY]**: the PDF text layer shows `&&OF1.31` because of right-to-left rendering; the 8-character value is understood to be `&OF1.31&`. Wrong value = check 101. |
| 1006 | Software registration number                   | 9(8)  | 8   | 57-64   | M   | ITA registration certificate number; must be valid [S6 checks 23, 807]                                                                                                          |
| 1007 | Software name                                  | X(20) | 20  | 65-84   | M   | Must match the software registry [S6 check 800]                                                                                                                                 |
| 1008 | Software edition (מהדורה)                      | X(20) | 20  | 85-104  | M   | Must match the registry [S6 check 801]                                                                                                                                          |
| 1009 | Software maker's VAT number                    | 9(9)  | 9   | 105-113 | M   | Must match the registry [S6 check 802]                                                                                                                                          |
| 1010 | Software maker's name                          | X(20) | 20  | 114-133 | M   | Must match the registry [S6 check 803]                                                                                                                                          |
| 1011 | Software type                                  | 9(1)  | 1   | 134     | M   | 1 = single-year, 2 = multi-year [S6 check 506]                                                                                                                                  |
| 1012 | File save path                                 | X(50) | 50  | 135-184 | M   | See §1.2 [S6 check 105]                                                                                                                                                         |
| 1013 | Bookkeeping type                               | 9(1)  | 1   | 185     | M   | 0 = not relevant, 1 = single-entry, 2 = double-entry [S6 checks 109, 500, 804, 220]                                                                                             |
| 1014 | Required balancing level                       | 9(1)  | 1   | 186     | O   | 1 = transaction level, 2 = batch (מנה) level. Mandatory for double-entry [S6 checks 508, 217]                                                                                   |
| 1015 | Company registrar number (ח"פ)                 | 9(9)  | 9   | 187-195 | O   |                                                                                                                                                                                 |
| 1016 | Withholding file number (תיק ניכויים)          | 9(9)  | 9   | 196-204 | O   | Must start with 9 [S6 check 110]                                                                                                                                                |
| 1017 | Future data                                    | X(10) | 10  | 205-214 | M   | spaces                                                                                                                                                                          |
| 1018 | Business name                                  | X(50) | 50  | 215-264 | M   |                                                                                                                                                                                 |
| 1019 | Business address: street                       | X(50) | 50  | 265-314 | O   |                                                                                                                                                                                 |
| 1020 | Business address: house number                 | X(10) | 10  | 315-324 | O   |                                                                                                                                                                                 |
| 1021 | Business address: city                         | X(30) | 30  | 325-354 | O   |                                                                                                                                                                                 |
| 1022 | Business address: postal code                  | X(8)  | 8   | 355-362 | O   |                                                                                                                                                                                 |
| 1023 | Tax year                                       | 9(4)  | 4   | 363-366 | C   | Mandatory when 1011 = 1 [S6 checks 122, 200]                                                                                                                                    |
| 1024 | Data range: start / cut-off date               | 9(8)  | 8   | 367-374 | C   | Mandatory when 1011 = 2 [S6 check 201]                                                                                                                                          |
| 1025 | Data range: end / cut-off date                 | 9(8)  | 8   | 375-382 | C   | Mandatory when 1011 = 2                                                                                                                                                         |
| 1026 | Process start date                             | 9(8)  | 8   | 383-390 | M   | `YYYYMMDD`; not in the future [S6 check 102]                                                                                                                                    |
| 1027 | Process start time                             | 9(4)  | 4   | 391-394 | M   | `HHMM`                                                                                                                                                                          |
| 1028 | Language code                                  | 9(1)  | 1   | 395     | M   | 0 = Hebrew, 1 = Arabic, 2 = other                                                                                                                                               |
| 1029 | Character set                                  | 9(1)  | 1   | 396     | M   | 1 = ISO-8859-8-i, 2 = CP-862 [S6 check 503]                                                                                                                                     |
| 1030 | Compression software name                      | X(20) | 20  | 397-416 | M   | Name of the tool used to compress the files                                                                                                                                     |
| 1031 | Future data                                    | X(0)  | 0   | (417)   | -   | Cancelled                                                                                                                                                                       |
| 1032 | Leading currency                               | X(3)  | 3   | 417-419 | M   | Default `ILS`. ISO 4217 [S6 check 501]                                                                                                                                          |
| 1033 | Future data                                    | X(0)  | 0   | (420)   | -   | Cancelled                                                                                                                                                                       |
| 1034 | Branch information                             | 9(1)  | 1   | 420     | M   | 1 = the business has branches/divisions, 0 = none [S6 check 108], clarification 3                                                                                               |
| 1035 | Future data                                    | X(46) | 46  | 421-466 | M   | spaces                                                                                                                                                                          |

Notes: fields 1023, 1024 and 1025 are numeric; fill with zeros when not applicable (§1.6).

### 2.2 Summary records, length 19 [S1 §3.2, p. 11]

One per record type that appears in BKMVDATA (the type list in [S1 §2.5(ה)] is B100, B110, C100, D110, D120, M100).

| No.  | Name         | Type  | Len | Pos  | Req | Notes                                                         |
| ---- | ------------ | ----- | --- | ---- | --- | ------------------------------------------------------------- |
| 1050 | Record code  | X(4)  | 4   | 1-4  | M   | The code of the record type being counted, for example `C100` |
| 1051 | Record count | 9(15) | 15  | 5-19 | M   | Number of records of that type in BKMVDATA                    |

- The new simulator calls this record "A001 summary record" in its schema list [S6 system tables]. The value written in 1050 is still the counted type per [S1]. **[VERIFY]** whether the new simulator expects summary lines for A100 and Z900 too. [S1] does not list them; the simulator's count checks cover C100, D110, D120, B100, B110 and M100 only [S6 checks 960-965].
- A count that does not match the BKMVDATA content is an error [S6 checks 960-965].

---

## 3. BKMVDATA.TXT

Common start of every BKMVDATA record: record code (4), record number in file 9(9) at 5-13, VAT number 9(9) at 14-22. The two data-only exceptions are A100 and Z900, which carry the primary ID next.

### 3.1 A100: opening record, length 95 [S1 §4.1, p. 11]

| No.  | Name                       | Type  | Len | Pos   | Req | Notes                         |
| ---- | -------------------------- | ----- | --- | ----- | --- | ----------------------------- |
| 1100 | Record code                | X(4)  | 4   | 1-4   | M   | `A100`                        |
| 1101 | Record number in file      | 9(9)  | 9   | 5-13  | M   | Running number (= 1)          |
| 1102 | VAT number of the business | 9(9)  | 9   | 14-22 | M   |                               |
| 1103 | Primary ID                 | 9(15) | 15  | 23-37 | M   | = 1004 [S6 check 1200]        |
| 1104 | System constant            | X(8)  | 8   | 38-45 | M   | `&OF1.31&` [VERIFY, see 1005] |
| 1105 | Future data                | X(50) | 50  | 46-95 | M   | spaces                        |

### 3.2 Z900: closing record, length 110 [S1 §4.2, p. 11]

| No.  | Name                       | Type  | Len | Pos    | Req | Notes                                                              |
| ---- | -------------------------- | ----- | --- | ------ | --- | ------------------------------------------------------------------ |
| 1150 | Record code                | X(4)  | 4   | 1-4    | M   | `Z900`                                                             |
| 1151 | Record number in file      | 9(9)  | 9   | 5-13   | M   | Running number (= last)                                            |
| 1152 | VAT number of the business | 9(9)  | 9   | 14-22  | M   |                                                                    |
| 1153 | Primary ID                 | 9(15) | 15  | 23-37  | M   | = 1004 and 1103 [S6 check 21]                                      |
| 1154 | System constant            | X(8)  | 8   | 38-45  | M   | `&OF1.31&` [VERIFY]                                                |
| 1155 | Total records in file      | 9(15) | 15  | 46-60  | M   | All records **including** A100 and Z900; = INI 1002 [S6 check 968] |
| 1156 | Future data                | X(50) | 50  | 61-110 | M   | spaces                                                             |

### 3.3 C100: document header, length 444 [S1 §4.3, p. 12]

| No.  | Name                                           | Type    | Len | Pos     | Req | Notes                                                                                                                                                      |
| ---- | ---------------------------------------------- | ------- | --- | ------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1200 | Record code                                    | X(4)    | 4   | 1-4     | M   | `C100`                                                                                                                                                     |
| 1201 | Record number in file                          | 9(9)    | 9   | 5-13    | M   |                                                                                                                                                            |
| 1202 | VAT number of the business                     | 9(9)    | 9   | 14-22   | M   |                                                                                                                                                            |
| 1203 | Document type                                  | 9(3)    | 3   | 23-25   | M   | Appendix 1 (§4.1) [S6 check 504]                                                                                                                           |
| 1204 | Document number                                | X(20)   | 20  | 26-45   | M   | See §3.10 [S6 checks 121, 44]                                                                                                                              |
| 1205 | Document production date                       | 9(8)    | 8   | 46-53   | M   | Set by the system, not editable (clarification 12) [S6 check 123]                                                                                          |
| 1206 | Document production time                       | 9(4)    | 4   | 54-57   | O   | `HHMM`, 24 h                                                                                                                                               |
| 1207 | Customer / supplier name                       | X(50)   | 50  | 58-107  | C   | Mandatory for document types 100-710. Sales documents: customer; purchase documents: supplier [S6 check 219]. Bank deposit (420): the bank's name [S4 FAQ] |
| 1208 | Customer / supplier address: street            | X(50)   | 50  | 108-157 | O   | If the software keeps one address string, write it all here [S4 FAQ 1208]                                                                                  |
| 1209 | Customer / supplier address: house number      | X(10)   | 10  | 158-167 | O   |                                                                                                                                                            |
| 1210 | Customer / supplier address: city              | X(30)   | 30  | 168-197 | O   |                                                                                                                                                            |
| 1211 | Customer / supplier address: postal code       | X(8)    | 8   | 198-205 | O   |                                                                                                                                                            |
| 1212 | Customer / supplier address: country           | X(30)   | 30  | 206-235 | O   |                                                                                                                                                            |
| 1213 | Customer / supplier country code               | X(2)    | 2   | 236-237 | O   | ISO 3166-1 alpha-2 (appendix 3) [S6 checks 41, 507]                                                                                                        |
| 1214 | Customer / supplier phone                      | X(15)   | 15  | 238-252 | O   |                                                                                                                                                            |
| 1215 | Customer / supplier VAT number                 | 9(9)    | 9   | 253-261 | O   |                                                                                                                                                            |
| 1216 | Value date                                     | 9(8)    | 8   | 262-269 | O   | For example the due date in a receipt, the goods collection date in a delivery note (clarification 12)                                                     |
| 1217 | Final document amount in foreign currency      | S(12,2) | 15  | 270-284 | O   | Export invoices only                                                                                                                                       |
| 1218 | Foreign currency code                          | X(3)    | 3   | 285-287 | O   | Export invoices only; ISO 4217 (appendix 2) [S6 checks 40, 501]                                                                                            |
| 1219 | Document amount before document discount       | S(12,2) | 15  | 288-302 | O   |                                                                                                                                                            |
| 1220 | Document discount                              | S(12,2) | 15  | 303-317 | O   | Negative (clarification 5)                                                                                                                                 |
| 1221 | Document amount after discounts, excluding VAT | S(12,2) | 15  | 318-332 | O   | = 1219 + 1220 [S6 checks 30, 1800]                                                                                                                         |
| 1222 | VAT amount                                     | S(12,2) | 15  | 333-347 | O   |                                                                                                                                                            |
| 1223 | Document amount including VAT                  | S(12,2) | 15  | 348-362 | O   | = 1221 + 1222 (see gotcha G9). In a receipt: the amount **before** withholding                                                                             |
| 1224 | Withholding tax amount                         | S(9,2)  | 12  | 363-374 | O   | Receipts only, if withheld. Positive (clarification 4)                                                                                                     |
| 1225 | Customer key at seller / supplier key at buyer | X(15)   | 15  | 375-389 | C   | Mandatory for types 100-710. Must exist as B110 field 1403 [S6 check 302]. Bank deposit: the bank account's key [S4 FAQ]                                   |
| 1226 | Matching field                                 | X(10)   | 10  | 390-399 | O   |                                                                                                                                                            |
| 1227 | Future data                                    | X(0)    | 0   | (400)   | -   | Cancelled                                                                                                                                                  |
| 1228 | Cancelled document                             | X(1)    | 1   | 400     | O   | `1` = cancelled. A cancelled document is still exported [S4 FAQ 0705]                                                                                      |
| 1229 | Future data                                    | X(0)    | 0   | (401)   | -   | Cancelled                                                                                                                                                  |
| 1230 | Document date                                  | 9(8)    | 8   | 401-408 | M   | The date printed on the document (clarification 12)                                                                                                        |
| 1231 | Branch / division ID                           | X(7)    | 7   | 409-415 | C   | Mandatory when 1034 = 1 (clarification 3) [S6 check 214]                                                                                                   |
| 1232 | Future data                                    | X(0)    | 0   | (416)   | -   | Cancelled                                                                                                                                                  |
| 1233 | Operator (user name)                           | X(9)    | 9   | 416-424 | O   |                                                                                                                                                            |
| 1234 | Link to lines                                  | 9(7)    | 7   | 425-431 | O   | Internal number linking header and lines (clarification 11). Must be unique per C100 [S6 checks 36, 37]                                                    |
| 1235 | Future data                                    | X(13)   | 13  | 432-444 | M   | spaces                                                                                                                                                     |

Withholding example [S1 clarification 4]: a customer owes 1,250 and pays after withholding 250. Fields 1219, 1221 and 1223 = 1,000; 1224 = 250; 1220 and 1222 = 0. The FAQ adds that the D120 lines describe only the payments received; withholding gets no D120 line [S4 FAQ 1219].

### 3.4 D110: document lines, length 339 [S1 §4.4, p. 13]

| No.  | Name                               | Type    | Len | Pos     | Req | Notes                                                                                                                                        |
| ---- | ---------------------------------- | ------- | --- | ------- | --- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1250 | Record code                        | X(4)    | 4   | 1-4     | M   | `D110`                                                                                                                                       |
| 1251 | Record number in file              | 9(9)    | 9   | 5-13    | M   |                                                                                                                                              |
| 1252 | VAT number of the business         | 9(9)    | 9   | 14-22   | M   |                                                                                                                                              |
| 1253 | Document type                      | 9(3)    | 3   | 23-25   | M   | Appendix 1; with 1254, must match a C100 (1203, 1204) [S6 check 300]                                                                         |
| 1254 | Document number                    | X(20)   | 20  | 26-45   | M   | Same format as 1204                                                                                                                          |
| 1255 | Line number in document            | 9(4)    | 4   | 46-49   | M   |                                                                                                                                              |
| 1256 | Base document type                 | 9(3)    | 3   | 50-52   | O   | Mandatory when the document is based on another one (for example an invoice closing a delivery note) (clarification 6) [S6 checks 215, 1718] |
| 1257 | Base document number               | X(20)   | 20  | 53-72   | O   | Same condition as 1256                                                                                                                       |
| 1258 | Transaction type                   | 9(1)    | 1   | 73      | O   | 1 = service, 2 = sale, 3 = service and sale [S6 check 512]                                                                                   |
| 1259 | Internal item code (מק"ט פנימי)    | X(20)   | 20  | 74-93   | O   | If filled, must exist as M100 field 1455 [S6 checks 301, 35]                                                                                 |
| 1260 | Description of goods or service    | X(30)   | 30  | 94-123  | M   |                                                                                                                                              |
| 1261 | Manufacturer name                  | X(50)   | 50  | 124-173 | O   | For goods listed in appendix C of instruction 36 of the bookkeeping instructions                                                             |
| 1262 | Manufacturer serial number         | X(30)   | 30  | 174-203 | O   | Same condition as 1261                                                                                                                       |
| 1263 | Unit of measure description        | X(20)   | 20  | 204-223 | O   | A real unit (litre, gram, work hour) or the word "יחידה" (unit). A sale line without it fails [S6 check 209]                                 |
| 1264 | Quantity                           | S(12,4) | 17  | 224-240 | M   | 4 implied decimals                                                                                                                           |
| 1265 | Unit price excluding VAT           | S(12,2) | 15  | 241-255 | O   | In NIS. Must not be negative [S6 check 513]                                                                                                  |
| 1266 | Line discount                      | S(12,2) | 15  | 256-270 | O   | In NIS. Negative (clarification 5)                                                                                                           |
| 1267 | Line total                         | S(12,2) | 15  | 271-285 | O   | Quantity × unit price, less the line discount [S6 check 1802]                                                                                |
| 1268 | VAT rate on the line               | 9(2)v99 | 4   | 286-289 | M   | Percentage, for example `1800`                                                                                                               |
| 1269 | Future data                        | X(0)    | 0   | (290)   | -   | Cancelled                                                                                                                                    |
| 1270 | Branch / division ID               | X(7)    | 7   | 290-296 | C   | Mandatory when 1034 = 1                                                                                                                      |
| 1271 | Future data                        | X(0)    | 0   | (297)   | -   | Cancelled                                                                                                                                    |
| 1272 | Document date                      | 9(8)    | 8   | 297-304 | M   |                                                                                                                                              |
| 1273 | Link to header                     | 9(7)    | 7   | 305-311 | O   | = C100 field 1234 (clarification 11)                                                                                                         |
| 1274 | Base document branch / division ID | X(7)    | 7   | 312-318 | C   | Mandatory when 1034 = 1 (clarifications 3 and 6)                                                                                             |
| 1275 | Future data                        | X(21)   | 21  | 319-339 | M   | spaces                                                                                                                                       |

### 3.5 D120: receipt / deposit lines, length 222 [S1 §4.5, p. 14]

| No.  | Name                                       | Type    | Len | Pos     | Req | Notes                                                                    |
| ---- | ------------------------------------------ | ------- | --- | ------- | --- | ------------------------------------------------------------------------ |
| 1300 | Record code                                | X(4)    | 4   | 1-4     | M   | `D120`                                                                   |
| 1301 | Record number in file                      | 9(9)    | 9   | 5-13    | M   |                                                                          |
| 1302 | VAT number of the business                 | 9(9)    | 9   | 14-22   | M   |                                                                          |
| 1303 | Document type                              | 9(3)    | 3   | 23-25   | M   | Appendix 1, clarification 1; with 1304 must match a C100 [S6 check 1312] |
| 1304 | Document number                            | X(20)   | 20  | 26-45   | M   |                                                                          |
| 1305 | Line number in document                    | 9(4)    | 4   | 46-49   | M   |                                                                          |
| 1306 | Payment method                             | 9(1)    | 1   | 50      | M   | See §4.2 [S6 check 509]                                                  |
| 1307 | Bank number                                | 9(10)   | 10  | 51-60   | C   | Cheques only [S6 check 202]                                              |
| 1308 | Branch number                              | 9(10)   | 10  | 61-70   | C   | Cheques only                                                             |
| 1309 | Account number                             | 9(15)   | 15  | 71-85   | C   | Cheques only. Strip non-digits: `12558\99` → `1255899` [S4 FAQ]          |
| 1310 | Cheque number                              | 9(10)   | 10  | 86-95   | C   | Cheques only                                                             |
| 1311 | Cheque due date / credit card payment date | 9(8)    | 8   | 96-103  | O   | `YYYYMMDD`; cheque or credit card only                                   |
| 1312 | Line amount                                | S(12,2) | 15  | 104-118 | M   |                                                                          |
| 1313 | Clearing company code                      | 9(1)    | 1   | 119     | O   | See §4.3. Mandatory for credit card payments [S6 checks 210, 510]        |
| 1314 | Card name                                  | X(20)   | 20  | 120-139 | O   |                                                                          |
| 1315 | Credit transaction type                    | 9(1)    | 1   | 140     | O   | See §4.4. Mandatory when 1306 = 3 [S6 checks 218, 505]                   |
| 1316 | First payment amount                       | X(0)    | 0   | (141)   | -   | Cancelled                                                                |
| 1317 | Number of payments                         | X(0)    | 0   | (141)   | -   | Cancelled                                                                |
| 1318 | Each further payment amount                | X(0)    | 0   | (141)   | -   | Cancelled                                                                |
| 1319 | Future data                                | X(0)    | 0   | (141)   | -   | Cancelled                                                                |
| 1320 | Branch / division ID                       | X(7)    | 7   | 141-147 | C   | Mandatory when 1034 = 1                                                  |
| 1321 | Future data                                | X(0)    | 0   | (148)   | -   | Cancelled                                                                |
| 1322 | Document date                              | 9(8)    | 8   | 148-155 | M   |                                                                          |
| 1323 | Link to header                             | 9(7)    | 7   | 156-162 | O   | = C100 field 1234                                                        |
| 1324 | Future data                                | X(60)   | 60  | 163-222 | M   | spaces                                                                   |

Example from [S1 §4.5]: a receipt for 5,000 paid with 5 monthly cheques of 1,000 = one C100 plus five D120 lines. A credit card paid in 3 instalments of 1,000 = one C100 plus three D120 lines. If the software cannot record several lines for a card, send one line for the total.

Returned cheque [S4 FAQ 1303]: create a cash-out document (410) with the same number as the receipt whose line was reversed, with a header and lines, in positive values.

### 3.6 B100: journal entry lines, length 317 [S1 §4.6, p. 15]

| No.  | Name                       | Type    | Len | Pos     | Req | Notes                                                                                                                    |
| ---- | -------------------------- | ------- | --- | ------- | --- | ------------------------------------------------------------------------------------------------------------------------ |
| 1350 | Record code                | X(4)    | 4   | 1-4     | M   | `B100`                                                                                                                   |
| 1351 | Record number in file      | 9(9)    | 9   | 5-13    | M   |                                                                                                                          |
| 1352 | VAT number of the business | 9(9)    | 9   | 14-22   | M   |                                                                                                                          |
| 1353 | Transaction (entry) number | 9(10)   | 10  | 23-32   | M   | The source field that groups all lines of one journal entry (clarification 7)                                            |
| 1354 | Line number in transaction | 9(5)    | 5   | 33-37   | M   | 1, 2, 3 ... within the entry                                                                                             |
| 1355 | Batch (מנה)                | 9(8)    | 8   | 38-45   | O   |                                                                                                                          |
| 1356 | Transaction type           | X(15)   | 15  | 46-60   | O   |                                                                                                                          |
| 1357 | Reference (אסמכתא)         | X(20)   | 20  | 61-80   | O   | Document number format as in §3.10                                                                                       |
| 1358 | Reference document type    | 9(3)    | 3   | 81-83   | O   | Appendix 1. Mandatory when the reference comes from a built-in software process and 1357 is filled [S6 checks 216, 1719] |
| 1359 | Reference 2                | X(20)   | 20  | 84-103  | O   |                                                                                                                          |
| 1360 | Reference 2 document type  | 9(3)    | 3   | 104-106 | O   | As 1358                                                                                                                  |
| 1361 | Details                    | X(50)   | 50  | 107-156 | O   |                                                                                                                          |
| 1362 | Date                       | 9(8)    | 8   | 157-164 | M   | The date shown on the entry (clarification 12)                                                                           |
| 1363 | Value date                 | 9(8)    | 8   | 165-172 | M   | The date the entry goes into the books [S6 checks 124, 1202]                                                             |
| 1364 | Account                    | X(15)   | 15  | 173-187 | M   | Must exist as B110 field 1403 [S6 check 303]                                                                             |
| 1365 | Counter account            | X(15)   | 15  | 188-202 | O   | Single-entry only, if it exists. Must exist in B110 [S6 check 351]                                                       |
| 1366 | Debit / credit sign        | 9(1)    | 1   | 203     | M   | 1 = debit / expense, 2 = credit / income                                                                                 |
| 1367 | Foreign currency code      | X(3)    | 3   | 204-206 | O   | ISO 4217; refers to 1369 [S6 checks 40, 501]                                                                             |
| 1368 | Amount (leading currency)  | S(12,2) | 15  | 207-221 | M   | Positive on both sides; see §1.7                                                                                         |
| 1369 | Foreign currency amount    | S(12,2) | 15  | 222-236 | O   |                                                                                                                          |
| 1370 | Quantity field             | S(9,2)  | 12  | 237-248 | O   | For example share quantity or a cost code                                                                                |
| 1371 | Matching field 1           | X(10)   | 10  | 249-258 | O   | Matching lines within one account                                                                                        |
| 1372 | Matching field 2           | X(10)   | 10  | 259-268 | O   | Matching to another account or external statement (for example bank)                                                     |
| 1373 | Future data                | X(0)    | 0   | (269)   | -   | Cancelled                                                                                                                |
| 1374 | Branch / division ID       | X(7)    | 7   | 269-275 | C   | Mandatory when 1034 = 1                                                                                                  |
| 1375 | Entry date                 | 9(8)    | 8   | 276-283 | M   | System date when the entry was recorded, not editable [S6 checks 125, 1203]                                              |
| 1376 | Operator (user name)       | X(9)    | 9   | 284-292 | O   |                                                                                                                          |
| 1377 | Future data                | X(25)   | 25  | 293-317 | M   | spaces                                                                                                                   |

Example [S1 §4.6]: debit customer 117, credit VAT 17, credit income 100 = three B100 lines with the same 1353 and 1354 = 1, 2, 3. In single-entry books, VAT and withholding are split out the same way.

Instalments example [S1 clarification 12]: a 12,000 sale in 6 instalments of 2,000 on 20/11/08: six debit-cash lines with date and entry date 20/11/08 and value dates 20/11/08, 20/12/08, ... 20/4/09, plus one credit-customer line of 12,000.

### 3.7 B110: accounts, length 376 [S1 §4.7, p. 16]

| No.  | Name                                             | Type    | Len | Pos     | Req | Notes                                                                                                          |
| ---- | ------------------------------------------------ | ------- | --- | ------- | --- | -------------------------------------------------------------------------------------------------------------- |
| 1400 | Record code                                      | X(4)    | 4   | 1-4     | M   | `B110`                                                                                                         |
| 1401 | Record number in file                            | 9(9)    | 9   | 5-13    | M   |                                                                                                                |
| 1402 | VAT number of the business                       | 9(9)    | 9   | 14-22   | M   |                                                                                                                |
| 1403 | Account key                                      | X(15)   | 15  | 23-37   | M   | Unique [S6 check 340]                                                                                          |
| 1404 | Account name                                     | X(50)   | 50  | 38-87   | M   |                                                                                                                |
| 1405 | Trial balance code                               | X(15)   | 15  | 88-102  | M   |                                                                                                                |
| 1406 | Trial balance code description                   | X(30)   | 30  | 103-132 | M   |                                                                                                                |
| 1407 | Customer / supplier address: street              | X(50)   | 50  | 133-182 | O   | Customer or supplier accounts                                                                                  |
| 1408 | Customer / supplier address: house number        | X(10)   | 10  | 183-192 | O   |                                                                                                                |
| 1409 | Customer / supplier address: city                | X(30)   | 30  | 193-222 | O   |                                                                                                                |
| 1410 | Customer / supplier address: postal code         | X(8)    | 8   | 223-230 | O   |                                                                                                                |
| 1411 | Customer / supplier address: country             | X(30)   | 30  | 231-260 | O   |                                                                                                                |
| 1412 | Country code                                     | X(2)    | 2   | 261-262 | O   | ISO 3166-1 [S6 checks 41, 507]                                                                                 |
| 1413 | Parent (summary) account                         | X(15)   | 15  | 263-277 | O   |                                                                                                                |
| 1414 | Opening balance at start of period               | S(12,2) | 15  | 278-292 | M   | Computed at the cut-off date. `+` debit balance, `-` credit balance                                            |
| 1415 | Total debits                                     | S(12,2) | 15  | 293-307 | M   | Excluding opening balance. Must equal the sum of B100 debit lines for the account [S6 checks 1413, 1722]       |
| 1416 | Total credits                                    | S(12,2) | 15  | 308-322 | M   | Excluding opening balance. Must equal the sum of B100 credit lines [S6 checks 1415, 1723]                      |
| 1417 | Accounting classification code (form 6111)       | 9(4)    | 4   | 323-326 | O   | Mandatory when the taxpayer must report form 6111 [S6 checks 127, 226]                                         |
| 1418 | Future data                                      | X(0)    | 0   | (327)   | -   | Cancelled                                                                                                      |
| 1419 | Supplier / customer VAT number                   | 9(9)    | 9   | 327-335 | C   | Mandatory in double-entry books (1013 = 2) [S6 check 213: required in double-entry for classification code 92] |
| 1420 | Future data                                      | X(0)    | 0   | (336)   | -   | Cancelled                                                                                                      |
| 1421 | Branch / division ID                             | X(7)    | 7   | 336-342 | C   | Mandatory when 1034 = 1                                                                                        |
| 1422 | Opening balance in foreign currency              | S(12,2) | 15  | 343-357 | O   |                                                                                                                |
| 1423 | Currency of the foreign-currency opening balance | X(3)    | 3   | 358-360 | O   | ISO 4217; refers to 1422                                                                                       |
| 1424 | Future data                                      | X(16)   | 16  | 361-376 | M   | spaces                                                                                                         |

### 3.8 M100: stock items, length 298 [S1 §4.8, p. 17]

| No.  | Name                                                | Type    | Len | Pos     | Req | Notes                                   |
| ---- | --------------------------------------------------- | ------- | --- | ------- | --- | --------------------------------------- |
| 1450 | Record code                                         | X(4)    | 4   | 1-4     | M   | `M100`                                  |
| 1451 | Record number in file                               | 9(9)    | 9   | 5-13    | M   |                                         |
| 1452 | VAT number of the business                          | 9(9)    | 9   | 14-22   | M   |                                         |
| 1453 | Universal item code                                 | X(20)   | 20  | 23-42   | O   |                                         |
| 1454 | Supplier / manufacturer item code                   | X(20)   | 20  | 43-62   | O   | In purchase documents                   |
| 1455 | Internal item code                                  | X(20)   | 20  | 63-82   | M   | Unique [S6 check 330]                   |
| 1456 | Item name                                           | X(50)   | 50  | 83-132  | M   |                                         |
| 1457 | Sort code                                           | X(10)   | 10  | 133-142 | O   |                                         |
| 1458 | Sort code description                               | X(30)   | 30  | 143-172 | O   |                                         |
| 1459 | Unit of measure description                         | X(20)   | 20  | 173-192 | M   | A real unit, or "יחידה"                 |
| 1460 | Opening balance of the item                         | S(9,2)  | 12  | 193-204 | M   | Across all warehouses                   |
| 1461 | Total stock in                                      | S(9,2)  | 12  | 205-216 | M   | In the range, excluding opening balance |
| 1462 | Total stock out                                     | S(9,2)  | 12  | 217-228 | M   | In the range, excluding opening balance |
| 1463 | End-of-period cost price, outside bonded warehouses | 9(8)v99 | 10  | 229-238 | O   | NIS, unsigned (clarification 9)         |
| 1464 | End-of-period cost price, in bonded warehouses      | 9(8)v99 | 10  | 239-248 | O   | NIS, unsigned (clarification 10)        |
| 1465 | Future data                                         | X(50)   | 50  | 249-298 | M   | spaces                                  |

Example [S1 §4.8]: opening 5; purchases 100 and 80; sale 120; a return note (210) of 15 → 1460 = 5, 1461 = 195, 1462 = 120. The source example therefore counts the returned 15 as stock in (100 + 80 + 15).

### 3.9 Date fields: which date goes where [S1 clarification 12]

| Record | Field                | Meaning                                                                                                                   |
| ------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| C100   | 1205 production date | Set by the system, not editable                                                                                           |
| C100   | 1216 value date      | Bookkeeper's choice: due date in a receipt, collection date in a delivery note                                            |
| C100   | 1230 document date   | Date printed on the document. Example: an invoice produced on 5/6/07 but dated 31/5/07 → 1205 = 20070605, 1230 = 20070531 |
| B100   | 1362 date            | Date written on the journal entry                                                                                         |
| B100   | 1363 value date      | Date the entry enters the books                                                                                           |
| B100   | 1375 entry date      | System date of recording, not editable                                                                                    |

Range cut-off for multi-year software [S1 §2.1, clarification 12]: documents by **document date**; journal entries by **value date and/or entry date** (an entry is included if either is in range). Single-year software: no cut-off, the whole tax year.

### 3.10 Document number format [S1 §2.4(ד)]

- Numeric-only numbers: as is (`1234`) or with leading zeros (`00000000000000001234`).
- Series letters: up to 5 characters, left-justified: `AA123` or `AA000000000000000123`.
- Keep the same format in every field that refers to the number: C100 1204; D110 1254 and 1257; D120 1304; B100 1357 and 1359. ([S1] names "D110 fields 1304, 1257", an evident typo for 1254, 1257.)
- The new simulator's check 121 reads the field as "first 5 positions may be alphanumeric (series), next 15 must be numeric" [S6]. **Recommendation:** always write the zero-padded 20-character form (series left, then zeros, then digits). It satisfies both [S1] and check 121. Left-aligned short forms like `1234` + spaces risk failing check 121.

---

## 4. Code tables

### 4.1 Document types, appendix 1 [S1 §5.1, p. 18]

Use only these values; a new value needs a reasoned request to the ITA's computerized audit department [S1 §2.4(ה)].

| Code | Document (Hebrew)      | English                                             |
| ---- | ---------------------- | --------------------------------------------------- |
| 100  | הזמנה                  | Order                                               |
| 200  | תעודת משלוח            | Delivery note                                       |
| 205  | תעודת משלוח סוכן       | Agent delivery note                                 |
| 210  | תעודת החזרה            | Return note                                         |
| 300  | חשבונית / חשבונית עסקה | Invoice / transaction invoice                       |
| 305  | חשבונית מס             | Tax invoice                                         |
| 310  | חשבונית ריכוז          | Consolidated invoice                                |
| 320  | חשבונית מס / קבלה      | Tax invoice / receipt                               |
| 330  | חשבונית מס זיכוי       | Credit tax invoice                                  |
| 340  | חשבונית שריון          | Reservation invoice                                 |
| 345  | חשבונית סוכן           | Agent invoice                                       |
| 400  | קבלה                   | Receipt                                             |
| 405  | קבלה על תרומות         | Donation receipt                                    |
| 410  | יציאה מקופה            | Cash out                                            |
| 420  | הפקדת בנק              | Bank deposit                                        |
| 500  | הזמנת רכש              | Purchase order                                      |
| 600  | תעודת משלוח רכש        | Purchase delivery note                              |
| 610  | החזרת רכש              | Purchase return                                     |
| 700  | חשבונית מס רכש         | Purchase tax invoice                                |
| 710  | זיכוי רכש              | Purchase credit                                     |
| 800  | יתרת פתיחה             | Opening balance (stock)                             |
| 810  | כניסה כללית למלאי      | General stock in (not based on a supplier document) |
| 820  | יציאה כללית מהמלאי     | General stock out (for example theft)               |
| 830  | העברה בין מחסנים       | Transfer between warehouses                         |
| 840  | עדכון בעקבות ספירה     | Stock-count adjustment                              |
| 900  | דוח ייצור - כניסה      | Production report: in                               |
| 910  | דוח ייצור - יציאה      | Production report: out                              |

Notes [S1 §5.1]: when a document's value is negative, its effect is reversed; warehouses are not distinguished.

- **406 קבלה על פקדון (deposit receipt)**: appears in the ITA's own sample "section 2.6" output on the registration page [S5], but **not** in the 1.31 appendix. **[VERIFY]** with the new simulator's document-type check (504) before using it.
- Codes 306, 331, 332 and 348 belong to the Israel Invoices API, not to the unified file. Do not export them.
- Receipts for the simulator's sums check are 400, 405, 410, 420 [S6 guidance].
- Self-invoice (חשבונית עצמית): export as a normal tax invoice 305 [S4 FAQ 0702]. A professional's payment demand (חשבון עסקה) is not a bookkeeping document and is not exported as a document; any customer charge it creates goes out as B100 [S4 FAQ 0700].

### 4.2 Payment method, D120 field 1306 [S1 §4.5]

| Code | Meaning                      |
| ---- | ---------------------------- |
| 1    | Cash                         |
| 2    | Cheque                       |
| 3    | Credit card                  |
| 4    | Bank transfer                |
| 5    | Gift vouchers (תווי קניה)    |
| 6    | Exchange slip (תלוש החלפה)   |
| 7    | Promissory note / bill (שטר) |
| 8    | Standing order (הוראת קבע)   |
| 9    | Other                        |

### 4.3 Clearing company, D120 field 1313 [S1 §4.5]

| Code | Company          |
| ---- | ---------------- |
| 1    | Isracard         |
| 2    | Cal              |
| 3    | Diners           |
| 4    | American Express |
| 6    | Leumi Card       |

There is no code 5 in the source. Modern brands (Max = former Leumi Card) are not in the 2009 table **[VERIFY]** the mapping.

### 4.4 Credit transaction type, D120 field 1315 [S1 §4.5]

| Code | Meaning               |
| ---- | --------------------- |
| 1    | Regular               |
| 2    | Instalments (תשלומים) |
| 3    | Credit (קרדיט)        |
| 4    | Deferred charge       |
| 5    | Other                 |

### 4.5 Other code lists

| Field                             | Values                                | Source    |
| --------------------------------- | ------------------------------------- | --------- |
| 1011 software type                | 1 single-year, 2 multi-year           | [S1]      |
| 1013 bookkeeping type             | 0 n/a, 1 single-entry, 2 double-entry | [S1]      |
| 1014 balancing level              | 1 transaction, 2 batch                | [S1]      |
| 1028 language                     | 0 Hebrew, 1 Arabic, 2 other           | [S1]      |
| 1029 character set                | 1 ISO-8859-8-i, 2 CP-862              | [S1]      |
| 1034 branches                     | 0 none, 1 has branches                | [S1]      |
| 1228 cancelled                    | `1` = cancelled, otherwise space      | [S1]      |
| 1258 transaction type             | 1 service, 2 sale, 3 both             | [S1]      |
| 1366 sign                         | 1 debit/expense, 2 credit/income      | [S1]      |
| Currency (1032, 1218, 1367, 1423) | ISO 4217 (appendix 2)                 | [S1 §5.2] |
| Country (1213, 1412)              | ISO 3166-1 alpha-2 (appendix 3)       | [S1 §5.3] |

Appendices 2 and 3 are not printed in the PDF: they are links to external Excel and XML files, which I did not retrieve. The new simulator publishes both tables in JSON and XML under "System tables" [S6]; take the exact allowed list from there.

---

## 5. Validation rules

### 5.1 What the "Regex" and "RC" files really are (correction)

The ITA index [S2] lists `IncomeTax_software-houses-150726-1.pdf` ("Regex file") and `...150726-2.pdf` ("RC return-codes file") as generic items, next to the annual-report annex APIs. Their content shows they are **not** unified-file validators:

- The Regex file [S8] defines JSON field patterns (Hebrew/English text, UUID, decimal, TIN, phone), JSON types (INT, LONG, `YYYY-MM-DDT00:00:00Z` date-time), null handling and a round-half-up rule (digit X+1: 0-4 down, 5-9 up). These apply to JSON APIs.
- The RC file [S9] (version 1.2) defines the JSON error envelope (`exception`, `errorId`, `supportMessage`, `statusCode`, `errorCode`, `response[]` with `propertyName`, `errorMessage`, `errorCode`, `attemptedValue`) and codes 200-231 (field validation) and 10002-20895 (annual-report annex business errors such as tax year, representative, vehicle, withholding file).
- Neither mentions INI, BKMVDATA or any 1xxx field. The unified-file transmission API [S7] has its own simple error format (`success`, `data`, `error.errorCode`, `error.message`).

So the earlier note in `regulation-il-us.md` §5 that these are unified-file validation files should be corrected. The real unified-file check list is the new simulator's table in §5.2.

### 5.2 New simulator check list (153 checks) [S6]

The new simulator (launched 25.11.2026, [S3]) publishes its full check table ("בדיקות לקובץ במבנה אחיד", downloadable as JSON/XML under System tables). Each check has a code, a critical flag and a stop-on-failure flag. "Crit" = 1 means critical. "Stop" = checking stops at the first failure. Percentage checks ("high percentage of ...") are non-critical aggregates; the ITA does not publish the thresholds **[VERIFY]**.

**File and structure**

| Code        | Check                                                                        | Crit | Stop |
| ----------- | ---------------------------------------------------------------------------- | ---- | ---- |
| 3000        | INI and BKM must have the `.txt` extension                                   | 1    |      |
| 3001 / 3002 | INI / BKMVDATA file empty                                                    | 1    |      |
| 3003        | INI has more than 10 lines                                                   | 1    |      |
| 3004        | INI line 1 does not start with A000                                          | 1    |      |
| 3006        | BKMVDATA last line does not start with Z900                                  | 1    |      |
| 966 / 967   | A100 / Z900 missing or not in place                                          | 1    |      |
| 511         | A line does not start with a record code                                     | 1    |      |
| 950-958     | Wrong record length for A000, A100, Z900, C100, D110, D120, B100, B110, M100 | 1    | yes  |
| 126         | No continuity in "record number in file"                                     | 1    |      |
| 968         | 1002 ≠ 1155                                                                  | 1    |      |
| 960-965     | INI summary count ≠ actual count for C100, D110, D120, B100, B110, M100      | 1    |      |
| 1001-1005   | No C100 / no D110 and D120 / no M100 / no B110 records                       | 1    |      |
| 10-13       | No document / document-line / stock / account records (aggregate)            | 1    |      |
| 805         | Accounting module declared but no B100 records                               | 1    |      |
| 705         | B100 records exist but no accounting module declared                         | 1    |      |

**Header, IDs and registration**

| Code               | Check                                                                        | Crit  | Stop |
| ------------------ | ---------------------------------------------------------------------------- | ----- | ---- |
| 101                | 1005 is not the valid version constant                                       | 1     |      |
| 1200               | 1004 ≠ 1103                                                                  | 1     |      |
| 21                 | 1153 ≠ 1103                                                                  | 1     |      |
| 22                 | VAT number in a record ≠ 1003                                                | 1     |      |
| 104                | Wrong check digit                                                            | 1     |      |
| 105                | Path (1012) does not match the required structure                            | 0     |      |
| 102                | 1026 is a future date                                                        | 1     |      |
| 108                | 1034 not 0 or 1                                                              | 1     |      |
| 109                | 1013 and/or 1028 not 0, 1 or 2                                               | 1     |      |
| 110                | 1016 does not start with 9                                                   | 1     |      |
| 122 / 200          | 1023 invalid / missing for single-year software                              | 1     |      |
| 201                | Multi-year software without start and end range                              | 1     |      |
| 220                | Accounting data present but 1013 not set                                     | 1     |      |
| 500, 503, 506, 508 | Invalid 1013, 1029, 1011, 1014                                               | 1     |      |
| 23, 807            | Registration certificate (1006) not valid / not matching the renewal request | 0 / 1 |      |
| 800-804            | 1007, 1008, 1009, 1010, 1013 do not match the software registry              | 1     |      |
| 706                | File contains document types not declared in the software registration       | 1     |      |
| 46, 47             | VAT number / date range do not match the ITA's demand                        | 0     |      |

**Field format**

| Code               | Check                                                           | Crit  | Stop  |
| ------------------ | --------------------------------------------------------------- | ----- | ----- |
| 100                | Numeric field contains non-digits                               | 1     | yes   |
| 50                 | High percentage of non-numeric numeric fields                   | 0     |       |
| 103                | Mandatory or conditional field empty                            | 1     |       |
| 106 / 107          | Invalid or non-numeric date / time                              | 1 / 1 | yes / |
| 111, 123, 124, 125 | Document date, 1205, 1363, 1375 empty, invalid or out of range  | 1     |       |
| 1201-1203          | High percentage of bad 1205 / 1363 / 1375                       | 0     |       |
| 9001               | Future date                                                     | 1     | yes   |
| 118                | Invalid amount field                                            | 1     |       |
| 52                 | High percentage of amount fields with invalid characters        | 0     |       |
| 119                | Signed field lacks `+`/`-`                                      | 1     | yes   |
| 120                | Numeric field must be greater than 0 (zeroed)                   | 1     | yes   |
| 121                | Document number: 5 alphanumeric series positions then 15 digits | 1     |       |
| 501 / 40           | Invalid currency code in 1032, 1218, 1367, 1423                 | 1 / 0 |       |
| 507 / 41           | Invalid country code in 1213, 1412                              | 1 / 0 |       |
| 504                | Invalid document type in 1203, 1253, 1303                       | 1     |       |
| 505, 509, 510, 512 | Invalid 1315, 1306, 1313, 1258                                  | 1     |       |
| 513                | 1265 negative                                                   | 1     |       |

**Conditional fields**

| Code          | Check                                                                     | Crit  |
| ------------- | ------------------------------------------------------------------------- | ----- |
| 202           | Cheque payment requires bank / branch / account / cheque number           | 1     |
| 210           | Credit card payment requires 1313                                         | 1     |
| 218           | 1306 = 3 requires 1315                                                    | 1     |
| 204 / 205     | Field required in single-entry / double-entry books                       | 1     |
| 209           | Sale line without unit of measure                                         | 1     |
| 213           | Double-entry with classification code 92 requires supplier/customer field | 1     |
| 214           | 1034 = 1 but branch field empty                                           | 1     |
| 215 / 1718    | 1256 without 1257 / 1257 without 1256                                     | 1     |
| 216 / 1719    | 1357 filled by a built-in process but 1358 empty                          | 1 / 0 |
| 219           | Document type 100-710 without customer/supplier name                      | 1     |
| 226           | 1417 not exported by accounting software                                  | 1     |
| 127           | 1417 does not match form 6111                                             | 0     |
| 203, 211, 212 | Marked "not in use"                                                       | -     |

**Cross-record integrity and totals**

| Code        | Check                                                          | Crit  |
| ----------- | -------------------------------------------------------------- | ----- |
| 300 / 26    | D110 (1253, 1254) without C100 (1203, 1204) / aggregate        | 1 / 0 |
| 1311 / 1205 | C100 without D110 / aggregate                                  | 1 / 0 |
| 1312 / 1303 | D120 without C100 / aggregate                                  | 1 / 0 |
| 1313 / 1304 | C100 without D120 / aggregate                                  | 1 / 0 |
| 306         | Header without any line                                        | 1     |
| 301 / 35    | D110 1259 not in M100 1455 / aggregate                         | 1 / 0 |
| 302         | C100 1225 not in B110 1403                                     | 1     |
| 303 / 351   | B100 1364 / 1365 not in B110 1403                              | 1     |
| 309 / 39    | More than one C100 for the same type + number / aggregate      | 1 / 0 |
| 36 / 37     | C100 1234 not unique / aggregate                               | 1 / 0 |
| 330         | Duplicate M100 item                                            | 1     |
| 340         | B110 1403 not unique                                           | 1     |
| 305         | Per document: sum of D110 1267 ≠ C100 1219                     | 1     |
| 304, 1406   | Per document type: sum of 1267 ≠ sum of 1219                   | 0     |
| 308         | Per document: sum of D120 1312 ≠ C100 1223                     | 1     |
| 38          | Sum of 1312 ≠ sum of 1223 (aggregate)                          | 0     |
| 1800 / 30   | 1221 ≠ 1219 + 1220                                             | 1 / 0 |
| 1801 / 31   | 1223 ≠ 1221 and 1222 (see G9)                                  | 1 / 0 |
| 1802        | Line total 1267 deviates significantly from the computed value | 1     |
| 217         | 1014 = 2: debits ≠ credits within a batch                      | 1     |
| 221 / 1410  | 1013 = 2: debits ≠ credits within a journal entry / aggregate  | 1 / 0 |
| 1722 / 1413 | 1415 ≠ sum of debit B100 lines for the account                 | 1 / 0 |
| 1723 / 1415 | 1416 ≠ sum of credit B100 lines for the account                | 1 / 0 |

**Business-logic checks**

| Code | Check                                                                            | Crit |
| ---- | -------------------------------------------------------------------------------- | ---- |
| 51   | Fewer than **100 documents for each document type present** in the file          | 1    |
| 15   | More than 50% of documents cancelled                                             | 1    |
| 42   | Internal documents with a negative amount (against the bookkeeping instructions) | 1    |
| 43   | Gaps in document numbering within a document type                                | 1    |
| 44   | Possible unmarked series of the same document type in 1204                       | 1    |

---

## 6. Simulator and registration rules

| Rule                             | Value                                                                                                                                                                                                                                        | Source                     |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Old simulator URL                | https://www.misim.gov.il/TmbakmmsmlNew/frmCheckFiles.aspx                                                                                                                                                                                    | [S10]                      |
| Old simulator limits             | At least 2,000 records; at most 4 MB; version 1.31 only                                                                                                                                                                                      | [S10]                      |
| Registration content rule (2011) | Upload a file with samples of every document type and every record type (B100, B110, C100, D110, D120, M100), at least **10 complete documents** per document type (header plus lines and/or receipt lines), about 2,000 records, about 1 MB | [S11]                      |
| New simulator URL                | https://secapp.taxes.gov.il/em-usf-simulator/simulator                                                                                                                                                                                       | [S3], [S6]                 |
| New simulator limits             | INI.TXT and BKMVDATA.TXT uploaded separately as TXT; BKMVDATA up to 50 MB; "adapted to version 1.31"; detailed error report with Excel export                                                                                                | [S3], [S6]                 |
| New simulator minimum            | Check 51: at least **100 documents per document type** present (critical)                                                                                                                                                                    | [S6]                       |
| Registration evidence            | Until the new flow is launched, attach the **old** simulator's output to the registration request. "Soon" registration will require uploading the file to the registration system, and failing software cannot proceed                       | [S3]                       |
| Other registration attachments   | Printed outputs per §2.6 (trial balance; count and total per document type, including cancelled documents in the money total) and per appendix 4 (§5.4 summary screen)                                                                       | [S5], [S11], [S4 FAQ 0532] |

The ITA's sample simulator report [S5] shows, per record type, "reported" (from INI) and "checked" (in BKMVDATA) counts and a total of all records.

---

## 7. API transmission (brief)

Source: "Guidelines for transmitting a unified-format file, description of the APIs", edition 1.0, 3.2026, addendum no. 1 to the 1.31 instructions [S7]; and "Getting document status by API", edition 1.0, 09.2026 [S12]. The mandate itself is verified in IL-R8.

| Step | Call                                                                                                                                                                                                         | Details                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth | OAuth2 "User Restricted"                                                                                                                                                                                     | ITA developer portal user guide (`secapp.taxes.gov.il/OpenApiUserGuide/OpenApiUserGuide.pdf`)                                                                                                                                                                                                                                                                                                                                                                              |
| 1    | `POST .../UniStructFileUploadLinksApi/v1/UploadingFile/GetUrlsForUploadingFiles` (sandbox `https://ita-api.taxes.gov.il/shaam/tsandbox/`, production `https://openapi.taxes.gov.il/shaam/production/`), JSON | Input: `caseNumber` N9 (taxpayer file number, required), `startPeriod` and `endPeriod` `"YYYY-MM-DD"` (required), `representorCompanyId` N9 (only when a representative's employee calls). Output: `success`, `data.uniqueId` (set ID), `data.files[2]` (first INI, second BKM), each with `fileName`, `signUrl` (Google Cloud Storage signed URL), `fileUniqueId`, `headers` (`x-goog-content-length-range`, `x-goog-resumable: start`), and `error {errorCode, message}` |
| 2    | `POST <signUrl>` with no body and all returned `headers`                                                                                                                                                     | 201 Created; the `Location` header is the upload URL. Done once per file                                                                                                                                                                                                                                                                                                                                                                                                   |
| 3    | `PUT <Location>` with the file                                                                                                                                                                               | Chunk sizes: whole file up to 32 MB; 33,554,432-byte chunks up to 250 MB; 67,108,864 up to 1 GB; 134,217,728 above. Each chunk returns 308; exceeding the allowed size returns 400. Sample code: github.com/IsrTaxesOpenApi/uni-struct-file                                                                                                                                                                                                                                |
| 4    | `POST .../FilesStatusApi/v1/Files/get-file-status`                                                                                                                                                           | Body: list of `{ "fileName": ... }` (max 100 chars). Response per file: `fileName`, `status` (`Uploaded` = waiting, `Approved`, `Rejected` with reason in `description`; empty when not found), `uploadedDate`, `updatedDate`, `isFound`, `errorCode`, `errorMessage`. HTTP 200 even when some files fail                                                                                                                                                                  |

Errors in step 1: 400 (bad data, or "There is no requirement for a uniform structure file for this case number"), 401, 406 (no permission for the case number), 500, and 502 inside a 400 body (upstream error). Status service: 400, 401, 403, 404, 406, 422, 500.

[VERIFY] items:

- The maximum size in `x-goog-content-length-range` is computed per business from ITA data. Samples show `0,1048576` for INI and up to `0,53687091200` for BKM. Warn the user when the file is larger, and point to ApiSupport@taxes.gov.il [S7 §3.1].
- The sandbox accepts **only PDF files up to 1 MB** [S7 §3.1]. A real TXT upload can only be tested in production.
- The status key: [S7 §4.3] says send `fileUniqueId`; [S12 §3.3] says send the `fileName` returned by step 1 and that it is the unique key. Both show the same UUID-like sample value. Store both.
- The status production host in both documents is `ita-api.taxes.gov.il/shaam/production/...`, unlike step 1 (`openapi.taxes.gov.il`). Possibly a typo.
- The step-1 400 message suggests transmission works only when the ITA has opened a demand (דרישה) for that case and period. Simulator checks 46 and 47 compare the file to "demand data". The effective date of the obligation is IL-Q1.
- Production availability: [S7 §1.6] said only the sandbox was open, with production "soon".
- Whether the BKM file is sent compressed (see §1.3).

---

## 8. Implementation notes and gotchas

- **G1. Logical Hebrew, not visual.** Write Hebrew in typing order with a single-byte code page (ISO-8859-8-i / Windows-1255 common subset). Never reverse strings. Never write UTF-8. Count lengths in bytes after encoding. Truncate overlong text to the field width (the source gives no truncation rule; truncation is our choice).
- **G2. CRLF after every record**, including the last line of each file, and not counted in the record length. **[VERIFY]** whether a final CRLF after Z900 is tolerated; the source says every record ends with CRLF, so write it.
- **G3. Cancelled fields take zero bytes.** C100 1227, 1229, 1232; D110 1269, 1271; D120 1316-1319, 1321; B100 1373; B110 1418, 1420; A000 1031, 1033. Do not reserve space for them.
- **G4. Signed amount fields** are `sign + digits`, total length = 1 + integer digits + decimals: 15 for S(12,2), 12 for S(9,2), 17 for S(12,4). The new simulator's schema marks exactly these 22 fields as "Sum": 1217, 1219-1224, 1264-1267, 1312, 1368-1370, 1414-1416, 1422, 1460-1462 [S6]. Unsigned implied-decimal fields: 1268, 1463, 1464.
- **G5. Rounding.** The file has 2 decimals (quantity 4). Round each stored amount once, half up, then compute totals from the rounded values so they tie. The simulator tolerates small line-vs-header differences for 4-decimal systems, but only "within a margin" [S4 FAQ 1267], [S6 check 1802]; per-document 305 and 308 are critical.
- **G6. Totals that must tie.** Per document: Σ D110 1267 = C100 1219 (non-receipts); Σ D120 1312 = C100 1223 (receipts 400-499). 1221 = 1219 + 1220; 1223 = 1221 + 1222. Per journal entry (double-entry): Σ debits = Σ credits; per batch when 1014 = 2. Per account: B110 1415 / 1416 = Σ B100 debit / credit lines. Counts: INI summaries = actual counts; 1002 = 1155 = all records.
- **G7. Primary keys and uniqueness.** C100 (1203 + 1204) unique; C100 1234 unique; B110 1403 unique; M100 1455 unique. 1004 = 1103 = 1153, random 15 digits, new for each production and unique per company.
- **G8. Referential integrity.** Every D110/D120 has its C100; every C100 has lines; D110 1259 → M100 1455; C100 1225 → B110 1403; B100 1364 and 1365 → B110 1403. So the export must include the B110 and M100 masters for every key it references, even with no movement in the range.
- **G9. Source inconsistencies to ignore.** Simulator text for checks 31 and 1801 says "1223 = 1221 minus 1222"; the logic of [S1] is plus (VAT is positive). Texts of checks 1413 and 1415 pair debit with 1366 = 2; [S1] defines 1 = debit. Check 1723 names 1403 where 1416 is meant. Check 957 is labelled D120 but describes B110. [S1 §2.3] shows a type example `x9(5)v99` with the sign-first rule. Follow [S1].
- **G10. Simulator volume.** The old simulator wants at least 2,000 records and at most 4 MB; the new one fails any document type with fewer than 100 documents (check 51) and allows 50 MB. Build a fixture generator that produces at least 100 complete documents for **every** document type we export, plus B100/B110/M100, and declare exactly those types in the registration (check 706).
- **G11. Document numbering.** Write 1204 as the 20-character zero-padded form (§3.10). Keep numbering gap-free per document type (check 43); mark series in the first 5 characters (check 44). Cancelled documents stay in the file with 1228 = `1` and count in the §2.6 totals; more than 50% cancelled is flagged (check 15).
- **G12. No negative internal documents.** Check 42 rejects internal documents with negative amounts. Express returns and reversals by document type (330, 210, 610, 710) with positive values.
- **G13. Zeros and blanks.** Empty numeric = zeros; empty alphanumeric = spaces; empty signed = `+000...`. Date fields that are conditional and not applicable (1023-1025) = zeros. But check 120 rejects zero in fields that must be greater than 0, and check 103 rejects empty mandatory fields.
- **G14. Registry match.** 1006-1010 and 1013 must match the ITA software registry byte for byte (after padding) (checks 800-804). Put them in configuration that release engineering controls, not user settings.
- **G15. Dates.** 1205 and 1375 are system stamps that users cannot edit. Store them separately from user-entered document date (1230) and value dates. No future dates anywhere (check 9001). Cut-off: documents by 1230; entries by 1363 or 1375.
- **G16. Branches.** If 1034 = 1, fill every branch field: 1231, 1270, 1274, 1320, 1374, 1421 (check 214).
- **G17. Directory and ZIP.** Path `OPENFRMT\<8 digits>.<YY>\<MMDDhhmm>` (bump the minute on collision); INI.TXT plain; BKMVDATA zipped as `BKMVDATA.<ext>` with 1030 naming the tool. Also keep the raw BKMVDATA.TXT for the simulator and (probably) the API.
- **G18. Printed reports.** The module must also produce the §2.6 report (trial balance; per document type count and NIS total, zeros for unmanaged types) and the §5.4 summary screen, printable [S1 §2.5(ו), §2.6, §5.4].

---

## 9. Readability of the sources

- [S1] all 22 pages read through the PDF text layer. Hebrew came out with right-to-left artefacts but every number, position and length was readable, and all positions were confirmed against the simulator schema [S6]. The only value affected is the system constant (see 1005).
- [S1] appendices 2 and 3 (currency and country tables) are external links, not in the PDF. Not retrieved.
- [S4] FAQ: text layer readable; page 2 also checked as an image.
- [S11] notice: digits garbled in the text layer; read from a rendered image.
- [S5] sample outputs: Hebrew not in the text layer; read from rendered images.

---

## 10. Sources

All retrieved 2026-11-29. PDFs were kept in the session scratch area, not in the repository.

| ID  | Document                                                                                                                                | Edition / date                                             | URL                                                                                                                                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | הוראות להפקת קבצים במבנה אחיד (Instructions for producing files in the unified format)                                                  | Version 1.31, dated 10.05.2009 (footer 01/05/2009), 22 pp. | https://www.gov.il/BlobFolder/service/registration-software-designed-managing-computerized-accounting-system/he/Service_Pages_Income_tax_horaot-131.pdf (identical copy served by the new simulator as `assets/docs/pdf/horaot.pdf`)                                                           |
| S2  | יצרני תוכנות - הוראות ופרסומים אחרים (ITA software-house index)                                                                         | Updated 25.11.2026                                         | https://www.gov.il/he/pages/hor-software-other                                                                                                                                                                                                                                                 |
| S3  | הודעה ליצרני תוכנה – סימולטור חדש לבדיקת קבצים במבנה אחיד (new simulator notice)                                                        | 25.11.2026                                                 | https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_IncomeTaxSoftwareHousesInfo_software-houses-251126-1.pdf                                                                                                                                                             |
| S4  | סימולטור קבצים במבנה אחיד / שאלות נפוצות (simulator FAQ)                                                                                | As of 10 December 2007, 5 pp.                              | https://secapp.taxes.gov.il/em-usf-simulator/assets/docs/pdf/FAQsml.pdf                                                                                                                                                                                                                        |
| S5  | Registration service page and its sample outputs: simulator output, §2.6 output, §5.4 output                                            | Page current at retrieval                                  | https://www.gov.il/he/service/registration-software-designed-managing-computerized-accounting-system ; samples `.../Service_Pages_Income_tax_Simulator-output-registration-software.pdf`, `...registration-software-computer-account-systems-2.6.pdf`, `...-5.4.pdf` under the same BlobFolder |
| S6  | New ITA simulator: record schema 1.31 (System tables), check table "בדיקות לקובץ במבנה אחיד" (153 checks), guidance page, upload screen | Live app at retrieval                                      | https://secapp.taxes.gov.il/em-usf-simulator/simulator                                                                                                                                                                                                                                         |
| S7  | הנחיות בדבר שידור קובץ במבנה אחיד – תיאור ה-API's (addendum no. 1 to the 1.31 instructions)                                             | Edition 1.0, 3.2026, 15 pp.                                | https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_software-houses-100326-1.pdf                                                                                                                                                                                         |
| S8  | קובץ Regex (generic JSON API field patterns)                                                                                            | 7.2026, 1 p.                                               | https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_software-houses-150726-1.pdf                                                                                                                                                                                         |
| S9  | קובץ שגיאות RC – API Response Specification (generic JSON API errors)                                                                   | Version 1.2, 7.2026, 10 pp.                                | https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_software-houses-150726-2.pdf                                                                                                                                                                                         |
| S10 | סימולטור לבדיקת קובץ במבנה אחיד לרישום תוכנה במס הכנסה (simulator service page)                                                         | Page current at retrieval                                  | https://www.gov.il/he/service/file-review-simulator                                                                                                                                                                                                                                            |
| S11 | שינוי בהליך רישום תוכנה (change in software registration procedure)                                                                     | 23.11.2011, in force 01.12.2011                            | https://secapp.taxes.gov.il/em-usf-simulator/assets/docs/pdf/MsgRishumT.pdf                                                                                                                                                                                                                    |
| S12 | קבלת סטטוס מסמכים – תיאור ה-API's (document status API)                                                                                 | Edition 1.0, 09.2026, 6 pp.                                | https://www.gov.il/BlobFolder/generalpage/hor-software-other/he/IncomeTax_software-houses-230926-1.pdf                                                                                                                                                                                         |

Background, not cited for fields: ITA Director's notice of 10.06.2007 making the unified-file module mandatory for registrable software from 1 January 2008 (`https://secapp.taxes.gov.il/em-usf-simulator/assets/docs/pdf/managerNotice.pdf`).

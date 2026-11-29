# NetSuite connector notes

What `modules/migrate-netsuite.custom` assumes. Everything marked [VERIFY] must be checked in a
NetSuite sandbox before a customer migration (none is available yet).

## Access

- **Auth:** OAuth 2.0 client credentials (machine to machine). The integration record has
  "Client Credentials (Machine to Machine) Grant" on; a certificate is uploaded under
  Setup → Integration → OAuth 2.0 Client Credentials Setup and mapped to an entity and role.
  No user password is ever used. SOAP is not used (removed in 2028.2, spec §6).
- **Token request:** `POST https://<account>.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token`, form fields
  `grant_type=client_credentials`,
  `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`,
  `client_assertion=<JWT>`. [VERIFY]
- **JWT:** header `{alg: PS256|ES256, typ: JWT, kid: <certificate id>}`; claims `iss` = client ID,
  `scope` = `["rest_webservices"]`, `aud` = token URL, `iat`, `exp` (≤ 60 minutes; we use 5). [VERIFY]
- **Account host:** account ID lower-cased with `_` → `-` (`1234567_SB1` → `1234567-sb1`). [VERIFY]

## Reading

- **SuiteQL:** `POST /services/rest/query/v1/suiteql?limit=<≤1000>&offset=0`, header `Prefer: transient`, body `{"q": "..."}`;
  the response has `items`, `hasMore`, and each row has a `links` array. [VERIFY]
- **Paging:** offset paging tops out at 100,000 rows per query (spec §6), so every query is
  `... WHERE t.id > <last id> ORDER BY t.id` and pages until a short or empty page. The read
  stops if ids ever go backwards.
- **Tables and columns:** `customer` / `vendor` (`entityid`, `companyname`, `vatregnumber`,
  `currency` → `currency.symbol`, `isinactive`), `item` (`itemid`, `displayname`), `location`
  (`name`). [VERIFY per account: features and custom forms change what exists.]

## Without API access

A Full CSV Export or a saved-search CSV goes through the generic CSV path. The migration engine
recognizes NetSuite headers (`Internal ID`, `Company Name`, `Tax Reg. Number`, `Item Name/Number`). [VERIFY header names against a real export.]

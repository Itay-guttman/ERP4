/**
 * ITA Israel Invoices endpoints (docs/regulation/il/ita-invoices-api.md §1.2, §2-§7, §13).
 * Hosts differ by service; use each URL exactly as published.
 */
export type ItaEnvironment = 'sandbox' | 'production';

const SUPPLIER = {
  sandbox: 'https://ita-api.taxes.gov.il/shaam/tsandbox',
  production: 'https://ita-api.taxes.gov.il/shaam/production',
} as const;
const CUSTOMER = {
  sandbox: 'https://ita-api.taxes.gov.il/shaam/tsandbox',
  production: 'https://openapi.taxes.gov.il/shaam/production',
} as const;

export const endpoints = (env: ItaEnvironment) => ({
  approval: `${SUPPLIER[env]}/Invoices/v2/Approval`,
  decision: (kind: 'Cancel' | 'Continue' | 'FurtherObjection') =>
    `${SUPPLIER[env]}/Invoice-decision/v1/${kind}`,
  minimumAmount: `${CUSTOMER[env]}/general-information/v2/MinimumAmount`,
  details: `${CUSTOMER[env]}/invoice-information/v1/details`,
  // OAuth2 authorization code grant (§1.2). Production OAuth URLs are [VERIFY] (§1.4).
  authorize: `https://openapi.taxes.gov.il/shaam/${env === 'sandbox' ? 'tsandbox' : 'production'}/longtimetoken/oauth2/authorize`,
  token: `https://openapi.taxes.gov.il/shaam/${env === 'sandbox' ? 'tsandbox' : 'production'}/longtimetoken/oauth2/token`,
});

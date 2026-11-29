# ADR-0010: ERP4 Custom license keys

Status: accepted (2026-11-29)

## Decision

- A license key is `ERP4-1.<base64url(payload)>.<base64url(Ed25519 signature)>`, verified offline
  (`packages/licensing`). Payload: org, licenseId, features (`reg-il`, `migrate-priority`, or `*`),
  issuedAt, expiresAt, graceDays (default 30). No phone-home, no kill switch.
- The verifier lives in core (not `.custom`), because it is the gate for `.custom` code.
- Every Custom module always loads, so its data stays readable and exportable. The license decides
  only whether its catalog commands and non-GET routes run; otherwise they answer 402
  `license_required`, and background jobs (the ITA sender) pause.
- States: valid, grace (after expiry, everything works with a warning), lapsed, missing, invalid.
- Rules apply when `NODE_ENV=production` or `ERP4_LICENSE_ENFORCE=1`; development and tests run
  Custom features unlicensed.
- The key comes from `ERP4_LICENSE_KEY` or Settings (`core.install_license`, owner only). The
  public key comes from `ERP4_LICENSE_PUBLIC_KEY` until ERP4's production key pair is issued:
  generating and holding the private key is a human gate (the company, about 1.1.2027).

import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { featureWritable, licenseStatus, signLicense, verifyLicense } from './index.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const other = generateKeyPairSync('ed25519')
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString();
const key = signLicense(
  {
    org: 'Acme',
    licenseId: 'L-1',
    features: ['reg-il'],
    issuedAt: '2027-01-01',
    expiresAt: '2027-12-31',
  },
  priv,
);

describe('license keys', () => {
  it('verifies offline and rejects tampering or a foreign signer', () => {
    expect(verifyLicense(key, pub)).toMatchObject({ ok: true, payload: { org: 'Acme' } });
    expect(verifyLicense(key, other)).toMatchObject({ ok: false });
    const [a, , c] = key.split('.');
    const forged = Buffer.from(
      JSON.stringify({
        org: 'Acme',
        licenseId: 'L-1',
        features: ['*'],
        issuedAt: '2027-01-01',
        expiresAt: '2099-12-31',
      }),
    ).toString('base64url');
    expect(verifyLicense(`${a}.${forged}.${c}`, pub)).toMatchObject({ ok: false });
  });

  it('valid, grace, then lapsed: writes stop, nothing else', () => {
    const at = (today: string) => licenseStatus({ key, publicKeyPem: pub, enforced: true, today });
    expect(at('2027-06-01').state).toBe('valid');
    expect(at('2028-01-15').state).toBe('grace');
    expect(featureWritable(at('2028-01-15'), 'reg-il')).toBe(true);
    expect(at('2028-02-01').state).toBe('lapsed');
    expect(featureWritable(at('2028-02-01'), 'reg-il')).toBe(false);
    expect(featureWritable(at('2027-06-01'), 'migrate-priority')).toBe(false);
  });

  it('development mode never gates; enforced mode without a key does', () => {
    expect(
      featureWritable(licenseStatus({ key: null, publicKeyPem: pub, enforced: false }), 'x'),
    ).toBe(true);
    expect(
      featureWritable(licenseStatus({ key: null, publicKeyPem: pub, enforced: true }), 'x'),
    ).toBe(false);
  });
});

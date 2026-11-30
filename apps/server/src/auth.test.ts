import { describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { hashPassword, issuerFor, verifyIdToken, verifyPassword } from './auth.ts';

/** Who an ID token may log in as: Microsoft's e-mail claim is trusted only in a named directory. */
describe('ID tokens and passwords', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' }] };
  const disc = {
    issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
    authorization_endpoint: '',
    token_endpoint: '',
    jwks_uri: '',
  };
  const ms = (tenant: string) => ({
    id: 'p',
    kind: 'microsoft' as const,
    label: 'Microsoft',
    issuer: issuerFor('microsoft', '', tenant),
    client_id: 'app',
    client_secret_sealed: '',
    tenant,
    domains: [],
  });
  const sign = (claims: Record<string, unknown>, tid = 't1') =>
    new SignJWT({ tid, oid: 'o1', nonce: 'n', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k' })
      .setIssuer(`https://login.microsoftonline.com/${tid}/v2.0`)
      .setAudience('app')
      .setSubject('s1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

  it('multi-tenant Microsoft: an e-mail claim alone does not link to an invited user', async () => {
    const r = await verifyIdToken(
      ms('organizations'),
      disc,
      jwks,
      await sign({ email: 'Ceo@Acme.com' }),
      'n',
    );
    expect(r).toMatchObject({
      subject: 't1:o1',
      email: 'ceo@acme.com',
      emailOk: false,
      name: null,
    });
    const v = await verifyIdToken(
      ms('organizations'),
      disc,
      jwks,
      await sign({ email: 'ceo@acme.com', xms_edov: true }),
      'n',
    );
    expect(v.emailOk).toBe(true);
  });

  it('a named directory trusts its e-mails; the tenant in the issuer must match the token', async () => {
    const r = await verifyIdToken(
      ms('acme.onmicrosoft.com'),
      disc,
      jwks,
      await sign({ preferred_username: 'a@acme.com' }),
      'n',
    );
    expect(r.emailOk).toBe(true);
    const forged = await new SignJWT({ tid: 't2', oid: 'o', nonce: 'n' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k' })
      .setIssuer('https://login.microsoftonline.com/t1/v2.0')
      .setAudience('app')
      .setSubject('s')
      .setExpirationTime('5m')
      .sign(privateKey);
    await expect(verifyIdToken(ms('organizations'), disc, jwks, forged, 'n')).rejects.toThrow();
  });

  it('hashes passwords with scrypt and checks them in constant time', async () => {
    const h = await hashPassword('letters and 123');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('letters and 123', h)).toBe(true);
    expect(await verifyPassword('letters and 124', h)).toBe(false);
  });
});

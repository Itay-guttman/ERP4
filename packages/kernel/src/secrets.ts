import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Encrypts connector credentials and tokens at rest (AES-256-GCM). The key comes from ERP4_SECRET_KEY
 * (any string; it is hashed to 32 bytes). Without it, credentials are not stored.
 */
const key = (): Buffer => {
  const k = process.env['ERP4_SECRET_KEY'];
  if (!k || k.length < 16)
    throw new Error('ERP4_SECRET_KEY (16+ characters) is required to store credentials');
  return createHash('sha256').update(k).digest();
};

export function seal(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [
    'v1',
    iv.toString('base64'),
    c.getAuthTag().toString('base64'),
    data.toString('base64'),
  ].join('.');
}

export function open(sealed: string): string {
  const [v, iv, tag, data] = sealed.split('.');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('unreadable secret');
  const d = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

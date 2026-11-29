import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  featureWritable,
  LicenseError,
  licenseStatus,
  verifyLicense,
  type LicenseStatus,
} from '@erp4/licensing';
import type { Actor } from './api-surface.ts';

/**
 * The installation's license (ADR-0010). The key comes from ERP4_LICENSE_KEY or from Settings
 * (stored in core.install_license); the public key from ERP4_LICENSE_PUBLIC_KEY until ERP4's
 * production key is issued (a human gate). Rules apply when NODE_ENV=production or
 * ERP4_LICENSE_ENFORCE=1; otherwise (development, tests) Custom features run unlicensed.
 */
export class License {
  private key: string | null = process.env['ERP4_LICENSE_KEY'] ?? null;
  readonly enforced =
    process.env['ERP4_LICENSE_ENFORCE'] === '1' || process.env['NODE_ENV'] === 'production';
  private readonly publicKeyPem = (process.env['ERP4_LICENSE_PUBLIC_KEY'] ?? '').replace(
    /\\n/g,
    '\n',
  );

  async load(studio: Pool | undefined): Promise<void> {
    if (this.key || !studio) return;
    const r = await studio
      .query<{ license_key: string }>('select license_key from core.install_license where id = 1')
      .catch(() => ({ rows: [] as { license_key: string }[] }));
    this.key = r.rows[0]?.license_key ?? null;
  }

  status(): LicenseStatus {
    return licenseStatus({
      key: this.key,
      publicKeyPem: this.publicKeyPem || null,
      enforced: this.enforced,
    });
  }

  writable(feature: string): boolean {
    return featureWritable(this.status(), feature);
  }

  /** Throws when a Custom feature may not change data. */
  assertWritable(feature: string): void {
    if (!this.writable(feature))
      throw new LicenseError(
        `the ERP4 Custom license does not cover "${feature}" (or has lapsed); its data stays readable and exportable`,
      );
  }

  async install(studio: Pool, key: string, by: string): Promise<LicenseStatus> {
    const v = verifyLicense(key, this.publicKeyPem);
    if (!v.ok) throw new LicenseError(`this license key is not valid: ${v.reason}`);
    await studio.query(
      `insert into core.install_license (id, license_key, updated_by) values (1, $1, $2)
       on conflict (id) do update set license_key = excluded.license_key, updated_by = excluded.updated_by, updated_at = now()`,
      [key.trim(), by],
    );
    this.key = key.trim();
    return this.status();
  }
}

export function registerLicenseRoutes(d: {
  app: FastifyInstance;
  studio: Pool | undefined;
  license: License;
  actorOf: (req: FastifyRequest, reply: FastifyReply) => Promise<Actor | null>;
  canAdminStudio: (a: Actor) => Promise<boolean>;
}): void {
  d.app.get('/v1/license', async (req, reply) => {
    const a = await d.actorOf(req, reply);
    if (!a) return reply;
    return d.license.status();
  });
  d.app.put('/v1/license', async (req, reply) => {
    const a = await d.actorOf(req, reply);
    if (!a) return reply;
    if (a.agent || !d.studio || !(await d.canAdminStudio(a)))
      return reply.code(403).send({ error: 'forbidden', message: 'an owner installs the license' });
    const { key } = z.object({ key: z.string().min(10).max(8000) }).parse(req.body);
    return d.license.install(d.studio, key, a.userId);
  });
}

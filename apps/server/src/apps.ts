import type { PoolClient } from 'pg';
import { z } from 'zod';
import { EntityNotFound } from '@erp4/entities';
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';
import {
  addCustomField,
  addFieldInput,
  entityNames,
  fieldLabel,
  lockColumns,
} from './modules-routes.ts';

/**
 * ERP4 apps (like n8n's community nodes, but whole apps): a WMS, a field-service app, a shop-floor
 * app. An app is its own self-hosted service that works with ERP4 only through the public API
 * and the SDK, signed in with OAuth like any client, so ERP4's rules (company scoping, approvals
 * for agent writes, audit) hold. ERP4 never runs an app's code.
 *
 * The app describes itself in erp4-app.json (the manifest). Installing it in a company (owners
 * only) records the manifest, adds its menu entries (opened in a new tab) and creates the
 * columns it needs. Uninstalling archives those columns (values stay) and removes the menu.
 *
 * Licence: apps may extend ERP4 freely. A connection from an app to any third-party system goes
 * through Engini, like every integration (LICENSE, "Integrations and automations").
 */

/** Where the app runs: https anywhere, http only on this machine (development). */
const appUrl = z
  .url({ protocol: /^https?$/ })
  .max(300)
  .refine((u) => {
    const x = new URL(u);
    return (
      !x.username &&
      !x.password &&
      (x.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname))
    );
  }, 'https, or http on localhost');

export const manifestSchema = z
  .object({
    manifestVersion: z.literal(1),
    key: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/, 'lowercase letters, digits and dashes'),
    name: z.string().trim().min(1).max(60),
    description: z.string().trim().max(300).default(''),
    version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,6}$/, 'a version like 1.0.0'),
    author: z.string().trim().max(80).optional(),
    homepage: z
      .url({ protocol: /^https$/ })
      .max(300)
      .optional(),
    /** Where the company runs the app (its own server). */
    url: appUrl,
    /** What the app asks for when a person signs in to it: read, or read and write. */
    access: z.enum(['read', 'write']),
    /** Entries in ERP4's menu, opened in a new tab at url + path. */
    menu: z
      .array(
        z.object({
          label: fieldLabel,
          path: z
            .string()
            .max(200)
            .regex(/^\/[A-Za-z0-9\-._~/?=&%]*$/, 'a path starting with /'),
        }),
      )
      .max(10)
      .default([]),
    /** Columns the app needs on ERP4 screens (created on install, archived on uninstall). */
    fields: z
      .array(addFieldInput.omit({ companyId: true }))
      .max(20)
      .default([]),
  })
  .strict();
export type AppManifest = z.infer<typeof manifestSchema>;

interface InstalledField {
  entity: string;
  key: string;
  label: { he: string; en: string };
}

const forbidden = (message: string) => Object.assign(new Error(message), { statusCode: 403 });

/** Ends the API access of sign-ins from an app's address in this company. */
async function revokeApp(c: PoolClient, companyId: string, url: string): Promise<void> {
  const origin = new URL(url).origin;
  // Matched by URL origin, exactly as access was granted (not by the stored text).
  const sameOrigin = (u: string) => {
    try {
      return new URL(u).origin === origin;
    } catch {
      return false;
    }
  };
  const grants = (
    await c.query<{ id: string; redirect_uris: string[] }>(
      'select id, redirect_uris from core.oauth_api_grants($1)',
      [companyId],
    )
  ).rows.filter((g) => g.redirect_uris.some(sameOrigin));
  if (grants.length)
    await c.query('select core.oauth_revoke_grants($1, $2::uuid[])', [
      companyId,
      grants.map((g) => g.id),
    ]);
}

/** Apps change the whole company's screens and menu: owners only. */
async function mustBeOwner(c: PoolClient, by: string, companyId: string): Promise<void> {
  const r = await c.query(
    `select 1 from core.user_role ur join core.role r on r.id = ur.role_id
      where ur.user_id = $1 and ur.company_id = $2 and r.key = 'owner' limit 1`,
    [by, companyId],
  );
  if (!r.rowCount) throw forbidden('only an owner of the company installs or removes apps');
}

export function registerApps(deps: Deps): void {
  defineCommand(deps, {
    name: 'apps.install',
    module: 'ui',
    summary:
      'Install an ERP4 app in the company from its manifest (erp4-app.json): adds its menu and the columns it needs. Owners only; installing again updates it.',
    input: z.object({ companyId: z.uuid(), manifest: manifestSchema }),
    operationKey: false,
    entity: 'ui.app_install',
    handle: async (c, x, by) => {
      await mustBeOwner(c, by, x.companyId);
      const m = x.manifest;
      for (const f of m.fields)
        if (!entityNames.has(f.entity))
          throw new EntityNotFound(`${f.entity} cannot take new columns`);
      const prev = (
        await c.query<{ fields: InstalledField[]; url: string; removed: boolean }>(
          `select fields, manifest->>'url' as url, removed_at is not null as removed
             from ui.app_install where company_id = $1 and key = $2 for update`,
          [x.companyId, m.key],
        )
      ).rows[0];
      // Moved to another address: sign-ins from the old one lose API access.
      if (prev && !prev.removed && new URL(prev.url).origin !== new URL(m.url).origin)
        await revokeApp(c, x.companyId, prev.url);
      const had = prev?.fields ?? [];
      const fields: InstalledField[] = [];
      for (const f of m.fields) {
        // Same column as before (same screen and English name): bring it back, don't duplicate.
        const old = had.find(
          (h) => h.entity === f.entity && h.label.en.toLowerCase() === f.label.en.toLowerCase(),
        );
        const cur = old
          ? (
              await c.query<{
                type: string;
                options: { value: string }[];
                archived_at: Date | null;
              }>(
                'select type, options, archived_at from ui.custom_field where company_id = $1 and entity = $2 and key = $3 for update',
                [x.companyId, old.entity, old.key],
              )
            ).rows[0]
          : undefined;
        if (old && cur) {
          // A column keeps its type (its values were written for it); a new version that needs
          // another type adds a column with another name instead.
          if (cur.type !== f.type)
            throw new EntityNotFound(
              `column "${f.label.en}" is a ${cur.type} column; a new version cannot change it to ${f.type}`,
            );
          // Status labels: the new version's, plus old ones not in it (records may still use them).
          const options = [
            ...(f.options ?? []),
            ...cur.options.filter((o) => !(f.options ?? []).some((n) => n.value === o.value)),
          ];
          if (cur.archived_at) {
            await lockColumns(c, x.companyId, old.entity);
            const live = await c.query<{ n: number }>(
              'select count(*)::int as n from ui.custom_field where company_id = $1 and entity = $2 and archived_at is null',
              [x.companyId, old.entity],
            );
            if ((live.rows[0]?.n ?? 0) >= 100)
              throw new EntityNotFound('a screen has at most 100 added columns');
          }
          await c.query(
            'update ui.custom_field set archived_at = null, label = $4, options = $5 where company_id = $1 and entity = $2 and key = $3',
            [x.companyId, old.entity, old.key, JSON.stringify(f.label), JSON.stringify(options)],
          );
          fields.push({ ...old, label: f.label });
        } else {
          // New, or its column is gone: created (with the same rules as "+").
          const r = await addCustomField(c, { ...f, companyId: x.companyId }, by);
          fields.push({ entity: r.entity, key: r.key, label: f.label });
        }
      }
      // Columns the new version no longer needs are archived (values stay).
      for (const h of had)
        if (!fields.some((f) => f.key === h.key && f.entity === h.entity))
          await c.query(
            'update ui.custom_field set archived_at = now() where company_id = $1 and entity = $2 and key = $3 and archived_at is null',
            [x.companyId, h.entity, h.key],
          );
      await c.query(
        `insert into ui.app_install (company_id, key, manifest, fields, installed_by)
         values ($1,$2,$3,$4,$5)
         on conflict (company_id, key) do update set manifest = excluded.manifest,
           fields = excluded.fields, installed_by = excluded.installed_by,
           installed_at = now(), removed_at = null`,
        [x.companyId, m.key, JSON.stringify(m), JSON.stringify(fields), by],
      );
      return { key: m.key, fields: fields.length };
    },
    recordId: (r) => r.key,
  });

  defineCommand(deps, {
    name: 'apps.uninstall',
    module: 'ui',
    summary:
      'Remove an installed app: its menu goes, its columns are archived (their values stay, so installing again brings them back) and its API access in the company ends. Owners only.',
    input: z.object({ companyId: z.uuid(), key: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/) }),
    operationKey: false,
    entity: 'ui.app_install',
    handle: async (c, x, by) => {
      await mustBeOwner(c, by, x.companyId);
      const r = await c.query<{ fields: InstalledField[]; url: string }>(
        `update ui.app_install set removed_at = now() where company_id = $1 and key = $2 and removed_at is null
         returning fields, manifest->>'url' as url`,
        [x.companyId, x.key],
      );
      const row = r.rows[0];
      if (!row) throw new EntityNotFound('app not installed');
      // Its API access in this company ends now (people approve it again after a reinstall).
      await revokeApp(c, x.companyId, row.url);
      for (const f of row.fields)
        await c.query(
          'update ui.custom_field set archived_at = now() where company_id = $1 and entity = $2 and key = $3 and archived_at is null',
          [x.companyId, f.entity, f.key],
        );
      return { key: x.key };
    },
    recordId: (r) => r.key,
  });

  defineQuery(deps, {
    name: 'apps.installed',
    module: 'ui',
    summary: "The company's installed apps: manifest, menu entries and the columns they added.",
    path: '/v1/apps',
    params: z.object({ companyId: z.uuid() }),
    run: async (c, p) =>
      (
        await c.query(
          `select key, manifest, fields, installed_at from ui.app_install
            where company_id = $1 and removed_at is null order by installed_at`,
          [p.companyId],
        )
      ).rows,
  });
}

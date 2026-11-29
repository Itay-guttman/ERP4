import type { FastifyInstance } from 'fastify';
import type { CommandEntry } from './catalog.ts';
import type { Deps } from './finance-routes.ts';
import type { License } from './license.ts';

/** What an ERP4 Custom module exports for the server (ADR-0009). */
export interface CustomModule {
  /** License feature id; defaults to the package name without the scope (e.g. "reg-il"). */
  feature?: string;
  register: (
    app: FastifyInstance,
    deps: Deps & { writable: () => boolean },
  ) => Promise<void> | void;
}

/**
 * Loads ERP4 Custom modules by package name at start-up, so core code never imports them
 * (ADR-0002). ERP4_CUSTOM_MODULES lists them (comma separated); empty disables all. A module that
 * is not installed is skipped. Every module loads, licensed or not, so its data stays readable
 * and exportable; the license decides only whether its commands and write routes run (ADR-0010).
 */
export function registerCustomModules(app: FastifyInstance, deps: Deps, license: License): void {
  const names = (
    process.env['ERP4_CUSTOM_MODULES'] ??
    '@erp4/reg-il,@erp4/migrate-priority,@erp4/migrate-netsuite'
  )
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  for (const name of names) {
    void app.register(async (instance) => {
      let mod: Partial<CustomModule>;
      try {
        mod = (await import(name)) as Partial<CustomModule>;
      } catch (err) {
        if ((err as { code?: string }).code === 'ERR_MODULE_NOT_FOUND') return;
        throw err;
      }
      if (typeof mod.register !== 'function') return;
      const feature = mod.feature ?? name.replace(/^@[^/]+\//, '');
      // Write routes of the module answer 402 when the license does not cover it.
      instance.addHook('onRequest', async (req, reply) => {
        if (req.method === 'GET' || req.method === 'HEAD' || license.writable(feature)) return;
        return reply.code(402).send({
          error: 'license_required',
          message: `the ERP4 Custom license does not cover "${feature}"; its data stays readable`,
        });
      });
      // Catalog commands (REST and MCP) check the license on every run.
      const catalog = Object.create(deps.catalog) as typeof deps.catalog;
      catalog.addCommand = (e: CommandEntry) => {
        const run = e.execute;
        deps.catalog.addCommand(
          run
            ? {
                ...e,
                execute: async (actor, body, key) => {
                  license.assertWritable(feature);
                  return run(actor, body, key);
                },
              }
            : e,
        );
      };
      await mod.register(instance, {
        ...deps,
        catalog,
        writable: () => license.writable(feature),
      });
    });
  }
}

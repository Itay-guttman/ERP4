/** OpenAPI 3.1 document: fixed routes plus one path pair per live customer-built entity. */
import type { Catalog } from './catalog.ts';

export function buildOpenApi(entities: string[], catalog?: Catalog): Record<string, unknown> {
  const headers = [
    {
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      schema: { type: 'string', maxLength: 200 },
    },
  ];
  const paths: Record<string, unknown> = {
    '/health': { get: { summary: 'Health check', responses: { '200': { description: 'OK' } } } },
    '/v1/meta/entities': {
      get: { summary: 'List entities and fields', responses: { '200': { description: 'OK' } } },
    },
    '/v1/meta/forms': {
      get: { summary: 'List the form tree', responses: { '200': { description: 'OK' } } },
    },
    '/v1/changesets': {
      post: {
        summary: 'Propose a changeset (validated, not applied)',
        responses: { '201': { description: 'Validated' }, '422': { description: 'Rejected' } },
      },
    },
    '/v1/changesets/{id}/dry-run': {
      post: {
        summary: 'Run up/down/up in a rolled-back transaction',
        responses: { '200': { description: 'Result' } },
      },
    },
    '/v1/changesets/{id}/approve': {
      post: {
        summary: 'Approve, bound to plan hash and base version',
        responses: { '200': { description: 'Approved' } },
      },
    },
    '/v1/changesets/{id}/apply': {
      post: {
        summary: 'Apply an approved changeset',
        responses: { '200': { description: 'Applied' } },
      },
    },
    '/v1/changesets/{id}/rollback': {
      post: {
        summary: 'Roll back the latest applied changeset (archive-first)',
        responses: { '200': { description: 'Rolled back' } },
      },
    },
  };
  for (const e of entities) {
    paths[`/v1/data/${e}`] = {
      get: {
        summary: `List ${e}`,
        parameters: [{ name: 'parentId', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'Rows' } },
      },
      post: {
        summary: `Create ${e}`,
        parameters: headers,
        responses: { '201': { description: 'Created' } },
      },
    };
    paths[`/v1/data/${e}/{id}`] = {
      patch: {
        summary: `Update ${e}`,
        parameters: headers,
        responses: { '200': { description: 'Updated' } },
      },
    };
  }
  if (catalog) {
    const d = catalog.describe();
    for (const c of d.commands) {
      paths[`/v1/commands/${c.name}`] = {
        post: {
          summary: c.summary,
          tags: [c.module],
          operationId: c.name,
          parameters: headers,
          requestBody: { required: true, content: { 'application/json': { schema: c.input } } },
          responses: {
            '201': { description: 'Done' },
            '200': { description: 'Replayed (same Idempotency-Key and body)' },
            '409': { description: 'Conflict' },
            '422': { description: 'Refused by a business rule' },
          },
        },
      };
    }
    for (const q of d.queries) {
      const props =
        (q.params as { properties?: Record<string, unknown>; required?: string[] }).properties ??
        {};
      const required = new Set((q.params as { required?: string[] }).required ?? []);
      paths[q.path] = {
        get: {
          summary: q.summary,
          tags: [q.module],
          operationId: q.name,
          parameters: Object.entries(props).map(([name, schema]) => ({
            name,
            in: 'query',
            required: required.has(name),
            schema,
          })),
          responses: { '200': { description: 'OK' } },
        },
      };
    }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'ERP4 API', version: '0.2.0' },
    components: {
      securitySchemes: {
        token: { type: 'http', scheme: 'bearer', description: 'API token (erp4_...)' },
      },
    },
    security: [{ token: [] }],
    paths,
  };
}

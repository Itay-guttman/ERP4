import { z } from 'zod';
import { FIELD_TYPE_KEYS } from './field-types.ts';

/** Identifiers become SQL names; keep them boring. */
/** No double underscore: `__` is reserved for archive names (`t_x__archived_v7`). */
export const IDENT = /^[a-z](?!.*__)[a-z0-9_]{1,39}$/;
const key = z
  .string()
  .regex(IDENT, 'lowercase letters, digits and single _; 2-40 chars, starts with a letter');
const label = z.object({ he: z.string().min(1).max(120), en: z.string().min(1).max(120) });

const choice = z.object({
  key,
  he: z.string().min(1).max(60),
  en: z.string().min(1).max(60),
  color: z.enum(['gray', 'blue', 'green', 'yellow', 'orange', 'red', 'purple']).optional(),
});

export const fieldSpec = z.object({
  key,
  type: z.enum(FIELD_TYPE_KEYS as [string, ...string[]]),
  label,
  required: z.boolean().default(false),
  options: z
    .object({
      choices: z.array(choice).min(1).max(50).optional(),
      maxLength: z.number().int().min(1).max(10000).optional(),
      min: z.number().int().optional(),
      max: z.number().int().optional(),
      scale: z.number().int().min(0).max(6).optional(),
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .optional(),
      entity: key.optional(),
      expression: z.unknown().optional(),
    })
    .strict()
    .default({}),
});

export const operation = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add_entity'),
    entity: key,
    label,
    fields: z.array(fieldSpec).max(100).default([]),
  }),
  z.object({ op: z.literal('add_field'), entity: key, field: fieldSpec }),
  z.object({
    op: z.literal('add_child_entity'),
    parent: key,
    entity: key,
    label,
    fields: z.array(fieldSpec).max(100).default([]),
  }),
  z.object({
    op: z.literal('add_form'),
    form: key,
    entity: key,
    label,
    parentForm: key.optional(),
  }),
  z.object({
    op: z.literal('rename_label'),
    entity: key,
    field: key.optional(),
    label,
  }),
]);

export const changesetPlan = z.object({
  title: z.string().min(1).max(200),
  operations: z.array(operation).min(1).max(50),
});

export type FieldSpec = z.infer<typeof fieldSpec>;
export type Operation = z.infer<typeof operation>;
export type ChangesetPlan = z.infer<typeof changesetPlan>;

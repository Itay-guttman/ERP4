/** ERP4 kernel: identity, command bus, audit, outbox, i18n. */
export const KERNEL_VERSION = '0.1.0';
export { withSession, normalizeUuid, type SessionContext } from './session.ts';
export { canonicalJson } from './canonical-json.ts';
export { appendAudit, verifyAuditChain, GENESIS_HASH, type AuditRecord } from './audit.ts';
export {
  CommandBus,
  CommandDeniedError,
  CommandValidationError,
  IdempotencyConflictError,
  UnknownCommandError,
  type CommandContext,
  type CommandDef,
  type CommandEffects,
  type CommandOutcome,
  type ExecuteResult,
  type Principal,
} from './command-bus.ts';
export { seal, open } from './secrets.ts';

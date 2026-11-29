-- 0006: bind tenant policies to the runtime role, so the studio role only gets what
-- ADR-0006 grants it (installation-level audit rows, metadata reads).
alter policy company_isolation on core.company to erp4_app;
alter policy user_role_isolation on core.user_role to erp4_app;
alter policy idempotency_own on core.idempotency_key to erp4_app;
alter policy command_log_read on audit.command_log to erp4_app;
alter policy command_log_write on audit.command_log to erp4_app;

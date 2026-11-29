/** Migration from Priority (ERP4 Custom): read Priority's REST API, import through the migration engine. */
export { register } from './register.ts';
export { PLANS } from './plans.ts';
export { readAll, setFetcher, testConnection, entityUrl, PriorityError } from './odata.ts';

/** Module foundations (spec 6): schema-driven entities plus each module's domain actions. */
import { assets } from './assets.ts';
import { crm } from './crm.ts';
import { hr } from './hr.ts';
import { imports } from './imports.ts';
import { manufacturing } from './manufacturing.ts';
import { projects } from './projects.ts';
import { SPEND_MODULES } from '@erp4/spend';

export { AssetsError, depreciationInput, runDepreciation } from './assets.ts';
export { ManufacturingError, completeInput, completeWorkOrder } from './manufacturing.ts';
export { ImportsError, applyCostsInput, applyImportCosts } from './imports.ts';
export { assets, crm, hr, imports, manufacturing, projects };

/** Pages in sidebar order. */
export const MODULES = [imports, manufacturing, crm, hr, projects, assets, ...SPEND_MODULES];

/** Israeli regulation pack (ERP4 Custom). Spec 8; build plan phase 5. */
export const MODULE = 'reg-il';
export { register } from './register.ts';
export {
  requestAllocation,
  decideRefusal,
  AllocationError,
  type AllocationResult,
} from './allocation.ts';
export { approvalRequest, eligibility, readApproval, validIsraeliId } from './ita/approval.ts';
export {
  createItaSimulator,
  setTransport,
  httpTransport,
  type ItaTransport,
} from './ita/transport.ts';

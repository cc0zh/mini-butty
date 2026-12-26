export { SecretaryError, type SecretaryErrorCode } from './errors.js';
export { SECRETARY_DEFAULT_ROLE_BASELINE, SECRETARY_TOOL_NAMES } from './prompts.js';
export { createSecretaryApp, openSecretaryApp } from './secretary.js';
export type {
  CreateSecretaryAppOptions,
  OpenSecretaryAppOptions,
  PersistedManagedWorkerRecord,
  PersistedWorkerStageRecord,
  ReadWorkProcessOptions,
  ReadWorkResultOptions,
  SecretaryApp,
  SecretaryAppOptionsBase,
  SecretaryCloseResult,
  SecretaryStageSettlementStatus,
  SecretaryToolFailureSummary,
  SecretaryToolName,
  SecretaryVerificationStatus,
  SecretaryWorkDetail,
  SecretaryWorkerSummary,
  SecretaryWorkOverview,
  SecretaryWorkProcessView,
  SecretaryWorkResultView,
  WorkerCapabilityProfile,
  WorkerProfileRegistry,
  WorkerSessionBuildContext,
  WorkerSessionCapabilities,
} from './types.js';
export {
  MAX_WORK_INDEX_CHARS,
  MAX_WORK_INDEX_ITEMS,
  WORK_INDEX_CONTEXT_LABEL,
} from './workIndex.js';

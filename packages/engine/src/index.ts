export {
  /** @deprecated Compatibility export; callers should pass `prompt` to `createExecutionHostSession`. */
  type AssembledHostPrompt,
  /** @deprecated Compatibility export; callers should pass `prompt` to `createExecutionHostSession`. */
  assembleHostSystemPrompt,
  type CreateExecutionHostSessionOptions,
  createExecutionHostSession,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  type ExecutionHostSession,
  type HostCleanupError,
  type HostDisposeResult,
  /** @deprecated Compatibility export; callers should pass `prompt` to `createExecutionHostSession`. */
  type HostPromptAssemblyInput,
  type HostPromptConfig,
  type HostRedactionContext,
  type HostRedactionOptions,
  type HostToolDefinition,
  type HostToolInput,
  type HostToolOutputOptions,
  type HostToolPolicy,
  type HostToolRegistration,
  type PersistedVisibleMessageRecord,
  REDACTED_VALUE,
  type ReadSanitizedPersistedMessagesOptions,
  type ReadSanitizedPersistedVisibleMessagesOptions,
  readSanitizedPersistedMessages,
  readSanitizedPersistedVisibleMessages,
  type ToolArgRedactionMode,
  type ToolExecutionPolicyContext,
  type ToolPolicyDecision,
  type ToolPolicyDenyCode,
} from './host/index.js';
export {
  computeTurnInputCacheStats,
  formatInputCacheHitRate,
  type RunInputCacheStats,
  type RunInputCacheStatus,
  summarizeRunInputCacheStats,
  type TurnInputCacheInput,
  type TurnInputCacheStats,
  type TurnInputCacheStatus,
} from './inputCache.js';
export {
  createMagpieRegistration,
  DEFAULT_MAGPIE_API,
  DEFAULT_MAGPIE_CONTEXT_WINDOW,
  DEFAULT_MAGPIE_MAX_TOKENS,
  DEFAULT_MAGPIE_PROVIDER_ID,
  DEFAULT_MAGPIE_TIMEOUT_MS,
  loadMagpieConfigFromEnv,
  MAGPIE_ENV_VARS,
  type ResolvedMagpieRegistration,
  SUPPORTED_MAGPIE_APIS,
} from './magpie.js';
export {
  EnginePersistenceError,
  type EnginePersistenceErrorCode,
  type InspectTranscriptOptions,
  isPathWithinDirectory,
  type PersistedTurnBaseline,
  type ResolveInterruptedTranscriptOptions,
  readPersistedBranchBaseline,
  resolveInterruptedTranscript,
  type TranscriptInspection,
  type UnpairedToolCallInfo,
  validateAndInspectTranscriptFile,
  validateSessionDirPath,
} from './persistence.js';
export {
  DEFAULT_HEADLESS_SYSTEM_PROMPT,
  /** @deprecated Compatibility/diagnostic export; standard callers should use `createEngineSession` / `createExecutionHostSession`. */
  HeadlessResourceLoader,
  /** @deprecated Compatibility/diagnostic export; `hooks` is internal-only. */
  type HeadlessResourceLoaderOptions,
} from './resourceLoader.js';
export {
  createEngineSession,
  /** @deprecated Compatibility/diagnostic export; pass `compaction` to `createEngineSession` / `createExecutionHostSession`. */
  resolveEffectiveCompactionSettings,
} from './session.js';
export {
  CATALOG_LOOKUP_TOOL_NAME,
  type CatalogLookupDetails,
  type CatalogLookupParams,
  createCatalogLookupTool,
  DEFAULT_CATALOG_ENTRIES,
} from './tools/catalogLookup.js';
export {
  createGlossaryLookupTool,
  DEFAULT_GLOSSARY_ENTRIES,
  GLOSSARY_LOOKUP_TOOL_NAME,
  type GlossaryEntry,
  type GlossaryLookupDetails,
  type GlossaryLookupParams,
} from './tools/glossaryLookup.js';
export {
  type CreateReadTextFileToolOptions,
  createReadResourceScope,
  createReadTextFileTool,
  DEFAULT_READ_TEXT_FILE_MAX_BYTES,
  READ_TEXT_FILE_TOOL_NAME,
  type ReadResourceScope,
  type ReadResourceScopeOptions,
  type ReadResourceScopeSnapshot,
  type ReadTextFileDetails,
  type ReadTextFileParams,
} from './tools/readTextFile.js';
export {
  INTERNAL_CONTINUATION_CUSTOM_TYPE,
  INTERNAL_CONTINUATION_SIGNAL,
} from './transientContext.js';
export type {
  AgentMessage,
  CatalogEntry,
  CompactionOutcome,
  CompactionReason,
  CompactionSummaryRecord,
  ContextUsageSource,
  CreateEngineSessionOptions,
  EngineCompactionConfig,
  EngineCompactOptions,
  EngineCompactResult,
  EngineContextUsage,
  EngineEvent,
  EngineEventBase,
  EngineInternalContinuationOptions,
  EnginePromptOptions,
  EngineRunOutcome,
  EngineRunResult,
  EngineSession,
  EngineSessionPersistenceConfig,
  EngineSessionPersistenceInfo,
  EngineStartupMetrics,
  MagpieApi,
  MagpieConfig,
  MagpieEnvConfigResult,
  ObservedToolCall,
  ResolvedCompactionConfig,
  SessionCumulativeUsage,
  TraceIds,
  TransientContextInput,
  TransientContextItem,
} from './types.js';

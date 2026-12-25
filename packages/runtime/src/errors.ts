export type RuntimeErrorCode =
  | 'INVALID_CONFIG'
  | 'DATA_DIR_FORBIDDEN'
  | 'DATA_DIR_IN_USE'
  | 'INVALID_IDENTITY'
  | 'PROJECT_MISMATCH'
  | 'WORKSPACE_MISMATCH'
  | 'STORAGE_BOUNDARY_VIOLATION'
  | 'INDEX_MISSING'
  | 'INDEX_CORRUPT'
  | 'TRANSCRIPT_MISSING'
  | 'TRANSCRIPT_CORRUPT'
  | 'UNSETTLED_BOUNDARY_UNPROVABLE'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_ALREADY_EXISTS'
  | 'SESSION_ALREADY_LOADED'
  | 'SESSION_BUSY'
  | 'QUEUE_FULL'
  | 'DELIVERY_CONFLICT'
  | 'INVALID_CURSOR'
  | 'MESSAGE_NOT_FOUND'
  | 'SESSION_INTERRUPTED'
  | 'SESSION_UNLOADED'
  | 'GOAL_NOT_FOUND'
  | 'GOAL_ALREADY_EXISTS'
  | 'GOAL_CONFLICT'
  | 'GOAL_INVALID_TRANSITION'
  | 'GOAL_STORE_CORRUPT'
  | 'RUNTIME_CLOSED'
  | 'WRITE_FAILED'
  | 'CREDENTIAL_POLICY_VIOLATION';

export class RuntimeError extends Error {
  readonly code: RuntimeErrorCode;

  constructor(code: RuntimeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RuntimeError';
    this.code = code;
  }
}

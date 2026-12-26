export type SecretaryErrorCode =
  | 'INVALID_CONFIG'
  | 'DATA_DIR_FORBIDDEN'
  | 'DATA_DIR_IN_USE'
  | 'INVALID_IDENTITY'
  | 'PROJECT_MISMATCH'
  | 'WORKSPACE_MISMATCH'
  | 'STORE_MISSING'
  | 'STORE_CORRUPT'
  | 'STORE_ALREADY_EXISTS'
  | 'WRITE_FAILED'
  | 'SECRETARY_CLOSED'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_NOT_OWNED'
  | 'FORBIDDEN_MAIN_SESSION'
  | 'FORBIDDEN_CAPABILITY'
  | 'PROFILE_NOT_FOUND'
  | 'PROFILE_NOT_AUTHORIZED'
  | 'STAGE_CONFLICT'
  | 'REQUIREMENT_CONFLICT'
  | 'STALE_REFERENCE'
  | 'WORK_PAUSED'
  | 'WORK_NOT_PAUSED'
  | 'WORK_CANCELLED'
  | 'SESSION_INTERRUPTED'
  | 'DISPATCH_FAILED'
  | 'QUESTION_NOT_FOUND'
  | 'QUESTION_NOT_PENDING'
  | 'QUESTION_MISMATCH'
  | 'QUESTION_CONFLICT'
  | 'DELIVERY_NOT_FOUND'
  | 'SILENCE_FORBIDDEN'
  | 'BACKGROUND_FORBIDDEN'
  | 'FOLLOW_UP_NOT_FOUND'
  | 'FOLLOW_UP_CONFLICT'
  | 'FOLLOW_UP_CANCELLED'
  | 'FOLLOW_UP_CYCLE'
  | 'REVIEW_CONFLICT';

export class SecretaryError extends Error {
  readonly code: SecretaryErrorCode;

  constructor(code: SecretaryErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SecretaryError';
    this.code = code;
  }
}

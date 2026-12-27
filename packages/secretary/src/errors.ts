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
  | 'SESSION_INTERRUPTED'
  | 'DISPATCH_FAILED'
  | 'FORBIDDEN_IN_BACKGROUND_TURN'
  | 'WORK_STOPPED'
  | 'AUTO_FOLLOWUP_LIMIT_REACHED'
  | 'QUESTION_NOT_FOUND'
  | 'QUESTION_ALREADY_ANSWERED'
  | 'QUESTION_EXPIRED';

export class SecretaryError extends Error {
  readonly code: SecretaryErrorCode;

  constructor(code: SecretaryErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SecretaryError';
    this.code = code;
  }
}

export {
  assertAllowedKeys,
  type BoundedStringValidationOptions,
  isPlainObject,
  validateBoundedString,
  validateOptionalBoundedString,
} from './guards.js';
export {
  collectConfiguredSecrets,
  DEFAULT_MIN_SECRET_LENGTH,
  REDACTED_VALUE,
  type ScrubSecretsOptions,
  scrubSecretsFromText,
} from './redaction.js';
export {
  asTrustedMetadata,
  asUntrustedText,
  DATA_BEGIN_TAG,
  DATA_END_TAG,
  escapeUntrustedBlockText,
  escapeUntrustedSingleLine,
  type FencedPromptBlock,
  renderUntrustedBlock,
  serializeUntrustedJson,
  type TrustedMetadata,
  trustedMetadata,
  type UntrustedDataFrameInput,
  type UntrustedText,
} from './taint.js';
export {
  type BinaryUtf8FitResult,
  collapseControlWhitespace,
  countCodePoints,
  fitCodePointsToUtf8ByteBudget,
  fitUtf16CharsCodePointSafe,
  sliceHeadUtf8,
  sliceTailUtf8,
  type TruncateCodePointsOptions,
  truncateCodePoints,
} from './text.js';

export type SecretaryVerificationStatus =
  | 'available_goal_result'
  | 'available_assistant_output'
  | 'pending'
  | 'paused'
  | 'aborted'
  | 'failed'
  | 'interrupted'
  | 'unsettled_unknown'
  | 'cancelled_pre_exec'
  | 'stopped'
  | 'unverified_no_result'
  | 'not_dispatched';

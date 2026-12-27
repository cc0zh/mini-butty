export const TODO_STORE_FILENAME = 'todos.json';
export const TODO_STORE_FORMAT_VERSION = 1 as const;

export const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

export const MAX_TODO_TITLE_CODE_POINTS = 200;
export const MAX_TODO_NOTE_CODE_POINTS = 4_000;
export const MAX_TODO_QUERY_CODE_POINTS = 200;
export const MAX_TODO_INPUT_TIME_CODE_POINTS = 80;
export const MAX_TODO_TIMEZONE_CODE_POINTS = 64;

export const DEFAULT_TODO_LIST_LIMIT = 20;
export const MAX_TODO_LIST_LIMIT = 100;
export const DEFAULT_TODO_REMINDER_LIST_LIMIT = 50;
export const MAX_TODO_REMINDER_LIST_LIMIT = 200;
export const MAX_RETAINED_REMINDER_RECORDS = 1_000;

export const TODO_CONTEXT_LABEL = 'secretary-todo-context' as const;
export const DEFAULT_TODO_CONTEXT_ITEMS = 12;
export const MAX_TODO_CONTEXT_ITEMS = 24;
export const DEFAULT_TODO_CONTEXT_CHARS = 2_400;
export const MAX_TODO_CONTEXT_CHARS = 4_800;

export type TodoItemStatus = 'open' | 'completed' | 'cancelled';

export type TodoReminderDeliveryMode = 'online' | 'reopen_catchup';

export type TodoReminderState =
  | {
      readonly status: 'none';
    }
  | {
      readonly status: 'scheduled';
      readonly scheduleId: string;
      readonly remindAt: string;
      readonly remindAtMs: number;
      readonly timeZone: string;
      readonly remindAtLocal: string;
      readonly inputTime?: string;
      readonly scheduledAt: string;
    }
  | {
      readonly status: 'triggered';
      readonly scheduleId: string;
      readonly remindAt: string;
      readonly remindAtMs: number;
      readonly timeZone: string;
      readonly remindAtLocal: string;
      readonly inputTime?: string;
      readonly scheduledAt: string;
      readonly triggeredAt: string;
      readonly deliveryMode: TodoReminderDeliveryMode;
      readonly recordId: string;
    }
  | {
      readonly status: 'cancelled';
      readonly cancelledAt: string;
      readonly previousRemindAt?: string;
    };

export interface PersistedTodoItem {
  readonly todoId: string;
  readonly revision: number;
  readonly status: TodoItemStatus;
  readonly title: string;
  readonly note?: string;
  readonly dueAt?: string;
  readonly dueAtLocal?: string;
  readonly dueTimeZone?: string;
  readonly reminder: TodoReminderState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly cancelledAt?: string;
}

export interface TodoReminderRecord {
  readonly recordId: string;
  readonly scheduleId: string;
  readonly todoId: string;
  readonly title: string;
  readonly note?: string;
  readonly scheduledRemindAt: string;
  readonly scheduledRemindAtMs: number;
  readonly remindAtLocal: string;
  readonly timeZone: string;
  readonly triggeredAt: string;
  readonly deliveryMode: TodoReminderDeliveryMode;
  readonly readAt?: string;
}

export interface TodoStoreFile {
  readonly formatVersion: 1;
  readonly storeVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly items: readonly PersistedTodoItem[];
  readonly reminders: readonly TodoReminderRecord[];
}

export interface TodoClock {
  now(): number;
  setTimeout?(callback: () => void, delayMs: number): unknown;
  clearTimeout?(handle: unknown): void;
}

export interface TodoContextBudget {
  readonly maxItems?: number;
  readonly maxChars?: number;
}

export interface SecretaryForegroundTodosConfig {
  readonly enabled?: boolean;
  readonly contextBudget?: TodoContextBudget;
}

export interface SecretaryTodosConfig {
  readonly enabled?: boolean;
  /**
   * Explicit opt-in for exposing bounded todo context (plus trusted host date/time & timezone)
   * and `todo_create` / `todo_list` / `todo_update` tools on trusted foreground user turns.
   * Default: `false` (host-only `app.todos` + timer + `app.subscribe()`).
   */
  readonly foregroundModel?: boolean | SecretaryForegroundTodosConfig;
  /**
   * Default IANA timezone used when formatting trusted host date/time or parsing local ISO times
   * without an explicit UTC offset. Defaults to the runtime host timezone (or UTC).
   */
  readonly defaultTimeZone?: string;
  /**
   * Optional controllable clock / timer adapter for deterministic testing.
   */
  readonly clock?: TodoClock;
}

export type TodoUnavailableCause = 'STORE_CORRUPT' | 'VERSION_UNSUPPORTED' | 'LOAD_FAILED';

export interface TodoHostClockInfo {
  readonly nowIso: string;
  readonly nowMs: number;
  readonly nowLocal: string;
  readonly localDate: string;
  readonly weekday: string;
  readonly timeZone: string;
  readonly utcOffset: string;
}

export interface TodoStatus {
  readonly enabled: boolean;
  readonly available: boolean;
  readonly storeFormatVersion: number;
  readonly storeExists: boolean;
  readonly storeVersion: number;
  readonly defaultTimeZone: string;
  readonly totalCount: number;
  readonly openCount: number;
  readonly completedCount: number;
  readonly cancelledCount: number;
  readonly scheduledReminderCount: number;
  readonly reminderRecordCount: number;
  readonly unreadReminderCount: number;
  readonly nextReminderAt?: string;
  readonly nextReminderAtMs?: number;
  readonly hasActiveTimer: boolean;
  readonly lastPersistError?: string;
  readonly unavailableReasonCode?: 'TODO_DISABLED' | 'TODO_UNAVAILABLE';
  readonly unavailableCause?: TodoUnavailableCause;
  readonly unavailableReason?: string;
}

export interface TodoItem {
  readonly todoId: string;
  readonly revision: number;
  readonly status: TodoItemStatus;
  readonly title: string;
  readonly note?: string;
  readonly dueAt?: string;
  readonly dueAtLocal?: string;
  readonly dueTimeZone?: string;
  readonly reminder: TodoReminderState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly cancelledAt?: string;
  readonly storeVersion: number;
}

export interface TodoListOptions {
  readonly status?: TodoItemStatus | 'all';
  readonly query?: string;
  readonly hasScheduledReminder?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface TodoListResult {
  readonly items: readonly TodoItem[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly storeVersion: number;
  readonly hostClock: TodoHostClockInfo;
}

export interface TodoCreateInput {
  readonly title: string;
  readonly note?: string;
  readonly dueAt?: string;
  readonly remindAt?: string;
  readonly timeZone?: string;
}

export type TodoUpdateInput =
  | {
      readonly kind: 'edit';
      readonly todoId: string;
      readonly expectedRevision: number;
      readonly title?: string;
      readonly note?: string | null;
      readonly dueAt?: string | null;
      readonly timeZone?: string;
    }
  | {
      readonly kind: 'set_reminder';
      readonly todoId: string;
      readonly expectedRevision: number;
      readonly remindAt: string;
      readonly timeZone?: string;
    }
  | {
      readonly kind: 'cancel_reminder';
      readonly todoId: string;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'complete';
      readonly todoId: string;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'cancel';
      readonly todoId: string;
      readonly expectedRevision: number;
    };

export interface TodoReminderListOptions {
  readonly todoId?: string;
  readonly unreadOnly?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface TodoReminderListResult {
  readonly items: readonly TodoReminderRecord[];
  readonly total: number;
  readonly unreadCount: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly storeVersion: number;
}

export interface TodoMarkReminderReadInput {
  readonly recordId: string;
}

export interface TodoMarkAllRemindersReadResult {
  readonly markedCount: number;
  readonly unreadCount: number;
  readonly storeVersion: number;
}

export interface SecretaryTodosHandle {
  status(): Promise<TodoStatus>;
  list(options?: TodoListOptions): Promise<TodoListResult>;
  get(todoId: string): Promise<TodoItem | undefined>;
  create(input: TodoCreateInput): Promise<TodoItem>;
  update(input: TodoUpdateInput): Promise<TodoItem>;
  listReminders(options?: TodoReminderListOptions): Promise<TodoReminderListResult>;
  markReminderRead(input: TodoMarkReminderReadInput): Promise<TodoReminderRecord>;
  markAllRemindersRead(options?: {
    readonly upToTriggeredAt?: string;
  }): Promise<TodoMarkAllRemindersReadResult>;
}

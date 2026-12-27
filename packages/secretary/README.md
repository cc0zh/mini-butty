# @mini-butty/secretary (Stage M4.2 + Increments 1, 2 & 3)

`@mini-butty/secretary` sits above `@mini-butty/runtime` and `@mini-butty/engine` public entrypoints to provide a minimal, recoverable Secretary-to-Worker coordination layer without duplicating Runtime's agent loop, memory FIFO queue, context projection, or introducing an independent Work state machine.

## Architecture & Role Separation

1. **Shared `RuntimeSession`, Role Composition**
   - Both the primary Secretary session and each delegated Worker session are ordinary `RuntimeSession` instances created and opened through `@mini-butty/runtime`'s `SessionRuntime`, reusing Pi's native compaction and `transientContext` projection.
   - **Secretary Role**: Receives ONLY the 7 coordination tools (`session_create`, `session_send`, `session_list`, `session_read`, `session_search`, `session_control`, `session_answer`). The legacy standalone `read_work_result` model tool has been removed; Host verification and controlled result reading remain intact inside `session_read(view="result")` and `app.getWorkDetail()`. It has NO file, compute, shell, or approval-resolution tools.
   - **Worker Role**: Compiled on-demand from a trusted host `WorkerCapabilityProfile` (`capabilityProfileRef`) with explicit minimal M3 tools (e.g., scoped `read_text_file` + `isolated_compute`), plus the host-owned business-only `ask_user` question tool (automatically added when not already provided by the profile, and allowed if `policy.allowedTools` is specified). Workers are structurally barred from receiving any Secretary coordination tool (including `session_answer`) or self-approval capabilities.

2. **Re-authorization on Reopen (Zero Persisted Permission/Secret Snapshots)**
   - Disk persistence (`<dataDir>/secretary.json`) stores only `capabilityProfileRef`, never tool allowlists, credentials, or policy objects.
   - On `openSecretaryApp()` and subsequent `continue_work`, the Host re-verifies `projectId`/`workspace` ownership and resolves `capabilityProfileRef` against the current trusted `workerProfiles` registry (fail-closed with `PROFILE_NOT_AUTHORIZED` if removed or unauthorized).

3. **Identity & Stage Versioning (Reusing `sessionId`, No `workId`)**
   - Managed workers are keyed directly by their Runtime `sessionId`.
   - Each accepted dispatch (`delegate_work` -> `stageVersion: 1`, `continue_work` -> `stageVersion + 1`) records:
     - Monotonic `assignmentSeq` and distinctive `title`
     - Trusted `originalUserRequest` bound strictly from the Host's active Secretary `send`/`deliver` turn (never from tool arguments or untrusted external files)
     - `deliveryId` (generated before `deliver()`), `executionId` (bound once scheduled), `assistantEntryIds`, optional `resultId`, and sanitized `toolFailures`
   - `stageVersion` tracks accepted work stages and is strictly independent of `Goal.revision`.
   - Supports ordinary no-Goal work (`useGoal: false` default) as well as optional Runtime `SessionGoal` (`useGoal: true`). Read-only status queries never mutate Goals or wake unloaded Workers.

## Secretary Model Tools (Increments 1, 2, 3 & V1 Convergence)

1. `session_create` _(user-turn only)_: Create and asynchronously dispatch a new managed Worker session (reserves `assignmentSeq` before async setup so concurrent creates keep original dispatch order without serializing execution). Stores `originalUserRequest` (user-turn provenance) separately from per-work `scopedRequirement` (`taskBrief` on create, updated on `supplement`/`revise`); delegated briefs never expand raw user authorization.
2. `session_send`: Send an instruction asynchronously to an existing managed Worker session with `mode`: `"followup"` (default), `"supplement"` _(user-turn only, appends constraint to both audit and scoped requirements, advances `requirementRevision`, resets autonomous budgets, and keeps compatible open questions answerable)_, or `"revise"` _(user-turn only, replaces effective & scoped requirement, cancels obsolete running/queued work on that session, expires open questions, resets autonomous budgets, and advances `requirementRevision`)_. When paused, user-turn calls preserve the base instruction + latest effective/scoped requirement without duplicating already-included instructions on resume. In a `BACKGROUND_REVIEW` turn, only `mode="followup"` is allowed for the target work(s) within `maxAutoFollowUps`.
3. `session_list`: Bounded read-only lookup/filtering of managed works with `orderBy: "assignment"` (default, preserving original `#1`, `#2` dispatch order regardless of async completion order) or `"active"`. Never wakes unloaded workers or modifies goals.
4. `session_read`: Unified read-only inspection of authorized sessions (`view="result"` default, `view="status"` without waking, `view="messages"` with `beforeEntryId` or `aroundEntryId`, `view="message"` with `entryId` + `offset`, `view="traces"` with byte-bounded valid-JSON pagination via `traceOffset`/`beforeExecutionId`/`traceMaxBytes`). Tracks exact read coverage (`inspectionScope`: `"none" | "preview" | "full"`): truncated previews stay `"preview"` (not full verification), while reading the full current-stage output via `view="messages"` or `view="result"` + `view="message"` continuation counts as `"full"`, and reading non-current historical messages does not count.
5. `session_search`: On-demand read-only keyword search across authorized visible history, including pre-compaction main session entries, >20,000-code-point messages (via `readSessionMessage` continuation), and managed worker sessions, excluding both active user-prompt and active background-event self-hits.
6. `session_control` _(user-turn only)_: Scoped control for one managed work: `action="pause"` (pauses active run/queue/reviews/Goal and preserves unfinished work to resume once), `action="resume"` (accepts optional `reason`; resumes paused work & executes pending/interrupted work once under its scoped requirement), `action="cancel"` / `"stop_work"` (cancels work, expires open questions, suppresses late results & cancels all-stopped delivery bundles without extra reviews), `action="wait_for"` (symmetrically bundles `waitForSessionIds` so no premature delivery fires until all settle/stop/fail, revalidating sources before publishing), `action="withdraw_delivery"` (cancels one queued `deliveryId` while preserving still-valid predecessor and advancing stage numbers monotonically), or `action="stop_execution"` (exact active `executionId`).
7. `session_answer`: Deliver a business answer to one specific open worker question (`questionId`, raised via Worker `ask_user`, single open question per work; concurrent second `ask_user` is explicitly rejected without expiring the first) so the original session continues once under its current requirement. Business answers never grant approvals or new permissions. In `BACKGROUND_REVIEW`, only `source="secretary"` is allowed for the target open question; autonomous answers track `autoAnswerCount` separately from rework `autoFollowUpCount` (both bounded by `maxAutoFollowUps`), replying `NO_REPLY` so known/authorized answers never interrupt the user. On a user reply, `source="user_relayed"` answers only the matching open question; stopped, expired, revised, or already-answered questions are rejected cleanly, additive `supplement` keeps open questions compatible, and paused works hold the answer without waking.

## Event-Driven Background Review, Questions & Silent Delivery

- By default (`autoReview: true`), when a managed worker stage settles (including only the final hop of a `goalAutoContinuation` chain), the Host schedules a `BACKGROUND_REVIEW` turn on the same primary Secretary session via Runtime's FIFO queue (no extra loop or polling).
- If the worker raised an `open` business question (`ask_user`), the question wakes the Secretary immediately (even inside a `wait_for` bundle). Answering silently via `session_answer` + `NO_REPLY` keeps the user uninterrupted; escalating writes a concise user-facing question emitted as `work_question_forwarded` while keeping the question `open` and stage `undelivered`. Review failures or silent `NO_REPLY` without answering emit a factual question fallback.
- For combined `wait_for` bundles, final publishing revalidates every participating source (`workStatus`, `stageVersion`, `deliveryId`, `executionId`). Post-read stops/supersessions discard stale prose and old totals, never mark stopped/superseded stages `delivered`, cancel the bundle without extra reviews when all members stop, or reschedule once for remaining valid members.
- Non-silent replies from an active, current, undelivered `BACKGROUND_REVIEW` turn persist a `SecretaryDeliveryRecord` (`app.getDeliveries()`) and emit `{ type: 'work_delivered', delivery }` via `app.subscribe()`. Stopped, stale, or already-delivered targets are suppressed.

## Application Entrypoints (Public User Flow)

```ts
const app = await createSecretaryApp({
  dataDir,
  project: { projectId, workspace },
  magpie,
  workerProfiles,
});

app.subscribe((event) => {
  if (event.type === 'work_question_forwarded') {
    // Show concise question to user; let user reply naturally to app.send()
  } else if (event.type === 'work_delivered') {
    // Show verified proactive delivery (single or combined with sources[])
  }
});

// 1. User sends a request (foreground chat stays responsive)
await app.send('帮我整理本月费用汇总，并等两份齐了再合并发我。');

// 2. Host/UI can read open questions or deliveries at any time
const openQuestions = app.getOpenQuestions();
const deliveries = app.getDeliveries();

// 3. User replies naturally (no IDs needed); Secretary calls session_answer & continues once
await app.send('用简洁版');
```

- `createSecretaryApp(options)` / `openSecretaryApp(options)`: Single-writer locked (`secretary.lock`) entrypoint managing `<dataDir>/secretary.json` and `<dataDir>/runtime/`.
- `app.subscribe(listener)` / `app.getDeliveries(options?)` / `app.getOpenQuestions(options?)`: Observe and read persisted proactive delivery records, open worker questions, and status/review events.
- `app.stopWork(sessionId, options?)`: Stop a managed work, withdraw its queued background reviews, abort its active run & worker queue, cancel its active Goal, and suppress late receipts.
- `app.send(input, options?)` / `app.deliver(input, options?)`: Sends user turns to the primary Secretary session.
- `app.getWorkOverview()` / `app.getWorkDetail(sessionId, options?)`: Read-only overview and current-stage verified outcome without waking unloaded workers.
- `app.readWorkProcess(sessionId, options?)`: Read-only sanitized message and trace view via `runtime.readSessionMessages` and `runtime.listExecutionTraces` (never calls `session.getMessages()`).
- `app.stopWorkerExecution(sessionId, expectedExecutionId)`: Exposes M4.1 targeted cancellation by exact `executionId`.
- `app.resolveMainInterruption({ strategy })` / `app.resolveWorkerInterruption({ sessionId, strategy })`: Explicit interruption handling without auto-replay.
- `app.close()`: Closes `SessionRuntime`, drains pending delivery settlements, flushes serialized `secretary.json` writes, and releases `secretary.lock`.

## Contracts, Failure & Recovery Boundaries

- **Subscribe Before Pull/Dispatch**: Runtime events are subscribed before startup reconciliation and before any dispatch; fast settlements completing before `delegate_work` / `continue_work` finishes persisting are buffered by `deliveryId` and merged atomically so settled stages are never overwritten back to `pending`.
- **Non-Overwrite & No Stale Result Impersonation**: Rejected first or follow-up dispatches leave `currentStageVersion` and prior valid results untouched. Once a follow-up stage is accepted, `read_work_result` returns `available: false` while the new stage is pending, aborted, failed, interrupted, or unsettled—never impersonating an earlier stage's result. If `secretary.json` persistence fails in-process after `workerSession.deliver()` accepts, the worker is marked `unsettled_unknown` in memory until reopen/reconciliation.
- **Startup Reconciliation & Zero Auto-Replay**: On `openSecretaryApp()`, `reconcileSession` runs on the main session and all managed workers. Pending stages are reconciled against `traces.json` (by `executionId` or `deliveryId`). Crashed `in_flight` runs become `interrupted` and lost pre-trace runs become `unsettled_unknown`; settled stages whose Runtime session is `interrupted` or has a newer untracked `prompt` trace in `traces.json` are conservatively marked `interrupted` / `unsettled_unknown` and never impersonate old results or auto-replay.
- **Uncovered Crash Window (No Cross-File Transactions)**: `secretary.json` uses serialized single-writer atomic temp+fsync+rename writes, but there is no cross-file transaction across `secretary.json`, `runtime/index.json`, `goals.json`, `traces.json`, and Pi JSONL transcripts (`exactly-once` across files is not promised). If `workerSession.deliver()` accepts a continuation into Runtime's in-memory FIFO queue (without yet writing `index.json` `in_flight` or `traces.json`) and the process crashes before `secretary.json` commits the new stage, neither file has disk evidence of that queued item on restart.

## M4 Scope Boundary & Host vs Model Guarantees

- **Delivered in M4.2 + Increments 1–3 + V1 Convergence**: Non-blocking parallel delegation with dispatch-order reservation, scoped per-work requirements (`workScope` vs `originUserRequest` provenance, concise profile descriptions in index, deduplicated resume inputs), `session_search` (>20k + pre-compaction + background self-hit exclusion), byte-bounded `session_read(view="traces")` cursor pagination, symmetric `wait_for` combined single delivery with per-source validity/read-scope checks & all-stopped review suppression, and business Q&A (`ask_user` / `session_answer` / `getOpenQuestions()`) with separate `autoAnswerCount` vs `autoFollowUpCount`.
- **Host-Enforced Guarantees**: Reserved `ask_user` ownership (custom static/dynamic `ask_user` rejected with `FORBIDDEN_CAPABILITY`, single dynamic factory invocation), single open question per work (concurrent second `ask_user` rejected without expiring the first), `session_answer` barred from workers, immediate expiry of open questions on `revise` / `stop_work` while keeping additive `supplement` questions answerable, non-loss of open questions on pre-acceptance answer rejection, in-memory + atomic at-most-once answer claim, explicit non-approval framing on business answers, exact current-stage read coverage (`inspectionScope`: `"none" | "preview" | "full"` across `result`/`messages`/`message`, with legacy records lacking `inspectedLevel` defaulting conservatively to `"preview"` and `#stageReadCoverage` pruned on stop/stage eviction/close), bounded single `[HOST_SCOPE_CHECK]` for unacknowledged preview replies (explicit `[[SCOPED_PARTIAL]]` prefix delivers a grounded `kind="partial"` answer with a Host scope note without forcing full read), status-only fallback notices keeping verified-but-unread/unacknowledged outputs `deliveryStatus="undelivered"`, order-independent bundle separation between verified output sources and failed sources whose failure facts were inspected (blocking unverified prose and phantom all-failed success), primary verified `verificationStatus` on bundles, `partial` when a background `followup` is rejected by `AUTO_FOLLOWUP_LIMIT_REACHED`, and `workIndex` truncation markers.
- **Model-Judgment Responsibilities**: Selecting appropriate worker profiles, deciding when an open business question is already resolved by user requirements vs must be forwarded (`work_question_forwarded`), deciding whether a preview excerpt suffices (via `[[SCOPED_PARTIAL]]`) vs reading the remaining text, judging semantic accuracy of prose inside a `[[SCOPED_PARTIAL]]` reply (Host guarantees scope labeling & `kind="partial"`, not prose fidelity), judging whether recovered tool failures still yield a complete deliverable (Host preserves `toolFailures` audit metadata without blindly forcing `partial`), and avoiding unverified sibling commentary in single-work deliveries.
- **Out of Scope**: Steer, BTW, UI, CLI, and dedicated evaluation platforms.

## Optional M5 Memory & Skills (Default Disabled)

Both long-term personal memory and host-registered skills are independent, opt-in capabilities on `SecretaryApp` that leave default M4 behavior, tool lists (`SECRETARY_TOOL_NAMES`), prompts, and stores untouched when omitted or disabled.

### Personal Memory (`<dataDir>/memory.json`)

- **Host-only mode (`memory: true`)**: Enables `app.memory` (`status`, `query`, `search`, `buildContext`, `read`, `create`, `update`, `forget`) backed by a separate atomic `<dataDir>/memory.json` with strict UTF-8 decoding, `formatVersion: 1`, `storeVersion` / per-note `revision` CAS checks, and safe degradation (`MEMORY_UNAVAILABLE` with `STORE_CORRUPT` / `VERSION_UNSUPPORTED` / `LOAD_FAILED`) without affecting M4 coordination or Skills. Does **not** register `memory_*` tools or inject memory context into the model.
- **Foreground model mode (`memory: { enabled: true, foregroundModel: true | { enabled?, contextBudget?, authorizeUserWrite? } }`)**: When `memory.json` is available, registers `memory_search`, `memory_read`, and `memory_write` on the primary Secretary session only (never on Workers) and injects the bounded `[secretary-memory-context]` snapshot (`RESIDENT_PROFILE` + `DYNAMIC_CATALOG`) after `[secretary-turn-authority]` and `[secretary-work-index]` on real foreground user turns only.
- **Authority & taint boundaries**:
  - `source: "observed"` writes cannot create `user_explicit` notes or edit, deprecate, reactivate, or forget existing `user_explicit` notes.
  - Any `user_explicit` create/upgrade/edit/deprecate/reactivate/forget requires a trusted host `authorizeUserWrite(request, signal)` callback approving the exact request, content, version, and action, and re-verifies turn validity after `await` (aborting on turn settlement, cancellation, or `app.close()`).
  - Same-turn taint tracking blocks `user_explicit` elevation after reading untrusted external, historical, worker, or skill content in the same foreground turn: `session_read` (`result`, `messages`, `message`, `traces`, or `status` carrying worker text/openQuestion/lastDelivery/failures), `session_search` with hits, `session_list` returning worker text/openQuestion/lastDelivery/failures, `workIndex` containing a rendered `openQuestion`, and `skill_read`. Benign `workIndex` entries without open questions, zero-hit `session_search`, and `memory_search` / `memory_read` do **not** block legitimate `user_explicit` writes.
  - Version observations from `memory_search` / `memory_read` are staged and promoted on `turn_end` so parallel same-step calls cannot mutate unviewed revisions.
- **Retrieval**: On-demand BM25 search with NFKC normalization, CJK bigrams/unigrams, and camelCase/connector/safe digit-run tokenization. No embeddings and no automatic raw-prompt search per turn.

### Foreground Skills (`app.listSkills()`, `skill_read`)

- Register explicit read-only `{ name, description, content }` Markdown guides via `skills: [...]` or `skills: { enabled: true, items: [...], catalogBudget?: { maxItems?, maxChars? } }`. Adding or updating skills requires only configuration changes; arbitrary file paths, traversal names, duplicate/case-ambiguous names, and configured secret values are rejected at startup.
- Exposes frozen summaries via `app.listSkills()`, injects bounded `[secretary-skills-catalog]` on real foreground user turns only, and registers `skill_read` (Unicode code-point pagination + strict UTF-8 output byte budget) on the primary Secretary session only.

### Explicit Boundaries (Visibility vs Authority vs History)

- **Tool visibility vs execution authority**: Because current `@mini-butty/runtime` has no dynamic hidden-tools hook, when `foregroundModel` or `skills` are enabled their tool schemas remain visible on the main Secretary session during `BACKGROUND_REVIEW` turns. Actual execution is **hard-denied at entry** (`FORBIDDEN_IN_BACKGROUND_TURN` for background reviews; `MEMORY_AUTHORITY_FORBIDDEN` / `SKILL_AUTHORITY_FORBIDDEN` for `internal_continuation`, no active turn, or mismatched run/delivery IDs), and `[secretary-memory-context]` / `[secretary-skills-catalog]` are never injected on non-user turns. Workers never mount or allowlist `memory_*` or `skill_read`.
- **Forget vs native session history**: Calling `forget` permanently removes a note from `memory.json`, **not** from active conversation messages or Pi's native JSONL transcripts. Previously read memory or skill content may remain in session history.

## Optional M6.1 Personal Todos & One-Shot Reminders (`<dataDir>/todos.json`, Default Disabled)

Independent from Memory and Skills, opt-in via `todos` on `createSecretaryApp` / `openSecretaryApp`:

- **Host-only mode (`todos: true`)**: Enables `app.todos` (`status`, `list`, `get`, `create`, `update`, `listReminders`, `markReminderRead`, `markAllRemindersRead`), backed by atomic `<dataDir>/todos.json` (`formatVersion: 1`, strict UTF-8 decoding, `storeVersion` / per-item `revision` CAS checks). Degrades safely on corrupt/unsupported files (`TODO_UNAVAILABLE`) without overwriting disk or affecting M4/M5.
- **Foreground model mode (`todos: { enabled: true, foregroundModel: true | { enabled?, contextBudget? }, defaultTimeZone?, clock? }`)**: Registers `todo_create`, `todo_list`, and `todo_update` on the primary Secretary session only (structurally barred from Workers via static and dynamic profile checks, and hard-denied in `BACKGROUND_REVIEW` / non-user turns), and injects bounded `[secretary-todo-context]` with trusted host clock & timezone info on foreground user turns only.
- **Time, single timer & semantics**:
  - `remindAt` requires a future ISO 8601 datetime (explicit UTC offset/`Z`, or local datetime paired with IANA `timeZone` / `defaultTimeZone`). Rejects past, invalid calendar, bare-date, and DST gap/overlap times (`TODO_INVALID_TIME`). `dueAt` is informational only and never arms a timer.
  - Runtime keeps at most one single-shot timer pointing to the earliest scheduled reminder, segmenting delays above Node's `2_147_483_647` ms limit, cancelling on reschedule/cancel/complete/`close()`, and executing with zero model/Worker/Goal calls.
  - Editing title/note/dueAt never re-arms a triggered reminder; setting a new future reminder assigns a new `scheduleId`. Triggered reminders do **not** mark todos completed.
  - Same-timestamp ties trigger together in deterministic order (`remindAtMs`, `createdAt`, `todoId`). Atomic write failures neither update memory nor emit events nor spin in a 0ms retry loop.
- **Event emitted vs queryable vs user read**:
  - `todo_reminder_due` via `app.subscribe()`: in-process live push. Missed due reminders detected during `openSecretaryApp()` are persisted immediately as `reopen_catchup` (unread) and buffered once until the first subscriber attaches (not duplicated on late subscribers or subsequent reopens).
  - Queryable (`app.todos.listReminders()`): persisted in `todos.json` regardless of subscriber timing.
  - User read (`record.readAt` via `markReminderRead` / `markAllRemindersRead`): explicit acknowledgment persisted separately from event emission, listing, and todo completion.
- **Provenance & taint**: Todo/reminder text returned by `todo_list` or rendered as unread reminders in `[secretary-todo-context]` marks the foreground turn untrusted for `user_explicit` memory writes, while leaving positive legitimate requests intact when no untrusted todo/reminder items are read.

## Optional M6.2 Scheduled Plans & Recurring Execution (`<dataDir>/schedules.json`, Default Disabled)

Independent from Memory, Skills, and Todos, opt-in via `schedules` on `createSecretaryApp` / `openSecretaryApp`:

- **Host-only (`schedules: true`) vs foreground (`schedules: { enabled: true, foregroundModel: true | { enabled?, contextBudget?, authorizePlanWrite? }, defaultTimeZone?, graceWindowMs?, clock? }`)**: Exposes `app.schedules` (`status`, `list`, `get`, `create`, `update`, `listOccurrences`, `markOccurrenceRead`) and optionally registers `schedule_create`, `schedule_list`, and `schedule_update` on the primary Secretary session only (structurally barred from Workers and hard-denied in `BACKGROUND_REVIEW` / non-user / tainted foreground turns).
- **Explainable calendar rules (no generic cron engine)**: `once` (future ISO 8601), `daily`, `weekdays` (explicitly Mon–Fri), and `weekly` (`daysOfWeek`: `1=Mon..7=Sun`) in an explicit IANA `timeZone`. DST spring-forward gaps skip the nonexistent day; fall-back overlaps fire once at the first (earlier) UTC instant. Single timer segments safely past Node's `2_147_483_647` ms cap.
- **Plan vs Occurrence vs Execution**:
  - Pure `reminder` actions call zero models/Workers.
  - `run_work` actions dispatch a pre-authorized Worker session directly via the host bridge (framed `[SCHEDULED_TASK — HOST_DISPATCHED, NOT A NEW USER TURN]`) without calling `app.deliver()` / `app.send()`, never forging `USER_TURN`, and never loosening `BACKGROUND_REVIEW` permissions. Every trigger re-verifies live `workerProfiles` authorization (`skipped_unauthorized` if revoked) and prevents overlapping in-flight runs (`skipped_overlap`).
  - Occurrences record `workerSessionId`, `stageVersion`, `deliveryId`, `executionId`, `verificationStatus`, `resultId`, and `reason` even when `autoReview: false`.
- **Missed policy & cancellation**:
  - `graceWindowMs` (default `60_000` ms) distinguishes normal timer jitter from offline/sleep.
  - `run_work` mandates `missedPolicy: "skip"` (records `skipped_missed`, never silently executes stale work on reopen, resume, or after sleep). Pure reminders default to `notify_missed_once` (at most one unread `missed` record with `missedCount`, never piling up).
  - Cancelling a plan stops all future occurrences immediately; existing in-flight Worker sessions stay inspectable and controllable via `app.stopWork()` unless `stopActiveWork: true` is explicitly passed.

## Optional M6.3 Conditional Triggers & Proactive Follow-Up (`<dataDir>/triggers.json`, Default Disabled)

Independent from Memory, Skills, Todos, and Schedules, opt-in via `triggers` on `createSecretaryApp` / `openSecretaryApp`:

- **Host-only (`triggers: true`) vs foreground (`triggers: { enabled: true, foregroundModel: true | { enabled?, contextBudget? }, defaultTimeZone?, clock? }`)**: Exposes `app.triggers` (`status`, `list`, `get`, `create`, `update`, `listRecords`, `markRecordRead`) and optionally registers `trigger_create`, `trigger_list`, and `trigger_update` on the primary Secretary session only (structurally barred from Workers and hard-denied in `BACKGROUND_REVIEW` / non-user / tainted foreground turns).
- **Two internal condition kinds (no generic rule DSL, webhooks, or memory scanning)**:
  - `todo_still_open_at`: Checks the live todo at target time `at` (single timer, segmented safely beyond Node's limit, re-checked on reopen). If still `open`, emits `trigger_event` (`kind: "triggered"`, unread, zero model calls). If already `completed`/`cancelled`, records `suppressed_condition_met` quietly with zero notification event. Missing todo or unavailable `todos` store records `blocked`.
  - `work_outcome_ready`: Watches `sourceSessionId` (optional `minStageVersion`) for **already-ready** (immediate) and **later-ready** (event-driven, zero polling) verified outcomes (`available_goal_result` / `available_assistant_output`). Stopped/failed/aborted/interrupted/cancelled upstream marks `blocked` (never treated as ready); waiting on an `openQuestion` records `waiting_user` once per `questionId` without repeating or dispatching downstream.
- **Actions & provenance**:
  - `notify`: Persists an unread trigger record (with bounded preview when watching work) and emits `trigger_event`. Zero model/Worker calls.
  - `continue_work`: Atomically claims `dispatched` before async setup (at-most-once), re-verifies live `workerProfiles` authorization, wraps the bounded upstream output strictly in `<DATA_BEGIN>..<DATA_END>` as `UNTRUSTED_UPSTREAM_WORKER_OUTPUT`, and dispatches via the host bridge framed `[TRIGGERED_FOLLOWUP — HOST_DISPATCHED, NOT A NEW USER TURN]` (never calling `app.deliver()` / `app.send()` or forging `USER_TURN`). Tracks downstream settlement even when `autoReview: false`.
- **Known limits**: Cross-file crashes between `triggers.json` / `schedules.json` / `todos.json` / `secretary.json` / `runtime/` have no cross-file transaction; corrupt optional store files degrade safely without overwriting disk or affecting M4/M5.
- **M6 Locate vs Untrusted Body Boundary (No Unread Poisoning)**:
  - Auto-injected `[secretary-todo-context]`, `[secretary-schedule-context]`, and `[secretary-trigger-context]` expose **safe host metadata only** for unread reminders/occurrences/trigger records (counts, IDs, statuses, timestamps—no free-text reminder notes, occurrence messages/reasons, or upstream previews). Having unread items on disk does **not** poison subsequent unrelated foreground turns (e.g. `memory_write(source: "user_explicit")`, `schedule_create`, `trigger_create`), and unread items are **never** auto-marked read.
  - `todo_list`, `schedule_list`, and `trigger_list` default to locate-only mode (`includeReminders` / `includeOccurrences` / `includeRecords` default to `false`). Same-turn locate → update/create works naturally without pre-known IDs: `todo_list` → `todo_update` / `trigger_create(todo_still_open_at)`, `schedule_list` → `schedule_update(edit)` (still checking exact revision CAS, live profile authorization, and `authorizePlanWrite` for `run_work`), `trigger_list` → `trigger_update(edit)` (still checking revision CAS and live profile authorization for `continue_work`), and `session_list({ view: "locate" })` → `trigger_create(work_outcome_ready)`.
  - Reading stored list metadata still blocks `memory_write(source: "user_explicit")` (and non-empty `todo_list` still blocks `schedule_create(run_work)`), while explicitly reading execution/reminder/record payloads (`includeReminders: true` / `includeOccurrences: true` / `includeRecords: true` with hits, default `session_list` with worker text, `session_read`, `session_search` hits, `skill_read`) marks the turn untrusted and blocks sensitive writes.

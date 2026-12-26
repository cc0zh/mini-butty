# @mini-butty/secretary (Stage M4.5 + M5.1 + M5.2 + M5.3)

`@mini-butty/secretary` sits above `@mini-butty/runtime` and `@mini-butty/engine` public entrypoints to provide a minimal, recoverable Secretary-to-Worker coordination layer without duplicating Runtime's agent loop, memory FIFO queue, context projection, or introducing an independent Work state machine or message bus.

## How to Enable & Use M4.4 (Host & User Perspective)

M4.4 capabilities are **explicitly opt-in** so existing M4.3 callers and legacy M4.2/M4.3 `secretary.json` stores preserve 100% backward compatibility (when disabled, Secretary exposes only the 13 M4.3 tools):

1. **Enable M4.4 when creating or opening `SecretaryApp`**:

   ```ts
   const app = await createSecretaryApp({
     dataDir,
     project: { projectId: 'proj-1', workspace },
     magpie,
     workerMagpie,
     workerProfiles,
     // Enable proactive background feedback (Report/Question batching, retry bounds, push delivery)
     proactiveFeedback: true, // or { enabled: true, maxBackgroundRetries: 2, maxBatchSize: 8 }
     // Enable shared ask_user / session_answer / list_questions routing
     questionRouting: true,
     // Enable M4.5 authorized follow-ups, multi-source convergence & bounded independent review
     followUps: true, // or { enabled: true, defaultMaxReworkRounds: 2, maxActiveFollowUps: 32 }
     // Host-facing push delivery sink (or subscribe later via app.subscribe)
     onUserDelivery: (delivery) => {
       // Display delivery.text (verified live against worker lifecycle/versions),
       // inspect delivery.questionIds / delivery.hasStaleSources, then acknowledge once read:
       void app.acknowledgeUserDelivery(delivery.userDeliveryId);
     },
   });
   ```

2. **Configure Worker `ask_user` permission per profile**:
   - In `workerProfiles`, `allowAskUser` defaults to `true` when `questionRouting` is enabled; set `allowAskUser: false` to restrict specific worker profiles from asking questions. Workers NEVER receive `session_answer`, `list_questions`, `silence_turn`, or Secretary delegation/control tools.
3. **Day-to-day user loop**:
   - User assigns one or more tasks (`app.send(...)`) and continues normal conversation (`app.send(...)`), polling, or compaction without waiting in place.
   - When workers produce verified deliverables, important failures/unknowns, or ask business questions (`ask_user`), pending items persist in `secretary.json`. Once the foreground main session is idle (zero active run, empty queue, user always preempts), Host wakes Secretary in a trusted `host_background` turn (`[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]` / `[secretary-background-wakeup]`).
   - Secretary can inspect details read-only (`read_work_result`, `get_work_status`, `list_questions`), directly resolve technical worker questions via `session_answer` + `silence_turn` without disturbing the user, or escalate business decisions via `ask_user(relatedQuestionId=...)` and report batched outcomes to the user through `onUserDelivery` / `app.subscribe(...)`.
   - Users can answer escalated or direct `ask_user` questions in natural language in the main conversation (Secretary disambiguates against `[secretary-pending-questions]` and calls `session_answer`), or hosts can submit exact answers programmatically via `app.answerQuestion(...)` after checking `app.listPendingQuestions(...)` / `app.getQuestion(questionId)`.
   - After offline gaps or restarts, `openSecretaryApp()` reconciles in-flight turns conservatively and preserves unacknowledged deliveries for explicit recovery via `app.replayUnacknowledgedDeliveries()`, `app.listUserDeliveries({ unacknowledgedOnly: true })`, and `app.acknowledgeUserDelivery(userDeliveryId)`. Calling `app.triggerBackgroundProcessing()` clears a paused failure streak and triggers a fresh background check if items remain `pending`.

## Architecture & Role Separation

1. **Shared `RuntimeSession`, Role Composition**
   - Both the primary Secretary session and each delegated Worker session are ordinary `RuntimeSession` instances created and opened through `@mini-butty/runtime`'s `SessionRuntime`, reusing Pi's native compaction and `transientContext` projection.
   - **Secretary Role**: Receives the 13 M4.3 coordination tools (`delegate_work`, `list_works`, `get_work_status`, `read_work_result`, `continue_work`, `revise_work`, `retry_work`, `pause_work`, `resume_work`, `cancel_work`, `withdraw_work_delivery`, `stop_worker_execution`, `set_work_focus`). When `questionRouting` is enabled, Secretary receives `ask_user`, `session_answer`, and `list_questions`; only trusted `host_background` turns additionally expose `silence_turn` (`proactiveFeedback` + `questionRouting`). Secretary has NO file, compute, shell, or approval-resolution tools.
   - **Worker Role**: Compiled on-demand from a trusted host `WorkerCapabilityProfile` (`capabilityProfileRef`) with explicit minimal M3 tools (e.g., scoped `read_text_file` + `isolated_compute`), plus shared `ask_user` only when `questionRouting` and `profile.allowAskUser !== false` permit. Workers are structurally barred from receiving Secretary coordination tools, `session_answer`, `silence_turn`, or self-approval capabilities.

2. **Re-authorization on Reopen (Zero Persisted Permission/Secret Snapshots)**
   - Disk persistence (`<dataDir>/secretary.json`) stores only `capabilityProfileRef`, never tool allowlists, credentials, or policy objects.
   - On `openSecretaryApp()` and subsequent `continue_work` / `revise_work` / `retry_work` / `resume_work` / question-answer resume, the Host re-verifies `projectId`/`workspace` ownership and resolves `capabilityProfileRef` against the current trusted `workerProfiles` registry (fail-closed with `PROFILE_NOT_AUTHORIZED` if removed or unauthorized) and applies current Runtime `approval` rules without privilege escalation. Business answers (`session_answer` / `answerQuestion`) NEVER approve tools or alter permissions.

3. **Multi-Work Disambiguation, Ordering, Focus, and Business vs. Execution Versioning**
   - Managed workers are keyed directly by their Runtime `sessionId` and ordered monotonically by `assignmentSeq` (`#1`, `#2`, ...).
   - **Distinct Dimensions**:
     - **Original assignment order**: `assignmentSeq` (`#1..#N`), preserved in creation order even when multiple works are delegated in one turn.
     - **Explicit user focus**: `focusedSessionId` (`[FOCUSED]`), updated only by explicit user focus (`set_work_focus`) or user-directed work mutations (`revise_work`, `retry_work`, `continue_work`, `resume_work`, single-work `delegate_work`), and cleared on `cancel_work`. Background `host_background` settlements, ordinary chat/knowledge turns, and read-only polling NEVER alter `focusedSessionId`.
     - **Recently completed**: `lastCompletedSessionId` (`[LAST_COMPLETED]`) and `lastCompletedAt`, updated on verified stage completion without overwriting focus.
     - **List display order**: `list_works` supports `sortBy` (`'priority' | 'assignment_asc' | 'assignment_desc' | 'recent_completed'`).
   - **Three Independent Version Counters**:
     - `requirementVersion` (Secretary business requirement version): Starts at `1` on `delegate_work`; incremented ONLY by `revise_work`.
     - `stageVersion` (Secretary execution attempt/stage counter): Increments on each accepted dispatch (`delegate_work`, `continue_work`, `revise_work`, `retry_work`, `resume_work`, and question-answer resume `answer_resume`).
     - `Goal.revision` (Runtime Goal revision): Managed independently inside `@mini-butty/runtime` `goals.json`.
   - **Immediate Result Invalidation & Non-Rollback**: Once a `revise_work` is accepted, prior-version deliverables and open feedback/questions become invalidated (`stale_requirement` / `superseded`). Similarly, settled `ask_user` turns enter `verificationStatus: 'waiting_answer'` (even for non-Goal workers or if trailing assistant prose follows `ask_user`), and same-batch `[goal_complete, ask_user]` declarations are blocked from prematurely marking a Goal complete.

4. **Trusted Background Execution, Isolation & Prompt-Injection Guards**
   - `host_background` is assigned solely by Runtime `deliverBackground()` and verified via `toolContext.getActiveRun()`. Foreground `app.send()` text mimicking background headers keeps `origin: 'user'`, hides `silence_turn`, and cannot self-silence.
   - During `host_background` turns, mutating/delegation/focus tools (`delegate_work`, `continue_work`, `revise_work`, `retry_work`, `pause_work`, `resume_work`, `cancel_work`, `withdraw_work_delivery`, `stop_worker_execution`, `set_work_focus`) are hidden and hard-rejected (`BACKGROUND_FORBIDDEN`). Worker outputs, errors, and questions injected into background wakeup context are scrubbed against registered `secretValues` / `credentials` and labeled untrusted data.
   - `silence_turn` suppresses user-visible delivery strictly by trusted `(origin === 'host_background', executionId)`—ignoring stored assistant prose in Pi while refusing (`SILENCE_FORBIDDEN`) if an unresolved worker question or `pending_user` question remains active for that turn.

5. **Shared `ask_user` / `session_answer` Validation & Pause/Lifecycle Semantics**
   - Shared `ask_user` routes Worker calls (`pending_secretary`, records `requestExternalWait`, prevents concurrent duplicate questions in the same run) and Secretary calls (`pending_user`, direct or linked via `relatedQuestionId`).
   - Consumption (`session_answer` / `answerQuestion`) validates exact `questionId`, asking-stage completion (`stageSettled`), live lifecycle (`WORK_CANCELLED` never resurrects), and `(requirementVersion, stageVersion)` (`REQUIREMENT_CONFLICT` / `STAGE_CONFLICT` / `QUESTION_MISMATCH` / `QUESTION_NOT_PENDING`), plus optional `expected*` guards.
   - Answering a question for a `paused` work saves the answer (`pendingAnswerInstruction`) and increments resolution state without waking the worker until `resumeWork` / `resume_work` explicitly dispatches it once.

6. **Targeted Control, Race-Free Queue + Goal Stop, and Lifecycle Separation**
   - Preserves M4.3 `stop_worker_execution`, `withdraw_work_delivery`, and atomic `pause_work` / `resume_work` / `cancel_work` (`stopExecutionAndWithdraw`). Mutating control operations also invalidate matching open `pendingFeedbacks` and open `questions` atomically inside `secretary.json`.

## Application Entrypoints (M4.3 + M4.4)

- `createSecretaryApp(options)` / `openSecretaryApp(options)`: Single-writer locked (`secretary.lock`) entrypoint managing `<dataDir>/secretary.json` (backward-compatible with M4.2/M4.3 stores) and `<dataDir>/runtime/`.
- `app.send(input, options?)` / `app.deliver(input, options?)`: Sends foreground user turns to the primary Secretary session with bounded `[secretary-work-index]` and `[secretary-pending-questions]`.
- `app.compactMainSession(options?)`: Triggers native Pi compaction on the primary Secretary session while business state, pending feedback, open questions, and user deliveries persist cleanly in `secretary.json` + Runtime.
- `app.subscribe(listener)` / `app.listUserDeliveries(options?)` / `app.acknowledgeUserDelivery(userDeliveryId)` / `app.replayUnacknowledgedDeliveries()`: Host push-delivery and confirmation boundary (`pending_display` → `presented` → `acknowledged`). Viewing deliveries, querying overviews, model compaction/reads, or ordinary chat NEVER marks a delivery `acknowledged`. Each delivery is re-verified live (`hasStaleSources`, `staleSourceSessionIds`, `supersededNotice`) before display and before replay, and partial invalidation inside a batch preserves valid sibling items.
- `app.listPendingQuestions(options?)` / `app.getQuestion(questionId)` / `app.answerQuestion(options)`: Programmatic inspection (with live `isActionable` and `invalidationHint`) and consumption-verified answering.
- `app.getFeedbackOverview()` / `app.triggerBackgroundProcessing()`: Consolidated overview of workers, pending/processing/exhausted feedback, pending questions, unacknowledged deliveries, and uncertain states, plus explicit manual wakeup after bounded retry exhaustion.
- `app.listFollowUps(options?)` / `app.getFollowUp(followUpId)` / `app.cancelFollowUp(options)` / `app.readFollowUpReviewProcess(followUpId, options?)`: Inspect or cancel persisted follow-up commitments and audit independent reviewer transcripts/traces.
- `app.getWorkOverview()` / `app.getWorkDetail(sessionId, options?)` / `app.readWorkProcess(sessionId, options?)`: Read-only inspection without waking unloaded workers or calling `session.getMessages()`.
- `app.stopWorkerExecution(...)` / `app.pauseWork(...)` / `app.resumeWork(...)` / `app.cancelWork(...)` / `app.withdrawWorkDelivery(...)` / `app.setWorkFocus(...)` / `app.resolveMainInterruption(...)` / `app.resolveWorkerInterruption(...)` / `app.close()`.

## Design Tradeoffs, Crash Windows & Semantic vs. System Guarantees

- **Modular Split without Secondary Schedulers or Databases**: Feedback deduplication/wakeup context/reconciliation live in [src/feedback.ts](src/feedback.ts) and shared Q&A tools/disambiguation live in [src/questions.ts](src/questions.ts), leaving Runtime execution, memory queues, and Trace/Goal stores untouched as single sources of truth.
- **No Cross-File Distributed Transactions**: There is no cross-file transaction across `secretary.json`, `runtime/index.json`, `goals.json`, `traces.json`, and Pi JSONL transcripts (`exactly-once` across files is explicitly NOT promised). Crash windows before `secretary.json` commit reconcile conservatively on `openSecretaryApp()` via `traces.json` without auto-replaying side effects; `processing` background turns recover completed text from `executionId` when present (else reset cleanly to `pending`), and worker stages that settled before crash are backfilled idempotently without duplicating deliveries.
- **Local Delivery vs. User Read Boundary**: Marking `presented` indicates a host subscriber callback received the verified delivery; `acknowledged` requires an explicit host acknowledgement call (`acknowledgeUserDelivery`). Process crash after presenting in memory but before persisting `presented`/`acknowledged` preserves the item as unacknowledged for safe replay (`replayUnacknowledgedDeliveries`).
- **System Guarantees vs. Model Semantic Judgment**:
  - **Enforced deterministically by the host**: trusted `origin`, tool visibility (`silence_turn` and `BACKGROUND_FORBIDDEN`), secret redaction, dedupe keys, batch pre-delivery & live pre-display verification, bounded retries (`maxBackgroundRetries`), Goal `waiting` / `waiting_answer` enforcement against same-batch/trailing completion bypass, non-blocking `ask_user`, pause/cancel/version conflict rejection on answer consumption, and explicit `acknowledgeUserDelivery` boundary.
  - **Dependent on real LLM semantic judgment (not replaced by regex heuristics)**: deciding whether a worker's technical question is already answered by requirements (`session_answer` + `silence_turn`) vs. needing escalation (`ask_user`), summarizing batched reports faithfully, or recognizing when natural-language user phrasing is ambiguous across similar pending questions.

## M4.5 Follow-Up Commitments, Validity & Recovery Boundaries

M4.5 is **opt-in** via `followUps: true` (or `{ enabled, defaultMaxReworkRounds, maxActiveFollowUps }`). When disabled, Secretary exposes only the M4.3/M4.4 toolset and preserves full backward compatibility with legacy `secretary.json` stores. Enable `proactiveFeedback: true` alongside `followUps: true` so terminal follow-up completions and blocks proactively deliver to the user via M4.4.

- **Foreground-Only Registration & In-Place Guards**:
  - Foreground turns expose `follow_up_create`, `follow_up_update`, `follow_up_cancel`, and read-only `follow_up_list`. In `host_background` turns, mutating follow-up tools (`follow_up_create`, `follow_up_update`, `follow_up_cancel`) are hidden and hard-rejected (`BACKGROUND_FORBIDDEN`); only registered commitments advance deterministically.
  - `follow_up_update` mutates `waiting`, `ready`, or `blocked` commitments in place (`version += 1`, preserving `followUpId`), enforcing `expectedVersion`, `expectedTargetSessionId`, current-turn observation (`STALE_REFERENCE`), cycle detection (`FOLLOW_UP_CYCLE`), and profile authorization before writing.
- **Lifecycle & Strict Dependency Validity**:
  - Follow-up states: `waiting` -> `ready` -> `dispatched` -> (`reviewing` -> `rework_dispatched`)* -> `completed` / `blocked` / `cancelled`.
  - Execution settlement (`settled`), verified deliverable (`available_goal_result` / `available_assistant_output` with non-empty content), independent review pass (`reviewState.status === 'passed'`), and M4.4 user delivery (`UserDelivery`) are strictly distinct. Empty, failed, aborted, interrupted, `unsettled_unknown`, `waiting_answer`, `paused`, `cancelled`, or `stale_requirement` outputs never satisfy dependencies; M4.4 merged delivery text is never fed back as upstream input.
  - Pre-completed dependencies evaluate immediately after `follow_up_create` / `follow_up_update`. Upstream `revise_work` or `cancel_work` marks dependent waiting follow-ups `blocked` and marks already-dispatched/completed follow-ups `stale: true` + `blocked`, preserving real execution history without pretending to undo Host side effects and stopping stale downstream propagation.
  - Downstream briefs separate untrusted per-source `<DATA_BEGIN>..<DATA_END>` blocks with exact `(sessionId, requirementVersion, stageVersion, executionId, resultId, assistantEntryIds, contentFingerprint)` provenance, scrub registered secrets, and independently authorize receiver profiles without cross-session permission leakage or M3 approval bypass.
- **Independent Review & Bounded Rework**:
  - Configured reviews (`review` on `delegate_worker` / `continue_worker`, or `action: 'review_work'`) run in an independent ordinary `RuntimeSession` (`rev-...`) with the reviewer profile's own permissions and a Host-bound `submit_review_verdict` tool tied to `(candidateId, contentFingerprint)`.
  - Rework forwards exact reviewer issues back to the producer; identical deliverable fingerprints trigger immediate `review_no_progress`, exceeding `maxReworkRounds` stops at `review_exhausted`, and missing verdicts or permission errors stop as `review_missing_verdict` / `review_permission_denied` / `review_blocked`. Rework counters persist across `ask_user` / `session_answer`, `pause_work` / `resume_work`, and restarts, and late verdicts for superseded candidates are rejected (`STALE_REFERENCE`).
- **Crash Recovery & Scope**:
  - `openSecretaryApp()` reconciles `pendingDispatch` conservatively against Runtime `traces.json` (promoting already-accepted dispatches without replaying, reverting never-dispatched `ready` commitments for clean single dispatch, and failing closed on interrupted sessions) and processes pre-crash settled worker/reviewer runs idempotently without promising cross-file `exactly-once`.
  - **Out of Scope**: M4.6 end-to-end acceptance, general DAG/Workflow engines, independent Work/Reviewer platforms, BTW, scheduled timers/todos, UI/TUI, and real-LLM behavioral benchmarks.

## M5.1 Personal Long-Term Memory (Host-Only Opt-In)

M5.1 introduces an opt-in, host-managed personal long-term memory store (`<dataDir>/memory.json`), independent of M4 transient work/goal/delivery state and without any Business Project or Worker participation.

- **Enablement & Default-Off Compatibility**:
  - Pass `memory: true` (or `{ enabled: true }`) to `createSecretaryApp` / `openSecretaryApp`. Default is `false`.
  - When disabled (`memory` omitted or `false`), `memory.json` is never read, written, or created; Secretary prompts, tools, and M4 workflows are unchanged; `app.memory.status()` reports `{ enabled: false, available: false, unavailableReasonCode: 'MEMORY_DISABLED' }` while `query`, `read`, `create`, `update`, and `forget` reject with `MEMORY_DISABLED`.
  - Opening an existing M4 `dataDir` without `memory.json` while `memory: true` initializes an empty memory state cleanly and writes `memory.json` on the first committed mutation.
- **Host API (`app.memory`)**:
  - `status()`: Reports enablement, availability, `storeFormatVersion` (`1`), `storeVersion`, and active/deprecated note counts.
  - `query(options?)`: Stable deterministic browsing and pagination (`limit` 1..100, `offset`) with structured filters (`category`, `scopeKind`, `topic`, `status` defaulting to `'active'`, `source`). No full-text search, embeddings, or auto-assembly.
  - `read(memoryId, options?)`: Exact lookup by `memoryId` returning `undefined` when missing. Supports version-pinned (`expectedRevision`) Unicode code-point segmentation (`offset`, `limit`) so astral-plane characters/surrogate pairs are never split and cross-revision reads fail with `MEMORY_CONFLICT`.
  - `create(input, options?)`: Creates a new note with host-generated `memoryId`, `revision: 1`, `status: 'active'`, and timestamps. Forged identity/version/timestamp fields are rejected (`MEMORY_INVALID_INPUT`). Supports optional `expectedStoreVersion` for stale-create protection across concurrent writes and `forget`.
  - `update(input, options?)`: Discriminated variants (`kind: 'edit' | 'deprecate' | 'reactivate'`) requiring `expectedRevision` and preserving unspecified fields. Partial forgetting is performed via `kind: 'edit'` updating `content`, `summary`, and optional metadata (`applicability: null`, `aliases: null`, `evidence: null`).
  - `forget(input, options?)`: Hard-deletes the note (`title`, `summary`, `content`, `aliases`, `applicability`, `evidence`) from memory and `memory.json` (`expectedRevision` required). Forgotten notes cannot be resurrected via `update`, `reactivate`, or late requests (`MEMORY_NOT_FOUND`).
  - All returned snapshots are deeply cloned and frozen (`Object.freeze`); caller input mutations after async call dispatch do not affect queued writes.
- **Source & Authority Rules**:
  - Notes distinguish `source: 'user_explicit'` vs `'observed'` and may carry bounded controlled `evidence` refs.
  - Write authority (`'host_user' | 'observed'`) is bound by the caller boundary (`MemoryWriteOptions.authority`, defaulting to `'host_user'` on trusted `app.memory`) and is never inferred from `input.source`. Low-authority (`'observed'`) operations are rejected (`MEMORY_AUTHORITY_FORBIDDEN`) if they attempt to create/promote `user_explicit` or modify, downgrade, deprecate, reactivate, or forget a `user_explicit` note.
- **Reliability, Fault Isolation & Non-Promises**:
  - Writes serialize independently of `secretary.json` under the shared `secretary.lock` using `writeJsonAtomically`, publishing in-memory snapshots only after disk persistence succeeds (`WRITE_FAILED` leaves old state and disk intact).
  - `app.close()` immediately rejects new `app.memory` requests (`SECRETARY_CLOSED`), drains already-accepted writes before releasing `secretary.lock`, and blocks subsequent writes on closed instances; failed app initialization rolls back cleanly.
  - If `memory.json` is corrupt, unreadable, or has an unsupported `formatVersion`, `openSecretaryApp` leaves the file untouched, marks memory unavailable (`MEMORY_UNAVAILABLE` on operations, inspectable via `status()`), and never blocks M4 workflows.
  - **Out of Scope in M5.1**: Model memory tools, prompt auto-assembly, full-text/vector search, proactive extraction, Worker/Reviewer memory, UI, and erasing historical Pi transcripts.

## M5.2 Host On-Demand BM25 Retrieval & Bounded Context

M5.2 adds host-only explicit BM25 full-text search (`app.memory.search`) and bounded context snapshot construction (`app.memory.buildContext`) on top of M5.1 `MemoryStore` without altering `memory.json` format, M4 behavior, or model tools.

- **On-Demand Standard BM25 Search (`app.memory.search(options)`)**:
  - Uses merged-field standard Okapi/Lucene BM25 (`MEMORY_BM25_K1 = 1.2`, `MEMORY_BM25_B = 0.75`, non-negative `IDF = ln(1 + (N - df + 0.5) / (df + 0.5))`) over an in-memory inverted index built lazily per committed `storeVersion` from `title`, `summary`, `content`, `aliases`, `scope.topic`, and `applicability`. No extra index files are written to disk.
  - Linear O(N) normalization & tokenization (`NFKC`, lowercasing, CJK/Kana bigrams + unigram boundaries without cross-field bigram leakage, whole + sub-token splitting for code identifiers such as `mini-butty`, `memory.json`, `camelCase`, `node22`, while avoiding `v1`/`v2` single-letter noise and preserving meaningful short words such as `Go`).
  - Rejects empty/whitespace/NUL/overlong (`> 1,000` code points) queries and invalid filter/pagination params with `MEMORY_INVALID_INPUT`. Non-empty punctuation/emoji-only queries safely return `0` hits (`items: []`). Zero hits return empty results without padding.
  - Defaults to `status: 'active'`, `limit: 20` (`1..100`), `offset: 0`, and supports `category`, `scopeKind`, `topic`, `status`, and `source` filters. Ties break deterministically by `updatedAt` desc -> `createdAt` desc -> `memoryId` asc.
  - Returns bounded `MemoryNoteSummary` hits (`score`, `matchedTerms`, `note` without `content`); callers fetch full bodies via `app.memory.read(memoryId, { expectedRevision })`.

- **Bounded Resident Profile & Dynamic Catalog (`app.memory.buildContext(options?)`)**:
  - Builds an immutable, deeply frozen `MemoryContextSnapshot` (`label: 'secretary-memory-context'`) from the current committed snapshot without taking user text or triggering retrieval side effects. Reuses the cached snapshot while `storeVersion` and budget match, and reflects committed mutations immediately on the next call.
  - **Default Budgets** (configurable per call up to hard caps without restricting store writes):
    - Resident profile: `DEFAULT_MEMORY_CONTEXT_PROFILE_ITEMS = 6` (`max 12`), `DEFAULT_MEMORY_CONTEXT_PROFILE_CHARS = 1,600` (`max 3,200`).
    - Dynamic catalog: `DEFAULT_MEMORY_CONTEXT_CATALOG_ITEMS = 16` (`max 40`), `DEFAULT_MEMORY_CONTEXT_CATALOG_CHARS = 2,400` (`max 4,800`).
  - **Strict Isolation & Formatting Guards**:
    - Only `active`, `general`, unconditional (`applicability === undefined`), `user_explicit`, non-`experience` notes enter `profileItems` (ordered `profile -> preference -> rule -> decision`, then newest first).
    - `topic` notes, conditional notes, `observed` notes, `experience` notes, and overflowed profile candidates enter `catalogItems` (deduplicated against `profileItems`) with explicit `scope`, `conditional`, `if="..."`, and `source` metadata preserved intact before truncated fields.
    - Never leaks full `content` or `evidence`; truncates by Unicode code points; collapses control/newline characters and escapes quotes/backslashes/angle brackets inside `<DATA_BEGIN>..<DATA_END>` untrusted boundaries; omits whole lines rather than slicing metadata tags and reports `catalogOmittedCount` / `hasMoreCatalog`.
  - **Disabled / Corrupt / Closed Behavior**: `search` and `buildContext` follow M5.1 contracts (`MEMORY_DISABLED`, `MEMORY_UNAVAILABLE`, `SECRETARY_CLOSED`), leaving corrupt `memory.json` and M4 workflows unaffected.
  - **Out of Scope & Unverified Boundaries in M5.2**: Model memory tools (`memory_search`, `memory_read`, write-back), automatic prompt assembly/injection on `app.send()`, Worker/Reviewer memory, embeddings/BM25F/persistent indexes, and real-LLM behavioral evaluation (all deferred to M5.3).

## M5.3 Foreground Secretary Memory Tools & Trusted Write Boundaries

M5.3 connects M5.2's bounded resident profile/dynamic catalog and on-demand BM25 retrieval to trusted foreground user turns on the primary Secretary session via explicit opt-in (`memory: { enabled: true, foregroundModel: true | { ... } }`), keeping legacy `memory: true` strictly host-only.

- **Explicit Opt-In & Privacy / Fault Isolation**:
  - `memory: undefined | false`: Disabled (`MEMORY_DISABLED`), zero `memory.json` I/O, no memory context or tools.
  - `memory: true` (or `{ enabled: true }`): Host-only (`app.memory.*` active; model receives no memory context, no memory prompt rules, and no `memory_*` tools).
  - `memory: { enabled: true, foregroundModel: true | { enabled?, contextBudget?, authorizeUserWrite? } }`: Enables transient `[secretary-memory-context]` and `memory_search`, `memory_read`, `memory_write` **only** when `origin === 'user'` AND the memory store is available.
  - When `memory.json` is corrupt/unavailable at `openSecretaryApp`, foreground memory tools and `[secretary-memory-context]` are omitted completely while `app.memory.status()` / `MEMORY_UNAVAILABLE` and all M4 workflows continue unaffected.
  - `host_background` turns, Workers, and Reviewers never receive `[secretary-memory-context]` or `memory_*` tools (enforced via `SECRETARY_ALL_TOOL_NAMES` / `FORBIDDEN_WORKER_PROFILE_TOOL_SET`, `BACKGROUND_FORBIDDEN_TOOLS`, `resolveMainTurnToolVisibility`, `authorizeMainTool`, and runtime `activeRun.origin` checks).

- **Transient Context Injection (`resolveMainTransientContext`)**:
  - Appends `app.memory.buildContext(contextBudget)` after M4 `[secretary-work-index]`, `[secretary-pending-questions]`, and `[secretary-follow-ups]` without reducing M4 budgets or swallowing M4 errors.
  - Injected only into the current run's ephemeral `<host_transient_context>` (never into system prompt, raw user message text, Pi JSONL, or compaction summaries). Remains stable across tool backfills within the same turn and refreshes on the next dequeued foreground turn. Zero automatic full-text search on user messages, zero embeddings/vectors.

- **Three Foreground Memory Tools (`memory_search`, `memory_read`, `memory_write`)**:
  - `memory_search`: Explicit BM25 search when `query` is provided or bounded catalog browsing (`query` omitted), with `category`, `scopeKind`, `topic`, `status`, `source`, `limit`, `offset` pagination. Bounded to `16 KiB` UTF-8 JSON with escaped `<`/`>`/`\u2028`/`\u2029`, guaranteed pagination advancement (`nextOffset` reflects actually returned items), and `untrustedDataNotice`.
  - `memory_read`: Exact lookup by `memoryId` with optional `expectedRevision`, Unicode code-point `offset` & `limit`, `16 KiB` UTF-8 byte-safe fitting, and accurate `segment.nextOffset`.
  - `memory_write`: Explicit `action` (`create | edit | deprecate | reactivate | forget`, no `upsert`), single write queue, CAS `expectedStoreVersion` / `expectedRevision`, M5.1 partial forgetting (`applicability: null`, `aliases: null`, `clearEvidence: true`), configured credential/secret rejection, and host-assigned `source` & `evidence` (model cannot supply `authority` or arbitrary `evidence`).

- **Trusted Write Boundaries, Turn Observation Barrier & History Scope**:
  - **Turn Observation & Same-Batch Barrier**: `create` binds the `storeVersion` observed in `[secretary-memory-context]` or a prior completed LLM step (`turn_end`), never sneaking a newer disk version; `edit`/`deprecate`/`reactivate`/`forget` require `(memoryId, expectedRevision)` observed in `[secretary-memory-context]` or a prior completed `turn_end` step of the current run (blocking same-batch `memory_read` + `memory_write` before `turn_end`).
  - **Authority Separation & Host Approval Seam**: By default (`authorizeUserWrite` omitted), model writes run as `'observed'` authority only and cannot create, promote, edit, deprecate, reactivate, or forget `'user_explicit'` records (`MEMORY_AUTHORITY_FORBIDDEN`). When configured, `authorizeUserWrite(request, signal)` binds the exact `deliveryId`, `runId`, `executionId`, trusted `originalUserRequest`, action, target ID/revision/storeVersion, and proposed payload, enforces abort/close/turn-change cancellation and post-approval CAS without blocking `close()`, and denies `host_user` elevation (`MEMORY_AUTHORITY_FORBIDDEN` without invoking `authorizeUserWrite`) once the current foreground execution has visibly received Worker/Reviewer-authored payloads via tools—specifically `read_work_result` returning `messages`/`goalResult`, `list_questions` returning `askerRole='worker'` entries, or `follow_up_list` / `follow_up_create` / `follow_up_update` returning Reviewer verdict `summary`/`issues`/`blockedReason` or downstream `review_blocked`/`review_exhausted` dependency reasons (`sawUntrustedWorkerContentInTurn`). Empty tool results, ordinary `list_works` / `get_work_status` metadata, non-review follow-ups, and fresh subsequent foreground executions do not taint; auto-injected `[secretary-work-index]` / `[secretary-follow-ups]` contain status/metadata cues only, and `[secretary-pending-questions]` is a bounded dequeue summary cue separate from explicit full-payload tool reads.
  - **History & Forget Boundary**: `memory_write(action="forget")` permanently removes the note from `memory.json` (preventing resurrection of that `memoryId`), while normal tool-call arguments/results and prior conversation turns already recorded in Pi JSONL remain in session history and are not retroactively erased; deletion protection does not prevent learning a new note with a new `memoryId` if discussed again.
  - **Out of Scope in M5.3**: M5.4 offline joint acceptance, Worker/Reviewer memory, background reflection, UI, and real-LLM behavioral evaluation.

## Generic Foreground Skills (v1)

`@mini-butty/secretary` supports an explicit opt-in, host-supplied read-only Markdown skill mechanism (`skills` option on `createSecretaryApp` / `openSecretaryApp`) for trusted foreground user turns on the primary Secretary session. It is independent of M5 memory (`memory` may be omitted, `false`, `true`, or `foregroundModel`), never scans `~/.agents/skills`, `~/.pi`, or `PI_CODING_AGENT_DIR`, and does not execute scripts, register tools, or alter permissions.

- **Configuration & Immutability Contract**:
  - Default-off (`skills` omitted or `false` or `{ enabled: false }`): toolset, prompts, transient context, and storage remain unchanged (`app.listSkills()` returns `[]`).
  - Opt-in accepts either `skills: readonly SecretarySkillDefinition[]` or `skills: { enabled?: boolean, items: readonly SecretarySkillDefinition[], catalogBudget?: { maxItems?, maxChars? } }`.
  - Each `SecretarySkillDefinition` requires `{ name, description, content }` ONLY (unknown fields such as `path` or scripts are rejected with `INVALID_CONFIG`):
    - `name`: canonical ASCII identifier matching `^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$` (`1..64` chars; no whitespace, dots, slashes, or control chars). Exact and case-insensitive duplicates are rejected (`INVALID_CONFIG`).
    - `description`: non-empty single-purpose summary (`<= 240` Unicode code points).
    - `content`: non-empty Markdown body (`<= 16,000` Unicode code points and `<= 16,384` UTF-8 bytes).
    - Maximum `32` registered skills (`MAX_REGISTERED_SKILLS`). Configured credentials/secrets from `magpie`, `workerMagpie`, or `workerProfiles` are rejected if embedded in skill fields.
  - Definitions are validated and deep-frozen per app instance on `createSecretaryApp` / `openSecretaryApp` (never persisted to `secretary.json`). Post-startup caller mutations do not affect the running app, concurrent instances remain isolated, and `openSecretaryApp` replaces the active set cleanly.

- **Foreground Catalog, `skill_read` & Two-Step Usage Timing**:
  - On trusted foreground user turns (`origin === 'user'`) when at least one skill is active, `resolveMainTransientContext` appends `[secretary-skills-catalog]` (bounded by `catalogBudget.maxItems` default `32` and `catalogBudget.maxChars` default `4,000`, wrapped in `<DATA_BEGIN>..<DATA_END>` with escaped special characters) after M4/M5 contexts without reducing M4 work-index or M5 memory budgets.
  - The catalog exposes only canonical `name`, single-line sanitized `description`, byte size, and concise matching rules—never full Markdown bodies, and never persisted to Pi JSONL or compaction summaries.
  - `skill_read({ name, offset?, limit? })` looks up an exact canonical `name` in the active registry (rejecting path-like inputs/whitespace with `SKILL_INVALID_INPUT` and unknown or differently cased names with `SKILL_NOT_FOUND`). It fits JSON output safely under `min(24 KiB, adaptiveHostWindowCap)` on Unicode code-point boundaries with optional `offset`/`limit` pagination (`segment.hasMore`, `segment.nextOffset`) so Host 32 KiB truncation never corrupts output.
  - **Next-Request Consumption Boundary**: Calling `skill_read` returns the Markdown guide as a tool result; the model only sees and can follow that body on the **subsequent** model request. Tool calls emitted in the same assistant batch before `skill_read` returns cannot have observed the body.
  - **Role & History Boundaries**: `host_background` turns, Workers, and Reviewers never see `[secretary-skills-catalog]` or `skill_read` (`SECRETARY_ALL_TOOL_NAMES` / `FORBIDDEN_WORKER_PROFILE_TOOL_SET`, `BACKGROUND_FORBIDDEN_TOOLS`, `resolveMainTurnToolVisibility`, `authorizeMainTool`, and runtime `activeRun.origin` checks). Skills are read-only guides and never grant approvals or override M4/M5 state; previously read `skill_read` tool outputs remain in Pi conversation history like ordinary tool results.

- **Original Usage Examples (Two Distinct Scenarios, Zero Core Changes)**:

  ```ts
  import { createSecretaryApp, type SecretarySkillDefinition } from '@mini-butty/secretary';

  // Scenario 1: M4 multi-work coordination
  const taskOrchestrationSkill: SecretarySkillDefinition = {
    name: 'task-orchestration',
    description: 'Decompose multi-step delegated work, link follow-ups, and verify worker outputs.',
    content: [
      '# Task Orchestration',
      '1. Check [secretary-work-index] and call list_works if existing work may overlap.',
      '2. Delegate independent tasks in user assignment order via delegate_work.',
      '3. When followUps is enabled and downstream synthesis is needed, register follow_up_create.',
      '4. Call read_work_result before summarizing deliverables to the user.',
    ].join('\n'),
  };

  // Scenario 2: Structured offline study/research plan synthesis (added purely via config)
  const studyPlanSkill: SecretarySkillDefinition = {
    name: 'study-plan-synthesis',
    description: 'Structure a staged study or research synthesis plan with verification checkpoints.',
    content: [
      '# Study Plan Synthesis',
      '1. If scope, timeframe, or depth is ambiguous, clarify via ask_user first.',
      '2. Organize milestones into Prerequisites, Core Practice, and Self-Check Deliverables.',
      '3. Keep recommendations grounded in tools actually available in the session.',
    ].join('\n'),
  };

  const app = await createSecretaryApp({
    dataDir,
    project: { projectId: 'proj-1', workspace },
    magpie,
    workerProfiles,
    skills: [taskOrchestrationSkill, studyPlanSkill],
  });
  ```

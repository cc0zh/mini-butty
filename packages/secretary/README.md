# @mini-butty/secretary (Stage M4.2 + Increment 1 & 2)

`@mini-butty/secretary` sits above `@mini-butty/runtime` and `@mini-butty/engine` public entrypoints to provide a minimal, recoverable Secretary-to-Worker coordination layer without duplicating Runtime's agent loop, memory FIFO queue, context projection, or introducing an independent Work state machine.

## Architecture & Role Separation

1. **Shared `RuntimeSession`, Role Composition**
   - Both the primary Secretary session and each delegated Worker session are ordinary `RuntimeSession` instances created and opened through `@mini-butty/runtime`'s `SessionRuntime`, reusing Pi's native compaction and `transientContext` projection.
   - **Secretary Role**: Receives ONLY the 6 Increment 1 coordination tools (`session_create`, `session_send`, `session_list`, `session_read`, `session_search`, `session_control`). The legacy standalone `read_work_result` model tool has been removed; Host verification and controlled result reading remain intact inside `session_read(view="result")` and `app.getWorkDetail()`. It has NO file, compute, shell, or approval-resolution tools.
   - **Worker Role**: Compiled on-demand from a trusted host `WorkerCapabilityProfile` (`capabilityProfileRef`) with explicit minimal M3 tools (e.g., scoped `read_text_file` + `isolated_compute`). Workers are structurally barred from receiving Secretary coordination tools or self-approval capabilities.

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

## Secretary Model Tools (Increment 1 & 2)

1. `session_create` _(user-turn only)_: Create and asynchronously dispatch a new managed Worker session (returns immediately upon queue/start acceptance; never waits for Worker completion inside the tool).
2. `session_send`: Send an instruction asynchronously to an existing managed Worker session with `mode`: `"followup"` (default, continues/reworks under existing requirement), `"supplement"` _(user-turn only, appends constraint and advances `requirementRevision`)_, or `"revise"` _(user-turn only, replaces effective requirement, cancels obsolete running/queued work on that session only, and advances `requirementRevision`)_. When paused, user-turn calls hold only the latest pending requirement until resumed. In a `BACKGROUND_REVIEW` turn, only `mode="followup"` is allowed for the target work within `maxAutoFollowUps`.
3. `session_list`: Bounded read-only lookup/filtering of managed works with `orderBy: "assignment"` (default, preserving original `#1`, `#2` dispatch order regardless of async completion order) or `"active"`. Never wakes unloaded workers or modifies goals.
4. `session_read`: Unified read-only inspection of authorized sessions (`view="result"` default for host-verified current-stage outcome, `requirementHistory`, `toolFailures`, and `freshness`; `view="status"` without waking; `view="messages"` with `beforeEntryId` or `aroundEntryId` for adjacent context; `view="message"` with `entryId` + `offset` for truncation continuation; `view="traces"` with byte-bounded valid-JSON pagination via `traceOffset`/`traceMaxBytes`).
5. `session_search`: On-demand read-only keyword search across authorized visible history, including pre-compaction main session entries, >20,000-code-point messages (via `readSessionMessage` continuation), and managed worker sessions, excluding both active user-prompt and active background-event self-hits, and tagging source/trust (`main_session`, `worker_session`, `background_event`).
6. `session_control` _(user-turn only)_: Scoped control for one managed work: `action="pause"` (pauses active run/queue/reviews/Goal and holds pending requirements), `action="resume"` (resumes paused work and executes the latest pending requirement once), `action="cancel"` / `"stop_work"` (cancels work and suppresses late results consistently before and after reopen), `action="withdraw_delivery"` (cancels one queued `deliveryId` while preserving still-valid predecessor stage of the same `requirementRevision`), or `action="stop_execution"` (exact active `executionId`).

## Event-Driven Background Review & Silent Delivery

- By default (`autoReview: true`), when a managed worker stage settles (including only the final hop of a `goalAutoContinuation` chain), the Host schedules a `BACKGROUND_REVIEW` turn on the same primary Secretary session via Runtime's FIFO queue (no extra loop or polling).
- The wake-up prompt omits the raw worker output body so the Secretary inspects via `session_read(view="result")` before acting.
- Ephemeral `transientContext` injects `secretary-turn-authority` (`USER_TURN` vs `BACKGROUND_REVIEW`), `secretary-review-target`, and `secretary-work-index` right before execution.
- Replying with `NO_REPLY` (or calling `session_send` to continue the work) stays silent without emitting a premature `work_delivered` event.
- Non-silent replies from an active, current, undelivered `BACKGROUND_REVIEW` turn persist a `SecretaryDeliveryRecord` (`app.getDeliveries()`) and emit `{ type: 'work_delivered', delivery }` via `app.subscribe()`. Stopped, stale, or already-delivered targets are suppressed.

## Application Entrypoints

- `createSecretaryApp(options)` / `openSecretaryApp(options)`: Single-writer locked (`secretary.lock`) entrypoint managing `<dataDir>/secretary.json` and `<dataDir>/runtime/`.
- `app.subscribe(listener)` / `app.getDeliveries(options?)`: Observe and read persisted proactive delivery records and status/review events.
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

## M4.2 Scope Boundary (Out of Scope)

- Multi-work semantic disambiguation / dynamic revision pause-replace (M4.3)
- Proactive push feedback & shared `ask_user` routing (M4.4)
- Follow-up orchestration (M4.5)
- Long-term Memory / Skills, Steer, BTW, UI, and full-text search

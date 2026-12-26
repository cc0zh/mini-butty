# @mini-butty/secretary (Stage M4.3)

`@mini-butty/secretary` sits above `@mini-butty/runtime` and `@mini-butty/engine` public entrypoints to provide a minimal, recoverable Secretary-to-Worker coordination layer without duplicating Runtime's agent loop, memory FIFO queue, context projection, or introducing an independent Work state machine.

## Architecture & Role Separation

1. **Shared `RuntimeSession`, Role Composition**
   - Both the primary Secretary session and each delegated Worker session are ordinary `RuntimeSession` instances created and opened through `@mini-butty/runtime`'s `SessionRuntime`, reusing Pi's native compaction and `transientContext` projection.
   - **Secretary Role**: Receives ONLY the 13 M4.3 coordination tools (`delegate_work`, `list_works`, `get_work_status`, `read_work_result`, `continue_work`, `revise_work`, `retry_work`, `pause_work`, `resume_work`, `cancel_work`, `withdraw_work_delivery`, `stop_worker_execution`, `set_work_focus`). It has NO file, compute, shell, or approval-resolution tools.
   - **Worker Role**: Compiled on-demand from a trusted host `WorkerCapabilityProfile` (`capabilityProfileRef`) with explicit minimal M3 tools (e.g., scoped `read_text_file` + `isolated_compute`). Workers are structurally barred from receiving Secretary coordination tools or self-approval capabilities.

2. **Re-authorization on Reopen (Zero Persisted Permission/Secret Snapshots)**
   - Disk persistence (`<dataDir>/secretary.json`) stores only `capabilityProfileRef`, never tool allowlists, credentials, or policy objects.
   - On `openSecretaryApp()` and subsequent `continue_work` / `revise_work` / `retry_work` / `resume_work`, the Host re-verifies `projectId`/`workspace` ownership and resolves `capabilityProfileRef` against the current trusted `workerProfiles` registry (fail-closed with `PROFILE_NOT_AUTHORIZED` if removed or unauthorized) and applies current Runtime `approval` rules without privilege escalation.

3. **Multi-Work Disambiguation, Ordering, Focus, and Business vs. Execution Versioning**
   - Managed workers are keyed directly by their Runtime `sessionId` and ordered monotonically by `assignmentSeq` (`#1`, `#2`, ...).
   - **Distinct Dimensions**:
     - **Original assignment order**: `assignmentSeq` (`#1..#N`), preserved in creation order even when multiple works are delegated in one turn.
     - **Explicit user focus**: `focusedSessionId` (`[FOCUSED]`), updated only by explicit user focus (`set_work_focus`) or user-directed work mutations (`revise_work`, `retry_work`, `continue_work`, `resume_work`, single-work `delegate_work`), and cleared on `cancel_work`. Background worker settlements, ordinary chat/knowledge turns, and read-only polling (`list_works`, `get_work_status`, `getWorkOverview`, `getWorkDetail`) NEVER alter `focusedSessionId`.
     - **Recently completed**: `lastCompletedSessionId` (`[LAST_COMPLETED]`) and `lastCompletedAt`, updated on verified stage completion without overwriting focus.
     - **List display order**: `list_works` supports `sortBy` (`'priority' | 'assignment_asc' | 'assignment_desc' | 'recent_completed'`).
   - **Three Independent Version Counters**:
     - `requirementVersion` (Secretary business requirement version): Starts at `1` on `delegate_work`; incremented ONLY by `revise_work` (`mode: 'append' | 'replace'`). `append` programmatically preserves all existing `effectiveRequirement` constraints; `replace` updates `effectiveRequirement` via `updatedRequirement` while keeping `originalRequirement`, trusted `originalUserRequest` (bound from `#activeMainTurn`), and `requirementHistory`.
     - `stageVersion` (Secretary execution attempt/stage counter): Increments on each accepted dispatch (`delegate_work`, `continue_work`, `revise_work`, `retry_work`, `resume_work`). `retry_work` and `continue_work` never alter `requirementVersion` or `effectiveRequirement`.
     - `Goal.revision` (Runtime Goal revision): Managed independently inside `@mini-butty/runtime` `goals.json`.
   - **Immediate Result Invalidation & Non-Rollback**: Once a `revise_work` is accepted, prior-version deliverables become historical only (`verificationStatus: 'stale_requirement'` or `'pending'` / `'paused'` until the latest requirement settles with a verified outcome). Queued, failed, aborted, withdrawn, cancelled, or empty replies never roll back to prior stage outputs. Rejected changes leave original requirements, versions, and active runs intact.

4. **Turn-Observation & Stale-Reference Hard Guards**
   - Every mutating/control model tool enforces: (a) owned worker verification (`#requireOwnedWorker`, rejecting main session, cross-project/workspace, or fuzzy-title-only `sessionId`), (b) current-turn observation (`sessionId` must appear in this turn's `[secretary-work-index]` or `list_works` / `get_work_status` / `delegate_work` responses, rejecting valid-but-unobserved references with `STALE_REFERENCE`), (c) live snapshot-drift checks against the turn-observed `{ requirementVersion, stageVersion, lifecycleStatus }`, and (d) explicit `expectedRequirementVersion` / `expectedStageVersion` / `expectedExecutionId` guards.

5. **Targeted Control, Race-Free Queue + Goal Stop, and Lifecycle Separation**
   - `stop_worker_execution`: M4.1 targeted single-execution cancellation (`stopExecution(expectedExecutionId)`), preserving queued deliveries and rejecting weak IDs (`sessionId`, `deliveryId`, `runId`).
   - `withdraw_work_delivery`: Withdraws a single queued `deliveryId` without stopping the active run or cancelling the whole work.
   - `pause_work` / `resume_work` / `cancel_work`: Operates on the whole work. Transitions Runtime Goal first (failing safely if Goal mutation conflicts), then uses Runtime's atomic `stopExecutionAndWithdraw` primitive to withdraw old queued deliveries, cancel armed `goalAutoContinuation`, and stop active/pre-host old runs in a single synchronous turn—preventing queue/continuation race starts while preserving unrelated deliveries and other workers (never calling global `abort()`).
   - `revise_work` on a `paused` work updates `requirementVersion` and sets `deferredExecution: true` without waking the worker; `resume_work` dispatches deferred work **once** (`WORK_NOT_PAUSED` if called again). Cancelled works (`WORK_CANCELLED`) never resurrect across Pi compaction or reopen. Already-entered Host effects are not rolled back and are reported honestly.

## Application Entrypoints

- `createSecretaryApp(options)` / `openSecretaryApp(options)`: Single-writer locked (`secretary.lock`) entrypoint managing `<dataDir>/secretary.json` (backward-compatible with M4.2 stores) and `<dataDir>/runtime/`.
- `app.send(input, options?)` / `app.deliver(input, options?)`: Sends user turns to the primary Secretary session. Bounded `[secretary-work-index]` (including head+tail requirement previews, focus, recently completed, assignment order, and statuses) is assembled right before each turn enters Host execution via Runtime's `resolveTransientContext` hook.
- `app.compactMainSession(options?)`: Triggers native Pi compaction on the primary Secretary session while authoritative business state remains in `secretary.json` + Runtime (immune to compaction summary omissions/misstatements).
- `app.getWorkOverview()` / `app.getWorkDetail(sessionId, options?)`: Read-only overview (with `focusedSessionId`, `lastCompletedSessionId`, `requirementHistory`, `stages`, and verified current result) without waking unloaded workers.
- `app.readWorkProcess(sessionId, options?)`: Read-only sanitized message and trace view via `runtime.readSessionMessages` and `runtime.listExecutionTraces` (never calls `session.getMessages()`).
- `app.stopWorkerExecution(sessionId, expectedExecutionId)` / `app.pauseWork(options)` / `app.resumeWork(options)` / `app.cancelWork(options)` / `app.withdrawWorkDelivery(sessionId, deliveryId)` / `app.setWorkFocus(sessionId)`: Programmatic Host control entrypoints.
- `app.resolveMainInterruption({ strategy })` / `app.resolveWorkerInterruption({ sessionId, strategy })`: Explicit interruption handling without auto-replay.
- `app.close()`: Closes `SessionRuntime`, drains pending delivery settlements, flushes serialized `secretary.json` writes, and releases `secretary.lock`.

## Contracts, Failure & Recovery Boundaries

- **Subscribe Before Pull/Dispatch**: Runtime events are subscribed before startup reconciliation and before any dispatch; fast settlements completing before tool persistence finishes are buffered by `deliveryId` and merged atomically.
- **Startup Reconciliation & Zero Auto-Replay**: On `openSecretaryApp()`, `reconcileSession` runs on the main session and all managed workers, cross-checking `traces.json` (`deliveryId` -> `executionId` -> `assistantEntryIds` / `resultId`, preserving M4.2 `goalAutoContinuation` chains) and `goals.json` against `secretary.json` lifecycle state. Crashed `in_flight` runs become `interrupted`; lost pre-trace pending runs and unexpected Goal/lifecycle mismatches become `unsettled_unknown`; cancelled/paused/deferred works never auto-replay or resurrect on reopen.
- **Known Limits & Uncovered Crash Window**: There is no cross-file transaction across `secretary.json`, `runtime/index.json`, `goals.json`, `traces.json`, and Pi JSONL transcripts (`exactly-once` across files is not promised). Process crash between Runtime `deliver()` acceptance into memory FIFO and `secretary.json` commit leaves no disk record of that queued delivery; crash after `goals.json` commit but before `secretary.json` commit reconciles conservatively on reopen without auto-replay.

## M4.3 Scope Boundary (Out of Scope)

- Proactive push feedback & shared `ask_user` routing (M4.4)
- Follow-up orchestration (M4.5)
- Long-term Memory / Skills, Steer, BTW, UI, and external network integrations

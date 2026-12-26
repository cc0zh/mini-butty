# @mini-butty/secretary (Stage M4.2)

`@mini-butty/secretary` sits above `@mini-butty/runtime` and `@mini-butty/engine` public entrypoints to provide a minimal, recoverable Secretary-to-Worker coordination layer without duplicating Runtime's agent loop, memory FIFO queue, context projection, or introducing an independent Work state machine.

## Architecture & Role Separation

1. **Shared `RuntimeSession`, Role Composition**
   - Both the primary Secretary session and each delegated Worker session are ordinary `RuntimeSession` instances created and opened through `@mini-butty/runtime`'s `SessionRuntime`, reusing Pi's native compaction and `transientContext` projection.
   - **Secretary Role**: Receives ONLY the 6 M4.2 coordination tools (`delegate_work`, `list_works`, `get_work_status`, `read_work_result`, `continue_work`, `stop_worker_execution`). It has NO file, compute, shell, or approval-resolution tools.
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

## Application Entrypoints

- `createSecretaryApp(options)` / `openSecretaryApp(options)`: Single-writer locked (`secretary.lock`) entrypoint managing `<dataDir>/secretary.json` and `<dataDir>/runtime/`.
- `app.send(input, options?)` / `app.deliver(input, options?)`: Sends user turns to the primary Secretary session. The bounded `[secretary-work-index]` is assembled right before each turn enters Host execution via Runtime's `resolveTransientContext` hook (preserving FIFO queueing, idempotency on `deliveryId` retries, and zero conflict pollution when `DELIVERY_CONFLICT` rejects a bad call).
- `app.getWorkOverview()` / `app.getWorkDetail(sessionId, options?)`: Read-only overview and current-stage verified outcome without waking unloaded workers.
- `app.readWorkProcess(sessionId, options?)`: Read-only sanitized message and trace view via `runtime.readSessionMessages` and `runtime.listExecutionTraces` (never calls `session.getMessages()`).
- `app.stopWorkerExecution(sessionId, expectedExecutionId)`: Exposes M4.1 targeted cancellation by exact `executionId`.
- `app.resolveMainInterruption({ strategy })` / `app.resolveWorkerInterruption({ sessionId, strategy })`: Explicit interruption handling without auto-replay.
- `app.close()`: Closes `SessionRuntime`, drains pending delivery settlements, flushes serialized `secretary.json` writes, and releases `secretary.lock`.

## Secretary Model Tools

1. `delegate_work`: Create and asynchronously dispatch a new managed Worker session (returns immediately upon queue/start acceptance; never waits for Worker completion inside the tool).
2. `list_works`: Bounded read-only lookup/filtering of managed works by title, request, sequence, or `sessionId`.
3. `get_work_status`: Read-only live + persisted status for a managed worker (never wakes unloaded workers or modifies Goals).
4. `read_work_result`: Verifies and returns current-stage deliverables (`GoalResult` and/or sanitized assistant output). Falls back to persisted `assistantEntryIds` via `runtime.readSessionMessage` when `executionId` has been evicted from Runtime's 64-entry `traces.json` ring buffer.
5. `continue_work`: Sends follow-up instructions to an existing managed Worker session.
6. `stop_worker_execution`: M4.1 targeted execution cancellation using exact `executionId` (rejects weak IDs like `sessionId`, `deliveryId`, or `runId`).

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

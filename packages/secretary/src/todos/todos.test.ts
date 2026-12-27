import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  MAX_TIMEOUT_DELAY_MS,
  openSecretaryApp,
  type SecretaryApp,
  SecretaryError,
  type SecretaryEvent,
  TODO_STORE_FILENAME,
  type TodoClock,
  type WorkerProfileRegistry,
} from '../index.js';
import { resolveTodosConfig, TodoStore } from './store.js';
import { buildHostClockInfo, parseDueDateInput, parseReminderTimeInput } from './time.js';

interface ScheduledTimer {
  readonly id: number;
  readonly delayMs: number;
  readonly fireAtMs: number;
  readonly callback: () => void;
  cancelled: boolean;
  fired: boolean;
}

function createFakeClock(initialIso: string) {
  let nowMs = Date.parse(initialIso);
  let nextId = 1;
  const timers: ScheduledTimer[] = [];

  const clock: TodoClock = {
    now: () => nowMs,
    setTimeout: (callback, delayMs) => {
      const entry: ScheduledTimer = {
        id: nextId++,
        delayMs,
        fireAtMs: nowMs + delayMs,
        callback,
        cancelled: false,
        fired: false,
      };
      timers.push(entry);
      return entry;
    },
    clearTimeout: (handle) => {
      const entry = handle as ScheduledTimer | undefined;
      if (entry) {
        entry.cancelled = true;
      }
    },
  };

  const activeTimers = () => timers.filter((t) => !t.cancelled && !t.fired);

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    await new Promise((r) => setTimeout(r, 0));
  };

  return {
    clock,
    timers,
    activeTimers,
    now: () => nowMs,
    setNow: (isoOrMs: string | number) => {
      nowMs = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
    },
    async advanceTo(isoOrMs: string | number) {
      const target = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
      while (true) {
        const next = activeTimers()
          .filter((t) => t.fireAtMs <= target)
          .sort((a, b) => a.fireAtMs - b.fireAtMs || a.id - b.id)[0];
        if (!next) {
          break;
        }
        nowMs = Math.max(nowMs, next.fireAtMs);
        next.fired = true;
        next.callback();
        await flushMicrotasks();
      }
      nowMs = Math.max(nowMs, target);
      await flushMicrotasks();
    },
    async advanceBy(ms: number) {
      await this.advanceTo(nowMs + ms);
    },
  };
}

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-model',
  apiKey: 'secret-test-key-9999',
};

function makeProfiles(): WorkerProfileRegistry {
  return {
    'basic-worker': {
      description: 'Read-only minimal profile',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[M6.1 Unit] Todo time parsing, timezone, DST, and single-timer store lifecycle', () => {
  const tempRoots: string[] = [];
  const apps: SecretaryApp[] = [];

  function makeEnv(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
    const dataDir = join(root, 'sec-data');
    const workspace = join(root, 'ws');
    mkdirSync(workspace, { recursive: true });
    return { root, dataDir, workspace, todosPath: join(dataDir, TODO_STORE_FILENAME) };
  }

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) await app.close();
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('handles cross-day explicit timezones, leap years, DST gaps/overlaps, and rejects past/invalid times', () => {
    // 2026-12-28T16:30:00Z is already 2026-12-29 00:30:00 in Asia/Shanghai (+08:00)
    const nowMs = Date.parse('2026-12-28T16:30:00.000Z');
    const hostClock = buildHostClockInfo(nowMs, 'Asia/Shanghai');
    expect(hostClock.localDate).toBe('2026-12-29');
    expect(hostClock.utcOffset).toBe('+08:00');
    expect(hostClock.nowLocal).toBe('2026-12-29T00:30:00+08:00');

    // Local time with explicit IANA timezone
    const parsed = parseReminderTimeInput({
      rawTime: '2026-12-29T09:00:00',
      rawTimeZone: 'Asia/Shanghai',
      defaultTimeZone: 'UTC',
      nowMs,
    });
    expect(parsed.remindAt).toBe('2026-12-29T01:00:00.000Z');
    expect(parsed.remindAtLocal).toBe('2026-12-29T09:00:00+08:00');
    expect(parsed.timeZone).toBe('Asia/Shanghai');

    // Explicit offset without colon
    const offsetCompact = parseReminderTimeInput({
      rawTime: '2026-12-29T09:30+0800',
      defaultTimeZone: 'UTC',
      nowMs,
    });
    expect(offsetCompact.remindAt).toBe('2026-12-29T01:30:00.000Z');
    expect(offsetCompact.timeZone).toBe('+08:00');

    // Leap year date allowed
    const leap = parseReminderTimeInput({
      rawTime: '2028-02-29T10:00:00Z',
      defaultTimeZone: 'UTC',
      nowMs,
    });
    expect(leap.remindAt).toBe('2028-02-29T10:00:00.000Z');

    // Bare date accepted for informational dueAt, rejected for remindAt
    const due = parseDueDateInput({
      rawDueAt: '2026-12-30',
      defaultTimeZone: 'Asia/Shanghai',
    });
    expect(due.dueAt).toBe('2026-12-30');

    for (const bad of [
      '',
      '   ',
      'tomorrow 9am',
      '2026-12-29',
      '2026-02-29T09:00:00Z',
      '2026-02-30T09:00:00Z',
      '2026-13-01T09:00:00Z',
      '2026-12-29T25:00:00Z',
      '2026-12-28T16:30:00Z', // equal to now
      '2026-12-28T16:29:59Z', // past
    ]) {
      expect(
        () =>
          parseReminderTimeInput({
            rawTime: bad,
            defaultTimeZone: 'Asia/Shanghai',
            nowMs,
          }),
        `expected "${bad}" to be rejected`
      ).toThrowError(expect.objectContaining({ code: 'TODO_INVALID_TIME' }));
    }

    // DST spring-forward gap in America/New_York (2026-03-08 02:30 does not exist)
    expect(() =>
      parseReminderTimeInput({
        rawTime: '2026-03-08T02:30:00',
        rawTimeZone: 'America/New_York',
        defaultTimeZone: 'UTC',
        nowMs: Date.parse('2026-01-01T00:00:00Z'),
      })
    ).toThrowError(expect.objectContaining({ code: 'TODO_INVALID_TIME' }));

    // DST fall-back overlap in America/New_York (2026-11-01 01:30 is ambiguous)
    expect(() =>
      parseReminderTimeInput({
        rawTime: '2026-11-01T01:30:00',
        rawTimeZone: 'America/New_York',
        defaultTimeZone: 'UTC',
        nowMs: Date.parse('2026-01-01T00:00:00Z'),
      })
    ).toThrowError(expect.objectContaining({ code: 'TODO_INVALID_TIME' }));
  });

  it('maintains at most one timer, segments far-future beyond Node limit, handles ties, edits, cancel, and stale callbacks', async () => {
    const env = makeEnv('mb-m61-store-');
    const fc = createFakeClock('2026-12-28T00:00:00.000Z');
    const dueEvents: SecretaryEvent[] = [];

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-todo', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      todos: {
        enabled: true,
        defaultTimeZone: 'Asia/Shanghai',
        clock: fc.clock,
      },
    });
    apps.push(app);
    app.subscribe((e) => {
      if (e.type === 'todo_reminder_due') dueEvents.push(e);
    });

    // Informational dueAt without remindAt does NOT arm any timer
    const plain = await app.todos.create({
      title: '准备季度报告',
      note: '仅截止日，无提醒',
      dueAt: '2026-12-28T00:05:00Z',
    });
    expect(plain.reminder.status).toBe('none');
    expect(fc.activeTimers()).toHaveLength(0);

    // Far-future reminder (> 24.85 days) segments safely without overflowing to 1ms
    const farFuture = await app.todos.create({
      title: '年度续费检查',
      remindAt: '2027-03-01T00:00:00Z',
    });
    expect(fc.activeTimers()).toHaveLength(1);
    expect(fc.activeTimers()[0]?.delayMs).toBe(MAX_TIMEOUT_DELAY_MS);

    // Advance past first segment: NO trigger, re-arms next segment
    await fc.advanceBy(MAX_TIMEOUT_DELAY_MS);
    expect(dueEvents).toHaveLength(0);
    expect(fc.activeTimers()).toHaveLength(1);

    // Add two reminders at the exact same earlier timestamp (ties)
    const tieTime = new Date(fc.now() + 60_000).toISOString();
    const t1 = await app.todos.create({ title: '联系张医生', remindAt: tieTime });
    const t2 = await app.todos.create({ title: '联系张老师', remindAt: tieTime });
    expect(fc.activeTimers()).toHaveLength(1);

    // Save reference to old timer callback for t1 before rescheduling t1
    const oldTimerBeforeReschedule = fc.activeTimers()[0] as ScheduledTimer;

    // Reschedule t1 later: old timer cancelled, single timer still points to t2
    const t1Later = new Date(fc.now() + 180_000).toISOString();
    const t1Resched = await app.todos.update({
      kind: 'set_reminder',
      todoId: t1.todoId,
      expectedRevision: t1.revision,
      remindAt: t1Later,
    });
    expect(fc.activeTimers()).toHaveLength(1);
    expect(oldTimerBeforeReschedule.cancelled).toBe(true);

    // Stale revision update rejected
    await expect(
      app.todos.update({
        kind: 'edit',
        todoId: t1.todoId,
        expectedRevision: t1.revision,
        title: '旧版本修改',
      })
    ).rejects.toMatchObject({ code: 'TODO_CONFLICT' });

    // Even if a late/stale callback fires manually, it must not trigger t1 prematurely
    oldTimerBeforeReschedule.callback();
    await fc.advanceBy(0);
    expect(dueEvents).toHaveLength(0);

    // Add t3 at same time as t2 to verify same-timestamp tie handling
    const t3 = await app.todos.create({ title: '提交报销单', remindAt: tieTime });

    // Add t4 and cancel only its reminder (keeps todo open!)
    const t4 = await app.todos.create({ title: '整理笔记', remindAt: tieTime });
    const t4AfterCancel = await app.todos.update({
      kind: 'cancel_reminder',
      todoId: t4.todoId,
      expectedRevision: t4.revision,
    });
    expect(t4AfterCancel.status).toBe('open');
    expect(t4AfterCancel.reminder.status).toBe('cancelled');

    // Add t5 and complete it before due time
    const t5 = await app.todos.create({ title: '发送邮件', remindAt: tieTime });
    const t5Done = await app.todos.update({
      kind: 'complete',
      todoId: t5.todoId,
      expectedRevision: t5.revision,
    });
    expect(t5Done.status).toBe('completed');
    expect(t5Done.reminder.status).toBe('cancelled');

    // Advance to tieTime: only t2 and t3 trigger in deterministic order (remindAtMs, createdAt, todoId)!
    await fc.advanceTo(tieTime);
    expect(dueEvents).toHaveLength(2);
    const triggeredIds = dueEvents.map((e) =>
      e.type === 'todo_reminder_due' ? e.reminder.todoId : ''
    );
    expect(triggeredIds).toEqual([t2.todoId, t3.todoId].sort());

    // Triggered reminder does NOT complete the todo!
    const t2Now = await app.todos.get(t2.todoId);
    expect(t2Now?.status).toBe('open');
    expect(t2Now?.reminder.status).toBe('triggered');

    // Editing ordinary text of a triggered todo does NOT re-trigger!
    const t2Edited = await app.todos.update({
      kind: 'edit',
      todoId: t2.todoId,
      expectedRevision: t2Now?.revision as number,
      title: '联系张老师（补充电话）',
      note: '已查到分机号',
    });
    expect(t2Edited.reminder.status).toBe('triggered');
    await fc.advanceBy(1_000);
    expect(dueEvents).toHaveLength(2);

    // Explicitly setting a NEW future reminder on a triggered todo DOES trigger again!
    const t2NewTime = new Date(fc.now() + 30_000).toISOString();
    await app.todos.update({
      kind: 'set_reminder',
      todoId: t2.todoId,
      expectedRevision: t2Edited.revision,
      remindAt: t2NewTime,
    });
    await fc.advanceTo(t2NewTime);
    expect(dueEvents).toHaveLength(3);
    expect(dueEvents[2]?.type === 'todo_reminder_due' && dueEvents[2].reminder.todoId).toBe(
      t2.todoId
    );

    // Verify t1 triggers at its rescheduled time and then farFuture re-arms
    await fc.advanceTo(t1Later);
    expect(dueEvents).toHaveLength(4);
    expect(dueEvents[3]?.type === 'todo_reminder_due' && dueEvents[3].reminder.todoId).toBe(
      t1Resched.todoId
    );
    expect(fc.activeTimers()).toHaveLength(1);

    // Close clears active timer cleanly
    await app.close();
    expect(fc.activeTimers()).toHaveLength(0);

    // Confirm farFuture never triggered prematurely
    expect(
      dueEvents.some(
        (e) => e.type === 'todo_reminder_due' && e.reminder.todoId === farFuture.todoId
      )
    ).toBe(false);
  });

  it('persists missed reminders on reopen before subscribe(), delivers once to first subscriber, and separates emitted/queryable/read', async () => {
    const env = makeEnv('mb-m61-reopen-');
    const fc1 = createFakeClock('2026-12-28T01:00:00.000Z');

    const app1 = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-reopen', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      todos: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc1.clock },
    });
    apps.push(app1);

    const todo = await app1.todos.create({
      title: '续签合同提醒',
      remindAt: '2026-12-28T02:00:00.000Z',
    });
    await app1.close();

    // Reopen AFTER due time (offline catch-up)
    const fc2 = createFakeClock('2026-12-28T05:00:00.000Z');
    const app2 = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-reopen', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      todos: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc2.clock },
    });
    apps.push(app2);

    // Queryable IMMEDIATELY even with zero subscribers!
    const beforeSub = await app2.todos.listReminders({ unreadOnly: true });
    expect(beforeSub.items).toHaveLength(1);
    expect(beforeSub.items[0]?.todoId).toBe(todo.todoId);
    expect(beforeSub.items[0]?.deliveryMode).toBe('reopen_catchup');
    expect(beforeSub.items[0]?.readAt).toBeUndefined();

    // First subscriber receives startup catch-up event once
    const firstEvents: SecretaryEvent[] = [];
    app2.subscribe((e) => firstEvents.push(e));
    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]?.type).toBe('todo_reminder_due');

    // Second (late) subscriber does NOT get duplicate event, but CAN still query unread record
    const lateEvents: SecretaryEvent[] = [];
    app2.subscribe((e) => lateEvents.push(e));
    expect(lateEvents).toHaveLength(0);
    const stillUnread = await app2.todos.listReminders({ unreadOnly: true });
    expect(stillUnread.items).toHaveLength(1);

    // Marking reminder read does NOT complete the todo!
    const recId = stillUnread.items[0]?.recordId as string;
    const marked = await app2.todos.markReminderRead({ recordId: recId });
    expect(marked.readAt).toBeDefined();
    expect((await app2.todos.listReminders({ unreadOnly: true })).items).toHaveLength(0);
    expect((await app2.todos.get(todo.todoId))?.status).toBe('open');

    await app2.close();

    // Reopen again: NO duplicate reminder record created!
    const fc3 = createFakeClock('2026-12-28T06:00:00.000Z');
    const app3 = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-reopen', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      todos: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc3.clock },
    });
    apps.push(app3);
    const thirdEvents: SecretaryEvent[] = [];
    app3.subscribe((e) => thirdEvents.push(e));
    expect(thirdEvents).toHaveLength(0);
    expect((await app3.todos.listReminders()).total).toBe(1);
    expect((await app3.todos.listReminders({ unreadOnly: true })).items).toHaveLength(0);
  });

  it('degrades safely on corrupt todos.json without overwriting file or breaking M4/M5', async () => {
    const env = makeEnv('mb-m61-corrupt-');
    mkdirSync(env.dataDir, { recursive: true });
    const corruptContent = '{corrupt-json-do-not-overwrite';
    writeFileSync(env.todosPath, corruptContent, 'utf8');

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-corrupt', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      todos: { enabled: true, foregroundModel: true },
      memory: true,
    });
    apps.push(app);

    const status = await app.todos.status();
    expect(status.enabled).toBe(true);
    expect(status.available).toBe(false);
    expect(status.unavailableReasonCode).toBe('TODO_UNAVAILABLE');
    expect(status.unavailableCause).toBe('STORE_CORRUPT');
    await expect(app.todos.list()).rejects.toMatchObject({ code: 'TODO_UNAVAILABLE' });

    // Corrupt file untouched
    expect(readFileSync(env.todosPath, 'utf8')).toBe(corruptContent);

    // M4/M5 still healthy
    const memStatus = await app.memory.status();
    expect(memStatus.available).toBe(true);
  });

  it('does not falsely update memory/emit events on atomic write failure and pauses failing due timer', async () => {
    const env = makeEnv('mb-m61-writefail-');
    mkdirSync(env.dataDir, { recursive: true });
    const fc = createFakeClock('2026-12-28T00:00:00.000Z');
    let failWrites = false;
    const dueRecords: string[] = [];

    const store = TodoStore.openOrCreate(
      env.dataDir,
      resolveTodosConfig({ enabled: true, defaultTimeZone: 'UTC', clock: fc.clock }),
      {
        writeJson: (target, data) => {
          if (failWrites) {
            throw new SecretaryError('WRITE_FAILED', 'Simulated disk full');
          }
          writeFileSync(target, JSON.stringify(data), 'utf8');
        },
        onReminderDue: (rec) => dueRecords.push(rec.recordId),
      }
    );

    const created = await store.create({
      title: '会失败的写入',
      remindAt: '2026-12-28T00:01:00.000Z',
    });

    // Fail atomic write during edit -> snapshot unchanged
    failWrites = true;
    await expect(
      store.update({
        kind: 'edit',
        todoId: created.todoId,
        expectedRevision: created.revision,
        title: '不应生效',
      })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    expect((await store.get(created.todoId))?.title).toBe('会失败的写入');

    // Fail atomic write on timer fire -> no event emitted, no 0ms spin loop
    await fc.advanceTo('2026-12-28T00:01:00.000Z');
    expect(dueRecords).toHaveLength(0);
    expect((await store.get(created.todoId))?.reminder.status).toBe('scheduled');
    expect((await store.status()).lastPersistError).toContain('Simulated disk full');
    expect(fc.activeTimers()).toHaveLength(0);

    await store.close();
  });
});

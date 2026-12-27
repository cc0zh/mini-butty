import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  MAX_TIMEOUT_DELAY_MS,
  openSecretaryApp,
  SCHEDULE_STORE_FILENAME,
  SECRETARY_SCHEDULE_TOOL_NAMES,
  type SecretaryApp,
  SecretaryError,
  type SecretaryEvent,
  type TodoClock,
  type WorkerProfileRegistry,
} from '../index.js';
import { buildWorkerRuntimeHostOptions } from '../prompts.js';
import { computeNextOccurrence, normalizeScheduleRuleInput } from './calendar.js';

interface ScheduledTimer {
  id: number;
  delayMs: number;
  fireAtMs: number;
  callback: () => void;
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
      if (handle) (handle as ScheduledTimer).cancelled = true;
    },
  };

  const activeTimers = () => timers.filter((t) => !t.cancelled && !t.fired);
  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  };

  return {
    clock,
    activeTimers,
    now: () => nowMs,
    async advanceTo(isoOrMs: string | number) {
      const target = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
      while (true) {
        const next = activeTimers()
          .filter((t) => t.fireAtMs <= target)
          .sort((a, b) => a.fireAtMs - b.fireAtMs || a.id - b.id)[0];
        if (!next) break;
        nowMs = Math.max(nowMs, next.fireAtMs);
        next.fired = true;
        next.callback();
        await flush();
      }
      nowMs = Math.max(nowMs, target);
      await flush();
    },
    async advanceBy(ms: number) {
      await this.advanceTo(nowMs + ms);
    },
    /** Simulates OS sleep: jumps wall clock directly past due timer(s), then fires them late. */
    async sleepTo(isoOrMs: string | number) {
      const target = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
      nowMs = Math.max(nowMs, target);
      while (true) {
        const next = activeTimers()
          .filter((t) => t.fireAtMs <= nowMs)
          .sort((a, b) => a.fireAtMs - b.fireAtMs || a.id - b.id)[0];
        if (!next) break;
        next.fired = true;
        next.callback();
        await flush();
      }
      await flush();
    },
  };
}

function makeIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'ws');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
  return {
    root,
    dataDir,
    workspace,
    schedulesPath: join(dataDir, SCHEDULE_STORE_FILENAME),
    cleanup() {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-model',
  apiKey: 'dummy-sch-secret-key',
};

function makeProfiles(): WorkerProfileRegistry {
  return {
    'digest-worker': {
      description: 'Read-only digest worker',
      systemPrompt: 'Summarize clearly.',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[M6.2 Unit + Integration] Schedules calendar rules, pure reminders, run_work dispatch, overlap/missed/auth/cancel', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) await app.close();
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  it('computes daily, weekdays (Mon-Fri), weekly, and DST gap/overlap rules accurately', () => {
    // 2027-01-01 is Friday
    const friMorningUtc = Date.parse('2027-01-01T01:30:00.000Z'); // 09:30+08:00 Friday
    const weekdaysRule = normalizeScheduleRuleInput({
      rawRule: { kind: 'weekdays', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
      defaultTimeZone: 'Asia/Shanghai',
      nowMs: friMorningUtc,
    });
    // Next weekday after Friday 09:30 must skip Sat Jan 2 & Sun Jan 3 -> Monday Jan 4 09:00+08:00
    const nextWd = computeNextOccurrence(weekdaysRule, friMorningUtc);
    expect(nextWd?.nextRunAtLocal).toBe('2027-01-04T09:00:00+08:00');
    expect(nextWd?.nextRunAt).toBe('2027-01-04T01:00:00.000Z');

    // Weekly deduplicates and sorts daysOfWeek
    const weeklyRule = normalizeScheduleRuleInput({
      rawRule: {
        kind: 'weekly',
        daysOfWeek: [5, 1, 5, 3],
        hour: 8,
        minute: 15,
        timeZone: 'Asia/Shanghai',
      },
      defaultTimeZone: 'Asia/Shanghai',
      nowMs: friMorningUtc,
    });
    expect(weeklyRule.kind === 'weekly' && weeklyRule.daysOfWeek).toEqual([1, 3, 5]);
    const nextWk = computeNextOccurrence(weeklyRule, friMorningUtc);
    expect(nextWk?.nextRunAtLocal).toBe('2027-01-04T08:15:00+08:00');

    // DST spring-forward gap in America/New_York: 2026-03-08 02:30 does not exist -> skips to 2026-03-09
    const dailyNy = normalizeScheduleRuleInput({
      rawRule: { kind: 'daily', hour: 2, minute: 30, timeZone: 'America/New_York' },
      defaultTimeZone: 'America/New_York',
      nowMs: Date.parse('2026-03-07T12:00:00Z'),
    });
    const afterGap = computeNextOccurrence(dailyNy, Date.parse('2026-03-07T12:00:00Z'));
    expect(afterGap?.nextRunAtLocal).toBe('2026-03-09T02:30:00-04:00');

    // DST fall-back overlap in America/New_York: 2026-11-01 01:30 occurs twice -> picks first occurrence (EDT -04:00)
    const dailyNyFall = normalizeScheduleRuleInput({
      rawRule: { kind: 'daily', hour: 1, minute: 30, timeZone: 'America/New_York' },
      defaultTimeZone: 'America/New_York',
      nowMs: Date.parse('2026-10-31T12:00:00Z'),
    });
    const fallFirst = computeNextOccurrence(dailyNyFall, Date.parse('2026-10-31T12:00:00Z'));
    expect(fallFirst?.nextRunAtLocal).toBe('2026-11-01T01:30:00-04:00');

    // Rejects invalid weekdays
    expect(() =>
      normalizeScheduleRuleInput({
        rawRule: { kind: 'weekly', daysOfWeek: [0], hour: 9, minute: 0, timeZone: 'UTC' },
        defaultTimeZone: 'UTC',
        nowMs: friMorningUtc,
      })
    ).toThrowError(expect.objectContaining({ code: 'SCHEDULE_INVALID_TIME' }));
  });

  it('rejects worker profiles attempting to grant schedule_* tools and degrades safely on corrupt store', async () => {
    for (const t of SECRETARY_SCHEDULE_TOOL_NAMES) {
      expect(() =>
        buildWorkerRuntimeHostOptions({
          profileRef: 'bad',
          profile: {
            buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [t] } }),
          },
          context: { projectId: 'p', workspace: '/tmp/ws', sessionId: 'w', mode: 'create' },
          magpie: DUMMY_MAGPIE,
        })
      ).toThrowError(SecretaryError);
    }

    const env = makeIsolatedEnv('mb-m62-corrupt-');
    cleanups.push(() => env.cleanup());
    mkdirSync(env.dataDir, { recursive: true });
    const bad = '{broken-schedules';
    writeFileSync(env.schedulesPath, bad, 'utf8');

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-sch-c', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      schedules: { enabled: true, foregroundModel: true },
    });
    apps.push(app);
    const st = await app.schedules.status();
    expect(st.available).toBe(false);
    expect(st.unavailableCause).toBe('STORE_CORRUPT');
    expect(readFileSync(env.schedulesPath, 'utf8')).toBe(bad);
  });

  it('handles pure recurring reminders with single timer, zero pile-up on reopen/resume, and far-future segmentation', async () => {
    const env = makeIsolatedEnv('mb-m62-rem-');
    cleanups.push(() => env.cleanup());
    const fc1 = createFakeClock('2027-01-01T00:00:00.000Z'); // Fri 08:00+08:00
    const events: SecretaryEvent[] = [];

    const app1 = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-sch-r', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      schedules: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc1.clock },
    });
    apps.push(app1);
    app1.subscribe((e) => events.push(e));

    // Far-future one-shot segments safely
    await app1.schedules.create({
      title: '年度盘点提醒',
      rule: { kind: 'once', at: '2027-04-01T09:00:00+08:00' },
      action: { kind: 'reminder', message: '核对年度预算' },
    });
    expect(fc1.activeTimers()).toHaveLength(1);
    expect(fc1.activeTimers()[0]?.delayMs).toBe(MAX_TIMEOUT_DELAY_MS);

    // Daily reminder at 09:00+08:00 (01:00Z)
    const daily = await app1.schedules.create({
      title: '每日晨会提醒',
      rule: { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
      action: { kind: 'reminder', message: '查看今日重点' },
    });
    expect(fc1.activeTimers()).toHaveLength(1);

    // Advance to trigger once online
    await fc1.advanceTo('2027-01-01T01:00:00.000Z');
    const onlineOccs = await app1.schedules.listOccurrences({ scheduleId: daily.scheduleId });
    expect(onlineOccs.items).toHaveLength(1);
    expect(onlineOccs.items[0]?.status).toBe('reminded');
    expect((await app1.schedules.get(daily.scheduleId))?.nextRunAtLocal).toBe(
      '2027-01-02T09:00:00+08:00'
    );

    // Pause, jump 5 days, resume -> zero pile-up, nextRunAt strictly in future!
    const paused = await app1.schedules.update({
      kind: 'pause',
      scheduleId: daily.scheduleId,
      expectedRevision: 1,
    });
    expect(paused.status).toBe('paused');
    await fc1.advanceTo('2027-01-07T00:00:00.000Z');
    const resumed = await app1.schedules.update({
      kind: 'resume',
      scheduleId: daily.scheduleId,
      expectedRevision: paused.revision,
    });
    expect(resumed.nextRunAtLocal).toBe('2027-01-07T09:00:00+08:00');
    await app1.close();

    // Reopen 4 days later -> records AT MOST 1 missed occurrence (no pile-up!)
    const fc2 = createFakeClock('2027-01-11T05:00:00.000Z');
    const app2 = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-sch-r', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      schedules: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc2.clock },
    });
    apps.push(app2);
    const startupEvents: SecretaryEvent[] = [];
    app2.subscribe((e) => startupEvents.push(e));
    expect(
      startupEvents.some(
        (e) => e.type === 'schedule_occurrence_recorded' && e.occurrence.status === 'missed'
      )
    ).toBe(true);
    const occAfter = await app2.schedules.listOccurrences({
      scheduleId: daily.scheduleId,
      status: 'missed',
    });
    expect(occAfter.items).toHaveLength(1);
    expect(occAfter.items[0]?.missedCount).toBeGreaterThanOrEqual(4);
    expect((await app2.schedules.get(daily.scheduleId))?.nextRunAtLocal).toBe(
      '2027-01-12T09:00:00+08:00'
    );
  });

  it('executes scheduled run_work without forging USER_TURN (autoReview=false), prevents overlap, skips missed, and enforces live profile auth', async () => {
    const env = makeIsolatedEnv('mb-m62-work-');
    cleanups.push(() => env.cleanup());
    const api: MagpieApi = 'openai-completions';
    const fc = createFakeClock('2027-01-01T00:00:00.000Z');

    let workerCalls = 0;
    let sawScheduledProvenance = false;
    let sawUserTurnMarker = false;
    let releaseFirstWorker: (() => void) | undefined;

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, api);
      if (userText.includes('[SCHEDULED_TASK')) {
        workerCalls += 1;
        sawScheduledProvenance = true;
        if (userText.includes('USER_TURN')) {
          sawUserTurnMarker = true;
        }
        if (workerCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstWorker = resolve;
          });
        }
        await sendWireText(ctx, api, ['摘要已整理完毕：共 3 项要点。']);
        return;
      }
      if (userText.includes('TRY_BG_SCH')) {
        await sendWireToolCall(ctx, api, {
          id: 'tc-unused',
          name: 'schedule_list',
          args: {},
        });
        return;
      }
      await sendWireText(ctx, api, ['OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-sch-w', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-sch',
      },
      workerProfiles: makeProfiles(),
      autoReview: false,
      schedules: {
        enabled: true,
        defaultTimeZone: 'Asia/Shanghai',
        graceWindowMs: 60_000,
        clock: fc.clock,
      },
    });
    apps.push(app);

    // run_work with missedPolicy != 'skip' rejected!
    await expect(
      app.schedules.create({
        title: '非法策略',
        rule: { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
        action: {
          kind: 'run_work',
          capabilityProfileRef: 'digest-worker',
          workTitle: '测试',
          taskBrief: '测试',
        },
        missedPolicy: 'notify_missed_once',
      })
    ).rejects.toMatchObject({ code: 'SCHEDULE_INVALID_INPUT' });

    const plan = await app.schedules.create({
      title: '每日材料摘要',
      rule: { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' }, // 01:00Z
      action: {
        kind: 'run_work',
        capabilityProfileRef: 'digest-worker',
        workTitle: '材料摘要整理',
        taskBrief: '把已有合成材料整理成 3 条摘要。',
      },
    });

    // Trigger occurrence #1 (stays in-flight waiting on releaseFirstWorker)
    await fc.advanceTo('2027-01-01T01:00:00.000Z');
    const waitDispatch = Date.now() + 5_000;
    while (!releaseFirstWorker && Date.now() < waitDispatch) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(workerCalls).toBe(1);
    expect(sawScheduledProvenance).toBe(true);
    expect(sawUserTurnMarker).toBe(false);

    // Trigger occurrence #2 while #1 is STILL in-flight -> skipped_overlap (no overlap!)
    await fc.advanceTo('2027-01-02T01:00:00.000Z');
    expect(workerCalls).toBe(1);
    const occsDuring = await app.schedules.listOccurrences({ scheduleId: plan.scheduleId });
    expect(occsDuring.items.some((o) => o.status === 'skipped_overlap')).toBe(true);

    // Release occurrence #1 -> settles completed even though autoReview=false!
    releaseFirstWorker?.();
    const waitSettle = Date.now() + 5_000;
    let settledOcc = occsDuring.items.find((o) => o.workerSessionId);
    while (Date.now() < waitSettle) {
      const latest = await app.schedules.listOccurrences({ scheduleId: plan.scheduleId });
      settledOcc = latest.items.find((o) => o.status === 'completed');
      if (settledOcc) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(settledOcc?.status).toBe('completed');
    expect(settledOcc?.verificationStatus).toBe('available_assistant_output');
    const detail = await app.getWorkDetail(settledOcc?.workerSessionId as string);
    expect(detail.result.available).toBe(true);

    // Simulate system sleep past grace window -> skipped_missed (no stale execution!)
    await fc.sleepTo('2027-01-03T05:00:00.000Z');
    expect(workerCalls).toBe(1);
    const afterSleep = await app.schedules.listOccurrences({
      scheduleId: plan.scheduleId,
      status: 'skipped_missed',
    });
    expect(afterSleep.items.length).toBeGreaterThanOrEqual(1);
    await app.close();

    // Reopen with capabilityProfileRef REVOKED -> next trigger records skipped_unauthorized!
    const fc2 = createFakeClock('2027-01-04T00:59:00.000Z');
    const app2 = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-sch-w', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-sch',
      },
      workerProfiles: {}, // digest-worker removed!
      autoReview: false,
      schedules: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc2.clock },
    });
    apps.push(app2);
    await fc2.advanceTo('2027-01-04T01:00:00.000Z');
    expect(workerCalls).toBe(1);
    const unauth = await app2.schedules.listOccurrences({
      scheduleId: plan.scheduleId,
      status: 'skipped_unauthorized',
    });
    expect(unauth.items).toHaveLength(1);
  });
});

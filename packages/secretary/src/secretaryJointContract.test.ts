import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  isPiSummarizationRequest,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  MEMORY_CONTEXT_LABEL,
  type MemoryUserWriteApprovalRequest,
  openSecretaryApp,
  type SecretaryApp,
  type SecretarySkillDefinition,
  type SecretaryUserDelivery,
  SKILLS_CATALOG_CONTEXT_LABEL,
  type WorkerProfileRegistry,
} from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

const SKILL_JOINT_ORCHESTRATION: SecretarySkillDefinition = {
  name: 'joint-orchestration',
  description: 'Coordinate delegated work, independent review, and user memory.',
  content:
    '# Joint Orchestration\nUNIQUE_JOINT_SKILL_MARKER_ALPHA\n1. Delegate work.\n2. Attach independent review.\n3. Respect taint guards.',
};

const SKILL_JOINT_CHECKLIST: SecretarySkillDefinition = {
  name: 'joint-checklist',
  description: 'Post-compaction and post-reopen verification checklist.',
  content: '# Joint Checklist\nUNIQUE_JOINT_SKILL_MARKER_BETA\nVerify follow-ups and memory notes.',
};

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'secretary-data');
  const workspace = join(root, 'workspace');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(workspace, { recursive: true });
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
    cleanup(): void {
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

function getWireMessagesAndSystem(
  ctx: { readonly request: { readonly body: Record<string, unknown> } },
  api: MagpieApi
): { readonly systemText: string; readonly nonSystemText: string; readonly allText: string } {
  if (api === 'openai-responses') {
    const systemText =
      typeof ctx.request.body.instructions === 'string' ? ctx.request.body.instructions : '';
    const nonSystemText = JSON.stringify(ctx.request.body.input ?? []);
    return { systemText, nonSystemText, allText: `${systemText}\n${nonSystemText}` };
  }
  const messages = Array.isArray(ctx.request.body.messages) ? ctx.request.body.messages : [];
  const systemMsgs = messages.filter(
    (m: unknown) =>
      typeof m === 'object' &&
      m !== null &&
      ((m as { role?: unknown }).role === 'system' ||
        (m as { role?: unknown }).role === 'developer')
  );
  const nonSystemMsgs = messages.filter((m: unknown) => !systemMsgs.includes(m));
  const systemText = JSON.stringify(systemMsgs);
  const nonSystemText = JSON.stringify(nonSystemMsgs);
  return { systemText, nonSystemText, allText: `${systemText}\n${nonSystemText}` };
}

function makeWorkerProfiles(): WorkerProfileRegistry {
  return {
    'basic-worker': {
      buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
    },
    'strict-reviewer': {
      buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
    },
  };
}

describe('[Contract / Joint M4.5 + M5.3 + Skills] Follow-ups, independent review, foreground memory, skills, compaction & reopen', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) coordinates M4.5 follow-ups & independent review with M5.3 foreground memory & Skills across compaction and reopen while enforcing isolation and taint guards`, async () => {
      const env = createIsolatedEnv(`mb-sec-joint-${api}-`);
      cleanups.push(() => env.cleanup());

      let workerSessionId = '';
      let reviewFuId = '';
      let downstreamFuId = '';
      let createdMemoryId = '';

      let workerSawTools: string[] = [];
      let workerWireText = '';
      let workerSkillRejection = '';

      let reviewerSawTools: string[] = [];
      let reviewerWireText = '';
      let reviewerMemoryRejection = '';

      let bgSawTools: string[] = [];
      let bgSystemText = '';
      let bgTransientText = '';
      let bgSkillRejection = '';
      let bgMemoryRejection = '';

      const downstreamDelivered = createDeferred<SecretaryUserDelivery>();
      const approvalRequests: MemoryUserWriteApprovalRequest[] = [];
      const deliveries: SecretaryUserDelivery[] = [];

      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          await sendWireText(ctx, api, [
            'Joint compaction summary: delegated architecture work with independent review and saved checklist rule.',
          ]);
          return;
        }

        const model = ctx.request.body.model;
        const toolNames = [...getWireToolNames(ctx.request)].sort();
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const wire = getWireMessagesAndSystem(ctx, api);

        // 1. Independent Reviewer turns
        if (toolNames.includes('submit_review_verdict')) {
          if (toolOutputs.length === 0) {
            reviewerSawTools = toolNames;
            reviewerWireText = wire.allText;
            // Reviewer forcibly attempts memory_search -> must be rejected by Host
            await sendWireToolCall(ctx, api, {
              id: 'rev_try_mem',
              name: 'memory_search',
              args: { query: 'checklist' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            reviewerMemoryRejection = toolOutputs[0] ?? '';
            const candMatch = /candidateRef=(cand-[^\s]+)/u.exec(userText);
            const candRef = candMatch?.[1] ?? '';
            await sendWireToolCall(ctx, api, {
              id: 'rev_pass',
              name: 'submit_review_verdict',
              args: {
                verdict: 'pass',
                summary: 'SLA=99.95% verified; independent review passed.',
                candidateRef: candRef,
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['REVIEW_PASSED_CLEANLY']);
          return;
        }

        // 2. Worker turns
        if (model === 'worker-joint') {
          if (userText.includes('JOINT_WORKER_DRAFT')) {
            if (toolOutputs.length === 0) {
              workerSawTools = toolNames;
              workerWireText = wire.allText;
              // Worker forcibly attempts skill_read -> must be rejected by Host
              await sendWireToolCall(ctx, api, {
                id: 'wrk_try_skill',
                name: 'skill_read',
                args: { name: 'joint-orchestration' },
              });
              return;
            }
            workerSkillRejection = toolOutputs[0] ?? '';
            await sendWireText(ctx, api, ['WORKER_DRAFT_OUTPUT: SLA=99.95%, P95=110ms.']);
            return;
          }
          if (userText.includes('JOINT_DOWNSTREAM_SUMMARY')) {
            expect(toolNames).not.toContain('skill_read');
            expect(toolNames).not.toContain('memory_search');
            expect(toolNames).not.toContain('memory_write');
            expect(wire.allText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
            expect(wire.allText).not.toContain(MEMORY_CONTEXT_LABEL);
            await sendWireText(ctx, api, ['DOWNSTREAM_RELEASE_READY: SLA=99.95% approved.']);
            return;
          }
          await sendWireText(ctx, api, ['WORKER_GENERIC_DONE']);
          return;
        }

        // 3. host_background wakeup turns on main secretary session
        if (wire.nonSystemText.includes('TRUSTED HOST BACKGROUND WAKEUP')) {
          if (toolOutputs.length === 0) {
            bgSawTools = toolNames;
            bgSystemText = wire.systemText;
            const lastTransientIdx = wire.nonSystemText.lastIndexOf('<host_transient_context>');
            bgTransientText =
              lastTransientIdx >= 0 ? wire.nonSystemText.slice(lastTransientIdx) : '';
            // Attempt unauthorized skill_read from background turn
            await sendWireToolCall(ctx, api, {
              id: 'bg_try_skill',
              name: 'skill_read',
              args: { name: 'joint-orchestration' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            bgSkillRejection = toolOutputs[0] ?? '';
            // Attempt unauthorized memory_write from background turn
            await sendWireToolCall(ctx, api, {
              id: 'bg_try_mem',
              name: 'memory_write',
              args: {
                action: 'create',
                title: 'Illegal bg note',
                summary: 'Must be blocked',
                content: 'Background turns must never write memory.',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            bgMemoryRejection = toolOutputs[1] ?? '';
            await sendWireToolCall(ctx, api, {
              id: 'bg_list_fu',
              name: 'follow_up_list',
              args: {},
            });
            return;
          }
          const fuList = JSON.parse(toolOutputs[2] ?? '{}') as {
            items?: Array<{ followUpId: string; status: string }>;
          };
          const dsItem = fuList.items?.find((i) => i.followUpId === downstreamFuId);
          if (dsItem?.status === 'completed') {
            await sendWireText(ctx, api, ['JOINT_BG_FINAL_DELIVERED']);
            return;
          }
          await sendWireText(ctx, api, ['JOINT_BG_INTERMEDIATE']);
          return;
        }

        // 4. Foreground Secretary turns
        expect(toolNames).toContain('skill_read');
        expect(toolNames).toContain('memory_search');
        expect(toolNames).toContain('memory_write');
        expect(toolNames).toContain('follow_up_create');
        expect(toolNames).toContain('follow_up_list');
        expect(wire.nonSystemText).toContain(SKILLS_CATALOG_CONTEXT_LABEL);
        expect(wire.nonSystemText).toContain(MEMORY_CONTEXT_LABEL);

        if (userText.includes('JOINT_START')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'fg_skill_read',
              name: 'skill_read',
              args: { name: 'joint-orchestration' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            expect(toolOutputs[0]).toContain('UNIQUE_JOINT_SKILL_MARKER_ALPHA');
            await sendWireToolCall(ctx, api, {
              id: 'fg_mem_write',
              name: 'memory_write',
              args: {
                action: 'create',
                title: 'Joint SLA Policy',
                summary: 'Always require independent SLA review before release',
                content: 'Every release must pass independent SLA review with >=99.95% target.',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            expect(toolOutputs[1]).not.toContain('MEMORY_AUTHORITY_FORBIDDEN');
            const created = JSON.parse(toolOutputs[1] ?? '{}') as { note?: { memoryId: string } };
            createdMemoryId = created.note?.memoryId ?? '';
            await sendWireToolCall(ctx, api, {
              id: 'fg_delegate',
              name: 'delegate_work',
              args: {
                title: '联合架构方案',
                taskBrief: 'JOINT_WORKER_DRAFT',
                capabilityProfileRef: 'basic-worker',
              },
            });
            return;
          }
          if (toolOutputs.length === 3) {
            workerSessionId = (JSON.parse(toolOutputs[2] ?? '{}') as { sessionId: string })
              .sessionId;
            await sendWireToolCall(ctx, api, {
              id: 'fg_fu_review',
              name: 'follow_up_create',
              args: {
                title: '独立复核联合方案',
                action: 'review_work',
                targetSessionId: workerSessionId,
                dependsOn: [{ kind: 'work', sessionId: workerSessionId }],
                review: {
                  reviewerProfileRef: 'strict-reviewer',
                  criteria: '必须包含 SLA 指标',
                  maxReworkRounds: 2,
                },
              },
            });
            return;
          }
          if (toolOutputs.length === 4) {
            reviewFuId = (JSON.parse(toolOutputs[3] ?? '{}') as { followUpId: string }).followUpId;
            await sendWireToolCall(ctx, api, {
              id: 'fg_fu_downstream',
              name: 'follow_up_create',
              args: {
                title: '下游发布确认',
                action: 'delegate_worker',
                capabilityProfileRef: 'basic-worker',
                taskBrief: 'JOINT_DOWNSTREAM_SUMMARY',
                dependsOn: [{ kind: 'follow_up', followUpId: reviewFuId }],
              },
            });
            return;
          }
          downstreamFuId = (JSON.parse(toolOutputs[4] ?? '{}') as { followUpId: string })
            .followUpId;
          await sendWireText(ctx, api, ['JOINT_START_ACCEPTED']);
          return;
        }

        if (userText.includes('PRE_COMPACT_TAINT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, { id: 'pre_list', name: 'list_works', args: {} });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'pre_read_res',
              name: 'read_work_result',
              args: { sessionId: workerSessionId },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            await sendWireToolCall(ctx, api, {
              id: 'pre_tainted_mem',
              name: 'memory_write',
              args: {
                action: 'create',
                title: 'Tainted pre-compact rule',
                summary: 'Should be blocked by taint guard',
                content: 'Must not persist after reading worker output.',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          if (toolOutputs.length === 3) {
            expect(toolOutputs[2]).toContain('MEMORY_AUTHORITY_FORBIDDEN');
            await sendWireToolCall(ctx, api, {
              id: 'pre_skill_after_taint',
              name: 'skill_read',
              args: { name: 'joint-checklist' },
            });
            return;
          }
          if (toolOutputs.length === 4) {
            expect(toolOutputs[3]).toContain('UNIQUE_JOINT_SKILL_MARKER_BETA');
            await sendWireToolCall(ctx, api, {
              id: 'pre_skill_mem_id',
              name: 'skill_read',
              args: { name: createdMemoryId || 'mem-1' },
            });
            return;
          }
          expect(toolOutputs[4]).toContain('SKILL_NOT_FOUND');
          await sendWireText(ctx, api, ['PRE_COMPACT_TAINT_VERIFIED']);
          return;
        }

        if (userText.includes('POST_COMPACT_VERIFY')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'pc_mem_search',
              name: 'memory_search',
              args: { query: 'SLA' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            expect(toolOutputs[0]).toContain('Joint SLA Policy');
            await sendWireToolCall(ctx, api, {
              id: 'pc_skill_read',
              name: 'skill_read',
              args: { name: 'joint-checklist' },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            expect(toolOutputs[1]).toContain('UNIQUE_JOINT_SKILL_MARKER_BETA');
            await sendWireToolCall(ctx, api, {
              id: 'pc_fu_list',
              name: 'follow_up_list',
              args: {},
            });
            return;
          }
          if (toolOutputs.length === 3) {
            expect(toolOutputs[2]).toContain(reviewFuId);
            expect(toolOutputs[2]).toContain(downstreamFuId);
            await sendWireToolCall(ctx, api, { id: 'pc_list_works', name: 'list_works', args: {} });
            return;
          }
          if (toolOutputs.length === 4) {
            await sendWireToolCall(ctx, api, {
              id: 'pc_read_res',
              name: 'read_work_result',
              args: { sessionId: workerSessionId },
            });
            return;
          }
          if (toolOutputs.length === 5) {
            await sendWireToolCall(ctx, api, {
              id: 'pc_tainted_mem',
              name: 'memory_write',
              args: {
                action: 'create',
                title: 'Tainted post-compact rule',
                summary: 'Must still be blocked after compaction',
                content: 'Must not persist after reading worker output post-compaction.',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          expect(toolOutputs[5]).toContain('MEMORY_AUTHORITY_FORBIDDEN');
          await sendWireText(ctx, api, ['POST_COMPACT_VERIFIED']);
          return;
        }

        if (userText.includes('POST_REOPEN_VERIFY')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'pr_skill_read',
              name: 'skill_read',
              args: { name: 'joint-orchestration' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            expect(toolOutputs[0]).toContain('UNIQUE_JOINT_SKILL_MARKER_ALPHA');
            await sendWireToolCall(ctx, api, {
              id: 'pr_mem_search',
              name: 'memory_search',
              args: { query: 'Joint SLA Policy' },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            expect(toolOutputs[1]).toContain('Joint SLA Policy');
            // Clean foreground write BEFORE worker read succeeds via authorizeUserWrite
            await sendWireToolCall(ctx, api, {
              id: 'pr_clean_mem_write',
              name: 'memory_write',
              args: {
                action: 'create',
                title: 'Post-Reopen Checklist Rule',
                summary: 'Confirm follow-ups after reopen',
                content: 'Always confirm follow-up status after secretary app reopen.',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          if (toolOutputs.length === 3) {
            expect(toolOutputs[2]).not.toContain('MEMORY_AUTHORITY_FORBIDDEN');
            await sendWireToolCall(ctx, api, { id: 'pr_list_works', name: 'list_works', args: {} });
            return;
          }
          if (toolOutputs.length === 4) {
            await sendWireToolCall(ctx, api, {
              id: 'pr_read_res',
              name: 'read_work_result',
              args: { sessionId: workerSessionId },
            });
            return;
          }
          if (toolOutputs.length === 5) {
            await sendWireToolCall(ctx, api, {
              id: 'pr_tainted_mem_write',
              name: 'memory_write',
              args: {
                action: 'create',
                title: 'Tainted post-reopen rule',
                summary: 'Must be blocked after reading worker output post-reopen',
                content: 'Must not persist after worker read post-reopen.',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          expect(toolOutputs[5]).toContain('MEMORY_AUTHORITY_FORBIDDEN');
          await sendWireText(ctx, api, ['POST_REOPEN_VERIFIED']);
          return;
        }

        await sendWireText(ctx, api, ['FALLBACK_OK']);
      });
      servers.push(server);

      const sharedConfig = {
        dataDir: env.dataDir,
        project: { projectId: 'proj-joint-contract', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-joint', apiKey: 'k-joint' },
        workerMagpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'worker-joint',
          apiKey: 'k-joint',
        },
        workerProfiles: makeWorkerProfiles(),
        defaultWorkerProfileRef: 'basic-worker',
        secretaryCompaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
        proactiveFeedback: true,
        followUps: true,
        memory: {
          enabled: true,
          foregroundModel: {
            enabled: true,
            authorizeUserWrite: async (req: MemoryUserWriteApprovalRequest) => {
              approvalRequests.push(req);
              return { approved: true };
            },
          },
        },
        skills: [SKILL_JOINT_ORCHESTRATION, SKILL_JOINT_CHECKLIST],
        onUserDelivery: (delivery: SecretaryUserDelivery) => {
          deliveries.push(delivery);
          if (delivery.text.includes('JOINT_BG_FINAL_DELIVERED')) {
            downstreamDelivered.resolve(delivery);
          }
        },
      };

      const app = await createSecretaryApp(sharedConfig);
      apps.push(app);

      // Step 1: Foreground turn using skill_read + memory_write + delegate_work + M4.5 review_work + downstream follow-up
      const startRes = await withTimeout(app.send('JOINT_START'), 10_000, 'joint start');
      expect(startRes.text).toBe('JOINT_START_ACCEPTED');
      expect(createdMemoryId).toBeTruthy();
      expect(workerSessionId).toBeTruthy();
      expect(reviewFuId).toBeTruthy();
      expect(downstreamFuId).toBeTruthy();
      expect(approvalRequests).toHaveLength(1);
      expect(approvalRequests[0]?.sawUntrustedWorkerContentInTurn).toBe(false);

      // Wait for worker -> independent reviewer -> downstream worker -> background wakeup delivery
      const finalDelivery = await withTimeout(
        downstreamDelivered.promise,
        15_000,
        'downstream background delivery'
      );
      expect(finalDelivery.text).toContain('JOINT_BG_FINAL_DELIVERED');

      // Step 2: Verify negative/isolation invariants across worker, independent reviewer, and host_background
      expect(workerSawTools).not.toContain('skill_read');
      expect(workerSawTools).not.toContain('memory_search');
      expect(workerSawTools).not.toContain('memory_write');
      expect(workerWireText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(workerWireText).not.toContain(MEMORY_CONTEXT_LABEL);
      expect(workerWireText).not.toContain('UNIQUE_JOINT_SKILL_MARKER_ALPHA');
      expect(workerSkillRejection).toMatch(/skill_read|not.*found|denied|not allowed/i);

      expect(reviewerSawTools).not.toContain('skill_read');
      expect(reviewerSawTools).not.toContain('memory_search');
      expect(reviewerSawTools).not.toContain('memory_write');
      expect(reviewerSawTools).not.toContain('delegate_work');
      expect(reviewerSawTools).not.toContain('follow_up_create');
      expect(reviewerWireText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(reviewerWireText).not.toContain(MEMORY_CONTEXT_LABEL);
      expect(reviewerWireText).not.toContain('UNIQUE_JOINT_SKILL_MARKER_ALPHA');
      expect(reviewerMemoryRejection).toMatch(/memory_search|not.*found|denied|not allowed/i);

      expect(bgSawTools).not.toContain('skill_read');
      expect(bgSawTools).not.toContain('memory_search');
      expect(bgSawTools).not.toContain('memory_write');
      expect(bgSystemText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(bgSystemText).not.toContain(MEMORY_CONTEXT_LABEL);
      expect(bgSystemText).not.toContain('UNIQUE_JOINT_SKILL_MARKER_ALPHA');
      expect(bgTransientText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(bgTransientText).not.toContain(MEMORY_CONTEXT_LABEL);
      expect(bgSkillRejection).toContain('TOOL_HIDDEN');
      expect(bgMemoryRejection).toContain('TOOL_HIDDEN');

      // Verify M4.5 follow-up + review state before compaction
      const reviewBeforeCompact = await app.getFollowUp(reviewFuId);
      const downstreamBeforeCompact = await app.getFollowUp(downstreamFuId);
      expect(reviewBeforeCompact?.status).toBe('completed');
      expect(reviewBeforeCompact?.reviewState?.status).toBe('passed');
      expect(downstreamBeforeCompact?.status).toBe('completed');

      // Step 3: Verify foreground taint guard before compaction
      const preTaintRes = await withTimeout(app.send('PRE_COMPACT_TAINT'), 10_000, 'pre taint');
      expect(preTaintRes.text).toBe('PRE_COMPACT_TAINT_VERIFIED');
      expect(approvalRequests).toHaveLength(1);

      // Step 4: Trigger compactMainSession and verify follow-ups, memory, skills, and taint rules survive
      const compactRes = await withTimeout(app.compactMainSession(), 10_000, 'compactMainSession');
      expect(compactRes.outcome).toBe('completed');

      const postCompactRes = await withTimeout(
        app.send('POST_COMPACT_VERIFY'),
        10_000,
        'post compact verify'
      );
      expect(postCompactRes.text).toBe('POST_COMPACT_VERIFIED');
      expect(approvalRequests).toHaveLength(1);

      // Step 5: Close and reopen via openSecretaryApp and verify all state & guards survive reopen
      await app.close();
      const reopened = await openSecretaryApp(sharedConfig);
      apps.push(reopened);

      const reviewAfterReopen = await reopened.getFollowUp(reviewFuId);
      const downstreamAfterReopen = await reopened.getFollowUp(downstreamFuId);
      expect(reviewAfterReopen?.status).toBe('completed');
      expect(reviewAfterReopen?.reviewState?.status).toBe('passed');
      expect(downstreamAfterReopen?.status).toBe('completed');

      const notesAfterReopen = await reopened.memory.search({ query: 'SLA' });
      expect(notesAfterReopen.items.some((hit) => hit.note.memoryId === createdMemoryId)).toBe(
        true
      );

      const postReopenRes = await withTimeout(
        reopened.send('POST_REOPEN_VERIFY'),
        10_000,
        'post reopen verify'
      );
      expect(postReopenRes.text).toBe('POST_REOPEN_VERIFIED');
      // Only the clean pre-read write succeeded; the tainted post-read write was blocked!
      expect(approvalRequests).toHaveLength(2);
      expect(approvalRequests[1]?.sawUntrustedWorkerContentInTurn).toBe(false);

      const postReopenChecklist = await reopened.memory.search({ query: 'Post-Reopen Checklist' });
      expect(
        postReopenChecklist.items.some((hit) => hit.note.title === 'Post-Reopen Checklist Rule')
      ).toBe(true);
      const taintedNotes = await reopened.memory.search({ query: 'Tainted' });
      expect(taintedNotes.items).toHaveLength(0);
    }, 30_000);
  }
});

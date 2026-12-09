import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as unknown[][], resolvedJson: '' }));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => {
        const q: Record<string, unknown> = {};
        for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy']) q[method] = () => q;
        q.limit = async () => state.rows.shift() ?? [];
        return q;
      },
    },
    tx: async (_operation: string, input: { snapshot: { resolvedJson: string } }) => {
      state.resolvedJson = input.snapshot.resolvedJson;
    },
  }),
}));

import { agentBotActivityRouteKey } from '../../../shared/botDmThread.js';
import {
  BotCapabilityRefreshDeferredError,
  createBotCompactRuntimeRefreshCoordinator,
  prepareBotCapabilityEpochBeforeSend,
  type BotCompactRuntimeSession,
} from '../botCompactRuntimeRefresh.js';
import { hydrateBotProfileRuntime } from '../botProfileRuntime.js';
import { applyTeammateTemplate, teammateTemplateFiles } from '../botProjectTemplate.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';

function seedBot(input: {
  botId: string;
  displayName: string;
  role: string;
  routeKey: string | null;
  projectMode?: boolean;
  previousRuntimeEpochSha?: string;
}) {
  state.rows = [
    [{ botId: input.botId, role: input.role, routeKey: input.routeKey, profileVersion: 1 }],
    [{ displayName: input.displayName, status: 'active', description: `${input.displayName} role` }],
    [{ identitySource: `You are ${input.displayName}.`, capabilitiesJson: JSON.stringify({ projectMode: input.projectMode ?? true, memory: true }) }],
    input.previousRuntimeEpochSha
      ? [{ profileVersion: 1, resolvedJson: JSON.stringify({ runtimeEpoch: { sha256: input.previousRuntimeEpochSha } }) }]
      : [],
  ];
}

describe('shared buddy handoff defaults and account rules across all entry points', () => {
  let tempDir = '';
  afterEach(async () => {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
    tempDir = '';
  });

  it('injects built-in defaults when account rules are empty across Cindy Bot, Agent Bot activity, and new buddy', async () => {
    for (const target of [
      { botId: 'cindy-default', displayName: 'Cindy', role: 'canonical', routeKey: null },
      { botId: 'bot-work', displayName: '工作', role: 'thread', routeKey: agentBotActivityRouteKey('main-1', 'msg-1') },
      { botId: 'bot-new', displayName: '新伙伴', role: 'canonical', routeKey: null },
    ]) {
      seedBot(target);
      const opts: MakerSessionCreateOpts = { id: `sess-${target.botId}`, agentKind: 'claude-code', workingDir: `/bots/${target.botId}/workspace`, model: 'm' };
      await hydrateBotProfileRuntime(opts, { readAccountHandoffRules: () => null }, { persistSnapshot: false });
      expect(opts.botProfileContextPrompt).toContain('## Task handoff and execution policy');
      expect(opts.botProfileContextPrompt).toContain('including read-only code/config checks');
      expect(opts.botProfileContextPrompt).toContain('never by turn count');
      expect(opts.botProfileContextPrompt).not.toContain('### Account handoff rules');
      expect(opts.botProfileContextPrompt?.includes('Agent Bot activity unit coordination')).toBe(target.role === 'thread');
    }
  });

  it('shares updated account rules across all three entry points on next turn and preserves running turns', async () => {
    let accountRules = 'Account rule v1: copy user message verbatim.';
    const loadedPrompts = new Map<string, string>();
    const snapshots = new Map<string, string>();

    const hydrate = async (target: { botId: string; displayName: string; role: string; routeKey: string | null }) => {
      const previousEpoch = snapshots.get(target.botId);
      seedBot({ ...target, previousRuntimeEpochSha: previousEpoch });
      const opts: MakerSessionCreateOpts = { id: `sess-${target.botId}`, agentKind: 'codex', workingDir: `/bots/${target.botId}/workspace`, model: 'm' };
      const snapshot = await hydrateBotProfileRuntime(opts, {
        readAccountHandoffRules: () => accountRules,
      });
      snapshots.set(target.botId, JSON.parse(state.resolvedJson).runtimeEpoch.sha256);
      loadedPrompts.set(target.botId, opts.botProfileContextPrompt ?? '');
      const epochMatch = snapshot ? opts.botProfileContextPrompt : '';
      expect(epochMatch).toContain(accountRules);
      return snapshot;
    };

    const entries = [
      { botId: 'cindy-default', displayName: 'Cindy', role: 'canonical', routeKey: null },
      { botId: 'bot-work', displayName: '工作', role: 'thread', routeKey: agentBotActivityRouteKey('main-1', 'msg-1') },
      { botId: 'bot-new', displayName: '新伙伴', role: 'canonical', routeKey: null },
    ];

    for (const entry of entries) {
      await hydrate(entry);
      expect(loadedPrompts.get(entry.botId)).toContain('Account rule v1: copy user message verbatim.');
    }

    accountRules = 'Account rule v2: workbench progress stays 2-4 sentences.';
    let refreshedCount = 0;
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh: async () => {
        refreshedCount += 1;
        return 'refreshed';
      },
    });

    const idleSession = (id: string): BotCompactRuntimeSession => ({
      id,
      instanceId: `inst-${id}`,
      isTurnRunning: () => false,
      listBackgroundTasks: () => [],
    });

    for (const entry of entries) {
      const outcome = await prepareBotCapabilityEpochBeforeSend(idleSession(`sess-${entry.botId}`), {
        coordinator,
        readSession: async () => ({ role: entry.role, source: 'bot', status: 'active', workingDir: `/bots/${entry.botId}/workspace` }),
        preflight: async () => {
          const snapshot = await hydrate(entry);
          expect(snapshot?.runtimeEpochBaseline).toBe(true);
          return snapshot?.runtimeEpochChanged ?? false;
        },
      });
      expect(outcome).toBe('refreshed');
      expect(loadedPrompts.get(entry.botId)).toContain('Account rule v2: workbench progress stays 2-4 sentences.');
    }
    expect(refreshedCount).toBe(3);

    const runningTurnPrompt = loadedPrompts.get('cindy-default');
    accountRules = 'Account rule v3: while turn is active.';
    const runningOutcome = await prepareBotCapabilityEpochBeforeSend({
      id: 'sess-running',
      instanceId: 'inst-running',
      isTurnRunning: () => true,
      listBackgroundTasks: () => [],
    }, {
      coordinator,
      readSession: async () => ({ role: 'canonical', source: 'bot', status: 'active', workingDir: '/bots/cindy-default/workspace' }),
      preflight: async () => true,
    });
    expect(runningOutcome).toBe('deferred');
    expect(runningTurnPrompt).not.toContain('Account rule v3');
    expect(() => {
      if (runningOutcome === 'deferred') throw new BotCapabilityRefreshDeferredError();
    }).toThrow(BotCapabilityRefreshDeferredError);
  });

  it('never leaks account handoff rules to guest lanes, execution sessions, or Orca workers', async () => {
    const secretRule = 'Secret account handoff convention';

    seedBot({ botId: 'bot-a', displayName: 'Cindy', role: 'group', routeKey: 'group:g1:access:chat:1' });
    const guestOpts: MakerSessionCreateOpts = { id: 'sess-guest', agentKind: 'codex', workingDir: '/tmp/chat', model: 'm' };
    await hydrateBotProfileRuntime(guestOpts, { readAccountHandoffRules: () => secretRule }, { persistSnapshot: false });
    expect(guestOpts.botProfileContextPrompt).not.toContain(secretRule);
    expect(guestOpts.botProfileContextPrompt).not.toContain('Task handoff and execution policy');

    seedBot({ botId: 'bot-a', displayName: 'Cindy', role: 'delegation', routeKey: null });
    const execOpts: MakerSessionCreateOpts = { id: 'sess-exec', agentKind: 'codex', workingDir: '/repo/cindy', model: 'm' };
    await hydrateBotProfileRuntime(execOpts, { readAccountHandoffRules: () => secretRule }, { persistSnapshot: false });
    expect(execOpts.botProfileContextPrompt).not.toContain(secretRule);
    expect(execOpts.botProfileContextPrompt).not.toContain('Task handoff and execution policy');

    seedBot({ botId: 'bot-a', displayName: 'Cindy', role: 'collab', routeKey: null });
    const workerOpts: MakerSessionCreateOpts = { id: 'sess-worker', agentKind: 'codex', workingDir: '/bots/bot-a/workspace', model: 'm', orcaRole: 'worker' };
    await hydrateBotProfileRuntime(workerOpts, { readAccountHandoffRules: () => secretRule }, { persistSnapshot: false });
    expect(workerOpts.botProfileContextPrompt).not.toContain(secretRule);
    expect(workerOpts.botProfileContextPrompt).not.toContain('Task handoff and execution policy');
  });

  it('provisions newly created buddies with aligned v12 handoff template defaults', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'buddy-v12-'));
    await applyTeammateTemplate(tempDir, 'NewBuddy');
    const agents = await fs.readFile(path.join(tempDir, 'AGENTS.md'), 'utf8');
    const handoff = await fs.readFile(path.join(tempDir, '.agents/skills/hand-off/SKILL.md'), 'utf8');
    expect(agents).toContain('including read-only inspection');
    expect(agents).toContain('never by turn count');
    expect(handoff).toContain('including read-only inspection');
    expect(handoff).toContain('never by turn count');
    expect(handoff).not.toContain('create a one-time schedule that reads the task\'s `get_task_digest` later');
    expect(teammateTemplateFiles('NewBuddy')['.agents/skills/hand-off/SKILL.md']).toBe(handoff);
  });
});

import { createHash } from 'node:crypto';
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
import { buildMakerUserMessage, type AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { prepareSharedProjectSkillLinks } from '../../maker-host/shared-global-skills.js';
import {
  BotCapabilityRefreshDeferredError,
  createBotCompactRuntimeRefreshCoordinator,
  prepareBotCapabilityEpochBeforeSend,
  type BotCompactRuntimeSession,
} from '../botCompactRuntimeRefresh.js';
import { hydrateBotProfileRuntime } from '../botProfileRuntime.js';
import {
  OWN_RULES_HEADING,
  TEAMMATE_TEMPLATE_RECORD,
  TEAMMATE_TEMPLATE_VERSION,
  applyTeammateTemplate,
  officialHandoffSkillContent,
  teammateTemplateFiles,
} from '../botProjectTemplate.js';
import { botSkillRootDir } from '../botSkillStore.js';
import { collectBotOwnSkillMounts } from '../botSkillService.js';
import { buildWireMessageSourceNote } from '../messageSourceNote.js';
import { queuedTurnBatchSource } from '../queuedTurnBatch.js';
import { sessionQueueOriginForDispatcher } from '../sessionControlService.js';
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

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('converged buddy handoff skill and account rules across all entry points', () => {
  let tempDir = '';
  afterEach(async () => {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
    tempDir = '';
  });

  it('points all three entry points to the official hand-off skill without repeating default workflow prose', async () => {
    for (const target of [
      { botId: 'cindy-default', displayName: 'Cindy', role: 'canonical', routeKey: null },
      { botId: 'bot-work', displayName: '工作', role: 'thread', routeKey: agentBotActivityRouteKey('main-1', 'msg-1') },
      { botId: 'bot-new', displayName: '新伙伴', role: 'canonical', routeKey: null },
    ]) {
      seedBot(target);
      const opts: MakerSessionCreateOpts = { id: `sess-${target.botId}`, agentKind: 'claude-code', workingDir: `/bots/${target.botId}/workspace`, model: 'm' };
      await hydrateBotProfileRuntime(opts, { readAccountHandoffRules: () => null }, { persistSnapshot: false });
      expect(opts.botProfileContextPrompt).toContain('## Task handoff');
      expect(opts.botProfileContextPrompt).toContain('official `hand-off` skill');
      expect(opts.botProfileContextPrompt).not.toContain('## Task handoff and execution policy');
      expect(opts.botProfileContextPrompt).not.toContain('including read-only code/config checks');
      expect(opts.botProfileContextPrompt).not.toContain('never by turn count');
      expect(opts.botProfileContextPrompt).not.toContain('Agent Bot activity unit coordination');
      expect(opts.botProfileContextPrompt).not.toContain('### Account handoff rules');
      expect(opts.botProfileContextPrompt).not.toContain('including its Agent Bot activity section');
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
      getTurnControlSnapshot: () => ({ active: false }),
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
      getTurnControlSnapshot: () => ({ active: false }),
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
    expect(guestOpts.botProfileContextPrompt).not.toContain('## Task handoff');

    seedBot({ botId: 'bot-a', displayName: 'Cindy', role: 'delegation', routeKey: null });
    const execOpts: MakerSessionCreateOpts = { id: 'sess-exec', agentKind: 'codex', workingDir: '/repo/cindy', model: 'm' };
    await hydrateBotProfileRuntime(execOpts, { readAccountHandoffRules: () => secretRule }, { persistSnapshot: false });
    expect(execOpts.botProfileContextPrompt).not.toContain(secretRule);
    expect(execOpts.botProfileContextPrompt).not.toContain('## Task handoff');

    seedBot({ botId: 'bot-a', displayName: 'Cindy', role: 'collab', routeKey: null });
    const workerOpts: MakerSessionCreateOpts = { id: 'sess-worker', agentKind: 'codex', workingDir: '/bots/bot-a/workspace', model: 'm', orcaRole: 'worker' };
    await hydrateBotProfileRuntime(workerOpts, { readAccountHandoffRules: () => secretRule }, { persistSnapshot: false });
    expect(workerOpts.botProfileContextPrompt).not.toContain(secretRule);
    expect(workerOpts.botProfileContextPrompt).not.toContain('## Task handoff');
  });

  it('provisions newly created buddies with v18 official AGENTS.md pointer and complete official hand-off skill', async () => {
    expect(TEAMMATE_TEMPLATE_VERSION).toBe(18);
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'buddy-v18-'));
    await applyTeammateTemplate(tempDir, 'NewBuddy');
    const agents = await fs.readFile(path.join(tempDir, 'AGENTS.md'), 'utf8');
    const handoff = await fs.readFile(path.join(tempDir, '.agents/skills/hand-off/SKILL.md'), 'utf8');

    expect(agents).toContain('Start that task with the hand-off skill before you begin');
    expect(agents).not.toContain('Follow the `hand-off` skill and the account');
    expect(agents).not.toContain('including read-only inspection');
    expect(agents).not.toContain('never by turn count');

    expect(handoff).toContain('Choose the project. Work on a repository or folder belongs to that project');
    expect(handoff).toContain('Reuse before creating');
    expect(handoff).toContain('End the brief with: "When you are done, send the result back with `send_to_session`');
    expect(handoff).toContain('mark it done with `complete_sessions` (ordinary tasks archive cleanly; worktree tasks stay active with their worktree preserved');
    expect(handoff).toContain('Leave tasks open while they are still waiting on a pull request, CI, an external reply, or ongoing follow-up');
    expect(handoff).toContain('For long or important work, also create a one-time schedule');
    expect(handoff).toContain('get_task_digest');
    expect(handoff).toContain('delivery: "steer"');
    expect(handoff).not.toContain('Decide what stays here vs. hands off');
    expect(handoff).not.toContain('## In an Agent Bot activity');
    expect(handoff).not.toContain('original attachments are forwarded automatically with the handoff');
    expect(teammateTemplateFiles('NewBuddy')['.agents/skills/hand-off/SKILL.md']).toBe(handoff);
    expect(officialHandoffSkillContent()).toBe(handoff);

    const linked = await prepareSharedProjectSkillLinks({ workingDir: tempDir });
    expect(linked.warnings).toEqual([]);
    expect(await fs.readFile(path.join(tempDir, '.claude/skills/hand-off/SKILL.md'), 'utf8')).toBe(handoff);
  });

  it('assembles verbatim text, forwarded attachments, and a single channel reply instruction for buddy_activity vs send_to_session', () => {
    const body = '那就按这个方案改吧，消息原样转发，再带上附件。\n\n必要背景：原会话 675ae745；不要重启共享 Cindy Dev。';
    const imageUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const attachedFiles: NonNullable<AgentInputQueuedMessage['files']> = [
      {
        id: 'img-1',
        name: 'right-tab.png',
        originalName: 'right-tab.png',
        path: '',
        pathOrigin: 'desktop-host',
        url: imageUrl,
        ext: '.png',
        size: 1200,
        category: 'image',
        mimeType: 'image/png',
      },
      {
        id: 'file-1',
        name: 'notes.md',
        path: '/tmp/notes.md',
        ext: '.md',
        size: 64,
        category: 'text',
        mimeType: 'text/plain',
      },
    ];
    const requestReceipt = {
      kind: 'agent-request' as const,
      request: {
        sessionId: '4520b633-4ea0-4880-86e6-80e761e20486',
        clientId: 'user-msg-1',
        plainBody: true as const,
        delegatedText: body,
      },
    };
    const buildItem = (isBuddyActivity: boolean): AgentInputQueuedMessage => ({
      clientId: isBuddyActivity ? 'buddy-activity:dispatch:act-1' : 'normal-1',
      text: body,
      persistedContent: JSON.stringify({
        text: body,
        images: [{ url: imageUrl, mimeType: 'image/png', originalName: 'right-tab.png' }],
        files: [{ name: 'notes.md', path: '/tmp/notes.md' }],
      }),
      files: attachedFiles,
      autoReviewUserText: requestReceipt,
      origin: sessionQueueOriginForDispatcher({
        dispatcherSessionId: '4520b633-4ea0-4880-86e6-80e761e20486',
        dispatcherBot: { id: 'cindy-default', name: 'Cindy' },
        dispatcherMessageClientId: 'user-msg-1',
        message: body,
        ...(isBuddyActivity ? { buddyActivity: { activityId: 'act-1', kind: 'project' } } : {}),
      }),
      model: 'm',
      effort: '',
      permissionMode: 'bypassPermissions',
      workingDir: '/repo/cindy',
      chatMessage: {
        clientId: 'm1',
        role: 'user',
        content: body,
        images: [{ url: imageUrl, mimeType: 'image/png', originalName: 'right-tab.png' }],
        files: [{ name: 'notes.md', path: '/tmp/notes.md' }],
      },
      createOpts: { agentKind: 'codex', model: 'm', workingDir: '/repo/cindy' },
    });

    const activityItem = buildItem(true);
    expect(activityItem.persistedContent).not.toContain('[Buddy activity');
    expect(activityItem.persistedContent).not.toContain('send_to_session');
    expect(queuedTurnBatchSource(activityItem)).toBeNull();

    const wire = buildMakerUserMessage(activityItem) as { type: 'user'; content: Array<Record<string, unknown>> };
    expect(wire.content).toEqual([
      { type: 'text', text: body },
      { type: 'image', path: imageUrl, mimeType: 'image/png', pathOrigin: 'desktop-host' },
      { type: 'file', path: '/tmp/notes.md', mimeType: 'text/plain' },
    ]);

    const activityNote = buildWireMessageSourceNote(
      { origin: activityItem.origin, autoReviewUserText: activityItem.autoReviewUserText },
      { visibleText: body, sendToSession: { agentKind: 'codex', supportsRemote: true } },
    )!;
    expect(activityNote).toContain('由伙伴「Cindy」(bot_id: cindy-default)');
    expect(activityNote).toContain('宿主已核实这条消息代表用户对本任务的请求');
    expect(activityNote).toContain('name="buddy_activity"');
    expect(activityNote).not.toContain('send_to_session');

    const directItem = buildItem(false);
    const directNote = buildWireMessageSourceNote(
      { origin: directItem.origin, autoReviewUserText: directItem.autoReviewUserText },
      { visibleText: body, sendToSession: { agentKind: 'codex', supportsRemote: true } },
    )!;
    expect(directNote).toContain('由伙伴「Cindy」(bot_id: cindy-default)');
    expect(directNote).toContain('宿主已核实这条消息代表用户对本任务的请求');
    expect(directNote).toContain('name="send_to_session"');
    expect(directNote).not.toContain('buddy_activity');
    expect(directNote).not.toContain('[Buddy activity');
  });

  it('upgrades unmodified v12 AGENTS.md cleanly and preserves edited AGENTS.md plus buddy own rules on v13 upgrade', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'buddy-v12-upgrade-'));
    const unmodifiedDir = path.join(tempDir, 'unmodified');
    const customizedDir = path.join(tempDir, 'customized');
    const oldAgents = '# Cindy · project rules\n\n## Talk here, work in tasks\n\nOld duplicated rules.\n';
    const oldSkill = '---\nname: hand-off\ndescription: Old\n---\n\n# Hand-off\n\nOld standard.\n\n## Your own rules\n\nKeep per-buddy note.\n';
    const oldStandard = '---\nname: hand-off\ndescription: Old\n---\n\n# Hand-off\n\nOld standard.\n';

    for (const dir of [unmodifiedDir, customizedDir]) {
      await fs.mkdir(path.join(dir, '.agents/skills/hand-off'), { recursive: true });
      await fs.mkdir(path.join(dir, '.cindy'), { recursive: true });
      await fs.writeFile(path.join(dir, '.agents/skills/hand-off/SKILL.md'), oldSkill);
      await fs.writeFile(path.join(dir, TEAMMATE_TEMPLATE_RECORD), JSON.stringify({
        version: 12,
        files: {
          'AGENTS.md': sha(oldAgents),
          '.agents/skills/hand-off/SKILL.md': sha(oldStandard),
        },
      }));
    }
    await fs.writeFile(path.join(unmodifiedDir, 'AGENTS.md'), oldAgents);
    await fs.writeFile(path.join(customizedDir, 'AGENTS.md'), `${oldAgents}\nCustom user section.\n`);

    const readPrev = async (relative: string, expectedSha?: string) => (
      relative === '.agents/skills/hand-off/SKILL.md' && expectedSha === sha(oldStandard) ? oldStandard : null
    );
    await applyTeammateTemplate(unmodifiedDir, 'Cindy', undefined, undefined, readPrev);
    await applyTeammateTemplate(customizedDir, '工作', undefined, undefined, readPrev);

    const upgradedAgents = await fs.readFile(path.join(unmodifiedDir, 'AGENTS.md'), 'utf8');
    expect(upgradedAgents).toContain('Start that task with the hand-off skill before you begin');
    expect(upgradedAgents).not.toContain('Old duplicated rules.');
    expect(JSON.parse(await fs.readFile(path.join(unmodifiedDir, TEAMMATE_TEMPLATE_RECORD), 'utf8')).pending).toBeUndefined();

    const customAgents = await fs.readFile(path.join(customizedDir, 'AGENTS.md'), 'utf8');
    expect(customAgents).toContain('Custom user section.');
    expect(await fs.readFile(path.join(customizedDir, '.cindy/template/AGENTS.md'), 'utf8')).toContain('Start that task with the hand-off skill before you begin');
    expect(JSON.parse(await fs.readFile(path.join(customizedDir, TEAMMATE_TEMPLATE_RECORD), 'utf8')).pending).toEqual(['AGENTS.md']);

    const upgradedSkill = await fs.readFile(path.join(customizedDir, '.agents/skills/hand-off/SKILL.md'), 'utf8');
    expect(upgradedSkill).toContain('Choose the project. Work on a repository or folder belongs to that project');
    expect(upgradedSkill).not.toContain('## In an Agent Bot activity');
    expect(upgradedSkill).toContain(OWN_RULES_HEADING);
    expect(upgradedSkill).toContain('Keep per-buddy note.');
  });

  it('mounts official hand-off fallback only when missing and not disabled, without duplicating workspace skills', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'buddy-handoff-mount-'));

    const botWithWorkspace = 'bot-workspace';
    const ws = path.join(botSkillRootDir(tempDir, botWithWorkspace), 'workspace');
    await applyTeammateTemplate(ws, 'Cindy');
    const wsMounts = await collectBotOwnSkillMounts(botWithWorkspace, {
      userDataDir: tempDir,
      readProjectMode: async () => true,
    });
    expect(wsMounts.officialHandoff).toBeUndefined();

    const botClassic = 'bot-classic';
    const classicMounts = await collectBotOwnSkillMounts(botClassic, {
      userDataDir: tempDir,
      readProjectMode: async () => false,
    });
    expect(classicMounts.officialHandoff).toBeDefined();
    expect(await fs.readFile(classicMounts.officialHandoff!.skill.filePath, 'utf8')).toBe(officialHandoffSkillContent());

    for (const target of [
      { botId: botClassic, displayName: 'Classic', role: 'canonical', routeKey: null, projectMode: false },
      { botId: botClassic, displayName: '工作', role: 'thread', routeKey: agentBotActivityRouteKey('m1', 'c1'), projectMode: true },
    ]) {
      seedBot(target);
      const opts: MakerSessionCreateOpts = { id: `sess-mount-${target.role}`, agentKind: 'codex', workingDir: ws, model: 'm' };
      await hydrateBotProfileRuntime(opts, {
        listOwnSkills: async () => classicMounts,
      }, { persistSnapshot: false });
      expect(opts.botRuntimeProfile?.skillPolicy.ownSkills?.some((item) => item.name === 'hand-off')).toBe(true);
      expect(opts.botRuntimeProfile?.skillPolicy.ownSkillPluginRoots).toContain(classicMounts.officialHandoff!.pluginRoot);
    }

    seedBot({ botId: botClassic, displayName: 'Guest', role: 'group', routeKey: 'group:g1:access:chat:1', projectMode: false });
    const guestOpts: MakerSessionCreateOpts = { id: 'sess-guest-mount', agentKind: 'codex', workingDir: '/tmp/chat', model: 'm' };
    await hydrateBotProfileRuntime(guestOpts, { listOwnSkills: async () => classicMounts }, { persistSnapshot: false });
    expect(guestOpts.botRuntimeProfile?.skillPolicy.ownSkills ?? []).toEqual([]);

    const botDisabled = 'bot-disabled';
    await fs.mkdir(path.join(botSkillRootDir(tempDir, botDisabled), 'disabled-skills', 'hand-off'), { recursive: true });
    await fs.writeFile(
      path.join(botSkillRootDir(tempDir, botDisabled), 'disabled-skills', 'hand-off', 'SKILL.md'),
      officialHandoffSkillContent(),
    );
    const disabledMounts = await collectBotOwnSkillMounts(botDisabled, {
      userDataDir: tempDir,
      readProjectMode: async () => true,
    });
    expect(disabledMounts.officialHandoff).toBeUndefined();
  });
});

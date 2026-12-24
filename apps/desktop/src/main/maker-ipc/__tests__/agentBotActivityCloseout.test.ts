import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { execFile as execFileCallback } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { AgentBotActivityCloseout, AgentBotCloseoutItem } from '../../../shared/agentBotActivities.js';
import {
  AgentBotCloseoutBlocked,
  retainedWorktreeResult,
  buildAgentBotCloseoutContinuationPrompt,
  classifyCloseoutExecutionResult,
  closeoutCoreRulesFromSkill,
  detectProjectCloseoutSkill,
  finishAgentBotActivity,
  hasExternalCloseoutSend,
  inspectCloseoutMainWorkspace,
  reconcileCloseoutItemsAfterArchive,
} from '../agentBotActivityCloseout.js';
import { closeoutInventoryBlockers } from '../agentBotCloseoutRuntime.js';
import { hasSendToSessionLock, withSendToSessionLock } from '../sendToSessionLock.js';

const activity = { updatedAt: 10, inputRevision: '1:1' };
const execFile = promisify(execFileCallback);

it('keeps dirty files visible when closeout has no managed worktree', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-bot-main-workspace-'));
  try {
    await execFile('git', ['init', '-q', dir]);
    await writeFile(path.join(dir, 'draft.txt'), 'draft');
    await expect(inspectCloseoutMainWorkspace(dir)).resolves.toMatchObject({
      status: 'dirty_files',
      keepReason: 'files',
      dirtyCount: 1,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('ignores gitignored runtime files while still reporting uncommitted and untracked files in the main workspace', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-bot-main-workspace-ignored-'));
  try {
    await execFile('git', ['init', '-q', dir]);
    await execFile('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
    await execFile('git', ['-C', dir, 'config', 'user.name', 'Test User']);
    await writeFile(path.join(dir, '.gitignore'), '.cindy/memory/\nignored.log\n');
    await writeFile(path.join(dir, 'tracked.txt'), 'v1\n');
    await execFile('git', ['-C', dir, 'add', '.gitignore', 'tracked.txt']);
    await execFile('git', ['-C', dir, 'commit', '-q', '-m', 'init']);

    await mkdir(path.join(dir, '.cindy', 'memory'), { recursive: true });
    await writeFile(path.join(dir, '.cindy', 'memory', 'index.md'), 'runtime');
    await writeFile(path.join(dir, 'ignored.log'), 'log');

    await expect(inspectCloseoutMainWorkspace(dir)).resolves.toEqual({ status: 'none' });

    await writeFile(path.join(dir, 'draft.txt'), 'draft');
    await writeFile(path.join(dir, 'tracked.txt'), 'v2\n');

    await expect(inspectCloseoutMainWorkspace(dir)).resolves.toMatchObject({
      status: 'dirty_files',
      keepReason: 'files',
      dirtyCount: 2,
      dirtySample: [' M tracked.txt', '?? draft.txt'],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps an empty activity visible until the original closeout result is confirmed', async () => {
  const receipts: AgentBotActivityCloseout[] = [];
  const persist = async (receipt: AgentBotActivityCloseout) => { receipts.push(receipt); };
  const publish = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const ports = { persist, inspect: async () => [], publish };
  expect(await finishAgentBotActivity(activity, undefined, ports)).toBe('pending');
  expect(receipts.map(row => row.phase)).toEqual(['working', 'ready', 'ready']);
  expect(receipts.at(-1)?.failure).toBe('publication');
  expect(await finishAgentBotActivity(activity, receipts.at(-1), ports)).toBe('ok');
  expect(receipts.at(-1)?.phase).toBe('completed');
  expect(new Set(receipts.map(row => row.id)).size).toBe(1);
  expect(await finishAgentBotActivity(activity, receipts.at(-1), ports)).toBe('ok');
  expect(publish).toHaveBeenCalledTimes(2);
});

it('recognizes an external send lock, but ignores the route lock acquired by closeout itself', async () => {
  let release!: () => void;
  let acquired!: () => void;
  const active = new Promise<void>(resolve => { acquired = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const running = withSendToSessionLock('lane', async () => {
    expect(hasSendToSessionLock('lane')).toBe(true);
    expect(hasExternalCloseoutSend('lane')).toBe(false);
    acquired();
    await held;
  });
  await active;
  try {
    expect(hasExternalCloseoutSend('lane')).toBe(true);
  } finally {
    release();
    await running;
  }
});

it('persists an inspection blocker and an archive failure without replacing the publication receipt', async () => {
  const receipts: AgentBotActivityCloseout[] = [];
  const persist = async (value: AgentBotActivityCloseout) => { receipts.push(value); };
  const publish = vi.fn(async () => true);
  expect(await finishAgentBotActivity(activity, undefined, {
    persist, publish, inspect: async () => { throw new AgentBotCloseoutBlocked('busy'); },
  })).toBe('pending');
  expect(receipts.at(-1)).toMatchObject({ phase: 'pending', failure: 'busy' });
  expect(publish).not.toHaveBeenCalled();
  expect(await finishAgentBotActivity(activity, receipts.at(-1), {
    inspect: async () => [], publish,
    persist: async value => {
      if (value.phase === 'completed') throw new Error('Unconfirmed archive write');
      await persist(value);
    },
    persistFailure: persist,
  })).toBe('pending');
  expect(receipts.at(-1)).toMatchObject({ phase: 'ready', failure: 'archiving' });
  expect(publish).toHaveBeenCalledOnce();
  expect(receipts.at(-1)?.id).toBe(receipts[0]?.id);
});

it('records specific occupied resources and starts a fresh receipt after a supplement at the same timestamp', async () => {
  const receipts: AgentBotActivityCloseout[] = [];
  const blocked: AgentBotCloseoutItem = { sessionId: 'run', title: 'Demo', state: 'pending', reason: 'busy' };
  const inspect = vi.fn().mockResolvedValueOnce([blocked]).mockResolvedValueOnce([{ ...blocked, state: 'recycled', reason: undefined }]);
  const publish = vi.fn(async () => true);
  const ports = { persist: async (item: AgentBotActivityCloseout) => { receipts.push(item); }, inspect, publish };
  expect(await finishAgentBotActivity(activity, undefined, ports)).toBe('pending');
  const previous = receipts.at(-1)!;
  expect(previous).toMatchObject({ phase: 'pending', items: [blocked] });
  expect(publish).not.toHaveBeenCalled();
  expect(await finishAgentBotActivity({ ...activity, inputRevision: '2:2' }, previous, ports)).toBe('ok');
  expect(receipts.at(-1)?.id).not.toBe(previous.id);
  expect(receipts.at(-1)?.items).toMatchObject([{ state: 'recycled' }]);
});

it('blocks closeout for a protected execution while keeping busy or undelivered blocking reasons', () => {
  const entry = { sessionId: 'taken-over', title: 'Taken over execution' };
  const retained = classifyCloseoutExecutionResult({
    entry,
    fallbackBusy: false,
    delivered: true,
    protectedFromArchive: true,
    needsProjectCleanup: true,
    worktreeKeepReason: 'files',
    removed: false,
    status: 'active',
  });
  expect(retained).toEqual({ ...entry, state: 'pending', reason: 'protected' });
  expect(closeoutInventoryBlockers({
    executions: [{
      ...entry,
      activities: [{ id: 'a', kind: 'project', phase: 'completed', revision: 1, deliveryVisible: true }],
      status: 'active',
      busy: false,
      protected: true,
      worktree: { status: 'protected', keepReason: 'protected', branch: 'feat', sourceBranch: 'dev' },
      result: retained,
    }],
    temporary: [],
  }, [])).toEqual([{ sessionId: 'taken-over', reason: 'protected' }]);

  expect(classifyCloseoutExecutionResult({
    entry,
    fallbackBusy: true,
    delivered: true,
    protectedFromArchive: true,
    needsProjectCleanup: false,
    removed: false,
    status: 'active',
  })).toEqual({ ...entry, state: 'pending', reason: 'busy' });

  expect(classifyCloseoutExecutionResult({
    entry,
    fallbackBusy: false,
    delivered: false,
    protectedFromArchive: true,
    needsProjectCleanup: false,
    removed: false,
    status: 'active',
  })).toEqual({ ...entry, state: 'pending', reason: 'delivery' });

  expect(classifyCloseoutExecutionResult({
    entry,
    deferredReason: 'viewed',
    fallbackBusy: false,
    delivered: true,
    protectedFromArchive: false,
    needsProjectCleanup: false,
    removed: false,
    status: 'active',
  })).toEqual({ ...entry, state: 'pending', reason: 'viewed' });
});

it('detects a project closeout skill and falls back to built-in core rules without idle-only instructions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-bot-closeout-skill-'));
  const fallbackSkill = [
    '---',
    'name: activity-closeout',
    '---',
    'Core closeout rules:',
    '- Verify deliverables before cleanup.',
    '',
    '## Execution session idle review',
    'Call session_closeout once.',
  ].join('\n');
  try {
    expect(await detectProjectCloseoutSkill(dir)).toBeUndefined();
    expect(closeoutCoreRulesFromSkill(fallbackSkill)).toBe('Core closeout rules:\n- Verify deliverables before cleanup.');
    const fallbackPrompt = buildAgentBotCloseoutContinuationPrompt({
      projectPath: dir,
      fallbackSkill,
      ownerText: '收尾',
      ownerMessage: '收尾',
    });
    expect(fallbackPrompt).toContain('Verify deliverables before cleanup.');
    expect(fallbackPrompt).not.toContain('session_closeout');
    expect(fallbackPrompt).toContain('Owner request: 收尾');

    const skillPath = path.join(dir, '.agents', 'skills', 'task-finish', 'SKILL.md');
    await mkdir(path.dirname(skillPath), { recursive: true });
    await writeFile(skillPath, '# task-finish\n');
    const detected = await detectProjectCloseoutSkill(dir);
    expect(detected).toEqual({ name: 'task-finish', path: path.resolve(skillPath) });
    const projectPrompt = buildAgentBotCloseoutContinuationPrompt({
      projectPath: dir,
      detectedSkill: detected,
      fallbackSkill,
      ownerText: '收尾归档',
      ownerMessage: '收尾归档',
    });
    expect(projectPrompt).toContain('`task-finish`');
    expect(projectPrompt).toContain(path.resolve(skillPath));
    expect(projectPrompt).not.toContain('Core closeout rules:');

    const outside = await mkdtemp(path.join(tmpdir(), 'agent-bot-closeout-outside-'));
    const linkedDir = await mkdtemp(path.join(tmpdir(), 'agent-bot-closeout-symlink-'));
    try {
      const targetInside = path.join(linkedDir, 'shared', 'task-finish.md');
      await mkdir(path.dirname(targetInside), { recursive: true });
      await writeFile(targetInside, '# shared\n');
      const insideLink = path.join(linkedDir, '.agents', 'skills', 'task-finish', 'SKILL.md');
      await mkdir(path.dirname(insideLink), { recursive: true });
      await symlink(targetInside, insideLink);
      expect(await detectProjectCloseoutSkill(linkedDir)).toEqual({ name: 'task-finish', path: path.resolve(insideLink) });

      const targetOutside = path.join(outside, 'SKILL.md');
      await writeFile(targetOutside, '# outside\n');
      const outsideLinkDir = await mkdtemp(path.join(tmpdir(), 'agent-bot-closeout-escape-'));
      try {
        const escapeLink = path.join(outsideLinkDir, '.agents', 'skills', 'task-finish', 'SKILL.md');
        await mkdir(path.dirname(escapeLink), { recursive: true });
        await symlink(targetOutside, escapeLink);
        expect(await detectProjectCloseoutSkill(outsideLinkDir)).toBeUndefined();
      } finally {
        await rm(outsideLinkDir, { recursive: true, force: true });
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
      await rm(linkedDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('updates retained execution items to archived after archival while keeping protected and resource entries intact', () => {
  const items: AgentBotCloseoutItem[] = [
    { sessionId: 'protected', title: 'Protected session', state: 'retained', reason: 'protected' },
    { sessionId: 'normal', title: 'Normal session', state: 'retained' },
    { sessionId: 'still-open', title: 'Still open session', state: 'retained' },
    { sessionId: 'normal', resource: 'runtime', title: 'Normal session', state: 'absent' },
    { sessionId: 'normal', resource: 'temporary', title: 'Normal temp', state: 'recycled' },
  ];
  expect(reconcileCloseoutItemsAfterArchive(items, new Set(['protected', 'normal']))).toEqual([
    { sessionId: 'protected', title: 'Protected session', state: 'retained', reason: 'protected' },
    { sessionId: 'normal', title: 'Normal session', state: 'archived' },
    { sessionId: 'still-open', title: 'Still open session', state: 'retained' },
    { sessionId: 'normal', resource: 'runtime', title: 'Normal session', state: 'absent' },
    { sessionId: 'normal', resource: 'temporary', title: 'Normal temp', state: 'recycled' },
  ]);
  expect(reconcileCloseoutItemsAfterArchive(items, new Set())).toEqual(items);
});

it('keeps ignored evidence after a second clean merged check and archives the session independently', () => {
  const item: AgentBotCloseoutItem = { sessionId: 'dev', title: 'Verification', state: 'pending', reason: 'recycle' };
  const base = { branch: 'cindy/example', sourceBranch: 'main' };
  const retained = retainedWorktreeResult(item, { ...base, status: 'clean_merged' });
  expect(retained).toMatchObject({ state: 'retained', reason: 'files' });
  expect(reconcileCloseoutItemsAfterArchive([retained], new Set(['dev']))).toMatchObject([{ state: 'archived', reason: 'files' }]);
  for (const status of ['dirty_files', 'unmerged_branch', 'unverified', 'removed'] as const) {
    expect(retainedWorktreeResult(item, { ...base, status }).state).toBe('pending');
  }
  expect(retainedWorktreeResult(item).state).toBe('pending');
  expect(retainedWorktreeResult({ ...item, reason: 'busy' }, { ...base, status: 'clean_merged' }).reason).toBe('busy');
});
it.each(['team', 'shared', 'remote', 'other_goal', 'follow_up'] as const)(
  'keeps closeout pending with the explicit %s blocker reason', reason => {
    const entry = { sessionId: 'exec-1', title: 'Execution' };
    expect(classifyCloseoutExecutionResult({
      entry,
      deferredReason: reason,
      fallbackBusy: false,
      delivered: true,
      protectedFromArchive: true,
      needsProjectCleanup: true,
      worktreeKeepReason: 'protected',
      removed: false,
      status: 'active',
    })).toEqual({ ...entry, state: 'pending', reason });
  });

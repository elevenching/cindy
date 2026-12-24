import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { archiveIdleAgentBotActivity } from '../../localDb/worker/opHandlers/agentBotIdleArchiveTx.js';
import { BUDDY_ALREADY_ARCHIVED_SQL, BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID } from '../../task-management/buddyArchiveGuard.js';
import { gitExec } from '../../worktree/gitExec.js';
import type { WorktreeMeta } from '../../worktree/types.js';
import * as worktreeStore from '../../worktree/worktreeStore.js';
import { createBuddyActivityService } from '../buddyActivity.js';
import { readAgentBotActivityInbox, writeAgentBotActivityCloseout, readAgentBotArchiveTime } from '../agentBotActivityInbox.js';
import { cleanupCloseoutWorktree, inspectCloseoutWorktree } from '../agentBotActivityCloseout.js';
import { bindGoal } from '../agentBotGoalFollowUpCore.js';
import { AGENT_BOT_IDLE_ARCHIVE_MS, canReviewIdleGoal, createAgentBotIdleArchiveScheduler } from '../agentBotIdleArchive.js';
import { settleAgentBotExecutionTarget, visibleDuplexGoals } from '../agentBotLedger.js';
import {
  createAgentBotGoalLoopRuntime, goalExecutionState, ensureAgentBotGoalLoop, listOpenAgentBotGoalLoops, readAgentBotGoalLoop,
  type AgentBotGoalLoop, type AgentBotGoalLoopFacts, type AgentBotGoalLoopPorts,
} from '../agentBotGoalLoop.js';

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));

let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;

beforeAll(() => {
  sqlite = new Database(':memory:');
  const read = (migration: string) => readFileSync(new URL('../../../../drizzle/' + migration, import.meta.url), 'utf8');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, remote_host_id TEXT, agent_device_id TEXT,
      hidden_at INTEGER, title TEXT, cleared_at INTEGER, list_preview TEXT, list_preview_role TEXT, created_by_session TEXT,
      side_chat_close_pending INTEGER DEFAULT 0, orca_role TEXT, orca_remote_lead TEXT,
      active_turn_started_at INTEGER, last_turn_ended_at INTEGER,
      archived_at INTEGER, working_dir TEXT, worktree_path TEXT,
      sdk_session_id TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT,
      content TEXT, agent_meta TEXT, tool_use_id TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT, current_version INTEGER DEFAULT 1);
    CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER, route_key TEXT, profile_version INTEGER DEFAULT 1);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT, created_at INTEGER, completed_at INTEGER);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT, status TEXT, execution_device_id TEXT, created_at INTEGER);
    CREATE TABLE shared_task_events (session_id TEXT, kind TEXT, terminal INTEGER);
    CREATE TABLE schedules (target_session_id TEXT, status TEXT);
    CREATE TABLE session_goals (session_id TEXT, status TEXT);
    CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
  `);
  sqlite.exec(read('0103_bot_mode.sql').split('--> statement-breakpoint')[0]!);
  sqlite.exec(read('0127_bot_group_task_posts.sql'));
  const transport = {
    send: async (op: string, input: { sql: string; params: unknown[] }) => {
      const stmt = sqlite.prepare(input.sql);
      if (op === 'rawAll') return stmt.raw().all(...input.params);
      if (op === 'rawGet') return stmt.raw().get(...input.params);
      throw new Error('Unexpected DB operation: ' + op);
    },
  } as DbTransport;
  db = createDrizzleProxy(transport);
});

beforeEach(() => {
  sqlite.exec(`
    DELETE FROM messages;
    DELETE FROM shared_task_events; DELETE FROM schedules; DELETE FROM agent_input_queue_snapshots;
    DELETE FROM orca_workers; DELETE FROM orca_teams;
    DELETE FROM bot_delegations; DELETE FROM bot_session_links; DELETE FROM bot_profile_versions; DELETE FROM bot_profiles; DELETE FROM sessions;
    INSERT INTO sessions(id,source,status,created_by_session) VALUES ('lead','bot','active',NULL);
    INSERT INTO bot_profiles(id,canonical_session_id,status) VALUES ('bot','lead','active');
    INSERT INTO bot_session_links(session_id,bot_id,role,archived_at,route_key,profile_version)
      VALUES ('lead','bot','canonical',NULL,NULL,1);
    INSERT INTO bot_profile_versions VALUES ('bot',1,'{"workMode":"agent-duplex"}');
  `);
});

afterAll(() => sqlite.close());

const ROOT = 'goal-root';
const TEXT = '开发一个无害样例并收尾然后归档';

function insertGoal(options: { afterDelivery?: AgentBotGoalLoop['requirement']; text?: string } = {}) {
  const target = {
    rootId: ROOT,
    state: 'running',
    ...(options.afterDelivery && { afterDelivery: options.afterDelivery, afterDeliveryPermission: 'ask' }),
  };
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('root-row','lead',?,'user',?,?,10)`).run(ROOT,
    JSON.stringify({ text: options.text ?? TEXT }),
    JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId: ROOT, rootInputId: ROOT, state: 'running', targets: [target] } }));
}

function owner() {
  return { db, client: { drizzle: db } as unknown as DbClient, assertCurrent: () => undefined };
}

async function createGitWorktree(sessionId: string, options: { merge?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-bot-goal-loop-'));
  const baseRepo = join(root, 'project');
  const path = join(root, 'worktree');
  const meta: WorktreeMeta = {
    sessionId, name: 'sample', baseRepo, path, branch: 'cindy/sample',
    sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: 'test' },
  };
  const records: Record<string, WorktreeMeta> = { [sessionId]: meta };
  worktreeStore._setStoreForTests({
    get: () => records,
    set: (_key, value) => {
      for (const key of Object.keys(records)) delete records[key];
      Object.assign(records, value);
    },
  });
  const git = (...args: string[]) => gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', ...args], baseRepo);
  await gitExec(['init', '-b', 'main', baseRepo], root);
  await writeFile(join(baseRepo, 'README.md'), 'sample\n');
  await git('add', 'README.md');
  await git('commit', '-m', 'base');
  await git('worktree', 'add', '-b', meta.branch, path, 'main');
  await writeFile(join(path, 'sample.txt'), 'delivered\n');
  await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'add', 'sample.txt'], path);
  await gitExec(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-m', 'sample work'], path);
  if (options.merge !== false) await git('merge', '--ff-only', meta.branch);
  return { root, meta, cleanup: async () => { worktreeStore._setStoreForTests(null); await rm(root, { recursive: true, force: true }); } };
}

function projectFacts(projects: Awaited<ReturnType<ReturnType<typeof createBuddyActivityService>['listDuplexProjects']>>,
  archived: boolean, extra: Partial<AgentBotGoalLoopFacts> = {}): AgentBotGoalLoopFacts {
  const executions = projects.map(project => ({
    activityId: project.activityId, sessionId: project.sessionId, title: project.view.title,
    phase: project.view.phase, revision: project.view.revision,
    ...(project.delivery?.clientId && { deliveryId: project.delivery.clientId }),
    evidence: project.evidence, conclusion: project.conclusion, uncertain: project.delivery?.uncertain,
    deliveryPresent: Boolean(project.delivery), deliveryVisible: Boolean(project.delivery),
    busy: false,
  }));
  return {
    rootId: ROOT, sourceInputId: ROOT, executions,
    executionState: goalExecutionState(executions, projects.some(project => project.directResult || project.closeoutContinuation)),
    executionKey: 'integration-' + executions.map(execution => `${execution.activityId}:${execution.revision}:${execution.phase}`).join(','),
    archived, busy: false, unroutedInputs: false, planMode: false, permissionMatches: true,
    canRetry: false, closeoutBlockers: [], intermediateStates: [],
    ...extra,
  };
}

async function createIntegration(options: {
  afterDelivery?: AgentBotGoalLoop['requirement'];
  dirty?: boolean;
  merge?: boolean;
  executionOutcome?: 'completed' | 'failed';
  supplement?: boolean;
} = {}) {
  const service = createBuddyActivityService();
  const dbOwner = owner();
  const published: { clientId: string; text: string; kind: string }[] = [];
  const reviews: { facts: AgentBotGoalLoopFacts; requirement: string }[] = [];
  const closeoutCalls: number[] = [];
  let runtime!: ReturnType<typeof createAgentBotGoalLoopRuntime>;
  let executionSession = '';
  let reviewResult: { parent: string; sessionId: string; rootId: string; activityId: string; revision: number;
    inputIds: string[]; title: string; failed: boolean; conclusion: string; evidence: string } | undefined;

  const publish = async (sessionId: string, clientId: string, message: string,
    stillNeeded?: () => boolean | Promise<boolean>, replyToClientId?: string,
    duplexSources?: { rootId: string; inputIds: string[]; messageKind?: string }, _question?: unknown, internal?: true) => {
    if (stillNeeded && !await stillNeeded()) throw new Error('stale publish');
    sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(randomUUID(), sessionId, clientId, 'assistant', JSON.stringify(message),
      JSON.stringify({ turnCompleted: true, assistantPhase: 'final_answer', ...(internal && { botPrivateReply: true }),
        ...(replyToClientId && { replyToClientId }),
        ...(duplexSources && { buddyParallel: { surface: 'agent-duplex', state: 'completed', ...duplexSources,
          messageKind: duplexSources.messageKind ?? 'delivery' } }) }), 1000 + published.length);
    if (!internal) published.push({ clientId, text: message, kind: duplexSources?.messageKind ?? 'delivery' });
  };

  const ports: any = {
    db, assertCurrent: () => undefined, notify: () => undefined, pending: () => false,
    directRootOpen: async (parent: string, rootId: string) => parent === 'lead' && rootId === ROOT
      && readAgentBotArchiveTime(JSON.parse((sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'")
        .pluck().get() as string)).agent_meta ?? null, ROOT) === null,
    resolveDuplexLane: async () => undefined,
    scheduleDirectReview: (result: typeof reviewResult) => { reviewResult = result; },
    dispatch: async (_request: unknown, sessionId: string, _message: string, bind: (sessionId: string) => Promise<void>) => {
      sqlite.prepare("INSERT INTO sessions(id,source,status,title,created_by_session) VALUES (?,'desktop','active','开发样例',?)")
        .run(sessionId, JSON.stringify({ kind: 'session', sessionId: 'lead' }));
      await bind(sessionId);
      return { ok: true as const, targetSessionId: sessionId };
    },
    send: async ({ sessionId }: { sessionId: string }) => ({ ok: true as const, targetSessionId: sessionId }),
    sendDuplexContinuation: async ({ childSessionId }: { childSessionId: string }) => ({ ok: true as const, targetSessionId: childSessionId }),
    publish,
    settleDuplexTargets: async (parent: string, rootId: string, inputIds: readonly string[]) => {
      const projects = await service.listDuplexProjects(parent, ports, { rootId, exhaustive: true });
      for (const inputId of inputIds) {
        await settleAgentBotExecutionTarget(dbOwner, { parent, rootId, inputId, resume: false },
          projects.filter(project => project.inputIds.includes(inputId)), () => undefined);
      }
    },
  };

  const request = options.afterDelivery === 'deliver' ? '检查样例文件的内容' : TEXT;
  insertGoal({ afterDelivery: options.afterDelivery, text: request });
  const dispatched = await service.run({ sessionId: 'lead', requestId: ROOT, parallelReplyToClientId: ROOT,
    duplex: { rootId: ROOT, inputIds: [ROOT], direct: true } },
  { action: 'dispatch', key: 'dev-sample', title: '样例', message: request }, ports) as any;
  if (!dispatched.ok || !dispatched.activity) throw new Error('dispatch failed');
  const task = dispatched;
  const dispatchInput = 'buddy-activity:dispatch:' + task.activity.id;
  executionSession = task.activity.sessionId;
  const failed = options.executionOutcome === 'failed';
  const report = failed
    ? await service.run({ sessionId: executionSession, inputId: dispatchInput }, {
        action: 'report', activity_id: task.activity.id, expected_revision: task.activity.revision, phase: 'failed',
        progress: '样例构建失败', evidence: '构建输出显示失败',
      }, ports)
    : await service.run({ sessionId: executionSession, inputId: dispatchInput }, {
        action: 'report', activity_id: task.activity.id, expected_revision: task.activity.revision, phase: 'completed',
        progress: '样例已完成并合并', conclusion: '样例文件已创建并合入主线', evidence: '提交与合并记录已核对',
      }, ports);
  if (!report.ok) throw new Error('report failed');
  await service.onTerminal({ sessionId: executionSession, inputId: dispatchInput, senderSessionId: 'lead',
    outcome: failed ? 'failed' : 'completed', blocked: () => false }, ports);
  const gitWorktree = await createGitWorktree(executionSession, { merge: options.merge });
  if (options.dirty) await writeFile(join(gitWorktree.meta.path, 'uncommitted.txt'), 'dirty change\n');
  if (options.afterDelivery) {
    await ensureAgentBotGoalLoop(dbOwner, { sessionId: 'lead', rootId: ROOT, sourceInputId: ROOT,
      requirement: options.afterDelivery, permissionMode: 'ask', now: 100 });
  }

  const facts = async (): Promise<AgentBotGoalLoopFacts> => {
    const projects = await service.listDuplexProjects('lead', ports, { rootId: ROOT, exhaustive: true });
    const meta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string);
    if (failed) {
      return projectFacts(projects, Boolean(meta.agentBotArchivedAt), {
        executionState: 'failed',
        executionKey: 'integration-failed:' + projects.map(project => `${project.activityId}:${project.view.revision}`).join(','),
      });
    }
    return projectFacts(projects, Boolean(meta.agentBotArchivedAt), { canRetry: Boolean(options.supplement) });
  };

  const closeout = async ({ loop, facts: observed }: { loop: AgentBotGoalLoop; facts: AgentBotGoalLoopFacts }) => {
    closeoutCalls.push(Date.now());
    if (observed.archived) return { status: 'archived' as const, archived: true, summary: '已归档。', notified: true };
    const inspection = await inspectCloseoutWorktree(gitWorktree.meta, []);
    if (inspection.status === 'dirty_files' || inspection.status === 'unmerged_branch' || inspection.status === 'protected') {
      return { status: 'pending' as const, archived: false, blockers: [{ code: inspection.keepReason ?? 'files', sessionId: executionSession }],
        summary: '工作区仍有真实改动，需要用户处理。' };
    }
    const cleaned = await cleanupCloseoutWorktree(gitWorktree.meta, [], async meta => {
      await gitExec(['worktree', 'remove', meta.path], meta.baseRepo);
    });
    if (cleaned.status !== 'removed') {
      return { status: 'failed' as const, archived: false, blockers: [{ code: cleaned.keepReason ?? 'unverified', sessionId: executionSession }] };
    }
    const [item] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: ROOT },
      { botId: 'bot', clearedAt: null }, await service.listDuplexProjects('lead', ports, { rootId: ROOT, exhaustive: true }), () => false);
    if (!item?.inputRevision || item.updatedAt === undefined) throw new Error('inbox unavailable');
    const receipt = { id: randomUUID(), updatedAt: item.updatedAt, inputRevision: item.inputRevision,
      mode: 'agent' as const, phase: 'completed' as const, goalStatus: 'completed' as const,
      summary: '交付、收尾核验与资源清理已完成。', items: [] };
    if (!await writeAgentBotActivityCloseout(dbOwner, 'lead', ROOT, receipt)) throw new Error('closeout receipt was not saved');
    const rootMeta = sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string;
    const archived = archiveIdleAgentBotActivity(sqlite, {
      parent: 'lead', botId: 'bot', rootId: ROOT, rootInputId: ROOT, rootMeta, clearedAt: null, lane: null,
      cutoff: Date.now(), manual: true, finishSessions: [executionSession], closeoutRevision: item.inputRevision,
      completeInputIds: [], executions: [],
    }, BUDDY_ARCHIVE_GUARD_SQL, EXECUTION_ID, BUDDY_ALREADY_ARCHIVED_SQL);
    if (!archived.archived) {
      return { status: 'failed' as const, archived: false, blockers: [{ code: 'archive_failed' }],
        summary: '归档前置条件尚未满足。' };
    }
    if (loop.requirement !== 'deliver') await publish('lead', 'goal-loop-closeout-receipt', ['样例交付完成，已收尾并归档。', receipt.summary].join('\n\n'),
      undefined, ROOT, { rootId: ROOT, inputIds: [ROOT], messageKind: 'closeout' });
    return { status: 'archived' as const, archived: true, summary: receipt.summary, notified: true };
  };

  const createRuntime = () => createAgentBotGoalLoopRuntime({
    owner: dbOwner, sessionId: 'lead', now: () => 2_000,
    deliver: async ({ loop, reply }) => publish('lead', 'verified-answer', reply, undefined, loop.sourceInputId,
      { rootId: ROOT, inputIds: [ROOT], messageKind: 'delivery' }),
    signal: new AbortController().signal,
    facts: async () => await facts(),
    review: async ({ loop, facts: observed }) => {
      reviews.push({ facts: observed, requirement: loop.requirement });
      if (options.supplement && !loop.progress.retryAttempts) return JSON.stringify({ action: 'retry', summary: '缺少读取样例内容的验证结果' });
      if (observed.archived) return JSON.stringify({ action: 'complete', summary: '已归档。' });
      if (observed.executionState === 'failed' || observed.executionState === 'missing_receipt') {
        return JSON.stringify({ action: 'wait_user', summary: '执行未完成，需要确认是否重试。' });
      }
      if (loop.requirement === 'deliver') return JSON.stringify({ action: 'deliver', summary: '检查完毕', reply: '样例内容核验通过。' });
      return JSON.stringify({ action: loop.requirement, summary: '交付已核验，执行收尾并归档。' });
    },
    closeout,
    retry: async ({ facts: observed, loop }) => {
      const execution = observed.executions[0]!;
      const ok = await service.appendDuplexGoals({
        id: execution.activityId, parentSessionId: 'lead', childSessionId: executionSession,
        rootId: ROOT, inputIds: [], sourceClientId: ROOT, coordinationKey: 'verify-' + loop.progress.retryAttempts,
      }, loop.progress.summary!, ports, undefined, { direct: true, forceContinue: true, expectedRevision: execution.revision });
      return { ok };
    },
    publish: async ({ loop, key, text }) => {
      await publish('lead', key, text, undefined, loop.sourceInputId,
        { rootId: ROOT, inputIds: [loop.sourceInputId], messageKind: 'attention' });
    },
    warn: () => undefined,
  });
  runtime = createRuntime();

  const deliverDevelopmentTask = async () => {
    if (!reviewResult) throw new Error('direct result was not scheduled');
    const resolved = await service.resolveDirectResult(reviewResult,
      options.afterDelivery === 'deliver' ? { goalReceipt: '已核对样例文件。' } : '已交付样例文件并合入主线。', ports);
    if (!resolved) throw new Error('delivery was not resolved');
  };
  return { service, ports, task, executionSession, gitWorktree, runtime, createRuntime, facts, publish,
    published, reviews, closeout, closeoutCalls, deliverDevelopmentTask, dbOwner };
}

it('delivers a development task, advances the goal loop decision, closes out, cleans the merged worktree and archives', async () => {
  const flow = await createIntegration({ afterDelivery: 'closeout_and_archive' });
  try {
    expect(flow.reviews).toEqual([]);
    await flow.deliverDevelopmentTask();
    const persisted = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
    expect(persisted).toMatchObject({ requirement: 'closeout_and_archive', state: 'waiting_delivery' });
    expect(sqlite.prepare('SELECT completion_delivered_at FROM bot_delegations').pluck().get()).toBeTypeOf('number');
    const [before] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: ROOT },
      { botId: 'bot', clearedAt: null }, await flow.service.listDuplexProjects('lead', flow.ports, { rootId: ROOT, exhaustive: true }), () => false);
    expect(before?.goalLoop).toMatchObject({ requirement: 'closeout_and_archive', state: 'waiting_delivery',
      phase: 'awaiting_delivery' });
    const restartedBeforeAdvance = flow.createRuntime();
    await restartedBeforeAdvance.advance(ROOT);
    expect(flow.reviews).toHaveLength(1);
    expect(flow.reviews[0]).toMatchObject({ requirement: 'closeout_and_archive',
      facts: { executionState: 'delivered', executions: [expect.objectContaining({ phase: 'completed', deliveryPresent: true })] } });
    expect(flow.closeoutCalls).toHaveLength(1);
    const loop = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
    expect(loop).toMatchObject({ state: 'satisfied', progress: { phase: 'satisfied' } });
    const [after] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: ROOT, archived: true },
      { botId: 'bot', clearedAt: null }, await flow.service.listDuplexProjects('lead', flow.ports, { rootId: ROOT, exhaustive: true }), () => false);
    expect(after?.goalLoop).toMatchObject({ requirement: 'closeout_and_archive', state: 'satisfied', phase: 'satisfied' });
    const rootMeta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string);
    expect(rootMeta.agentBotArchivedAt).toBeTypeOf('number');
    expect(rootMeta.agentBotCloseout).toMatchObject({ phase: 'completed', goalStatus: 'completed' });
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(flow.executionSession)).toBe('archived');
    expect(sqlite.prepare("SELECT status FROM sessions WHERE id='lead'").pluck().get()).toBe('active');
    await expect(readFile(join(flow.gitWorktree.meta.baseRepo, 'sample.txt'), 'utf8')).resolves.toBe('delivered\n');
    await expect(readFile(join(flow.gitWorktree.meta.path, 'sample.txt'), 'utf8')).rejects.toThrow();
    expect(sqlite.prepare("SELECT client_id FROM messages WHERE client_id='goal-loop-closeout-receipt'").pluck().get())
      .toBe('goal-loop-closeout-receipt');
    const restarted = flow.createRuntime();
    await restarted.advance(ROOT);
    expect(flow.reviews).toHaveLength(1);
    expect(flow.closeoutCalls).toHaveLength(1);
  } finally {
    await flow.gitWorktree.cleanup();
  }
});

it('keeps a real dirty worktree and active execution intact while asking the user once through the goal loop', async () => {
  const flow = await createIntegration({ afterDelivery: 'closeout_and_archive', dirty: true });
  try {
    await flow.deliverDevelopmentTask();
    await flow.runtime.advance(ROOT);
    expect(flow.reviews).toHaveLength(1);
    expect(flow.closeoutCalls).toHaveLength(1);
    expect(await inspectCloseoutWorktree(flow.gitWorktree.meta, [])).toMatchObject({ status: 'dirty_files', keepReason: 'files' });
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(flow.executionSession)).toBe('active');
    const rootMeta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string);
    expect(rootMeta.agentBotArchivedAt).toBeUndefined();
    expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
      state: 'waiting_user', progress: { blockers: [expect.objectContaining({ code: 'files' })] },
    });
    expect(flow.published.filter(item => item.kind === 'attention')).toHaveLength(1);
    await flow.runtime.advance(ROOT);
    expect(flow.closeoutCalls).toHaveLength(1);
    expect(flow.published.filter(item => item.kind === 'attention')).toHaveLength(1);
  } finally {
    await flow.gitWorktree.cleanup();
  }
});

it('does not infer closeout or archival from user wording when no goal requirement was recorded', async () => {
  const flow = await createIntegration({ afterDelivery: undefined });
  try {
    await flow.deliverDevelopmentTask();
    await flow.runtime.advance(ROOT);
    expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toBeUndefined();
    expect(flow.reviews).toEqual([]);
    expect(flow.closeoutCalls).toEqual([]);
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(flow.executionSession)).toBe('active');
    const rootMeta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string);
    expect(rootMeta.agentBotArchivedAt).toBeUndefined();
  } finally {
    await flow.gitWorktree.cleanup();
  }
});

it('keeps an unmerged branch and active execution intact while handing the blocker to the user', async () => {
  const flow = await createIntegration({ afterDelivery: 'closeout_and_archive', merge: false });
  try {
    await flow.deliverDevelopmentTask();
    await flow.runtime.advance(ROOT);
    expect(flow.reviews).toHaveLength(1);
    expect(flow.closeoutCalls).toHaveLength(1);
    expect(await inspectCloseoutWorktree(flow.gitWorktree.meta, [])).toMatchObject({
      status: 'unmerged_branch', keepReason: 'unmerged',
    });
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(flow.executionSession)).toBe('active');
    const rootMeta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string);
    expect(rootMeta.agentBotArchivedAt).toBeUndefined();
    expect(rootMeta.agentBotCloseout).toBeUndefined();
    expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
      state: 'waiting_user', progress: { phase: 'waiting_user', blockers: [expect.objectContaining({ code: 'unmerged' })] },
    });
    expect(flow.published.filter(item => item.kind === 'attention')).toHaveLength(1);
    await expect(readFile(join(flow.gitWorktree.meta.path, 'sample.txt'), 'utf8')).resolves.toBe('delivered\n');
    await flow.runtime.advance(ROOT);
    expect(flow.closeoutCalls).toHaveLength(1);
    expect(flow.published.filter(item => item.kind === 'attention')).toHaveLength(1);
  } finally {
    await flow.gitWorktree.cleanup();
  }
});

it('feeds a failed execution back to the goal loop and asks the user once without closing out', async () => {
  const flow = await createIntegration({ afterDelivery: 'closeout_and_archive', executionOutcome: 'failed' });
  try {
    await flow.runtime.advance(ROOT);
    expect(flow.reviews).toHaveLength(1);
    expect(flow.reviews[0]).toMatchObject({
      requirement: 'closeout_and_archive',
      facts: { executionState: 'failed' },
    });
    expect(flow.closeoutCalls).toEqual([]);
    expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
      state: 'waiting_user',
      progress: { phase: 'waiting_user', summary: '执行未完成，需要确认是否重试。' },
    });
    const attention = flow.published.filter(item => item.kind === 'attention');
    expect(attention).toHaveLength(1);
    expect(attention[0]?.text).toBe('执行未完成，需要确认是否重试。');
    const rootMeta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='root-row'").pluck().get() as string);
    expect(rootMeta.agentBotArchivedAt).toBeUndefined();
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(flow.executionSession)).toBe('active');
    await flow.runtime.advance(ROOT);
    expect(flow.reviews).toHaveLength(1);
    expect(flow.published.filter(item => item.kind === 'attention')).toHaveLength(1);
  } finally {
    await flow.gitWorktree.cleanup();
  }
});

it('stores activity-scoped goal loops by root and exposes them through the activity inbox', async () => {
  const rootId = 'activity-' + 'c'.repeat(40);
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('activity-root-row','lead',?,'user',?,?,10)`).run(ROOT,
    JSON.stringify({ text: '开发第二个样例并收尾归档' }),
    JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId, rootInputId: ROOT, state: 'completed',
      targets: [{ rootId, rootInputId: ROOT, state: 'completed',
        afterDelivery: 'closeout_and_archive', afterDeliveryPermission: 'ask' }] } }));
  const loop = await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId, sourceInputId: ROOT, requirement: 'closeout_and_archive',
    permissionMode: 'ask', now: 100,
  });
  expect(loop).toMatchObject({ rootId, requirement: 'closeout_and_archive', state: 'waiting_delivery' });
  const meta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='activity-root-row'").pluck().get() as string);
  expect(meta.agentBotGoalLoop).toBeUndefined();
  expect(meta.agentBotGoalLoopByRoot[rootId]).toMatchObject({ rootId, requirement: 'closeout_and_archive' });
  expect(await readAgentBotGoalLoop(owner(), 'lead', rootId)).toMatchObject({ rootId, state: 'waiting_delivery' });
  expect(await listOpenAgentBotGoalLoops(db)).toEqual([expect.objectContaining({ sessionId: 'lead', rootId })]);
  const [item] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId },
    { botId: 'bot', clearedAt: null }, [], () => false);
  expect(item?.goalLoop).toMatchObject({
    rootId, sourceInputId: ROOT, requirement: 'closeout_and_archive',
    state: 'waiting_delivery', phase: 'awaiting_delivery',
  });
});

it('continues the original task for evidence, rechecks the new report after restart and recycles only after acceptance', async () => {
  const target = bindGoal({ rootId: ROOT, state: 'running', directSession: { projectPath: null }, afterDelivery: 'closeout_and_archive' }, true, 'ask');
  const flow = await createIntegration({ afterDelivery: target.afterDelivery, supplement: true });
  try {
    const inputs: string[] = [];
    flow.ports.sendDuplexContinuation = async ({ clientId }: { clientId: string }) => {
      inputs.push(clientId);
      return { ok: true, targetSessionId: flow.executionSession };
    };
    await flow.deliverDevelopmentTask();
    await flow.runtime.advance(ROOT);
    expect(inputs).toHaveLength(1);
    await flow.createRuntime().advance(ROOT);
    expect(flow.closeoutCalls).toHaveLength(0);
    expect(await readFile(join(flow.gitWorktree.meta.path, 'sample.txt'), 'utf8')).toBe('delivered\n');
    const caller = { sessionId: flow.executionSession, inputId: inputs[0]! };
    const current = await flow.service.run(caller, { action: 'read' }, flow.ports);
    if (!current.ok || !('activity' in current) || !current.activity) throw new Error('Missing continuation');
    const report = await flow.service.run(caller, { action: 'report', activity_id: flow.task.activity.id,
      expected_revision: current.activity.revision, phase: 'completed', progress: '已复核',
      conclusion: '文件内容正确', evidence: '读回样例内容为 delivered' }, flow.ports);
    expect(report.ok).toBe(true);
    await flow.service.onTerminal({ ...caller, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, flow.ports);
    await flow.deliverDevelopmentTask();
    await flow.createRuntime().advance(ROOT);
    expect(inputs).toHaveLength(1);
    expect(flow.reviews).toHaveLength(2);
    expect(flow.reviews.at(-1)?.facts.executions[0]?.evidence).toContain('delivered');
    expect(flow.closeoutCalls).toHaveLength(1);
    expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied', progress: { retryAttempts: 1 } });
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(flow.executionSession)).toBe('archived');
    await expect(readFile(join(flow.gitWorktree.meta.path, 'sample.txt'))).rejects.toThrow();
  } finally {
    await flow.gitWorktree.cleanup();
  }
});

it('retains the active execution and its real worktree until the delivered goal passes the idle scan', async () => {
  const flow = await createIntegration({ afterDelivery: 'deliver' });
  try {
    const path = join(flow.gitWorktree.meta.path, 'sample.txt');
    await flow.deliverDevelopmentTask();
    await flow.runtime.advance(ROOT);
    await flow.createRuntime().advance(ROOT);
    expect(flow.published.filter(entry => entry.clientId === 'verified-answer')).toHaveLength(1);
    expect(flow.closeoutCalls).toEqual([]);
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(flow.executionSession)).toBe('active');
    await expect(readFile(path, 'utf8')).resolves.toBe('delivered\n');
    const bot = { botId: 'bot', clearedAt: null };
    const [candidate] = await readAgentBotActivityInbox(db, { sessionId: 'lead', olderThan: { updatedAt: 2001, rootId: '' } },
      bot, [], () => false);
    const projects = await flow.service.listDuplexProjects('lead', flow.ports, { rootId: ROOT, exhaustive: true });
    const [latest] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: ROOT }, bot, projects, () => false);
    expect(candidate?.inputRevision).toBeTruthy();
    expect(latest?.inputRevision).toBe(candidate?.inputRevision);
    expect(latest?.goalLoop).toMatchObject({ requirement: 'deliver', state: 'satisfied', updatedAt: 2000 });
    expect(latest?.closeout).toBeUndefined();
    const request = (await visibleDuplexGoals(owner(), 'lead', ROOT)).at(-1);
    expect(canReviewIdleGoal(candidate!, 1999, request)).toBe(false);
    expect(canReviewIdleGoal(candidate!, 2000, request)).toBe(true);
    expect(canReviewIdleGoal(latest!, 2000, request)).toBe(true);
    let now = 1999 + AGENT_BOT_IDLE_ARCHIVE_MS;
    const review = createAgentBotIdleArchiveScheduler({
      now: () => new Date(now), owner, warn: vi.fn(),
      sweep: async (dbOwner, cutoff) => {
        const loop = await readAgentBotGoalLoop(dbOwner, 'lead', ROOT);
        if (!loop || !canReviewIdleGoal(latest!, cutoff, request)) return false;
        return (await flow.closeout({ loop, facts: await flow.facts() })).archived;
      },
    });
    await review();
    expect(flow.closeoutCalls).toEqual([]);
    await expect(readFile(path, 'utf8')).resolves.toBe('delivered\n');
    now++;
    await review();
    expect(flow.closeoutCalls).toHaveLength(1);
    expect(flow.published).toEqual([{ clientId: 'verified-answer', kind: 'delivery', text: '样例内容核验通过。' }]);
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(flow.executionSession)).toBe('archived');
    await expect(readFile(path, 'utf8')).rejects.toThrow();
    await expect(readFile(join(flow.gitWorktree.meta.baseRepo, 'sample.txt'), 'utf8')).resolves.toBe('delivered\n');
  } finally {
    await flow.gitWorktree.cleanup();
  }
});

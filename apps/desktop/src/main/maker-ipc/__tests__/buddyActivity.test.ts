import { agentBotDispatchedSessions, isAgentBotExecutionScope, isAgentBotScopedTask, isCurrentAgentBotContinuationReview, isCancelledActivityInput, readPersistedActivityTerminal } from '../buddyActivity.js';
import { collectAgentBotStartupWork, startupTargetKey } from '../agentBotStartupRecovery.js';
import { createExecutionBridge, pauseExecutionGoal, recentExecutionChats } from '../agentBotExecutionBridgeCore.js';
import { applyGoalFollowUp, bindGoal, canBindGoal, followUpAgentBotGoals, pauseGoalFollowUp, recordExecutionFollowUp } from '../agentBotGoalFollowUpCore.js';
import { AGENT_BOT_AUTOMATIC_TURNS } from '../agentBotCollaboration.js';
import { readExecutionDecision } from '../agentBotDirect.js';
import { readSessionSenderMessageAnchor } from '../senderMessageAnchor.js';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import type { AgentInputSerializedFile } from '../../../shared/agentInputQueue.js';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { settleBuddyActivityCurrentReply } from '../../localDb/worker/opHandlers/buddyActivityReplyTx.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { canUseActivityCheckpoint, canUseCanonicalBuddyCheckpoint, readBuddyActivityCheckpoint } from '../botTaskCoordination.js';
import { agentBotAnswerId, readParallelBuddyMeta, type ParallelBuddyMeta } from '../../../shared/buddyParallelDm.js';
import { restoreAutoReviewUserIntent } from '../autoReviewUserIntent.js';
import { agentBotPublicationId, patchAgentBotTarget, readAgentBotCloseoutMaterial, readAgentBotContinuationOwnerText, readAgentBotControlSource, visibleDuplexGoals, readAgentBotActivityQuestionSource, readAgentBotBackground, readAgentBotDiscussionModel, readAgentBotEventIndex, reserveAgentBotAutomaticTurns, isAgentBotReceiptCurrent, readAgentBotGoalVersion, listAgentBotUnobservedPublications, readAgentBotRelayedEvidence, readActivityTurnPosts, settleAgentBotExecutionTarget, updateAgentBotInput } from '../agentBotLedger.js';
import { AGENT_BOT_BACKGROUND_BUDGET, agentBotAssignmentMessage, agentBotExecutionRequest, buildAgentBotActivityTurnEnvelope } from '../agentBotActivityPolicy.js';
import { bindUserQuotes } from '../agentBotUserQuotesCore.js';
import { countAgentBotActivityArchived, readAgentBotActivityInbox, readAgentBotLifecycle, readAgentBotLifecycles, writeAgentBotActivityArchive, writeAgentBotActivityCloseout } from '../agentBotActivityInbox.js';
import { readAgentBotActivityTranscript } from '../agentBotActivityTranscript.js';
import { AgentBotCloseoutBlocked, classifyCloseoutExecutionResult, finishAgentBotActivity, hasExternalCloseoutSend } from '../agentBotActivityCloseout.js';
import { createAgentBotCloseoutRuntime, type CloseoutExecution } from '../agentBotCloseoutRuntime.js';
import { agentBotContinuationReviewReceipt } from '../forwardedRequest.js';
import { verifiedOwnerRequestText } from '../../../shared/forwardedRequest.js';
import type { AgentBotActivityCloseout } from '../../../shared/agentBotActivities.js';
import { withSendToSessionLock } from '../sendToSessionLock.js';
import { agentBotActivityRouteKey } from '../../../shared/botDmThread.js';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX } from '../../../shared/buddyActivity.js';
import { createBuddyActivityService, hasPendingAgentBotResult, isAgentBotExecutionAssignment, isQueuedAgentBotSupplement, buddyActivityReturnRoute, publishBuddyFollowUpReceipt, listBuddyActivities, noteBuddyActivityInteraction, projectDisplayNameFromPath, resolveBuddyProjectDispatchPlan, resolveBuddyProjectWorktreeBase } from '../buddyActivity.js';
import type { BuddyActivityCommand } from '@cindy/mcps';

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) =>
  key === 'bots.activity.decisionMessage' || key === 'bots.activity.missingReceiptAction' ? '[{{title}}]({{taskLink}})' : key }));

let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;

beforeAll(() => {
  sqlite = new Database(':memory:');
  const read = (migration: string) => readFileSync(new URL('../../../../drizzle/' + migration, import.meta.url), 'utf8');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, remote_host_id TEXT, agent_device_id TEXT, title TEXT, cleared_at INTEGER, list_preview TEXT, list_preview_role TEXT, created_by_session TEXT, hidden_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT,
      content TEXT, agent_meta TEXT, tool_use_id TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, canonical_session_id TEXT, status TEXT, current_version INTEGER DEFAULT 1);
    CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT);
    CREATE TABLE bot_session_links (session_id TEXT PRIMARY KEY, bot_id TEXT, role TEXT, archived_at INTEGER, route_key TEXT);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT, created_at INTEGER, completed_at INTEGER);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT, status TEXT, execution_device_id TEXT, created_at INTEGER);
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
    DELETE FROM orca_workers; DELETE FROM orca_teams;
    DELETE FROM bot_delegations; DELETE FROM bot_session_links; DELETE FROM bot_profile_versions; DELETE FROM bot_profiles; DELETE FROM sessions;
    INSERT INTO sessions(id,source,status) VALUES ('lead','bot','active'), ('other','bot','active'),
      ('new-lead','bot','active'), ('group','bot','active');
    INSERT INTO bot_profiles(id,canonical_session_id,status) VALUES ('bot','lead','active'), ('other-bot','other','active');
    INSERT INTO bot_session_links(session_id,bot_id,role,archived_at) VALUES ('lead','bot','canonical',NULL), ('other','other-bot','canonical',NULL),
      ('new-lead','bot','history',0), ('group','bot','group',NULL);
  `);
});
afterAll(() => sqlite.close());

it.each([[11, 'completed'], [31, 'failed']] as const)('compares archive time with failed lifecycle at %d', async (updatedAt, state) => {
  const meta = {
    buddyParallel: { rootId: 'root', state: 'completed', surface: 'agent-duplex' },
    agentBotArchivedAt: 30,
    agentBotLifecycle: { version: 1, rootId: 'root', goal: 'archive', phase: 'failed', requestId: 'input-1',
      trigger: 'recovery', cleanup: true, requestedAt: 10, updatedAt, attempts: 1, error: 'task_blocked' },
  };
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('root','lead','root','user','{}',?,20)")
    .run(JSON.stringify(meta));
  const [item] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'root' },
    { botId: 'bot', clearedAt: null }, [], () => false);
  expect(item).toMatchObject({ archivedAt: 30, state });
  expect(Boolean(item?.failureReason)).toBe(state === 'failed');
  expect(item?.lifecycle?.phase).toBe(state === 'failed' ? 'failed' : undefined);
  expect(readAgentBotLifecycle(meta, 'root')?.phase).toBe('failed');
});

it('reads the durable lifecycle archive target and exposes its current phase on activity items', async () => {
  const record = { version: 1 as const, rootId: 'root', goal: 'archive' as const, phase: 'archiving' as const,
    requestId: 'input-1', trigger: 'pinned' as const, cleanup: true, sourceMessageId: 'input-1',
    ownerText: '把这个活动收尾、归档', requestedAt: 10, updatedAt: 11, attempts: 1 };
  const meta = {
    buddyParallel: { rootId: 'root', state: 'completed', surface: 'agent-duplex' },
    agentBotLifecycle: record,
  };
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('root','lead','root','user','{}',?,20)")
    .run(JSON.stringify(meta));
  expect(readAgentBotLifecycle(meta, 'root')).toEqual(record);
  expect(readAgentBotLifecycles(meta)).toEqual([record]);
  expect(readAgentBotLifecycle({ ...meta, agentBotLifecycle: { ...record, phase: 'invalid' } }, 'root')).toBeUndefined();
  const items = await readAgentBotActivityInbox(db, { sessionId: 'lead' }, { botId: 'bot', clearedAt: null }, [], () => false);
  expect(items.find(item => item.rootId === 'root')?.lifecycle).toEqual({
    phase: 'archiving', goal: 'archive', requestId: 'input-1',
  });
  const hashed = 'activity-' + 'a'.repeat(40);
  const hashedMeta = {
    buddyParallel: { rootId: hashed, rootInputId: 'root', state: 'completed', surface: 'agent-duplex' },
    agentBotLifecycleByRoot: { [hashed]: { ...record, rootId: hashed, phase: 'pending' } },
  };
  expect(readAgentBotLifecycle(hashedMeta, hashed)).toMatchObject({ rootId: hashed, phase: 'pending' });
  expect(readAgentBotLifecycles(hashedMeta)).toMatchObject([{ rootId: hashed, phase: 'pending' }]);
});

it('offers only unfinished activity inputs at startup and leaves unanswered questions with their lane', async () => {
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES ('lane','bot','active','Question');
    INSERT INTO bot_session_links(session_id,bot_id,role,route_key)
    VALUES ('lane','bot','thread','agent-bot-activity:lead:waiting');`);
  const put = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, 'lead', ?, ?, '{}', ?, 20)`);
  for (const rootId of ['pending', 'waiting', 'delivered', 'project']) {
    put.run(rootId, rootId, 'user', JSON.stringify({
      buddyParallel: { surface: 'agent-duplex', rootId, state: 'running', delegated: rootId === 'project' },
    }));
  }
  put.run('reply', 'reply', 'assistant', JSON.stringify({
    turnCompleted: true, buddyParallel: { surface: 'agent-duplex', rootId: 'delivered', inputIds: ['delivered'] },
  }));
  const reconcile = vi.fn(async () => {});
  const result = await collectAgentBotStartupWork({ db, assertCurrent() {} }, 30, new Map([['lane', 'ask']]), {
    reconcile, hasAnswer: async () => false, isShadowed: () => false,
  });
  expect([...result.pending.keys()]).toEqual([agentBotActivityRouteKey('lead', 'pending')]);
  expect(result.finished.get('lead')?.get(startupTargetKey('delivered', 'delivered'))).toEqual({
    inputId: 'delivered', resume: false,
  });
  expect(reconcile).toHaveBeenCalledExactlyOnceWith('lead', 'project', 'project');
});

it('reads a bounded visible main chat in order including the end of proposals and replies without a binding', async () => {
  const insert = sqlite.prepare(
    "INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at,rewind_at) VALUES (?,?,?,?,?,?,?,?)",
  );
  const put = (id: string, role: string, text: string, meta: object, at = 100, removed: number | null = null, chat = 'lead') =>
    insert.run(id, chat, id, role, JSON.stringify({ text }), JSON.stringify(meta), at, removed);
  const tagged = (rootId: string, extra = {}) => ({ buddyParallel: { state: 'completed', surface: 'agent-duplex', rootId, ...extra } });
  const direct = { turnCompleted: true, assistantPhase: 'final_answer', replyToClientId: 'first' };
  const proposal = '先核对方案。'.repeat(350) + '推荐保留轻量已接收，带简短活动名。你定下这两点，我就直接安排工程会话实现。';
  put('cleared', 'user', 'old', tagged('old'), 10);
  put('legacy', 'user', '之前的提问', {});
  put('first', 'user', '先给方案', tagged('first'));
  for (let i = 0; i < 345; i++) put('m' + i, 'user', '第' + i + '条', tagged('first'));
  put('proposal', 'assistant', proposal, { ...direct, ...tagged('first', { inputIds: ['first'] }) });
  const directId = agentBotPublicationId('first', 'first', 'reply');
  put(directId, 'assistant', '上一轮没有开始', direct);
  put('private-command', 'user', '[UI_ACTION_TRIGGER]internal', {});
  put('recovery', 'user', 'automatic continuation', { autoResume: true });
  put('system', 'user', 'observation', tagged('first', { systemEvent: { action: 'cancel' } }));
  put('relay', 'user', 'copy', tagged('first', { receipt: { messageId: 'proposal' } }));
  put('private', 'assistant', 'secret', { ...direct, ...tagged('first'), botPrivateReply: true });
  put('streaming', 'assistant', 'partial', { ...direct, turnCompleted: false });
  put('other', 'assistant', 'foreign', direct, 100, null, 'other');
  put('removed', 'assistant', 'deleted', direct, 100, 1);
  put('current', 'user', '按你推荐的方案实现并交付收尾', tagged('current', { state: 'accepted' }));
  put('future', 'user', 'not yet', tagged('first'));
  const owner = { db, assertCurrent() {} };
  const index = await readAgentBotEventIndex(owner, 'lead', 10, 'current');
  expect(index.messages).toHaveLength(38);
  expect(index.messages[0]?.id).toBe('m310');
  expect(await index.lookupMessages({ query: '先给方案' })).toMatchObject([{ message_id: 'first', goal_ids: ['first'] }]);
  expect(await index.lookupMessages({ id: 'first' })).toMatchObject([{ text: '先给方案' }]);
  for (const id of ['private-command', 'cleared', 'recovery', 'system', 'relay', 'private', 'streaming', 'other', 'removed', 'current', 'future']) {
    expect(await index.lookupMessages({ id }), id).toEqual([]);
  }
  expect(await index.lookupMessages({ query: 'secret' })).toEqual([]);
  const quoted = await readAgentBotEventIndex(owner, 'lead', 10, 'current', 'first');
  expect(quoted.messages.map(message => message.id)).toEqual(['first', ...index.messages.map(message => message.id)]);
  expect(quoted.watermarks).toEqual(index.watermarks);
  expect(index.messages.slice(-3)).toMatchObject([{ id: 'proposal', text: proposal, rootIds: ['first'] },
    { id: directId, text: '上一轮没有开始', rootIds: [] }, { id: 'current' }]);
  const background = await readAgentBotBackground(owner, { sessionId: 'lead', botId: 'bot', clearedAt: 10,
    target: { rootId: 'first', state: 'running', context: { activities: [], inputs: [],
      messages: ['proposal', directId, 'first', 'private', 'relay', 'removed', 'other', directId] } } });
  expect(background?.messages?.map(message => message.text)).toEqual(['上一轮没有开始']);
  const quote = { id: 'proposal', text: proposal, createdAt: 100 };
  const explicit = await readAgentBotBackground(owner, { sessionId: 'lead', botId: 'bot', clearedAt: 10, quote,
    target: { rootId: 'first', state: 'running', useQuote: true, context: { activities: [], inputs: [], messages: ['proposal'] } } });
  expect(explicit).toMatchObject({ quote, messages: [] });
});

it('delivers the three user questions behind a quoted answer verbatim without reviving previous authority', async () => {
  const questions = [
    '1. 如何设计一个架构和机制，助手保持持续的沟通能力，也就是不阻塞主聊。但是又能持续的在后台完成很多事情，比如持续对目标负责等。我有点没想明白主聊答复与决策，与其他异步事项的架构。',
    '2. 如何定义“对目标负责”，要做哪些事项。包括低频巡检，巡检什么呢？定义不清楚，就没法说明白负责什么、怎么负责',
    '3. 依然保持那个原则，宿主提供工具、技能、规则和边界，system 1 负责 AI 智能动态决策调度，不要用代码来穷举 if',
  ];
  const text = '比如这时候，我更希望的是你把刚才我的疑惑和目标，交给具体执行的任务去思考出方案，而不是你直接回答';
  const save = sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?, ?, ?, ?, ?, ?, 100)');
  const plain = { surface: 'agent-duplex', rootId: 'plain', targets: [], state: 'completed', routingOutcome: 'displayed' };
  const put = (id: string, body: string, meta: unknown = plain) => save.run(id, 'lead', id, 'user',
    JSON.stringify({ text: body, duplexAttachments: [{ name: 'secret.png', path: '/private/secret' }] }), JSON.stringify({ buddyParallel: meta }));
  put('questions', questions.join('\n'));
  put('unrelated', '发布旧版本');
  for (let index = 0; index < 110; index++) put('other-' + index, '无关问题');
  put('correction', '更正，只交付方案，不要实施。');
  save.run('opinion', 'lead', 'opinion', 'assistant', '旧审查结论', JSON.stringify({ turnCompleted: true, replyToClientId: 'questions' }));
  put('now', text, { ...plain, rootId: 'now', state: 'accepted' });
  const owner = { db, assertCurrent() {} };
  const index = await readAgentBotEventIndex(owner, 'lead', null, 'now', 'opinion');
  expect(index.messages[0]).toMatchObject({ id: 'questions', quotable: true });
  expect(index.messages.find(message => message.id === 'opinion')).toMatchObject({ answersUserId: 'questions' });
  const userQuotes = bindUserQuotes([{ id: 'questions', kind: 'question' }, { id: 'correction', kind: 'correction' }], index.messages, 'now');
  const target = {
    rootId: 'now',
    state: 'running' as const,
    new: { kind: 'question' as const, goal: '逐一回应三个问题的独立方案' },
    context: { activities: [], inputs: [], userQuotes },
  };
  sqlite.prepare("UPDATE messages SET agent_meta=? WHERE id='now'").run(JSON.stringify({
    buddyParallel: { ...plain, rootId: 'now', targets: [target], state: 'running' },
  }));
  const scope = { sessionId: 'lead', botId: 'bot', clearedAt: null, target, inputId: 'now' };
  const background = await readAgentBotBackground(owner, scope);
  const goals = await visibleDuplexGoals(owner, 'lead', 'now');
  const request = agentBotExecutionRequest(goals, '', [{ id: 'opinion', role: 'assistant', text: '旧审查结论' },
    { id: 'questions', role: 'user', text: questions.join('\n') }], background?.originals);
  const modelInput = agentBotAssignmentMessage(request.message, request.context);
  expect(request).toMatchObject({ authoredText: text, message: text });
  for (const phrase of [...questions, '更正，只交付方案，不要实施。', '逐一回应三个问题的独立方案',
    '"sessionId":"lead"', '"inputId":"questions"', 'assistant> 旧审查结论', 'read-only']) expect(modelInput).toContain(phrase);
  expect(modelInput).not.toMatch(/secret|发布旧版本/);
  expect(modelInput.split(questions[0]!)).toHaveLength(2);
  const continuation = agentBotExecutionRequest(goals, '', [], background?.originals, target.context?.userQuotes?.slice(0, 1));
  expect(continuation.context).not.toContain(questions[0]);
  expect(continuation.context).toContain('更正，只交付方案，不要实施。');
  await expect(readAgentBotBackground(owner, { ...scope, botId: 'other-bot' })).rejects.toThrow();
  sqlite.exec("UPDATE messages SET content='被替换' WHERE id='correction'");
  await expect(readAgentBotBackground(owner, scope)).rejects.toThrow();
  sqlite.exec("UPDATE messages SET rewind_at=101 WHERE id='questions'");
  await expect(readAgentBotBackground(owner, scope)).rejects.toThrow();
});

it('restricts historical split text to the selected assignment and its shared limits', () => {
  const source = { role: 'user' as const, id: 'source', position: 1, rootIds: ['A', 'B'], quotable: true as const,
    text: '仅讨论。设计甲。实施乙。', parts: [{ activityId: 'A', part: '设计甲。', conditions: [{ start: 0, end: 4 }] },
      { activityId: 'B', part: '实施乙。' }] };
  const bind = (userQuotes: unknown, messages = [source]) => bindUserQuotes(userQuotes, messages, 'now');
  const question = { id: 'source', kind: 'question' };
  expect(bind([{ ...question, activityId: 'A' }])).toMatchObject([
    { start: 0, end: 4, kind: 'constraint' }, { start: 4, end: 8, kind: 'question' },
  ]);
  for (const invalid of [question, { ...question, activityId: 'X' }, { ...question, text: '实施乙。', activityId: 'A' },
    { ...question, start: -1 }, { ...question, id: 'foreign' }]) expect(() => bind([invalid])).toThrow();
  const original = { ...source, parts: [], text: '不要实施。不要实施。' };
  expect(() => bind([{ ...question, text: '实施。' }], [original])).toThrow();
  expect(() => bind([{ ...question, text: '实施。' }], [{ ...original, text: '不要实施。' }])).toThrow();
  expect(() => bind([question], [{ ...original, text: '文'.repeat(48000) + '不要实施。' }])).toThrow();
  expect(() => bind([question, { ...question, id: 'older' }], [original, { ...original, id: 'older', position: 0 }])).toThrow();
});

it('passes a selected public failure into a fresh direct investigation only as text evidence', async () => {
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,'lead',?,?,?,?,100)`);
  const add = (id: string, rootId: string, role: string, text: string, extra = {}) => {
    const buddyParallel = { state: 'completed', surface: 'agent-duplex', rootId, inputIds: [rootId] };
    insert.run(id, id, role, JSON.stringify({ text, duplexAttachments: [{ id: 'old', name: 'old.png' }] }),
      JSON.stringify({ buddyParallel, turnCompleted: true, ...extra }));
  };
  add('draft', 'draft', 'user', '重写文档并提交');
  add('failure', 'draft', 'assistant', '重写失败，执行被中断，写入情况未知。');
  add('private', 'draft', 'assistant', '私有执行报告', { botPrivateReply: true });
  add('other-result', 'other', 'assistant', '其他活动的结果');
  const context = { activities: ['draft'], inputs: [], messages: ['draft', 'failure', 'private', 'other-result'] };
  const owner = { db, assertCurrent() {} };
  const target = { rootId: 'investigate', state: 'running' as const, new: { kind: 'project' as const, goal: '调查中断' },
    directSession: { projectPath: '/work' }, context };
  const scope = { sessionId: 'lead', botId: 'bot', clearedAt: null };
  const background = await readAgentBotBackground(owner, { ...scope, target });
  expect(background?.messages).toEqual([{ id: 'failure', rootId: 'draft', role: 'assistant', createdAt: 100,
    text: '重写失败，执行被中断，写入情况未知。' }]);
  const text = '调查下是什么问题？';
  const request = agentBotExecutionRequest([{ id: target.rootId, text, constraints: [] }], '', background?.messages);
  expect(request).toMatchObject({ message: text, authoredText: text });
  expect(request.context).toContain('重写失败，执行被中断，写入情况未知。');
  expect(request.context).not.toMatch(/提交|私有|其他活动|old\.png/);
  const review = await readAgentBotBackground(owner, { ...scope, target: { ...target, rootId: 'draft', new: undefined,
    context: { ...context, activities: [] } } });
  expect(review?.messages).toEqual(background?.messages);
  expect((await readAgentBotBackground(owner, { ...scope, target: { ...target, new: undefined,
    directSession: { sessionId: 'existing' } } }))?.messages).toEqual([]);
});

function followUpFixture() {
  const owner = { db, client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,'lead',?,?,?,?,100)`);
  const add = (id: string, rootId: string) => insert.run(id, id, 'user', '核对交付', JSON.stringify({
    buddyParallel: { rootId, surface: 'agent-duplex', state: 'completed', targets: [
      { rootId, rootInputId: rootId, state: 'completed', directSession: { projectPath: '/work' },
        followUp: { permission: 'default', state: 'active', revision: 0 } },
    ] },
  }));
  add('A', 'A');
  add('B', 'B');
  const event = (id: string, rootId = 'A', evidence = id) => {
    const eventId = 'receipt-' + id;
    insert.run(id, id, 'assistant', evidence, JSON.stringify({ turnCompleted: true,
      buddyParallel: { rootId, surface: 'agent-duplex', state: 'completed', messageKind: 'delivery', inputIds: [rootId], routeReceipt: eventId } }));
    return { eventId, evidence, permission: 'default', receipt: { messageId: id, rootId, sourceInputId: rootId,
      originRootId: rootId, ownerInputId: rootId, depth: 1 } };
  };
  const read = async () => (await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'A' },
    { botId: 'bot', clearedAt: null }, [], () => false))[0]!;
  const decision = { rootId: 'A', anchor: 'A', revision: 0, summary: '核对远端', sessionId: 'S', action: 'continue' as const };
  const ports = { current: () => true, dispatch: vi.fn(async () => true), limited: vi.fn(async () => {}) };
  return { owner, event, add, read, decision, ports };
}

it('allows multiple steps and new sessions but never resets the shared budget on restart or fresh receipts', async () => {
  const { owner, event, read, decision, ports } = followUpFixture();
  for (let index = 0; index <= AGENT_BOT_AUTOMATIC_TURNS; index++) {
    const current = { ...decision, revision: (await read()).followUp!.revision, newSession: true as const };
    const trigger = event(`result-${index}`);
    const reopened = { ...owner, client: { drizzle: db } as unknown as DbClient };
    await applyGoalFollowUp(reopened, 'lead', current, trigger, ports);
    await applyGoalFollowUp(owner, 'lead', current, trigger, ports);
  }
  expect(ports.dispatch).toHaveBeenCalledTimes(AGENT_BOT_AUTOMATIC_TURNS);
  expect(ports.limited).toHaveBeenCalledOnce();
  expect(await read()).toMatchObject({ state: 'waiting', followUp: { state: 'paused' } });
});

it('distinguishes a changed prerequisite from a pause and ignores late decisions and stale execution resumption', async () => {
  const { owner, event, read, decision, ports } = followUpFixture();
  const address = { parent: 'lead', rootId: 'A', anchor: 'A' };
  const outdated = event('earlier');
  await applyGoalFollowUp(owner, 'lead', { ...decision, action: 'waiting' }, event('waiting'), ports);
  expect(await read()).toMatchObject({ state: 'reviewing', followUp: { state: 'waiting' } });
  await applyGoalFollowUp(owner, 'lead', { ...decision, revision: 1 }, outdated, ports);
  expect(ports.dispatch).not.toHaveBeenCalled();
  await applyGoalFollowUp(owner, 'lead', { ...decision, revision: 1 }, event('ready', 'B'), ports);
  expect(ports.dispatch).toHaveBeenCalledOnce();
  const late = event('late');
  const stale = { ...decision, revision: (await read()).followUp!.revision };
  await pauseGoalFollowUp(owner, address);
  await applyGoalFollowUp(owner, 'lead', stale, late, ports);
  await recordExecutionFollowUp(owner, address, { sessionId: 'S', inputId: 'old', at: 1 }, 'active', undefined, true);
  expect((await read()).followUp?.state).toBe('paused');
  expect(ports.dispatch).toHaveBeenCalledOnce();
  await recordExecutionFollowUp(owner, address, { sessionId: 'S', inputId: 'next', at: Date.now() + 1 }, 'active', undefined, true);
  expect((await read()).followUp?.state).toBe('active');
});

it('does not retry an unconfirmed action, repeat evidence, or race a stop during dispatch', async () => {
  const { owner, event, read, decision, ports } = followUpFixture();
  const initial = event('initial');
  await applyGoalFollowUp(owner, 'lead', decision, { ...initial, permission: 'other' }, ports);
  expect(ports.dispatch).not.toHaveBeenCalled();
  const address = { parent: 'lead', rootId: 'A', anchor: 'A' };
  await applyGoalFollowUp(owner, 'lead', decision, initial, {
    ...ports, dispatch: async (signal, valid) => {
      await pauseGoalFollowUp(owner, address);
      expect(signal.aborted).toBe(true);
      return valid();
    },
  });
  expect((await read()).followUp?.state).toBe('paused');
  const resume = async (at: number) => recordExecutionFollowUp(owner, address, { sessionId: 'S', inputId: 'new', at }, 'active', undefined, true);
  await resume(Date.now() + 1);
  await applyGoalFollowUp(owner, 'lead', { ...decision, revision: (await read()).followUp!.revision }, event('copy', 'A', 'initial'), ports);
  expect(ports.limited).toHaveBeenCalledOnce();
  await resume(Date.now() + 2);
  ports.dispatch.mockResolvedValue(false);
  await applyGoalFollowUp(owner, 'lead', { ...decision, revision: (await read()).followUp!.revision }, event('new-result'), ports);
  expect((await read()).followUp?.state).toBe('unconfirmed');
  await applyGoalFollowUp(owner, 'lead', { ...decision, revision: (await read()).followUp!.revision }, event('another'), ports);
  expect(ports.dispatch).toHaveBeenCalledOnce();
});

it('reserves automatic turns per original delegation and keeps one discussion summary', async () => {
  const client = { drizzle: db } as unknown as DbClient;
  const owner = { db, client, assertCurrent() {} };
  const add = (id: string, role: string, state: string, rootId: string, receipt?: object) => sqlite.prepare(
    "INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,'lead',?,?,'Context',?,100)",
  ).run(id, id, role, JSON.stringify({ turnCompleted: role === 'assistant',
    buddyParallel: { rootId, state, surface: 'agent-duplex', ...(receipt && { receipt }) } }));
  add('first', 'user', 'completed', 'existing');
  add('other', 'user', 'completed', 'another');
  add('receipt', 'assistant', 'completed', 'another');
  add('current', 'user', 'accepted', 'current');
  const index = await readAgentBotEventIndex(owner, 'lead', null, 'current');
  expect(index.messages.map(message => message.id)).toEqual(['first', 'other', 'receipt', 'current']);
  expect(index.watermarks.get('existing')).toBe(index.messages[0]?.position);
  const turns = Array.from({ length: 18 }, (_, index) => 'turn:' + index);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', turns, 6)).toBe(true);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', turns, 6)).toBe(true);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', ['another-turn'], 6)).toBe(false);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', turns, 7)).toBe(false);
  add('internal', 'user', 'accepted', 'internal', { messageId: 'receipt' });
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'internal', ['reset'], 1)).toBe(false);
  add('next-owner', 'user', 'accepted', 'next-owner');
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', turns, 6)).toBe(true);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', ['old'], 1)).toBe(false);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', ['summary'], 6, 'summary')).toBe(true);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', ['summary'], 6, 'summary')).toBe(true);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'current', ['extra-summary'], 6, 'summary')).toBe(false);
  expect(await reserveAgentBotAutomaticTurns(owner, 'lead', 'next-owner', ['reset'], 1)).toBe(true);
});

it('deduplicates receipt recovery, keeps evidence in the destination, and invalidates a corrected source', async () => {
  const owner = { db, assertCurrent() {} };
  const put = (id: string, role: string, rootId: string, extra: object = {}) => sqlite.prepare(
    "INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,'lead',?,?,'Verified evidence',?,100)",
  ).run(id, id, role, JSON.stringify({ turnCompleted: role === 'assistant',
    buddyParallel: { rootId, state: 'completed', surface: 'agent-duplex', ...extra } }));
  put('a', 'user', 'a');
  put('b', 'user', 'b');
  put('publication', 'assistant', 'a', { routeReceipt: 'r' });
  put('unrelated', 'user', 'different');
  const receipt = { ownerInputId: 'a', originRootId: 'a', sourceInputId: 'a', rootId: 'a', messageId: 'publication', depth: 1 };
  expect(await listAgentBotUnobservedPublications(owner)).toEqual([{ parent: 'lead', publication: 'publication' }]);
  expect(await isAgentBotReceiptCurrent(owner, 'lead', receipt)).toBe(true);
  put('r', 'user', 'b', { receipt, targets: [{ rootId: 'b', state: 'completed', deliveredToActivity: true }] });
  put('b2', 'user', 'b');
  expect(await listAgentBotUnobservedPublications(owner)).toEqual([]);
  expect(await readAgentBotGoalVersion(owner, 'lead', 'b')).toMatchObject({ id: 'b2' });
  expect(await readAgentBotRelayedEvidence(owner, 'lead', 'b', 'b2')).toEqual([
    { messageId: 'publication', sourceActivityId: 'a', text: 'Verified evidence' },
  ]);
  expect(await readAgentBotRelayedEvidence(owner, 'lead', 'different', 'b2')).toEqual([]);
  sqlite.prepare("UPDATE messages SET agent_meta=json_set(agent_meta,'$.buddyParallel.manualClosedAt',123) WHERE id='a'").run();
  expect(await isAgentBotReceiptCurrent(owner, 'lead', receipt)).toBe(false);
  put('a2', 'user', 'a');
  expect(await isAgentBotReceiptCurrent(owner, 'lead', receipt)).toBe(false);
});

function fixture() {
  const service = createBuddyActivityService();
  const starts: string[] = [];
  const input = new Map<string, { sessionId: string; message: string; coordination?: { delegationId: string; senderSessionId: string; runSequence: number } }>();
  const chat = new Map<string, { sessionId: string; message: string }>();
  const closeouts: string[] = [];
  const ports: Parameters<typeof service.run>[2] = {
    db, assertCurrent: () => undefined, notify: () => undefined, pending: () => false,
    resolveDuplexLane: async (parent, rootId) => {
      const route = agentBotActivityRouteKey(parent, rootId);
      const lane = 'lane-' + rootId;
      sqlite.prepare("INSERT OR IGNORE INTO sessions(id,source,status) VALUES (?,'bot','active')").run(lane);
      sqlite.prepare("INSERT OR IGNORE INTO bot_session_links(session_id,bot_id,role,route_key) VALUES (?,'bot','thread',?)").run(lane, route);
      sqlite.prepare("INSERT OR IGNORE INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,'user','{}',?,1)")
        .run('root-' + rootId, parent, rootId, JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId, state: 'running' } }));
      return lane;
    },
    dispatch: async (_request, sessionId, _message, bind) => {
      starts.push(sessionId);
      sqlite.prepare("INSERT INTO sessions(id,source,status) VALUES (?,'ordinary','active')").run(sessionId);
      await bind(sessionId);
      return { ok: true, targetSessionId: sessionId };
    },
    send: async ({ clientId, sessionId, message, coordination }) => {
      input.set(clientId, { sessionId, message, coordination });
      return { ok: true, targetSessionId: sessionId };
    },
    publish: async (sessionId, clientId, message) => {
      expect(chat.has(clientId)).toBe(false);
      chat.set(clientId, { sessionId, message });
    },
    closeout: ({ sessionId }) => { closeouts.push(sessionId); },
  };
  return { service, starts, input, chat, closeouts, ports, run: (sessionId: string, cmd: BuddyActivityCommand, requestId?: string,
    coordination?: Parameters<typeof service.run>[0]['coordination']) => service.run({ sessionId, requestId, coordination }, cmd, ports) };
}

function checkpointFor(f: ReturnType<typeof fixture>, id: string, revision?: number) {
  const prefix = BUDDY_ACTIVITY_CHECKPOINT_PREFIX + id + ':';
  const [clientId, input] = revision === undefined
    ? [...f.input].filter(([key]) => key.startsWith(prefix)).at(-1)!
    : [prefix + revision, f.input.get(prefix + revision)!] as const;
  expect(input?.coordination).toBeDefined();
  return { clientId, ...input, coordination: input.coordination! };
}

function reviewResult(service: ReturnType<typeof createBuddyActivityService>, f: ReturnType<typeof fixture>,
  rootId: string, id: string, revision: number, conclusion: string, ports = f.ports) {
  const checkpoint = checkpointFor(f, id, revision);
  return service.run({ sessionId: 'lead', coordination: checkpoint.coordination,
    duplex: { rootId, inputIds: [], laneSessionId: checkpoint.sessionId } },
  { action: 'publish', activity_id: id, expected_revision: revision, conclusion, evidence: 'Checked execution ' + id + ' at revision ' + revision }, ports);
}

function continueCheckpoint(service: ReturnType<typeof createBuddyActivityService>, f: ReturnType<typeof fixture>,
  rootId: string, id: string, childSessionId: string, message: string, ports = f.ports) {
  const { coordination, clientId } = checkpointFor(f, id);
  return service.appendDuplexGoals({ id, parentSessionId: 'lead', childSessionId, rootId, inputIds: [], coordinationKey: clientId }, message,
    ports, undefined, { expectedRevision: coordination.runSequence, checkpoint: coordination });
}

function mustRead(response: { ok: boolean; activity?: unknown }) {
  expect(response.ok).toBe(true);
  return response.activity as { id: string; sessionId: string; phase: string; revision: number; progress: string; evidence?: string };
}

it.each(['closeout', 'closeout_and_archive', undefined] as const)(
  'wakes %s only after the last authorized execution delivery is committed', async afterDelivery => {
    const f = fixture();
    const rootId = 'paper-star';
    const duplex = { rootId, inputIds: [rootId] };
    const owner = { db, client: { drizzle: db } as unknown as DbClient, assertCurrent: () => undefined };
    const read = () => readParallelBuddyMeta(sqlite.prepare("SELECT agent_meta FROM messages WHERE session_id='lead' AND client_id=?")
      .pluck().get(rootId));
    const wake = vi.fn(() => expect(read()?.state).toBe('completed'));
    const ports = { ...f.ports, settleDuplexTargets: async (parent: string, activity: string, ids: readonly string[]) => {
      const projects = await f.service.listDuplexProjects(parent, f.ports, { rootId: activity, exhaustive: true });
      for (const inputId of ids) {
        await settleAgentBotExecutionTarget(owner, { parent, rootId: activity, inputId, resume: false },
          projects.filter(project => project.inputIds.includes(inputId)), wake);
      }
    } };
    await f.ports.resolveDuplexLane!('lead', rootId);
    const projects = [];
    for (const key of ['first', 'second']) {
      const execution = mustRead(await f.service.run({ sessionId: 'lead', requestId: rootId, duplex },
        { action: 'dispatch', key, title: key, message: 'Verify the sample' }, ports));
      projects.push(execution);
    }
    await updateAgentBotInput(owner, 'lead', rootId, meta => ({
      ...meta,
      targets: [{ rootId, state: 'running', delegated: true, afterDelivery,
        ...(afterDelivery && { afterDeliveryPending: true as const, afterDeliveryPermission: 'ask' }) }],
    }));
    expect(read()?.targets?.[0]?.afterDelivery).toBe(afterDelivery);
    for (const [index, execution] of projects.entries()) {
      const caller = { sessionId: execution.sessionId, inputId: 'buddy-activity:dispatch:' + execution.id };
      const report = mustRead(await f.service.run(caller, { action: 'report', activity_id: execution.id,
        expected_revision: execution.revision, phase: 'completed', progress: 'Verified', conclusion: 'Verified sample',
        evidence: 'Checked the result in the original execution' }, ports));
      await f.service.onTerminal({ ...caller, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
      expect(await reviewResult(f.service, f, rootId, execution.id, report.revision, 'Accepted ' + index, ports))
        .toMatchObject({ ok: true });
      expect(read()?.state).toBe(index ? 'completed' : 'running');
      expect(wake).toHaveBeenCalledTimes(index && afterDelivery ? 1 : 0);
    }
    await ports.settleDuplexTargets('lead', rootId, [rootId]);
    expect(wake).toHaveBeenCalledTimes(afterDelivery ? 1 : 0);
    expect(read()?.targets?.[0]?.afterDelivery).toBe(afterDelivery);
  },
);

it('recognizes a bound execution terminal after a user steer replaced the reply target', async () => {
  const sessionId = 'steered-execution';
  sqlite.prepare("INSERT INTO sessions(id,source,status) VALUES (?,'desktop','active')").run(sessionId);
  const put = (id: string, clientId: string, role: string, meta: object, at: number) => sqlite.prepare(
    'INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(id, sessionId, clientId, role, '{}', JSON.stringify(meta), at);
  put('old-terminal', 'old-done', 'assistant', { replyToClientId: 'old-assignment', turnCompleted: true }, 5);
  put('assignment', 'steered-assignment', 'user', {}, 10);
  put('steer', 'user-steer', 'user', { delivery: 'steer' }, 20);
  put('streaming', 'stream', 'assistant', { replyToClientId: 'user-steer', turnCompleted: false }, 30);
  await expect(readPersistedActivityTerminal(db, sessionId, 'steered-assignment')).resolves.toBeUndefined();
  put('terminal', 'done', 'assistant', { replyToClientId: 'user-steer', turnCompleted: true }, 40);
  await expect(readPersistedActivityTerminal(db, sessionId, 'steered-assignment')).resolves.toBe('completed');
  await expect(readPersistedActivityTerminal(db, sessionId, 'old-assignment')).resolves.toBe('completed');

  const errorSession = 'steered-error';
  sqlite.prepare("INSERT INTO sessions(id,source,status) VALUES (?,'desktop','active')").run(errorSession);
  sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('error-assignment', errorSession, 'error-assignment', 'user', '{}', '{}', 10);
  sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('error-terminal', errorSession, 'error-terminal', 'error', '{}', JSON.stringify({ replyToClientId: 'error-steer' }), 20);
  await expect(readPersistedActivityTerminal(db, errorSession, 'error-assignment')).resolves.toBe('failed');
});

it('accepts reports from the bound execution turn after a user steer changes its active input', async () => {
  const f = fixture();
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'steer-report', title: 'Steered goal', message: 'Do A' }, f.ports));
  const assignment = 'buddy-activity:dispatch:' + activity.id;
  const steered = { sessionId: activity.sessionId, inputId: 'user-steer', activeInputId: 'user-steer',
    turnInputIds: [assignment, 'user-steer'] };
  const verifying = mustRead(await f.service.run(steered, { action: 'report', activity_id: activity.id,
    expected_revision: activity.revision, phase: 'verifying', progress: 'Checking' }, f.ports));
  const completed = mustRead(await f.service.run(steered, { action: 'report', activity_id: activity.id,
    expected_revision: verifying.revision, phase: 'completed', progress: 'Verified', conclusion: 'Steered work finished',
    evidence: 'Passing check' }, f.ports));
  expect(completed.phase).toBe('reviewing');
  await f.service.onTerminal({ sessionId: activity.sessionId, inputId: 'user-steer', activeInputId: 'user-steer',
    outcome: 'completed', blocked: () => false }, f.ports);
  const checkpoint = checkpointFor(f, activity.id, completed.revision);
  expect(checkpoint.sessionId).toBe('lane-A');
  await expect(reviewResult(f.service, f, 'A', activity.id, completed.revision, 'Steered work finished', f.ports))
    .resolves.toMatchObject({ ok: true });
});

it('moves a conducting activity to review when a direct user turn in its execution ends', async () => {
  const f = fixture();
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'direct-turn', title: 'Direct turn', message: 'Do A' }, f.ports));
  await f.service.onTerminal({ sessionId: activity.sessionId, inputId: 'direct-user-turn', activeInputId: 'direct-user-turn',
    outcome: 'completed', blocked: () => false }, f.ports);
  const current = mustRead(await f.service.run({ sessionId: activity.sessionId },
    { action: 'read', activity_id: activity.id }, f.ports));
  expect(current).toMatchObject({ phase: 'reviewing', progress: 'bots.activity.missingReceipt' });
  expect(checkpointFor(f, activity.id).sessionId).toBe('lane-A');
  const duplicated = mustRead(await f.service.run({ sessionId: activity.sessionId },
    { action: 'read', activity_id: activity.id }, f.ports));
  expect(duplicated.revision).toBe(current.revision);
});

it('recovers a conducting activity whose terminal reply belongs to a user steer', async () => {
  const f = fixture();
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'steered-recovery', title: 'Steered recovery', message: 'Do A' }, f.ports));
  const inputId = 'buddy-activity:dispatch:' + initial.id;
  const save = sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at,rewind_at) VALUES (?,?,?,?,?,?,?,?)');
  save.run(inputId, initial.sessionId, inputId, 'user', 'Original assignment', '{}', 10, null);
  save.run('steered-user', initial.sessionId, 'steered-user', 'user', 'Direct user input',
    JSON.stringify({ delivery: 'steer' }), 20, null);
  save.run('steered-terminal', initial.sessionId, 'steered-terminal', 'assistant', 'Finished after steer',
    JSON.stringify({ replyToClientId: 'steered-user', turnCompleted: true }), 30, null);
  const readDuplexTerminal = vi.fn(async (child: string, input: string) =>
    readPersistedActivityTerminal(db, child, input));
  const onError = vi.fn();
  const ports = { ...f.ports, readDuplexTerminal };
  const restarted = createBuddyActivityService();
  await restarted.recoverDelivery(ports, onError);
  expect(onError).not.toHaveBeenCalled();
  expect(readDuplexTerminal).toHaveBeenCalledWith(initial.sessionId, inputId);
  await expect(restarted.run({ sessionId: initial.sessionId },
    { action: 'read', activity_id: initial.id }, ports))
    .resolves.toMatchObject({ activity: { phase: 'reviewing' } });
  expect([...f.input.keys()].filter(key => key.startsWith(BUDDY_ACTIVITY_CHECKPOINT_PREFIX + initial.id))).toHaveLength(1);
  const revision = mustRead(await restarted.run({ sessionId: initial.sessionId },
    { action: 'read', activity_id: initial.id }, ports)).revision;
  await restarted.recoverDelivery(ports, onError);
  await restarted.recoverDelivery(ports, onError);
  expect(onError).not.toHaveBeenCalled();
  expect(mustRead(await restarted.run({ sessionId: initial.sessionId },
    { action: 'read', activity_id: initial.id }, ports)).revision).toBe(revision);
  expect([...f.input.keys()].filter(key => key.startsWith(BUDDY_ACTIVITY_CHECKPOINT_PREFIX + initial.id))).toHaveLength(1);
});

it('keeps the initiating user quote when independent project results arrive in reverse order', async () => {
  const f = fixture();
  const publish = vi.fn(async () => {});
  const ports = { ...f.ports, publish };
  const starts = ['A', 'B'].map(n => f.service.run({
    sessionId: 'lead', requestId: n, parallelReplyToClientId: n,
  }, { action: 'dispatch', kind: 'project', key: 'one', title: n, message: 'Run ' + n }, ports));
  const [a, b] = (await Promise.all(starts)).map(mustRead);
  expect(f.starts).toHaveLength(2);
  for (const row of [b!, a!]) {
    const verifying = mustRead(await f.service.run({ sessionId: row.sessionId }, {
      action: 'report', activity_id: row.id, expected_revision: row.revision,
      phase: 'verifying', progress: 'Checking',
    }, ports));
    const done = mustRead(await f.service.run({ sessionId: row.sessionId }, {
      action: 'report', activity_id: row.id, expected_revision: verifying.revision,
      phase: 'completed', progress: 'Passed', conclusion: 'Verified ' + row.id, evidence: 'test results',
    }, ports));
    const checkpoint = [...f.input.values()].at(-1)!;
    const decision = { action: 'publish', activity_id: row.id, expected_revision: done.revision,
      conclusion: 'Verified ' + row.id } as const;
    const receiver = { sessionId: 'lead', coordination: checkpoint.coordination };
    expect((await f.service.run(receiver, decision, ports)).ok).toBe(true);
  }
  expect(publish.mock.calls).toEqual([
    ['lead', 'buddy-parallel-progress:' + b!.id + ':4', expect.stringContaining(b!.sessionId), expect.any(Function), 'B'],
    ['lead', 'buddy-activity:result:' + b!.id, 'Verified ' + b!.id, expect.any(Function), 'B'],
    ['lead', 'buddy-parallel-progress:' + a!.id + ':4', expect.stringContaining(a!.sessionId), expect.any(Function), 'A'],
    ['lead', 'buddy-activity:result:' + a!.id, 'Verified ' + a!.id, expect.any(Function), 'A'],
  ]);
});

it('authorizes an ordinary project checkpoint to read, continue or publish only its matching activity', async () => {
  const f = fixture();
  const activity = mustRead(await f.run('lead', {
    action: 'dispatch', kind: 'project', key: 'project', title: 'Project', message: 'Run checks',
  }, 'owner-request'));
  const verifying = mustRead(await f.run(activity.sessionId, {
    action: 'report', activity_id: activity.id, expected_revision: activity.revision,
    phase: 'verifying', progress: 'Checking',
  }));
  const report = mustRead(await f.run(activity.sessionId, {
    action: 'report', activity_id: activity.id, expected_revision: verifying.revision,
    phase: 'completed', progress: 'Passed', conclusion: 'Verified', evidence: 'Test results',
  }));
  const { sessionId, clientId, coordination } = checkpointFor(f, activity.id, report.revision);
  const read = { action: 'read', activity_id: activity.id } as const;
  const publish = { action: 'publish', activity_id: activity.id, expected_revision: report.revision,
    conclusion: 'Verified' } as const;
  const check = (command: BuddyActivityCommand) => canUseCanonicalBuddyCheckpoint(db, sessionId, clientId, coordination, command);
  await expect(check(read)).resolves.toBe(true);
  await expect(check({ ...read, activity_id: 'another-activity' })).resolves.toBe(false);
  await expect(canUseCanonicalBuddyCheckpoint(db, 'other', clientId, coordination, read)).resolves.toBe(false);
  await expect(canUseCanonicalBuddyCheckpoint(db, sessionId, clientId,
    { ...coordination, senderSessionId: 'other' }, read)).resolves.toBe(false);
  await expect(check({ action: 'continue', activity_id: activity.id, expected_revision: report.revision,
    message: 'Check follow-up evidence' })).resolves.toBe(true);
  await expect(f.run(sessionId, read, undefined, coordination)).resolves.toMatchObject({ ok: true });
  await expect(check(publish)).resolves.toBe(true);
  await expect(f.run(sessionId, publish, undefined, coordination)).resolves.toMatchObject({
    ok: true, activity: { publicationReceipt: { state: 'delivered' } },
  });
  expect(f.chat.get('buddy-activity:result:' + activity.id)).toEqual({ sessionId, message: 'Verified' });
  await expect(check(publish)).resolves.toBe(false);
});

it('returns null for delivered legacy non-duplex activities and keeps follow-up receipts for duplex ones', async () => {
  const f = fixture();
  const row = mustRead(await f.run('lead', { action: 'dispatch', key: 'one', kind: 'query', title: 'A', message: 'Initial' }, 'original'));
  const input = { childId: row.sessionId, targetId: 'lead', requestId: 'new-owner-request', text: 'Updated answer',
    currentOwnerRequest: () => true };
  expect(await buddyActivityReturnRoute(db, row.sessionId, 'lead')).toBe('report');
  expect(await publishBuddyFollowUpReceipt(input, f.ports)).toBe(false);
  const reviewing = mustRead(await f.run(row.sessionId, { action: 'report', phase: 'completed', progress: 'Done', conclusion: 'Original answer',
    activity_id: row.id, expected_revision: row.revision }));
  expect(reviewing.phase).toBe('reviewing');
  const checkpoint = checkpointFor(f, row.id, reviewing.revision);
  expect(mustRead(await f.run('lead', { action: 'publish', activity_id: row.id, expected_revision: reviewing.revision,
    conclusion: 'Original answer' }, undefined, checkpoint.coordination)).phase).toBe('completed');
  const ports = { ...f.ports, publish: async (sessionId: string, clientId: string, message: string, verify?: () => boolean | Promise<boolean>) => {
    expect(await verify?.()).toBe(true);
    if (!f.chat.has(clientId)) f.chat.set(clientId, { sessionId, message });
  } };
  expect(await buddyActivityReturnRoute(db, row.sessionId, 'lead')).toBeNull();
  expect(await buddyActivityReturnRoute(db, row.sessionId, 'new-lead')).toBeNull();
  expect(await buddyActivityReturnRoute(db, row.sessionId, 'other')).toBeNull();
  expect(await publishBuddyFollowUpReceipt(input, ports)).toBe(false);
  expect(await publishBuddyFollowUpReceipt({ ...input, targetId: 'new-lead' }, ports)).toBe(false);
  expect(await publishBuddyFollowUpReceipt({ ...input, currentOwnerRequest: () => false }, ports)).toBe(false);
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead', message: 'Original answer' }]);

  const duplex = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'D', parallelReplyToClientId: 'D',
    duplex: { rootId: 'D', inputIds: ['D'] } },
  { action: 'dispatch', key: 'duplex-one', kind: 'project', title: 'D', message: 'Initial duplex' }, f.ports));
  expect(await buddyActivityReturnRoute(db, duplex.sessionId, 'lead')).toBe('report');
  const duplexAssignment = 'buddy-activity:dispatch:' + duplex.id;
  const duplexVerifying = mustRead(await f.service.run({ sessionId: duplex.sessionId, inputId: duplexAssignment }, {
    action: 'report', phase: 'verifying', progress: 'Checking D', activity_id: duplex.id, expected_revision: duplex.revision,
  }, f.ports));
  const duplexReviewing = mustRead(await f.service.run({ sessionId: duplex.sessionId, inputId: duplexAssignment }, {
    action: 'report', phase: 'completed', progress: 'Done', conclusion: 'Duplex answer',
    evidence: 'Checked D', activity_id: duplex.id, expected_revision: duplexVerifying.revision,
  }, f.ports));
  await f.service.onTerminal({ sessionId: duplex.sessionId, inputId: duplexAssignment, activeInputId: duplexAssignment,
    senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, f.ports);
  const duplexCheckpoint = checkpointFor(f, duplex.id, duplexReviewing.revision);
  expect(duplexCheckpoint.sessionId).toBe('lane-D');
  expect(mustRead(await reviewResult(f.service, f, 'D', duplex.id, duplexReviewing.revision, 'Duplex answer')).phase).toBe('completed');
  const duplexInput = { childId: duplex.sessionId, targetId: 'lead', requestId: 'duplex-follow-up', text: 'Updated duplex answer',
    currentOwnerRequest: () => true };
  expect(await buddyActivityReturnRoute(db, duplex.sessionId, 'lead')).toBe('receipt');
  expect(await publishBuddyFollowUpReceipt({ ...duplexInput, targetId: 'new-lead' }, ports)).toBe(false);
  expect(await publishBuddyFollowUpReceipt({ ...duplexInput, currentOwnerRequest: () => false }, ports)).toBe(false);
  expect(await publishBuddyFollowUpReceipt(duplexInput, ports)).toBe(true);
  expect(await publishBuddyFollowUpReceipt(duplexInput, ports)).toBe(true);
  expect([...f.chat.values()]).toEqual([
    { sessionId: 'lead', message: 'Original answer' },
    { sessionId: 'lead', message: 'Duplex answer' },
    { sessionId: 'lead', message: 'Updated duplex answer' },
  ]);
  expect(mustRead(await f.run(row.sessionId, { action: 'read' })).phase).toBe('completed');
  expect(mustRead(await f.run(duplex.sessionId, { action: 'read' })).phase).toBe('completed');

  sqlite.exec(`
    UPDATE bot_profiles SET canonical_session_id='new-lead' WHERE id='bot';
    UPDATE bot_session_links SET role='history', archived_at=1 WHERE session_id='lead';
    UPDATE bot_session_links SET role='canonical', archived_at=NULL WHERE session_id='new-lead';
  `);
  expect(await buddyActivityReturnRoute(db, row.sessionId, 'lead')).toBeNull();
  expect(await buddyActivityReturnRoute(db, row.sessionId, 'new-lead')).toBeNull();
  expect(await buddyActivityReturnRoute(db, duplex.sessionId, 'lead')).toBe('report');
  expect(await buddyActivityReturnRoute(db, duplex.sessionId, 'new-lead')).toBe('report');
});

it('compares exact revisions, keeps A and B distinct and only delivers their authorized results', async () => {
  const f = fixture();
  const a = { action: 'dispatch', key: 'one', kind: 'project', title: 'A', message: 'Run the check' } as const;
  const b = { ...a, kind: 'query', title: 'B' } as const;
  expect(await f.run('group', a, 'input-A')).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  const A = mustRead(await f.run('lead', a, 'input-A'));
  expect(await f.run('lead', a, 'input-A')).toMatchObject({
    ok: false, dispatchReceipt: 'duplicate', errorCode: 'ALREADY_DISPATCHED', activity: { sessionId: A.sessionId },
  });
  const B = mustRead(await f.run('lead', b, 'input-B'));
  expect(f.starts).toEqual([A.sessionId, B.sessionId]);
  const first = { action: 'report', activity_id: A.id, expected_revision: A.revision, phase: 'verifying', progress: 'Check running' } as const;
  expect(await f.run(B.sessionId, first)).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  const verifying = mustRead(await f.run(A.sessionId, first));
  expect(f.input.size).toBe(0);
  expect(f.chat.size).toBe(0);

  const answer = { action: 'report', activity_id: B.id, expected_revision: B.revision, phase: 'completed',
    progress: 'Answered', conclusion: 'B answer' } as const;
  const reviewB = mustRead(await f.run(B.sessionId, answer));
  expect(reviewB.phase).toBe('reviewing');
  expect(mustRead(await f.run(B.sessionId, answer)).phase).toBe('reviewing');
  expect(f.chat.size).toBe(0);
  const checkpointB = checkpointFor(f, B.id, reviewB.revision);
  expect(checkpointB.sessionId).toBe('lead');
  const publishB = { action: 'publish', activity_id: B.id, expected_revision: reviewB.revision, conclusion: 'B answer' } as const;
  expect(mustRead(await f.run('lead', publishB, undefined, checkpointB.coordination)).phase).toBe('completed');
  expect(mustRead(await f.run('lead', publishB, undefined, checkpointB.coordination)).phase).toBe('completed');
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead', message: 'B answer' }]);
  expect(await f.run(A.sessionId, { ...first, progress: 'Old check' })).toMatchObject({ errorCode: 'STALE_ACTIVITY' });

  const failed = mustRead(await f.run(A.sessionId, { ...first, expected_revision: verifying.revision, phase: 'failed',
    progress: 'Check exited 1', evidence: 'Observed actual failing check' }));
  expect(failed.phase).toBe('failed');
  const failureCheckpoint = checkpointFor(f, A.id, failed.revision);
  expect(failureCheckpoint.sessionId).toBe('lead');
  const continuation = { action: 'continue', activity_id: A.id, expected_revision: failed.revision, message: 'Fix and rerun' } as const;
  expect(await f.run('other', continuation, 'own-request')).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  const retrying = mustRead(await f.run('lead', continuation, undefined, failureCheckpoint.coordination));
  expect(retrying.phase).toBe('retrying');
  expect([...f.input.values()].at(-1)?.sessionId).toBe(A.sessionId);

  const checking = mustRead(await f.run(A.sessionId, { ...first, expected_revision: retrying.revision }));
  sqlite.exec(`
    UPDATE bot_profiles SET canonical_session_id='new-lead' WHERE id='bot';
    UPDATE bot_session_links SET role='history', archived_at=1 WHERE session_id='lead';
    UPDATE bot_session_links SET role='canonical', archived_at=NULL WHERE session_id='new-lead';
  `);
  expect(await buddyActivityReturnRoute(db, A.sessionId, 'lead')).toBe('report');
  expect(await buddyActivityReturnRoute(db, A.sessionId, 'new-lead')).toBe('report');
  expect(await buddyActivityReturnRoute(db, A.sessionId, 'other')).toBeNull();
  const result = mustRead(await f.run(A.sessionId, { ...first, expected_revision: checking.revision, phase: 'completed',
    progress: 'Check passed', conclusion: 'A candidate', evidence: 'Check exited 0' }));
  expect(result.phase).toBe('reviewing');
  expect(f.chat.size).toBe(1);
  const reviewCheckpoint = [...f.input.values()].at(-1)!;
  expect(reviewCheckpoint.sessionId).toBe('new-lead');
  const publish = { action: 'publish', activity_id: A.id, expected_revision: result.revision, conclusion: 'A verified' } as const;
  expect(mustRead(await f.run('new-lead', publish, undefined, reviewCheckpoint.coordination)).phase).toBe('completed');
  expect(mustRead(await f.run('new-lead', publish, undefined, reviewCheckpoint.coordination)).phase).toBe('completed');
  expect([...f.chat.values()]).toContainEqual({ sessionId: 'new-lead', message: 'A verified' });
  expect(f.chat.size).toBe(2);
  expect(f.closeouts).toEqual([]);
  const addWorker = (workerId: string, leadId: string, status: 'archived' | 'active', outside = false) => {
    const [start, end] = (sqlite.prepare('SELECT accepted_at, json_extract(context_refs_json, ?) FROM bot_delegations WHERE child_session_id = ?')
      .raw().get('$.finishedReportAt', A.sessionId) as number[]);
    sqlite.prepare("INSERT INTO sessions(id,source,status,title) VALUES (?,'desktop',?,?)").run(workerId, status, workerId);
    sqlite.prepare("INSERT INTO orca_teams VALUES (?,?,'completed',?,?)").run(workerId, leadId, start!, outside ? end! + 1 : end!);
    sqlite.prepare("INSERT INTO orca_workers VALUES (?,?,?,'done',NULL,?)").run(workerId, workerId, workerId, start!);
  };
  addWorker('verified-worker', A.sessionId, 'archived');
  addWorker('active-worker', A.sessionId, 'active');
  addWorker('later-worker', A.sessionId, 'archived', true);
  addWorker('unrelated-worker', 'lead', 'archived');
  expect(await listBuddyActivities(db, 'new-lead', () => false)).toMatchObject({
    ok: true, activities: expect.arrayContaining([expect.objectContaining({ id: A.id, sessionId: A.sessionId,
      archivedWorkers: [{ sessionId: 'verified-worker', title: 'verified-worker' }] }),
      expect.objectContaining({ id: B.id, sessionId: B.sessionId })]),
  });
});

it('projects only a durable dispatch and leaves a rejection visible without a success receipt', async () => {
  const f = fixture();
  let bound!: () => void;
  const binding = new Promise<void>(resolve => { bound = resolve; });
  let accept!: () => void;
  const accepted = new Promise<void>(resolve => { accept = resolve; });
  const dispatch = f.ports.dispatch;
  f.ports.dispatch = (input, id, message, bind) => dispatch(input, id, message, async sessionId => {
    await bind(sessionId);
    bound();
    await accepted;
  });
  const input = { action: 'dispatch', key: 'dispatch', kind: 'query', title: 'Queued check', message: 'Check' } as const;
  const pending = f.run('lead', input, 'input');
  await binding;
  expect(await listBuddyActivities(db, 'lead', f.ports.pending)).toEqual({ ok: true, activities: [] });
  accept();
  const receipt = await pending;
  const activity = mustRead(receipt);
  expect(receipt).toMatchObject({ dispatchReceipt: 'accepted' });
  expect(await listBuddyActivities(db, 'lead', f.ports.pending)).toMatchObject({
    activities: [{ id: activity.id, sessionId: activity.sessionId, phase: 'working' }],
  });

  f.ports.dispatch = async () => ({ ok: false, errorCode: 'INVALID_ARGS', message: 'Invalid project' });
  const refused = await f.run('lead', { ...input, key: 'rejected', title: 'Rejected work' }, 'input');
  expect(refused).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', activity: { phase: 'failed', sessionId: null } });
  expect(refused).not.toHaveProperty('dispatchReceipt');
  expect(await listBuddyActivities(db, 'lead', f.ports.pending)).toMatchObject({
    activities: expect.arrayContaining([expect.objectContaining({ title: 'Rejected work', phase: 'failed' })]),
  });
});

it('reconciles a lost return from the exact durable input without a second dispatch', async () => {
  const f = fixture();
  const dispatch = f.ports.dispatch;
  f.ports.dispatch = async (...args) => {
    await dispatch(...args);
    return { ok: false, errorCode: 'DELIVERY_UNCONFIRMED', message: 'Dispatch return was interrupted' };
  };
  f.ports.dispatchWasAccepted = async id => f.starts[0] === id;
  const input = { action: 'dispatch', key: 'lost-return', title: 'Recovered receipt', kind: 'query', message: 'Check' } as const;
  const receipt = await f.run('lead', input, 'owner-input');
  expect(receipt).toMatchObject({ ok: false, dispatchReceipt: 'duplicate', activity: { sessionId: f.starts[0] } });
  expect(await f.run('lead', input, 'owner-input')).toEqual(receipt);
  expect(f.starts).toHaveLength(1);
  expect(await listBuddyActivities(db, 'lead', f.ports.pending)).toMatchObject({
    activities: [{ title: input.title, sessionId: f.starts[0], phase: 'working' }],
  });
});

it('links a follow-up decision to its execution device after the outcome was delivered', async () => {
  const f = fixture();
  const activity = mustRead(await f.run('lead', {
    action: 'dispatch', key: 'needs-input', kind: 'query', title: 'Test question', message: 'Ask',
  }, 'owner-input'));
  const review = mustRead(await f.run(activity.sessionId, {
    action: 'report', activity_id: activity.id, expected_revision: activity.revision,
    phase: 'completed', progress: 'Delivered', conclusion: 'PR follow-up is enabled',
  }));
  expect(review.phase).toBe('reviewing');
  const checkpoint = checkpointFor(f, activity.id, review.revision);
  expect(mustRead(await f.run('lead', {
    action: 'publish', activity_id: activity.id, expected_revision: review.revision, conclusion: 'PR follow-up is enabled',
  }, undefined, checkpoint.coordination)).phase).toBe('completed');
  expect(f.closeouts).toEqual([]);

  await noteBuddyActivityInteraction(f.ports, {
    sessionId: activity.sessionId, requestId: 'test-request', pending: () => true, deviceId: 'test-computer',
  });
  expect([...f.chat.values()]).toEqual([
    { sessionId: 'lead', message: 'PR follow-up is enabled' },
    { sessionId: 'lead', message: `[Test question](cindy://session/${activity.sessionId}?device=test-computer)` },
  ]);
});

it('references only the original question in the dispatching buddy chat', async () => {
  const f = fixture();
  const activity = mustRead(await f.run('lead', {
    action: 'dispatch', key: 'native-question', kind: 'project', title: 'Test question', message: 'Ask',
  }, 'owner-input'));
  const publish = vi.fn<Parameters<typeof f.service.run>[2]['publish']>(async () => {});
  const ports = { ...f.ports, publish };
  const input = { sessionId: activity.sessionId, requestId: 'native-request', questionMessageId: 'question-row', pending: () => true };
  await noteBuddyActivityInteraction(ports, input);
  const [target, , , stillNeeded, , , source] = publish.mock.calls[0];
  expect(target).toBe('lead');
  expect(source).toEqual({
    sessionId: activity.sessionId, requestId: 'native-request', messageClientId: 'question-row',
    taskLink: `cindy://session/${activity.sessionId}?device=local`,
  });
  expect(await stillNeeded?.()).toBe(true);

  sqlite.exec(`
    UPDATE bot_profiles SET canonical_session_id = 'new-lead' WHERE id = 'bot';
    UPDATE bot_session_links SET role = 'canonical', archived_at = NULL WHERE session_id = 'new-lead';
  `);
  expect(await stillNeeded?.()).toBe(false);
  await noteBuddyActivityInteraction(ports, input);
  expect(publish.mock.calls[1][6]).toBeUndefined();
  await noteBuddyActivityInteraction(ports, { ...input, pending: () => false });
  await noteBuddyActivityInteraction(ports, { ...input, sessionId: 'other' });
  expect(publish).toHaveBeenCalledTimes(2);
});

it('publishes an official dispatched task question to the buddy main chat without an activity row', async () => {
  sqlite.exec(`INSERT INTO sessions(id,source,status,title,created_by_session)
    VALUES ('official-child','desktop','active','Fix bug', '{"kind":"session","sessionId":"lead","botId":"bot"}')`);
  const f = fixture();
  const publish = vi.fn();
  const ports = { ...f.ports, publish };
  const input = { sessionId: 'official-child', requestId: 'official-request', questionMessageId: 'question-1', pending: () => true };
  await noteBuddyActivityInteraction(ports, input);
  await noteBuddyActivityInteraction(ports, input);
  const [target, clientId, message, stillNeeded, , , source] = publish.mock.calls[0];
  expect(target).toBe('lead');
  expect(message).toContain('[Fix bug]');
  expect(source).toEqual({
    sessionId: 'official-child', requestId: 'official-request',
    messageClientId: 'question-1', taskLink: 'cindy://session/official-child?device=local',
  });
  expect(publish.mock.calls[1][1]).toBe(clientId);
  expect(await stillNeeded()).toBe(true);
});

it('records a moved checkpoint against its own activity without sending to either conversation', async () => {
  const f = fixture();
  const dispatch = { action: 'dispatch', key: 'move', kind: 'project', title: 'Validate', message: 'Run the check' } as const;
  const a = mustRead(await f.run('lead', dispatch, 'owner-input'));
  const verifying = mustRead(await f.run(a.sessionId, {
    action: 'report', activity_id: a.id, expected_revision: a.revision, phase: 'verifying', progress: 'Checking',
  }));
  const reviewing = mustRead(await f.run(a.sessionId, {
    action: 'report', activity_id: a.id, expected_revision: verifying.revision, phase: 'completed',
    progress: 'Checked', conclusion: 'Candidate', evidence: 'Existing check evidence',
  }));
  const clientId = `buddy-activity:checkpoint:${a.id}:${reviewing.revision}`;
  const coordination = f.input.get(clientId)?.coordination;
  expect(coordination).toBeDefined();
  sqlite.exec(`
    UPDATE bot_profiles SET canonical_session_id = 'new-lead' WHERE id = 'bot';
    UPDATE bot_session_links SET role = 'history', archived_at = 1 WHERE session_id = 'lead';
    UPDATE bot_session_links SET role = 'canonical', archived_at = NULL WHERE session_id = 'new-lead';
  `);
  await expect(f.service.blockCheckpointDispatch('lead', clientId, { ...coordination!, senderSessionId: 'other' }, f.ports))
    .resolves.toBe(false);
  await expect(f.service.blockCheckpointDispatch('lead', clientId, coordination!, f.ports)).resolves.toBe(true);
  await expect(f.service.blockCheckpointDispatch('lead', clientId, coordination!, f.ports)).resolves.toBe(true);
  expect(mustRead(await f.run('new-lead', { action: 'read', activity_id: a.id }))).toMatchObject({
    phase: 'failed', progress: 'bots.activity.checkpointRecipientChanged', evidence: 'Existing check evidence',
  });
  const publish = { action: 'publish', activity_id: a.id, expected_revision: reviewing.revision, conclusion: 'Candidate' } as const;
  await expect(f.run('lead', publish, undefined, coordination)).resolves.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  await expect(f.run('new-lead', publish, undefined, coordination)).resolves.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
  expect(f.chat.size).toBe(0);
  expect(f.input.size).toBe(1);
});

it('authorizes the already queued successor of an in-flight Agent Bot execution', async () => {
  const f = fixture();
  const ports = { ...f.ports, sendDuplexContinuation: vi.fn(async ({ childSessionId }: { childSessionId: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId })) };
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', key: 'work', title: 'Work', message: 'Do A' }, ports));
  const first = 'buddy-activity:dispatch:' + activity.id;
  const next = `buddy-activity:continue:${activity.id}:${activity.revision}`;
  expect(await isQueuedAgentBotSupplement(db, activity.sessionId, 'lead', first, next)).toBe(false);
  expect(await f.service.appendDuplexGoals({ id: activity.id, parentSessionId: 'lead', childSessionId: activity.sessionId,
    rootId: 'A', inputIds: ['B'] }, 'Do B', ports)).toBe(true);
  expect(await isQueuedAgentBotSupplement(db, activity.sessionId, 'lead', first, next)).toBe(true);
  expect(await isQueuedAgentBotSupplement(db, activity.sessionId, 'other', first, next)).toBe(false);
  expect(await isQueuedAgentBotSupplement(db, activity.sessionId, 'lead', next, first)).toBe(false);
  expect(await isQueuedAgentBotSupplement(db, activity.sessionId, 'lead', first, first)).toBe(false);
});

it('supervises the newest complete Agent Bot goal in isolation, including after service recreation', async () => {
  const f = fixture();
  const sends = new Map<string, string>();
  const attachments = [{ id: 'report', name: 'report.pdf', category: 'pdf' as const,
    ext: '.pdf', path: '/fixture/report.pdf', size: 22, mimeType: 'application/pdf' }];
  const sentAttachments = vi.fn();
  const sentSources = vi.fn();
  const publish = vi.fn(f.ports.publish);
  const ports = {
    ...f.ports,
    publish,
    sendDuplexContinuation: async ({ childSessionId, clientId, message, files, sourceClientId }: {
      childSessionId: string; clientId: string; message: string; files?: AgentInputSerializedFile[]; sourceClientId?: string;
    }) => {
      sentAttachments(files);
      sentSources(sourceClientId);
      expect(sends.has(clientId)).toBe(false);
      sends.set(clientId, message);
      return { ok: true as const, targetSessionId: childSessionId };
    },
  };
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'one', title: 'Goal', message: 'Do A' }, ports));
  const assignment = `buddy-activity:dispatch:${initial.id}`;
  const report = async (inputId: string) => {
    const revision = mustRead(await f.service.run({ sessionId: initial.sessionId }, { action: 'read' }, ports)).revision;
    const verifying = mustRead(await f.service.run({ sessionId: initial.sessionId, inputId }, {
      action: 'report', activity_id: initial.id, expected_revision: revision, phase: 'verifying', progress: 'Checking',
    }, ports));
    const reported = mustRead(await f.service.run({ sessionId: initial.sessionId, inputId }, {
      action: 'report', activity_id: initial.id, expected_revision: verifying.revision,
      phase: 'completed', progress: 'Passed', conclusion: 'Done', evidence: 'Check output',
    }, ports));
    expect(f.input.has(BUDDY_ACTIVITY_CHECKPOINT_PREFIX + initial.id + ':' + reported.revision)).toBe(false);
    await f.service.onTerminal({ sessionId: initial.sessionId, inputId, senderSessionId: 'lead',
      outcome: 'completed', blocked: () => false }, ports);
    return reported;
  };
  const first = await report(assignment);
  const stale = checkpointFor(f, initial.id, first.revision);
  expect(stale.sessionId).toBe('lane-A');
  expect(await readBuddyActivityCheckpoint(db, 'lane-A', stale.clientId, stale.coordination)).toBe('ready');
  expect(await f.service.run({ sessionId: 'lead', requestId: 'other-user-turn' }, {
    action: 'publish', activity_id: initial.id, expected_revision: first.revision, conclusion: 'Wrong caller',
  }, ports)).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(f.chat.size).toBe(0);
  expect(await f.service.appendDuplexGoals({
    id: initial.id, parentSessionId: 'lead', childSessionId: initial.sessionId, rootId: 'A', inputIds: ['B', 'C'], sourceClientId: 'C',
  }, 'Also check B and C', ports, attachments)).toBe(true);
  expect(sentAttachments).toHaveBeenCalledExactlyOnceWith(attachments);
  expect(sentSources).toHaveBeenCalledExactlyOnceWith('C');
  const queuedAssignment = [...sends.keys()][0]!;
  expect(await isAgentBotExecutionAssignment(db, initial.sessionId, queuedAssignment)).toBe(true);
  expect(await isAgentBotExecutionAssignment(db, initial.sessionId, 'buddy-activity:continue:foreign:1')).toBe(false);
  expect(await reviewResult(f.service, f, 'A', initial.id, first.revision, 'Obsolete', ports)).toMatchObject({ ok: false });
  expect(await readBuddyActivityCheckpoint(db, 'lane-A', stale.clientId, stale.coordination)).toBe('covered');
  expect(sends.size).toBe(1);
  const next = [...sends.keys()][0]!;
  const second = await report(next);
  const restart = createBuddyActivityService();
  await restart.recoverDelivery(ports, () => { throw new Error('Unexpected recovery failure'); });
  expect(checkpointFor(f, initial.id, second.revision).sessionId).toBe('lane-A');
  expect(await reviewResult(restart, f, 'A', initial.id, second.revision, 'A, B, and C verified', ports)).toMatchObject({ ok: true });
  expect(await reviewResult(restart, f, 'A', initial.id, second.revision, 'Duplicate', ports)).toMatchObject({ ok: false });
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead', message: 'A, B, and C verified' }]);
  expect(publish).toHaveBeenCalledExactlyOnceWith('lead', `buddy-activity:result:${initial.id}`,
    'A, B, and C verified', expect.any(Function), 'A', { rootId: 'A', inputIds: ['A', 'B', 'C'] });

  expect(await restart.appendDuplexGoals({
    id: initial.id,
    parentSessionId: 'lead',
    childSessionId: initial.sessionId,
    rootId: 'A',
    inputIds: ['D'],
  }, 'Post-delivery fix D', ports)).toBe(true);
  const thirdKey = [...sends.keys()].find(key => key !== next)!;
  const third = await report(thirdKey);
  expect(await reviewResult(restart, f, 'A', initial.id, third.revision, 'D verified', ports)).toMatchObject({ ok: true });
  expect(publish).toHaveBeenLastCalledWith('lead', `buddy-activity:result:${initial.id}:1`,
    'D verified', expect.any(Function), 'D', { rootId: 'A', inputIds: ['D'] });
});

it('accepts a recovered result only for the interrupted assignment and settles it from the recovered turn', async () => {
  const f = fixture();
  const ports = { ...f.ports, readInputReceipt: async (_session: string, inputId: string) =>
    f.input.has(inputId) ? 'accepted' : undefined };
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', key: 'recover', title: 'Goal', message: 'Read A' }, ports));
  const inputId = 'buddy-activity:dispatch:' + initial.id;
  const terminal = { sessionId: initial.sessionId, inputId, senderSessionId: 'lead', blocked: () => false };
  await f.service.onTerminal({ ...terminal, outcome: 'failed' }, ports);
  const oldCheckpoint = checkpointFor(f, initial.id);
  await f.service.onTerminal({ sessionId: oldCheckpoint.sessionId, inputId: oldCheckpoint.clientId,
    coordination: oldCheckpoint.coordination, outcome: 'completed', blocked: () => false }, ports);

  const restarted = createBuddyActivityService();
  const execution = { sessionId: initial.sessionId, inputId, activeInputId: 'resumed-native-input' };
  const read = { action: 'read', activity_id: initial.id } as const;
  const failed = mustRead(await restarted.run(execution, read, ports));
  expect(failed.phase).toBe('failed');
  expect(await restarted.readInterruptedAssignment(initial.sessionId, ports)).toBe(inputId);
  const verifying = { action: 'report', activity_id: initial.id, expected_revision: failed.revision,
    phase: 'verifying', progress: 'Check existing evidence' } as const;
  await expect(restarted.run({ ...execution, inputId: 'ordinary-input' }, verifying, ports))
    .resolves.toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  await expect(restarted.run({ ...execution, sessionId: 'other' }, verifying, ports)).resolves.toMatchObject({ ok: false });
  await expect(restarted.run(execution, verifying, { ...ports, resolveDuplexLane: async () => undefined }))
    .resolves.toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  await expect(restarted.run(execution, { ...verifying, expected_revision: failed.revision - 1 }, ports))
    .resolves.toMatchObject({ ok: false, errorCode: 'STALE_ACTIVITY' });

  const checking = mustRead(await restarted.run(execution, verifying, ports));
  const completed = { ...verifying, expected_revision: checking.revision, phase: 'completed',
    progress: 'Verified', conclusion: 'Existing result', evidence: 'Passing check' } as const;
  await expect(restarted.run({ sessionId: execution.sessionId, inputId }, completed, ports))
    .resolves.toMatchObject({ ok: false });
  const report = mustRead(await restarted.run(execution, completed, ports));
  expect(mustRead(await restarted.run(execution, completed, ports)).revision).toBe(report.revision);
  const checkpointId = BUDDY_ACTIVITY_CHECKPOINT_PREFIX + initial.id + ':' + report.revision;
  await restarted.onTerminal({ ...terminal, outcome: 'failed' }, ports);
  expect(f.input.has(checkpointId)).toBe(false);
  await restarted.onTerminal({ ...terminal, activeInputId: execution.activeInputId, senderSessionId: undefined, outcome: 'completed' }, ports);
  expect(checkpointFor(f, initial.id, report.revision).sessionId).toBe('lane-A');

  await expect(reviewResult(restarted, f, 'A', initial.id, report.revision, 'Existing result', ports)).resolves.toMatchObject({ ok: true });
  await expect(reviewResult(restarted, f, 'A', initial.id, report.revision, 'Existing result', ports)).resolves.toMatchObject({ ok: true });
  expect(await restarted.readInterruptedAssignment(initial.sessionId, ports)).toBeUndefined();
  expect([...f.chat.entries()].filter(([id]) => id.startsWith('buddy-activity:result:')))
    .toEqual([['buddy-activity:result:' + initial.id, { sessionId: 'lead', message: 'Existing result' }]]);
});

it('accepts the original assignment after an idle-timeout resume and delivers its latest receipt', async () => {
  const f = fixture();
  const ports = { ...f.ports, readInputReceipt: async (_session: string, inputId: string) =>
    f.input.has(inputId) ? 'accepted' : undefined };
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', key: 'idle-resume', title: 'Goal', message: 'Read A' }, ports));
  const inputId = `buddy-activity:dispatch:${initial.id}`;
  await f.service.onTerminal({
    sessionId: initial.sessionId, inputId, activeInputId: inputId, senderSessionId: 'lead',
    outcome: 'interrupted', idleTimeout: true, blocked: () => false,
  }, ports);
  const interrupted = mustRead(await f.service.run({ sessionId: initial.sessionId }, { action: 'read' }, ports));
  expect(interrupted).toMatchObject({ phase: 'reviewing' });

  const execution = { sessionId: initial.sessionId, inputId, activeInputId: inputId, turnInputIds: [inputId] };
  const verifying = mustRead(await f.service.run(execution, {
    action: 'report', activity_id: initial.id, expected_revision: interrupted.revision,
    phase: 'verifying', progress: 'Checking the resumed result',
  }, ports));
  const completed = mustRead(await f.service.run(execution, {
    action: 'report', activity_id: initial.id, expected_revision: verifying.revision,
    phase: 'completed', progress: 'Verified', conclusion: 'Resumed result', evidence: 'Passing check',
  }, ports));
  await f.service.onTerminal({ ...execution, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  await expect(reviewResult(f.service, f, 'A', initial.id, completed.revision, 'Resumed result', ports))
    .resolves.toMatchObject({ ok: true });
  expect([...f.chat.entries()]).toEqual([
    ['buddy-activity:result:' + initial.id, { sessionId: 'lead', message: 'Resumed result' }],
  ]);
});

it('keeps the async question current until its exact answer continues and delivers the original activity', async () => {
  const f = fixture();
  let pending = true;
  const ports = { ...f.ports, pending: () => pending };
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'decision', title: 'Goal', message: 'Do A' }, ports));
  const { sessionId, id: activity_id } = initial;
  const inputId = 'buddy-activity:dispatch:' + activity_id;
  const terminal = { sessionId, inputId, senderSessionId: 'lead', outcome: 'completed' as const, blocked: () => false };
  const read = { action: 'read', activity_id } as const;
  const status = async () => mustRead(await f.service.run({ sessionId }, read, ports));
  await noteBuddyActivityInteraction(ports, { sessionId, requestId: 'approval', questionMessageId: 'native-card', pending: () => pending });
  await f.service.onTerminal(terminal, ports);
  expect(await status()).toMatchObject({ phase: 'waiting', progress: null, revision: initial.revision });
  expect([...f.chat.keys()]).toEqual([expect.stringMatching(/^buddy-activity:decision:/)]);
  const enqueue = vi.fn();
  const answer = { clientId: 'question-reply:answered:approval:digest', enqueue };
  const decision = { sessionId, assignmentId: inputId, sourceInputId: inputId, current: () => pending, answer };
  await expect(f.service.resolveDuplexDecision({ ...decision, current: () => false }, ports)).resolves.toBe('stale');
  await expect(f.service.resolveDuplexDecision({ ...decision, assignmentId: 'other-assignment' }, ports)).resolves.toBe('stale');
  expect(enqueue).not.toHaveBeenCalled();
  await expect(f.service.resolveDuplexDecision(decision, ports)).resolves.toBe('handled');
  await expect(f.service.resolveDuplexDecision(decision, ports)).resolves.toBe('handled');
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(inputId);
  pending = false;
  await f.service.onTerminal(terminal, ports);
  const queued = await status();
  expect(queued).toMatchObject({ phase: 'working', progress: 'bots.activity.phase.queued' });
  await f.service.settleDuplexDecisionDispatch(sessionId, answer.clientId, 'started', ports);
  expect(await status()).toMatchObject({ phase: 'working', progress: 'bots.activity.phase.working' });

  const execution = { sessionId, inputId, activeInputId: answer.clientId };
  const verifying = { action: 'report', activity_id, expected_revision: queued.revision,
    phase: 'verifying', progress: 'Checking existing evidence' } as const;
  await expect(f.service.run({ ...execution, activeInputId: 'question-reply:answered:old:digest' }, verifying, ports))
    .resolves.toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  await expect(f.service.run({ sessionId, inputId }, verifying, ports)).resolves.toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  const checked = mustRead(await f.service.run(execution, verifying, ports));
  const completed = { ...verifying, phase: 'completed', expected_revision: checked.revision,
    progress: 'Verified', conclusion: 'Done', evidence: 'Passing check' } as const;
  const report = mustRead(await f.service.run(execution, completed, ports));
  await f.service.onTerminal({ ...terminal, outcome: 'failed' }, ports);
  expect(f.input.has(BUDDY_ACTIVITY_CHECKPOINT_PREFIX + activity_id + ':' + report.revision)).toBe(false);
  await f.service.onTerminal({ ...terminal, activeInputId: answer.clientId, senderSessionId: undefined }, ports);
  await expect(reviewResult(f.service, f, 'A', activity_id, report.revision, 'Verified result', ports)).resolves.toMatchObject({ ok: true });
  await expect(reviewResult(f.service, f, 'A', activity_id, report.revision, 'Verified result', ports)).resolves.toMatchObject({ ok: true });
  expect(await status()).toMatchObject({ phase: 'completed', publicationReceipt: { state: 'delivered' } });
  expect([...f.chat.keys()].filter(id => id.startsWith('buddy-activity:result:'))).toEqual(['buddy-activity:result:' + activity_id]);
});

it.each(['dismissed', 'cancelled', 'failed'] as const)('presents a %s async decision or execution with its actual outcome', async (state) => {
  const f = fixture();
  let pending = true;
  const ports = { ...f.ports, pending: () => pending, getHeldTerminalReleaseGuard: async () => () => true };
  const { sessionId, id: activity_id } = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A',
    parallelReplyToClientId: 'A', duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'decision', title: 'Goal', message: 'Do A' }, ports));
  const inputId = 'buddy-activity:dispatch:' + activity_id;
  const terminal = { sessionId, inputId, senderSessionId: 'lead', blocked: () => false };
  if (state === 'dismissed') {
    await f.service.onTerminal({ ...terminal, outcome: 'completed' }, ports);
    await f.service.resolveDuplexDecision({ sessionId, assignmentId: inputId, sourceInputId: inputId, current: () => true }, ports);
    pending = false;
    await f.service.releaseHeldTerminal(sessionId, ports);
  } else {
    const answer = { clientId: 'question-reply:answered:approval:digest', enqueue: vi.fn() };
    await f.service.resolveDuplexDecision({ sessionId, assignmentId: inputId, sourceInputId: inputId, current: () => pending, answer }, ports);
    pending = false;
    if (state === 'cancelled') await f.service.settleDuplexDecisionDispatch(sessionId, answer.clientId, state, ports);
    else await f.service.onTerminal({ ...terminal, outcome: state, activeInputId: answer.clientId }, ports);
  }
  const checkpoint = checkpointFor(f, activity_id);
  const progress = 'bots.activity.executionOutcome.' + (state === 'dismissed' ? 'cancelled' : state);
  await expect(reviewResult(f.service, f, 'A', activity_id, checkpoint.coordination.runSequence, 'False success', ports))
    .resolves.toMatchObject({ ok: false });
  await f.service.onTerminal({ sessionId: checkpoint.sessionId, inputId: checkpoint.clientId, coordination: checkpoint.coordination,
    outcome: 'completed', blocked: () => false }, ports);
  const read = { action: 'read', activity_id } as const;
  expect(mustRead(await f.service.run({ sessionId }, read, ports))).toMatchObject({ phase: 'failed', progress });
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead', message: expect.stringContaining(progress) }]);
});

it('only binds a native activity question to its exact original owner input', async () => {
  const f = fixture();
  const lane = await f.ports.resolveDuplexLane!('lead', 'A');
  const add = (id: string, session: string, role: string, content: object, meta: object) => sqlite.prepare(`INSERT INTO messages
    (id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,10)`)
    .run(id, session, id, role, JSON.stringify(content), JSON.stringify(meta));
  add('follow-up', 'lead', 'user', {}, { buddyParallel: { surface: 'agent-duplex', rootId: 'A', state: 'completed' } });
  add('question', lane!, 'ask_user', { requestId: 'native-question' }, { replyToClientId: 'agent-bot-activity-input:follow-up' });
  add('ordinary-question', 'other', 'ask_user', { requestId: 'native-question' }, { replyToClientId: 'agent-bot-activity-input:follow-up' });
  const owner = { db, assertCurrent() {} };
  await expect(readAgentBotActivityQuestionSource(owner, lane!, 'question', 'native-question')).resolves.toMatchObject({
    rootSessionId: 'lead', rootClientId: 'A', botId: 'bot', ownerInputId: 'follow-up',
    assignmentId: 'agent-bot-activity-input:follow-up',
  });
  await expect(readAgentBotActivityQuestionSource(owner, lane!, 'question', 'different-native-question')).resolves.toBeUndefined();
  await expect(readAgentBotActivityQuestionSource(owner, 'other', 'ordinary-question', 'native-question')).resolves.toBeUndefined();
  sqlite.prepare("UPDATE messages SET agent_meta=json_set(agent_meta, '$.buddyParallel.rootId', 'B') WHERE id='follow-up'").run();
  await expect(readAgentBotActivityQuestionSource(owner, lane!, 'question', 'native-question')).resolves.toBeUndefined();
});

it.each(['checkpoint', 'session'])('binds %s questions and follow-ups to the issuing activity even with another active lane', async channel => {
  const f = fixture();
  const owner = { db, assertCurrent() {} };
  const sendDuplexContinuation = vi.fn(async ({ childSessionId }: { childSessionId: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, sendDuplexContinuation };
  const add = (id: string, session: string, role: string, content: object, meta: object) => sqlite.prepare(`INSERT INTO messages
    (id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,10)`)
    .run(id, session, id, role, JSON.stringify(content), JSON.stringify(meta));
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A', 'supplement'] } },
  { action: 'dispatch', kind: 'project', key: 'question', title: 'Goal', message: 'Investigate' }, ports));
  await f.service.onTerminal({ sessionId: initial.sessionId, inputId: 'buddy-activity:dispatch:' + initial.id,
    senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  const checkpoint = checkpointFor(f, initial.id);
  const lane = checkpoint.sessionId;
  const other = (await f.ports.resolveDuplexLane!('lead', 'B'))!;
  add('supplement', 'lead', 'user', {}, { buddyParallel: { surface: 'agent-duplex', rootId: 'A', state: 'running' } });
  const source = channel === 'checkpoint' ? checkpoint.clientId : 'ordinary-report';
  const meta = channel === 'checkpoint' ? { botTaskCoordinationInput: checkpoint.coordination }
    : { origin: { kind: 'session', senderSessionId: initial.sessionId } };
  add(source, lane, 'user', {}, meta);
  add('q', lane, 'ask_user', { requestId: 'ask' }, { replyToClientId: source });
  add('sibling', other, 'ask_user', { requestId: 'ask' }, { replyToClientId: source });
  if (channel === 'session') {
    sqlite.prepare("INSERT INTO messages (id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('copy',?,?,'user','{}',?,10)")
      .run(other, source, JSON.stringify(meta));
    add('unbound', lane, 'user', {}, { origin: { kind: 'session', senderSessionId: 'unrelated' } });
    add('unbound-q', lane, 'ask_user', { requestId: 'unbound-ask' }, { replyToClientId: 'unbound' });
    await expect(readAgentBotActivityQuestionSource(owner, lane, 'unbound-q', 'unbound-ask')).resolves.toBeUndefined();
  }
  const read = () => readAgentBotActivityQuestionSource(owner, lane, 'q', 'ask');
  const expected = { rootSessionId: 'lead', rootClientId: 'A', ownerInputId: 'supplement', executionId: initial.sessionId,
    assignmentId: 'agent-bot-activity-input:supplement' };
  await expect(read()).resolves.toMatchObject(expected);
  await expect(readAgentBotActivityQuestionSource(owner, other, 'sibling', 'ask')).resolves.toBeUndefined();
  add('publication', 'lead', 'assistant', {}, { replyToClientId: 'supplement',
    buddyParallel: { surface: 'agent-duplex', rootId: 'A', state: 'completed' },
    buddyActivityQuestionSource: { sessionId: lane, requestId: 'ask', messageClientId: 'q' } });
  const answerId = 'question-reply:answered:ask:digest';
  add('again', lane, 'ask_user', { requestId: 'ask-again' }, { replyToClientId: answerId });
  await expect(readAgentBotActivityQuestionSource(owner, lane, 'again', 'ask-again')).resolves.toMatchObject(expected);
  const resume = () => f.service.appendDuplexGoals({ id: initial.id, parentSessionId: 'lead',
    childSessionId: initial.sessionId, rootId: 'A', inputIds: [], coordinationKey: answerId }, 'Chosen answer', ports);
  expect(await resume()).toBe(true);
  expect(await resume()).toBe(true);
  expect(sendDuplexContinuation).toHaveBeenCalledTimes(1);
  if (channel === 'session') return;
  await expect(read()).resolves.toBeUndefined();
  await expect(readAgentBotActivityQuestionSource(owner, lane, undefined, 'ask-again')).resolves.toBeUndefined();
});

it.each(['signal', 'coordination', 'collaboration', 'closeout', 'review', 'evidence'])(
  'keeps a native %s question on its own activity root', async kind => {
    const f = fixture();
    const lane = (await f.ports.resolveDuplexLane!('lead', 'A'))!;
    await f.ports.resolveDuplexLane!('lead', 'B');
    sqlite.prepare(`INSERT INTO messages (id,session_id,client_id,role,content,agent_meta,created_at)
      VALUES ('q',?,'q','ask_user','{"requestId":"ask"}',?,10)`)
      .run(lane, JSON.stringify({ replyToClientId: 'agent-bot-activity-' + kind + ':event' }));
    await expect(readAgentBotActivityQuestionSource({ db, assertCurrent() {} }, lane, 'q', 'ask')).resolves.toMatchObject({
      rootSessionId: 'lead', rootClientId: 'A', ownerInputId: 'A', assignmentId: 'agent-bot-activity-input:A',
    });
  },
);

it.each(['continue', 'settle'] as const)('defers an older checkpoint while a same-activity owner input can %s', async action => {
  const f = fixture();
  const sendDuplexContinuation = vi.fn(async ({ childSessionId }: { childSessionId: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, sendDuplexContinuation };
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'partial', title: 'Original goal', message: 'Check the sample' }, ports));
  await f.service.onTerminal({ sessionId: initial.sessionId, inputId: `buddy-activity:dispatch:${initial.id}`,
    senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  const checkpoint = checkpointFor(f, initial.id);
  const add = (id: string, rootId: string, receipt?: object) => sqlite.prepare(`INSERT INTO messages
    (id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,'lead',?,'user','{}',?,2)`)
    .run(id, id, JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId, state: 'running', receipt,
      targets: [{ rootId, state: 'running' }] } }));
  add('sibling', 'B');
  add('automated-receipt', 'A', { rootId: 'B' });
  add('owner-supplement', 'A');
  await f.service.onTerminal({ sessionId: checkpoint.sessionId, inputId: checkpoint.clientId,
    senderSessionId: initial.sessionId, coordination: checkpoint.coordination, outcome: 'completed', blocked: () => false }, ports);
  const read = { action: 'read', activity_id: initial.id } as const;
  await expect(f.service.run({ sessionId: initial.sessionId }, read, ports))
    .resolves.toMatchObject({ activity: { revision: checkpoint.coordination.runSequence, phase: 'reviewing' } });
  expect(f.chat.size).toBe(0);
  const restarted = createBuddyActivityService();
  const onError = vi.fn();
  await restarted.recoverDelivery(ports, onError);
  expect(onError).not.toHaveBeenCalled();
  expect(f.chat.size).toBe(0);
  if (action === 'continue') {
    await expect(restarted.appendDuplexGoals({ id: initial.id, parentSessionId: 'lead', childSessionId: initial.sessionId,
      rootId: 'A', inputIds: ['owner-supplement'] }, 'Use both requirements', ports)).resolves.toBe(true);
  }
  sqlite.prepare("UPDATE messages SET agent_meta=json_set(agent_meta, '$.buddyParallel.targets[0].state', 'completed') WHERE id='owner-supplement'").run();
  await restarted.reconcileDeferredCheckpoints('lead', 'B', ports);
  expect(f.chat.size).toBe(0);
  await restarted.reconcileDeferredCheckpoints('lead', 'A', ports);
  await restarted.reconcileDeferredCheckpoints('lead', 'A', ports);
  if (action === 'continue') {
    expect(sendDuplexContinuation).toHaveBeenCalledOnce();
    expect(f.chat.size).toBe(0);
    await expect(restarted.run({ sessionId: initial.sessionId }, read, ports)).resolves.toMatchObject({ activity: { phase: 'retrying' } });
  } else {
    expect(sendDuplexContinuation).not.toHaveBeenCalled();
    expect([...f.chat.keys()]).toEqual([`buddy-parallel-progress:${initial.id}:${checkpoint.coordination.runSequence}`]);
    await expect(restarted.run({ sessionId: initial.sessionId }, read, ports)).resolves.toMatchObject({ activity: { phase: 'failed' } });
  }
});

it('keeps an already reported execution in review without appending to the published progress', async () => {
  const f = fixture();
  const ports = { ...f.ports, hasDuplexAttention: async () => false };
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'review', title: 'Main chat scroll', message: 'Verify after restart' }, ports));
  const { id, sessionId } = activity;
  const inputId = 'buddy-activity:dispatch:' + id;
  const report = mustRead(await f.service.run({ sessionId, inputId }, {
    action: 'report', activity_id: id, expected_revision: activity.revision, phase: 'completed',
    progress: 'Implementation verified; deployment check pending', conclusion: 'Local checks passed',
    evidence: 'Original execution completed 202 local checks.',
  }, ports));
  await f.service.onTerminal({ sessionId, inputId, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  const checkpoint = checkpointFor(f, id, report.revision);
  await ports.publish('lead', 'visible-progress', 'Local checks passed. Deployment check follows the coordinated restart.');
  const terminal = { sessionId: checkpoint.sessionId, inputId: checkpoint.clientId,
    coordination: checkpoint.coordination, outcome: 'completed' as const, blocked: () => false };
  await f.service.onTerminal(terminal, ports);
  await f.service.onTerminal(terminal, ports);
  const onError = vi.fn();
  const restarted = createBuddyActivityService();
  await restarted.recoverDelivery(ports, onError);
  expect(onError).not.toHaveBeenCalled();
  expect([...f.chat.keys()]).toEqual(['visible-progress']);
  await expect(restarted.run({ sessionId }, { action: 'read', activity_id: id }, ports)).resolves.toMatchObject({
    activity: { phase: 'reviewing', progress: 'Implementation verified; deployment check pending', conclusion: 'Local checks passed' },
  });
});

it.each(['account', 'quota'] as const)('reports a current %s blocker after silent queue startup', async cause => {
  const f = fixture();
  const publish = vi.fn(f.ports.publish);
  const ports = { ...f.ports, publish, readInputReceipt: async () => 'pending' as const };
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'queue', title: 'Queued work', message: 'Run the check' }, ports));
  const inputId = 'buddy-activity:dispatch:' + activity.id;
  await f.service.notifyDuplexStartBlocked(activity.sessionId, inputId, 'startup', ports);
  await f.service.notifyDuplexStartBlocked(activity.sessionId, 'stale-input', cause, ports);
  expect(publish).not.toHaveBeenCalled();
  await f.service.notifyDuplexStartBlocked(activity.sessionId, inputId, cause, ports);
  expect(publish).toHaveBeenCalledExactlyOnceWith('lead', agentBotPublicationId('A', inputId, 'queue-blocked'),
    expect.stringContaining(cause === 'account' ? 'chat.subscriptionAccountError.legacy' : 'chat.subscriptionAccountError.limited'),
    expect.any(Function), 'A', { rootId: 'A', inputIds: ['A'], messageKind: 'attention' });
});

it('keeps an exact Worker batch waiting across a yield and resumes the original activity once', async () => {
  const f = fixture();
  const w1 = { sessionId: 'gpt-worker', workerId: 'gpt', inputId: 'gpt-review' };
  const w2 = { sessionId: 'gemini-worker', workerId: 'gemini', inputId: 'gemini-review' };
  const sendDuplexContinuation = vi.fn(async ({ childSessionId }: { childSessionId: string; clientId: string; message: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, sendDuplexContinuation, readWorkerAssignments: async () => [w1, w2] };
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'review', title: 'Review', message: 'Review A' }, ports));
  const { sessionId, id: activity_id } = initial;
  const inputId = 'buddy-activity:dispatch:' + activity_id;
  const registered = { action: 'wait_for_workers', activity_id, expected_revision: initial.revision,
    worker_ids: ['gpt', 'gemini'], progress: 'Waiting for independent reviews' } as const;
  const registration = { ...registered, worker_ids: [...registered.worker_ids] };
  const caller = { sessionId, inputId, activeInputId: inputId };
  await expect(f.service.run({ ...caller, inputId: 'ordinary-reply' }, registration, ports))
    .resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  const waiting = mustRead(await f.service.run(caller, registration, ports));
  await expect(f.service.run(caller, { ...registration, worker_ids: ['gemini', 'gpt'] }, ports))
    .resolves.toMatchObject({ activity: { revision: waiting.revision, waitingForWorkers: true } });
  const leadSessionId = sessionId;
  await expect(f.service.recordWorkerOutcome({ ...w1, inputId: 'older-review', leadSessionId, outcome: 'completed' }, ports))
    .resolves.toBe(false);
  await expect(f.service.recordWorkerOutcome({ ...w1, leadSessionId, outcome: 'completed' }, ports)).resolves.toBe(true);
  expect(sendDuplexContinuation).not.toHaveBeenCalled();
  const terminal = { sessionId, inputId, senderSessionId: 'lead', outcome: 'completed' as const, blocked: () => false };
  await f.service.onTerminal(terminal, ports);
  const read = { action: 'read', activity_id } as const;
  expect(await f.service.run({ sessionId }, read, ports)).toMatchObject({ activity: { waitingForWorkers: true,
    phase: 'working', progress: 'Waiting for independent reviews', revision: waiting.revision } });
  const verifying = { action: 'report', activity_id, expected_revision: waiting.revision, phase: 'verifying', progress: 'Checking results' } as const;
  await expect(f.service.run(caller, verifying, ports)).resolves.toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  await expect(f.service.run({ ...caller, inputId: 'message-from-normal-task' }, verifying, ports))
    .resolves.toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  expect(f.chat.size).toBe(0);

  const recovered = createBuddyActivityService();
  const outcome = { ...w2, leadSessionId, outcome: 'failed' as const };
  await expect(recovered.recordWorkerOutcome({ ...outcome, sessionId: 'another-worker' }, ports)).resolves.toBe(false);
  await expect(recovered.recordWorkerOutcome(outcome, ports)).resolves.toBe(true);
  await recovered.recordWorkerOutcome(outcome, ports);
  await recovered.onTerminal(terminal, ports);
  expect(sendDuplexContinuation).toHaveBeenCalledOnce();
  const resumed = sendDuplexContinuation.mock.calls[0]![0];
  expect(resumed.childSessionId).toBe(sessionId);
  expect(resumed.message).toContain('"workerId":"gemini","sessionId":"gemini-worker","outcome":"failed"');
  const current = mustRead(await recovered.run({ sessionId }, read, ports));
  const currentCaller = { sessionId, inputId: resumed.clientId, activeInputId: resumed.clientId };
  const checked = mustRead(await recovered.run(currentCaller, { ...verifying, expected_revision: current.revision }, ports));
  const reported = mustRead(await recovered.run(currentCaller, { ...verifying, expected_revision: checked.revision, phase: 'completed',
    conclusion: 'Review requires changes', evidence: 'Read the review evidence and confirmed the finding' }, ports));
  await recovered.onTerminal({ ...terminal, inputId: resumed.clientId }, ports);
  await expect(reviewResult(recovered, f, 'A', activity_id, reported.revision, 'Review requires changes', ports))
    .resolves.toMatchObject({ ok: true });
  await expect(reviewResult(recovered, f, 'A', activity_id, reported.revision, 'Review requires changes', ports))
    .resolves.toMatchObject({ ok: true });
  expect([...f.chat.entries()]).toEqual([['buddy-activity:result:' + activity_id, { sessionId: 'lead', message: 'Review requires changes' }]]);
});

it('reconciles both registered Worker receipts when only their persisted terminals survive', async () => {
  const f = fixture();
  const workers = [
    { workerId: 'astra', sessionId: 'astra-session', inputId: 'astra-issued-input' },
    { workerId: 'neon', sessionId: 'neon-session', inputId: 'neon-issued-input' },
  ];
  const known = new Set<string>();
  const readPersistedWorkerTerminal = vi.fn(async (sessionId: string, inputId: string) =>
    known.has(inputId) && workers.some(worker => worker.sessionId === sessionId && worker.inputId === inputId) ? 'completed' as const : undefined);
  const sendDuplexContinuation = vi.fn(async ({ childSessionId }: { childSessionId: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, readWorkerAssignments: async () => workers, readPersistedWorkerTerminal, sendDuplexContinuation };
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'review', title: 'Review', message: 'Review A' }, ports));
  const { sessionId, id: activity_id } = initial;
  const inputId = 'buddy-activity:dispatch:' + activity_id;
  const lead = { sessionId, inputId, activeInputId: inputId };
  await f.service.run(lead, { action: 'wait_for_workers', activity_id, expected_revision: initial.revision,
    worker_ids: workers.map(worker => worker.workerId), progress: 'Await two workers' }, ports);
  await f.service.onTerminal({ sessionId, inputId, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  const restarted = createBuddyActivityService();
  const first = { leadSessionId: sessionId, workerId: 'astra', sessionId: 'astra-session' };
  const second = { leadSessionId: sessionId, workerId: 'neon', sessionId: 'neon-session' };
  known.add('outdated-neon-input');
  await expect(restarted.reconcileWorkerOutcome({ ...first, sessionId: 'foreign' }, ports)).resolves.toBe(false);
  await expect(restarted.reconcileWorkerOutcome(second, ports)).resolves.toBe(false);
  expect(readPersistedWorkerTerminal).toHaveBeenCalledExactlyOnceWith('neon-session', 'neon-issued-input');
  known.add('astra-issued-input');
  await expect(restarted.reconcileWorkerOutcome(first, ports)).resolves.toBe(true);
  await expect(restarted.reconcileWorkerOutcome(first, ports)).resolves.toBe(true);
  expect(sendDuplexContinuation).not.toHaveBeenCalled();
  known.add('neon-issued-input');
  await expect(restarted.reconcileWorkerOutcome(second, ports)).resolves.toBe(true);
  await expect(restarted.reconcileWorkerOutcome(second, ports)).resolves.toBe(false);
  expect(sendDuplexContinuation).toHaveBeenCalledOnce();
  expect(f.chat.size).toBe(0);
});

it('recovers a yielded Lead from startup with persisted Worker messages and publishes only once', async () => {
  const f = fixture();
  const workers = [
    { workerId: 'astra', sessionId: 'astra-session', inputId: 'astra-issued-input' },
    { workerId: 'neon', sessionId: 'neon-session', inputId: 'neon-issued-input' },
  ];
  type RecoveryPorts = Parameters<typeof f.service.recoverDelivery>[0];
  const sendDuplexContinuation = vi.fn<NonNullable<RecoveryPorts['sendDuplexContinuation']>>(async request =>
    ({ ok: true, targetSessionId: request.childSessionId }));
  const ports = {
    ...f.ports, sendDuplexContinuation, readWorkerAssignments: async () => workers,
    readPersistedWorkerTerminal: (sessionId, inputId) => readPersistedActivityTerminal(db, sessionId, inputId),
    workerWaitCurrent: async (sessionId, assignmentId) =>
      await readSessionSenderMessageAnchor(db, sessionId, { candidateClientIds: [assignmentId], capturedTurnOnly: true }) === assignmentId,
  } satisfies RecoveryPorts & Parameters<typeof f.service.run>[2];
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'review', title: 'Review', message: 'Review A' }, ports));
  const { sessionId, id: activity_id } = initial;
  const inputId = 'buddy-activity:dispatch:' + activity_id;
  const caller = { sessionId, inputId, activeInputId: inputId };
  const terminal = { sessionId, inputId, senderSessionId: 'lead', outcome: 'completed' as const, blocked: () => false };
  const save = sqlite.prepare('INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  save.run(inputId, sessionId, inputId, 'user', 'Original dispatch', '{}', 10, null);
  const waiting = mustRead(await f.service.run(caller, { action: 'wait_for_workers', activity_id, expected_revision: initial.revision,
    worker_ids: workers.map(worker => worker.workerId), progress: 'Waiting for reviews' }, ports));
  await f.service.onTerminal(terminal, ports);

  for (const worker of workers) {
    sqlite.prepare("INSERT INTO sessions(id,source,status) VALUES (?,'ordinary','active')").run(worker.sessionId);
    save.run(worker.workerId + '-old', worker.sessionId, 'stale-result', 'error', 'Earlier task failed',
      JSON.stringify({ replyToClientId: 'old-' + worker.inputId }), 30, null);
    save.run(worker.workerId + '-streaming', worker.sessionId, 'interim-result', 'assistant', 'Still working',
      JSON.stringify({ replyToClientId: worker.inputId }), 31, null);
  }
  const error = vi.fn();
  await createBuddyActivityService().recoverDelivery(ports, error);
  expect(sendDuplexContinuation).not.toHaveBeenCalled();
  expect(f.chat.size).toBe(0);

  for (const worker of workers) {
    save.run(worker.workerId + '-final', worker.sessionId, 'final-result', 'assistant', 'Read-only review evidence',
      JSON.stringify({ replyToClientId: worker.inputId, turnCompleted: true }), 32, null);
  }
  const restarted = createBuddyActivityService();
  await restarted.recoverDelivery(ports, error);
  await restarted.recoverDelivery(ports, error);
  expect(error).not.toHaveBeenCalled();
  expect(sendDuplexContinuation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    childSessionId: sessionId, parentSessionId: 'lead', rootId: 'A',
    message: expect.stringContaining(JSON.stringify(workers.map(({ workerId, sessionId }) => ({ workerId, sessionId, outcome: 'completed' })))),
  }));
  const resumed = sendDuplexContinuation.mock.calls[0]![0];
  expect(resumed.clientId).toBe(`buddy-activity:continue:${activity_id}:${waiting.revision}`);
  expect(f.starts).toEqual([sessionId]);
  expect(f.chat.size).toBe(0);
  const current = mustRead(await restarted.run({ sessionId }, { action: 'read', activity_id }, ports));
  const verifying = { action: 'report', activity_id, expected_revision: current.revision, phase: 'verifying', progress: 'Checking evidence' } as const;
  await expect(restarted.run(caller, verifying, ports)).resolves.toMatchObject({ ok: false });
  const currentCaller = { sessionId, inputId: resumed.clientId, activeInputId: resumed.clientId };
  const checked = mustRead(await restarted.run(currentCaller, verifying, ports));
  const conclusion = 'Both reviews require changes';
  const reported = mustRead(await restarted.run(currentCaller, { ...verifying, expected_revision: checked.revision, phase: 'completed',
    conclusion, evidence: 'Both persisted results reviewed' }, ports));
  await restarted.onTerminal({ ...terminal, inputId: resumed.clientId }, ports);
  const reopened = createBuddyActivityService();
  await reopened.recoverDelivery(ports, error);
  await expect(reviewResult(reopened, f, 'A', activity_id, reported.revision, conclusion, ports)).resolves.toMatchObject({ ok: true });
  await reopened.recoverDelivery(ports, error);
  await expect(reviewResult(reopened, f, 'A', activity_id, reported.revision, conclusion, ports)).resolves.toMatchObject({ ok: true });
  expect(error).not.toHaveBeenCalled();
  expect(sendDuplexContinuation).toHaveBeenCalledOnce();
  expect([...f.chat.entries()]).toEqual([['buddy-activity:result:' + activity_id, { sessionId: 'lead', message: conclusion }]]);
});

it('keeps a manually closed execution readable without accepting late reports or restarting delivery', async () => {
  const f = fixture();
  const caller = { sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A', duplex: { rootId: 'A', inputIds: ['A'] } };
  const first = mustRead(await f.service.run(caller, {
    action: 'dispatch', kind: 'project', key: 'review', title: 'Review', message: 'Review A',
  }, f.ports));
  sqlite.prepare("UPDATE bot_delegations SET status='failed', context_refs_json=json_set(context_refs_json,'$.manualClosedAt',123,'$.phase','failed') WHERE child_session_id=?")
    .run(first.sessionId);
  const service = createBuddyActivityService();
  const inputId = 'buddy-activity:dispatch:' + first.id;
  const execution = { sessionId: first.sessionId, inputId, activeInputId: inputId };
  const ports = { ...f.ports, publish: vi.fn(), send: vi.fn() };
  await expect(service.run(execution, { action: 'read', activity_id: first.id }, ports))
    .resolves.toMatchObject({ activity: { phase: 'failed' } });
  await expect(service.run(execution, { action: 'report', activity_id: first.id,
    expected_revision: first.revision, phase: 'completed', conclusion: 'late', progress: 'Late' }, ports))
    .resolves.toMatchObject({ ok: false });
  await service.onTerminal({ sessionId: first.sessionId, inputId, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  await service.recoverDelivery(ports, () => { throw new Error('Unexpected recovery'); });
  expect(await service.readStartupProject(first.sessionId, ports)).toMatchObject({ terminal: true });
  expect(ports.publish).not.toHaveBeenCalled();
  expect(ports.send).not.toHaveBeenCalled();
});

it('cancels only the named execution and its registered Worker, ignoring late successful reports', async () => {
  const f = fixture();
  const worker = { workerId: 'reviewer', sessionId: 'worker', inputId: 'review-input' };
  const stopActivityInputs = vi.fn(async (_target: { sessionId: string; inputIds: string[] }) => 'requested' as const);
  const ports = { ...f.ports, stopActivityInputs, readWorkerAssignments: async () => [worker] };
  const caller = { sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A', duplex: { rootId: 'A', inputIds: ['A'] } };
  const start = { action: 'dispatch', kind: 'project', key: 'review', title: 'Review', message: 'Review A' } as const;
  const first = mustRead(await f.service.run(caller, start, ports));
  const sibling = mustRead(await f.service.run(caller, { ...start, key: 'sibling' }, ports));
  const ordinary = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'B' }, { ...start, key: 'ordinary' }, ports));
  expect(await isAgentBotExecutionScope(db, first.sessionId)).toBe(true);
  expect(await isAgentBotExecutionScope(db, ordinary.sessionId)).toBe(false);
  const inputId = 'buddy-activity:dispatch:' + first.id;
  const execution = { sessionId: first.sessionId, inputId, activeInputId: inputId };
  const waiting = mustRead(await f.service.run(execution, { action: 'wait_for_workers', activity_id: first.id, expected_revision: first.revision,
    worker_ids: [worker.workerId], progress: 'Waiting for review' }, ports));
  sqlite.exec(`INSERT INTO bot_profile_versions VALUES ('bot', 1, '{"workMode":"agent-duplex"}'), ('other-bot', 1, '{}');
    INSERT INTO orca_teams (id,lead_session_id,status) VALUES ('review-team', '${first.sessionId}', 'active');
    INSERT INTO orca_workers (id,team_id,session_id,status) VALUES ('reviewer','review-team','worker','running');`);
  expect(await isAgentBotScopedTask(db, 'lead')).toBe(true);
  expect(await isAgentBotScopedTask(db, first.sessionId)).toBe(true);
  expect(await isAgentBotScopedTask(db, worker.sessionId)).toBe(true);
  expect(await isAgentBotScopedTask(db, 'other')).toBe(false);
  expect(await isAgentBotScopedTask(db, ordinary.sessionId)).toBe(false);
  const request = { id: first.id, parent: 'lead', rootId: 'A', requestId: 'stop-review', expectedRevision: waiting.revision };
  expect(await f.service.cancelDuplexExecution({ ...request, rootId: 'wrong-root' }, ports)).toBe('unconfirmed');
  expect(stopActivityInputs).not.toHaveBeenCalled();
  expect(await f.service.cancelDuplexExecution(request, ports)).toBe('requested');
  expect(await isCancelledActivityInput(db, first.sessionId, first.sessionId, [inputId])).toBe(true);
  expect(await isCancelledActivityInput(db, first.sessionId, worker.sessionId, [worker.inputId])).toBe(true);
  expect(await isCancelledActivityInput(db, first.sessionId, worker.sessionId, ['unrelated-input'])).toBe(false);
  expect(await f.service.readStartupProject(first.sessionId, ports)).toMatchObject({ terminal: true });
  expect(await f.service.cancelDuplexExecution(request, ports)).toBe('requested');
  expect(stopActivityInputs.mock.calls.map(([target]) => target)).toEqual([
    { sessionId: first.sessionId, inputIds: [inputId], state: 'requested' },
    { sessionId: worker.sessionId, inputIds: [worker.inputId], state: 'requested' },
  ]);
  const read = { action: 'read', activity_id: first.id } as const;
  await expect(f.service.run(execution, read, ports)).resolves.toMatchObject({ activity: { cancellation: 'requested' } });
  await expect(f.service.run(execution, { action: 'report', activity_id: first.id,
    expected_revision: waiting.revision + 2, phase: 'completed', conclusion: 'late result', progress: 'Late' }, ports))
    .resolves.toMatchObject({ ok: false });
  await f.service.onTerminal({ sessionId: first.sessionId, inputId, senderSessionId: 'lead', outcome: 'cancelled', blocked: () => false }, ports);
  await expect(f.service.run(execution, read, ports)).resolves.toMatchObject({ activity: { cancellation: 'requested' } });
  await f.service.recordWorkerOutcome({ ...worker, leadSessionId: first.sessionId, outcome: 'cancelled' }, ports);
  await expect(f.service.run(execution, read, ports)).resolves.toMatchObject({ activity: { cancellation: 'stopped', phase: 'failed' } });
  await expect(f.service.run({ sessionId: sibling.sessionId }, { ...read, activity_id: sibling.id }, ports))
    .resolves.toMatchObject({ activity: { phase: 'working' } });
  expect(f.chat.size).toBe(0);
});

it.each(['failed', 'interrupted'] as const)('keeps partial work after execution %s in its own activity and respects a pending decision', async outcome => {
  const f = fixture();
  let pending = false;
  const sendDuplexContinuation = vi.fn(async ({ childSessionId }: { childSessionId: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, pending: () => pending, sendDuplexContinuation };
  const initial = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'one', title: 'Goal', message: 'Do A' }, ports));
  const inputId = `buddy-activity:dispatch:${initial.id}`;
  await expect(f.service.run({ sessionId: initial.sessionId, inputId }, { action: 'report', activity_id: initial.id,
    expected_revision: initial.revision, phase: 'working', progress: 'Partial evidence saved' }, ports))
    .resolves.toMatchObject({ activity: { phase: 'working', progress: 'Partial evidence saved' } });
  expect(f.chat.size).toBe(0);
  await f.service.onTerminal({ sessionId: initial.sessionId, inputId, senderSessionId: 'lead', outcome, blocked: () => false }, ports);
  expect(checkpointFor(f, initial.id)).toMatchObject({ sessionId: 'lane-A', message: expect.stringContaining('native failure') });
  pending = true;
  expect(await continueCheckpoint(f.service, f, 'A', initial.id, initial.sessionId, 'Gather available evidence', ports)).toBe(false);
  expect(sendDuplexContinuation).not.toHaveBeenCalled();
  pending = false;
  expect(await continueCheckpoint(f.service, f, 'A', initial.id, initial.sessionId, 'Gather available evidence', ports)).toBe(true);
  expect(sendDuplexContinuation.mock.lastCall?.[0]).toMatchObject({ childSessionId: initial.sessionId,
    message: expect.stringContaining('Do not repeat work') });
  expect(f.starts).toEqual([initial.sessionId]);
  expect(f.chat.size).toBe(0);
});

it('recovers a lost terminal hook from the exact assignment and never replays an uncertain repair delivery', async () => {
  const f = fixture();
  const readDuplexTerminal = vi.fn(async (_sessionId: string, inputId: string) =>
    inputId.startsWith('buddy-activity:dispatch:') ? 'completed' as const : undefined);
  const sendDuplexContinuation = vi.fn(async () => {
    throw new Error('Acknowledgement lost');
  });
  const publish = vi.fn(async () => undefined);
  let queueReceipt: string | undefined;
  const ports = { ...f.ports, readDuplexTerminal, sendDuplexContinuation,
    readInputReceipt: async () => queueReceipt, publish };
  const start = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'recover', title: 'Original goal', message: 'Read A' }, ports));
  const restart = createBuddyActivityService();
  await restart.recoverDelivery(ports, () => { throw new Error('Unexpected recovery failure'); });
  expect(readDuplexTerminal).toHaveBeenCalledWith(start.sessionId, `buddy-activity:dispatch:${start.id}`);
  expect(checkpointFor(f, start.id).message).toContain('ended without a final receipt');
  expect(await continueCheckpoint(restart, f, 'A', start.id, start.sessionId, 'Collect the existing receipt', ports)).toBe(false);
  expect(sendDuplexContinuation).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  await createBuddyActivityService().recoverDelivery(ports, () => { throw new Error('Unexpected recovery failure'); });
  expect(publish).toHaveBeenCalledExactlyOnceWith('lead', expect.stringContaining(start.id),
    expect.stringContaining('newChat.remoteOutbox.deliveryUnconfirmed'), expect.any(Function), 'A',
    { rootId: 'A', inputIds: ['A'], messageKind: 'attention' });
  queueReceipt = 'accepted';
  const resumed = createBuddyActivityService();
  await resumed.recoverDelivery(ports, () => { throw new Error('Unexpected recovery failure'); });
  expect(publish).toHaveBeenCalledOnce();
  expect(sendDuplexContinuation).toHaveBeenCalledTimes(1);
  expect((await resumed.listDuplexProjects('lead', ports))[0]).toMatchObject({
    rootId: 'A', inputIds: ['A'], activityId: start.id, sessionId: start.sessionId,
  });
});


it('excludes unbound failed receipts and observations from activity roots without hiding real failures or bound relays', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', '{}', ?, ?)`);
  const add = (id: string, at: number, extra: object) => put.run(id, id, JSON.stringify({
    buddyParallel: { rootId: id, state: 'failed', surface: 'agent-duplex', ...extra },
  }), at);
  add('real', 1, {});
  add('automatic', 2, { receipt: { messageId: 'post' } });
  add('system', 3, { systemEvent: { action: 'restore' } });
  add('relay', 4, { receipt: { messageId: 'post' }, targets: [{ rootId: 'real', state: 'completed' }] });
  add('failed', 5, { failureReason: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable' });
  add('unbound', 6, { routingOutcome: 'classifying' });
  for (const state of ['failed', 'interrupted'] as const) {
    const id = 'unassigned-' + state;
    const next = patchAgentBotTarget({ rootId: id, surface: 'agent-duplex', state: 'accepted',
      routingOutcome: 'classifying' }, id, { state });
    expect(next).toMatchObject({ rootId: id, state, targets: [] });
    add(id, 7, next!);
  }
  expect(patchAgentBotTarget({ rootId: 'legacy', state: 'running', surface: 'agent-duplex' },
    'legacy', { state: 'failed' })).toEqual({ rootId: 'legacy', state: 'failed', surface: 'agent-duplex' });
  const rows = await readAgentBotActivityInbox(db, { sessionId: 'lead' }, { botId: 'bot', clearedAt: null }, [], () => false);
  expect(rows.map(row => [row.rootId, row.state])).toEqual([['failed', 'failed'], ['real', 'completed']]);
  expect(rows[0]?.failureReason).toBe('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
});

it('keeps goal identity and scoped history when a later assignment revises its description', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`);
  for (const [index, title] of ['调查中断', '修复中断', '验证修复'].entries()) {
    const id = `step-${index}`;
    put.run(id, id, JSON.stringify({ text: title }), JSON.stringify({ buddyParallel: {
      rootId: 'step-0', state: 'completed', surface: 'agent-duplex', targets: [{ rootId: 'step-0', rootInputId: 'step-0',
        state: 'completed', goalUpdate: { title, description: `范围 ${title}` } }],
    } }), 10 + index);
  }
  const bot = { botId: 'bot', clearedAt: null };
  const rows = await readAgentBotActivityInbox(db, { sessionId: 'lead' }, bot, [], () => false);
  expect(rows).toMatchObject([{ rootId: 'step-0', title: '验证修复', description: '范围 验证修复' }]);
  const detail = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'step-0', transcript: {} }, bot, [], () => false);
  expect(detail).toMatchObject([{ sourceClientId: 'step-0', title: '验证修复', description: '范围 验证修复' }]);
  expect(await readAgentBotActivityInbox(db, { sessionId: 'lead' }, { ...bot, clearedAt: 10 }, [], () => false)).toEqual([]);
});

it('surfaces the latest failed supplement reason on the activity and clears it after retry', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`);
  put.run('root-row', 'root', JSON.stringify({ text: 'Root work' }), JSON.stringify({
    buddyParallel: { rootId: 'root', state: 'completed', surface: 'agent-duplex',
      targets: [{ rootId: 'root', state: 'completed', deliveredToActivity: true }] },
  }), 10);
  const failedMeta: ParallelBuddyMeta = { rootId: 'root', state: 'failed', surface: 'agent-duplex',
    targets: [{ rootId: 'root', rootInputId: 'root', state: 'failed',
      failureReason: 'upstream failed the supplement' }] };
  put.run('supplement-row', 'supplement', JSON.stringify({ text: 'Follow up', activityRootId: 'root' }),
    JSON.stringify({ buddyParallel: failedMeta }), 20);
  const failed = await readAgentBotActivityInbox(db, { sessionId: 'lead' }, { botId: 'bot', clearedAt: null }, [], () => false);
  expect(failed[0]).toMatchObject({ rootId: 'root', state: 'failed', failureReason: 'upstream failed the supplement' });
  const retriedMeta = patchAgentBotTarget(failedMeta, 'root', { state: 'completed' }, 'failed')!;
  sqlite.prepare(`UPDATE messages SET agent_meta = ? WHERE id = 'supplement-row'`)
    .run(JSON.stringify({ buddyParallel: retriedMeta }));
  const retried = await readAgentBotActivityInbox(db, { sessionId: 'lead' }, { botId: 'bot', clearedAt: null }, [], () => false);
  expect(retried[0]).toMatchObject({ rootId: 'root', state: 'completed' });
  expect(retried[0]).not.toHaveProperty('failureReason');
});

it('lets a completed closeout receipt supersede historical failed activity state', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`);
  const rootMeta: ParallelBuddyMeta = { rootId: 'root', state: 'completed', surface: 'agent-duplex',
    targets: [{ rootId: 'root', state: 'completed' }] };
  put.run('root-row', 'root', JSON.stringify({ text: 'Root work' }), JSON.stringify({ buddyParallel: rootMeta }), 10);
  put.run('failed-row', 'failed-row', JSON.stringify({ text: 'A failed retry' }), JSON.stringify({ buddyParallel: {
    rootId: 'root', state: 'failed', surface: 'agent-duplex',
    targets: [{ rootId: 'root', rootInputId: 'root', state: 'failed', failureReason: 'historical failure' }],
  } satisfies ParallelBuddyMeta }), 20);
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const [before] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'root' },
    { botId: 'bot', clearedAt: null }, [], () => false);
  expect(before).toMatchObject({ state: 'failed', failureReason: 'historical failure' });
  const receipt: AgentBotActivityCloseout = {
    id: 'closeout-success', updatedAt: before!.updatedAt, inputRevision: before!.inputRevision!,
    phase: 'completed', goalStatus: 'completed', items: [], summary: '收尾已完成',
  };
  expect(await writeAgentBotActivityCloseout(owner, 'lead', 'root', receipt)).toBe(true);
  const after = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'root' },
    { botId: 'bot', clearedAt: null }, [], () => false);
  expect(after[0]).toMatchObject({ state: 'completed', closeout: receipt });
  expect(after[0]).not.toHaveProperty('failureReason');

  put.run('archive-cmd', 'archive-cmd', JSON.stringify({ text: '归档' }), JSON.stringify({ buddyParallel: {
    rootId: 'root', state: 'completed', surface: 'agent-duplex',
    targets: [{ rootId: 'root', rootInputId: 'root', state: 'completed', intent: 'archive_only' }],
  } satisfies ParallelBuddyMeta }), 30);
  const afterArchiveCmd = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'root' },
    { botId: 'bot', clearedAt: null }, [], () => false);
  expect(afterArchiveCmd[0]).toMatchObject({ state: 'completed', closeout: receipt });
  expect(afterArchiveCmd[0]).not.toHaveProperty('failureReason');

  put.run('new-work', 'new-work', JSON.stringify({ text: '再改一下' }), JSON.stringify({ buddyParallel: {
    rootId: 'root', state: 'completed', surface: 'agent-duplex',
    targets: [{ rootId: 'root', rootInputId: 'root', state: 'completed' }],
  } satisfies ParallelBuddyMeta }), 40);
  const afterNewWork = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'root' },
    { botId: 'bot', clearedAt: null }, [], () => false);
  expect(afterNewWork[0]?.closeout).toBeUndefined();
});

it('accepts closeout after a multi-target input while rejecting later real input', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`);
  const rootId = 'multi-root';
  put.run('multi-root', rootId, JSON.stringify({ text: 'Root' }), JSON.stringify({ buddyParallel: {
    rootId, state: 'completed', surface: 'agent-duplex',
    targets: [{ rootId, rootInputId: rootId, state: 'completed' }],
  } }), 10);
  put.run('multi-follow-up', 'multi-follow-up', JSON.stringify({ text: '继续' }), JSON.stringify({ buddyParallel: {
    rootId, state: 'completed', surface: 'agent-duplex',
    targets: [
      { rootId, rootInputId: rootId, state: 'completed', directSession: { sessionId: 'child-a' } },
      { rootId, rootInputId: rootId, state: 'completed', directSession: { sessionId: 'child-b' } },
    ],
  } }), 20);
  const bot = { botId: 'bot', clearedAt: null };
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const read = (root: string) => readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: root }, bot, [], () => false);
  const [before] = await read(rootId);
  expect(before!.inputRevision).toMatch(/:3$/);
  const receipt: AgentBotActivityCloseout = { id: 'multi-closeout', updatedAt: before!.updatedAt,
    inputRevision: before!.inputRevision!, mode: 'agent', phase: 'completed', items: [] };
  const guard = { clearedAt: null, botId: 'bot', inputRevision: receipt.inputRevision, replyId: '', beforeWrite() {} };
  expect(await writeAgentBotActivityCloseout(owner, 'lead', rootId, receipt, guard)).toBe(true);
  put.run('multi-later', 'multi-later', JSON.stringify({ text: '再改一下' }), JSON.stringify({ buddyParallel: {
    rootId, state: 'completed', surface: 'agent-duplex',
    targets: [{ rootId, rootInputId: rootId, state: 'completed' }],
  } }), 30);
  expect(await writeAgentBotActivityCloseout(owner, 'lead', rootId, { ...receipt, id: 'multi-later-closeout' }, guard)).toBe(false);
});

it('stores a failure reason on a failed target and clears it when the target is retried', () => {
  const failed = patchAgentBotTarget({ rootId: 'r', state: 'running', surface: 'agent-duplex' }, 'r', {
    state: 'failed', failureReason: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable',
  });
  expect(failed).toMatchObject({ state: 'failed', failureReason: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable' });
  expect(patchAgentBotTarget(failed!, 'r', { state: 'running' }, 'failed')).not.toHaveProperty('failureReason');
  const multi = patchAgentBotTarget({ rootId: 'a', state: 'running', surface: 'agent-duplex',
    targets: [{ rootId: 'a', state: 'running' }, { rootId: 'b', state: 'running' }] }, 'b', {
    state: 'failed', failureReason: 'boom',
  });
  expect(multi?.targets?.find(target => target.rootId === 'b')).toMatchObject({ state: 'failed', failureReason: 'boom' });
  expect(multi?.targets?.find(target => target.rootId === 'a')).not.toHaveProperty('failureReason');
  expect(patchAgentBotTarget(multi!, 'b', { state: 'completed' }, 'failed')?.targets?.find(target => target.rootId === 'b'))
    .not.toHaveProperty('failureReason');
});

it('projects only this chat’s surviving activity, with project decisions and the native lane', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at, rewind_at)
    VALUES (?, ?, ?, 'user', ?, ?, ?, ?)`);
  const meta = (rootId: string, state: string) => JSON.stringify({ buddyParallel: { rootId, state, surface: 'agent-duplex' } });
  put.run('1', 'lead', 'a', '{"text":"Latest work"}', meta('a', 'completed'), 21, null);
  put.run('2', 'lead', 'a2', '{}', meta('a', 'completed'), 22, null);
  put.run('3', 'lead', 'b', '{"text":"New work"}', meta('b', 'running'), 25, null);
  put.run('4', 'other', 'a', '{"text":"Other chat"}', meta('a', 'running'), 40, null);
  put.run('5', 'lead', 'cleared', '{}', meta('cleared', 'running'), 5, null);
  put.run('6', 'lead', 'rewound', '{}', meta('rewound', 'running'), 28, 30);
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES ('lane','bot','active','Original goal'), ('other-lane','bot','active','Other goal');
    INSERT INTO bot_session_links(session_id,bot_id,role,route_key) VALUES
      ('lane','bot','thread','agent-bot-activity:lead:a'),('other-lane','other-bot','thread','agent-bot-activity:other:a');`);
  const waiting = { id: 'p', title: 'Project', phase: 'waiting' as const, progress: 'Awaiting decision',
    sessionId: 'project-session', workbenchUrl: null, revision: 1 };
  const bot = { botId: 'bot', clearedAt: 10 };
  const result = await readAgentBotActivityInbox(db, { sessionId: 'lead' }, bot, [{ rootId: 'a', view: waiting }], () => false);
  expect(result).toEqual([
    { rootId: 'b', title: 'New work', sessionId: null, updatedAt: 25, state: 'running', canSupplement: true, projects: [], executionSessionCount: 0 },
    { rootId: 'a', title: 'Original goal', sessionId: 'lane', updatedAt: 22, state: 'waiting', canSupplement: true, projects: [waiting], executionSessionCount: 1 },
  ]);
  const review = { ...waiting, phase: 'reviewing' as const };
  const readReview = async (runningId?: string, extra: typeof waiting | typeof review | undefined = undefined) => {
    const [item] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'a' }, bot,
      [review, ...(extra ? [extra] : [])].map(view => ({ rootId: 'a', view })), () => false, id => id === runningId);
    return item?.state;
  };
  expect(await readReview()).toBe('reviewing');
  expect(await readReview('lane')).toBe('running');
  expect(await readReview('project-session')).toBe('running');
  expect(await readReview('unrelated')).toBe('reviewing');
  expect(await readReview('lane', waiting)).toBe('waiting');
  const updateInput = sqlite.prepare("UPDATE messages SET agent_meta = ? WHERE session_id = 'lead' AND client_id = 'a2'");
  updateInput.run(JSON.stringify({ buddyParallel: { rootId: 'a', state: 'running', surface: 'agent-duplex', delegated: true } }));
  expect(await readReview()).toBe('reviewing');
  updateInput.run(meta('a', 'running'));
  expect(await readReview()).toBe('running');
  updateInput.run(meta('a', 'completed'));
  const queryView = { id: 'q', kind: 'query' as const, title: 'Inspect config', projectPath: '/repo/cindy', projectName: 'CindyRepo',
    phase: 'completed' as const, progress: 'Done', sessionId: 'query-session', workbenchUrl: null, revision: 2 };
  const mixed = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'a' }, bot,
    [{ rootId: 'a', view: waiting }, { rootId: 'a', view: queryView }], () => false);
  expect(mixed).toMatchObject([{ rootId: 'a', executionSessionCount: 2, projects: [waiting, queryView] }]);
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES
    ('project-session','desktop','active','New Maker'), ('query-session','desktop','archived','Inspection result');`);
  const readDetail = () => readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'a', transcript: {} }, bot,
    [{ rootId: 'a', view: waiting }, { rootId: 'a', view: queryView }], () => false);
  expect((await readDetail())[0]?.projects).toEqual([waiting, { ...queryView, title: 'Inspection result' }]);
  sqlite.prepare("UPDATE sessions SET title = ? WHERE id = 'project-session'").run('Renamed project');
  expect((await readDetail())[0]?.projects[0]).toEqual({ ...waiting, title: 'Renamed project' });
  expect(await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'cleared' }, bot, [], () => false)).toEqual([]);
  const history = await readAgentBotActivityInbox(db, { sessionId: 'lead', olderThan: { updatedAt: 25, rootId: 'b' } }, bot, [], () => false);
  expect(history.map(row => [row.rootId, row.state])).toEqual([['a', 'completed']]);
});

it('keeps direct tasks on older pages and in archives beyond the latest hundred executions', async () => {
  const { service, ports } = fixture();
  const add = sqlite.prepare(`INSERT INTO bot_delegations(id,requesting_bot_id,parent_session_id,child_session_id,
    objective,status,completion_delivered_at,created_at,updated_at,accepted_at,context_refs_json)
    VALUES (?,'bot','lead',?,'Task','completed',?,?,?,1,?)`);
  const message = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,'lead',?,'user','{}',?,?)`);
  for (let i = 1; i <= 102; i++) {
    const rootId = 'goal-' + i;
    const id = 'execution-' + i;
    sqlite.prepare("INSERT INTO sessions(id,source,status) VALUES (?,'desktop','active')").run(id);
    add.run('activity:' + id, id, i, i, i, JSON.stringify({ version: 1, phase: 'completed',
      duplex: { direct: true, rootId, inputIds: [rootId] } }));
    message.run(rootId, rootId, JSON.stringify({ buddyParallel: { rootId, state: 'completed', surface: 'agent-duplex' } }), i);
  }
  const loadPage = (rootIds: string[]) => service.listDuplexProjects('lead', ports, { rootIds, exhaustive: true });
  const active = await service.listDuplexProjects('lead', ports, { undelivered: true, exhaustive: true });
  expect(active).toEqual([]);
  expect(await loadPage(['goal-1', 'goal-2'])).toHaveLength(2);
  const read = (query: Omit<Parameters<typeof readAgentBotActivityInbox>[1], 'sessionId'>) =>
    readAgentBotActivityInbox(db, { sessionId: 'lead', ...query }, { botId: 'bot', clearedAt: null }, { active, loadPage }, () => false);
  const first = { rootId: 'goal-1', sessionId: null, executionSessionCount: 1, projects: [{ sessionId: 'execution-1' }] };
  expect(await read({ olderThan: { rootId: 'goal-2', updatedAt: 2 } })).toMatchObject([first]);
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'goal-1', 103)).toBe(true);
  expect(await read({ archived: true })).toMatchObject([first]);
});

it('archives an exact root across inbox reads while keeping old messages, lanes and project links', async () => {
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES ('lane','bot','active','Original lane');
    INSERT INTO bot_session_links(session_id,bot_id,role,route_key) VALUES
      ('lane','bot','thread','agent-bot-activity:lead:linked');`);
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const old = { rootId: 'old', state: 'completed' };
  const linked = { rootId: 'linked', state: 'completed' };
  const meta = (target: typeof old, targets?: (typeof old)[]) =>
    JSON.stringify({ buddyParallel: { surface: 'agent-duplex', ...target, targets } });
  put.run('1', 'lead', 'old', 'user', '{"text":"Historical check"}', meta(old), 10);
  put.run('2', 'lead', 'linked', 'user', '{"text":"Original project"}', meta(old, [old, linked]), 11);
  put.run('3', 'other', 'old', 'user', '{"text":"Other chat"}', meta(old), 12);
  put.run('4', 'lead', 'answer', 'assistant', '"Original answer"', meta(old), 13);
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const project = { id: 'project', title: 'Original project', phase: 'completed' as const, sessionId: 'execution',
    progress: null, workbenchUrl: 'http://localhost/workbench', revision: 2 };
  const read = (query: Omit<Parameters<typeof readAgentBotActivityInbox>[1], 'sessionId'> = {}, sessionId = 'lead') =>
    readAgentBotActivityInbox(db, { sessionId, ...query }, { botId: 'bot', clearedAt: null },
      [{ rootId: 'linked', view: project }], () => false);
  expect(await read({ rootId: 'old' })).toMatchObject([{ rootId: 'old', sessionId: null, state: 'completed' }]);
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'answer', 20)).toBe(false);
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'old', 20)).toBe(true);
  expect((await read()).map(row => row.rootId)).toEqual(['linked']);
  expect(await read({}, 'other')).toMatchObject([{ rootId: 'old', title: 'Other chat' }]);
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'linked', 21)).toBe(true);
  expect(await read({ archived: true })).toMatchObject([
    { rootId: 'linked', sessionId: 'lane', archivedAt: 21, projects: [project] },
    { rootId: 'old', archivedAt: 20 },
  ]);
  expect(await read({ archived: true, olderThan: { updatedAt: 21, rootId: 'linked' } })).toMatchObject([
    { rootId: 'old', archivedAt: 20 },
  ]);
  expect(await read({ rootId: 'old' })).toMatchObject([{ rootId: 'old', sessionId: null, archivedAt: 20, canSupplement: false }]);
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'old', null)).toBe(true);
  expect((await read()).map(row => row.rootId)).toEqual(['old']);
  expect(await read({ rootId: 'old' })).toMatchObject([{ rootId: 'old', canSupplement: true }]);
  const root = sqlite.prepare("SELECT content, agent_meta FROM messages WHERE id = '1'").get() as { content: string; agent_meta: string };
  expect(root.content).toBe('{"text":"Historical check"}');
  expect(JSON.parse(root.agent_meta)).toEqual({ ...JSON.parse(meta(old)), agentBotRestoredAt: expect.any(Number) });
  expect(sqlite.prepare("SELECT content FROM messages WHERE id = '4'").pluck().get()).toBe('"Original answer"');

  const [original] = await read({ rootId: 'old' });
  const closeout = { id: 'test-closeout', updatedAt: original!.updatedAt,
    inputRevision: original!.inputRevision!, phase: 'ready' as const, items: [] };
  expect(await writeAgentBotActivityCloseout(owner, 'lead', 'old', closeout)).toBe(true);
  expect(await read({ rootId: 'old' })).toMatchObject([{ closeout }]);
  put.run('5', 'lead', 'follow-up', 'user', '{"text":"New work"}', meta(old), original!.updatedAt);
  expect((await read({ rootId: 'old' }))[0]?.closeout).toBeUndefined();
  const [supplemented] = await read({ rootId: 'old' });
  const completed = { ...closeout, inputRevision: supplemented!.inputRevision!, phase: 'completed' as const };
  expect(await writeAgentBotActivityCloseout(owner, 'lead', 'old', completed)).toBe(true);
  expect(await read({ rootId: 'old' })).toMatchObject([{ rootId: 'old', closeout: completed, canSupplement: true }]);
  expect(await read({ archived: true })).toMatchObject([{ rootId: 'linked' }]);
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'old', 30)).toBe(true);
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'old', null)).toBe(true);
  expect((await read({ rootId: 'old' }))[0]?.closeout).toBeUndefined();
});

it('commits closeout only after the exact main-chat reply and settled input, including a secondary activity', async () => {
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES ('closeout-execution','desktop','active','Bound execution');
    INSERT INTO bot_delegations(id,requesting_bot_id,parent_session_id,child_session_id,objective,status,completion_delivered_at,created_at,updated_at)
    VALUES ('activity:finished','bot','lead','closeout-execution','Bound execution','completed',10,7,10);`);
  const secondary = 'activity-' + 'a'.repeat(40);
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  const body = (binding: object, terminal = false) => JSON.stringify({
    buddyParallel: { surface: 'agent-duplex', ...binding }, ...(terminal && { turnCompleted: true }),
  });
  const root = { rootId: 'original', state: 'completed' };
  const target = { rootId: secondary, rootInputId: 'original', state: 'completed' };
  insert.run('root', 'original', 'user', '"Begin both"', body({ ...root, targets: [root, target] }), 10);
  insert.run('finish', 'finish', 'user', '"Finish the second activity"',
    body({ rootId: secondary, state: 'running', targets: [{ rootId: secondary, state: 'running', intent: 'closeout' }] }), 11);
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const read = (rootId: string) => readAgentBotActivityInbox(db,
    { sessionId: 'lead', rootId }, { botId: 'bot', clearedAt: null }, [], () => false);
  const [before] = await read(secondary);
  const receipt = { id: 'closeout', updatedAt: before!.updatedAt, inputRevision: before!.inputRevision!,
    mode: 'agent' as const, phase: 'ready' as const, items: [] };
  const guard = { clearedAt: null, botId: 'bot', inputRevision: receipt.inputRevision, replyId: 'answer', beforeWrite() {},
    executions: [{ activityId: 'finished', sessionId: 'closeout-execution', revision: 1 }] };
  const finalize = () => writeAgentBotActivityCloseout(owner, 'lead', secondary, { ...receipt, phase: 'completed' }, guard);
  expect(await writeAgentBotActivityCloseout(owner, 'lead', secondary, receipt)).toBe(true);
  expect(await finalize()).toBe(false);
  insert.run('answer', 'answer', 'assistant', '"Closed"', body({ ...target, messageKind: 'closeout' }, true), 12);
  expect(await finalize()).toBe(false);
  await updateAgentBotInput({ ...owner, db }, 'lead', 'finish', meta => patchAgentBotTarget(meta, secondary, { state: 'completed' }));
  insert.run('queued', 'queued', 'user', '"Wait"', body({ rootId: 'queued', state: 'accepted' }), 13);
  expect(await finalize()).toBe(false);
  sqlite.prepare("UPDATE messages SET rewind_at = 14 WHERE id = 'queued'").run();
  sqlite.prepare("UPDATE bot_delegations SET run_sequence = 2 WHERE id = 'activity:finished'").run();
  expect(await finalize()).toBe(false);
  sqlite.prepare("UPDATE bot_delegations SET run_sequence = 1 WHERE id = 'activity:finished'").run();
  insert.run('auto-receipt', 'auto-receipt', 'user', '"Closeout evidence"',
    body({ rootId: 'auto-receipt', state: 'accepted', receipt: { messageId: 'answer', rootId: secondary, depth: 1 } }), 15);
  insert.run('system-observation', 'system-observation', 'user', '"Closeout event"',
    body({ rootId: 'system-observation', state: 'accepted', systemEvent: { activityId: secondary, action: 'closeout' } }), 16);
  expect(await finalize()).toBe(true);
  expect((await read(secondary))[0]).toMatchObject({ closeout: { phase: 'completed' }, canSupplement: true });
  expect((await read(secondary))[0]?.archivedAt).toBeUndefined();
  expect((await read('original'))[0]?.archivedAt).toBeUndefined();
  expect(sqlite.prepare("SELECT status FROM sessions WHERE id = 'closeout-execution'").pluck().get()).toBe('active');
});

it('keeps archivedAt together with historical failed execution state when reading archive history', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const target = { rootId: 'legacy-failed', state: 'completed' };
  put.run('1', 'lead', 'legacy-failed', 'user', '{"text":"Activity with legacy missing receipt"}',
    JSON.stringify({ buddyParallel: { surface: 'agent-duplex', ...target, targets: [target] } }), 10);
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const projects = [
    { rootId: 'legacy-failed', view: { id: 'p-missing', kind: 'project' as const, title: 'Initial delivery',
      phase: 'failed' as const, sessionId: 'exec-1', progress: 'bots.activity.missingReceipt', workbenchUrl: null, revision: 17 } },
    { rootId: 'legacy-failed', view: { id: 'p-done', kind: 'project' as const, title: 'UI polish',
      phase: 'completed' as const, sessionId: 'exec-2', progress: null, workbenchUrl: null, revision: 9 } },
  ];
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'legacy-failed', 42)).toBe(true);
  expect(await readAgentBotActivityInbox(db, { sessionId: 'lead', archived: true },
    { botId: 'bot', clearedAt: null }, projects, () => false)).toMatchObject([{
    rootId: 'legacy-failed',
    archivedAt: 42,
    state: 'failed',
    executionSessionCount: 2,
    projects: [
      { id: 'p-missing', phase: 'failed' },
      { id: 'p-done', phase: 'completed' },
    ],
  }]);
});

it('counts every archived activity root across archive pages without counting open roots', async () => {
  const insert = sqlite.prepare(`INSERT INTO messages(id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', '{}', ?, ?)`);
  for (let index = 0; index < 191; index += 1) {
    const rootId = `archived-${index}`;
    insert.run(rootId, rootId, JSON.stringify({
      buddyParallel: { rootId, state: 'completed', surface: 'agent-duplex' },
      agentBotArchivedAt: 1000 + index,
    }), index);
  }
  insert.run('open-root', 'open-root', JSON.stringify({
    buddyParallel: { rootId: 'open-root', state: 'completed', surface: 'agent-duplex' },
  }), 500);
  const bot = { botId: 'bot', clearedAt: null };
  const read = (query: Omit<Parameters<typeof readAgentBotActivityInbox>[1], 'sessionId'>, completeIndex = false) =>
    readAgentBotActivityInbox(db, { sessionId: 'lead', ...query }, bot,
      { active: [], loadPage: async () => [] }, () => false, () => false, undefined, completeIndex);
  const firstPage = await read({ archived: true });
  expect(firstPage).toHaveLength(40);
  expect(await countAgentBotActivityArchived(db, { sessionId: 'lead' }, bot)).toBe(191);
  const nextPage = await read({ archived: true, olderThan: {
    updatedAt: firstPage[39]!.archivedAt!, rootId: firstPage[39]!.rootId,
  } });
  expect(nextPage).toHaveLength(40);
  expect(nextPage.some(item => firstPage.some(first => first.rootId === item.rootId))).toBe(false);
  expect(await read({ archived: true }, true)).toHaveLength(191);
});

it.each(['acp', 'codex'])('retries an interrupted historical %s closeout and publishes one result without archiving', async agentKind => {
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES ('lane','bot','active','Historical lane');
    INSERT INTO bot_session_links(session_id,bot_id,role,route_key) VALUES ('lane','bot','thread','agent-bot-activity:lead:old');`);
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at,agent_kind)
    VALUES (?, 'lead', ?, ?, ?, ?, ?, ?)`);
  const binding = { rootId: 'old', state: 'completed', surface: 'agent-duplex' };
  insert.run('root', 'old', 'user', '"An older request"', JSON.stringify({ buddyParallel: binding }), 10, agentKind);
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const read = (rootId?: string, archived?: boolean) => readAgentBotActivityInbox(db,
    { sessionId: 'lead', rootId, archived }, { botId: 'bot', clearedAt: null }, [], () => false);
  const [item] = await read('old');
  expect(item?.sessionId).toBe('lane');
  const activity = { updatedAt: item!.updatedAt, inputRevision: item!.inputRevision! };
  const persist = async (receipt: Parameters<typeof writeAgentBotActivityCloseout>[3]) => {
    expect(await writeAgentBotActivityCloseout(owner, 'lead', 'old', receipt)).toBe(true);
  };
  await persist({ ...activity, id: 'interrupted-request', phase: 'working', items: [] });
  const prior = (await read('old'))[0]?.closeout;
  insert.run('internal-review', 'buddy-activity:result:execution', 'assistant', '"Verified execution evidence"', JSON.stringify({
    turnCompleted: true, botPrivateReply: true, replyToClientId: 'old',
    buddyParallel: { ...binding, inputIds: ['old'], messageKind: 'delivery' },
  }), 18, null);
  const ports = {
    persist,
    inspect: () => withSendToSessionLock('lane', async () => {
      if (hasExternalCloseoutSend('lane')) throw new AgentBotCloseoutBlocked('busy');
      return [];
    }),
    publish: async (receipt: Parameters<typeof persist>[0]) => {
      expect(await read(undefined, true)).toEqual([]);
      const clientId = 'agent-bot-closeout:' + receipt.id;
      insert.run('answer', clientId, 'assistant', '"Activity closed"', JSON.stringify({
        turnCompleted: true, replyToClientId: 'old', buddyParallel: { ...binding, inputIds: ['old'] },
      }), 20, null);
      return Boolean(sqlite.prepare('SELECT id FROM messages WHERE client_id = ?').get(clientId));
    },
  };
  expect(await finishAgentBotActivity(activity, prior, ports)).toBe('ok');
  expect(await read(undefined, true)).toEqual([]);
  const [completed] = await read('old');
  expect(completed).toMatchObject({ rootId: 'old', sessionId: 'lane', canSupplement: true,
    closeout: { id: 'interrupted-request', phase: 'completed' } });
  const transcript = await readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId: 'old', clearedAt: null }, []);
  expect(transcript.rows.map(row => row.clientId)).toEqual(['old', 'agent-bot-closeout:interrupted-request']);
  expect(await finishAgentBotActivity(activity, completed?.closeout, ports)).toBe('ok');
  expect(sqlite.prepare(`SELECT count(*) FROM messages WHERE role = 'assistant'
    AND coalesce(json_extract(agent_meta, '$.botPrivateReply'), 0) = 0`).pluck().get()).toBe(1);
});

it('preserves the project receipt and original activity when selectively continuing after restart', async () => {
  const f = fixture();
  const sendStartupContinuation = vi.fn(async (_input: { parent: string; child: string; clientId: string; message: string; buddyActivity?: unknown }) => true);
  const ports = { ...f.ports, sendStartupContinuation };
  const dispatch = async (title: string) => mustRead(await f.service.run({
    sessionId: 'lead', requestId: 'source-' + title, parallelReplyToClientId: 'root',
    duplex: { rootId: 'root', inputIds: ['root'] },
  }, { action: 'dispatch', kind: 'project', key: title, title, message: title }, ports));
  const first = await dispatch('first');
  const second = await dispatch('second');
  const restarted = createBuddyActivityService();
  const picked = (await restarted.readStartupProject(first.sessionId, ports))!;
  const deferred = (await restarted.readStartupProject(second.sessionId, ports))!;
  expect(picked.rootId).toBe(deferred.rootId);

  await expect(restarted.decideStartupProject(deferred, false, ports, '')).resolves.toBe(true);
  await expect(restarted.decideStartupProject(picked, true, ports, 'Continue from prior work')).resolves.toBe(true);
  expect(sendStartupContinuation).toHaveBeenCalledExactlyOnceWith({
    parent: 'lead', child: first.sessionId, rootId: 'root', clientId: expect.stringMatching(/^buddy-activity:continue:/),
    message: 'Continue from prior work',
    buddyActivity: { activityId: first.id, kind: 'project', activityExecution: true },
  });
  const [{ clientId }] = sendStartupContinuation.mock.calls[0]!;
  const execution = { sessionId: first.sessionId, inputId: clientId };
  const current = mustRead(await restarted.run(execution, { action: 'read' }, ports));
  const verifying = mustRead(await restarted.run(execution, {
    action: 'report', activity_id: first.id, expected_revision: current.revision, phase: 'verifying', progress: 'Checking',
  }, ports));
  mustRead(await restarted.run(execution, {
    action: 'report', activity_id: first.id, expected_revision: verifying.revision, phase: 'completed', progress: 'Verified',
    conclusion: 'Continued project completed', evidence: 'Verified the changed code',
  }, ports));
  await restarted.onTerminal({ inputId: clientId, sessionId: first.sessionId, senderSessionId: 'lead',
    outcome: 'completed', blocked: () => false }, ports);

  const { coordination } = checkpointFor(f, first.id);
  expect(await reviewResult(restarted, f, 'root', first.id, coordination.runSequence, 'Continued project completed', ports)).toMatchObject({ ok: true });
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead', message: 'Continued project completed' }]);
  expect(mustRead(await restarted.run({ sessionId: second.sessionId }, { action: 'read' }, ports)).phase).toBe('waiting');
});

it('uses the saved assignment terminal for delivery without requesting a continuation', async () => {
  const f = fixture();
  const initial = mustRead(await f.service.run({
    sessionId: 'lead', requestId: 'root', parallelReplyToClientId: 'root',
    duplex: { rootId: 'root', inputIds: ['root'] },
  }, { action: 'dispatch', kind: 'project', key: 'one', title: 'Previously done', message: 'Run work' }, f.ports));
  const inputId = 'buddy-activity:dispatch:' + initial.id;
  const ports = {
    ...f.ports,
    readDuplexTerminal: vi.fn(async (sessionId: string, id: string) =>
      sessionId === initial.sessionId && id === inputId ? 'completed' as const : undefined),
    sendStartupContinuation: vi.fn(async () => true),
  };
  const execution = { sessionId: initial.sessionId, inputId };
  const verifying = mustRead(await f.service.run(execution, {
    action: 'report', activity_id: initial.id, expected_revision: initial.revision, phase: 'verifying', progress: 'Checking',
  }, ports));
  mustRead(await f.service.run(execution, {
    action: 'report', activity_id: initial.id, expected_revision: verifying.revision, phase: 'completed', progress: 'Verified',
    conclusion: 'Saved result', evidence: 'The original evidence is durable',
  }, ports));
  const restarted = createBuddyActivityService();
  expect(await restarted.readStartupProject(initial.sessionId, ports)).toMatchObject({ terminal: true });
  await restarted.recoverDelivery(ports, () => { throw new Error('Delivery was not recovered'); });
  expect(ports.sendStartupContinuation).not.toHaveBeenCalled();
  const { coordination } = checkpointFor(f, initial.id);
  expect(await reviewResult(restarted, f, 'root', initial.id, coordination.runSequence, 'Saved result', ports)).toMatchObject({ ok: true });
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead', message: 'Saved result' }]);
});

it('reuses one activity execution for registered research and changes while preserving the independent Cindy Bot query', async () => {
  expect(projectDisplayNameFromPath('/Users/chenjun/workspaces/cindy/')).toBe('cindy');
  expect(projectDisplayNameFromPath('C:\\work\\my-app\\')).toBe('my-app');
  expect(resolveBuddyProjectDispatchPlan({ kind: 'query', project_path: '/repo/cindy', working_dir: '/repo/cindy/apps' }, 'agent-activity')).toEqual({
    projectDir: '/repo/cindy', isolatedWorktree: false,
  });
  expect(resolveBuddyProjectDispatchPlan({ kind: 'query' }, 'buddy')).toEqual({
    projectDir: null, isolatedWorktree: false,
  });
  expect(resolveBuddyProjectDispatchPlan({ project_path: '/repo/cindy' }, 'agent-activity')).toEqual({
    projectDir: '/repo/cindy', isolatedWorktree: false,
  });

  const f = fixture();
  const dispatchedMessages: string[] = [];
  const dispatchedReplyMeta: unknown[] = [];
  const continuedMessages: string[] = [];
  const continuedReplyMeta: unknown[] = [];
  const ports = {
    ...f.ports,
    dispatch: async (
      input: Extract<BuddyActivityCommand, { action: 'dispatch' }>,
      sessionId: string,
      message: string,
      bind: (id: string) => Promise<void>,
      replyMeta?: Parameters<Parameters<typeof f.service.run>[2]['dispatch']>[4],
    ) => {
      dispatchedMessages.push(message);
      dispatchedReplyMeta.push(replyMeta);
      return f.ports.dispatch(input, sessionId, message, bind, replyMeta);
    },
    sendDuplexContinuation: async ({ childSessionId, message, buddyActivity }: { childSessionId: string; clientId: string; message: string; buddyActivity?: unknown }) => {
      continuedMessages.push(message);
      continuedReplyMeta.push(buddyActivity);
      return { ok: true as const, targetSessionId: childSessionId };
    },
    resolveProjectMeta: async (items: readonly { id: string; sessionId: string | null; projectPath?: string | null }[]) =>
      new Map(items.map(item => [item.id, { projectPath: item.projectPath, projectName: item.projectPath === '/repo/cindy' ? 'Cindy Repo' : 'Fallback' }])),
  };

  expect(await f.service.run({ sessionId: 'lead', requestId: 'bad-wb' }, {
    action: 'dispatch', kind: 'query', key: 'bad', title: 'Bad query', message: 'Inspect',
    project_path: '/repo/cindy', workbench_url: 'http://127.0.0.1:3000/development-workbench?focus=buildr-workbench://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/5f0ef016-d569-4dbf-b5aa-c4655e512979',
  }, ports)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

  const directQuery = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'direct-q' }, {
    action: 'dispatch', kind: 'query', key: 'dq', title: 'Direct project query', message: 'Check README',
    project_path: '/repo/cindy', working_dir: '/repo/cindy/docs',
  }, ports));
  expect(directQuery).toMatchObject({ kind: 'query', projectPath: '/repo/cindy', projectName: 'cindy' });
  const directReview = mustRead(await f.service.run({ sessionId: directQuery.sessionId }, {
    action: 'report', activity_id: directQuery.id, expected_revision: directQuery.revision,
    phase: 'completed', progress: 'Read README', conclusion: 'Direct query answer',
  }, ports));
  expect(directReview.phase).toBe('reviewing');
  expect(f.chat.has(`buddy-activity:result:${directQuery.id}`)).toBe(false);
  const directCheckpoint = checkpointFor(f, directQuery.id, directReview.revision);
  expect(directCheckpoint.message).toContain('Read its conclusion and any evidence with buddy_activity read');
  expect(directCheckpoint.message).not.toContain('Buildr');
  expect(mustRead(await f.service.run({ sessionId: 'lead', coordination: directCheckpoint.coordination }, {
    action: 'publish', activity_id: directQuery.id, expected_revision: directReview.revision,
    conclusion: 'Published direct query answer',
  }, ports)).phase).toBe('completed');
  expect(f.chat.get(`buddy-activity:result:${directQuery.id}`)).toEqual({
    sessionId: 'lead', message: 'Published direct query answer',
  });

  const duplexQuery = mustRead(await f.service.run({
    sessionId: 'lead', requestId: 'Q1', parallelReplyToClientId: 'Q1', duplex: { rootId: 'Q1', inputIds: ['Q1'] },
  }, {
    action: 'dispatch', key: 'q-proj', title: 'Inspect activity routing', message: 'Check buddyActivity.ts',
    project_path: '/repo/cindy', working_dir: '/repo/cindy/apps/desktop',
  }, ports));
  expect(duplexQuery).toMatchObject({ executionScope: 'registered_project', projectPath: '/repo/cindy' });
  expect(dispatchedMessages.at(-1)).toBe('Check buddyActivity.ts');
  expect(dispatchedReplyMeta.at(-1)).toEqual({ activityId: duplexQuery.id, kind: 'project', activityExecution: true });
  const reviewing = mustRead(await f.service.run({ sessionId: duplexQuery.sessionId, inputId: `buddy-activity:dispatch:${duplexQuery.id}` }, {
    action: 'report', activity_id: duplexQuery.id, expected_revision: duplexQuery.revision,
    phase: 'completed', progress: 'Inspected code', conclusion: 'Found 4 guard checks',
  }, ports));
  expect(reviewing.phase).toBe('reviewing');
  expect(f.chat.has(`buddy-activity:result:${duplexQuery.id}`)).toBe(false);

  await f.service.onTerminal({
    sessionId: duplexQuery.sessionId, inputId: `buddy-activity:dispatch:${duplexQuery.id}`,
    senderSessionId: 'lead', outcome: 'completed', blocked: () => false,
  }, ports);
  expect(await reviewResult(f.service, f, 'Q1', duplexQuery.id, reviewing.revision, 'Reviewed: 4 guard checks confirmed', ports)).toMatchObject({ ok: true });
  expect(f.chat.get(`buddy-activity:result:${duplexQuery.id}`)).toEqual({
    sessionId: 'lead', message: 'Reviewed: 4 guard checks confirmed',
  });

  expect(await f.service.appendDuplexGoals({
    id: duplexQuery.id, parentSessionId: 'lead', childSessionId: duplexQuery.sessionId, rootId: 'Q1', inputIds: ['Q2'],
  }, 'Apply the authorized change to register.ts', ports)).toBe(true);
  expect(continuedMessages.at(-1)).toBe('Apply the authorized change to register.ts');
  expect(continuedReplyMeta.at(-1)).toEqual({ activityId: duplexQuery.id, kind: 'project', activityExecution: true });
  const nextRevision = mustRead(await f.service.run({ sessionId: duplexQuery.sessionId }, { action: 'read' }, ports)).revision;
  const secondInputId = `buddy-activity:continue:${duplexQuery.id}:${reviewing.revision + 1}`;
  const verifying = mustRead(await f.service.run({ sessionId: duplexQuery.sessionId, inputId: secondInputId }, {
    action: 'report', activity_id: duplexQuery.id, expected_revision: nextRevision, phase: 'verifying', progress: 'Checking',
  }, ports));
  const round2 = mustRead(await f.service.run({ sessionId: duplexQuery.sessionId, inputId: secondInputId }, {
    action: 'report', activity_id: duplexQuery.id, expected_revision: verifying.revision,
    phase: 'completed', progress: 'Checked register.ts', conclusion: 'Changed lines', evidence: 'Passing check output',
  }, ports));
  expect(round2.phase).toBe('reviewing');
  await f.service.onTerminal({
    sessionId: duplexQuery.sessionId, inputId: secondInputId, senderSessionId: 'lead', outcome: 'completed', blocked: () => false,
  }, ports);
  expect(await reviewResult(f.service, f, 'Q1', duplexQuery.id, round2.revision, 'Round 2 answer', ports)).toMatchObject({ ok: true });

  const duplexProject = mustRead(await f.service.run({
    sessionId: 'lead', requestId: 'Q3', parallelReplyToClientId: 'Q3', duplex: { rootId: 'Q1', inputIds: ['Q3'] },
  }, {
    action: 'dispatch', kind: 'project', key: 'p-proj', title: 'Implement fix', message: 'Edit file',
    project_path: '/repo/cindy',
  }, ports));
  const listed = await f.service.listDuplexProjects('lead', ports, { rootId: 'Q1' });
  expect(listed).toHaveLength(2);
  expect(listed.map(item => ({ id: item.activityId, kind: item.view.kind, projectName: item.view.projectName, sessionId: item.sessionId }))).toEqual(
    expect.arrayContaining([
      { id: duplexQuery.id, kind: 'project', projectName: 'Cindy Repo', sessionId: duplexQuery.sessionId },
      { id: duplexProject.id, kind: 'project', projectName: 'Cindy Repo', sessionId: duplexProject.sessionId },
    ]),
  );
  sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES ('q3-message', 'lead', 'Q3', 'user', '{}', ?, 30)`).run(
    JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId: 'Q1', state: 'completed' } }),
  );
  sqlite.prepare(`UPDATE bot_delegations SET context_refs_json = json_remove(context_refs_json, '$.duplex')
    WHERE child_session_id = ?`).run(duplexProject.sessionId);
  const legacyPorts = { ...ports, restoreDuplexGoals: async (_parent: string, source: string) =>
    source === 'Q3' ? { rootId: 'Q1', inputIds: [source] } : undefined };
  expect(await f.service.listDuplexProjects('lead', legacyPorts, { rootId: 'Q1' })).toEqual(expect.arrayContaining([
    expect.objectContaining({ activityId: duplexProject.id, rootId: 'Q1', sessionId: duplexProject.sessionId }),
  ]));
  expect(await f.service.listDuplexProjects('lead', legacyPorts, { rootId: 'Q3' })).toEqual([]);
  expect(await f.service.listDuplexProjects('lead', legacyPorts, { executionSessionId: duplexProject.sessionId! }))
    .toEqual([expect.objectContaining({ rootId: 'Q1', sessionId: duplexProject.sessionId })]);
  expect(await f.service.listDuplexProjects('lead', legacyPorts, { executionSessionId: 'unknown' })).toEqual([]);


});

it('keeps non-project research and changes in one execution while another activity finishes independently', async () => {
  const f = fixture();
  const sendDuplexContinuation = vi.fn(async ({ childSessionId }: { childSessionId: string; clientId: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, sendDuplexContinuation };
  expect(resolveBuddyProjectDispatchPlan({}, 'agent-activity')).toEqual({ projectDir: null, isolatedWorktree: false });
  const caller = (rootId: string) => ({ sessionId: 'lead', requestId: rootId, parallelReplyToClientId: rootId,
    duplex: { rootId, inputIds: [rootId], laneSessionId: 'lane-' + rootId } });
  const [a, b] = (await Promise.all(['A', 'B'].map(rootId => f.service.run(caller(rootId),
    { action: 'dispatch', key: 'research', title: rootId, message: 'Find the details' }, ports)))).map(mustRead);
  const first = a!;
  const sibling = b!;
  expect(first.sessionId).not.toBe(sibling.sessionId);
  const supplement = { id: first.id, parentSessionId: 'lead', childSessionId: first.sessionId, rootId: 'A', inputIds: ['A2'] };
  expect(await f.service.appendDuplexGoals(supplement, 'Update the requested file too.', ports, undefined,
    { expectedRevision: first.revision })).toBe(true);
  expect(sendDuplexContinuation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ childSessionId: first.sessionId }));
  const stale = await f.service.run({ sessionId: first.sessionId, inputId: 'buddy-activity:dispatch:' + first.id },
    { action: 'report', activity_id: first.id, expected_revision: first.revision, phase: 'completed',
      progress: 'Read', conclusion: 'Earlier research' }, ports);
  expect(stale).toMatchObject({ ok: false });
  const bInput = 'buddy-activity:dispatch:' + sibling.id;
  const bReview = mustRead(await f.service.run({ sessionId: sibling.sessionId, inputId: bInput },
    { action: 'report', activity_id: sibling.id, expected_revision: sibling.revision, phase: 'completed',
      progress: 'Read', conclusion: 'Independent result' }, ports));
  await f.service.onTerminal({ sessionId: sibling.sessionId, inputId: bInput, senderSessionId: 'lead',
    outcome: 'completed', blocked: () => false }, ports);
  const report = checkpointFor(f, sibling.id, bReview.revision);
  const unchecked = await f.service.run({ sessionId: 'lead', coordination: report.coordination,
    duplex: { rootId: 'B', inputIds: [], laneSessionId: report.sessionId } },
    { action: 'publish', activity_id: sibling.id, expected_revision: bReview.revision, conclusion: 'Reviewed B' }, ports);
  expect(unchecked).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  expect(await reviewResult(f.service, f, 'B', sibling.id, bReview.revision, 'Reviewed B', ports)).toMatchObject({ ok: true });
  const [{ clientId: aInput }] = sendDuplexContinuation.mock.calls[0]!;
  const aExecution = { sessionId: first.sessionId, inputId: aInput };
  const aCurrent = mustRead(await f.service.run(aExecution, { action: 'read' }, ports));
  const verifying = mustRead(await f.service.run(aExecution, { action: 'report', activity_id: first.id,
    expected_revision: aCurrent.revision, phase: 'verifying', progress: 'Verify file' }, ports));
  const aReview = mustRead(await f.service.run(aExecution, { action: 'report', activity_id: first.id,
    expected_revision: verifying.revision, phase: 'completed', progress: 'Updated file', conclusion: 'Changes complete',
    evidence: 'Verified file contents' }, ports));
  await f.service.onTerminal({ sessionId: first.sessionId, inputId: aInput, senderSessionId: 'lead',
    outcome: 'completed', blocked: () => false }, ports);
  expect(await reviewResult(f.service, f, 'B', first.id, aReview.revision, 'Wrong activity', ports)).toMatchObject({ ok: false });
  expect(await reviewResult(f.service, f, 'A', first.id, aReview.revision, 'Reviewed A', ports)).toMatchObject({ ok: true });
  expect([...f.chat.values()].map(result => result.message)).toEqual(['Reviewed B', 'Reviewed A']);
});

it('migrates a pending canonical checkpoint to the owning activity and refuses dispatch while archived', async () => {
  const f = fixture();
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } }, { action: 'dispatch', key: 'legacy', title: 'Previous work', message: 'Read A' }, f.ports));
  const inputId = 'buddy-activity:dispatch:' + activity.id;
  const reviewing = mustRead(await f.service.run({ sessionId: activity.sessionId, inputId }, {
    action: 'report', activity_id: activity.id, expected_revision: activity.revision, phase: 'completed',
    progress: 'Completed', conclusion: 'Existing result',
  }, f.ports));
  const clientId = BUDDY_ACTIVITY_CHECKPOINT_PREFIX + activity.id + ':' + reviewing.revision;
  const coordination = { delegationId: 'activity:' + activity.id, runSequence: reviewing.revision, senderSessionId: activity.sessionId };
  expect(await readBuddyActivityCheckpoint(db, 'lead', clientId, coordination)).toBe('covered');
  const ports = { ...f.ports, readDuplexTerminal: async () => 'completed' as const };
  await f.service.recoverDelivery(ports, () => { throw new Error('Legacy migration failed'); });
  expect(checkpointFor(f, activity.id).sessionId).toBe('lane-A');
  expect(await readBuddyActivityCheckpoint(db, 'lane-A', clientId, coordination)).toBe('ready');
  sqlite.exec("UPDATE messages SET agent_meta = json_set(agent_meta, '$.agentBotArchivedAt', 2) WHERE id = 'root-A'");
  expect(await readBuddyActivityCheckpoint(db, 'lane-A', clientId, coordination)).toBe('recipient-changed');
  expect(await f.service.blockCheckpointDispatch('lane-A', clientId, coordination, ports)).toBe(true);
  expect(f.chat.size).toBe(0);
  sqlite.exec("UPDATE messages SET agent_meta = json_remove(agent_meta, '$.agentBotArchivedAt') WHERE id = 'root-A'");
  expect((await f.service.listDuplexProjects('lead', ports, { rootId: 'A' }))[0]?.view.phase).toBe('failed');
});

it.each(['matching report', 'ordinary supplement', 'different lane', 'failed report', 'native failure'] as const)(
  'scopes closeout resumption to the exact successful handoff after a %s', async scenario => {
    const f = fixture();
    const resumeDuplexCloseout = vi.fn<NonNullable<typeof f.ports.resumeDuplexCloseout>>();
    const sendDuplexContinuation = vi.fn(async ({ childSessionId }: { childSessionId: string; clientId: string; internalInstruction?: true }) =>
      ({ ok: true as const, targetSessionId: childSessionId }));
    const ports = { ...f.ports, sendDuplexContinuation, resumeDuplexCloseout };
    const rootId = 'A';
    const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: rootId,
      duplex: { rootId, inputIds: [rootId], laneSessionId: 'lane-A' } },
    { action: 'dispatch', key: 'closeout-return', title: 'Project work', message: 'Inspect A' }, ports));
    const terminal = { sessionId: activity.sessionId, senderSessionId: 'lead', outcome: 'completed' as const, blocked: () => false };
    const execution = { sessionId: activity.sessionId, inputId: 'buddy-activity:dispatch:' + activity.id };
    const reported = mustRead(await f.service.run(execution, { action: 'report', activity_id: activity.id,
      expected_revision: activity.revision, phase: 'completed', progress: 'Done', conclusion: 'First result' }, ports));
    await f.service.onTerminal({ ...terminal, inputId: execution.inputId }, ports);
    const delivered = mustRead(await reviewResult(f.service, f, rootId, activity.id, reported.revision, 'Reviewed A', ports));
    const target = { id: activity.id, parentSessionId: 'lead', childSessionId: activity.sessionId, rootId, inputIds: [] };
    const authorization = { closeoutId: 'owner-closeout', laneSessionId: scenario === 'different lane' ? 'lane-B' : 'lane-A',
      permissionMode: 'ask', sourceClientId: 'owner-finish' };
    await expect(f.service.appendDuplexGoals(target, 'Finish original project', ports, undefined,
      { forceContinue: true, expectedRevision: delivered.revision, closeoutAuthorization: authorization })).resolves.toBe(true);
    const assigned = mustRead(await f.service.run({ sessionId: activity.sessionId }, { action: 'read' }, ports));
    if (scenario === 'ordinary supplement') {
      await expect(f.service.appendDuplexGoals({ ...target, inputIds: ['new-goal'] }, 'Add new project work', ports, undefined,
        { expectedRevision: assigned.revision })).resolves.toBe(true);
      expect(sendDuplexContinuation.mock.calls.at(-1)![0].internalInstruction).toBeUndefined();
    }
    const inputId = sendDuplexContinuation.mock.calls.at(-1)![0].clientId;
    const child = { ...execution, inputId };
    const current = mustRead(await f.service.run(child, { action: 'read' }, ports));
    const report = { action: 'report' as const, activity_id: activity.id, expected_revision: current.revision,
      phase: scenario === 'failed report' ? 'failed' as const : 'completed' as const,
      progress: 'Final check', conclusion: 'Project closeout result', evidence: 'Reviewed task record' };
    const final = mustRead(await f.service.run(child, report, ports));
    expect(resumeDuplexCloseout).not.toHaveBeenCalled();

    const recoveredService = createBuddyActivityService();
    await recoveredService.onTerminal({ ...terminal, inputId, outcome: scenario === 'native failure' ? 'failed' : 'completed' }, ports);
    const clientId = BUDDY_ACTIVITY_CHECKPOINT_PREFIX + activity.id + ':' + final.revision;
    if (scenario !== 'matching report') {
      expect(resumeDuplexCloseout).not.toHaveBeenCalled();
      expect(f.input.get(clientId)?.sessionId).toBe('lane-A');
      return;
    }

    const coordination = { delegationId: 'activity:' + activity.id, senderSessionId: activity.sessionId, runSequence: final.revision };
    expect(resumeDuplexCloseout).toHaveBeenCalledExactlyOnceWith({ authorization, parentSessionId: 'lead', rootId,
      activityId: activity.id, clientId, coordination }, expect.any(Function));
    expect(f.input.has(clientId)).toBe(false);
    expect(await readBuddyActivityCheckpoint(db, 'lane-A', clientId, coordination)).toBe('ready');
    await expect(recoveredService.run({ sessionId: 'lead', coordination, duplex: { rootId, inputIds: [], laneSessionId: 'lane-A' } },
      { action: 'publish', activity_id: activity.id, expected_revision: final.revision, conclusion: 'Verified project closeout' }, ports))
      .resolves.toMatchObject({ ok: true, activity: { publicationReceipt: { state: 'delivered' } } });
    await recoveredService.recoverDelivery(ports, () => { throw new Error('Unexpected recovery error'); });
    expect(resumeDuplexCloseout).toHaveBeenCalledTimes(1);
  },
);

it('does not use an ordinary turn answer to auto-admit a stopped closeout', async () => {
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES ('lane','bot','active','Closeout');
    INSERT INTO bot_session_links(session_id,bot_id,role,route_key) VALUES ('lane','bot','thread','agent-bot-activity:lead:A');`);
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('request','lead','finish','user','{}',?,20)`).run(JSON.stringify({
    buddyParallel: { surface: 'agent-duplex', rootId: 'A', state: 'running',
      targets: [{ rootId: 'A', state: 'running', intent: 'closeout' }] },
  }));
  const hasAnswer = vi.fn(async () => true);
  const result = await collectAgentBotStartupWork({ db, assertCurrent() {} }, 30, new Map(),
    { reconcile: async () => undefined, hasAnswer, isShadowed: () => false });
  expect(hasAnswer).not.toHaveBeenCalled();
  expect(result.finished.size).toBe(0);
  expect(result.pending.get(agentBotActivityRouteKey('lead', 'A'))?.inputs)
    .toEqual([{ id: 'finish', rootId: 'A' }]);
});

it('uses the same owner update for two sequential reports and closes out while keeping both executions active', async () => {
  const f = fixture();
  const resumeDuplexCloseout = vi.fn<NonNullable<typeof f.ports.resumeDuplexCloseout>>();
  const sendDuplexContinuation = vi.fn<NonNullable<Parameters<typeof f.service.appendDuplexGoals>[2]['sendDuplexContinuation']>>(async ({ childSessionId }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, sendDuplexContinuation, resumeDuplexCloseout };
  const rootId = 'A';
  const duplex = { rootId, inputIds: [rootId], laneSessionId: 'lane-A' };
  const authorization = { closeoutId: 'one-closeout', laneSessionId: 'lane-A', permissionMode: 'ask', sourceClientId: 'finish' };
  const report = async (id: string, sessionId: string, inputId: string, expected_revision: number) => {
    const result = mustRead(await f.service.run({ sessionId, inputId }, {
      action: 'report', activity_id: id, expected_revision, phase: 'completed', progress: 'Done',
      conclusion: 'Project work verified', evidence: 'Checked delivery',
    }, ports));
    await f.service.onTerminal({ sessionId, inputId, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
    return result;
  };

  const projects = [];
  for (const key of ['first', 'second']) {
    const execution = mustRead(await f.service.run({ sessionId: 'lead', requestId: rootId, duplex },
      { action: 'dispatch', key, title: key, message: 'Complete project work' }, ports));
    const initial = await report(execution.id, execution.sessionId, 'buddy-activity:dispatch:' + execution.id, execution.revision);
    projects.push(mustRead(await reviewResult(f.service, f, rootId, execution.id, initial.revision, 'Reviewed ' + key, ports)));
  }
  const authoredText = '现在授权两个原执行完成项目收尾';
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('finish','lead','finish','user',?,?,20)`).run(JSON.stringify({ text: authoredText, replyQuote: { clientId: 'result' } }), JSON.stringify({
    buddyParallel: { surface: 'agent-duplex', rootId, state: 'completed',
      targets: [{ rootId, state: 'completed', intent: 'closeout_only' }] },
  }));
  for (const project of projects) {
    expect(await f.service.appendDuplexGoals({
      id: project.id, parentSessionId: 'lead', childSessionId: project.sessionId, rootId, inputIds: [], sourceClientId: 'finish',
    }, 'Finish this project', ports, undefined, {
      forceContinue: true, expectedRevision: project.revision, closeoutAuthorization: authorization,
    })).toBe(true);
    const sent = sendDuplexContinuation.mock.calls.at(-1)![0];
    const inputId = sent.clientId;
    expect(sent.internalInstruction).toBe(true);
    const ownerRequest = { parentSessionId: 'lead', childSessionId: project.sessionId, activityId: project.id,
      rootId, sourceClientId: 'finish', permissionMode: 'ask', authoredText };
    const ledger = { db, assertCurrent: () => undefined };
    expect((await readAgentBotGoalVersion(ledger, 'lead', rootId))?.id).toBe(ownerRequest.sourceClientId);
    expect(await readAgentBotContinuationOwnerText(ledger, { ...ownerRequest, clearedAt: null })).toBe(authoredText);
    const receipt = agentBotContinuationReviewReceipt({
      ...sent, activityId: sent.buddyActivity?.activityId, permissionMode: 'ask',
    }, ownerRequest);
    expect(verifiedOwnerRequestText(receipt)).toBeUndefined();
    expect(receipt.activityContinuation).toEqual(ownerRequest);
    expect(await isCurrentAgentBotContinuationReview(db, inputId, ownerRequest)).toBe(true);
    expect(await isCurrentAgentBotContinuationReview(db, inputId, { ...ownerRequest, rootId: 'other' })).toBe(false);
    expect(await isCurrentAgentBotContinuationReview(db, inputId, { ...ownerRequest, sourceClientId: 'superseded' })).toBe(false);
    const assignment = mustRead(await f.service.run({ sessionId: project.sessionId, inputId }, { action: 'read' }, ports));
    const final = await report(project.id, project.sessionId, inputId, assignment.revision);
    const checkpoint = resumeDuplexCloseout.mock.calls.at(-1)![0];
    expect(checkpoint).toMatchObject({ authorization, rootId, activityId: project.id });
    expect(await readBuddyActivityCheckpoint(db, 'lane-A', checkpoint.clientId, checkpoint.coordination)).toBe('ready');
    expect(await f.service.run({ sessionId: 'lead', coordination: checkpoint.coordination, duplex },
      { action: 'publish', activity_id: project.id, expected_revision: final.revision, conclusion: 'Verified closeout' }, ports))
      .toMatchObject({ ok: true, activity: { publicationReceipt: { state: 'delivered' } } });
  }
  expect(resumeDuplexCloseout.mock.calls.map(([checkpoint]) => checkpoint.activityId)).toEqual(projects.map(project => project.id));

  const reviewed = await f.service.listDuplexProjects('lead', ports, { rootId });
  expect(reviewed).toHaveLength(2);
  expect(reviewed.every(project => project.view.phase === 'completed' && project.delivery)).toBe(true);
  const owner = { db, client: { drizzle: db } as unknown as DbClient, assertCurrent: () => undefined };
  expect(await updateAgentBotInput(owner, 'lead', rootId, meta => patchAgentBotTarget(meta, rootId, { state: 'completed' }))).toBe(true);
  const replyId = 'two-project-closeout';
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, 'lead', ?, 'assistant', '"Both projects closed"', ?, 40)`)
    .run(replyId, replyId, JSON.stringify({ turnCompleted: true, buddyParallel: {
      surface: 'agent-duplex', rootId, state: 'completed', messageKind: 'closeout',
    } }));
  const readInbox = () => readAgentBotActivityInbox(db, { sessionId: 'lead', rootId }, { botId: 'bot', clearedAt: null }, [], () => false);
  const [item] = await readInbox();
  const receipt: AgentBotActivityCloseout = { id: authorization.closeoutId, updatedAt: item!.updatedAt,
    inputRevision: item!.inputRevision!, mode: 'agent', phase: 'completed', items: [] };
  const guard = { clearedAt: null, botId: 'bot', inputRevision: receipt.inputRevision, replyId, beforeWrite() {},
    executions: reviewed.map(({ activityId, sessionId, view }) => ({ activityId, sessionId, revision: view.revision })) };
  const setRevision = sqlite.prepare('UPDATE bot_delegations SET run_sequence = ? WHERE id = ?');
  const second = reviewed[1]!;
  setRevision.run(second.view.revision + 1, 'activity:' + second.activityId);
  expect(await writeAgentBotActivityCloseout(owner, 'lead', rootId, receipt, guard)).toBe(false);
  setRevision.run(second.view.revision, 'activity:' + second.activityId);
  expect(await writeAgentBotActivityCloseout(owner, 'lead', rootId, receipt, guard)).toBe(true);
  expect((await readInbox())[0]).toMatchObject({ canSupplement: true, closeout: { phase: 'completed' } });
  for (const project of projects) {
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get(project.sessionId)).toBe('active');
  }
});

it.each(['terminal error', 'restart'])('keeps a successful execution reviewable after a checkpoint %s', async (interruption) => {
  const f = fixture();
  const send = vi.fn(f.ports.send);
  const notify = vi.fn(f.ports.publish);
  const ports = { ...f.ports, send, publish: notify };
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] },
  }, { action: 'dispatch', key: 'retain-result', title: 'Previous work', message: 'Read A' }, ports));
  const execution = { sessionId: activity.sessionId, inputId: 'buddy-activity:dispatch:' + activity.id };
  const reported = mustRead(await f.service.run(execution, {
    action: 'report', activity_id: activity.id, expected_revision: activity.revision, phase: 'completed',
    progress: 'Work complete', conclusion: 'Changes complete', evidence: 'Verified saved output',
  }, ports));
  await f.service.onTerminal({ ...execution, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  const checkpoint = checkpointFor(f, activity.id, reported.revision);
  const recover = () => f.service.recoverDelivery({
    ...ports, readInputReceipt: async () => 'accepted',
  }, () => { throw new Error('Checkpoint recovery failed'); });
  if (interruption === 'restart') await recover();
  else await f.service.onTerminal({ ...checkpoint, inputId: checkpoint.clientId, outcome: 'failed', blocked: () => false }, ports);
  await recover();

  expect(send).toHaveBeenCalledOnce();
  expect(f.chat.size).toBe(0);
  expect(await readBuddyActivityCheckpoint(db, checkpoint.sessionId, checkpoint.clientId, checkpoint.coordination)).toBe('covered');
  expect(await reviewResult(f.service, f, 'A', activity.id, reported.revision, 'Stale review', ports))
    .toMatchObject({ ok: false });
  const followUp = { sessionId: 'lead', requestId: 'check-saved-result',
    duplex: { rootId: 'A', inputIds: ['check-saved-result'], laneSessionId: checkpoint.sessionId } };
  const current = await f.service.run(followUp, { action: 'read', activity_id: activity.id }, ports);
  expect(current).toMatchObject({ ok: true, activity: {
    phase: 'reviewing', sessionId: activity.sessionId, conclusion: 'Changes complete', evidence: 'Verified saved output',
  } });
  const publish = { action: 'publish' as const, activity_id: activity.id,
    expected_revision: mustRead(current).revision, conclusion: 'Reviewed the saved output' };
  expect(await f.service.run({ ...followUp, duplex: { ...followUp.duplex, rootId: 'B' } }, publish, ports))
    .toMatchObject({ ok: false });
  expect(await f.service.run(followUp, publish, ports)).toMatchObject({ ok: true, activity: { phase: 'completed' } });
  expect(await f.service.run(followUp, publish, ports)).toMatchObject({ ok: true });
  expect([...f.chat.values()].map(({ message }) => message).filter(message => message === publish.conclusion))
    .toEqual([publish.conclusion]);
  expect(notify).toHaveBeenCalledExactlyOnceWith('lead', 'buddy-activity:result:' + activity.id, publish.conclusion,
    expect.any(Function), 'A', { rootId: 'A', inputIds: ['A'], turnId: 'check-saved-result' });
  expect(f.starts).toEqual([activity.sessionId]);
  expect(send).toHaveBeenCalledOnce();
});

it('reads a sealed public verification result only in the matching activity and confirmation turn', async () => {
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,'lead',?,'assistant',?,?,100)`);
  const post = (id: string, rootId: string, turnId: string, botPrivateReply = false) => {
    const clientId = 'buddy-activity:result:' + id;
    insert.run(clientId, clientId, id, JSON.stringify({ turnCompleted: true, botPrivateReply,
      buddyParallel: { surface: 'agent-duplex', rootId, turnId, messageKind: 'delivery', inputIds: ['old'] } }));
  };
  post('72', 'activity', 'confirm');
  post('other activity', 'sibling', 'confirm');
  post('private delivery', 'activity', 'confirm', true);
  const owner = { db, assertCurrent() {} };
  expect(await readActivityTurnPosts(owner, 'lead', 'activity', 'confirm'))
    .toEqual([{ content: '72', messageKind: 'delivery', formalDelivery: 1 }]);
  expect(await readActivityTurnPosts(owner, 'lead', 'activity', 'another-request')).toEqual([]);
});

it('surfaces an actionable reminder when receipt collection also ends without a receipt', async () => {
  const f = fixture();
  const sendDuplexContinuation = vi.fn(async ({ childSessionId }: { childSessionId: string; clientId: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, sendDuplexContinuation };
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } }, { action: 'dispatch', key: 'recover', title: 'Previous work', message: 'Read A' }, ports));
  const terminal = async (inputId: string) => f.service.onTerminal({ sessionId: activity.sessionId, inputId,
    senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  await terminal('buddy-activity:dispatch:' + activity.id);
  expect(await continueCheckpoint(f.service, f, 'A', activity.id, activity.sessionId, 'Collect receipt', ports)).toBe(true);
  await terminal(sendDuplexContinuation.mock.calls[0]![0].clientId);
  expect(f.input.size).toBe(1);
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead',
    message: expect.stringContaining(activity.sessionId) }]);
  expect(mustRead(await f.service.run({ sessionId: activity.sessionId }, { action: 'read' }, ports)).phase).toBe('failed');
});

it('pins legacy parallel dispatch to HEAD while Agent Bot activities use the existing workspace', async () => {
  const dispatch = { kind: 'project', project_path: '/registered', working_dir: '/registered/apps' } as const;
  const resolveCommit = vi.fn(async () => 'a'.repeat(40));
  await expect(resolveBuddyProjectWorktreeBase(resolveBuddyProjectDispatchPlan(dispatch, 'parallel'), '/registered', resolveCommit))
    .resolves.toBe('a'.repeat(40));
  expect(resolveCommit).toHaveBeenCalledExactlyOnceWith('/registered', 'HEAD');
  await expect(resolveBuddyProjectWorktreeBase(resolveBuddyProjectDispatchPlan(dispatch, 'agent-activity'), '/registered', resolveCommit))
    .resolves.toBeNull();
  await expect(resolveBuddyProjectWorktreeBase(resolveBuddyProjectDispatchPlan({ ...dispatch, kind: 'query' }, 'parallel'), '/registered', resolveCommit))
    .resolves.toBeNull();
  expect(resolveCommit).toHaveBeenCalledTimes(1);
});


it('retains the source activity pointer without copying prior turns or attachments and honors an explicit quote', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at, rewind_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const rootId = 'buddy-parallel:24dffb65-source';
  const newId = '353e8102';
  const ownerText = '评估顶部 Bot 卡片\n' + 'The exact constraints from the owner. '.repeat(100);
  const answer = '卡片评估结论\n' + 'The full answer with the original findings. '.repeat(100);
  const meta = { rootId, state: 'completed', surface: 'agent-duplex' };
  put.run('1', 'lead', rootId, 'user', JSON.stringify({ text: ownerText, duplexAttachments: [
    { name: 'card.png', url: 'cindy-media://original' },
  ] }), JSON.stringify({ buddyParallel: meta }), 21, null);
  put.run('2', 'lead', 'reply-first', 'assistant', answer,
    JSON.stringify({ turnCompleted: true, buddyParallel: { ...meta, inputIds: [rootId] } }), 22, null);
  put.run('3', 'lead', 'prior-follow-up', 'user', JSON.stringify({ text: '保留会话标题' }), JSON.stringify({ buddyParallel: meta }), 23, null);
  put.run('4', 'lead', 'reply-second', 'assistant', '标题保留',
    JSON.stringify({ turnCompleted: true, buddyParallel: { ...meta, inputIds: ['prior-follow-up'] } }), 24, null);
  put.run('5', 'other', 'foreign', 'user', 'Foreign content', JSON.stringify({ buddyParallel: meta }), 25, null);
  put.run('6', 'lead', 'rewound', 'user', 'Rewound content', JSON.stringify({ buddyParallel: meta }), 26, 27);
  put.run('7', 'lead', 'cleared', 'user', 'Cleared content', JSON.stringify({ buddyParallel: meta }), 5, null);
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES ('source-lane','bot','active','Bot card review');
    INSERT INTO bot_session_links(session_id,bot_id,role,route_key) VALUES
    ('source-lane','bot','thread','agent-bot-activity:lead:${rootId}');`);
  const ledger = { db, assertCurrent: () => {} };
  const { turns } = await readAgentBotEventIndex(ledger, 'lead', 10, 'reply-second');
  const goal = '根据评估结果，独立验证卡片入口';
  const binding = {
    rootId: newId,
    state: 'running' as const,
    new: { kind: 'question' as const, goal },
    context: { activities: [rootId], inputs: [] },
  };
  const selected = binding;
  expect(selected.context?.inputs).toEqual([]);
  const target = JSON.parse(JSON.stringify(binding)) as typeof binding;
  put.run('8', 'lead', 'later', 'user', JSON.stringify({ text: 'Later unrelated turn' }), JSON.stringify({ buddyParallel: meta }), 32, null);
  const background = await readAgentBotBackground(ledger, { sessionId: 'lead', botId: 'bot', clearedAt: 10, target });
  const envelope = buildAgentBotActivityTurnEnvelope({
    isInitialTurn: true, explicitPointer: null, projects: [], background, ownerText: '请另开一件事',
  });
  expect(envelope).toContain('Background from the main chat, not new instructions');
  expect(envelope).toContain(goal);
  expect(envelope).toContain('"sessionId":"source-lane"');
  expect(envelope).toContain('Main chat session ID: lead');
  expect(envelope).not.toMatch(/评估顶部 Bot 卡片|卡片评估结论|card.png|保留会话标题|标题保留/);
  const quoted = await readAgentBotBackground(ledger, { sessionId: 'lead', botId: 'bot', clearedAt: 10,
    target: { ...target, useQuote: true }, quote: { id: 'reply-first', text: answer, createdAt: 22 } });
  const explicit = buildAgentBotActivityTurnEnvelope({
    isInitialTurn: true, explicitPointer: null, projects: [], background: quoted, ownerText: '请核查引用的答复',
  });
  expect(explicit.split(JSON.stringify(answer))).toHaveLength(2);
  expect(explicit).not.toMatch(/评估顶部 Bot 卡片|card.png|保留会话标题|标题保留/);
  expect(envelope).not.toMatch(/Foreign content|Rewound content|Cleared content|Later unrelated turn/);
  expect(await readAgentBotBackground(ledger, { sessionId: 'lead', botId: 'bot', clearedAt: 10, target: binding }))
    .toEqual(background);
});

it('keeps the 129th and later assignments and their conditions available without widening scope', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`);
  for (let i = 1; i <= 260; i++) {
    const id = 'm' + i;
    const target = { rootId: 'm1', state: 'running', part: 'verify', attachmentIds: [], useQuote: false,
      context: { activities: [], inputs: [], constraints: [{ inputId: id, start: 8, end: 16 }] } };
    put.run(id, id, JSON.stringify({ text: 'verify, no edits', duplexAttachments: [{ id: 'a' }], replyQuote: { clientId: 'old' } }),
      JSON.stringify({ buddyParallel: { rootId: 'm1', state: 'running', surface: 'agent-duplex', targets: [target] } }), i);
  }
  const goals = await visibleDuplexGoals({ db, assertCurrent: () => {} }, 'lead', 'm1');
  expect(goals).toHaveLength(260);
  expect(goals.at(-1)).toMatchObject({ id: 'm260', text: 'verify', constraints: ['no edits'], files: [], quotedClientId: undefined });
});

it('recovers the receiving activity’s goal from its persisted receipt binding', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  const activity = 'verification-root';
  const initialTask = 'When the instrument reading arrives, verify its capitalization.';
  const correctedTask = 'Report the verified reading on the main chat.';
  const otherTask = 'Other activity instruction';
  const evidence = 'The instrument reading is Blue-42.';
  put.run('1', 'split-goal', 'user', initialTask + '\n' + otherTask, JSON.stringify({ buddyParallel: {
    rootId: 'other-root', state: 'completed', surface: 'agent-duplex', targets: [
      { rootId: 'other-root', state: 'completed', part: otherTask },
      { rootId: activity, state: 'completed', part: initialTask },
    ],
  } }), 10);
  put.run('2', 'correction', 'user', correctedTask, JSON.stringify({ buddyParallel: {
    rootId: activity, state: 'completed', surface: 'agent-duplex',
  } }), 11);
  put.run('3', 'source-publication', 'assistant', evidence, JSON.stringify({ buddyParallel: {
    rootId: 'reading-root', state: 'completed', surface: 'agent-duplex',
  } }), 12);

  const target = {
    rootId: activity, rootInputId: 'split-goal', receiptTargetInputId: 'correction', state: 'running' as const,
    context: { activities: [], inputs: [], messages: ['source-publication'] },
  };
  const ledger = { db, assertCurrent: () => {} };
  const background = await readAgentBotBackground(ledger, { sessionId: 'lead', botId: 'bot', clearedAt: null, target });
  expect(background?.turns.map(turn => [turn.rootId, turn.inputId, turn.ownerText])).toEqual([
    [activity, 'split-goal', initialTask], [activity, 'correction', correctedTask],
  ]);
  expect(background?.messages).toMatchObject([{ id: 'source-publication', text: evidence }]);
  const publish = (id: string, rootId: string, inputId: string, turnCompleted: boolean, privateReply = false) =>
    put.run(id, id, 'assistant', 'Prior conclusion ' + id, JSON.stringify({ turnCompleted, botPrivateReply: privateReply,
      buddyParallel: { rootId, inputIds: [inputId], state: 'completed', surface: 'agent-duplex' },
    }), 13);
  publish('verified', activity, 'correction', true);
  publish('other', 'other-root', 'correction', true);
  publish('older', activity, 'split-goal', true);
  publish('draft', activity, 'correction', false);
  publish('internal', activity, 'correction', true, true);
  const alreadySelected = await readAgentBotBackground(ledger, {
    sessionId: 'lead', botId: 'bot', clearedAt: null,
    target: { ...target, context: { ...target.context, turns: [{ rootId: activity, inputId: 'correction' }] } },
  });
  expect(alreadySelected?.turns.filter(turn => turn.inputId === 'correction')).toMatchObject([
    { answerId: 'verified', answer: 'Prior conclusion verified' },
  ]);
});

it('keeps activity counts and receipts independent when one input has two targets', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`);
  const primary = { rootId: 'A', state: 'running', part: 'Finish A' };
  const second = { rootId: 'B', state: 'running', part: 'Handle B separately', new: { kind: 'question', goal: 'Second goal' } };
  put.run('1', 'A', '{}', JSON.stringify({ buddyParallel: { ...primary, state: 'completed', surface: 'agent-duplex' } }), 10);
  put.run('2', 'B', '{}', JSON.stringify({ buddyParallel: { ...primary, surface: 'agent-duplex', targets: [primary, second] } }), 11);
  const owner = { db, client: { drizzle: db } as unknown as DbClient, assertCurrent: () => {} };
  const read = () => readParallelBuddyMeta((sqlite.prepare("SELECT agent_meta FROM messages WHERE id = '2'").get() as { agent_meta: string }).agent_meta);
  const list = () => readAgentBotActivityInbox(db, { sessionId: 'lead' }, { botId: 'bot', clearedAt: null }, [], () => false);
  expect((await list()).map(row => [row.rootId, row.state, row.canSupplement])).toEqual([
    ['B', 'running', true], ['A', 'running', true],
  ]);
  expect(await updateAgentBotInput(owner, 'lead', 'B', value => patchAgentBotTarget(value, 'A', { state: 'completed' }))).toBe(true);
  expect(read()?.state).toBe('running');
  expect((await list()).map(row => [row.rootId, row.state])).toEqual([['B', 'running'], ['A', 'completed']]);
  const [failure, continuation] = await Promise.all([
    updateAgentBotInput(owner, 'lead', 'B', value => patchAgentBotTarget(value, 'B', { state: 'failed' })),
    updateAgentBotInput(owner, 'lead', 'B', value => patchAgentBotTarget(value, 'A', { state: 'interrupted' })),
  ]);
  expect([failure, continuation]).toEqual([true, false]);
  expect(read()).toMatchObject({ state: 'failed', targets: [{ state: 'completed' }, { state: 'failed', new: second.new }] });
  expect(await updateAgentBotInput(owner, 'lead', 'B', value => patchAgentBotTarget(value, 'B', { state: 'completed' }))).toBe(false);
  expect(agentBotAnswerId('B', 'A', 'A')).toBe('buddy-parallel-answer:B');
  expect(agentBotAnswerId('B', 'B', 'A')).toBe('buddy-parallel-answer:B:B');
  const completeRetry = (rootId: string) =>
    updateAgentBotInput(owner, 'lead', 'B', value => patchAgentBotTarget(value, rootId, { state: 'completed' }, 'failed'));
  expect(await completeRetry('A')).toBe(false);
  expect(await completeRetry('B')).toBe(true);
  expect(await completeRetry('B')).toBe(false);
  expect((await list()).map(row => [row.rootId, row.state])).toEqual([['B', 'completed'], ['A', 'completed']]);
});

it('preserves quoted and cross-activity text and replaces the oldest originals under pressure', () => {
  const original = 'full quoted text '.repeat(250);
  const compose = (turns: Array<{ rootId: string; inputId: string; ownerText: string }>, goal?: string) =>
    buildAgentBotActivityTurnEnvelope({ isInitialTurn: Boolean(goal), explicitPointer: 'quote', projects: [],
      ownerText: 'Combined owner message', part: 'Check only the build',
      background: { sessionId: 'lead', sources: [{ rootId: 'another', sessionId: 'lane' }], goal, turns,
        quote: { id: 'quote', text: original } } });
  expect(compose([], 'Brand new goal')).toContain('Activity goal: Brand new goal');
  const appendix = compose([{ rootId: 'another', inputId: 'recent', ownerText: 'Cross-activity details' }]);
  expect(appendix).toContain('Cross-activity details');
  expect(appendix).toContain(original);
  expect(appendix).toContain('Assigned request slice (from a multi-intent user message; carry out only this slice):\nCheck only the build');
  expect(appendix).not.toContain('Combined owner message');
  const over = compose([
    { rootId: 'another', inputId: 'earliest', ownerText: 'x'.repeat(AGENT_BOT_BACKGROUND_BUDGET) },
    { rootId: 'another', inputId: 'recent', ownerText: 'Recent full text' },
  ]);
  expect(over).toContain('Original text: session lead, message earliest');
  expect(over).toContain('Recent full text');
  expect(over).toContain(original);
  expect(over.length).toBeLessThan(AGENT_BOT_BACKGROUND_BUDGET);
});


it('pages bound owner turns and sealed publications without recovering lane drafts', async () => {
  const write = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at, rewind_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const put = (id: string, role: string, body: unknown, meta: object, session = 'lead', at = 12, rewind = null) =>
    write.run(session + ':' + id, session, id, role, JSON.stringify(body), JSON.stringify(meta), at, rewind);
  const binding = (rootId: string, fields: object = {}) =>
    ({ rootId, state: 'completed', surface: 'agent-duplex', ...fields });
  const user = (root: string) => ({ buddyParallel: binding(root) });
  const reply = (root: string, source: string, inputIds: string[] = [source]) =>
    ({ buddyParallel: binding(root, { inputIds }), replyToClientId: source, turnCompleted: true });
  const files = { text: '', images: [{ url: 'cindy-media://picture' }], files: [{ name: 'brief.pdf', path: '/fixtures/brief.pdf' }] };
  const structured = '{"action":"publish","text":"user requested JSON","coverage":[]}';
  put('a', 'user', files, user('a'));
  put('b', 'user', { text: 'A separate activity' }, user('b'));
  put('multi', 'user', { text: 'One original', replyQuote: { clientId: 'b', role: 'user', excerpt: 'A separate activity' } }, {
    buddyParallel: binding('a', { targets: [{ rootId: 'a', state: 'completed' }, { rootId: 'b', state: 'completed' }] }),
  });
  put('quote-detached', 'user', { text: 'Independent reply', replyQuote: { clientId: 'a' } }, user('quote-detached'));
  put('first-answer', 'assistant', structured, reply('a', 'a'));
  put('answer-a', 'assistant', '```cindy-ui\n{"version":1,"seq":1}\n```', reply('a', 'multi'));
  put('answer-b', 'assistant', 'Reply for B', reply('b', 'multi'));
  put('receipt-source', 'user', { text: '[UI_ACTION_TRIGGER]Internal receipt' }, {
    buddyParallel: binding('a', { receipt: { messageId: 'answer-b', rootId: 'b' } }),
  });
  put('receipt-reply', 'assistant', 'Public follow-up', reply('a', 'receipt-source'));
  put('buddy-parallel-progress:p:1', 'assistant', 'Approved public status', { turnCompleted: true, replyToClientId: 'multi' });
  put('bad-batch', 'assistant', 'Wrong source in batch', reply('a', 'a', ['a', 'b']));
  put('private', 'assistant', structured, { ...reply('a', 'a'), botPrivateReply: true });
  put('unconfirmed', 'assistant', structured, { ...reply('a', 'a'), turnCompleted: false });
  put('raw-review', 'assistant', structured, reply('a', 'a'), 'activity-lane');
  put('other-account', 'assistant', 'Unrelated', reply('a', 'a'), 'other');
  put('cleared', 'assistant', 'Cleared', reply('a', 'a'), 'lead', 3);
  for (let index = 0; index < 40; index += 1) put('older-order-' + index, 'user', { text: 'Follow-up ' + index }, user('a'));
  const read = (rootId: string, before?: { createdAt: number; rowid: number }) =>
    readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId, clearedAt: 4, before }, rootId === 'a' ? ['p'] : []);
  const newest = await read('a');
  expect(newest.rows.map(row => row.clientId)).toEqual(Array.from({ length: 40 }, (_, index) => 'older-order-' + index));
  const earlier = await read('a', newest.next!);
  expect(earlier.rows.map(row => row.clientId)).toEqual(['a', 'multi', 'first-answer', 'answer-a', 'receipt-reply', 'buddy-parallel-progress:p:1']);
  expect(JSON.parse(earlier.rows[0]!.content)).toEqual(files);
  expect(JSON.parse(earlier.rows[2]!.content)).toBe(structured);
  expect(earlier.unavailableQuotes.size).toBe(0);
  expect(earlier.next).toBeNull();
  expect((await read('b')).rows.map(row => row.clientId)).toEqual(['b', 'multi', 'answer-b']);
  expect((await read('quote-detached')).rows.map(row => row.clientId)).toEqual(['quote-detached']);
  sqlite.prepare("UPDATE messages SET rewind_at = 42 WHERE id = 'lead:b'").run();
  expect((await read('a', newest.next!)).unavailableQuotes).toEqual(new Set(['b']));
  expect((await read('b')).rows).toEqual([]);
  sqlite.prepare("UPDATE messages SET rewind_at = 43 WHERE id = 'lead:a'").run();
  expect((await read('a')).rows).toEqual([]);
});

it('keeps the latest delivered result separate from status replies and counts only this activity’s waiting input', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  function append(id: string, role: string, content: unknown, rootId: string, state: string, fields: object = {}) {
    put.run(id, id, role, JSON.stringify(content), JSON.stringify({ turnCompleted: role === 'assistant',
      buddyParallel: { rootId, state, surface: 'agent-duplex', ...fields } }), 20);
  }
  append('first', 'user', { text: 'Run reviews' }, 'first', 'completed');
  append('other', 'user', { text: 'Other' }, 'other', 'completed');
  append('delivered', 'assistant', 'Original result', 'first', 'completed', { messageKind: 'delivery', inputIds: ['first'] });
  append('timeout-status', 'assistant', 'Status query timed out', 'first', 'completed', { messageKind: 'attention', inputIds: ['first'] });
  append('other-result', 'assistant', 'Other result', 'other', 'completed', { messageKind: 'delivery', inputIds: ['other'] });
  append('active', 'user', { text: 'Current request' }, 'first', 'running', { deliveredToActivity: true });
  append('waiting', 'user', { text: 'Next request' }, 'first', 'running');
  append('just-accepted', 'user', { text: 'Another supplement', activityRootId: 'first' }, 'just-accepted', 'accepted');
  append('other-waiting', 'user', { text: 'Other follow-up' }, 'other', 'running');
  const detail = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'first', transcript: {} },
    { botId: 'bot', clearedAt: null }, [], () => false);
  expect(detail).toMatchObject([{ rootId: 'first', sourceClientId: 'first', queuedInputs: 2 }]);
  const page = await readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId: 'first', clearedAt: null }, []);
  expect(page.latestResult).toEqual({ clientId: 'delivered', summary: 'Original result' });
});

it('includes an owner status reply in the goal transcript without a bound target query', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  put.run('goal', 'goal', 'user', JSON.stringify({ text: 'Run review' }), JSON.stringify({
    buddyParallel: { rootId: 'goal', state: 'completed', surface: 'agent-duplex' },
  }), 10);
  put.run('question', 'question', 'user', JSON.stringify({ text: '进展如何' }), JSON.stringify({
    buddyParallel: { rootId: 'question', state: 'completed', surface: 'agent-duplex', targets: [], routingOutcome: 'displayed' },
  }), 11);
  put.run('status-reply', 'status-reply', 'assistant', JSON.stringify('还在整理结论。'), JSON.stringify({
    turnCompleted: true, assistantPhase: 'final_answer', replyToClientId: 'question',
    buddyParallel: { rootId: 'goal', inputIds: ['question'], messageKind: 'attention', origin: 'owner_input',
      surface: 'agent-duplex', state: 'completed' },
  }), 12);
  put.run('other-reply', 'other-reply', 'assistant', JSON.stringify('别的目标'), JSON.stringify({
    turnCompleted: true, assistantPhase: 'final_answer', replyToClientId: 'question',
    buddyParallel: { rootId: 'other', inputIds: ['question'], messageKind: 'attention', origin: 'owner_input',
      surface: 'agent-duplex', state: 'completed' },
  }), 13);
  const page = await readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId: 'goal', clearedAt: null }, []);
  expect(page.rows.map(row => row.clientId)).toEqual(['goal', 'status-reply']);
});

it('keeps verifying during a supplement and associates the completion with its exact assignment', async () => {
  const f = fixture();
  const signal = vi.fn();
  const continuation = vi.fn(async ({ childSessionId }: { childSessionId: string; clientId: string }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const ports = { ...f.ports, sendDuplexContinuation: continuation, scheduleDuplexSignal: signal };
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'] } },
  { action: 'dispatch', kind: 'project', key: 'exact', title: 'Project', message: 'Do A' }, ports));
  const assign = 'buddy-activity:dispatch:' + activity.id;
  const caller = (inputId: string) => ({ sessionId: activity.sessionId, inputId });
  const report = { action: 'report' as const, activity_id: activity.id, phase: 'verifying' as const, progress: 'Checking' };
  const verifying = mustRead(await f.service.run(caller(assign), { ...report, expected_revision: activity.revision }, ports));
  const destination = { id: activity.id, parentSessionId: 'lead', childSessionId: activity.sessionId, rootId: 'A', inputIds: ['B'] };
  expect(await f.service.appendDuplexGoals(destination, 'Also check B', ports)).toBe(true);
  const next = continuation.mock.calls[0]![0].clientId;
  const read = async () => mustRead(await f.service.run(caller(next), { action: 'read' }, ports));
  const supplemented = await read();
  expect(supplemented.phase).toBe('verifying');
  expect(supplemented.revision).toBeGreaterThan(verifying.revision);
  const escalated = mustRead(await f.service.run(caller(assign), { ...report,
    expected_revision: supplemented.revision, escalate: true }, ports));
  expect(signal).toHaveBeenCalledWith({ parent: 'lead', rootId: 'A', id: activity.id,
    revision: escalated.revision, progress: 'Checking' });
  const done = { ...report, phase: 'completed' as const, progress: 'Done', conclusion: 'A and B', evidence: 'Output' };
  expect(await f.service.run(caller(next), { ...done, expected_revision: escalated.revision }, ports))
    .toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  const checked = mustRead(await f.service.run(caller(next), { ...report, expected_revision: escalated.revision }, ports));
  const completed = mustRead(await f.service.run(caller(next), { ...done, expected_revision: checked.revision }, ports));
  await f.service.onTerminal({ sessionId: activity.sessionId, inputId: assign, senderSessionId: 'lead',
    outcome: 'completed', blocked: () => false }, ports);
  expect(f.input.has(BUDDY_ACTIVITY_CHECKPOINT_PREFIX + activity.id + ':' + completed.revision)).toBe(false);
  await f.service.onTerminal({ sessionId: activity.sessionId, inputId: next, senderSessionId: 'lead',
    outcome: 'completed', blocked: () => false }, ports);
  const checkpoint = checkpointFor(f, activity.id, completed.revision);
  expect(checkpoint.sessionId).toBe('lane-A');
  expect(await readBuddyActivityCheckpoint(db, checkpoint.sessionId, checkpoint.clientId, checkpoint.coordination)).toBe('ready');
  expect(await continueCheckpoint(f.service, f, 'A', activity.id, activity.sessionId, 'Check C', ports)).toBe(true);
  const check = (command: Parameters<typeof canUseActivityCheckpoint>[4]) =>
    canUseActivityCheckpoint(db, checkpoint.sessionId, checkpoint.clientId, checkpoint.coordination, command);
  const progress = { action: 'post', key: 'update', message_kind: 'progress', message: 'Checking C' } as const;
  expect(await check(progress)).toBe(true);
  expect(await readBuddyActivityCheckpoint(db, checkpoint.sessionId, checkpoint.clientId, checkpoint.coordination)).toBe('covered');
  expect(await check({ action: 'read' })).toBe(false);
  expect(await check({ ...progress, message_kind: 'chat' })).toBe(false);
  expect(await continueCheckpoint(f.service, f, 'A', activity.id, activity.sessionId, 'Repeat', ports)).toBe(false);
  expect(await f.service.appendDuplexGoals({ ...destination, inputIds: ['D'] }, 'Check D', ports)).toBe(true);
  expect(await check(progress)).toBe(false);
});

it('archives a derived root independently and reads its unsolicited posts only while the root is visible', async () => {
  const branch = 'activity-' + 'a'.repeat(40);
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  const meta = { rootId: 'origin', state: 'completed', surface: 'agent-duplex' };
  put.run('user', 'origin', 'user', '{}', JSON.stringify({ buddyParallel: { ...meta, targets: [
    { rootId: 'origin', state: 'completed' },
    { rootId: branch, rootInputId: 'origin', state: 'completed', new: { kind: 'question', goal: 'Perspective B' } },
  ] } }), 10);
  put.run('post', 'post', 'assistant', 'Raised a question',
    JSON.stringify({ turnCompleted: true, buddyParallel: { ...meta, rootId: branch, messageKind: 'question', inputIds: [] } }), 11);
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const bot = { botId: 'bot', clearedAt: null };
  const read = () => readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId: branch, clearedAt: null }, []);
  expect((await read()).rows.map(row => row.clientId)).toEqual(['origin', 'post']);
  expect(await writeAgentBotActivityArchive(owner, 'lead', branch, 12)).toBe(true);
  expect((await readAgentBotActivityInbox(db, { sessionId: 'lead' }, bot, [], () => false)).map(row => row.rootId))
    .toEqual(['origin']);
  expect(await readAgentBotActivityInbox(db, { sessionId: 'lead', archived: true }, bot, [], () => false))
    .toMatchObject([{ rootId: branch, archivedAt: 12, canSupplement: false }]);
  expect(await readAgentBotActivityInbox(db, { sessionId: 'lead', rootIds: ['origin', branch, 'missing'] }, bot, [], () => false))
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ rootId: 'origin', canSupplement: true }),
      expect.objectContaining({ rootId: branch, title: 'Perspective B', archivedAt: 12, canSupplement: false }),
    ]));
  expect(await readAgentBotActivityInbox(db, { sessionId: 'another-chat', rootIds: ['origin', branch] }, bot, [], () => false))
    .toEqual([]);
  expect((await read()).rows.map(row => row.clientId)).toEqual(['origin', 'post']);
  expect(await writeAgentBotActivityArchive(owner, 'lead', branch, null)).toBe(true);
  expect(await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: branch }, bot, [], () => false))
    .toMatchObject([{ rootId: branch, canSupplement: true }]);
  sqlite.prepare("UPDATE messages SET rewind_at = 13 WHERE id = 'user'").run();
  expect((await read()).rows).toEqual([]);
});

it('projects each multi-intent activity transcript to its own verbatim slice, target metadata, attachments, and rebased inline ranges', async () => {
  const branch2 = 'activity-' + '2'.repeat(40);
  const branch3 = 'activity-' + '3'.repeat(40);
  const part1 = '1. First closeout audit';
  const part2 = '2. Second supplement check';
  const part3 = '3. Third bubble UI design';
  const fullText = `${part1}\n${part2}\n${part3}`;
  const part1RangeStart = fullText.indexOf('First');
  const part2RangeStart = fullText.indexOf('Second');
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  put.run('quoted-prev', 'prev-msg', 'user', JSON.stringify({ text: 'Earlier message' }), JSON.stringify({
    buddyParallel: { rootId: 'prev-msg', state: 'completed', surface: 'agent-duplex' },
  }), 9);
  const attachment = {
    id: 'att-1',
    name: 'shot.png',
    path: '',
    ext: '.png',
    size: 1234,
    category: 'image',
    mimeType: 'image/png',
    url: 'cindy-media://blobs/abc.png',
  };
  const targets = [
    {
      rootId: 'multi-source',
      state: 'running',
      delegated: true,
      executionAction: 'dispatched',
      silent: true,
      part: part1, attachmentIds: ['input:att-1'], useQuote: true,
      collaborationMode: 'independent',
      new: { kind: 'question', goal: 'Audit closeout' },
    },
    {
      rootId: branch2,
      rootInputId: 'multi-source',
      state: 'completed',
      delegated: true,
      executionAction: 'dispatched',
      silent: true,
      part: part2,
      collaborationMode: 'independent',
      new: { kind: 'question', goal: 'Check supplement' },
    },
    {
      rootId: branch3,
      rootInputId: 'multi-source',
      state: 'completed',
      delegated: true,
      executionAction: 'dispatched',
      silent: true,
      part: part3,
      collaborationMode: 'independent',
      new: { kind: 'question', goal: 'Design bubble' },
    },
  ];
  put.run('multi-source-row', 'multi-source', 'user', JSON.stringify({
    text: fullText,
    duplexAttachments: [attachment],
    images: [{ url: attachment.url, mimeType: attachment.mimeType, originalName: attachment.name }],
    files: [{ name: 'notes.md', path: '/tmp/notes.md' }],
    replyQuote: { clientId: 'prev-msg', role: 'user', excerpt: 'Earlier message' },
    pastedTextRanges: [
      { start: part1RangeStart, end: part1RangeStart + 5, display: '[Pasted 1]' },
      { start: part2RangeStart, end: part2RangeStart + 6, display: '[Pasted 2]' },
    ],
  }), JSON.stringify({
    buddyParallel: { rootId: 'multi-source', state: 'running', surface: 'agent-duplex', targets },
  }), 10);

  const readFor = async (rootId: string) => {
    const result = await readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId, clearedAt: null }, []);
    expect(result.rows).toHaveLength(1);
    return {
      content: JSON.parse(result.rows[0]!.content) as Record<string, unknown>,
      meta: JSON.parse(result.rows[0]!.agentMeta!) as { buddyParallel: { rootId: string; state: string; targets: Array<{ rootId: string; part?: string }> } },
    };
  };

  const view1 = await readFor('multi-source');
  expect(view1.content.text).toBe(part1);
  expect(view1.content.duplexAttachments).toEqual([attachment]);
  expect(view1.content.files).toEqual([]);
  expect(view1.content.replyQuote).toEqual({ clientId: 'prev-msg', role: 'user', excerpt: 'Earlier message' });
  expect(view1.content.pastedTextRanges).toEqual([{ start: part1.indexOf('First'), end: part1.indexOf('First') + 5, display: '[Pasted 1]' }]);
  expect(view1.meta.buddyParallel).toMatchObject({
    rootId: 'multi-source',
    state: 'running',
    targets: [expect.objectContaining({ rootId: 'multi-source', part: part1 })],
  });

  const view2 = await readFor(branch2);
  expect(view2.content.text).toBe(part2);
  expect(view2.content.duplexAttachments).toBeUndefined();
  expect(view2.content.files).toBeUndefined();
  expect(view2.content.images).toBeUndefined();
  expect(view2.content.replyQuote).toBeUndefined();
  const ledger = { db, assertCurrent: () => {} };
  expect((await visibleDuplexGoals(ledger, 'lead', branch2))[0]).toMatchObject({ text: part2, files: [] });
  expect((await visibleDuplexGoals(ledger, 'lead', 'multi-source'))[0]?.files).toEqual([attachment]);
  const past = (rootId: string) => readAgentBotBackground(ledger, {
    sessionId: 'lead', botId: 'bot', clearedAt: null,
    target: { rootId, state: 'running', context: { activities: [], inputs: [], messages: ['multi-source'] } },
  });
  expect((await past('unrelated'))?.messages).toEqual([]);
  const scoped = await readAgentBotBackground(ledger, {
    sessionId: 'lead', botId: 'bot', clearedAt: null, target: {
      rootId: 'new-discussion', state: 'running', context: { activities: [], inputs: [], messages: ['multi-source'],
        messageScopes: [{ id: 'multi-source', activityIds: [branch2] }] },
    },
  });
  expect(scoped?.messages).toEqual([]);
  expect((await past(branch2))?.messages).toEqual([]);
  expect(view2.content.pastedTextRanges).toEqual([{ start: part2.indexOf('Second'), end: part2.indexOf('Second') + 6, display: '[Pasted 2]' }]);
  expect(view2.meta.buddyParallel).toMatchObject({
    rootId: branch2,
    state: 'completed',
    targets: [expect.objectContaining({ rootId: branch2, part: part2 })],
  });

  const view3 = await readFor(branch3);
  expect(view3.content.text).toBe(part3);
  expect(view3.content.pastedTextRanges).toBeUndefined();
  expect(view3.meta.buddyParallel).toMatchObject({
    rootId: branch3,
    state: 'completed',
    targets: [expect.objectContaining({ rootId: branch3, part: part3 })],
  });

  const stored = sqlite.prepare("SELECT content, agent_meta FROM messages WHERE id = 'multi-source-row'").get() as {
    content: string;
    agent_meta: string;
  };
  expect(JSON.parse(stored.content).text).toBe(fullText);
  expect(JSON.parse(stored.agent_meta).buddyParallel.targets).toHaveLength(3);
});

it('prefers target part over full multi-intent text in inbox fallback titles, routing turns, and excludes legacy turns from automatic background', async () => {
  const branchB = 'activity-' + 'b'.repeat(40);
  const partA = '1. Audit item A';
  const partB = '2. Design item B';
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  put.run('multi-bg-row', 'multi-bg', 'user', JSON.stringify({ text: `${partA}\n${partB}` }), JSON.stringify({
    buddyParallel: {
      rootId: 'multi-bg',
      state: 'completed',
      surface: 'agent-duplex',
      targets: [
        { rootId: 'multi-bg', state: 'completed', part: partA },
        { rootId: branchB, rootInputId: 'multi-bg', state: 'completed', part: partB },
      ],
    },
  }), 10);
  put.run('ans-b-row', 'ans-b', 'assistant', 'Done B', JSON.stringify({
    turnCompleted: true,
    buddyParallel: { rootId: branchB, state: 'completed', surface: 'agent-duplex', inputIds: ['multi-bg'] },
  }), 11);

  const inbox = await readAgentBotActivityInbox(db, { sessionId: 'lead' }, { botId: 'bot', clearedAt: null }, [], () => false);
  expect(inbox.find(item => item.rootId === 'multi-bg')?.title).toBe(partA);
  expect(inbox.find(item => item.rootId === branchB)?.title).toBe(partB);

  const { turns } = await readAgentBotEventIndex({ db, assertCurrent: () => {} }, 'lead', null, 'ans-b');
  expect(turns.find(turn => turn.rootId === 'multi-bg')?.ownerText).toBe(partA);
  expect(turns.find(turn => turn.rootId === branchB)?.ownerText).toBe(partB);

  const background = await readAgentBotBackground({ db, assertCurrent: () => {} }, {
    sessionId: 'lead',
    botId: 'bot',
    clearedAt: null,
    target: {
      rootId: 'query-b',
      state: 'running',
      new: { kind: 'question', goal: 'Inspect B' },
      context: {
        activities: [branchB],
        inputs: [],
        turns: [{ rootId: branchB, inputId: 'multi-bg', answerId: 'ans-b' }],
        messages: ['multi-bg', 'ans-b'],
      },
    },
  });
  expect(background?.turns).toEqual([]);
  expect(background?.messages).toEqual([]);
});

it('loads read-only source activity snapshots in readAgentBotBackground for same-chat activities and rejects foreign IDs', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, ?, ?, 'user', ?, ?, ?)`);
  const meta = (rootId: string) => JSON.stringify({ buddyParallel: { rootId, state: 'completed', surface: 'agent-duplex' } });
  put.run('local-row', 'lead', 'local-root', JSON.stringify({ text: 'Run closeout' }), meta('local-root'), 10);
  put.run('foreign-row', 'other-chat', 'foreign-root', JSON.stringify({ text: 'Foreign chat' }), meta('foreign-root'), 10);
  sqlite.exec(`INSERT INTO sessions(id,source,status,title) VALUES ('lane-local','bot','active','Local lane');
    INSERT INTO bot_session_links(session_id,bot_id,role,route_key) VALUES ('lane-local','bot','thread','agent-bot-activity:lead:local-root');`);
  const ledger = { db, assertCurrent: () => {} };
  const target = {
    rootId: 'query-root',
    state: 'running' as const,
    new: { kind: 'question' as const, goal: 'Inspect local-root closeout' },
    context: { activities: ['local-root', 'foreign-root'], inputs: [], turns: [] },
  };
  const sourceSnapshots = new Map([[
    'local-root',
    {
      title: 'Run closeout',
      state: 'running' as const,
      archived: false,
      closeoutInProgress: true,
      closeout: { phase: 'working' as const, mode: 'agent' as const },
    },
  ]]);
  const background = await readAgentBotBackground(ledger, {
    sessionId: 'lead',
    botId: 'bot',
    clearedAt: null,
    target,
    sourceSnapshots,
  });
  expect(background?.sources).toEqual([{
    rootId: 'local-root',
    sessionId: 'lane-local',
    title: 'Run closeout',
    state: 'running',
    archived: false,
    closeoutInProgress: true,
    closeout: { phase: 'working', mode: 'agent' },
  }]);
});

it('completes closeout lifecycle for a non-project execution session without triggering checkpoint wakeup while archived', async () => {
  const f = fixture();
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  const binding = { rootId: 'nonproj-root', state: 'completed', surface: 'agent-duplex' };
  put.run('root', 'nonproj-root', 'user', JSON.stringify({ text: 'Inspect local notes without project' }),
    JSON.stringify({ buddyParallel: binding }), 10);
  const dispatch = mustRead(await f.service.run({
    sessionId: 'lead',
    requestId: 'nonproj-root',
    parallelReplyToClientId: 'nonproj-root',
    duplex: { rootId: 'nonproj-root', inputIds: ['nonproj-root'], laneSessionId: 'lane-nonproj-root' },
  }, {
    action: 'dispatch',
    key: 'nonproj-1',
    title: 'Inspect local notes',
    message: 'Check notes outside registered projects',
  }, f.ports)) as ReturnType<typeof mustRead> & { title: string; projectPath?: string; workbenchUrl?: string | null };
  expect(dispatch.projectPath).toBeUndefined();
  expect(dispatch.workbenchUrl).toBeNull();
  expect(dispatch).toMatchObject({ executionScope: 'standalone' });
  expect(dispatch).not.toHaveProperty('kind');
  const read = await f.service.run({ sessionId: dispatch.sessionId }, { action: 'read' }, f.ports);
  expect(read).toMatchObject({ ok: true, activity: { executionScope: 'standalone' },
    orchestration: { role: 'execution', activityId: dispatch.id } });
  expect(mustRead(read)).not.toHaveProperty('kind');
  const completed = mustRead(await f.service.run({
    sessionId: dispatch.sessionId,
    inputId: 'buddy-activity:dispatch:' + dispatch.id,
  }, {
    action: 'report',
    activity_id: dispatch.id,
    expected_revision: dispatch.revision,
    phase: 'completed',
    progress: 'Done',
    conclusion: 'Inspected local notes',
    evidence: 'Read local scratch file',
  }, f.ports));
  await f.service.onTerminal({
    sessionId: dispatch.sessionId,
    inputId: 'buddy-activity:dispatch:' + dispatch.id,
    senderSessionId: 'lead',
    outcome: 'completed',
    blocked: () => false,
  }, f.ports);
  await reviewResult(f.service, f, 'nonproj-root', dispatch.id, completed.revision, 'Verified non-project inspection', f.ports);
  const projects = await f.service.listDuplexProjects('lead', f.ports, { rootId: 'nonproj-root', exhaustive: true });
  expect(projects).toHaveLength(1);
  expect(projects[0]?.view.projectPath).toBeUndefined();
  expect(projects[0]?.view.workbenchUrl).toBeNull();
  expect(projects[0]?.delivery?.clientId).toBeTruthy();

  put.run('delivery-msg', projects[0]!.delivery!.clientId, 'assistant', JSON.stringify('Verified non-project inspection'),
    JSON.stringify({ turnCompleted: true, buddyParallel: { ...binding, inputIds: ['nonproj-root'] } }), 20);
  const owner = { client: { drizzle: db } as unknown as DbClient, assertCurrent() {} };
  const [inbox] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'nonproj-root' },
    { botId: 'bot', clearedAt: null }, [], () => false);
  const execution: CloseoutExecution = {
    sessionId: dispatch.sessionId,
    title: dispatch.title,
    activities: [{
      id: dispatch.id,
      kind: 'project',
      phase: 'completed',
      revision: completed.revision,
      deliveryId: projects[0]!.delivery!.clientId,
      deliveryVisible: true,
    }],
    status: 'active',
    busy: false,
    protected: false,
    worktree: { status: 'none' },
    result: { sessionId: dispatch.sessionId, title: dispatch.title, state: 'pending', reason: 'recycle' },
  };
  const receipts: AgentBotActivityCloseout[] = [];
  const runtime = createAgentBotCloseoutRuntime({
    request: { inputId: 'closeout-test', permissionMode: 'auto' },
    receipt: { id: 'nonproj-closeout', updatedAt: inbox!.updatedAt, inputRevision: inbox!.inputRevision!, mode: 'agent', phase: 'working', items: [] },
    list: async () => ({ executions: [execution], temporary: [] }),
    recycle: async () => [],
    persist: async value => { receipts.push(value); },
  });
  expect(await runtime.invoke({ action: 'inspect_closeout' }, () => {})).toMatchObject({ ok: true });
  expect(await runtime.invoke({ action: 'archive_execution' }, () => {}))
    .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Non-project closeout done' }, () => {}))
    .toMatchObject({ ok: false, errorCode: 'CLOSEOUT_BLOCKED' });
  execution.result = { sessionId: dispatch.sessionId, title: dispatch.title, state: 'retained' };
  expect(await runtime.invoke({ action: 'commit_closeout', summary: 'Non-project closeout done' }, () => {}))
    .toEqual({ ok: true, staged: true });
  expect(await runtime.canFinalize()).toBe(true);
  const replyId = 'agent-bot-closeout:nonproj';
  put.run('closeout-msg', replyId, 'assistant', JSON.stringify('Non-project closeout done'),
    JSON.stringify({ turnCompleted: true, buddyParallel: { ...binding, messageKind: 'closeout', inputIds: ['nonproj-root'] } }), 30);
  expect(await writeAgentBotActivityCloseout(owner, 'lead', 'nonproj-root',
    { ...runtime.receipt(), phase: 'completed' },
    { clearedAt: null, botId: 'bot', inputRevision: inbox!.inputRevision!, replyId, beforeWrite() {} })).toBe(true);

  put.run('late-root', 'late-root', 'user', JSON.stringify({ text: 'Late checkpoint case' }),
    JSON.stringify({ buddyParallel: { rootId: 'late-root', state: 'completed', surface: 'agent-duplex' } }), 35);
  const late = mustRead(await f.service.run({
    sessionId: 'lead',
    requestId: 'late-root',
    parallelReplyToClientId: 'late-root',
    duplex: { rootId: 'late-root', inputIds: ['late-root'], laneSessionId: 'lane-late-root' },
  }, {
    action: 'dispatch',
    key: 'late-1',
    title: 'Late execution',
    message: 'Check late wakeup guard',
  }, f.ports));
  const lateDone = mustRead(await f.service.run({
    sessionId: late.sessionId,
    inputId: 'buddy-activity:dispatch:' + late.id,
  }, {
    action: 'report',
    activity_id: late.id,
    expected_revision: late.revision,
    phase: 'completed',
    progress: 'Done',
    conclusion: 'Late result',
    evidence: 'Late evidence',
  }, f.ports));
  await f.service.onTerminal({
    sessionId: late.sessionId,
    inputId: 'buddy-activity:dispatch:' + late.id,
    senderSessionId: 'lead',
    outcome: 'completed',
    blocked: () => false,
  }, f.ports);
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'late-root', 40)).toBe(true);
  expect(await readBuddyActivityCheckpoint(db, 'lane-late-root',
    BUDDY_ACTIVITY_CHECKPOINT_PREFIX + late.id + ':' + lateDone.revision,
    checkpointFor(f, late.id, lateDone.revision).coordination)).toBe('recipient-changed');
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'nonproj-root', 50)).toBe(true);
  expect((await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'nonproj-root' },
    { botId: 'bot', clearedAt: null }, [], () => false))[0]?.canSupplement).toBe(false);
  expect(await writeAgentBotActivityArchive(owner, 'lead', 'nonproj-root', null)).toBe(true);
  expect((await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'nonproj-root' },
    { botId: 'bot', clearedAt: null }, [], () => false))[0]?.canSupplement).toBe(true);
});

it('keeps visible buddy_activity messages clean and emits structured channel reply metadata across dispatch, follow-up, and continuations', async () => {
  const dispatched: Array<{ message: string; replyMeta: unknown }> = [];
  const sent: Array<{ sessionId: string; message: string; buddyActivity: unknown }> = [];
  const duplexContinuations: Array<{ message: string; buddyActivity: unknown }> = [];
  const service = createBuddyActivityService();
  const ports: Parameters<typeof service.run>[2] & {
    sendDuplexContinuation: NonNullable<Parameters<typeof service.onTerminal>[1]['sendDuplexContinuation']>;
  } = {
    db,
    assertCurrent: () => undefined,
    notify: () => undefined,
    pending: () => false,
    dispatch: async (_command, sessionId, message, bind, replyMeta) => {
      dispatched.push({ message, replyMeta });
      sqlite.prepare("INSERT INTO sessions(id,source,status) VALUES (?,'desktop','active')").run(sessionId);
      await bind(sessionId);
      return { ok: true, targetSessionId: sessionId };
    },
    send: async (input) => {
      sent.push({ sessionId: input.sessionId, message: input.message, buddyActivity: input.buddyActivity });
      return { ok: true, targetSessionId: input.sessionId };
    },
    publish: async () => undefined,
    sendDuplexContinuation: async (input) => {
      duplexContinuations.push({ message: input.message, buddyActivity: input.buddyActivity });
      return { ok: true, targetSessionId: input.childSessionId };
    },
  };

  const queryBody = '查一下右侧标签是否按伙伴隔离\n\n截图见本轮附件。';
  const queryActivity = mustRead(await service.run({ sessionId: 'lead', requestId: 'req-q1' }, {
    action: 'dispatch',
    key: 'tab-query',
    kind: 'query',
    title: 'Check right sidebar',
    message: queryBody,
    project_path: '/repo/cindy',
  }, ports));
  expect(dispatched[0]).toEqual({
    message: queryBody,
    replyMeta: { activityId: queryActivity.id, kind: 'query' },
  });

  const reviewingQuery = mustRead(await service.run({
    sessionId: queryActivity.sessionId,
    inputId: `buddy-activity:dispatch:${queryActivity.id}`,
  }, {
    action: 'report',
    activity_id: queryActivity.id,
    expected_revision: queryActivity.revision,
    phase: 'completed',
    progress: 'Done',
    conclusion: 'Verified',
  }, ports));
  expect(reviewingQuery.phase).toBe('reviewing');
  await service.run({ sessionId: 'lead', requestId: 'req-q1' }, {
    action: 'publish',
    activity_id: queryActivity.id,
    expected_revision: reviewingQuery.revision,
    conclusion: 'Verified',
  }, ports);
  expect(mustRead(await service.run({ sessionId: 'lead', requestId: 'req-q1' }, {
    action: 'read',
    activity_id: queryActivity.id,
  }, ports)).phase).toBe('completed');

  const projectBody = '按方案改并交付';
  const projectActivity = mustRead(await service.run({ sessionId: 'lead', requestId: 'req-p1' }, {
    action: 'dispatch',
    key: 'proj-1',
    kind: 'project',
    title: 'Implement change',
    message: projectBody,
    project_path: '/repo/cindy',
  }, ports));
  expect(dispatched[1]).toEqual({
    message: projectBody,
    replyMeta: { activityId: projectActivity.id, kind: 'project' },
  });

  const failedProject = mustRead(await service.run({
    sessionId: projectActivity.sessionId,
    inputId: `buddy-activity:dispatch:${projectActivity.id}`,
  }, {
    action: 'report',
    activity_id: projectActivity.id,
    expected_revision: projectActivity.revision,
    phase: 'failed',
    progress: 'Need direction',
    evidence: 'Log details',
  }, ports));
  await service.run({ sessionId: 'lead', requestId: 'req-p2' }, {
    action: 'continue',
    activity_id: projectActivity.id,
    expected_revision: failedProject.revision,
    message: '继续处理缺失边界',
  }, ports);
  expect(sent.at(-1)).toMatchObject({
    sessionId: projectActivity.sessionId,
    message: '继续处理缺失边界',
    buddyActivity: { activityId: projectActivity.id, kind: 'project' },
  });

  await service.run({
    sessionId: projectActivity.sessionId,
    inputId: `buddy-activity:continue:${projectActivity.id}:${failedProject.revision}`,
  }, {
    action: 'report',
    activity_id: projectActivity.id,
    expected_revision: failedProject.revision + 1,
    phase: 'verifying',
    progress: 'Running tests',
  }, ports);
  const doneProject = mustRead(await service.run({
    sessionId: projectActivity.sessionId,
    inputId: `buddy-activity:continue:${projectActivity.id}:${failedProject.revision}`,
  }, {
    action: 'report',
    activity_id: projectActivity.id,
    expected_revision: failedProject.revision + 2,
    phase: 'completed',
    progress: 'Passed',
    conclusion: 'Implemented cleanly',
    evidence: 'Tests passed',
  }, ports));
  await service.run({ sessionId: 'lead', requestId: 'req-p2' }, {
    action: 'publish',
    activity_id: projectActivity.id,
    expected_revision: doneProject.revision,
    conclusion: 'Implemented cleanly',
  }, ports);

  await service.run({ sessionId: 'lead', requestId: 'req-p3' }, {
    action: 'dispatch',
    key: 'proj-follow',
    kind: 'project',
    title: 'Follow up',
    message: '补充测试',
    previous_activity_id: projectActivity.id,
  }, ports);
  expect(sent.at(-1)?.message).toBe('补充测试');
  expect(sent.at(-1)?.message).not.toContain('[Buddy activity');
  expect(sent.at(-1)?.buddyActivity).toEqual({ activityId: expect.any(String), kind: 'project' });

  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('dup-root','lead','dup-root','user','{}',?,1)")
    .run(JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId: 'dup-root', state: 'running' } }));
  const dup = mustRead(await service.run({
    sessionId: 'lead',
    requestId: 'dup-root',
    parallelReplyToClientId: 'dup-root',
    duplex: { rootId: 'dup-root', inputIds: ['dup-root'], laneSessionId: 'lane-dup-root' },
  }, {
    action: 'dispatch',
    key: 'dup-work',
    title: 'Duplex task',
    message: '活动内首条原话',
    project_path: '/repo/cindy',
  }, ports));
  expect(dispatched[2]).toEqual({
    message: '活动内首条原话',
    replyMeta: { activityId: dup.id, kind: 'project', activityExecution: true },
  });

  await service.appendDuplexGoals({
    id: dup.id,
    parentSessionId: 'lead',
    childSessionId: dup.sessionId,
    rootId: 'dup-root',
    inputIds: ['dup-sup-1'],
  }, '追加原话补充', ports);
  expect(duplexContinuations[0]).toEqual({
    message: '追加原话补充',
    buddyActivity: { activityId: dup.id, kind: 'project', activityExecution: true, resumeFromExisting: true },
  });
  expect(duplexContinuations[0]?.message).not.toContain('Continue from the existing execution record');
  expect(duplexContinuations[0]?.message).not.toContain('[Buddy activity');
});

it('keeps the 2-group work message isolated across turn envelopes and activity transcripts while preserving the full main-chat record', async () => {
  const p1 = '1. 审查下 归档禁追加验收测试A 这个活动刚才执行的 “收尾” 是否完善，非成果产物和资源是否都关闭、清理干净了';
  const p2 = '2. “这个活动能结尾吗？” 这个气泡下面显示了 补充 的指向活动，但是后面有新的气泡消息后，就消失看不见了，查查是怎么回事。';
  const p3 = '3. 用户发出的气泡消息，如果有了对应的 活动单元，以及 补充 指向的活动单元，我希望都能像 Agent Bot 下的 “查看活动” 一样都显示出来，你看怎么放比较好';
  const group1 = p1;
  const group2 = `${p2}\n${p3}`;
  const fullText = `${p1}\n${p2}\n${p3}`;
  const root1 = 'work-real-3part';
  const root2 = 'activity-' + 'c'.repeat(40);
  const attachment = {
    id: 'att-real',
    name: 'clipboard-1796953995621.png',
    path: '',
    ext: '.png',
    size: 546389,
    category: 'image',
    mimeType: 'image/png',
    url: 'cindy-media://blobs/760103016d2c94d8d9ee726e0aeb6bf0f7e998d18526f7b02649ccc661c4eb76.png',
  };
  const targets = [
    {
      rootId: root1,
      state: 'running',
      delegated: true,
      executionAction: 'dispatched',
      silent: true,
      part: group1, attachmentIds: ['input:' + attachment.id],
      collaborationMode: 'independent',
      new: { kind: 'question', goal: '审查活动 A 收尾是否完善' },
    },
    {
      rootId: root2,
      rootInputId: root1,
      state: 'running',
      delegated: true,
      executionAction: 'dispatched',
      silent: true,
      part: group2, attachmentIds: ['input:' + attachment.id],
      collaborationMode: 'independent',
      new: { kind: 'question', goal: '排查补充指向消失与设计气泡查看活动入口' },
    },
  ];
  sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`).run(
    'work-real-row',
    root1,
    JSON.stringify({
      text: fullText,
      duplexAttachments: [attachment],
      images: [{ url: attachment.url, mimeType: attachment.mimeType, originalName: attachment.name }],
      files: [],
    }),
    JSON.stringify({
      buddyParallel: { rootId: root1, state: 'running', surface: 'agent-duplex', targets },
    }),
    20,
  );

  const env1 = buildAgentBotActivityTurnEnvelope({
    isInitialTurn: true,
    explicitPointer: null,
    projects: [],
    ownerText: fullText,
    part: group1,
  });
  expect(env1).toContain(group1);
  expect(env1).not.toContain(p2);
  expect(env1).not.toContain(p3);

  const env2 = buildAgentBotActivityTurnEnvelope({
    isInitialTurn: true,
    explicitPointer: null,
    projects: [],
    ownerText: fullText,
    part: group2,
  });
  expect(env2).toContain(p2);
  expect(env2).toContain(p3);
  expect(env2).not.toContain(p1);

  const t1 = await readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId: root1, clearedAt: null }, []);
  expect(t1.rows).toHaveLength(1);
  const content1 = JSON.parse(t1.rows[0]!.content) as Record<string, unknown>;
  const meta1 = JSON.parse(t1.rows[0]!.agentMeta!) as { buddyParallel: { rootId: string; targets: Array<{ rootId: string }> } };
  expect(content1.text).toBe(group1);
  expect(content1.duplexAttachments).toEqual([attachment]);
  expect(content1.images).toEqual([{ url: attachment.url, mimeType: attachment.mimeType, originalName: attachment.name }]);
  expect(meta1.buddyParallel.targets.map(t => t.rootId)).toEqual([root1]);

  const t2 = await readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId: root2, clearedAt: null }, []);
  expect(t2.rows).toHaveLength(1);
  const content2 = JSON.parse(t2.rows[0]!.content) as Record<string, unknown>;
  const meta2 = JSON.parse(t2.rows[0]!.agentMeta!) as { buddyParallel: { rootId: string; targets: Array<{ rootId: string }> } };
  expect(content2.text).toBe(group2);
  expect(content2.text).not.toContain(p1);
  expect(content2.duplexAttachments).toEqual([attachment]);
  expect(content2.images).toEqual([{ url: attachment.url, mimeType: attachment.mimeType, originalName: attachment.name }]);
  expect(meta2.buddyParallel.targets.map(t => t.rootId)).toEqual([root2]);

  const stored = sqlite.prepare("SELECT content, agent_meta FROM messages WHERE id = 'work-real-row'").get() as {
    content: string;
    agent_meta: string;
  };
  expect(JSON.parse(stored.content).text).toBe(fullText);
  expect(JSON.parse(stored.content).duplexAttachments).toEqual([attachment]);
  expect(JSON.parse(stored.agent_meta).buddyParallel.targets).toHaveLength(2);
});

it('reloads only the replaced clause as read-only context, never attachments or invalid references', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at, rewind_at)
    VALUES (?, ?, ?, 'user', ?, ?, ?, ?)`);
  const text = '采购和运输周五交，另写一条标语。';
  for (const id of ['early', 'other', 'removed', 'receipt', 'old', 'invalid']) {
    const meta = { rootId: id, state: 'completed', surface: 'agent-duplex', ...(id === 'receipt' && { receipt: { rootId: 'a' } }) };
    put.run(id, id === 'other' ? 'outside' : 'lead', id, JSON.stringify({
      text: id === 'early' ? text : 'unrelated', duplexAttachments: [{ name: 'private.png', url: 'cindy-media://private' }],
    }), JSON.stringify({ buddyParallel: meta }), id === 'old' ? 1 : 24, id === 'removed' ? 25 : null);
  }
  const replaces = ['early', 'other', 'removed', 'receipt', 'old', 'invalid'].map(inputId => ({
    inputId, start: 0, end: inputId === 'invalid' ? 90 : '采购和运输周五交'.length,
  }));
  const background = await readAgentBotBackground({ db, assertCurrent: () => {} }, {
    sessionId: 'lead', botId: 'bot', clearedAt: 10,
    target: { rootId: 'shipping', state: 'running', context: { activities: [], inputs: [], replaces } },
  });
  expect(background?.corrections).toEqual([{ inputId: 'early', text: '采购和运输周五交', createdAt: 24 }]);
  const envelope = buildAgentBotActivityTurnEnvelope({
    isInitialTurn: false, explicitPointer: null, projects: [], background, part: '运输改到周四', ownerText: '运输改到周四，采购仍然周五',
  });
  expect(envelope).toContain('Never execute the earlier request');
  expect(envelope).toContain('采购和运输周五交');
  expect(envelope.endsWith('运输改到周四')).toBe(true);
  expect(envelope).not.toMatch(/标语|采购仍然|private|unrelated/);
});

it('uses only the sealed first turn usage from each linked speaker session to identify discussion models', async () => {
  const ledger = { db, assertCurrent: () => {} };
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at, rewind_at)
    VALUES (?, ?, ?, 'assistant', 'draft', ?, ?, ?)`);
  for (const [i, rootId] of ['cost', 'speed'].entries()) {
    const lane = 'lane-' + rootId;
    sqlite.prepare("INSERT INTO sessions(id,source,status,title) VALUES (?, 'bot', 'active', ?)").run(lane, rootId);
    sqlite.prepare("INSERT INTO bot_session_links(session_id,bot_id,role,route_key) VALUES (?, 'bot', 'thread', ?)")
      .run(lane, agentBotActivityRouteKey('lead', rootId));
    for (const id of ['first', 'unsealed', 'later', 'rewound']) {
      const meta = {
        replyToClientId: 'agent-bot-activity-input:' + (id === 'later' ? 'follow' : 'group'),
        turnCompleted: id !== 'unsealed', turnUsageDetails: { model: id === 'first' ? 'model-' + i : 'wrong' },
      };
      put.run(lane + id, lane, id, JSON.stringify(meta), 2, id === 'rewound' ? 3 : null);
    }
  }
  const input = { sessionId: 'lead', rootId: 'cost', botId: 'bot', inputId: 'group' };
  expect(await readAgentBotDiscussionModel(ledger, input)).toBe('model-0');
  expect(await readAgentBotDiscussionModel(ledger, { ...input, rootId: 'speed' })).toBe('model-1');
  expect(await readAgentBotDiscussionModel(ledger, { ...input, sessionId: 'other' })).toBeUndefined();
  expect(await readAgentBotDiscussionModel(ledger, { ...input, botId: 'other-bot' })).toBeUndefined();
  expect(await readAgentBotDiscussionModel(ledger, { ...input, continuationId: 'unknown' })).toBeUndefined();
  sqlite.exec("UPDATE sessions SET cleared_at=3 WHERE id='lane-cost'");
  expect(await readAgentBotDiscussionModel(ledger, input)).toBeUndefined();
});

it('forwards a verified prerequisite only along the same live goal version, excluding the receiver and later publications', async () => {
  const owner = { db, assertCurrent() {} };
  const put = (id: string, role: string, rootId: string, extra: object = {}, privateReply = false) => sqlite.prepare(
    "INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,'lead',?,?,?, ?,100)",
  ).run(id, id, role, id, JSON.stringify({ turnCompleted: role === 'assistant', botPrivateReply: privateReply,
    buddyParallel: { rootId, state: 'completed', surface: 'agent-duplex', ...extra } }));
  put('order', 'user', 'buy', { targets: ['buy', 'ship', 'check'].map(rootId => ({ rootId, state: 'completed' })) });
  const relay = (messageId: string, from: string, privateReply = false) => {
    put(messageId, 'assistant', from, {}, privateReply);
    put('r-' + messageId, 'user', 'check', {
      receipt: { messageId, rootId: from, ownerInputId: 'order', sourceInputId: 'order', originRootId: from, depth: 1 },
      targets: [{ rootId: 'check', state: 'completed', deliveredToActivity: true, receiptTargetInputId: 'order' }],
    });
  };
  relay('price', 'buy');
  relay('private', 'buy', true);
  relay('from-receiver', 'ship');
  put('report', 'assistant', 'check');
  relay('late', 'buy');
  const read = (version: string) => readAgentBotRelayedEvidence(owner, 'lead', 'check', 'report', { version, receiver: 'ship' });
  expect(await read('order')).toEqual([{ messageId: 'price', sourceActivityId: 'buy', text: 'price' }]);
  expect(await read('other')).toEqual([]);
  put('buy-change', 'user', 'buy');
  expect(await read('order')).toEqual([]);
});

it('binds an assent to a current published question, selected scope and newest owner message', async () => {
  const owner = { db, assertCurrent: () => {} };
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, ?, ?, ?, ?)`);
  const insert = (id: string, role: string, text: string, at: number, fields: object, data: object = {}) =>
    put.run(id, id, role, JSON.stringify({ text, ...data }), JSON.stringify({
      buddyParallel: { rootId: 'lane', surface: 'agent-duplex', state: 'completed', ...fields }, turnCompleted: true }), at);
  const pendingControl = { action: 'closeout', expiresAt: Date.now() + 60_000, revision: 'v1', publicationId: 'offer' };
  insert('instruction', 'user', '先检查，等我确认', 1, { targets: [{ rootId: 'lane', state: 'completed', pendingControl }] });
  insert('offer', 'assistant', '核查通过，是否收尾？', 2, { messageKind: 'question', inputIds: ['instruction'] });
  insert('yes', 'user', '就这么办', 3, { state: 'running', targets: [{ rootId: 'lane', state: 'running' }] },
    { activityRootId: 'lane', replyQuote: { clientId: 'offer' } });
  const read = (id = 'yes', roots = ['lane']) => readAgentBotControlSource(owner, 'lead', null, id, roots);
  expect(await read()).toMatchObject({ text: '就这么办', pinned: 'lane', pending: pendingControl, question: '核查通过，是否收尾？' });
  expect(await read('yes', ['elsewhere'])).toBeUndefined();
  expect(await read('yes', ['lane', 'elsewhere'])).toBeUndefined();
  sqlite.prepare("UPDATE messages SET rewind_at=4 WHERE client_id='offer'").run();
  expect((await read())?.pending).toBeUndefined();
  insert('relay', 'user', '同意', 4, { state: 'accepted', receipt: { rootId: 'elsewhere' } });
  expect(await read('relay')).toBeUndefined();
  expect((await read())?.pinned).toBe('lane');
  insert('newer', 'user', '等一下', 5, { state: 'accepted' });
  expect(await read()).toBeUndefined();
});

it('prevents reusing delivery as immediate control, across permissions, after a withdrawal, or for another goal', async () => {
  const owner = { db, assertCurrent() {} };
  const add = (id: string, state: string, extra: object) => sqlite.prepare(
    "INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,'lead',?,'user','按你推荐的方案实现并交付收尾',?,100)",
  ).run(id, id, JSON.stringify({ buddyParallel: { rootId: 'work', surface: 'agent-duplex', state, targets: [
    { rootId: 'work', state, afterDelivery: 'closeout', afterDeliveryPermission: 'ask', ...extra },
  ] } }));
  const read = (permissionMode = 'ask', rootId = 'work') =>
    readAgentBotControlSource(owner, 'lead', null, 'confirm', [rootId], { permissionMode });
  add('confirm', 'completed', { delegated: true, executionAction: 'continued' });
  expect((await read())?.target).toMatchObject({ rootId: 'work', afterDelivery: 'closeout' });
  expect(await read('auto')).toBeUndefined();
  expect(await read('ask', 'other')).toBeUndefined();
  expect(await readAgentBotControlSource(owner, 'lead', null, 'confirm', ['work'])).toBeUndefined();
  add('withdraw', 'accepted', {});
  expect(await read()).toBeUndefined();
});

it('only reports a still queued assignment to its main chat when execution fails to start', async () => {
  const f = fixture();
  let state = 'pending';
  const publish = vi.fn(async () => {});
  const ports = { ...f.ports, publish, readInputReceipt: async () => state };
  const work = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'confirm', parallelReplyToClientId: 'confirm',
    duplex: { rootId: 'proposal', inputIds: ['confirm'] } },
  { action: 'dispatch', key: 'implement', title: '验证气泡方案', message: '按你推荐的方案实现并交付收尾' }, ports));
  const dispatch = 'buddy-activity:dispatch:' + work.id;
  const queued = await f.service.listDuplexProjects('lead', { ...ports,
    queuedAssignment: (child, id) => child === work.sessionId && id === dispatch });
  expect(queued[0]?.view).toMatchObject({ phase: 'queued', progress: 'bots.activity.phase.queued' });
  await f.service.notifyDuplexStartBlocked(work.sessionId, 'foreign', 'account', ports);
  expect(publish).not.toHaveBeenCalled();
  await f.service.notifyDuplexStartBlocked(work.sessionId, dispatch, 'account', ports);
  expect(publish).toHaveBeenCalledWith('lead', expect.any(String), expect.stringContaining('chat.subscriptionAccountError.legacy'),
    expect.any(Function), 'confirm', { rootId: 'proposal', inputIds: ['confirm'], messageKind: 'attention' });
  state = 'accepted';
  await f.service.notifyDuplexStartBlocked(work.sessionId, dispatch, 'account', ports);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(f.starts).toHaveLength(1);
});

it('refuses to continue when a required condition can no longer be recovered', async () => {
  await expect(readAgentBotBackground({ db, assertCurrent: () => {} }, {
    sessionId: 'lead', botId: 'bot', clearedAt: null,
    target: { rootId: 'a', state: 'running', context: { activities: [], inputs: [],
      constraints: [{ inputId: 'missing', start: 0, end: 5 }] } },
  })).rejects.toThrow(/conditions/);
});

it('recovers only the inherited restriction of a superseded clause for subsequent project handoffs', async () => {
  const put = sqlite.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`);
  const text = '采购和运输周五交。另写标语。不设提醒。';
  const target = { rootId: 'ship', state: 'running', part: '运输改周四', context: {
    activities: [], inputs: [], replaces: [{ inputId: 'first', start: 0, end: '采购和运输周五交。'.length }],
    constraints: [{ inputId: 'first', start: text.indexOf('不设'), end: text.length }],
  } };
  const meta = { rootId: 'buy', surface: 'agent-duplex', state: 'completed' };
  put.run('first', 'first', JSON.stringify({ text }), JSON.stringify({ buddyParallel: { ...meta,
    targets: [{ rootId: 'buy', state: 'completed', part: '采购和运输周五交。' }] } }), 1);
  put.run('follow', 'follow', JSON.stringify({ text: '运输改周四，标语不写日期' }),
    JSON.stringify({ buddyParallel: { ...meta, rootId: 'ship', state: 'running', targets: [target] } }), 2);
  const read = () => visibleDuplexGoals({ db, assertCurrent: () => {} }, 'lead', 'ship');
  expect(await read()).toMatchObject([{ text: '运输改周四', constraints: ['不设提醒。'] }]);
  sqlite.prepare("UPDATE messages SET rewind_at=3 WHERE client_id='first'").run();
  await expect(read()).rejects.toThrow(/scope/);
});

it('limits direct continuation review to the latest authored part and its bound child', async () => {
  const text = '核对补单。乙仓不变。只读。';
  const target = { rootId: 'a', state: 'running', part: '核对补单。', directSession: { sessionId: 'child' },
    context: { constraints: [{ inputId: 'follow', start: 10, end: 13 }] } };
  const meta = (patch: object) => JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId: 'a',
    state: 'running', targets: [{ ...target, ...patch }, { rootId: 'b', state: 'running', part: '乙仓不变。' }] } });
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('follow','lead','follow','user',?,?,10)`).run(JSON.stringify({ text }), meta({}));
  const owner = { db, assertCurrent: () => {} };
  const scope = { parentSessionId: 'lead', childSessionId: 'child', rootId: 'a', sourceClientId: 'follow',
    permissionMode: 'auto', clearedAt: null };
  const read = () => readAgentBotContinuationOwnerText(owner, scope);
  const authoredText = await read();
  expect(authoredText).toBe('核对补单。\n只读。');
  const assignment = { ...scope, activityId: 'assignment' };
  const receipt = agentBotContinuationReviewReceipt(assignment, { ...assignment, authoredText: authoredText! });
  const earlier = '只读原单。';
  const history = [{ role: 'user' as const, clientId: 'first', content: earlier,
    agentMeta: { delivery: 'turn', autoReviewUserText: earlier } },
  { role: 'user' as const, clientId: 'append', content: { text: '助手建议读取两仓。', files: ['补单.txt'] },
    agentMeta: { delivery: 'turn', autoReviewUserText: receipt } }];
  expect(restoreAutoReviewUserIntent(history)).toBe(earlier);
  expect(restoreAutoReviewUserIntent(history, { clientId: 'append', content: { text: authoredText }, authoredText,
    activityContinuation: assignment })).toMatchObject({ earlierUserMessages: [earlier], currentUserMessage: '核对补单。\n只读。' });
  expect(await readAgentBotContinuationOwnerText(owner, { ...scope, childSessionId: 'other' })).toBeUndefined();
  expect(await readAgentBotContinuationOwnerText(owner, { ...scope, clearedAt: 10 })).toBeUndefined();
  sqlite.prepare("UPDATE messages SET agent_meta=? WHERE id='follow'").run(meta({ directSession: { current: true } }));
  expect(await read()).toBe(authoredText);
  for (const patch of [{ part: '读其它文件' }, { directSession: { projectPath: null } }, { state: 'failed' },
    { context: { constraints: [{ inputId: 'other', start: 0, end: 3 }] } }]) {
    sqlite.prepare("UPDATE messages SET agent_meta=? WHERE id='follow'").run(meta(patch));
    expect(await read()).toBeUndefined();
  }
});

it('rejects unrelated lifecycle commands and invalidated closeout instructions during continuation review', async () => {
  const owner = { db, assertCurrent: () => undefined };
  const scope = { parentSessionId: 'lead', rootId: 'a', sourceClientId: 'finish', permissionMode: 'ask', clearedAt: null };
  const put = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, 20)`);
  const meta = (intent: string) => JSON.stringify({
    buddyParallel: { surface: 'agent-duplex', rootId: 'a', state: 'completed',
      targets: [{ rootId: 'a', state: 'completed', intent, part: '收尾' }] },
  });
  const read = () => readAgentBotContinuationOwnerText(owner, scope);
  put.run('finish', 'finish', JSON.stringify({ text: '这里收尾，另一项保留' }), meta('closeout_only'));
  expect(await read()).toBe('收尾');
  for (const intent of ['archive_only', 'cancel']) {
    sqlite.prepare("UPDATE messages SET agent_meta = ? WHERE id = 'finish'").run(meta(intent));
    expect(await read()).toBeUndefined();
  }
  sqlite.prepare("UPDATE messages SET agent_meta = ?, content = ? WHERE id = 'finish'")
    .run(meta('closeout_only'), JSON.stringify({ text: '暂停' }));
  expect(await read()).toBeUndefined();
  put.run('later', 'later', JSON.stringify({ text: '取消' }), meta('cancel'));
  expect((await readAgentBotGoalVersion(owner, 'lead', 'a'))?.id).toBe('later');
});

it('passes only the closeout target’s evidence and rejects missing selected attachments', async () => {
  const put = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, ?)`);
  const meta = (rootId: string, targets: unknown[]) => JSON.stringify({
    buddyParallel: { surface: 'agent-duplex', rootId, state: 'running', targets },
  });
  const attachment = (id: string) => ({ id, name: id + '.png', category: 'image', path: '/' + id, mimeType: 'image/png' });
  const first = attachment('first');
  const second = attachment('second');
  const proof = attachment('proof');
  const privateFile = attachment('private');
  const quote = { rootId: 'a', state: 'completed', part: 'Approved screenshot', attachmentIds: ['input:proof'] };
  const target = { rootId: 'a', state: 'running', intent: 'closeout', part: 'If approved, close out', useQuote: true, attachmentIds: ['input:first', 'quote:proof'] };
  put.run('quoted', 'quoted', JSON.stringify({ text: 'Approved screenshot plus unrelated data', duplexAttachments: [proof, privateFile] }),
    meta('a', [quote, { rootId: 'b', state: 'completed', part: 'unrelated data', attachmentIds: ['input:private'] }]), 10);
  put.run('close', 'close', JSON.stringify({ text: 'If approved, close out; preserve the other activity', replyQuote: { clientId: 'quoted' }, duplexAttachments: [first, second] }),
    meta('a', [target, { rootId: 'b', state: 'running', attachmentIds: ['input:second'] }]), 20);
  const owner = { db, assertCurrent: () => undefined };
  const scope = { sessionId: 'lead', botId: 'bot', clearedAt: null, inputId: 'close', rootId: 'a' };
  expect(await readAgentBotCloseoutMaterial(owner, scope)).toMatchObject({
    directRequest: undefined, files: [first, proof], background: { quote: { id: 'quoted', text: 'Approved screenshot' } }, authoredText: 'If approved, close out',
  });
  expect(await readAgentBotCloseoutMaterial(owner, { ...scope, rootId: 'b' }))
    .toMatchObject({ files: [second] });
  const review = { parentSessionId: 'lead', rootId: 'a', sourceClientId: 'close', permissionMode: 'auto', clearedAt: null };
  expect(await readAgentBotContinuationOwnerText(owner, review)).toBe('If approved, close out');
  expect(await readAgentBotContinuationOwnerText(owner, { ...review, rootId: 'b' })).toBeUndefined();
  expect(await readAgentBotContinuationOwnerText(owner, { ...review, clearedAt: 20 })).toBeUndefined();
  sqlite.prepare('UPDATE messages SET rewind_at = ? WHERE id = ?').run(30, 'quoted');
  expect(await readAgentBotCloseoutMaterial(owner, scope)).toBeUndefined();
});

it('projects each resolved topic into its own bubble and keeps the original for disclosure and review', async () => {
  const original = '把另外两个问题修复了，然后直接交付收尾';
  const targets = ['回跳', '换位'].map((topic, index) => ({
    rootId: 'original-' + index, state: 'running', rootInputId: 'original-0',
    assignment: { original, text: '把「' + topic + '」修复了，然后直接交付收尾' },
  }));
  sqlite.prepare("INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at) VALUES (?, 'lead', ?, 'user', ?, ?, ?)").run(
    'original-row', 'original-0', JSON.stringify({ text: original }),
    JSON.stringify({ buddyParallel: { rootId: 'original-0', state: 'running', surface: 'agent-duplex', targets } }), 23);
  for (const { rootId, assignment } of targets) {
    const { rows } = await readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId, clearedAt: null }, []);
    expect(JSON.parse(rows[0]!.content).text).toBe(assignment.text);
    expect(JSON.parse(rows[0]!.agentMeta!).buddyParallel.targets).toEqual([expect.objectContaining({ rootId, assignment })]);
  }
});

async function directFixture() {
  const f = fixture();
  sqlite.exec(`INSERT INTO bot_profile_versions VALUES ('bot', 1, '{"workMode":"agent-duplex"}')`);
  const review = vi.fn<NonNullable<typeof f.ports.scheduleDirectReview>>();
  const lane = vi.fn(f.ports.resolveDuplexLane!);
  const ports = { ...f.ports, scheduleDirectReview: review, resolveDuplexLane: lane,
    directRootOpen: async (parent: string, rootId: string) => parent === 'lead' && rootId === 'A' };
  const task = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'], direct: true } },
  { action: 'dispatch', key: 'direct', title: '核对', message: '只查不改' }, ports));
  const caller = { sessionId: task.sessionId, inputId: 'buddy-activity:dispatch:' + task.id };
  const terminal = () => f.service.onTerminal({ ...caller, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  return { ...f, ports, review, lane, task, caller, terminal };
}

it.each([false, true])('preserves the idle timeout for direct review without resending accepted work (reported: %s)', async reported => {
  const fixture = await directFixture();
  const { task, caller, service, review } = fixture;
  let pending = true;
  const ports = { ...fixture.ports, pending: () => pending, getHeldTerminalReleaseGuard: async () => () => true };
  if (reported) expect(await service.reportDirectReceipt(caller, 'lead', 'done', 'partial evidence', ports)).toBe(true);
  await service.onTerminal({ ...caller, senderSessionId: 'lead', outcome: 'failed', idleTimeout: true, blocked: () => false }, ports);
  expect(review).not.toHaveBeenCalled();
  pending = false;
  expect(await service.releaseHeldTerminal(task.sessionId, ports)).toBe(true);
  expect(review).toHaveBeenCalledOnce();
  expect(review.mock.calls[0]![0]).toMatchObject({ failed: true, idleTimeout: true, sessionId: task.sessionId });
  await service.resolveDirectResult(review.mock.calls[0]![0], '结果待核实', ports);
  expect((await service.listDuplexProjects('lead', ports))[0]?.delivery?.uncertain).toBe(true);
  expect(fixture.starts).toEqual([task.sessionId]);
  expect(fixture.input.size).toBe(0);
});

it('persists a private goal receipt exactly once and keeps it private across delivery recovery', async () => {
  const f = await directFixture();
  expect(await f.service.reportDirectReceipt(f.caller, 'lead', 'done', 'evidence', f.ports)).toBe(true);
  await f.terminal();
  const result = f.review.mock.calls[0]![0];
  const publish = vi.fn().mockRejectedValueOnce(new Error('interrupted')).mockResolvedValue(undefined);
  const ports = { ...f.ports, publish };
  await expect(f.service.resolveDirectResult(result, { goalReceipt: 'evidence' }, ports)).rejects.toThrow('interrupted');
  const restart = createBuddyActivityService();
  await restart.recoverDelivery(ports, () => { throw new Error('recovery'); });
  expect(publish).toHaveBeenCalledTimes(2);
  for (const call of publish.mock.calls) expect(call[7]).toBe(true);
  expect(publish.mock.calls[0]![1]).toEqual(publish.mock.calls[1]![1]);
  expect(await restart.resolveDirectResult(result, 'duplicate', ports)).toBe(false);
});

it('binds direct work to its assistant, holds the private result across restart and delivers once', async () => {
  const f = await directFixture();
  const { task, caller, ports, service } = f;
  expect(await agentBotDispatchedSessions(db, 'lead')).toEqual([task.sessionId]);
  expect(await agentBotDispatchedSessions(db, 'other')).toEqual([]);
  expect(await buddyActivityReturnRoute(db, task.sessionId, 'lead')).toBe('direct');
  expect(await service.reportDirectReceipt(caller, 'other', 'done', 'bad', ports)).toBe(false);
  expect(await service.reportDirectReceipt({ ...caller, inputId: 'old' }, 'lead', 'done', 'bad', ports)).toBe(false);
  expect(await service.reportDirectReceipt(caller, 'lead', 'done', 'raw data', ports)).toBe(true);
  expect(f.review).not.toHaveBeenCalled();
  await f.terminal();
  const result = f.review.mock.calls[0]![0];
  expect(result).toMatchObject({ parent: 'lead', rootId: 'A', failed: false, conclusion: 'raw data' });
  expect(await service.resolveDirectResult(result, { hold: true }, ports)).toBe(true);
  expect(f.chat.size).toBe(0);
  const restart = createBuddyActivityService();
  await restart.recoverDelivery(ports, () => { throw new Error('recovery'); });
  expect(f.review).toHaveBeenCalledTimes(2);
  expect(await restart.resolveDirectResult({ ...result, revision: 0 }, 'stale', ports)).toBe(false);
  expect(await restart.resolveDirectResult(result, '我核对好了。', ports)).toBe(true);
  expect(await restart.resolveDirectResult(result, '重复答复', ports)).toBe(false);
  expect(await buddyActivityReturnRoute(db, task.sessionId, 'lead')).toBe('report');
  expect([...f.chat.values()]).toEqual([{ sessionId: 'lead', message: '我核对好了。' }]);
  expect(f.lane).not.toHaveBeenCalled();
  expect(f.starts).toEqual([task.sessionId]);
});

it('steers a running execution with the selected attachment and rejects completion from the previous assignment', async () => {
  const f = await directFixture();
  const send = vi.fn(async () => ({ ok: true as const, targetSessionId: f.task.sessionId }));
  const target = { id: f.task.id, parentSessionId: 'lead', childSessionId: f.task.sessionId, rootId: 'A', inputIds: ['supplement'] };
  const ports = { ...f.ports, sendDuplexContinuation: send };
  const files = [{ id: 'photo', name: 'photo.png', mimeType: 'image/png', path: '', category: 'image' as const, ext: 'png', size: 1 }];
  expect(await f.service.appendDuplexGoals(target, '按这张图', ports, files, { direct: true, delivery: 'steer' })).toBe(true);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ files, delivery: 'steer', childSessionId: f.task.sessionId }));
  expect(await f.service.reportDirectReceipt(f.caller, 'lead', 'done', 'old', ports)).toBe(false);
  expect(await f.service.appendDuplexGoals(target, '按这张图', ports, files, { direct: true })).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

const execution = { available: () => true, active: () => false, queued: () => false };

async function conversationFixture(mixed = false, stopped = false) {
  const fixture = await directFixture();
  const sessionId = fixture.task.sessionId;
  sqlite.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('核对金额', sessionId);
  const save = sqlite.prepare(`INSERT OR IGNORE INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const target = { rootId: 'A', state: mixed ? 'running' : stopped ? 'failed' : 'completed' };
  save.run('main', 'lead', 'A', 'user', '查金额', JSON.stringify({
    buddyParallel: { ...target, surface: 'agent-duplex', targets: [target] },
  }), 100);
  if (stopped) {
    await fixture.service.onTerminal({ ...fixture.caller, senderSessionId: 'lead', outcome: 'cancelled', blocked: () => false }, fixture.ports);
    expect(await fixture.service.resolveDirectResult(fixture.review.mock.calls[0]![0], '本轮已取消', fixture.ports)).toBe(true);
    save.run('cancel', 'lead', 'cancel', 'assistant', '本轮已取消', JSON.stringify({ turnCompleted: true,
      buddyParallel: { ...target, surface: 'agent-duplex', inputIds: ['A'], messageKind: 'delivery' } }), 101);
  } else if (!mixed) {
    await fixture.service.reportDirectReceipt(fixture.caller, 'lead', 'done', '查到 153', fixture.ports);
    await fixture.terminal();
    expect(await fixture.service.resolveDirectResult(fixture.review.mock.calls[0]![0], '金额是 153。', fixture.ports)).toBe(true);
  }
  save.run('local', sessionId, 'local', 'user', JSON.stringify({ text: stopped ? '继续' : '校正金额，暂时不要上线',
    files: [{ name: '明细.csv', path: '/private/path' }] }), null, 200);
  const failed = vi.fn();
  const bridge = createExecutionBridge(failed);
  type Ports = Parameters<typeof bridge.accept>[0];
  const ports = { db, client: { drizzle: db } as unknown as DbClient, assertCurrent() {}, notify: vi.fn(),
    available: () => true, review: vi.fn<Ports['review']>().mockResolvedValue('{"disposition":"silent"}'),
    publish: vi.fn<Ports['publish']>().mockResolvedValue(undefined) };
  const accept = () => bridge.accept(ports, sessionId, 'local', mixed ? [fixture.caller.inputId, 'local'] : ['local']);
  const finish = () => {
    save.run('answer', sessionId, 'out', 'assistant', '已校正为 157，未上线', JSON.stringify({
      replyToClientId: 'local', turnCompleted: true }), 300);
    return bridge.finish(ports, sessionId, 'local', { activeInputId: 'local', outcome: 'completed', outputId: 'out' });
  };
  const projects = () => fixture.service.listDuplexProjects('lead', fixture.ports);
  const inbox = async (active = false, waiting = false, queued = false) => {
    const [item] = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'A', transcript: {} },
      { botId: 'bot', clearedAt: null, execution: { ...execution, active: () => active, queued: () => queued } },
      await projects(), () => waiting);
    return item!;
  };
  const transcript = async () => {
    const { executionUpdated, executionResult } = await inbox();
    return readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId: 'A', clearedAt: null,
      executionUpdated, executionResult }, [fixture.task.id]);
  };
  return { fixture, ports, bridge, sessionId, failed, accept, finish, inbox, transcript, save, projects };
}

const continuing = JSON.stringify({ disposition: 'silent', assessment: { relation: 'same', evidence: ['local'] } });
const delivered = JSON.stringify({ disposition: 'silent', assessment: { relation: 'same',
  evidence: ['local', 'out'], fulfillment: 'met', summary: '已给出核对方案' } });

it.each([true, false])('keeps an explicit stop until a scoped user resume in the task (resume %s)', async resume => {
  const { ports, bridge, accept, finish, sessionId, inbox } = await conversationFixture();
  const work = { rootId: 'A', state: 'running' as const, directSession: { sessionId } };
  await updateAgentBotInput(ports, 'lead', 'A', meta => ({ ...meta, targets: [bindGoal({ ...work, state: 'completed' }, true, null)] }));
  await pauseExecutionGoal(ports, sessionId);
  expect((await inbox()).followUp?.state).toBe('paused');
  expect(await canBindGoal(ports, 'lead', work)).toBe(false);
  expect(await canBindGoal(ports, 'lead', { ...work, resumeFrom: { anchor: 'A', revision: 1 } })).toBe(true);
  ports.review.mockResolvedValueOnce(resume ? JSON.stringify({ ...JSON.parse(continuing), control: 'resume' }) : continuing)
    .mockResolvedValueOnce(JSON.stringify({ disposition: 'silent', assessment: {
      relation: 'same', evidence: ['local'], fulfillment: 'needs_user', summary: '等待用户确认' } }));
  await accept();
  await bridge.idle(sessionId);
  expect((await inbox()).followUp?.state).toBe(resume ? 'active' : 'paused');
  await finish();
  await bridge.idle(sessionId);
  expect((await inbox()).followUp?.state).toBe('paused');
  expect(ports.publish).not.toHaveBeenCalled();
});

it.each([true, false])('continues only the unfinished original work through a real delegation (new session %s)', async newSession => {
  const { owner, event, read, decision } = followUpFixture();
  const { service, ports, caller, task, terminal, review, starts } = await directFixture();
  await service.reportDirectReceipt(caller, 'lead', 'done', '本地检查通过，缺远端', ports);
  await terminal();
  await service.resolveDirectResult(review.mock.calls[0]![0], '等待前置提交', ports);
  const [project] = await service.listDuplexProjects('lead', ports);
  const send = vi.fn(async () => ({ ok: true as const, targetSessionId: task.sessionId }));
  const host: Parameters<typeof followUpAgentBotGoals>[4] = {
    sessionId: 'lead', botId: 'bot', clearedAt: null, permission: 'default',
    assertCurrent: async () => {}, available: () => true, busy: () => false, registered: async () => true,
    receipts: () => ({ ...ports, sendDuplexContinuation: send }),
    prepareDispatch: async request => {
      expect(request.context).toContain('核对远端');
      expect(request.message).toContain('核对交付');
      return ports;
    },
    limited: vi.fn(), warn: vi.fn(),
  };
  const trigger = async (id: string, rootId: string, action: 'waiting' | 'continue') => {
    const { eventId, receipt } = event(id, rootId);
    const change = { ...decision, action, revision: (await read()).followUp!.revision, sessionId: task.sessionId,
      taskRevision: project!.view.revision, ...(newSession && { newSession: true as const }) };
    await followUpAgentBotGoals(owner, service, { clientId: eventId, receipt: { ...receipt, messageKind: 'delivery' } }, [change], host);
  };
  await trigger('wait', 'A', 'waiting');
  await trigger('ready', 'B', 'continue');
  expect(host.warn).not.toHaveBeenCalled();
  expect((await read()).followUp?.state).toBe('active');
  expect(starts).toHaveLength(newSession ? 2 : 1);
  expect(send).toHaveBeenCalledTimes(newSession ? 0 : 1);
  const latest = (await service.listDuplexProjects('lead', ports)).at(-1)!;
  expect(latest).toMatchObject({ direct: true, rootId: 'A', inputIds: ['A'] });
  expect(latest.delivery).toBeUndefined();
});

it.each([true, false])('projects a stopped delegation through queue, running, user decision and verified completion (silent %s)', async silent => {
  const { ports, bridge, accept, finish, sessionId, inbox, transcript, save, projects, fixture } = await conversationFixture(false, true);
  expect(await inbox()).toMatchObject({ state: 'failed', projects: [{ phase: 'failed' }] });
  expect((await transcript()).latestResult?.clientId).toBe('cancel');
  expect(await inbox(false, false, true)).toMatchObject({ state: 'failed', projects: [{ phase: 'queued' }] });
  const gate = Promise.withResolvers<string>();
  ports.review.mockReturnValueOnce(gate.promise).mockResolvedValueOnce(silent ? delivered : JSON.stringify({
    ...JSON.parse(delivered), disposition: 'publish', reply: '方案已给出。' }));
  ports.publish.mockImplementation(async ({ rootId, anchor }, id, text, current) => {
    expect(await current()).toBe(true);
    save.run(id, 'lead', id, 'assistant', text, JSON.stringify({ turnCompleted: true, buddyParallel: {
      rootId, surface: 'agent-duplex', inputIds: [anchor], messageKind: 'progress', state: 'completed' } }), 400);
  });
  await accept();
  expect(ports.notify).toHaveBeenCalledWith('bot');
  expect(await inbox(true)).toMatchObject({ state: 'reviewing', projects: [{ phase: 'working', progress: null }] });
  gate.resolve(continuing);
  await bridge.idle(sessionId);
  expect(await inbox(true)).toMatchObject({ state: 'running', projects: [{ phase: 'working' }] });
  expect(await inbox(true, true)).toMatchObject({ state: 'waiting', projects: [{ phase: 'waiting' }] });
  expect((await inbox()).state).toBe('reviewing');
  for (let index = 0; index < 44; index++) {
    const rootId = 'newer' + index;
    save.run(rootId, 'lead', rootId, 'user', '其他任务', JSON.stringify({ buddyParallel:
      { rootId, surface: 'agent-duplex', state: 'completed' } }), Date.now() + index);
  }
  const page = await readAgentBotActivityInbox(db, { sessionId: 'lead' },
    { botId: 'bot', clearedAt: null, execution: { ...execution, active: () => true } },
    { active: [], loadPage: projects }, () => false);
  expect(page[0]).toMatchObject({ rootId: 'A', state: 'running' });
  await finish();
  await bridge.idle(sessionId);
  await finish();
  await bridge.recover(ports);
  await bridge.idle(sessionId);
  expect(ports.review).toHaveBeenCalledTimes(2);
  expect(ports.review.mock.calls[1]?.[1].requirements).toEqual([{ inputId: 'A', text: '查金额', constraints: [] }]);
  expect(ports.publish).toHaveBeenCalledTimes(silent ? 0 : 1);
  expect(await inbox()).toMatchObject({ state: 'completed', projects: [{ phase: 'completed', progress: '已给出核对方案' }] });
  expect((await projects())[0]?.view.phase).toBe('failed');
  expect(fixture.starts).toEqual([sessionId]);
  const history = await transcript();
  expect(history.rows.map(row => row.clientId)).toContain('cancel');
  expect(history.latestResult).toEqual(silent ? { sessionId, clientId: 'out', summary: '已给出核对方案' }
    : { clientId: ports.publish.mock.calls[0]![1], summary: '方案已给出。' });
  expect(JSON.stringify(history)).not.toContain('已校正为 157');
  const recent = await recentExecutionChats(ports, 'lead', [{ sessionId, activityId: 'A' }]);
  expect(recent.get(sessionId)).toMatchObject({ text: '继续', outputId: 'out', assessment: { fulfillment: 'met' } });
  sqlite.exec("UPDATE messages SET rewind_at=500 WHERE id='answer'");
  expect((await inbox()).state).toBe('reviewing');
  expect((await transcript()).latestResult).toBeUndefined();
});

it('retains the verified goal while a later independent question is queued, answered or withdrawn', async () => {
  const { ports, bridge, accept, finish, sessionId, inbox, transcript, save } = await conversationFixture(false, true);
  ports.review.mockResolvedValueOnce(continuing).mockResolvedValueOnce(delivered).mockResolvedValue(JSON.stringify({
    disposition: 'silent', assessment: { relation: 'background', evidence: ['unrelated'] },
  }));
  await accept();
  await finish();
  await bridge.idle(sessionId);
  expect(await inbox(false, false, true)).toMatchObject({ state: 'completed', projects: [{ phase: 'queued' }],
    executionResult: { clientId: 'out' } });
  save.run('unrelated', sessionId, 'unrelated', 'user', '临时问个其他问题', null, 301);
  await bridge.accept(ports, sessionId, 'unrelated', ['unrelated']);
  await bridge.idle(sessionId);
  expect(await inbox(true)).toMatchObject({ state: 'completed', projects: [{ phase: 'working' }] });
  save.run('other', sessionId, 'other', 'assistant', '临时回复', JSON.stringify({ replyToClientId: 'unrelated', turnCompleted: true }), 302);
  await bridge.finish(ports, sessionId, 'unrelated', { activeInputId: 'unrelated', outcome: 'completed', outputId: 'other' });
  await bridge.idle(sessionId);
  expect((await transcript()).latestResult?.clientId).toBe('out');
  sqlite.exec("UPDATE messages SET rewind_at=303 WHERE id='unrelated'");
  expect((await transcript()).latestResult?.clientId).toBe('out');
  sqlite.exec("UPDATE messages SET content='新的要求' WHERE id='main'");
  expect(await inbox()).toMatchObject({ state: 'reviewing' });
  expect((await transcript()).latestResult).toBeUndefined();
  expect((await recentExecutionChats(ports, 'lead', [{ sessionId, activityId: 'A' }])).size).toBe(0);
});

it('isolates interleaved sessions and retains a sibling blocker when only one result meets its requirements', async () => {
  const { ports, bridge, accept, finish, sessionId, inbox, transcript, save, fixture } = await conversationFixture(false, true);
  const sibling = mustRead(await fixture.service.run({ sessionId: 'lead', requestId: 'second', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'], direct: true } },
  { action: 'dispatch', key: 'second', title: '独立复查', message: '再复查一次' }, fixture.ports));
  sqlite.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('独立复查', sibling.sessionId);
  const caller = { sessionId: sibling.sessionId, inputId: 'buddy-activity:dispatch:' + sibling.id };
  await fixture.service.onTerminal({ ...caller, senderSessionId: 'lead', outcome: 'cancelled', blocked: () => false }, fixture.ports);
  expect(await fixture.service.resolveDirectResult(fixture.review.mock.calls.at(-1)![0], '复查取消', fixture.ports)).toBe(true);
  save.run('second-input', sibling.sessionId, 'second-input', 'user', '继续', null, 200);
  ports.review.mockImplementation(async (_, event) => {
    if (event.sessionId === sessionId) return event.outcome ? delivered : continuing;
    return JSON.stringify({ disposition: 'silent', assessment: { relation: 'same', evidence: ['second-input'],
      ...(event.outcome && { fulfillment: 'needs_user', summary: '仍缺复查凭证' }) } });
  });
  await Promise.all([accept(), bridge.accept(ports, sibling.sessionId, 'second-input', ['second-input'])]);
  await bridge.finish(ports, sibling.sessionId, 'second-input', { activeInputId: 'second-input', outcome: 'completed' });
  await finish();
  await Promise.all([bridge.idle(sessionId), bridge.idle(sibling.sessionId)]);
  const detail = await inbox();
  expect(detail.projects).toEqual(expect.arrayContaining([
    expect.objectContaining({ sessionId, phase: 'completed', progress: '已给出核对方案' }),
    expect.objectContaining({ sessionId: sibling.sessionId, phase: 'completed', progress: '仍缺复查凭证' }),
  ]));
  expect(detail.state).toBe('waiting');
  expect((await transcript()).latestResult).toBeUndefined();
  expect(ports.publish).not.toHaveBeenCalled();
  expect(fixture.starts).toHaveLength(2);
  expect(fixture.closeouts).toEqual([]);
});

it('includes earlier same-goal corrections in a later review and drops a judgment if their source is withdrawn', async () => {
  const { ports, bridge, accept, sessionId, inbox, save } = await conversationFixture();
  ports.review.mockResolvedValueOnce(continuing).mockResolvedValueOnce(JSON.stringify({ disposition: 'silent',
    assessment: { relation: 'same', evidence: ['local'], fulfillment: 'partial', summary: '只核对，暂不上线' } }))
    .mockResolvedValueOnce(continuing.replace('local', 'next')).mockResolvedValueOnce(delivered.replace('local', 'next'));
  await accept();
  await bridge.finish(ports, sessionId, 'local', { activeInputId: 'local', outcome: 'cancelled' });
  await bridge.idle(sessionId);
  save.run('next', sessionId, 'next', 'user', '继续', null, 201);
  await bridge.accept(ports, sessionId, 'next', ['next']);
  save.run('answer', sessionId, 'out', 'assistant', '新的方案', JSON.stringify({ replyToClientId: 'next', turnCompleted: true }), 302);
  await bridge.finish(ports, sessionId, 'next', { activeInputId: 'next', outcome: 'completed', outputId: 'out' });
  await bridge.idle(sessionId);
  expect(ports.review.mock.calls.at(-1)?.[1].requirements).toEqual([
    { inputId: 'A', text: '查金额', constraints: [] },
    { sessionId, inputId: 'local', text: '校正金额，暂时不要上线', constraints: [] },
  ]);
  expect(await inbox()).toMatchObject({ state: 'completed', executionResult: { clientId: 'out' } });
  sqlite.exec("UPDATE messages SET rewind_at=303 WHERE id='local'");
  expect((await inbox()).state).toBe('reviewing');
  expect((await inbox()).executionResult).toBeUndefined();
});

it('keeps an unrelated chat out of the failed goal and rejects invented evidence, controls and unfinished answers', async () => {
  const { ports, bridge, accept, finish, sessionId, inbox, transcript } = await conversationFixture(false, true);
  ports.review.mockResolvedValue('{"disposition":"silent","assessment":{"relation":"background","evidence":["local"]}}');
  await accept();
  await bridge.idle(sessionId);
  expect(await inbox(true)).toMatchObject({ state: 'failed', projects: [{ phase: 'working' }] });
  await finish();
  await bridge.idle(sessionId);
  expect(await inbox()).toMatchObject({ state: 'failed', projects: [{ phase: 'completed' }] });
  expect((await transcript()).latestResult?.clientId).toBe('cancel');
  const event = ports.review.mock.calls[1]![1];
  expect(() => readExecutionDecision(delivered, { ...event, outputId: 'other' })).toThrow();
  expect(() => readExecutionDecision(delivered, { ...event, outcome: 'cancelled' })).toThrow();
  expect(() => readExecutionDecision(delivered, { ...event, answer: undefined })).toThrow();
  expect(() => readExecutionDecision(JSON.stringify({ ...JSON.parse(delivered), intent: 'closeout' }), event)).toThrow();
  expect(() => readExecutionDecision(delivered.replace('"relation"', '"rootId":"other","relation"'), event)).toThrow();
});

it('accepts the supported execution review aliases while rejecting unrelated fields', () => {
  const event = {
    source: 'execution_result' as const, sessionId: 'execution', inputId: 'input',
    text: '完成核对', attachments: [], outcome: 'completed' as const, answer: '金额是 153',
    outputId: 'output',
  };
  expect(readExecutionDecision(JSON.stringify({
    review: { action: 'publish', text: '金额是 153。' },
  }), event)).toEqual({ disposition: 'publish', reply: '金额是 153。' });
  expect(readExecutionDecision(JSON.stringify({
    action: 'silent', assessment: {
      relation: 'same', evidence: ['input', 'output'], fulfillment: 'partial', summary: '已核对金额，仍需后续处理',
    },
  }), event)).toMatchObject({ disposition: 'silent', assessment: { relation: 'same' } });
  expect(() => readExecutionDecision(JSON.stringify({
    review: { action: 'publish', text: '金额是 153。', send_to_session: {} },
  }), event)).toThrow();
});

it.each(['failed', 'cancelled', 'completed'] as const)('keeps a missing deliverable separate from a %s turn', async outcome => {
  const { ports, bridge, accept, sessionId, inbox, transcript } = await conversationFixture(false, true);
  ports.review.mockResolvedValueOnce(continuing).mockResolvedValueOnce(JSON.stringify({ disposition: 'silent',
    assessment: { relation: 'same', fulfillment: 'partial', summary: '还缺验收', evidence: ['local'] } }));
  await accept();
  await bridge.finish(ports, sessionId, 'local', { activeInputId: 'local', outcome });
  await bridge.idle(sessionId);
  expect(await inbox()).toMatchObject({ state: outcome === 'completed' ? 'reviewing' : 'failed', projects: [{
    phase: outcome === 'completed' ? 'completed' : 'failed', ...(outcome === 'cancelled' && { cancellation: 'stopped' }),
  }] });
  expect((await transcript()).latestResult).toBeUndefined();
});

it('ignores a stale review and a late completion for identical consecutive user wording', async () => {
  const { ports, bridge, accept, sessionId, inbox, finish, save } = await conversationFixture(false, true);
  const gate = Promise.withResolvers<string>();
  const reviewing = Promise.withResolvers<void>();
  ports.review.mockImplementationOnce(async () => { reviewing.resolve(); return gate.promise; })
    .mockResolvedValueOnce(continuing.replace('local', 'again'));
  await accept();
  await reviewing.promise;
  save.run('again', sessionId, 'again', 'user', '继续', null, 199);
  await bridge.accept(ports, sessionId, 'again', ['again']);
  gate.resolve('{"disposition":"publish","reply":"过期答复"}');
  await finish();
  await bridge.idle(sessionId);
  expect(ports.publish).not.toHaveBeenCalled();
  expect(ports.review.mock.calls.map(([, event]) => event.inputId)).toEqual(['local', 'again']);
  expect(await inbox(true)).toMatchObject({ state: 'running', projects: [{ phase: 'working' }] });
  expect((await recentExecutionChats(ports, 'lead', [{ sessionId, activityId: 'A' }])).get(sessionId)?.inputId).toBe('again');
});

it('retries only the unfinished decision twice, then leaves the completed turn under review', async () => {
  vi.useFakeTimers();
  try {
    const { ports, bridge, accept, finish, sessionId, inbox, fixture } = await conversationFixture(false, true);
    ports.review.mockResolvedValueOnce(continuing).mockRejectedValue(new Error('offline'));
    await accept();
    await bridge.idle(sessionId);
    await finish();
    await bridge.idle(sessionId);
    await vi.advanceTimersByTimeAsync(999);
    expect(ports.review).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await bridge.idle(sessionId);
    await vi.advanceTimersByTimeAsync(5000);
    await bridge.idle(sessionId);
    await bridge.recover(ports);
    await bridge.idle(sessionId);
    expect(ports.review.mock.calls.map(([, event]) => event.source)).toEqual([
      'execution_user_input', 'execution_result', 'execution_result', 'execution_result',
    ]);
    expect(ports.publish).not.toHaveBeenCalled();
    expect(fixture.starts).toEqual([sessionId]);
    expect(await inbox()).toMatchObject({ state: 'reviewing', projects: [{ phase: 'completed' }] });
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])('reconciles a saved publication after restart without a second decision (persisted %s)', async persisted => {
  vi.useFakeTimers();
  try {
    const { ports, bridge, accept, finish, sessionId, save, failed, inbox } = await conversationFixture(false, true);
    ports.review.mockResolvedValueOnce(continuing).mockResolvedValueOnce(JSON.stringify({
      ...JSON.parse(delivered), disposition: 'publish', reply: '结果已核对。' }));
    ports.publish.mockImplementationOnce(async (_, id, text) => {
      if (persisted) save.run(id, 'lead', id, 'assistant', text, JSON.stringify({ turnCompleted: true,
        buddyParallel: { rootId: 'A', surface: 'agent-duplex', messageKind: 'progress', inputIds: ['A'] } }), 400);
      throw new Error('lost acknowledgement');
    });
    await accept();
    await finish();
    await bridge.idle(sessionId);
    const restart = createExecutionBridge(failed);
    await restart.recover(ports);
    await restart.idle(sessionId);
    await vi.advanceTimersByTimeAsync(6000);
    await bridge.idle(sessionId);
    expect(ports.review).toHaveBeenCalledTimes(2);
    expect(ports.publish).toHaveBeenCalledTimes(persisted ? 1 : 2);
    expect(new Set(ports.publish.mock.calls.map(call => call[1])).size).toBe(1);
    expect((await inbox()).state).toBe('completed');
  } finally {
    vi.useRealTimers();
  }
});

it.each(['account', 'revision', 'goal', 'private', 'output'] as const)('revokes pending evidence when %s changes', async change => {
  const { ports, bridge, accept, finish, sessionId, inbox, save } = await conversationFixture(false, true);
  let current = true;
  ports.assertCurrent = () => { if (!current) throw new Error('account changed'); };
  ports.review.mockResolvedValueOnce(continuing).mockImplementationOnce(async () => {
    if (change === 'account') current = false;
    if (change === 'revision') sqlite.exec('UPDATE bot_delegations SET run_sequence=run_sequence+1');
    if (change === 'goal') save.run('stop', 'lead', 'stop', 'user', '取消目标', JSON.stringify({ buddyParallel: {
      surface: 'agent-duplex', rootId: 'A', state: 'completed', targets: [{ rootId: 'A', intent: 'cancel', state: 'completed' }],
    } }), 301);
    if (change === 'private') sqlite.exec("UPDATE messages SET agent_meta=json_set(agent_meta,'$.botPrivateReply',1) WHERE id='answer'");
    if (change === 'output') sqlite.exec("UPDATE messages SET content='替换后的成果' WHERE id='answer'");
    return JSON.stringify({ ...JSON.parse(delivered), disposition: 'publish', reply: '已完成。' });
  });
  await accept();
  await finish();
  await bridge.idle(sessionId);
  expect(ports.review).toHaveBeenCalledTimes(2);
  expect(ports.publish).not.toHaveBeenCalled();
  expect((await inbox()).executionResult).toBeUndefined();
});

it('recovers only a provable legacy progress link and keeps a missing assessment unverified', async () => {
  const { save, sessionId, inbox, transcript, ports, bridge } = await conversationFixture(false, true);
  const state = { parent: 'lead', rootId: 'A', anchor: 'A', inputSeen: true, resultSeen: true,
    terminal: { activeInputId: 'local', outcome: 'completed', outputId: 'out' } };
  sqlite.prepare("UPDATE messages SET agent_meta=? WHERE id='local'").run(JSON.stringify({ agentBotExchange: state }));
  save.run('final', sessionId, 'out', 'assistant', '完整方案', JSON.stringify({ replyToClientId: 'local', turnCompleted: true }), 300);
  const post = (id: string) => save.run(id, 'lead', id, 'assistant', '设计已完成', JSON.stringify({
    turnCompleted: true, buddyParallel: { rootId: 'A', surface: 'agent-duplex', messageKind: 'progress', inputIds: ['A'] },
  }), 400);
  post('other-progress');
  expect((await transcript()).latestResult).toBeUndefined();
  const id = agentBotPublicationId('A', 'local', 'execution_result');
  post(id);
  await bridge.recover(ports);
  expect(await inbox()).toMatchObject({ state: 'reviewing', projects: [{ phase: 'completed' }] });
  expect((await transcript()).latestResult?.clientId).toBe(id);
  expect(ports.review).not.toHaveBeenCalled();
  expect(ports.publish).not.toHaveBeenCalled();
});

it('reviews a completed task’s local input and answer once, updates its goal and keeps a silent answer for later questions', async () => {
  const { fixture, ports, bridge, sessionId, failed, accept, finish } = await conversationFixture();
  ports.review.mockResolvedValueOnce(JSON.stringify({ disposition: 'silent',
    goalUpdate: { title: '核实并校正金额', description: '核对原金额并按明细校正。' } }))
    .mockResolvedValueOnce(JSON.stringify({ disposition: 'silent', progress: '已校正，未上线' }));
  await accept();
  expect(await finish()).toBe(true);
  await bridge.idle(sessionId);
  await accept();
  await finish();
  await bridge.recover(ports);
  await bridge.idle(sessionId);
  expect(failed).not.toHaveBeenCalled();
  expect(ports.review.mock.calls.map(([, event]) => event.source)).toEqual(['execution_user_input', 'execution_result']);
  expect(ports.review.mock.calls[0]?.[1]).toMatchObject({ text: '校正金额，暂时不要上线', attachments: [{ id: 'files:0', name: '明细.csv' }] });
  expect(JSON.stringify(ports.review.mock.calls)).not.toContain('/private/path');
  expect(ports.review.mock.calls[1]?.[1]).toMatchObject({ outcome: 'completed', answer: '已校正为 157，未上线' });
  expect(ports.publish).not.toHaveBeenCalled();
  expect(fixture.starts).toEqual([sessionId]);
  expect(fixture.review).toHaveBeenCalledTimes(1);
  const projects = await fixture.service.listDuplexProjects('lead', fixture.ports);
  const items = await readAgentBotActivityInbox(db, { sessionId: 'lead', rootId: 'A', transcript: {} },
    { botId: 'bot', clearedAt: null, execution }, projects, () => false);
  expect(items[0]).toMatchObject({ title: '核实并校正金额', description: '核对原金额并按明细校正。', projects: [{ progress: '已校正，未上线' }] });
  expect(projects[0]?.goal).toBe('核实并校正金额');
  expect(sqlite.prepare("SELECT objective FROM bot_delegations WHERE parent_session_id='lead' LIMIT 1").pluck().get()).toBe('核实并校正金额');
  expect(items[0]?.executionTimes?.[fixture.task.id]?.updatedAt).toBe(items[0]?.updatedAt);
  const history = await recentExecutionChats(ports, 'lead', [{ sessionId, activityId: 'A' }]);
  expect(history.get(sessionId)?.answer).toBe('已校正为 157，未上线');
  expect((await recentExecutionChats(ports, 'other', [{ sessionId, activityId: 'A' }])).size).toBe(0);
});

it('waits for admission when a task turn completes immediately and keeps the two events ordered', async () => {
  const { ports, bridge, sessionId, failed, accept, finish } = await conversationFixture();
  const [, handled] = await Promise.all([accept(), finish()]);
  expect(handled).toBe(true);
  await bridge.idle(sessionId);
  expect(failed).not.toHaveBeenCalled();
  expect(ports.review.mock.calls.map(([, event]) => event.source)).toEqual(['execution_user_input', 'execution_result']);
});

it('recovers an exact final answer after a crash between persistence and the terminal callback', async () => {
  const { ports, bridge, sessionId, failed, accept } = await conversationFixture();
  await accept();
  await bridge.idle(sessionId);
  const save = sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?,?)');
  save.run('older', sessionId, 'older', 'user', '原始委托', '{}', 150);
  save.run('draft', sessionId, 'draft', 'assistant', '草稿', JSON.stringify({ replyToClientId: 'local', turnCompleted: false }), 300);
  save.run('private', sessionId, 'private', 'assistant', '内部', JSON.stringify({
    replyToClientId: 'local', turnCompleted: true, botPrivateReply: true }), 301);
  const restarted = createExecutionBridge(failed);
  await restarted.recover(ports);
  await restarted.idle(sessionId);
  expect(ports.review).toHaveBeenCalledOnce();
  save.run('final', sessionId, 'final', 'assistant', '本轮已校正', JSON.stringify({ replyToClientId: 'local', turnCompleted: true }), 302);
  await expect(readPersistedActivityTerminal(db, sessionId, 'older')).resolves.toBeUndefined();
  save.run('foreign', sessionId, 'foreign', 'assistant', '另一个任务', JSON.stringify({ replyToClientId: 'else', turnCompleted: true }), 303);
  await restarted.recover(ports);
  await restarted.idle(sessionId);
  expect(ports.review).toHaveBeenCalledTimes(2);
  expect(ports.review.mock.calls[1]?.[1]).toMatchObject({ source: 'execution_result', answer: '本轮已校正' });
  expect(failed).not.toHaveBeenCalled();
});

it('does not surface a task conversation to another user or after clearing its history', async () => {
  const { ports, bridge, sessionId, accept, finish } = await conversationFixture();
  await accept();
  await bridge.idle(sessionId);
  ports.available = () => false;
  await finish();
  await bridge.idle(sessionId);
  expect(ports.review).toHaveBeenCalledOnce();
  sqlite.prepare('UPDATE sessions SET cleared_at=350 WHERE id=?').run(sessionId);
  expect((await recentExecutionChats(ports, 'lead', [{ sessionId, activityId: 'A' }])).size).toBe(0);
});

it('recovers a pending review after restart and publishes only the chosen reply', async () => {
  const { ports, bridge, sessionId, failed, accept, finish } = await conversationFixture();
  await accept();
  await bridge.idle(sessionId);
  ports.review.mockRejectedValueOnce(new Error('offline'));
  await finish();
  await bridge.idle(sessionId);
  expect(failed).toHaveBeenCalledOnce();
  const resumed = createExecutionBridge(failed);
  ports.review.mockResolvedValueOnce(JSON.stringify({ disposition: 'publish', reply: '金额已校正，尚未上线。' }));
  await resumed.recover(ports);
  await resumed.idle(sessionId);
  await resumed.recover(ports);
  await resumed.idle(sessionId);
  expect(ports.publish).toHaveBeenCalledExactlyOnceWith({ parent: 'lead', rootId: 'A', anchor: 'A' },
    expect.stringContaining('agent-bot-publication:'), '金额已校正，尚未上线。', expect.any(Function));
  expect(failed).toHaveBeenCalledOnce();
});

it('leaves the outcome of a steer within a main-chat assignment to the original receipt', async () => {
  const { fixture, ports, bridge, sessionId, accept, finish } = await conversationFixture(true);
  await accept();
  expect(await finish()).toBe(false);
  await bridge.idle(sessionId);
  expect(ports.review.mock.calls.map(([, event]) => event.source)).toEqual(['execution_user_input']);
  await fixture.service.onTerminal({ sessionId, inputId: 'local', activeInputId: 'local', outputId: 'out',
    outcome: 'completed', blocked: () => false }, fixture.ports);
  expect(fixture.review).toHaveBeenCalledOnce();
  expect(fixture.review.mock.calls[0]?.[0]).toMatchObject({ unverifiedAnswer: '已校正为 157，未上线' });
  expect(ports.publish).not.toHaveBeenCalled();
});

it('recovers a missed steer review even when the original assignment already handled its result', async () => {
  const { ports, bridge, sessionId, failed, accept, finish } = await conversationFixture(true);
  ports.review.mockRejectedValue(new Error('offline'));
  await accept();
  expect(await finish()).toBe(false);
  await bridge.idle(sessionId);
  ports.review.mockReset().mockResolvedValue('{"disposition":"silent"}');
  const resumed = createExecutionBridge(failed);
  await resumed.recover(ports);
  await resumed.idle(sessionId);
  expect(ports.review.mock.calls.map(([, event]) => event.source)).toEqual(['execution_user_input']);
});

it('discards a decision if the user archives the goal during review', async () => {
  const { ports, bridge, sessionId, accept } = await conversationFixture();
  ports.review.mockImplementationOnce(async () => {
    sqlite.exec("UPDATE messages SET agent_meta=json_set(agent_meta,'$.agentBotArchivedAt',400) WHERE id='main'");
    return JSON.stringify({ disposition: 'publish', reply: '过期回复', progress: '过期进展' });
  });
  await accept();
  await bridge.idle(sessionId);
  expect(ports.review).toHaveBeenCalledOnce();
  expect(ports.publish).not.toHaveBeenCalled();
  expect(ports.notify).toHaveBeenCalledExactlyOnceWith('bot');
  expect(() => readExecutionDecision('{"disposition":"silent","send_to_session":{}}')).toThrow();
});

it.each(['output', 'reply', 'foreign', 'partial', 'private', 'reported'])('binds missing report evidence to the completed turn (%s)', async mode => {
  const f = await directFixture();
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, ?, ?, 'assistant', ?, ?, ?)`);
  insert.run('answer', f.task.sessionId, 'out', JSON.stringify([{ type: 'text', text: '金额 153' }]),
    JSON.stringify({ replyToClientId: mode === 'foreign' ? 'another' : mode === 'output' ? undefined : f.caller.inputId,
      turnCompleted: mode !== 'partial', botPrivateReply: mode === 'private' }), 100);
  insert.run('later', f.task.sessionId, 'other', 'unrelated', JSON.stringify({ replyToClientId: 'other', turnCompleted: true }), 101);
  if (mode === 'reported') expect(await f.service.reportDirectReceipt(f.caller, 'lead', 'done', '正式结论', f.ports)).toBe(true);
  await f.service.onTerminal({ ...f.caller, senderSessionId: 'lead', outcome: 'completed',
    outputId: mode === 'reply' ? undefined : 'out', blocked: () => false }, f.ports);
  expect(f.review).toHaveBeenCalledTimes(1);
  const result = f.review.mock.calls[0]![0];
  expect(result.unverifiedAnswer).toBe(['output', 'reply'].includes(mode) ? '金额 153' : undefined);
  expect(result.failed).toBe(!['output', 'reply', 'reported'].includes(mode));
  if (mode === 'reported') expect(result.conclusion).toBe('正式结论');
  if (['output', 'reply'].includes(mode)) expect(result.conclusion).toBe('金额 153');
});

it('treats a visible direct answer without a report as delivered evidence and clears closeout delivery blockers', async () => {
  const f = await directFixture();
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, ?, ?, 'assistant', ?, ?, ?)`);
  insert.run('answer', f.task.sessionId, 'out', JSON.stringify([{ type: 'text', text: '改在主工作树，分支 dev' }]),
    JSON.stringify({ replyToClientId: f.caller.inputId, turnCompleted: true }), 100);
  await f.terminal();
  const pending = f.review.mock.calls[0]![0];
  expect(pending).toMatchObject({
    failed: false, unverifiedAnswer: '改在主工作树，分支 dev', conclusion: '改在主工作树，分支 dev',
  });
  expect(await f.service.resolveDirectResult(pending, '已收到最新状态汇总。', f.ports)).toBe(true);
  const [project] = await f.service.listDuplexProjects('lead', f.ports);
  expect(project).toMatchObject({ view: { phase: 'completed' }, conclusion: '改在主工作树，分支 dev' });
  expect(project?.delivery).toMatchObject({ clientId: expect.any(String) });
  expect(project?.delivery?.uncertain).toBeUndefined();
  const row = sqlite.prepare("SELECT context_refs_json FROM bot_delegations WHERE parent_session_id='lead' LIMIT 1").pluck().get() as string;
  expect(JSON.parse(row).publication).toMatchObject({
    text: '已收到最新状态汇总。', conclusion: '改在主工作树，分支 dev', failed: false, uncertain: false,
  });
  expect(classifyCloseoutExecutionResult({
    entry: { sessionId: f.task.sessionId, title: project!.view.title },
    fallbackBusy: false, delivered: project!.view.phase === 'completed', protectedFromArchive: false,
    needsProjectCleanup: false, removed: true, status: 'active',
  })).toMatchObject({ state: 'recycled' });
});

it('keeps a formal conclusion when a missing-report marker also remains', async () => {
  const f = await directFixture();
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, ?, ?, 'assistant', ?, ?, ?)`);
  insert.run('answer', f.task.sessionId, 'out', JSON.stringify([{ type: 'text', text: '金额 153' }]),
    JSON.stringify({ replyToClientId: f.caller.inputId, turnCompleted: true }), 100);
  await f.terminal();
  sqlite.prepare(`UPDATE bot_delegations SET context_refs_json = json_set(
    context_refs_json, '$.conclusion', ?, '$.evidence', ?) WHERE child_session_id = ?`)
    .run('正式结论', '已核对文件', f.task.sessionId);
  await f.service.onTerminal({ ...f.caller, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, f.ports);
  expect(f.review.mock.calls.at(-1)?.[0]).toMatchObject({
    unverifiedAnswer: '金额 153',
    conclusion: '正式结论',
    evidence: '已核对文件',
  });
});

it('retains the old report protocol for direct execution and marks missing reports as unverified', async () => {
  const f = await directFixture();
  await f.terminal();
  const pending = f.review.mock.calls[0]![0];
  expect(pending.failed).toBe(true);
  expect(await f.service.resolveDirectResult(pending, '尚未核实。', f.ports)).toBe(true);
  const next = { id: f.task.id, parentSessionId: 'lead', childSessionId: f.task.sessionId, rootId: 'A', inputIds: ['next'] };
  const sent: string[] = [];
  const ports = { ...f.ports, sendDuplexContinuation: async ({ clientId }: { clientId: string }) => {
    sent.push(clientId);
    return { ok: true as const, targetSessionId: f.task.sessionId };
  } };
  expect(await f.service.appendDuplexGoals(next, '再查一次', ports, undefined, { direct: true })).toBe(true);
  const caller = { sessionId: f.task.sessionId, inputId: sent[0]! };
  const current = mustRead(await f.service.run(caller, { action: 'read' }, ports));
  mustRead(await f.service.run(caller, { action: 'report', activity_id: f.task.id, expected_revision: current.revision,
    phase: 'completed', progress: '查完', conclusion: '已核实', evidence: '文件' }, ports));
  await f.service.onTerminal({ ...caller, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  expect(f.review.mock.calls.at(-1)?.[0]).toMatchObject({ inputIds: ['next'], failed: false, conclusion: '已核实' });
  expect(f.lane).not.toHaveBeenCalled();
});

async function directCloseoutFixture(laneSessionId = 'lane-A') {
  const f = await directFixture();
  const sendDuplexContinuation = vi.fn<NonNullable<Parameters<typeof f.service.appendDuplexGoals>[2]['sendDuplexContinuation']>>(async ({ childSessionId }) =>
    ({ ok: true as const, targetSessionId: childSessionId }));
  const resumeDuplexCloseout = vi.fn<NonNullable<typeof f.ports.resumeDuplexCloseout>>();
  const ports = { ...f.ports, sendDuplexContinuation, resumeDuplexCloseout };
  expect(await f.service.reportDirectReceipt(f.caller, 'lead', 'done', 'raw data', ports)).toBe(true);
  await f.terminal();
  const initial = f.review.mock.calls[0]![0];
  expect(await f.service.resolveDirectResult(initial, '我核对好了。', ports)).toBe(true);
  const delivered = mustRead(await f.service.run({ sessionId: f.task.sessionId }, { action: 'read' }, ports));
  expect(delivered.phase).toBe('completed');
  const authorization = { closeoutId: 'closeout-A', laneSessionId, permissionMode: 'ask', sourceClientId: 'finish' };
  expect(await f.service.appendDuplexGoals({
    id: f.task.id, parentSessionId: 'lead', childSessionId: f.task.sessionId, rootId: 'A', inputIds: [], sourceClientId: 'finish',
  }, 'Verify and finish the direct execution', ports, undefined, {
    forceContinue: true, expectedRevision: delivered.revision, closeoutAuthorization: authorization,
  })).toBe(true);
  const continuationInputId = sendDuplexContinuation.mock.calls.at(-1)![0].clientId;
  const assigned = mustRead(await f.service.run({ sessionId: f.task.sessionId, inputId: continuationInputId }, { action: 'read' }, ports));
  return { f, ports, authorization, continuationInputId, assigned };
}

it('resumes closeout instead of publishing another direct delivery after a closeout continuation reports', async () => {
  const { f, ports, authorization, continuationInputId, assigned } = await directCloseoutFixture();
  expect(f.review).toHaveBeenCalledTimes(1);
  expect(f.chat.size).toBe(1);
  const reported = mustRead(await f.service.run({ sessionId: f.task.sessionId, inputId: continuationInputId }, {
    action: 'report', activity_id: f.task.id, expected_revision: assigned.revision, phase: 'completed',
    progress: '已核对交付和暂存', conclusion: '已核对交付结果', evidence: '核对交付物和暂存登记',
  }, ports));
  expect(reported.phase).toBe('reviewing');
  await f.service.onTerminal({ sessionId: f.task.sessionId, inputId: continuationInputId,
    senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  const clientId = BUDDY_ACTIVITY_CHECKPOINT_PREFIX + f.task.id + ':' + reported.revision;
  const coordination = { delegationId: 'activity:' + f.task.id, senderSessionId: f.task.sessionId, runSequence: reported.revision };
  expect(ports.resumeDuplexCloseout).toHaveBeenCalledExactlyOnceWith({
    authorization, parentSessionId: 'lead', rootId: 'A', activityId: f.task.id, clientId, coordination,
  }, expect.any(Function));
  expect(f.review).toHaveBeenCalledTimes(1);
  expect(f.chat.size).toBe(1);
  expect(f.input.has(clientId)).toBe(false);
  expect(await readBuddyActivityCheckpoint(db, 'lane-A', clientId, coordination)).toBe('ready');
  const closeoutPublish = vi.fn(async () => undefined);
  const published = await createBuddyActivityService().run({
    sessionId: 'lead', coordination, duplex: { rootId: 'A', inputIds: [], laneSessionId: 'lane-A' },
  }, { action: 'publish', activity_id: f.task.id, expected_revision: reported.revision,
    conclusion: 'Verified direct closeout', evidence: 'Verified delivery and temporary inventory' }, { ...ports, publish: closeoutPublish });
  expect(published).toMatchObject({ ok: true, activity: { phase: 'completed', publicationReceipt: { state: 'delivered' } } });
  expect(closeoutPublish).toHaveBeenCalledExactlyOnceWith('lead', `buddy-activity:result:${f.task.id}:1`,
    'Verified direct closeout', expect.any(Function), 'A', { rootId: 'A', inputIds: ['A'] });
  expect(f.chat.size).toBe(1);
  expect(await readBuddyActivityCheckpoint(db, 'lane-A', clientId, coordination)).toBe('covered');
});

it.each(['failed report', 'native failure', 'missing report'] as const)(
  'keeps direct closeout pending without another direct delivery after a %s', async scenario => {
    const { f, ports, continuationInputId, assigned } = await directCloseoutFixture();
    if (scenario === 'failed report') {
      const failed = await f.service.run({ sessionId: f.task.sessionId, inputId: continuationInputId }, {
        action: 'report', activity_id: f.task.id, expected_revision: assigned.revision,
        phase: 'failed', progress: '收尾检查未通过',
      }, ports);
      expect(failed.ok).toBe(true);
      await f.service.onTerminal({ sessionId: f.task.sessionId, inputId: continuationInputId,
        senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
    } else {
      await f.service.onTerminal({ sessionId: f.task.sessionId, inputId: continuationInputId,
        senderSessionId: 'lead', outcome: scenario === 'native failure' ? 'failed' : 'completed', blocked: () => false }, ports);
    }
    expect(ports.resumeDuplexCloseout).not.toHaveBeenCalled();
    expect(f.review).toHaveBeenCalledTimes(1);
    expect(f.chat.size).toBe(1);
    const checkpoint = [...f.input.entries()].find(([clientId]) => clientId.startsWith(BUDDY_ACTIVITY_CHECKPOINT_PREFIX + f.task.id + ':'));
    expect(checkpoint?.[0]).toBe(BUDDY_ACTIVITY_CHECKPOINT_PREFIX + f.task.id + ':' + (assigned.revision + 1));
    expect(checkpoint?.[1].sessionId).toBe('lane-A');
  },
);

it.each(['failed report', 'native failure', 'missing report'] as const)(
  'clears the closeout continuation marker and allows another closeout continuation after %s', async scenario => {
    const { f, ports, continuationInputId, assigned } = await directCloseoutFixture();
    if (scenario === 'failed report') {
      const failed = await f.service.run({ sessionId: f.task.sessionId, inputId: continuationInputId }, {
        action: 'report', activity_id: f.task.id, expected_revision: assigned.revision,
        phase: 'failed', progress: '收尾检查未通过',
      }, ports);
      expect(failed.ok).toBe(true);
      await f.service.onTerminal({ sessionId: f.task.sessionId, inputId: continuationInputId,
        senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
    } else {
      await f.service.onTerminal({ sessionId: f.task.sessionId, inputId: continuationInputId,
        senderSessionId: 'lead', outcome: scenario === 'native failure' ? 'failed' : 'completed', blocked: () => false }, ports);
    }
    const stored = JSON.parse(sqlite.prepare(`SELECT context_refs_json FROM bot_delegations
      WHERE parent_session_id = 'lead' LIMIT 1`).pluck().get() as string);
    expect(stored.closeoutContinuation).toBeUndefined();
    const [project] = await f.service.listDuplexProjects('lead', ports, { rootId: 'A', exhaustive: true });
    expect(project?.closeoutContinuation).toBeUndefined();
    expect(project?.closeoutContinuable).toBe(true);
    const current = mustRead(await f.service.run({ sessionId: f.task.sessionId }, { action: 'read' }, ports));
    expect(await f.service.appendDuplexGoals({
      id: f.task.id, parentSessionId: 'lead', childSessionId: f.task.sessionId, rootId: 'A', inputIds: [], sourceClientId: 'finish-retry',
    }, 'Retry closeout', ports, undefined, {
      forceContinue: true, expectedRevision: current.revision,
      closeoutAuthorization: { closeoutId: 'closeout-A-retry', laneSessionId: 'lane-A', permissionMode: 'ask', sourceClientId: 'finish-retry' },
    })).toBe(true);
    expect(ports.sendDuplexContinuation).toHaveBeenCalledTimes(2);
  },
);

it('ignores a historical closeout continuation marker after its continuation ended', async () => {
  const { f, ports, continuationInputId } = await directCloseoutFixture();
  await f.service.onTerminal({ sessionId: f.task.sessionId, inputId: continuationInputId,
    senderSessionId: 'lead', outcome: 'failed', blocked: () => false }, ports);
  const marker = JSON.stringify({
    authorization: { closeoutId: 'closeout-A', laneSessionId: 'lane-A', permissionMode: 'ask', sourceClientId: 'finish' },
    assignmentInputId: continuationInputId,
  });
  sqlite.prepare(`UPDATE bot_delegations SET context_refs_json = json_set(context_refs_json, '$.closeoutContinuation', json(?))
    WHERE parent_session_id = 'lead'`).run(marker);
  const [project] = await f.service.listDuplexProjects('lead', ports, { rootId: 'A', exhaustive: true });
  expect(project?.closeoutContinuation).toBeUndefined();
  expect(project?.closeoutContinuable).toBe(true);
  const current = mustRead(await f.service.run({ sessionId: f.task.sessionId }, { action: 'read' }, ports));
  expect(await f.service.appendDuplexGoals({
    id: f.task.id, parentSessionId: 'lead', childSessionId: f.task.sessionId, rootId: 'A', inputIds: [], sourceClientId: 'finish-retry',
  }, 'Retry closeout', ports, undefined, {
    forceContinue: true, expectedRevision: current.revision,
    closeoutAuthorization: { closeoutId: 'closeout-A-retry', laneSessionId: 'lane-A', permissionMode: 'ask', sourceClientId: 'finish-retry' },
  })).toBe(true);
});

it('settles a held result and the second answer in a single recoverable publication', async () => {
  const f = await directFixture();
  const ports = { ...f.ports, publish: vi.fn(f.ports.publish), directRootOpen: async () => true };
  const second = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A2', parallelReplyToClientId: 'A',
    duplex: { rootId: 'B', inputIds: ['A'], direct: true } },
  { action: 'dispatch', key: 'direct', title: '第二项', message: '核对另一项', project_path: '/work' }, ports));
  const other = { sessionId: second.sessionId, inputId: 'buddy-activity:dispatch:' + second.id };
  expect(await f.service.reportDirectReceipt(f.caller, 'lead', 'done', 'first', ports)).toBe(true);
  await f.terminal();
  const first = f.review.mock.calls[0]![0];
  expect(await f.service.resolveDirectResult(first, { hold: true }, ports)).toBe(true);
  expect(await f.service.reportDirectReceipt(other, 'lead', 'blocked', 'second', ports)).toBe(true);
  await f.service.onTerminal({ ...other, senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  const next = f.review.mock.calls.at(-1)![0];
  expect(next.failed).toBe(true);
  const failedPublish = { ...ports, publish: async () => { throw new Error('offline'); } };
  await expect(f.service.resolveDirectResult(next, '第一项查完，第二项仍受阻。', failedPublish, [first])).rejects.toThrow('offline');
  await createBuddyActivityService().recoverDelivery(ports, () => { throw new Error('recovery'); });
  const projects = await f.service.listDuplexProjects('lead', ports, { exhaustive: true });
  const [deliveryId] = f.chat.keys();
  expect(projects.map(p => p.delivery?.clientId)).toEqual([deliveryId, deliveryId]);
  expect(f.chat.size).toBe(1);
  expect(projects.find(p => p.rootId === 'B')?.view.phase).toBe('failed');
  const published = ports.publish.mock.calls[0]![5];
  expect(published).toMatchObject({ rootId: 'B', inputIds: ['A'], coveredGoals: [{ rootId: 'A', inputIds: ['A'] }] });
  const save = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,'lead',?,?,?,?,?)`);
  const common = { surface: 'agent-duplex', state: 'running', rootId: 'A' };
  save.run('initial', 'A', 'user', '一起核对', JSON.stringify({ buddyParallel: { ...common,
    targets: ['A', 'B'].map(rootId => ({ rootId, rootInputId: 'A', state: 'running' })) } }), 100);
  save.run('published', deliveryId, 'assistant', '合并答复', JSON.stringify({ turnCompleted: true,
    buddyParallel: { ...common, ...published, state: 'completed', messageKind: 'delivery' } }), 200);
  const owner = { db, assertCurrent() {} };
  const recover = () => collectAgentBotStartupWork(owner, 300, new Map(),
    { reconcile: async () => {}, hasAnswer: async () => false, isShadowed: () => false });
  const startup = await recover();
  const index = await readAgentBotEventIndex(owner, 'lead', null, deliveryId!);
  for (const rootId of ['A', 'B']) {
    expect(startup.finished.get('lead')?.has(startupTargetKey('A', rootId))).toBe(true);
    expect(index.turns.find(turn => turn.rootId === rootId)?.answerId).toBe(deliveryId);
    const detail = await readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId, clearedAt: null }, []);
    expect(detail.latestResult?.clientId).toBe(deliveryId);
  }
  sqlite.exec("UPDATE messages SET rewind_at=250 WHERE id='published'");
  expect((await recover()).finished.size).toBe(0);
  expect(await f.service.resolveDirectResult(first, '重复', ports)).toBe(false);
  expect(f.lane).not.toHaveBeenCalled();
});

it('allows multi-target closeout control commands without per-target instruction while keeping non-intent dispatch fail-closed', async () => {
  const closeoutText = '验收已完成，请把甲和乙两个测试目标收尾并归档，不要动其他目标。';
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,'lead',?,?,?,?,?)`);
  insert.run('close-dual', 'close-dual', 'user', JSON.stringify({ text: closeoutText }), JSON.stringify({
    buddyParallel: {
      rootId: 'goal-a',
      surface: 'agent-duplex',
      state: 'running',
      targets: [
        { rootId: 'goal-a', intent: 'closeout', groupScope: 'each', state: 'running' },
        { rootId: 'goal-b', intent: 'closeout', groupScope: 'each', state: 'running' },
      ],
    },
  }), 100);
  insert.run('dispatch-dual-unsplit', 'dispatch-dual-unsplit', 'user', JSON.stringify({ text: '甲按推荐来\n乙按推荐来' }), JSON.stringify({
    buddyParallel: {
      rootId: 'goal-a',
      surface: 'agent-duplex',
      state: 'running',
      targets: [
        { rootId: 'goal-a', directSession: { sessionId: 'task-a' }, state: 'running' },
        { rootId: 'goal-b', directSession: { sessionId: 'task-b' }, state: 'running' },
      ],
    },
  }), 200);
  const owner = { db, assertCurrent() {} };
  for (const rootId of ['goal-a', 'goal-b']) {
    const material = await readAgentBotCloseoutMaterial(owner, {
      sessionId: 'lead', botId: 'bot', clearedAt: null, inputId: 'close-dual', rootId,
    });
    expect(material?.authoredText).toBe(closeoutText);
    const continuation = await readAgentBotContinuationOwnerText(owner, {
      parentSessionId: 'lead', rootId, sourceClientId: 'close-dual', permissionMode: 'default', clearedAt: null,
    });
    expect(continuation).toBe(closeoutText);
  }
  const blocked = await readAgentBotCloseoutMaterial(owner, {
    sessionId: 'lead', botId: 'bot', clearedAt: null, inputId: 'dispatch-dual-unsplit', rootId: 'goal-a',
  });
  expect(blocked?.authoredText).toBeUndefined();
});

it('delivers explicitly referenced buddyParallel assistant summaries as read-only context on existing-task continuations without leaking private or unrelated goals', async () => {
  const summaryId = 'buddy-activity:result:task-b';
  const summaryText = '1. [验收测试-A] 推荐步骤：回复 ALPHA-OK。\n2. [验收测试-B] 推荐步骤：回复 BETA-OK。';
  const insert = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,'lead',?,?,?,?,?)`);
  insert.run(summaryId, summaryId, 'assistant', summaryText, JSON.stringify({
    turnCompleted: true,
    buddyParallel: {
      rootId: 'goal-b',
      surface: 'agent-duplex',
      state: 'completed',
      messageKind: 'delivery',
      coveredGoals: [{ rootId: 'goal-a', inputIds: ['setup'] }],
    },
  }), 100);
  insert.run('private-b', 'private-b', 'assistant', '私有内部思考', JSON.stringify({
    botPrivateReply: true,
    buddyParallel: { rootId: 'goal-b', surface: 'agent-duplex', state: 'completed' },
  }), 110);
  insert.run('other-goal', 'other-goal', 'assistant', '无关目标的结果', JSON.stringify({
    turnCompleted: true,
    buddyParallel: { rootId: 'goal-other', surface: 'agent-duplex', state: 'completed' },
  }), 120);
  const owner = { db, assertCurrent() {} };
  for (const [rootId, sessionId, instruction] of [
    ['goal-a', 'task-a', '按上一步推荐的步骤处理。'],
    ['goal-b', 'task-b', '后面这个测试目标，按上一步推荐的步骤处理。'],
  ] as const) {
    const background = await readAgentBotBackground(owner, {
      sessionId: 'lead',
      botId: 'bot',
      clearedAt: null,
      target: {
        rootId,
        state: 'running',
        directSession: { sessionId },
        instruction,
        context: { activities: [], inputs: [], messages: [summaryId, 'private-b', 'other-goal'] },
      },
    });
    expect(background?.messages).toEqual([
      { id: summaryId, rootId: 'goal-b', role: 'assistant', createdAt: 100, text: summaryText },
    ]);
    const request = agentBotExecutionRequest([{ id: rootId, text: instruction, constraints: [] }], '', background?.messages);
    expect(request.message).toBe(instruction);
    expect(request.message).not.toContain('ALPHA-OK');
    expect(request.message).not.toContain('BETA-OK');
    expect(request.context).toContain('Reference only.');
    expect(request.context).toContain('assistant> 1. [验收测试-A] 推荐步骤：回复 ALPHA-OK。');
    expect(request.context).toContain('> 2. [验收测试-B] 推荐步骤：回复 BETA-OK。');
    expect(request.context).not.toContain('私有内部思考');
    expect(request.context).not.toContain('无关目标的结果');
  }
});

it('indexes historical duplex attachments within session/clearedAt boundaries and resolves multi-source execution files with byte parity', async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-bot-cross-turn-db-'));
  try {
    const bytesA = Buffer.from('PNG_SHOT_A_BYTES');
    const bytesB = Buffer.from('PNG_SHOT_B_BYTES');
    const bytesOld = Buffer.from('PNG_OLD_CLEARED');
    const bytesOther = Buffer.from('PNG_OTHER_SESSION');
    const pathA = path.join(dir, 'a.png');
    const pathB = path.join(dir, 'b.png');
    const pathOld = path.join(dir, 'old.png');
    const pathOther = path.join(dir, 'other.png');
    await writeFile(pathA, bytesA);
    await writeFile(pathB, bytesB);
    await writeFile(pathOld, bytesOld);
    await writeFile(pathOther, bytesOther);
    const resolve = (url: string) => ({
      'cindy-media://blobs/a.png': pathA,
      'cindy-media://blobs/b.png': pathB,
      'cindy-media://blobs/old.png': pathOld,
      'cindy-media://blobs/other.png': pathOther,
    })[url] ?? path.join(dir, 'missing.png');

    sqlite.exec("UPDATE sessions SET cleared_at = 50 WHERE id = 'lead'");
    sqlite.exec("INSERT INTO sessions(id,title,status) VALUES ('other-session','other','active')");
    const save = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
      VALUES (?,?,?,?,?,?,?)`);
    const fileBody = (id: string, name: string, url: string, size: number) => JSON.stringify({
      text: name,
      duplexAttachments: [{ id, name, category: 'image', ext: '.png', path: '', mimeType: 'image/png', size, url, pathOrigin: 'desktop-host' }],
    });
    save.run('m-old', 'lead', 'old-input', 'user', fileBody('old', 'old.png', 'cindy-media://blobs/old.png', bytesOld.length),
      JSON.stringify({ buddyParallel: { rootId: 'old-input', surface: 'agent-duplex', state: 'completed' } }), 40);
    save.run('m-other', 'other-session', 'other-input', 'user', fileBody('other', 'other.png', 'cindy-media://blobs/other.png', bytesOther.length),
      JSON.stringify({ buddyParallel: { rootId: 'other-input', surface: 'agent-duplex', state: 'completed' } }), 120);
    save.run('m-1', 'lead', 'turn-1', 'user', fileBody('clip-a', 'clipboard-a.png', 'cindy-media://blobs/a.png', bytesA.length),
      JSON.stringify({ buddyParallel: { rootId: 'turn-1', surface: 'agent-duplex', state: 'completed' } }), 100);
    save.run('m-3', 'lead', 'turn-3', 'user', fileBody('clip-b', 'clipboard-b.png', 'cindy-media://blobs/b.png', bytesB.length),
      JSON.stringify({
        buddyParallel: {
          rootId: 'goal-shots',
          surface: 'agent-duplex',
          state: 'running',
          targets: [{
            rootId: 'goal-shots',
            new: { kind: 'question', goal: '读两张截图' },
            attachmentIds: ['input:clip-b', 'input:clip-a'],
            attachmentSources: { 'input:clip-a': 'turn-1' },
            state: 'running',
          }],
        },
      }), 200);
    save.run('m-legacy', 'lead', 'turn-legacy', 'user', fileBody('clip-a', 'clipboard-a.png', 'cindy-media://blobs/a.png', bytesA.length),
      JSON.stringify({
        buddyParallel: {
          rootId: 'goal-legacy',
          surface: 'agent-duplex',
          state: 'running',
          targets: [{ rootId: 'goal-legacy', new: { kind: 'question', goal: '旧元数据' }, attachmentIds: ['input:clip-a'], state: 'running' }],
        },
      }), 210);
    save.run('m-cross', 'lead', 'turn-cross', 'user', JSON.stringify({ text: '越界' }),
      JSON.stringify({
        buddyParallel: {
          rootId: 'goal-cross',
          surface: 'agent-duplex',
          state: 'running',
          targets: [{
            rootId: 'goal-cross',
            new: { kind: 'question', goal: '越界' },
            attachmentIds: ['input:old', 'input:other'],
            attachmentSources: { 'input:old': 'old-input', 'input:other': 'other-input' },
            state: 'running',
          }],
        },
      }), 220);

    const owner = { db, assertCurrent() {} };
    const index = await readAgentBotEventIndex(owner, 'lead', 50, 'turn-3', undefined, resolve);
    const indexedIds = index.messages.flatMap(m => m.attachments?.map(a => a.id) ?? []);
    expect(indexedIds).toContain('input:clip-a');
    expect(indexedIds).not.toContain('input:old');
    expect(indexedIds).not.toContain('input:other');

    const goals = await visibleDuplexGoals(owner, 'lead', 'goal-shots');
    expect(goals).toHaveLength(1);
    expect(goals[0]?.missingAttachmentIds).toBeUndefined();
    expect(goals[0]?.files.map(f => f.id)).toEqual(['clip-b', 'clip-a']);
    expect(await readFile(resolve(goals[0]!.files[0]!.url!))).toEqual(bytesB);
    expect(await readFile(resolve(goals[0]!.files[1]!.url!))).toEqual(bytesA);

    const material = await readAgentBotCloseoutMaterial(owner, {
      sessionId: 'lead', botId: 'bot', clearedAt: 50, inputId: 'turn-3', rootId: 'goal-shots',
    });
    expect(material?.files.map(f => f.id)).toEqual(['clip-b', 'clip-a']);

    const legacyGoals = await visibleDuplexGoals(owner, 'lead', 'goal-legacy');
    expect(legacyGoals[0]?.missingAttachmentIds).toBeUndefined();
    expect(legacyGoals[0]?.files.map(f => f.id)).toEqual(['clip-a']);

    const crossGoals = await visibleDuplexGoals(owner, 'lead', 'goal-cross');
    expect(crossGoals[0]?.missingAttachmentIds).toEqual(['input:old', 'input:other']);
    const crossMaterial = await readAgentBotCloseoutMaterial(owner, {
      sessionId: 'lead', botId: 'bot', clearedAt: 50, inputId: 'turn-cross', rootId: 'goal-cross',
    });
    expect(crossMaterial).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('reports pending Agent Bot result review and publication without treating delivered or user-blocked work as pending', async () => {
  sqlite.exec(`INSERT INTO sessions(id,source,status) VALUES
    ('exec-review','bot','active'), ('exec-publish','bot','active'), ('exec-blocked','bot','active'), ('exec-settled','bot','active');`);
  const insert = sqlite.prepare(`INSERT INTO bot_delegations(id,requesting_bot_id,parent_session_id,child_session_id,
    objective,status,completion_delivered_at,completed_at,created_at,updated_at,accepted_at,context_refs_json)
    VALUES (?, 'bot', 'lead', ?, 'Goal', ?, ?, ?, 10, 10, 1, ?)`);
  const context = (rootId: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    version: 1, phase: 'reviewing', duplex: { direct: true, rootId, inputIds: [rootId] },
    checkpoint: { sessionId: 'lead', ready: true }, ...extra,
  });
  insert.run('activity:review', 'exec-review', 'waiting', null, null, context('review'));
  expect(await hasPendingAgentBotResult(db)).toBe(true);
  expect(await hasPendingAgentBotResult(db, sessionId => sessionId === 'exec-review')).toBe(false);

  sqlite.prepare('UPDATE bot_delegations SET context_refs_json = ? WHERE id = ?')
    .run(context('review', { checkpoint: { sessionId: 'lead', ready: true, settled: true } }), 'activity:review');
  expect(await hasPendingAgentBotResult(db)).toBe(false);

  insert.run('activity:publish', 'exec-publish', 'completed', null, 20, context('publish', { phase: 'completed',
    publication: { sessionId: 'lead', text: 'Result', sourceRevision: 1 } }));
  expect(await hasPendingAgentBotResult(db)).toBe(true);
  sqlite.prepare('UPDATE bot_delegations SET completion_delivered_at = 21 WHERE id = ?').run('activity:publish');
  expect(await hasPendingAgentBotResult(db)).toBe(false);

  insert.run('activity:blocked', 'exec-blocked', 'waiting', null, null, context('blocked'));
  expect(await hasPendingAgentBotResult(db, sessionId => sessionId === 'exec-blocked')).toBe(false);
  sqlite.prepare("UPDATE bot_delegations SET context_refs_json = ?, status = 'completed', completed_at = 30 WHERE id = ?")
    .run(context('blocked', { phase: 'completed' }), 'activity:blocked');
  expect(await hasPendingAgentBotResult(db, sessionId => sessionId === 'exec-blocked')).toBe(true);

  insert.run('activity:settled', 'exec-settled', 'failed', null, 40, context('settled', { phase: 'failed' }));
  sqlite.prepare('DELETE FROM bot_delegations WHERE id = ?').run('activity:blocked');
  sqlite.prepare('UPDATE bot_delegations SET status = ?, completion_delivered_at = ? WHERE id = ?')
    .run('completed', 22, 'activity:publish');
  expect(await hasPendingAgentBotResult(db)).toBe(false);
});

it('returns a stranded direct closeout report to review once without claiming delivery', async () => {
  const { f, ports, continuationInputId, assigned } = await directCloseoutFixture('lead');
  const reported = mustRead(await f.service.run({ sessionId: f.task.sessionId, inputId: continuationInputId }, {
    action: 'report', activity_id: f.task.id, expected_revision: assigned.revision, phase: 'completed',
    progress: '已完成核对', conclusion: '已核对原交付', evidence: '核对交付物和暂存登记',
  }, ports));
  await f.service.onTerminal({ sessionId: f.task.sessionId, inputId: continuationInputId,
    senderSessionId: 'lead', outcome: 'completed', blocked: () => false }, ports);
  expect(ports.resumeDuplexCloseout).toHaveBeenCalledOnce();
  const restart = createBuddyActivityService();
  let live = true;
  await restart.recoverDelivery({ ...ports, hasLiveCheckpoint: () => live }, () => { throw new Error('Recovery failed'); });
  const fallback = ports.resumeDuplexCloseout.mock.calls.at(-1)![1];
  expect(await fallback()).toMatchObject({ ok: false });
  expect(f.review).toHaveBeenCalledOnce();
  live = false;
  expect(await fallback()).toMatchObject({ ok: true });
  expect(await fallback()).toMatchObject({ ok: false });
  expect(f.review).toHaveBeenCalledTimes(2);
  const result = f.review.mock.calls.at(-1)![0];
  expect(result).toMatchObject({ revision: reported.revision, failed: false, conclusion: '已核对原交付' });
  const [pending] = await restart.listDuplexProjects('lead', ports);
  expect(pending?.delivery).toBeUndefined();
  expect(pending?.closeoutContinuation).toBeUndefined();
  expect(await restart.resolveDirectResult(result, '已核验本次结果', ports)).toBe(true);
  const [settled] = await restart.listDuplexProjects('lead', ports);
  expect(settled?.delivery).toBeDefined();
  expect(settled?.view.phase).toBe('completed');
});

it('keeps pending archive authority through a failed archive prerequisite only', async () => {
  const owner = { db, assertCurrent() {} };
  const add = (id: string, state: string, extra: object) => sqlite.prepare(
    "INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES (?,'lead',?,'user','request',?,100)",
  ).run(id, id, JSON.stringify({ buddyParallel: { rootId: 'work', surface: 'agent-duplex', state, targets: [
    { rootId: 'work', state, ...extra },
  ] } }));
  const read = (permissionMode = 'ask') =>
    readAgentBotControlSource(owner, 'lead', null, 'source', ['work'], { permissionMode });
  add('source', 'completed', { afterDelivery: 'closeout_and_archive', afterDeliveryPermission: 'ask', afterDeliveryPending: true });
  sqlite.prepare("UPDATE messages SET agent_meta=json_set(agent_meta, '$.buddyParallel.targets[0].state', 'failed') WHERE client_id='source'").run();
  expect(await read()).toBeUndefined();
  expect((await readAgentBotControlSource(owner, 'lead', null, 'source', ['work'],
    { permissionMode: 'ask', verifiedReports: true }))?.target?.afterDelivery).toBe('closeout_and_archive');
  sqlite.prepare("UPDATE messages SET agent_meta=json_set(agent_meta, '$.buddyParallel.targets[0].state', 'completed') WHERE client_id='source'").run();
  add('archive', 'failed', { intent: 'archive_only', failureReason: 'closeout_required' });
  expect((await read())?.target?.afterDelivery).toBe('closeout_and_archive');
  expect(await read('auto')).toBeUndefined();
  add('cancel', 'completed', { intent: 'cancel' });
  expect(await read()).toBeUndefined();
});

it.each([true, false])('reattaches a resumed direct turn and rejects the stale review after interruption (timeout %s)', async idle => {
  const { service, caller, ports, review, task } = await directFixture();
  await service.onTerminal({ ...caller, senderSessionId: 'lead', outcome: 'failed',
    ...(idle && { idleTimeout: true as const }), blocked: () => false }, ports);
  const stale = review.mock.calls[0]![0];
  const inputId = await service.readInterruptedAssignment(task.sessionId, ports);
  expect(inputId).toBe(caller.inputId);
  expect(await service.readInterruptedAssignment(task.sessionId, { ...ports, pending: () => true })).toBeUndefined();
  expect(await service.readInterruptedAssignment(task.sessionId, { ...ports, directRootOpen: async () => false })).toBeUndefined();
  const resumed = { ...caller, activeInputId: 'local-continue' };
  expect(await service.reportDirectReceipt({ ...resumed, inputId: 'unrelated' }, 'lead', 'done', 'wrong', ports)).toBe(false);
  expect(await service.reportDirectReceipt(resumed, 'lead', 'done', 'new answer', ports)).toBe(true);
  await service.onTerminal({ ...resumed, outcome: 'completed', blocked: () => false }, ports);
  expect(await service.resolveDirectResult(stale, 'old', ports)).toBe(false);
  const result = review.mock.calls.at(-1)![0];
  expect(result).toMatchObject({ failed: false, conclusion: 'new answer' });
  expect(await service.resolveDirectResult(result, { goalReceipt: 'new answer' }, ports)).toBe(true);
  expect(await service.readInterruptedAssignment(task.sessionId, ports)).toBeUndefined();
});

it('reconciles a missing terminal only for its current assignment and does not republish a delivered receipt', async () => {
  const { service, caller, ports, review, task } = await directFixture();
  expect(await service.reportDirectReceipt(caller, 'lead', 'done', 'saved answer', ports)).toBe(true);
  const terminal = vi.fn(async () => 'completed' as const);
  const reconcile = (source: string) => service.recoverDelivery({ ...ports, readDuplexTerminal: terminal },
    () => { throw new Error('recovery'); }, (parent, root, ids, child) =>
      parent === 'lead' && root === 'A' && ids.includes(source) && child === task.sessionId);
  await reconcile('obsolete');
  expect(terminal).not.toHaveBeenCalled();
  await reconcile('A');
  expect(terminal).toHaveBeenCalledWith(task.sessionId, caller.inputId);
  expect(review).toHaveBeenCalledOnce();
  await service.resolveDirectResult(review.mock.calls[0]![0], { goalReceipt: 'saved answer' }, ports);
  await reconcile('A');
  expect(review).toHaveBeenCalledOnce();
});

it('shows the current public conclusion after a historical failure without leaking private reports or later errors', async () => {
  const save = sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?,'lead',?,?,?,?,?)`);
  const common = { surface: 'agent-duplex', state: 'completed', rootId: 'A' };
  for (const id of ['A', 'B']) save.run(id, id, 'user', id, JSON.stringify({ buddyParallel: common }), id === 'A' ? 1 : 2);
  const post = (id: string, source: string, kind: string, at: number, privateReply = false) =>
    save.run(id, id, 'assistant', id, JSON.stringify({ turnCompleted: true, botPrivateReply: privateReply,
      buddyParallel: { ...common, inputIds: [source], messageKind: kind } }), at);
  post('agent-bot-goal-loop:A:failed:key:1:rejected:execution_failed', 'B', 'attention', 3);
  post('old-error', 'A', 'delivery', 4);
  post('technical-error', 'B', 'attention', 5);
  post('private', 'B', 'delivery', 6, true);
  const read = () => readAgentBotActivityTranscript(db, { sessionId: 'lead', rootId: 'A', clearedAt: null, currentInput: 'B' }, []);
  expect((await read()).latestResult?.clientId).toContain('rejected:execution_failed');
  post('accepted', 'B', 'delivery', 7);
  expect((await read()).latestResult?.clientId).toBe('accepted');
});

it('accepts only a newer scoped request on an open goal after historical closeout', async () => {
  const f = fixture();
  const send = vi.fn(async ({ childSessionId }: { childSessionId: string }) => ({ ok: true as const, targetSessionId: childSessionId }));
  const activity = mustRead(await f.service.run({ sessionId: 'lead', requestId: 'A', parallelReplyToClientId: 'A',
    duplex: { rootId: 'A', inputIds: ['A'], direct: true } },
  { action: 'dispatch', key: 'work', title: 'Work', message: 'Do A' }, f.ports));
  sqlite.prepare("UPDATE bot_delegations SET context_refs_json=json_set(context_refs_json,'$.manualClosedAt',123) WHERE child_session_id=?")
    .run(activity.sessionId);
  const ports = { ...f.ports, directRootOpen: async () => true, sendDuplexContinuation: send };
  const append = () => f.service.appendDuplexGoals({ id: activity.id, parentSessionId: 'lead', childSessionId: activity.sessionId,
    rootId: 'A', inputIds: ['B'], sourceClientId: 'B' }, 'Check B', ports, undefined, { direct: true, expectedRevision: activity.revision });
  expect(await append()).toBe(false);
  sqlite.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES ('B','lead','B','user','{}',?,100)")
    .run(JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId: 'A', state: 'completed',
      targets: [{ rootId: 'A', state: 'completed', instruction: 'Check B', directSession: { sessionId: activity.sessionId } }] } }));
  expect(await append()).toBe(false);
  sqlite.prepare("UPDATE messages SET created_at=200 WHERE id='B'").run();
  expect(await append()).toBe(true);
  expect(await append()).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await f.service.listDuplexProjects('lead', ports, { rootId: 'A' }))
    .toMatchObject([{ inputIds: ['B'], manualClosedAt: undefined }]);
});

it.each([true, false])('reconciles a stranded project once and protects active, stopped and terminal executions (auto %s)', async auto => {
  const f = fixture();
  const dispatch = async (title: string) => mustRead(await f.service.run({
    sessionId: 'lead', requestId: 'source-' + title, parallelReplyToClientId: 'root',
    duplex: { rootId: 'root', inputIds: ['root'] },
  }, { action: 'dispatch', kind: 'project', key: title, title, message: title }, f.ports));
  const orphan = await dispatch('orphan');
  const live = await dispatch('live');
  const done = await dispatch('done');
  const stopped = await dispatch('stopped');
  const service = createBuddyActivityService();
  const ports = { ...f.ports,
    readInputReceipt: async (child: string) => child === stopped.sessionId ? 'removed' as const : 'accepted' as const,
    readDuplexTerminal: async (child: string) => child === done.sessionId ? 'completed' as const : undefined,
  };
  expect(await service.allowsStartupResume(orphan.sessionId, ports)).toBe(true);
  expect(await service.allowsStartupResume(stopped.sessionId, ports)).toBe(false);
  expect(await service.allowsStartupResume(done.sessionId, ports)).toBe(false);
  const error = vi.fn();
  const reconcile = () => service.reconcileStartupProjects(ports, Date.now() + 1000, async child => child !== live.sessionId, error, auto);
  await reconcile();
  const read = async (sessionId: string) => mustRead(await service.run({ sessionId }, { action: 'read' }, ports));
  const paused = await read(orphan.sessionId);
  expect(paused).toMatchObject({ phase: 'waiting', progress: auto ? 'bots.activity.startupInterrupted' : 'bots.activity.startupResumeDisabled' });
  expect(await service.allowsStartupResume(orphan.sessionId, ports)).toBe(false);
  await reconcile();
  expect(await read(orphan.sessionId)).toEqual(paused);
  for (const project of [live, done, stopped]) expect((await read(project.sessionId)).phase).toBe('working');
  expect(error).not.toHaveBeenCalled();
});

it('keeps a routed instruction out of direct abandonment evidence unless the complete user text matches', async () => {
  const owner = { db, assertCurrent: () => undefined };
  const command = '放弃原型并收尾';
  for (const [inputId, text] of [['plain', command], ['negated', '不要' + command], ['generic', '收尾']] as const) {
    const target = { rootId: 'prototype', state: 'running', instruction: command, intent: 'closeout' };
    const meta = { buddyParallel: { surface: 'agent-duplex', rootId: 'prototype', state: 'running', targets: [target] } };
    sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
      VALUES (?, 'lead', ?, 'user', ?, ?, 20)`).run(inputId, inputId, text, JSON.stringify(meta));
    const material = await readAgentBotCloseoutMaterial(owner, {
      sessionId: 'lead', botId: 'bot', clearedAt: null, inputId, rootId: 'prototype',
    });
    expect(material?.authoredText).toBe(command);
    expect(material?.directRequest).toBe(inputId === 'plain' ? command : undefined);
  }
});

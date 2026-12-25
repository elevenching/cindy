import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import { goalObjective, goalOutcomePolicy } from '../agentBotGoalContext.js';
import { canReviewIdleGoal } from '../agentBotIdleArchive.js';
import { bindGoal } from '../agentBotGoalFollowUpCore.js';
import { settleAgentBotExecutionTarget } from '../agentBotLedger.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import {
  appendAgentBotGoalLoopEvent,
  authorizeAgentBotGoalLoopDecision,
  cancelAgentBotGoalLoop,
  classifyAgentBotGoalLoopBlockers,
  createAgentBotGoalLoop,
  createAgentBotGoalLoopRuntime,
  ensureAgentBotGoalLoop,
  goalLoopExecutionKey, goalLoopRetryTarget, goalLoopReviewPrompt,
  listOpenAgentBotGoalLoops, reconcileWaitingGoalReceipts, GOAL_RECEIPT_CHECK_MS,
  MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS,
  MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES,
  MAX_AGENT_BOT_GOAL_LOOP_EVENTS,
  MAX_AGENT_BOT_GOAL_LOOP_RETRIES,
  readAgentBotGoalLoop,
  readAgentBotGoalLoopDecision,
  reviewManualGoalPhase,
  readAgentBotGoalLoopsFromMeta,
  writeAgentBotGoalLoop,
  type AgentBotGoalLoop,
  type AgentBotGoalLoopFacts,
  type AgentBotGoalLoopPorts,
} from '../agentBotGoalLoop.js';

let sqlite: Database.Database;
let db: ReturnType<typeof createDrizzleProxy>;

beforeAll(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, remote_host_id TEXT, agent_device_id TEXT,
      hidden_at INTEGER, title TEXT, cleared_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT,
      content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
  `);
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
  sqlite.exec('DELETE FROM messages; DELETE FROM sessions;');
  sqlite.prepare("INSERT INTO sessions(id,source,status,cleared_at) VALUES ('lead','bot','active',NULL)").run();
});

afterAll(() => sqlite.close());

const ROOT = 'goal-root';
const SOURCE = 'goal-root';

function insertGoal(options: { rootId?: string; clientId?: string; rootInputId?: string; afterDelivery?: string;
  permissionMode?: string | null; state?: string; text?: string } = {}) {
  const rootId = options.rootId ?? ROOT;
  const clientId = options.clientId ?? rootId;
  const rootInputId = options.rootInputId ?? clientId;
  const target = {
    rootId,
    ...(rootInputId !== rootId && { rootInputId }),
    state: options.state ?? 'completed',
    ...(options.afterDelivery && { afterDelivery: options.afterDelivery }),
    ...(options.afterDelivery && { afterDeliveryPermission: options.permissionMode ?? 'ask' }),
  };
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES (?, 'lead', ?, 'user', ?, ?, 10)`).run(
    'row-' + clientId, clientId,
    JSON.stringify({ text: options.text ?? '开发样例并收尾归档' }),
    JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId, rootInputId, state: options.state ?? 'completed', targets: [target] } }));
}

function owner() {
  return { db, client: { drizzle: db } as unknown as DbClient, assertCurrent: () => undefined };
}

function baseFacts(overrides: Partial<AgentBotGoalLoopFacts> = {}): AgentBotGoalLoopFacts {
  return {
    rootId: ROOT,
    sourceInputId: SOURCE,
    executions: [{ activityId: 'task', sessionId: 'exec', title: 'Sample', phase: 'completed', revision: 1,
      deliveryId: 'delivery-1', deliveryPresent: true, deliveryVisible: true, busy: false,
      conclusion: 'Sample delivered', evidence: 'Sample verified' }], executionState: 'delivered', executionKey: 'exec-1', executionSummary: 'Delivered sample',
    archived: false, busy: false, unroutedInputs: false, planMode: false, permissionMatches: true,
    canRetry: false, closeoutBlockers: [], intermediateStates: [],
    ...overrides,
  };
}

function runtimeFor(ports: Partial<AgentBotGoalLoopPorts> & Pick<AgentBotGoalLoopPorts, 'facts' | 'review' | 'closeout'>) {
  const publish = vi.fn(async () => undefined);
  const retry = vi.fn(async () => ({ ok: true, summary: 'Retry dispatched' }));
  const warn = vi.fn();
  const runtime = createAgentBotGoalLoopRuntime({
    owner: owner(), sessionId: 'lead', now: () => 1_000,
    publish, retry, warn, deliver: vi.fn(), signal: new AbortController().signal,
    ...ports,
  });
  return { runtime, publish: ports.publish ?? publish, retry: ports.retry ?? retry, warn };
}

async function seedLoop(requirement: AgentBotGoalLoop['requirement'] = 'closeout_and_archive'): Promise<AgentBotGoalLoop> {
  const loop = await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: ROOT, sourceInputId: SOURCE, requirement, permissionMode: 'ask', now: 100,
  });
  if (!loop) throw new Error('goal loop was not created');
  return loop;
}

it('persists the goal requirement and progress across runtime instances and restart recovery', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  const created = await seedLoop('closeout_and_archive');
  expect(created).toMatchObject({ requirement: 'closeout_and_archive', state: 'waiting_delivery',
    progress: { phase: 'awaiting_delivery', attempts: 0, closeoutAttempts: 0 } });
  const facts = baseFacts();
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '交付已核对，执行收尾归档。' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true, summary: '收尾并归档完成。' }));
  const first = runtimeFor({ facts: async () => facts, review, closeout });
  await first.runtime.recover();
  await first.runtime.idle();
  const reopened = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(reopened).toMatchObject({ state: 'satisfied', requirement: 'closeout_and_archive',
    progress: { phase: 'satisfied', summary: '收尾并归档完成。' } });
  expect(await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: ROOT, sourceInputId: SOURCE, requirement: 'closeout_and_archive', permissionMode: 'ask',
  })).toMatchObject({ state: 'satisfied', progress: { summary: '收尾并归档完成。' } });
  expect(await listOpenAgentBotGoalLoops(owner().db)).toEqual([]);
  const second = runtimeFor({ facts: async () => facts, review, closeout });
  await second.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(1);
});

it('records the satisfied event from the actual archived closeout result', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts({ archived: false });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '交付已核对，执行收尾归档。' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true, summary: '收尾并归档完成。' }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  const loop = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(loop).toMatchObject({ state: 'satisfied', progress: { phase: 'satisfied', summary: '收尾并归档完成。' } });
  expect(loop?.events.filter(event => event.key === 'satisfied:archived')).toEqual([
    expect.objectContaining({ kind: 'closeout_result', outcome: 'archived', summary: '收尾并归档完成。' }),
  ]);
  expect(loop?.events.some(event => event.key === 'satisfied:closed' || event.outcome === 'closed')).toBe(false);
  await runtime.runtime.advance(ROOT);
  const repeated = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(repeated?.events.filter(event => event.key === 'satisfied:archived')).toHaveLength(1);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(1);
});

it('treats repeated triggers and duplicate deliveries as harmless while keeping one receipt', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts();
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '执行收尾归档。' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true, summary: '归档完成。' }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await Promise.all([runtime.runtime.advance(ROOT), runtime.runtime.advance(ROOT), runtime.runtime.advance(ROOT)]);
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(1);
  const loop = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(loop?.progress.attempts).toBe(1);
  expect(loop?.events.filter(event => event.kind === 'delivery')).toHaveLength(1);
});

it('replays a persisted decision after an interrupted closeout without calling the reviewer again', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts();
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '执行收尾归档。' }));
  let attempts = 0;
  const closeout = vi.fn(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('process interrupted');
    return { status: 'archived' as const, archived: true, summary: '恢复后归档完成。' };
  });
  const first = runtimeFor({ facts: async () => facts, review, closeout });
  await first.runtime.advance(ROOT);
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.state).toBe('closing');
  const second = runtimeFor({ facts: async () => facts, review, closeout });
  await second.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(2);
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.state).toBe('satisfied');
});

it('reports a failed execution back to the Agent Bot decision instead of closing out', async () => {
  insertGoal({ afterDelivery: 'closeout' });
  await seedLoop('closeout');
  const facts = baseFacts({ executionState: 'failed', executionKey: 'exec-failed', executionSummary: 'Task failed' });
  const review = vi.fn(async () => JSON.stringify({ action: 'wait_user', summary: '开发未完成，需要确认是否重试。' }));
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(closeout).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({ executionState: 'failed' }) }));
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  expect(runtime.publish).toHaveBeenCalledWith(expect.objectContaining({ text: '开发未完成，需要确认是否重试。' }));
  const loop = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(loop).toMatchObject({ state: 'waiting_user', progress: { phase: 'waiting_user' } });
  await runtime.runtime.advance(ROOT);
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('retries a failed or receipt-less execution only when retry is really available', async () => {
  insertGoal({ afterDelivery: 'closeout' });
  await seedLoop('closeout');
  const facts = baseFacts({ executionState: 'missing_receipt', executionKey: 'exec-missing', canRetry: true,
    retryTarget: { activityId: 'task', sessionId: 'exec', title: 'Sample', revision: 2 } });
  const review = vi.fn(async () => JSON.stringify({ action: 'retry', summary: '缺少正式回执，继续原任务。' }));
  const closeout = vi.fn();
  const retry = vi.fn(async () => ({ ok: true, summary: '已继续原执行任务。' }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout, retry });
  await runtime.runtime.advance(ROOT);
  expect(closeout).not.toHaveBeenCalled();
  expect(retry).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_delivery', progress: { retryAttempts: 1 },
  });
  const blocked = baseFacts({ executionState: 'failed', executionKey: 'exec-blocked', canRetry: false });
  const retryAgain = vi.fn(async () => ({ ok: true }));
  const blockedRuntime = runtimeFor({ facts: async () => blocked, review, closeout, retry: retryAgain });
  await blockedRuntime.runtime.advance(ROOT);
  await blockedRuntime.runtime.advance(ROOT);
  expect(retryAgain).not.toHaveBeenCalled();
  const afterRetryFacts = baseFacts({ executionState: 'delivered', executionKey: 'exec-2' });
  const finalReview = vi.fn(async () => JSON.stringify({ action: 'closeout', summary: '重试后交付，执行收尾。' }));
  const finalCloseout = vi.fn(async () => ({ status: 'closed' as const, archived: false, summary: '收尾完成。' }));
  const finalRuntime = runtimeFor({ facts: async () => afterRetryFacts, review: finalReview, closeout: finalCloseout });
  await finalRuntime.runtime.advance(ROOT);
  expect(finalReview).toHaveBeenCalledTimes(1);
  expect(finalCloseout).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it('keeps missing delivery blocked while allowing the model to ask the user for a receipt', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts({ executionState: 'missing_receipt', executionKey: 'exec-no-receipt', executionSummary: 'No formal receipt' });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '直接归档。' }));
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  const loop = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(authorizeAgentBotGoalLoopDecision(loop!, { action: 'closeout_and_archive', summary: '直接归档。' }, facts))
    .toMatchObject({ ok: false, reason: 'missing_delivery', intermediate: false });
  await runtime.runtime.advance(ROOT);
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_user', progress: { blockers: [{ code: 'missing_delivery' }] },
  });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('retries host-intermediate closeout states and stops on real blockers', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts();
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '执行收尾归档。' }));
  const closeout = vi.fn()
    .mockResolvedValueOnce({ status: 'pending' as const, archived: false, blockers: [{ code: 'recycle' }] })
    .mockResolvedValueOnce({ status: 'pending' as const, archived: false, blockers: [{ code: 'window_unready' }] })
    .mockResolvedValueOnce({ status: 'archived' as const, archived: true, summary: '清理完成并归档。' });
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'closing', progress: { closeoutAttempts: 1 } });
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'waiting_system', progress: { closeoutAttempts: 1 } });
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(3);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('stops after bounded intermediate closeout retries and asks the user once', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts();
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '执行收尾归档。' }));
  const closeout = vi.fn(async () => ({ status: 'pending' as const, archived: false,
    summary: '收尾暂未完成，等待清理。', blockers: [{ code: 'recycle' }] }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  for (let index = 0; index < MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS + 1; index++) {
    await runtime.runtime.advance(ROOT);
  }
  expect(closeout).toHaveBeenCalledTimes(MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS);
  expect(review).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'waiting_user' });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('never retries or archives past real dirty, busy, unrouted or permission blockers', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  const loop = await seedLoop();
  const decision = { action: 'closeout_and_archive' as const, summary: '执行收尾归档。' };
  expect(authorizeAgentBotGoalLoopDecision(loop, decision, baseFacts({ busy: true, executions: [] })))
    .toMatchObject({ ok: false, reason: 'busy', intermediate: false });
  expect(authorizeAgentBotGoalLoopDecision(loop, decision, baseFacts({ unroutedInputs: true })))
    .toMatchObject({ ok: false, reason: 'unrouted_input', intermediate: false });
  expect(authorizeAgentBotGoalLoopDecision(loop, decision, baseFacts({ permissionMatches: false })))
    .toMatchObject({ ok: false, reason: 'permission_changed', intermediate: false });
  expect(authorizeAgentBotGoalLoopDecision(loop, decision, baseFacts({ planMode: true })))
    .toMatchObject({ ok: false, reason: 'plan_mode', intermediate: false });
  for (const code of ['files', 'unmerged', 'delivery', 'protected', 'viewed', 'draft', 'remote_viewed']) {
    expect(authorizeAgentBotGoalLoopDecision(loop, decision, baseFacts({ closeoutBlockers: [{ code }] })))
      .toMatchObject({ ok: false, reason: code, intermediate: false });
  }
  expect(classifyAgentBotGoalLoopBlockers([
    { code: 'recycle' }, { code: 'window_unready' }, { code: 'files' }, { code: 'busy' }, { code: 'closeout_failed' },
  ])).toEqual({
    intermediate: [{ code: 'recycle' }, { code: 'window_unready' }, { code: 'closeout_failed' }],
    real: [{ code: 'files' }, { code: 'busy' }],
  });
  const dirtyFacts = baseFacts({ closeoutBlockers: [{ code: 'files' }] });
  const review = vi.fn(async () => JSON.stringify(decision));
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts: async () => dirtyFacts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'waiting_user' });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('passes transient visibility and stale-state observations to the Agent Bot decision without permanent blocking', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  let facts = baseFacts({ executionState: 'delivery_visibility_pending', executionKey: 'exec-pending',
    intermediateStates: ['delivery_visibility_pending', 'window_unready'] });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '交付即将可见，先核对。' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true, summary: '交付可见后已归档。' }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).not.toHaveBeenCalled();
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.state).toBe('deciding');
  facts = baseFacts({ executionState: 'delivered', executionKey: 'exec-visible' });
  await runtime.runtime.advance(ROOT);
  expect(closeout).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it('persists only explicit model lifecycle decisions and never infers them from wording or missing requirements', async () => {
  insertGoal({ text: '开发示例并收尾然后归档', afterDelivery: undefined });
  const review = vi.fn();
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts: async () => baseFacts(), review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(review).not.toHaveBeenCalled();
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toBeUndefined();
  expect(readAgentBotGoalLoopDecision(JSON.stringify({ action: 'closeout_and_archive', summary: '收尾归档。' })))
    .toEqual({ action: 'closeout_and_archive', summary: '收尾归档。' });
  expect(() => readAgentBotGoalLoopDecision(JSON.stringify({ action: 'archive', summary: '归档。' }))).toThrow();
  expect(() => readAgentBotGoalLoopDecision(JSON.stringify({ action: 'closeout', summary: '收尾。', extra: true }))).toThrow();
  const closeoutOnlyRoot = 'closeout-only-root';
  insertGoal({ rootId: closeoutOnlyRoot, afterDelivery: 'closeout' });
  const closeoutOnly = await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: closeoutOnlyRoot, sourceInputId: closeoutOnlyRoot, requirement: 'closeout', permissionMode: 'ask', now: 200,
  });
  expect(closeoutOnly?.requirement).toBe('closeout');
  expect(authorizeAgentBotGoalLoopDecision(closeoutOnly!, { action: 'closeout_and_archive', summary: '归档。' },
    baseFacts({ rootId: closeoutOnlyRoot, sourceInputId: closeoutOnlyRoot }))).toMatchObject({ ok: false, reason: 'requirement_mismatch' });
  expect(closeoutOnly?.requirement).toBe('closeout');
  const archived = await writeAgentBotGoalLoop(owner(), 'lead', closeoutOnlyRoot, { ...closeoutOnly!, state: 'satisfied' });
  expect(archived).toBe(true);
  expect((await readAgentBotGoalLoop(owner(), 'lead', closeoutOnlyRoot))?.state).toBe('satisfied');
  expect((await cancelAgentBotGoalLoop(owner(), 'lead', closeoutOnlyRoot, '取消'))?.state).toBe('satisfied');
});

it('satisfies the goal loop from verified archived or closeout-completed facts without new model calls', async () => {
  insertGoal({ afterDelivery: 'closeout' });
  await seedLoop('closeout');
  const review = vi.fn(async () => JSON.stringify({ action: 'complete', summary: '已完成。' }));
  const closeout = vi.fn();
  const completedFacts = baseFacts({ closeout: { phase: 'completed', goalStatus: 'completed', summary: '收尾完成。', items: [] } });
  const runtime = runtimeFor({ facts: async () => completedFacts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(review).not.toHaveBeenCalled();
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it('records closeout blockers from persisted facts as real or intermediate without losing progress', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts({ closeout: { phase: 'pending', failure: 'runtime', summary: '等待释放',
    items: [
      { sessionId: 'a', state: 'pending', reason: 'recycle' },
      { sessionId: 'b', state: 'pending', reason: 'files', title: 'Dirty' },
      { sessionId: 'c', state: 'retained', reason: 'protected', title: 'Protected' },
    ] }, closeoutBlockers: [
    { sessionId: 'a', code: 'recycle' },
    { sessionId: 'b', code: 'files' },
    { sessionId: 'c', code: 'protected' },
    { code: 'runtime' },
  ] });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '存在未提交改动。' }));
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_user', progress: { blockers: expect.arrayContaining([{ code: 'files', sessionId: 'b' }, { code: 'protected', sessionId: 'c' }]) },
  });
});

it('reads root metadata without touching user message text', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  const loop = await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: ROOT, sourceInputId: SOURCE, requirement: 'closeout_and_archive', permissionMode: 'ask', now: 50,
  });
  expect(loop).toMatchObject({ rootId: ROOT, requirement: 'closeout_and_archive', state: 'waiting_delivery' });
  expect(readAgentBotGoalLoop(owner(), 'lead', ROOT)).toBeTruthy();
});

it('wakes the goal loop when an already completed target is settled again without repeating the wake', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive', state: 'completed' });
  const wake = vi.fn();
  expect(await settleAgentBotExecutionTarget(owner(), { parent: 'lead', rootId: ROOT, inputId: SOURCE, resume: false },
    [{ conclusion: 'delivered', view: { phase: 'completed' } }], wake)).toBe(true);
  expect(wake).toHaveBeenCalledTimes(1);
  await settleAgentBotExecutionTarget(owner(), { parent: 'lead', rootId: ROOT, inputId: SOURCE, resume: false },
    [{ conclusion: 'delivered', view: { phase: 'completed' } }], wake);
  expect(wake).toHaveBeenCalledTimes(1);
});

it('wakes the goal loop for a failed target while keeping the failure state visible', async () => {
  insertGoal({ afterDelivery: 'closeout', state: 'running' });
  await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: ROOT, sourceInputId: SOURCE, requirement: 'closeout', permissionMode: 'ask', now: 100,
  });
  const wake = vi.fn();
  await settleAgentBotExecutionTarget(owner(), { parent: 'lead', rootId: ROOT, inputId: SOURCE, resume: false },
    [{ view: { phase: 'failed' } }], wake);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'waiting_delivery' });
  const row = sqlite.prepare("SELECT agent_meta FROM messages WHERE session_id='lead' AND client_id=?").pluck().get(SOURCE) as string;
  expect(JSON.parse(row).buddyParallel.targets[0]).toMatchObject({ state: 'failed', afterDeliveryWoken: true });
});

it('keeps a multi-intent goal without a closeout requirement out of closeout while closing only the required goal', async () => {
  const otherRoot = 'activity-' + 'b'.repeat(40);
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('multi-row','lead',?,'user',?,?,10)`).run(SOURCE,
    JSON.stringify({ text: '开发样例A并收尾归档，同时把样例B改成蓝色。' }),
    JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId: ROOT, rootInputId: SOURCE, state: 'completed',
      targets: [
        { rootId: ROOT, state: 'completed', afterDelivery: 'closeout_and_archive', afterDeliveryPermission: 'ask' },
        { rootId: otherRoot, rootInputId: SOURCE, state: 'completed' },
      ] } }));
  const loop = await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: ROOT, sourceInputId: SOURCE, requirement: 'closeout_and_archive', permissionMode: 'ask', now: 100,
  });
  expect(loop).toMatchObject({ requirement: 'closeout_and_archive', state: 'waiting_delivery' });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '样例A交付完成，收尾归档。' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true, summary: '样例A已归档。' }));
  const runtime = runtimeFor({ facts: async () => baseFacts(), review, closeout });
  await runtime.runtime.advance(otherRoot);
  expect(review).not.toHaveBeenCalled();
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', otherRoot)).toBeUndefined();
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it('records an observable failure and retries the same goal loop without losing persisted progress', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts();
  const review = vi.fn()
    .mockRejectedValueOnce(new Error('review unavailable'))
    .mockResolvedValueOnce(JSON.stringify({ action: 'closeout_and_archive', summary: '执行收尾归档。' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true, summary: '归档完成。' }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_delivery', progress: { failureCount: 1, lastError: 'review unavailable' },
  });
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(2);
  const recovered = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(recovered?.state).toBe('satisfied');
  expect(recovered?.progress.failureCount).toBeUndefined();
  expect(recovered?.progress.lastError).toBeUndefined();
});

it('bounds retry decisions and hands the goal to the user once retries are exhausted', async () => {
  insertGoal({ afterDelivery: 'closeout' });
  await seedLoop('closeout');
  let round = 0;
  const facts = async () => baseFacts({
    executionState: 'failed', executionKey: 'exec-failed-' + (round + 1),
    executionSummary: 'Failed attempt ' + (round + 1), canRetry: true,
    retryTarget: { activityId: 'task', sessionId: 'exec', title: 'Sample', revision: round + 1 },
  });
  const review = vi.fn(async () => JSON.stringify({ action: 'retry', summary: '执行失败，继续原任务。' }));
  const retry = vi.fn(async () => { round += 1; return { ok: true, summary: '已续派原任务。' }; });
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts, review, closeout, retry });
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_delivery', progress: { retryAttempts: 1 },
  });
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_delivery', progress: { retryAttempts: 2 },
  });
  await runtime.runtime.advance(ROOT);
  const loop = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(loop).toMatchObject({
    state: 'waiting_user',
    progress: { phase: 'waiting_user', retryAttempts: MAX_AGENT_BOT_GOAL_LOOP_RETRIES,
      blockers: [{ code: 'retry_limit' }], decisionEventKey: expect.any(String) },
  });
  expect(loop?.events.filter(event => event.kind === 'failed')).toHaveLength(3);
  expect(retry).toHaveBeenCalledTimes(MAX_AGENT_BOT_GOAL_LOOP_RETRIES);
  expect(review).toHaveBeenCalledTimes(MAX_AGENT_BOT_GOAL_LOOP_RETRIES + 1);
  expect(closeout).not.toHaveBeenCalled();
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(MAX_AGENT_BOT_GOAL_LOOP_RETRIES + 1);
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('reports a refused retry to the user once instead of retrying in a loop', async () => {
  insertGoal({ afterDelivery: 'closeout' });
  await seedLoop('closeout');
  const facts = baseFacts({ executionState: 'failed', executionKey: 'exec-refused', canRetry: true,
    retryTarget: { activityId: 'task', sessionId: 'exec', title: 'Sample', revision: 1 } });
  const review = vi.fn(async () => JSON.stringify({ action: 'retry', summary: '执行失败，尝试继续原任务。' }));
  const retry = vi.fn(async () => ({ ok: false, summary: '原执行会话不可继续。',
    blockers: [{ code: 'retry_unavailable' }] }));
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts: async () => facts, review, closeout, retry });
  await runtime.runtime.advance(ROOT);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_user',
    progress: { phase: 'waiting_user', retryAttempts: 0, summary: '原执行会话不可继续。',
      blockers: [{ code: 'retry_unavailable' }] },
  });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  expect(runtime.publish).toHaveBeenCalledWith(expect.objectContaining({ text: '原执行会话不可继续。' }));
  await runtime.runtime.advance(ROOT);
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  expect(closeout).not.toHaveBeenCalled();
});

it('keeps real safety blockers as waiting_user decisions without closeout or duplicate notices', async () => {
  const cases: { name: string; facts: Partial<AgentBotGoalLoopFacts>; code: string }[] = [
    { name: 'busy occupancy', facts: { busy: true, executions: [] }, code: 'busy' },
    { name: 'plan mode', facts: { planMode: true }, code: 'plan_mode' },
    { name: 'permission change', facts: { permissionMatches: false }, code: 'permission_changed' },
    { name: 'dirty worktree', facts: { closeoutBlockers: [{ code: 'files' }] }, code: 'files' },
    { name: 'unmerged branch', facts: { closeoutBlockers: [{ code: 'unmerged' }] }, code: 'unmerged' },
    { name: 'protected resource', facts: { closeoutBlockers: [{ code: 'protected' }] }, code: 'protected' },
    { name: 'missing delivery', facts: { closeoutBlockers: [{ code: 'missing_delivery' }] }, code: 'missing_delivery' },
    { name: 'incomplete goal', facts: { closeoutBlockers: [{ code: 'goal_incomplete' }] }, code: 'goal_incomplete' },
  ];
  for (const [index, entry] of cases.entries()) {
    const rootId = 'safety-root-' + index;
    insertGoal({ rootId, afterDelivery: 'closeout_and_archive' });
    const seeded = await ensureAgentBotGoalLoop(owner(), {
      sessionId: 'lead', rootId, sourceInputId: rootId, requirement: 'closeout_and_archive',
      permissionMode: 'ask', now: 100,
    });
    expect(seeded, entry.name).toBeTruthy();
    const facts = baseFacts({ rootId, sourceInputId: rootId, ...entry.facts });
    const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '执行收尾归档。' }));
    const closeout = vi.fn();
    const runtime = runtimeFor({ facts: async () => facts, review, closeout });
    await runtime.runtime.advance(rootId);
    expect(closeout, entry.name).not.toHaveBeenCalled();
    const loop = await readAgentBotGoalLoop(owner(), 'lead', rootId);
    expect(loop, entry.name).toMatchObject({
      state: 'waiting_user', progress: { blockers: [expect.objectContaining({ code: entry.code })] },
    });
    expect(runtime.publish, entry.name).toHaveBeenCalledTimes(1);
    await runtime.runtime.advance(rootId);
    expect(closeout, entry.name).not.toHaveBeenCalled();
    expect(runtime.publish, entry.name).toHaveBeenCalledTimes(1);
  }
});

it('accepts facts with only transient host states and retries closeout_failed before succeeding', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const intermediate = ['recycle', 'window_unready', 'unarchived', 'runtime', 'changed', 'pending',
    'delivery_visibility_pending', 'stale_continuation', 'stale_closeout_receipt', 'stale_receipt_version',
    'closeout_continuation_active', 'closeout_failed'];
  for (const code of intermediate) {
    expect(classifyAgentBotGoalLoopBlockers([{ code }])).toEqual({ intermediate: [{ code }], real: [] });
  }
  const facts = baseFacts({
    closeoutBlockers: intermediate.map(code => ({ code })),
    intermediateStates: ['stale_closeout_receipt', 'closeout_continuation_active'],
  });
  const observedStates: string[][] = [];
  const review = vi.fn(async ({ facts: observed }: { facts: AgentBotGoalLoopFacts }) => {
    observedStates.push(observed.intermediateStates);
    return JSON.stringify({ action: 'closeout_and_archive', summary: '中间态已核对，执行收尾归档。' });
  });
  const closeout = vi.fn()
    .mockResolvedValueOnce({ status: 'failed' as const, archived: false,
      blockers: [{ code: 'closeout_failed' }], summary: '瞬时收尾失败。' })
    .mockResolvedValueOnce({ status: 'archived' as const, archived: true, summary: '重试后归档完成。' });
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(observedStates).toEqual([['stale_closeout_receipt', 'closeout_continuation_active']]);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'closing', progress: { closeoutAttempts: 1, blockers: [{ code: 'closeout_failed' }] },
  });
  expect(runtime.publish).not.toHaveBeenCalled();
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(2);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it('keeps a dispatched closeout closing and replays its decision across restart', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts();
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '执行收尾归档。' }));
  const closeout = vi.fn()
    .mockResolvedValueOnce({ status: 'dispatched' as const, archived: false })
    .mockResolvedValueOnce({ status: 'archived' as const, archived: true, summary: '异步收尾完成并归档。' });
  const first = runtimeFor({ facts: async () => facts, review, closeout });
  await first.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'closing', progress: { decision: 'closeout_and_archive', decisionKey: expect.any(String) },
  });
  const second = runtimeFor({ facts: async () => facts, review, closeout });
  await second.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(2);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it('resumes a waiting_user goal when a new real execution result arrives', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  let facts = baseFacts({ executionState: 'failed', executionKey: 'exec-failed', executionSummary: 'Task failed' });
  const review = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ action: 'wait_user', summary: '任务失败，需要确认是否重试。' }))
    .mockResolvedValueOnce(JSON.stringify({ action: 'closeout_and_archive', summary: '新结果已交付，执行收尾归档。' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true, summary: '收尾归档完成。' }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_user', progress: { decisionEventKey: expect.any(String) },
  });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  facts = baseFacts({ executionState: 'delivered', executionKey: 'exec-delivered' });
  await runtime.runtime.advance(ROOT);
  const loop = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(loop).toMatchObject({ state: 'satisfied', progress: { attempts: 2, phase: 'satisfied' } });
  expect(loop?.events.map(event => event.kind)).toEqual(expect.arrayContaining(['failed', 'delivery', 'closeout_result']));
  expect(review).toHaveBeenCalledTimes(2);
  expect(closeout).toHaveBeenCalledTimes(1);
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('escalates repeated decision failures to the user once and resumes on a later result', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  let facts = baseFacts();
  let reviewFails = true;
  const review = vi.fn(async () => {
    if (reviewFails) throw new Error('review unavailable');
    return JSON.stringify({ action: 'closeout_and_archive', summary: '恢复后执行收尾归档。' });
  });
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true, summary: '归档完成。' }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  for (let attempt = 1; attempt < MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES; attempt++) {
    await runtime.runtime.advance(ROOT);
    expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
      state: 'waiting_delivery', progress: { failureCount: attempt, lastError: 'review unavailable' },
    });
  }
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_user',
    progress: { phase: 'waiting_user', failureCount: MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES,
      lastError: 'review unavailable', blockers: [{ code: 'decision_failed' }],
      summary: expect.stringContaining('Could not verify') },
  });
  expect(review).toHaveBeenCalledTimes(MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES);
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  expect(runtime.publish).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining('Could not verify'),
  }));
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES);
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  reviewFails = false;
  facts = baseFacts({ executionKey: 'exec-recovered' });
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'satisfied', progress: { phase: 'satisfied' },
  });
  expect(review).toHaveBeenCalledTimes(MAX_AGENT_BOT_GOAL_LOOP_DECISION_FAILURES + 1);
  expect(closeout).toHaveBeenCalledTimes(1);
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('persists independent loop records for activity roots on the same source message', async () => {
  const rootA = 'activity-' + 'a'.repeat(40);
  const rootB = 'activity-' + 'b'.repeat(40);
  sqlite.prepare(`INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at)
    VALUES ('multi-loop-row','lead',?,'user',?,?,10)`).run(SOURCE,
    JSON.stringify({ text: '同时推进两个目标' }),
    JSON.stringify({ buddyParallel: { surface: 'agent-duplex', rootId: ROOT, rootInputId: SOURCE, state: 'completed',
      targets: [
        { rootId: rootA, rootInputId: SOURCE, state: 'completed', afterDelivery: 'closeout_and_archive', afterDeliveryPermission: 'ask' },
        { rootId: rootB, rootInputId: SOURCE, state: 'completed', afterDelivery: 'closeout', afterDeliveryPermission: 'ask' },
      ] } }));
  const loopA = await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: rootA, sourceInputId: SOURCE, requirement: 'closeout_and_archive',
    permissionMode: 'ask', now: 100,
  });
  const loopB = await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: rootB, sourceInputId: SOURCE, requirement: 'closeout',
    permissionMode: 'ask', now: 100,
  });
  expect(loopA).toMatchObject({ rootId: rootA, requirement: 'closeout_and_archive' });
  expect(loopB).toMatchObject({ rootId: rootB, requirement: 'closeout' });
  const meta = JSON.parse(sqlite.prepare("SELECT agent_meta FROM messages WHERE id='multi-loop-row'").pluck().get() as string);
  expect(meta.agentBotGoalLoop).toBeUndefined();
  expect(meta.agentBotGoalLoopByRoot[rootA]).toMatchObject({ rootId: rootA, requirement: 'closeout_and_archive' });
  expect(meta.agentBotGoalLoopByRoot[rootB]).toMatchObject({ rootId: rootB, requirement: 'closeout' });
  expect(readAgentBotGoalLoopsFromMeta(meta).map(loop => loop.rootId).sort()).toEqual([rootA, rootB].sort());
  expect((await listOpenAgentBotGoalLoops(owner().db)).map(entry => entry.rootId).sort()).toEqual([rootA, rootB].sort());
  await cancelAgentBotGoalLoop(owner(), 'lead', rootA, '取消第一个目标。');
  expect(await readAgentBotGoalLoop(owner(), 'lead', rootA)).toMatchObject({ state: 'cancelled' });
  expect(await readAgentBotGoalLoop(owner(), 'lead', rootB)).toMatchObject({ state: 'waiting_delivery' });
  expect(await listOpenAgentBotGoalLoops(owner().db)).toEqual([expect.objectContaining({ rootId: rootB })]);
});

it('does not advance or re-create a cancelled goal loop', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const cancelled = await cancelAgentBotGoalLoop(owner(), 'lead', ROOT, '用户已取消。');
  expect(cancelled).toMatchObject({ state: 'cancelled', progress: { summary: '用户已取消。' } });
  const review = vi.fn();
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts: async () => baseFacts(), review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(review).not.toHaveBeenCalled();
  expect(closeout).not.toHaveBeenCalled();
  expect(runtime.publish).not.toHaveBeenCalled();
  expect(await listOpenAgentBotGoalLoops(owner().db)).toEqual([]);
  expect(await ensureAgentBotGoalLoop(owner(), {
    sessionId: 'lead', rootId: ROOT, sourceInputId: SOURCE, requirement: 'closeout_and_archive', permissionMode: 'ask',
  })).toMatchObject({ state: 'cancelled' });
});

it('authorizes only verified complete decisions and enforces retry preconditions', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  const loop = await seedLoop();
  const closeoutDecision = { action: 'closeout_and_archive' as const, summary: '执行收尾归档。' };
  expect(authorizeAgentBotGoalLoopDecision(loop, { action: 'complete', summary: '完成。' }, baseFacts()))
    .toMatchObject({ ok: false, reason: 'not_satisfied', intermediate: false });
  expect(authorizeAgentBotGoalLoopDecision(loop, { action: 'complete', summary: '完成。' }, baseFacts({ archived: true })))
    .toEqual({ ok: true });
  expect(authorizeAgentBotGoalLoopDecision(loop, { action: 'wait_user', summary: '需要确认。' },
    baseFacts({ busy: true, closeoutBlockers: [{ code: 'files' }] }))).toEqual({ ok: true });
  expect(authorizeAgentBotGoalLoopDecision(loop, { action: 'closeout', summary: '仅收尾。' }, baseFacts()))
    .toMatchObject({ ok: false, reason: 'requirement_mismatch' });
  const retryDecision = { action: 'retry' as const, summary: '继续原任务。' };
  const retryFacts = baseFacts({ executionState: 'failed', canRetry: true, executionKey: 'exec-retry' });
  expect(authorizeAgentBotGoalLoopDecision(loop, retryDecision, { ...retryFacts, busy: true }))
    .toMatchObject({ ok: false, reason: 'busy' });
  expect(authorizeAgentBotGoalLoopDecision(loop, retryDecision, { ...retryFacts, unroutedInputs: true }))
    .toMatchObject({ ok: false, reason: 'unrouted_input' });
  expect(authorizeAgentBotGoalLoopDecision(loop, retryDecision, { ...retryFacts, planMode: true }))
    .toMatchObject({ ok: false, reason: 'plan_mode' });
  expect(authorizeAgentBotGoalLoopDecision(loop, retryDecision, { ...retryFacts, permissionMatches: false }))
    .toMatchObject({ ok: false, reason: 'permission_changed' });
  expect(authorizeAgentBotGoalLoopDecision(loop, retryDecision, { ...retryFacts, canRetry: false }))
    .toMatchObject({ ok: false, reason: 'retry_unavailable' });
  expect(authorizeAgentBotGoalLoopDecision(loop, retryDecision, baseFacts({ executionState: 'delivered' })))
    .toMatchObject({ ok: false, reason: 'retry_unavailable' });
  const exhausted: AgentBotGoalLoop = { ...loop, progress: { ...loop.progress, retryAttempts: MAX_AGENT_BOT_GOAL_LOOP_RETRIES } };
  expect(authorizeAgentBotGoalLoopDecision(exhausted, retryDecision, retryFacts))
    .toMatchObject({ ok: false, reason: 'retry_limit' });
  expect(authorizeAgentBotGoalLoopDecision(loop, closeoutDecision, baseFacts({ busy: true, executions: [] })))
    .toMatchObject({ ok: false, reason: 'busy', blockers: [{ code: 'busy' }] });
});

it('caps persisted event history and ignores duplicate event keys', () => {
  let loop = createAgentBotGoalLoop({
    rootId: ROOT, sourceInputId: SOURCE, requirement: 'closeout', permissionMode: 'ask', now: 1,
  });
  for (let index = 0; index < MAX_AGENT_BOT_GOAL_LOOP_EVENTS + 5; index++) {
    loop = appendAgentBotGoalLoopEvent(loop, { key: 'event-' + index, kind: 'delivery', at: index }).loop;
  }
  expect(loop.events).toHaveLength(MAX_AGENT_BOT_GOAL_LOOP_EVENTS);
  expect(loop.events[0]?.key).toBe('event-5');
  const duplicate = appendAgentBotGoalLoopEvent(loop, { key: 'event-5', kind: 'delivery', at: 99 });
  expect(duplicate.duplicate).toBe(true);
  expect(duplicate.loop).toBe(loop);
  const firstKey = goalLoopExecutionKey({ sourceInputId: SOURCE, executionState: 'delivered', executions: [] });
  const secondKey = goalLoopExecutionKey({ sourceInputId: SOURCE, executionState: 'delivered', executions: [],
    targetState: 'failed' });
  expect(firstKey).not.toBe(secondKey);
  expect(goalLoopExecutionKey({ sourceInputId: SOURCE, executionState: 'delivered', executions: [] })).toBe(firstKey);
});

function deliveredFacts(overrides: Partial<AgentBotGoalLoopFacts> = {}): AgentBotGoalLoopFacts {
  return baseFacts(overrides);
}

it('recovers a stale closeout receipt after a delivered archive failure and archives on retry', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = deliveredFacts({ executionState: 'failed', executionKey: 'exec-archive-failed',
    intermediateStates: ['stale_closeout_receipt'] });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '过期收尾记录，重新收尾归档。' }));
  const closeout = vi.fn()
    .mockResolvedValueOnce({ status: 'failed' as const, archived: false,
      blockers: [{ code: 'closeout_failed', detail: 'stale_closeout_receipt' }], summary: '重新收尾。' })
    .mockResolvedValueOnce({ status: 'archived' as const, archived: true, summary: '重新收尾并归档完成。' });
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'closing', progress: { closeoutAttempts: 1 },
  });
  expect(runtime.publish).not.toHaveBeenCalled();
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(2);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'satisfied', progress: { phase: 'satisfied', summary: '重新收尾并归档完成。' },
  });
});

it('retries archive failures on a delivered goal only up to the bounded closeout budget', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = deliveredFacts({ executionState: 'failed', executionKey: 'exec-archive-always-failed' });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '归档失败，重试收尾。' }));
  const closeout = vi.fn(async () => ({ status: 'failed' as const, archived: false,
    blockers: [{ code: 'archive_failed', detail: 'archive_failed' }], summary: '归档暂未成功。' }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  for (let index = 0; index < MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS + 1; index++) {
    await runtime.runtime.advance(ROOT);
  }
  expect(closeout).toHaveBeenCalledTimes(MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS);
  expect(review).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_user', progress: { phase: 'waiting_user' },
  });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('still blocks real closeout blockers after a delivered archive failure', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = deliveredFacts({ executionState: 'failed', executionKey: 'exec-archive-dirty',
    closeoutBlockers: [{ code: 'files', sessionId: 'exec' }] });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '存在未提交改动。' }));
  const closeout = vi.fn();
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_user',
    progress: { blockers: [expect.objectContaining({ code: 'files', sessionId: 'exec' })] },
  });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
});

it('retries transient runtime busy after delivery and archives without user intervention', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = deliveredFacts({ busy: false, executionKey: 'exec-runtime-busy' });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '运行时即将退出，重试收尾。' }));
  const closeout = vi.fn()
    .mockResolvedValueOnce({ status: 'failed' as const, archived: false,
      blockers: [{ code: 'busy', detail: 'runtime', sessionId: 'exec' }], summary: '运行时仍占用。' })
    .mockResolvedValueOnce({ status: 'archived' as const, archived: true, summary: '运行时释放后归档完成。' });
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.runtime.advance(ROOT);
  expect(closeout).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_system', progress: { closeoutAttempts: 0 },
  });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(2);
  expect(closeout.mock.calls[1]![0].decision.summary).toBe('运行时即将退出，重试收尾。');
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'satisfied', progress: { phase: 'satisfied', summary: '运行时释放后归档完成。' },
  });
});

it('keeps the full retry budget while waiting for idle and notifies once', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = deliveredFacts({ busy: true, executionKey: 'exec-runtime-busy-persistent' });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '已归档', reply: '已收尾并归档' }));
  const closeout = vi.fn(async () => ({ status: 'failed' as const, archived: false,
    blockers: [{ code: 'busy', detail: 'runtime', sessionId: 'exec' }] }));
  const runtime = runtimeFor({ facts: async () => facts, review, closeout });
  for (let index = 0; index < MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS + 1; index++) {
    await runtime.runtime.advance(ROOT);
  }
  expect(closeout).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledTimes(1);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_system',
    progress: { phase: 'waiting_system', closeoutAttempts: 0, blockers: [expect.objectContaining({ code: 'busy' })] },
  });
  expect(runtime.publish).toHaveBeenCalledTimes(1);
  expect(runtime.publish).toHaveBeenCalledWith(expect.objectContaining({ text: expect.not.stringContaining('已归档') }));
});

it('resumes a legacy waiting closeout when the same failed event now has verified deliveries', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  let facts = baseFacts({ executionState: 'failed', executions: [] });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '核对交付后归档' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true }));
  const ports = { facts: async () => facts, review, closeout };
  await runtimeFor(ports).runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_user', progress: { blockers: [{ code: 'execution_failed' }] },
  });
  facts = deliveredFacts({ executionState: 'failed', closeoutBlockers: [{ code: 'files' }] });
  const reopened = runtimeFor(ports);
  await reopened.runtime.advance(ROOT);
  expect(closeout).not.toHaveBeenCalled();
  facts = deliveredFacts({ executionState: 'failed', closeoutBlockers: [{ code: 'inspection' }] });
  await reopened.runtime.recover();
  await reopened.runtime.idle();
  await reopened.runtime.advance(ROOT);
  expect(closeout).toHaveBeenCalledOnce();
  expect(review).toHaveBeenCalledOnce();
  expect(reopened.publish).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it('does not replay a retry while awaiting a new execution result', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts({ executionState: 'failed', canRetry: true });
  const review = vi.fn(async () => JSON.stringify({ action: 'retry', summary: '继续执行' }));
  const run = runtimeFor({ facts: async () => facts, review, closeout: vi.fn() });
  await run.runtime.advance(ROOT);
  await run.runtime.advance(ROOT);
  facts.executionState = 'pending';
  await run.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledOnce();
  expect(run.retry).toHaveBeenCalledOnce();
  expect(run.publish).not.toHaveBeenCalled();
});

it('does not override explicit user decisions during restart recovery', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const review = vi.fn(async () => JSON.stringify({ action: 'wait_user', summary: '需要你确认交付范围' }));
  const closeout = vi.fn();
  const ports = { facts: async () => deliveredFacts(), review, closeout };
  await runtimeFor(ports).runtime.advance(ROOT);
  const reopened = runtimeFor(ports);
  await reopened.runtime.recover();
  await reopened.runtime.idle();
  expect(closeout).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledOnce();
  expect(reopened.publish).not.toHaveBeenCalled();
});

it('rechecks a blocked input when its session becomes idle and settles the pending intent once', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = deliveredFacts({ unroutedInputs: true });
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true }));
  const settle = vi.fn(async () => undefined);
  const { runtime } = runtimeFor({ facts: async () => facts, settle, closeout,
    review: async () => JSON.stringify({ action: 'closeout_and_archive', summary: '收尾归档' }) });
  await runtime.advance(ROOT);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({
    state: 'waiting_system', progress: { closeoutAttempts: 0, blockers: [{ code: 'unrouted_input' }] },
  });
  const schedule = vi.fn();
  await reconcileWaitingGoalReceipts(owner(), { now: 100000, busy: () => false, recover: vi.fn(), schedule });
  expect(schedule).toHaveBeenCalledWith('lead', ROOT);
  facts.unroutedInputs = false;
  runtime.wakeIdle('unrelated');
  await runtime.idle();
  expect(closeout).not.toHaveBeenCalled();
  runtime.wakeIdle('lead');
  await runtime.idle();
  runtime.wakeIdle('lead');
  await runtime.idle();
  expect(closeout).toHaveBeenCalledOnce();
  expect(settle).toHaveBeenCalledOnce();
});

it('never applies an old decision after the goal is cancelled during review', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const closeout = vi.fn();
  const run = runtimeFor({ facts: async () => deliveredFacts(), closeout,
    review: async () => {
      await cancelAgentBotGoalLoop(owner(), 'lead', ROOT);
      return JSON.stringify({ action: 'closeout_and_archive', summary: '收尾归档' });
    } });
  await run.runtime.advance(ROOT);
  expect(closeout).not.toHaveBeenCalled();
  expect(run.publish).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'cancelled' });
});

it('defaults real user assignments to verified reporting without implicit archive while respecting explicit retention, controls and internal events', () => {
  const work = { rootId: ROOT, state: 'running' as const, directSession: { projectPath: null } };
  expect(bindGoal(work, true, 'ask')).toMatchObject({
    retainAfterReport: true, afterDelivery: 'deliver', afterDeliveryPending: true, afterDeliveryPermission: 'ask',
  });
  expect(bindGoal({ ...work, afterDelivery: 'closeout' }, true, 'ask').afterDelivery).toBe('closeout');
  const held = bindGoal({ ...work, keepOpen: true }, true, 'ask');
  expect(held).toMatchObject({ afterDelivery: 'deliver', retainAfterReport: true, afterDeliveryPending: true });
  expect(held.keepOpen).toBeUndefined();
  expect(bindGoal({ ...work, keepOpen: true }, true, 'plan').afterDelivery).toBeUndefined();
  expect(bindGoal({ ...work, keepOpen: true }, false, 'ask').afterDelivery).toBeUndefined();
  expect(bindGoal(work, false, 'ask').afterDelivery).toBeUndefined();
  expect(bindGoal(work, true, 'plan').afterDelivery).toBeUndefined();
  expect(bindGoal({ ...work, intent: 'cancel' }, true, 'ask').afterDelivery).toBeUndefined();
  expect(bindGoal({ ...work, directSession: undefined }, true, 'ask').afterDelivery).toBeUndefined();
});

it.each([{ evidence: ' ' }, { conclusion: '' }, { uncertain: true }])('rejects premature success and requests missing proof once across restart %j', async gap => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const original = baseFacts().executions[0]!;
  const incomplete = { ...original, ...gap };
  const other = { ...original, activityId: 'other', sessionId: 'other', evidence: undefined };
  const executions = [incomplete, other];
  const retryTarget = goalLoopRetryTarget(executions, new Set(['task', 'other']));
  expect(retryTarget?.activityId).toBe('task');
  const initial = baseFacts({ goal: '核对总数', requests: ['列出差异'], canRetry: true, executions, retryTarget });
  initial.executionKey = goalLoopExecutionKey(initial);
  expect(goalLoopExecutionKey({ ...initial, targetState: 'failed', executions: [...executions].reverse() })).toBe(initial.executionKey);
  const accepted = { ...initial, executions: [original, other] };
  accepted.executionKey = goalLoopExecutionKey(accepted);
  expect(accepted.executionKey).not.toBe(initial.executionKey);
  let facts = initial;
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '已核对全部记录' }));
  const retry = vi.fn(async () => ({ ok: true }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true }));
  const publish = vi.fn();
  const ports = { facts: async () => facts, review, retry, closeout, publish };
  await runtimeFor(ports).runtime.advance(ROOT);
  const loop = (await readAgentBotGoalLoop(owner(), 'lead', ROOT))!;
  const prompt = goalLoopReviewPrompt(loop, facts);
  expect(prompt).toContain('核对总数');
  expect(prompt).toContain('列出差异');
  expect(prompt).toContain('Only use evidence from this goal');
  expect(prompt).toContain('Only the host appends resource, cleanup and archive status');
  expect(loop.progress.retryAttempts).toBe(1);
  expect(closeout).not.toHaveBeenCalled();
  await runtimeFor(ports).runtime.advance(ROOT);
  expect(retry).toHaveBeenCalledTimes(1);
  facts = accepted;
  await runtimeFor(ports).runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(2);
  expect(closeout).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.state).toBe('satisfied');
});

it('shares two supplemental rounds across execution sessions and hands the remaining gap back once', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const review = vi.fn(async () => JSON.stringify({ action: 'retry', summary: '缺少对账差异的验证结果' }));
  const retry = vi.fn(async () => ({ ok: true }));
  const publish = vi.fn();
  const closeout = vi.fn();
  for (let index = 0; index < 5; index++) {
    const execution = { ...baseFacts().executions[0]!, sessionId: 'worker-' + index, revision: index };
    const facts = baseFacts({ canRetry: true, retryTarget: execution, executions: [execution], executionKey: 'receipt-' + index });
    const runtime = runtimeFor({ facts: async () => facts, review, retry, closeout, publish }).runtime;
    await Promise.all([runtime.advance(ROOT), runtime.advance(ROOT)]);
  }
  expect(review).toHaveBeenCalledTimes(3);
  expect(retry).toHaveBeenCalledTimes(2);
  expect(closeout).not.toHaveBeenCalled();
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('缺少对账差异') }));
});

it('reserves one round before dispatch so a crash reuses the same continuation identity', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts({ canRetry: true });
  const rounds: number[] = [];
  const ports = { facts: async () => facts, closeout: vi.fn(),
    review: vi.fn(async () => JSON.stringify({ action: 'retry', summary: '需补充验证' })),
    retry: async ({ loop }: { loop: AgentBotGoalLoop }) => {
      rounds.push(loop.progress.retryAttempts);
      if (rounds.length === 1) throw new Error('interrupted');
      return { ok: true };
    },
  };
  await runtimeFor(ports).runtime.advance(ROOT);
  await runtimeFor(ports).runtime.advance(ROOT);
  expect(rounds).toEqual([1, 1]);
  expect(ports.review).toHaveBeenCalledTimes(1);
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.progress.retryAttempts).toBe(1);
});

it('discards a private missing receipt assessment overtaken by a delivery without spending an attempt', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop('closeout_and_archive');
  let facts = baseFacts({ executionState: 'missing_receipt', executionKey: 'earlier' });
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true }));
  const review = vi.fn(async () => {
    if (facts.executionKey === 'earlier') {
      facts = baseFacts();
      return JSON.stringify({ action: 'wait_user', summary: '回执未到' });
    }
    return JSON.stringify({ action: 'closeout_and_archive', summary: 'Evidence sufficient', reply: 'Verified result' });
  });
  const fixture = runtimeFor({ facts: async () => facts, review, closeout });
  await fixture.runtime.advance(ROOT);
  await fixture.runtime.advance(ROOT);
  expect(fixture.publish).not.toHaveBeenCalled();
  expect(closeout).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledWith(expect.objectContaining({ decision: expect.objectContaining({ reply: 'Verified result' }) }));
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied', progress: { attempts: 1, retryAttempts: 0 } });
});

it('does not issue a user alert when the receipt changes between a decision and publication', async () => {
  insertGoal({ afterDelivery: 'closeout' });
  await seedLoop('closeout');
  const facts = vi.fn().mockResolvedValueOnce(baseFacts()).mockResolvedValueOnce(baseFacts())
    .mockResolvedValue(baseFacts({ executionKey: 'new', executionState: 'pending' }));
  const fixture = runtimeFor({ facts, review: async () => JSON.stringify({ action: 'wait_user', summary: '旧问题' }), closeout: vi.fn() });
  await fixture.runtime.advance(ROOT);
  expect(fixture.publish).not.toHaveBeenCalled();
});

it('accepts deliver only for ordinary user work, independently of project ownership', () => {
  const work = { rootId: ROOT, state: 'running' as const, directSession: { projectPath: '/repo' }, afterDelivery: 'deliver' as const };
  expect(bindGoal(work, true, 'ask')).toMatchObject({ afterDelivery: 'deliver', afterDeliveryPending: true, afterDeliveryPermission: 'ask' });
  expect(bindGoal({ ...work, directSession: { sessionId: 'exec' } }, true, 'ask').afterDelivery).toBe('deliver');
  expect(bindGoal(work, false, 'ask').afterDelivery).toBeUndefined();
  expect(bindGoal(work, true, 'plan').afterDelivery).toBeUndefined();
  expect(bindGoal({ ...work, keepOpen: true, afterDelivery: 'closeout_and_archive' }, true, 'ask')).toMatchObject({
    afterDelivery: 'deliver', retainAfterReport: true, afterDeliveryPermission: 'ask',
  });
  expect(bindGoal({ ...work, collaborationMode: 'round_robin' }, true, 'ask').afterDelivery).toBeUndefined();
});

it('reviews held work through the same loop without granting closeout or future idle archive', async () => {
  const text = '实施并验收，先别收尾归档';
  const target = bindGoal({ rootId: ROOT, state: 'completed', directSession: { projectPath: null },
    ...goalOutcomePolicy('keep_open') }, true, 'ask');
  if (target.afterDelivery !== 'deliver') throw new Error('Expected a review');
  const request = { id: SOURCE, text, constraints: [], target };
  const objective = goalObjective({ source: SOURCE, requests: [request] });
  expect(objective).toMatchObject({ request: text, disposition: 'report' });
  insertGoal({ afterDelivery: target.afterDelivery, text });
  await seedLoop(target.afterDelivery);
  const review = vi.fn(async () => JSON.stringify({ action: 'deliver', summary: '核验完成', reply: '已验收，保留工作现场' }));
  const closeout = vi.fn();
  const deliver = vi.fn();
  const { runtime } = runtimeFor({ facts: async () => baseFacts({ objective }), review, deliver, closeout });
  await runtime.advance(ROOT);
  expect(review).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledOnce();
  expect(closeout).not.toHaveBeenCalled();
  expect(canReviewIdleGoal({ rootId: ROOT, title: text, state: 'completed', updatedAt: 1000, sessionId: null,
    projects: [], canSupplement: true, goalLoop: { rootId: ROOT, sourceInputId: SOURCE, requirement: 'deliver', state: 'satisfied',
      phase: 'satisfied', attempts: 1, closeoutAttempts: 0, retryAttempts: 0, updatedAt: 1000 } }, 100_000_000,
    { id: SOURCE, target: { ...target, afterDeliveryPending: undefined } })).toBe(false);
});

it('waits for idle, publishes a verified answer once, and accepts a new change request on the same goal', async () => {
  insertGoal({ afterDelivery: 'deliver' });
  const loop = await seedLoop('deliver');
  const closeout = vi.fn();
  const deliver = vi.fn();
  const settle = vi.fn();
  let facts = baseFacts({ busy: true });
  const review = vi.fn(async () => JSON.stringify({ action: 'deliver', summary: '已核对', reply: '结果及证据' }));
  expect(goalLoopReviewPrompt(loop, facts)).toContain('"deliver"');
  const { runtime } = runtimeFor({ facts: async () => facts, review, closeout, deliver, settle });
  await runtime.advance(ROOT);
  expect(review).not.toHaveBeenCalled();
  facts = baseFacts();
  runtime.wakeIdle('exec');
  await runtime.idle();
  await runtime.advance(ROOT);
  expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reply: '结果及证据' }));
  expect(settle).toHaveBeenCalledOnce();
  expect(closeout).not.toHaveBeenCalled();
  const delivered = await readAgentBotGoalLoop(owner(), 'lead', ROOT);
  expect(delivered?.events.at(-1)).toMatchObject({ kind: 'delivery_result', outcome: 'delivered' });
  expect(delivered).toMatchObject({ state: 'satisfied', updatedAt: 1000, progress: { closeoutAttempts: 0 } });
  insertGoal({ rootId: ROOT, clientId: 'change', rootInputId: ROOT, afterDelivery: 'closeout_and_archive' });
  const next = await ensureAgentBotGoalLoop(owner(), { sessionId: 'lead', rootId: ROOT, sourceInputId: 'change',
    requirement: 'closeout_and_archive', permissionMode: 'ask', now: 1500 });
  expect(next).toMatchObject({ sourceInputId: 'change', state: 'waiting_delivery', requirement: 'closeout_and_archive' });
});

it('rejects destructive review decisions for a delivery and incomplete delivery evidence', async () => {
  insertGoal({ afterDelivery: 'deliver' });
  const loop = await seedLoop('deliver');
  for (const action of ['closeout', 'closeout_and_archive'] as const) {
    expect(authorizeAgentBotGoalLoopDecision(loop, { action, summary: '完成' }, baseFacts()))
      .toMatchObject({ ok: false, reason: 'requirement_mismatch' });
  }
  expect(() => readAgentBotGoalLoopDecision(JSON.stringify({ action: 'deliver', summary: '完成' }))).toThrow();
  const facts = baseFacts();
  facts.executions[0]!.evidence = undefined;
  const closeout = vi.fn();
  const deliver = vi.fn();
  const { runtime } = runtimeFor({ facts: async () => facts, closeout, deliver,
    review: async () => JSON.stringify({ action: 'deliver', summary: '完成', reply: '完成' }) });
  await runtime.advance(ROOT);
  expect(deliver).not.toHaveBeenCalled();
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'waiting_user' });
});

it.each(['current', 'cancelled', 'replaced', 'waiting_user'] as const)('rechecks the request after a delayed receipt sweep (%s)', async change => {
  insertGoal({ afterDelivery: 'deliver' });
  const seed = await seedLoop('deliver');
  const schedule = vi.fn();
  const recover = vi.fn(async (accept: (parent: string, root: string, ids: string[], child: string) => boolean) => {
    expect(accept('lead', ROOT, [SOURCE], 'exec')).toBe(true);
    expect(accept('lead', ROOT, ['old'], 'exec')).toBe(false);
    expect(accept('lead', ROOT, [SOURCE], 'busy')).toBe(false);
    expect(accept('other', ROOT, [SOURCE], 'exec')).toBe(false);
    if (change === 'cancelled') await cancelAgentBotGoalLoop(owner(), 'lead', ROOT);
    if (change === 'waiting_user') await writeAgentBotGoalLoop(owner(), 'lead', ROOT, { ...seed, state: 'waiting_user' });
    if (change === 'replaced') await ensureAgentBotGoalLoop(owner(), {
      sessionId: 'lead', rootId: ROOT, sourceInputId: 'next', requirement: 'deliver', permissionMode: 'ask',
    });
  });
  const ports = { recover, schedule, busy: (id: string) => id === 'busy', now: seed.updatedAt + GOAL_RECEIPT_CHECK_MS };
  await reconcileWaitingGoalReceipts(owner(), { ...ports, now: ports.now - 1 });
  await reconcileWaitingGoalReceipts(owner(), { ...ports, busy: () => true });
  expect(recover).not.toHaveBeenCalled();
  await reconcileWaitingGoalReceipts(owner(), ports);
  expect(recover).toHaveBeenCalledOnce();
  expect(schedule).toHaveBeenCalledTimes(change === 'current' ? 1 : 0);
});

it.each(['deliver', 'wait_user'] as const)('reconciles interrupted work without overriding an explicit wait (%s)', async decision => {
  insertGoal({ afterDelivery: 'deliver' });
  const seed = await seedLoop('deliver');
  await writeAgentBotGoalLoop(owner(), 'lead', ROOT, { ...seed, state: 'waiting_user',
    progress: { ...seed.progress, decision, phase: 'waiting_user', blockers: [{ code: 'execution_failed' }] } });
  const schedule = vi.fn();
  const recover = vi.fn(async () => {});
  await reconcileWaitingGoalReceipts(owner(), { schedule, recover, now: seed.updatedAt + GOAL_RECEIPT_CHECK_MS, busy: () => false });
  expect(schedule).toHaveBeenCalledTimes(decision === 'deliver' ? 1 : 0);
  expect(recover).toHaveBeenCalledTimes(decision === 'deliver' ? 1 : 0);
});

it('resumes a one-shot check after restart without re-reviewing or spending retries', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts({ scheduledWait: { code: 'automation', sessionId: 'exec', detail: 'Waiting for scheduled check' } });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: 'Reviewed' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true }));
  const ports = { facts: async () => facts, review, closeout };
  const first = runtimeFor(ports);
  await first.runtime.advance(ROOT);
  await first.runtime.advance(ROOT);
  expect(first.publish).toHaveBeenCalledTimes(1);
  expect(closeout).not.toHaveBeenCalled();
  const loop = (await readAgentBotGoalLoop(owner(), 'lead', ROOT))!;
  expect(loop).toMatchObject({ state: 'waiting_system', progress: { closeoutAttempts: 0 } });
  const schedule = vi.fn();
  await reconcileWaitingGoalReceipts(owner(), { now: 100000, busy: () => false, recover: vi.fn(), schedule });
  expect(schedule).toHaveBeenCalledWith('lead', ROOT);
  await writeAgentBotGoalLoop(owner(), 'lead', ROOT, { ...loop, state: 'waiting_user',
    progress: { ...loop.progress, phase: 'waiting_user', closeoutAttempts: 3, blockers: [{ code: 'busy' }] } });
  facts.scheduledWait = undefined;
  await runtimeFor(ports).runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledWith(expect.objectContaining({ attempt: 0 }));
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it.each(['recurring', 'pending_decision', 'files'])('keeps %s in user control', async code => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts({ closeoutBlockers: [{ code }] });
  const closeout = vi.fn();
  const { runtime } = runtimeFor({ facts: async () => facts, closeout,
    review: async () => JSON.stringify({ action: 'closeout_and_archive', summary: 'Reviewed' }) });
  await runtime.advance(ROOT);
  const schedule = vi.fn();
  await reconcileWaitingGoalReceipts(owner(), { now: 100000, busy: () => false, recover: vi.fn(), schedule });
  expect(schedule).not.toHaveBeenCalled();
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'waiting_user' });
});

it('reconciles earlier reported inputs before ordinary acceptance without waiting for a closeout request', async () => {
  insertGoal({ afterDelivery: 'deliver' });
  await seedLoop('deliver');
  let priorOpen = true;
  const settlePrior = vi.fn(async () => {
    priorOpen = false;
    return true;
  });
  const review = vi.fn(async () => JSON.stringify({ action: 'deliver', summary: 'Verified', reply: 'All checks passed' }));
  const closeout = vi.fn();
  const deliver = vi.fn();
  const { runtime } = runtimeFor({ facts: async () => baseFacts({ unroutedInputs: priorOpen }), review, deliver, closeout, settlePrior });
  await runtime.advance(ROOT);
  expect(settlePrior).toHaveBeenCalledOnce();
  expect(review).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledOnce();
  expect(closeout).not.toHaveBeenCalled();
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it('rechecks a changed closeout only after reconciling the original delegated input', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  const seed = await seedLoop();
  const facts = baseFacts();
  const key = 'delivery:' + facts.executionKey;
  await writeAgentBotGoalLoop(owner(), 'lead', ROOT, { ...seed, state: 'waiting_user',
    events: [{ kind: 'delivery', key, at: 101 }],
    progress: { ...seed.progress, phase: 'waiting_user', decision: 'closeout_and_archive', decisionEventKey: key,
      closeoutAttempts: 3, blockers: [{ code: 'changed' }] } });
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: 'Verified' }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true }));
  const settlePrior = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { runtime } = runtimeFor({ facts: async () => facts, review, closeout, settlePrior });
  await runtime.advance(ROOT);
  expect(review).not.toHaveBeenCalled();
  await runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledWith(expect.objectContaining({ attempt: 0 }));
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
});

it.each(['advance', 'verify'])('delegates %s to the selected original task, preserving the result and preventing duplicate sends after restart', async action => {
  insertGoal({ afterDelivery: 'deliver' });
  await seedLoop('deliver');
  const first = { activityId: 'a', sessionId: 'a-session', revision: 6, title: 'QA' };
  const second = { activityId: 'b', sessionId: 'b-session', revision: 3, title: 'Design' };
  const facts = baseFacts({ canRetry: true, availableTasks: [first, second], retryTarget: second });
  const retry = vi.fn(async () => ({ ok: true }));
  const review = vi.fn(async () => JSON.stringify({ action, summary: '缺少 QA 结果', taskId: 'a' }));
  const ports = { facts: async () => facts, retry, review, closeout: vi.fn() };
  await runtimeFor(ports).runtime.advance(ROOT);
  expect(retry).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({ retryTarget: first }) }));
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.progress).toMatchObject({ decision: action, taskId: 'a' });
  await runtimeFor(ports).runtime.advance(ROOT);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(ports.closeout).not.toHaveBeenCalled();
});

it('rejects unknown, repeated or cross-goal task references and unauthorized continuation', async () => {
  insertGoal({ afterDelivery: 'deliver' });
  const loop = await seedLoop('deliver');
  const task = { activityId: 'a', sessionId: 'exec', revision: 1, title: 'QA' };
  const decision = readAgentBotGoalLoopDecision('{"action":"verify","taskId":"a","summary":"缺少 QA 结果"}');
  const facts = baseFacts({ canRetry: true, availableTasks: [task] });
  for (const changed of [{ availableTasks: [] }, { availableTasks: [task, task] }, { planMode: true },
    { permissionMatches: false }, { busy: true }, { unroutedInputs: true }]) {
    expect(authorizeAgentBotGoalLoopDecision(loop, decision, { ...facts, ...changed }).ok).toBe(false);
  }
  expect(() => readAgentBotGoalLoopDecision('{"action":"advance","summary":"无任务"}')).toThrow();
  expect(() => readAgentBotGoalLoopDecision('{"action":"retry","taskId":"a","summary":"越权"}')).toThrow();
});

it('reconsiders a blocked disposition once when the set of ended tasks changes, keeping previous failures in history', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  const seed = await seedLoop();
  const original = baseFacts();
  const history = [{ activityId: 'old', revision: 6, phase: 'failed', title: 'preview', endedAt: 10 }];
  const facts = { ...original, history, executionKey: goalLoopExecutionKey({ ...original, history }) };
  expect(facts.executionKey).not.toBe(goalLoopExecutionKey(original));
  await writeAgentBotGoalLoop(owner(), 'lead', ROOT, { ...seed, state: 'waiting_user',
    progress: { ...seed.progress, phase: 'waiting_user', decision: seed.requirement,
      decisionEventKey: 'delivery:' + goalLoopExecutionKey(original), blockers: [{ code: 'delivery' }] } });
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true }));
  const review = vi.fn(async () => JSON.stringify({ action: seed.requirement, summary: '已验收' }));
  const ports = { facts: async () => facts, review, closeout };
  await runtimeFor(ports).runtime.advance(ROOT);
  await runtimeFor(ports).runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(1);
  expect(history[0]?.phase).toBe('failed');
});

it('waits for an occupied resource, delegates release to its owner and archives only on a fresh result', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const task = { activityId: 'task', sessionId: 'exec', revision: 1, title: 'Preview' };
  const resource = { id: 'preview', kind: 'server', sessionId: 'exec', observations: ['idle'],
    state: 'available' as const, operation: 'stop_preview' };
  const facts = baseFacts({ canRetry: true, availableTasks: [task], resources: [{ ...resource, state: 'busy' }] });
  const retry = vi.fn(async () => ({ ok: true }));
  const closeout = vi.fn(async () => ({ status: 'archived' as const, archived: true }));
  const review = vi.fn(async () => JSON.stringify(facts.resources?.length
    ? { action: 'resolve', taskId: 'task', summary: '释放预览服务' }
    : { action: 'closeout_and_archive', summary: '已释放' }));
  const { runtime } = runtimeFor({ facts: async () => facts, review, retry, closeout });
  await runtime.advance(ROOT);
  expect(review).not.toHaveBeenCalled();
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.progress.retryAttempts).toBe(0);
  facts.resources = [resource];
  await runtime.advance(ROOT);
  await runtime.advance(ROOT);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(closeout).not.toHaveBeenCalled();
  facts.executionKey = 'fresh';
  facts.resources = [];
  await runtime.advance(ROOT);
  expect(closeout).toHaveBeenCalledTimes(1);
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.state).toBe('satisfied');
});

it('rejects release without an authorized current owner and discards a raced decision', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  const loop = await seedLoop();
  const task = { activityId: 'task', sessionId: 'exec', revision: 1, title: 'Preview' };
  const resource = { id: 'preview', kind: 'server', sessionId: 'exec', observations: [],
    state: 'available' as const, operation: 'stop_preview' };
  const facts = baseFacts({ canRetry: true, availableTasks: [task], resources: [resource] });
  const decision = readAgentBotGoalLoopDecision('{"action":"resolve","taskId":"task","summary":"释放预览服务"}');
  for (const patch of [{ sessionId: 'elsewhere' }, { operation: undefined }, { state: 'protected' as const }]) {
    expect(authorizeAgentBotGoalLoopDecision(loop, decision, { ...facts, resources: [{ ...resource, ...patch }] }).ok).toBe(false);
  }
  expect(authorizeAgentBotGoalLoopDecision({ ...loop, requirement: 'deliver' }, decision, facts).ok).toBe(false);
  const retry = vi.fn();
  const { runtime } = runtimeFor({ facts: async () => ({ ...facts }), retry, closeout: vi.fn(), review: async () => {
    facts.resources = [];
    return JSON.stringify(decision);
  } });
  await runtime.advance(ROOT);
  expect(retry).not.toHaveBeenCalled();
});

it('returns a new scoped closeout blocker to review without looping on the same evidence', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  await seedLoop();
  const facts = baseFacts({ canRetry: true, availableTasks: [
    { activityId: 'task', sessionId: 'exec', revision: 1, title: 'Preview' },
  ] });
  const closeout = vi.fn(async () => ({ status: 'blocked' as const, archived: false,
    blockers: [{ code: 'files', sessionId: 'exec' }] }));
  const review = vi.fn(async () => JSON.stringify({ action: 'closeout_and_archive', summary: '已验收' }));
  const { runtime } = runtimeFor({ facts: async () => facts, review, closeout });
  await runtime.advance(ROOT);
  await runtime.advance(ROOT);
  await runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(2);
  expect((await readAgentBotGoalLoop(owner(), 'lead', ROOT))?.state).toBe('waiting_user');
});

it('scopes a previous owner to release without granting general project work', async () => {
  insertGoal({ afterDelivery: 'closeout_and_archive' });
  const loop = await seedLoop();
  const task = { activityId: 'older', sessionId: 'owner', revision: 2, title: 'Preview' };
  const facts = baseFacts({ canRetry: true, availableTasks: [], resourceOwners: [task],
    resources: [{ id: 'preview', kind: 'server', sessionId: 'owner', observations: [],
      state: 'available', operation: 'stop_preview' }] });
  const decision = readAgentBotGoalLoopDecision('{"action":"resolve","taskId":"older","summary":"释放预览服务"}');
  expect(authorizeAgentBotGoalLoopDecision(loop, decision, facts).ok).toBe(true);
  expect(authorizeAgentBotGoalLoopDecision(loop, { ...decision, action: 'advance' }, facts).ok).toBe(false);
});

it('reviews a manual closeout after delivery and rejects facts that changed during review', async () => {
  const loop = createAgentBotGoalLoop({ rootId: ROOT, sourceInputId: SOURCE, requirement: 'deliver', permissionMode: 'ask' });
  loop.state = 'satisfied';
  const input = {
    loop, stage: { original: [], receipts: [], conflicts: [], corrections: [], checks: 0, permission: 'ask' },
    evidence: { staleInput: 'running' }, eligible: ['task'],
    readFacts: async () => baseFacts(),
    review: async (prompt: string) => {
      expect(prompt).toContain('staleInput');
      expect(prompt).toContain('Sample verified');
      return JSON.stringify({ action: 'complete', summary: 'Verified both deliveries' });
    },
  };
  expect((await reviewManualGoalPhase(input))?.action).toBe('complete');
  expect(loop.state).toBe('satisfied');
  let reads = 0;
  expect(await reviewManualGoalPhase({ ...input, readFacts: async () => baseFacts({ busy: ++reads > 1 }) })).toBeUndefined();
  expect(await reviewManualGoalPhase({ ...input, readFacts: async () => baseFacts({ unroutedInputs: true }) })).toBeUndefined();
  expect((await reviewManualGoalPhase({ ...input, review: async () =>
    JSON.stringify({ action: 'investigate', summary: 'Inspect uncertain proof', taskId: 'task' }) }))?.action).toBe('investigate');
});

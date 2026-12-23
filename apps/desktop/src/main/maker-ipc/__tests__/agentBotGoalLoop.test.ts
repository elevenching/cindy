import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import { settleAgentBotExecutionTarget } from '../agentBotLedger.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import {
  authorizeAgentBotGoalLoopDecision,
  cancelAgentBotGoalLoop,
  classifyAgentBotGoalLoopBlockers,
  createAgentBotGoalLoopRuntime,
  ensureAgentBotGoalLoop,
  listOpenAgentBotGoalLoops,
  MAX_AGENT_BOT_GOAL_LOOP_CLOSEOUT_ATTEMPTS,
  readAgentBotGoalLoop,
  readAgentBotGoalLoopDecision,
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
    executions: [], executionState: 'delivered', executionKey: 'exec-1', executionSummary: 'Delivered sample',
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
    publish, retry, warn, signal: new AbortController().signal,
    ...ports,
  });
  return { runtime, publish: ports.publish ?? publish, retry: ports.retry ?? retry, warn };
}

async function seedLoop(requirement: 'closeout' | 'closeout_and_archive' = 'closeout_and_archive'): Promise<AgentBotGoalLoop> {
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
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'closing', progress: { closeoutAttempts: 2 } });
  await runtime.runtime.advance(ROOT);
  expect(review).toHaveBeenCalledTimes(1);
  expect(closeout).toHaveBeenCalledTimes(3);
  expect(await readAgentBotGoalLoop(owner(), 'lead', ROOT)).toMatchObject({ state: 'satisfied' });
  expect(runtime.publish).not.toHaveBeenCalled();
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
  expect(authorizeAgentBotGoalLoopDecision(loop, decision, baseFacts({ busy: true })))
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

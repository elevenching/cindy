import { expect, it } from 'vitest';
import {
  AgentBotLifecycleInterrupted, archiveLifecyclePrecondition, createAgentBotLifecycleCoordinator,
  isRecoverableStaleCloseout, type AgentBotLifecycleContext, type AgentBotLifecyclePorts, type AgentBotLifecycleRequest,
} from '../agentBotLifecycle.js';
import type { AgentBotActivityLifecycle } from '../../../shared/agentBotActivities.js';

it('requires a completed closeout before archive-only lifecycle control for work goals and allows pure Q&A goals', () => {
  const pureQa = { intent: 'archive_only' as const, projects: [] as { phase: string; finishedAt?: number }[] };
  expect(archiveLifecyclePrecondition(pureQa)).toBeUndefined();
  expect(archiveLifecyclePrecondition({ ...pureQa, closeout: { phase: 'pending', items: [] } })).toBe('closeout_required');
  expect(archiveLifecyclePrecondition({ ...pureQa, closeout: { phase: 'completed', goalStatus: 'incomplete', items: [] } })).toBe('closeout_required');
  expect(archiveLifecyclePrecondition({ ...pureQa, closeout: { phase: 'completed', items: [{ state: 'pending' }] } })).toBe('closeout_required');
  const withProject = { intent: 'archive_only' as const, projects: [{ phase: 'completed', finishedAt: 10 }] };
  expect(archiveLifecyclePrecondition(withProject)).toBe('closeout_required');
  expect(archiveLifecyclePrecondition({ ...withProject, closeout: { phase: 'completed', goalStatus: 'completed', items: [] } })).toBeUndefined();
  expect(archiveLifecyclePrecondition({ intent: 'archive_only', projects: [{ phase: 'working', finishedAt: 10 }],
    closeout: { phase: 'completed', goalStatus: 'completed', items: [] } })).toBe('closeout_required');
  for (const phase of ['queued', 'verifying', 'retrying']) {
    expect(archiveLifecyclePrecondition({ intent: 'archive_only', projects: [{ phase }],
      closeout: { phase: 'completed', goalStatus: 'completed', items: [] } })).toBe('closeout_required');
  }
  expect(archiveLifecyclePrecondition({ intent: 'archive_only', projects: [{ phase: 'failed' }],
    closeout: { phase: 'completed', goalStatus: 'completed', items: [] } })).toBeUndefined();
  expect(archiveLifecyclePrecondition({ intent: 'archive_only', projects: [{ phase: 'failed' }],
    closeout: { phase: 'completed', items: [] } })).toBe('closeout_required');
  expect(archiveLifecyclePrecondition({ ...withProject, closeoutRevision: '10:2' })).toBeUndefined();
  expect(archiveLifecyclePrecondition({ intent: 'closeout', projects: [] })).toBeUndefined();
});

it('recovers a stale pending closeout receipt only without current real blockers', () => {
  const base = {
    storedCloseout: { phase: 'pending', goalStatus: 'completed' },
    hasCurrentCloseout: false,
    projects: [{ phase: 'completed', delivered: true, busy: false, ready: true }],
    busy: false, unrouted: false, planMode: false,
  };
  expect(isRecoverableStaleCloseout(base)).toBe(true);
  expect(isRecoverableStaleCloseout({ ...base, storedCloseout: undefined })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, hasCurrentCloseout: true })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, storedCloseout: { phase: 'completed' } })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, storedCloseout: { phase: 'pending', goalStatus: 'incomplete' } })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, busy: true })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, unrouted: true })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, planMode: true })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, projects: [] })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, projects: [{ phase: 'completed', delivered: true, busy: true, ready: true }] })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, projects: [{ phase: 'completed', delivered: false, busy: false, ready: true }] })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, projects: [{ phase: 'completed', delivered: true, busy: false, ready: false }] })).toBe(false);
  expect(isRecoverableStaleCloseout({ ...base, projects: [{ phase: 'working', delivered: false, busy: false, ready: true }] })).toBe(false);
});

it('runs a fresh closeout settlement during archive-only recovery before archiving', async () => {
  const f = fixture();
  const request: AgentBotLifecycleRequest = { ...f.closeout, intent: 'archive_only', publishReceipt: false, recoverCloseout: true };
  f.ports.archiveHost = async context => {
    f.events.push('archive');
    if (!context.record?.cleanup && context.request.recoverCloseout) f.events.push('archive:recovered');
    f.setArchived(true);
    return { ok: true };
  };
  const result = await f.coordinator.run(request);
  expect(result.status).toBe('archived');
  expect(f.events).toContain('cleanup');
  expect(f.events).toContain('archive:recovered');
  expect(f.events.indexOf('cleanup')).toBeLessThan(f.events.indexOf('archive'));
  expect(f.state().lifecycle).toMatchObject({ cleanup: false, phase: 'archived' });
});

function fixture(options: {
  archived?: boolean; lifecycle?: AgentBotActivityLifecycle; archive?: 'ok' | 'busy' | 'verify-fail';
  cleanup?: 'done' | 'partial' | 'failed' | 'interrupt' | 'throw';
  publish?: 'ok' | 'interrupt' | 'fail';
} = {}) {
  const settings = { ...options };
  let archived = settings.archived ?? false;
  let lifecycle = settings.lifecycle;
  let now = 1000;
  const events: string[] = [];
  const receipts: Array<{ kind: string; text: string; id: string }> = [];
  const published = new Map<string, string>();
  const ports: AgentBotLifecyclePorts = {
    now: () => ++now,
    assertCurrent: () => { events.push('assert'); },
    load: async () => { events.push('load'); return { archived, ...(lifecycle ? { lifecycle } : {}) }; },
    persist: async (_ctx, record) => { events.push('persist:' + record.phase); lifecycle = { ...record }; return true; },
    stopRemainingWork: async () => { events.push('stop'); },
    cleanupViaActivity: async () => {
      events.push('cleanup');
      const mode = settings.cleanup ?? 'done';
      if (mode === 'interrupt') throw new AgentBotLifecycleInterrupted();
      if (mode === 'throw') throw new Error('model unavailable');
      return mode;
    },
    archiveHost: async () => {
      events.push('archive');
      if (settings.archive === 'busy') return { ok: false, reason: 'busy' };
      if (settings.archive === 'ok' || settings.archive === undefined) { archived = true; return { ok: true }; }
      archived = true;
      return { ok: true };
    },
    verifyArchived: async () => { events.push('verify'); return settings.archive === 'verify-fail' ? false : archived; },
    publishReceipt: async (ctx, record, kind, text) => {
      events.push('publish:' + kind);
      const id = 'receipt:' + ctx.request.parent + ':' + ctx.request.rootId + ':' + record.requestId;
      if (settings.publish === 'interrupt' && kind === 'success') throw new AgentBotLifecycleInterrupted();
      if (settings.publish === 'fail' && kind === 'success') throw new Error('publish failed');
      if (kind === 'success' && published.has(id)) return { messageId: id, publishedAt: now };
      if (kind === 'success') published.set(id, text);
      receipts.push({ kind, text, id });
      return { messageId: id, publishedAt: now };
    },
    receiptText: async () => '已收尾并归档',
    failureText: () => '归档尚未完成，可重试。',
  };
  const coordinator = createAgentBotLifecycleCoordinator(ports);
  const closeout: AgentBotLifecycleRequest = {
    parent: 'main', rootId: 'activity-1', trigger: 'main', intent: 'closeout',
    sourceMessageId: 'input-1', ownerText: '把这个活动收尾、归档', publishReceipt: true,
  };
  return { coordinator, ports, events, receipts, closeout,
    state: () => ({ archived, lifecycle }),
    finishPublishInterrupt: () => { settings.publish = 'ok'; },
    finishArchive: () => { settings.archive = 'ok'; },
    finishCleanup: () => { settings.cleanup = 'done'; },
    setArchived: (value: boolean) => { archived = value; },
  };
}

it('stops, coordinates cleanup, archives, verifies and only then publishes one success receipt', async () => {
  const f = fixture();
  const result = await f.coordinator.run(f.closeout);
  expect(result.status).toBe('archived');
  expect(f.receipts).toEqual([{ kind: 'success', text: '已收尾并归档', id: 'receipt:main:activity-1:input-1' }]);
  expect(f.events).toEqual([
    'assert', 'load', 'persist:pending', 'stop', 'persist:cleaning', 'cleanup',
    'persist:archiving', 'archive', 'verify', 'publish:success', 'persist:archived',
  ]);
  expect(f.state()).toMatchObject({
    archived: true,
    lifecycle: { phase: 'archived', goal: 'archive', requestId: 'input-1', attempts: 1,
      receiptMessageId: 'receipt:main:activity-1:input-1' },
  });
  const duplicate = await f.coordinator.run({ ...f.closeout, sourceMessageId: 'input-2' });
  expect(duplicate).toMatchObject({ status: 'archived', alreadyArchived: true, published: false });
  expect(f.receipts).toHaveLength(1);
});

it.each(['failed', 'partial', 'throw'] as const)('archives with the host fallback when activity cleanup is %s', async cleanup => {
  const f = fixture({ cleanup });
  const result = await f.coordinator.run(f.closeout);
  expect(result.status).toBe('archived');
  expect(f.events).toContain('cleanup');
  expect(f.events).toContain('archive');
  expect(f.events.indexOf('publish:success')).toBeGreaterThan(f.events.indexOf('verify'));
  expect(f.receipts.map(item => item.kind)).toEqual(['success']);
});

it('keeps archive-only and recovery cleanup-free while still archiving and reporting once', async () => {
  const archiveOnly = fixture();
  const result = await archiveOnly.coordinator.run({ ...archiveOnly.closeout, intent: 'archive_only' });
  expect(result.status).toBe('archived');
  expect(archiveOnly.events).not.toContain('cleanup');
  expect(archiveOnly.state().lifecycle).toMatchObject({ cleanup: false, phase: 'archived' });

  const recovery = fixture();
  await recovery.coordinator.run({ ...recovery.closeout, trigger: 'recovery' });
  expect(recovery.events).not.toContain('cleanup');
});

it('keeps the durable target pending when cleanup is interrupted, then resumes and publishes once', async () => {
  const f = fixture({ cleanup: 'interrupt' });
  const first = await f.coordinator.run(f.closeout);
  expect(first.status).toBe('pending');
  expect(f.receipts).toEqual([]);
  expect(f.state()).toMatchObject({ archived: false, lifecycle: { phase: 'cleaning', requestId: 'input-1' } });
  const resumed = await f.coordinator.run({ ...f.closeout, trigger: 'recovery', sourceMessageId: 'input-resume' });
  expect(resumed.status).toBe('archived');
  expect(resumed.record.requestId).toBe('input-1');
  expect(f.receipts).toHaveLength(1);
  await f.coordinator.run({ ...f.closeout, sourceMessageId: 'input-duplicate' });
  expect(f.receipts).toHaveLength(1);
});

it('publishes the receipt after recovery when interrupted between archiving and the success receipt', async () => {
  const f = fixture({ publish: 'interrupt' });
  const first = await f.coordinator.run(f.closeout);
  expect(first.status).toBe('pending');
  expect(f.state()).toMatchObject({ archived: true, lifecycle: { phase: 'archiving' } });
  expect(f.receipts).toEqual([]);
  f.finishPublishInterrupt();
  const recovered = await f.coordinator.run({ ...f.closeout, trigger: 'recovery' });
  expect(recovered.status).toBe('archived');
  expect(recovered.published).toBe(true);
  expect(f.receipts).toHaveLength(1);
  expect(f.state().lifecycle).toMatchObject({ phase: 'archived', receiptMessageId: 'receipt:main:activity-1:input-1' });
  await f.coordinator.run({ ...f.closeout, trigger: 'recovery' });
  expect(f.receipts).toHaveLength(1);
});

it('returns an already archived lifecycle result without a second receipt, and reports once for an idle-archived root', async () => {
  const existing: AgentBotActivityLifecycle = {
    version: 1, rootId: 'activity-1', goal: 'archive', phase: 'archived', requestId: 'old', trigger: 'main',
    cleanup: true, requestedAt: 10, updatedAt: 11, attempts: 1, receiptPublishedAt: 12, receiptMessageId: 'old-receipt',
  };
  const archived = fixture({ archived: true, lifecycle: existing });
  const duplicate = await archived.coordinator.run(archived.closeout);
  expect(duplicate).toMatchObject({ status: 'archived', alreadyArchived: true, published: false });
  expect(archived.receipts).toEqual([]);

  const idle = fixture({ archived: true });
  const first = await idle.coordinator.run(idle.closeout);
  expect(first).toMatchObject({ status: 'archived', alreadyArchived: true, published: true });
  expect(idle.receipts).toHaveLength(1);
  const second = await idle.coordinator.run({ ...idle.closeout, sourceMessageId: 'input-2' });
  expect(second).toMatchObject({ status: 'archived', alreadyArchived: true, published: false });
  expect(idle.receipts).toHaveLength(1);
});

it('coalesces concurrent duplicate requests and only publishes one success', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const archive = f.ports.archiveHost;
  f.ports.archiveHost = async ctx => { await gate; return archive(ctx); };
  const first = f.coordinator.run(f.closeout);
  const second = f.coordinator.run({ ...f.closeout, sourceMessageId: 'input-dup' });
  release();
  const [a, b] = await Promise.all([first, second]);
  expect(a.status).toBe('archived');
  expect(b.status).toBe('archived');
  expect(f.receipts).toHaveLength(1);
  expect(f.events.filter(event => event === 'stop')).toHaveLength(1);
});

it('reports an honest retryable failure without success and allows a later retry to succeed once', async () => {
  const f = fixture({ archive: 'busy', cleanup: 'failed' });
  const failed = await f.coordinator.run(f.closeout);
  expect(failed.status).toBe('failed');
  expect(failed.error).toBe('busy');
  expect(f.state()).toMatchObject({ archived: false, lifecycle: { phase: 'failed', error: 'busy' } });
  expect(f.receipts.map(item => item.kind)).toEqual(['failure']);
  expect(f.receipts[0]!.text).toContain('可重试');
  f.finishArchive();
  const retried = await f.coordinator.run({ ...f.closeout, sourceMessageId: 'input-retry' });
  expect(retried.status).toBe('archived');
  expect(f.receipts.map(item => item.kind)).toEqual(['failure', 'success']);
  expect(f.state().lifecycle).toMatchObject({ phase: 'archived', error: undefined });
});

it('treats unverified archive as failure instead of publishing success', async () => {
  const f = fixture({ archive: 'verify-fail' });
  const result = await f.coordinator.run(f.closeout);
  expect(result.status).toBe('failed');
  expect(result.error).toBe('verify');
  expect(f.receipts.map(item => item.kind)).toEqual(['failure']);
});

it('reports a receipt delivery failure after archive and recovers it once available', async () => {
  const f = fixture({ publish: 'fail' });
  const result = await f.coordinator.run(f.closeout);
  expect(result).toMatchObject({ status: 'failed', error: 'receipt' });
  expect(f.state()).toMatchObject({ archived: true, lifecycle: { phase: 'failed', error: 'receipt' } });
  expect(f.receipts.map(item => item.kind)).toEqual(['failure']);
  f.finishPublishInterrupt();
  const recovered = await f.coordinator.run({ ...f.closeout, trigger: 'recovery' });
  expect(recovered.status).toBe('archived');
  expect(recovered.published).toBe(true);
  expect(f.receipts.filter(item => item.kind === 'success')).toHaveLength(1);
});

it('continues with the original request identity when a second request interrupts an unfinished lifecycle', async () => {
  const f = fixture({ cleanup: 'interrupt' });
  await f.coordinator.run(f.closeout);
  f.finishCleanup();
  const resumed = await f.coordinator.run({ ...f.closeout, sourceMessageId: 'input-2', trigger: 'pinned', ownerText: '收尾归档' });
  expect(resumed.status).toBe('archived');
  expect(resumed.record.requestId).toBe('input-1');
  expect(f.receipts).toHaveLength(1);
});

it('keeps failed button attempts in activity state without posting to the conversation', async () => {
  const f = fixture({ archive: 'busy', cleanup: 'failed' });
  const request = { ...f.closeout, trigger: 'button' as const, sourceMessageId: undefined };
  expect(await f.coordinator.run(request)).toMatchObject({ status: 'failed', error: 'busy' });
  expect(f.state().lifecycle).toMatchObject({ phase: 'failed', error: 'busy' });
  expect(f.receipts).toEqual([]);
  f.finishArchive();
  expect(await f.coordinator.run(request)).toMatchObject({ status: 'archived' });
  expect(f.receipts.map(item => item.kind)).toEqual(['success']);
});

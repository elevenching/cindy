import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { ArchiveCandidateRow } from '../../task-management/eligibility.js';
import {
  BUDDY_SESSION_CLOSEOUT_REVIEW_PREFIX,
  buildBuddySessionCloseoutPrompt,
  buddySessionCloseoutDecisionOutcome,
  buddySessionCloseoutReviewInvalidation,
  buddySessionCloseoutReviewRowKeepReason,
  buddySessionCloseoutSkipReason,
  completeBuddySessionCloseoutArchive,
  finishBuddySessionCloseoutReview,
  isBuddySessionCloseoutReviewInput,
  planBuddySessionCloseout,
  selectExecutionSessionCloseoutSkill,
  settleBuddySessionCloseoutReview,
  type BuddySessionCloseoutLatestReview,
  type BuddySessionCloseoutReviewDecision,
} from '../buddySessionCloseout.js';

const cutoff = 24 * 60 * 60 * 1000;
const now = cutoff + 10 * 60 * 1000;

const cleanRow = (overrides: Partial<ArchiveCandidateRow> = {}): ArchiveCandidateRow => ({
  id: 'session-1', status: 'active', updatedAt: cutoff - 1000, lastActivityAt: cutoff - 1000,
  pinnedAt: null, hiddenAt: null, source: 'desktop', worktreePath: null, remoteHostId: null,
  agentDeviceId: null, orcaRole: null, orcaRemoteLead: null, activeTurnStartedAt: null,
  lastTurnEndedAt: null, automation: 0, goal: 0, shared: 0, queued: 0, attached: 0,
  ...overrides,
});
const cleanProtection = { ready: true, viewed: new Set<string>(), drafts: new Set<string>(), remoteUnknown: false };
const cleanInput = (overrides: Partial<Parameters<typeof buddySessionCloseoutSkipReason>[0]> = {}) => ({
  row: cleanRow(), protection: cleanProtection, busy: false, waiting: false, pending: false,
  errorTail: false, userEngaged: false, now, cutoff, ...overrides,
});

const latestFromRecord = (
  record: BuddySessionCloseoutReviewDecision | undefined,
  hasNewerUser = false,
): BuddySessionCloseoutLatestReview => ({
  goal_status: record?.goal_status ?? null,
  terminal_outcome: record?.terminal_outcome ?? null,
  hasNewerUser,
});

describe('ordinary buddy dispatched session idle closeout', () => {
  it('recognizes only synthetic closeout review inputs', () => {
    expect(isBuddySessionCloseoutReviewInput(`${BUDDY_SESSION_CLOSEOUT_REVIEW_PREFIX}abc`)).toBe(true);
    expect(isBuddySessionCloseoutReviewInput('desktop:abc')).toBe(false);
    expect(isBuddySessionCloseoutReviewInput(undefined)).toBe(false);
  });

  it('keeps the real unified skill source but excludes Agent Bot activity-only operations from execution review prompts', () => {
    const raw = readFileSync(fileURLToPath(new URL('../activity-closeout/SKILL.md', import.meta.url)), 'utf8');
    const selected = selectExecutionSessionCloseoutSkill(raw);
    expect(selected).toContain('Core closeout rules');
    expect(selected).toContain('## Execution session idle review');
    expect(selected).toContain('session_closeout');
    expect(selected).not.toContain('## Agent Bot activity closeout');
    expect(selected).not.toContain('buddy_activity inspect_closeout');
    expect(selected).not.toContain('buddy_activity commit_closeout');
    const prompt = buildBuddySessionCloseoutPrompt(raw);
    expect(prompt).toContain('This session has been idle for 24 hours');
    expect(prompt).toContain('goal_status=completed');
    expect(prompt).toContain('goal_status=incomplete');
    expect(prompt).toContain('Decide the goal outcome before cleaning anything');
    expect(prompt).toContain('If the goal is not complete');
    expect(prompt).toContain('preserve the session and all resources needed for follow-up');
    expect(prompt).toContain('perform no destructive cleanup');
    expect(prompt).toContain('Only when the original goal and intent are verified complete');
    expect(prompt).toContain('Preserve deliverables, shared or protected resources');
    expect(prompt).toContain('Do not archive or delete this session yourself');
    expect(prompt).not.toContain('buddy_activity');
    expect(prompt).toContain(selected);
  });

  it('skips protected or occupied sessions before any cleanup review', () => {
    expect(buddySessionCloseoutSkipReason(cleanInput())).toBeNull();
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: undefined }))).toBe('not_found');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ status: 'archived' }) }))).toBe('already_archived');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ status: 'deleted' }) }))).toBe('managed');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ lastActivityAt: cutoff + 1 }) }))).toBe('recent');
    expect(buddySessionCloseoutSkipReason(cleanInput({ busy: true }))).toBe('running');
    expect(buddySessionCloseoutSkipReason(cleanInput({ waiting: true }))).toBe('pending');
    expect(buddySessionCloseoutSkipReason(cleanInput({ pending: true }))).toBe('pending');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ queued: 1 }) }))).toBe('pending');
    expect(buddySessionCloseoutSkipReason(cleanInput({ errorTail: true }))).toBe('error');
    expect(buddySessionCloseoutSkipReason(cleanInput({ userEngaged: true }))).toBe('user_engaged');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ pinnedAt: now }) }))).toBe('pinned');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ worktreePath: '/tmp/wt' }) }))).toBe('worktree');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ shared: 1 }) }))).toBe('shared');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ goal: 1 }) }))).toBe('goal');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ automation: 1 }) }))).toBe('automation');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ attached: 1 }) }))).toBe('unknown');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ remoteHostId: 'remote' }) }))).toBe('unknown');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ agentDeviceId: 'device' }) }))).toBe('unknown');
    expect(buddySessionCloseoutSkipReason(cleanInput({ row: cleanRow({ source: 'managed' }) }))).toBe('managed');
    expect(buddySessionCloseoutSkipReason(cleanInput({ protection: { ...cleanProtection, viewed: new Set(['session-1']) } }))).toBe('viewed');
    expect(buddySessionCloseoutSkipReason(cleanInput({ protection: { ...cleanProtection, drafts: new Set(['session-1']) } }))).toBe('draft');
    expect(buddySessionCloseoutSkipReason(cleanInput({ protection: { ...cleanProtection, ready: false } }))).toBe('unknown');
  });

  it('invalidates a review when the user writes or protection/busy state changes during review', () => {
    const clean = {
      hasNewerUser: false, protectionDetail: 'clear', rowKeepReason: null as string | null, busy: false,
      waiting: false, errorTail: false, userEngaged: false,
    };
    expect(buddySessionCloseoutReviewInvalidation(clean)).toBeNull();
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, hasNewerUser: true })).toBe('user_changed');
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, userEngaged: true })).toBe('user_changed');
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, protectionDetail: 'viewed' })).toBe('viewed');
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, protectionDetail: 'draft' })).toBe('draft');
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, rowKeepReason: 'pinned' })).toBe('pinned');
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, rowKeepReason: 'worktree' })).toBe('worktree');
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, errorTail: true })).toBe('error');
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, waiting: true })).toBe('pending');
    expect(buddySessionCloseoutReviewInvalidation({ ...clean, busy: true })).toBe('busy');
  });

  it('plans re-review after failed, cancelled, interrupted, missing or provisional reviews instead of retrying the old completed decision', () => {
    expect(planBuddySessionCloseout({ skipReason: 'pinned', activeReview: false })).toBe('skip');
    expect(planBuddySessionCloseout({ skipReason: null, activeReview: true })).toBe('skip');
    expect(planBuddySessionCloseout({ skipReason: null, activeReview: false })).toBe('review');
    expect(planBuddySessionCloseout({
      skipReason: null, activeReview: false,
      latestReview: { goal_status: 'completed', terminal_outcome: 'completed', hasNewerUser: false },
    })).toBe('retry_archive');
    expect(planBuddySessionCloseout({
      skipReason: null, activeReview: false,
      latestReview: { goal_status: 'incomplete', terminal_outcome: 'completed', hasNewerUser: false },
    })).toBe('skip');
    for (const terminalOutcome of ['failed', 'cancelled', 'interrupted', 'invalid', null]) {
      expect(planBuddySessionCloseout({
        skipReason: null, activeReview: false,
        latestReview: { goal_status: 'completed', terminal_outcome: terminalOutcome, hasNewerUser: false },
      })).toBe('review');
    }
    expect(planBuddySessionCloseout({
      skipReason: null, activeReview: false,
      latestReview: { goal_status: 'completed', terminal_outcome: 'completed', hasNewerUser: true },
    })).toBe('review');
  });

  it('does not treat the active closeout review turn itself as another task occupying the session', () => {
    const selfRunning = cleanRow({ activeTurnStartedAt: now, lastTurnEndedAt: null });
    expect(buddySessionCloseoutReviewRowKeepReason({
      row: selfRunning, ownTurn: true, now, protection: cleanProtection,
    })).toBeNull();
    expect(buddySessionCloseoutReviewRowKeepReason({
      row: selfRunning, ownTurn: false, now, protection: cleanProtection,
    })).toBe('running');
    expect(buddySessionCloseoutReviewRowKeepReason({
      row: { ...selfRunning, pinnedAt: now }, ownTurn: true, now, protection: cleanProtection,
    })).toBe('pinned');
    expect(buddySessionCloseoutReviewRowKeepReason({
      row: { ...selfRunning, worktreePath: '/tmp/wt' }, ownTurn: true, now, protection: cleanProtection,
    })).toBe('worktree');
  });

  it('archives only after the host terminal receipt resolves and the review turn settles', async () => {
    const selfRunning = cleanRow({ activeTurnStartedAt: now, lastTurnEndedAt: null });
    let record: BuddySessionCloseoutReviewDecision | undefined;
    let turnSettled = false;
    const waitGate = Promise.withResolvers<void>();
    let waitCalls = 0;
    const archive = vi.fn(async () => 'archived' as const);
    const outcome = await settleBuddySessionCloseoutReview({
      turnOutcome: 'completed',
      decision: { goal_status: 'completed', decided_at: now },
      validate: async () => buddySessionCloseoutReviewInvalidation({
        hasNewerUser: false,
        protectionDetail: 'clear',
        rowKeepReason: buddySessionCloseoutReviewRowKeepReason({
          row: selfRunning, ownTurn: true, now, protection: cleanProtection,
        }),
        busy: false,
        waiting: false,
        errorTail: false,
        userEngaged: false,
      }) === null,
      persist: async value => { record = value; },
      now,
    });
    expect(outcome).toBe('archive');
    expect(record).toMatchObject({ goal_status: 'completed', terminal_outcome: 'completed' });
    expect(archive).not.toHaveBeenCalled();
    const archivePending = completeBuddySessionCloseoutArchive({
      decision: record!,
      ports: {
        now: () => now,
        wait: async () => {
          waitCalls++;
          await waitGate.promise;
        },
        turnSettled: async () => turnSettled,
        reviewBlocked: async () => null,
        archive,
        persist: async value => { record = value; },
        timeoutMs: 1000,
        intervalMs: 100,
      },
    });
    await vi.waitFor(() => expect(waitCalls).toBe(1));
    expect(archive).not.toHaveBeenCalled();
    turnSettled = true;
    waitGate.resolve();
    await expect(archivePending).resolves.toBe('archived');
    expect(archive).toHaveBeenCalledTimes(1);
    expect(record?.terminal_outcome).toBe('completed');
  });

  it('keeps other occupancy, new messages and protection blocked during deferred archive', async () => {
    const decision: BuddySessionCloseoutReviewDecision = {
      goal_status: 'completed', decided_at: now, terminal_outcome: 'completed', finalized_at: now,
    };
    const blockedArchive = vi.fn(async () => 'archived' as const);
    let record: BuddySessionCloseoutReviewDecision | undefined;
    let clock = now;
    await expect(completeBuddySessionCloseoutArchive({
      decision,
      ports: {
        now: () => clock,
        wait: async ms => { clock += ms; },
        turnSettled: async () => false,
        reviewBlocked: async () => null,
        archive: blockedArchive,
        persist: async value => { record = value; },
        timeoutMs: 500,
        intervalMs: 100,
      },
    })).resolves.toBe('retained');
    expect(blockedArchive).not.toHaveBeenCalled();
    expect(record?.terminal_outcome).toBe('invalid');
    for (const blocked of ['user_changed', 'viewed', 'draft', 'running', 'pinned']) {
      const archive = vi.fn(async () => 'archived' as const);
      await expect(completeBuddySessionCloseoutArchive({
        decision,
        ports: {
          now: () => now,
          wait: async () => {},
          turnSettled: async () => true,
          reviewBlocked: async () => blocked,
          archive,
          persist: async value => { record = value; },
        },
      })).resolves.toBe('retained');
      expect(archive).not.toHaveBeenCalled();
      expect(record?.terminal_outcome).toBe('invalid');
    }
  });

  it('runs the full idle scan -> review decision -> completed turn -> archive flow', async () => {
    const store: { record?: BuddySessionCloseoutReviewDecision; archived: boolean } = { archived: false };
    expect(planBuddySessionCloseout({ skipReason: null, activeReview: false, latestReview: null })).toBe('review');
    store.record = { goal_status: 'completed', summary: 'Verified and cleaned', decided_at: now };
    const archive = vi.fn(async () => { store.archived = true; return true; });
    const persisted: BuddySessionCloseoutReviewDecision[] = [];
    await expect(finishBuddySessionCloseoutReview({
      turnOutcome: 'completed',
      decision: store.record,
      validate: async () => true,
      persist: async record => { store.record = record; persisted.push(record); },
      archive,
      now,
    })).resolves.toBe('archived');
    expect(archive).toHaveBeenCalledTimes(1);
    expect(persisted.at(-1)).toMatchObject({ goal_status: 'completed', terminal_outcome: 'completed', finalized_at: now });
    expect(planBuddySessionCloseout({
      skipReason: 'already_archived', activeReview: false, latestReview: latestFromRecord(store.record),
    })).toBe('skip');
  });

  it('retains an incomplete success signal and never archives it on later scans', async () => {
    const store: { record?: BuddySessionCloseoutReviewDecision; archived: boolean } = { archived: false };
    const archive = vi.fn(async () => { store.archived = true; return true; });
    await expect(finishBuddySessionCloseoutReview({
      turnOutcome: 'completed',
      decision: { goal_status: 'incomplete', retained_note: 'Needs follow-up', decided_at: now },
      validate: async () => true,
      persist: async record => { store.record = record; },
      archive,
      now,
    })).resolves.toBe('retained');
    expect(archive).not.toHaveBeenCalled();
    expect(store.archived).toBe(false);
    expect(store.record).toMatchObject({ goal_status: 'incomplete', terminal_outcome: 'completed' });
    expect(planBuddySessionCloseout({
      skipReason: null, activeReview: false, latestReview: latestFromRecord(store.record),
    })).toBe('skip');
  });

  it('does not archive when a completed tool decision is followed by a failed or cancelled turn', async () => {
    for (const turnOutcome of ['failed', 'cancelled', 'interrupted'] as const) {
      const store: { record?: BuddySessionCloseoutReviewDecision; archived: boolean } = { archived: false };
      const archive = vi.fn(async () => { store.archived = true; return true; });
      await expect(finishBuddySessionCloseoutReview({
        turnOutcome,
        decision: { goal_status: 'completed', decided_at: now },
        validate: async () => true,
        persist: async record => { store.record = record; },
        archive,
        now,
      })).resolves.toBe('retained');
      expect(archive).not.toHaveBeenCalled();
      expect(store.record).toMatchObject({ goal_status: 'completed', terminal_outcome: turnOutcome });
      expect(planBuddySessionCloseout({
        skipReason: null, activeReview: false, latestReview: latestFromRecord(store.record),
      })).toBe('review');
    }
  });

  it('does not archive a provisional completed decision after a restart before the turn terminal', () => {
    const provisional: BuddySessionCloseoutReviewDecision = { goal_status: 'completed', decided_at: now };
    expect(planBuddySessionCloseout({
      skipReason: null, activeReview: false, latestReview: latestFromRecord(provisional),
    })).toBe('review');
  });

  it('does not clean or archive from an old decision when the user writes or protection appears during review', async () => {
    for (const invalid of [
      { hasNewerUser: true, protectionDetail: 'clear', busy: false, waiting: false, errorTail: false, userEngaged: false },
      { hasNewerUser: false, protectionDetail: 'viewed', busy: false, waiting: false, errorTail: false, userEngaged: false },
      { hasNewerUser: false, protectionDetail: 'clear', busy: true, waiting: false, errorTail: false, userEngaged: false },
    ]) {
      const store: { record?: BuddySessionCloseoutReviewDecision; archived: boolean } = { archived: false };
      const archive = vi.fn(async () => { store.archived = true; return true; });
      await expect(finishBuddySessionCloseoutReview({
        turnOutcome: 'completed',
        decision: { goal_status: 'completed', decided_at: now },
        validate: async () => buddySessionCloseoutReviewInvalidation(invalid) === null,
        persist: async record => { store.record = record; },
        archive,
        now,
      })).resolves.toBe('retained');
      expect(archive).not.toHaveBeenCalled();
      expect(store.record?.terminal_outcome).toBe('invalid');
      expect(planBuddySessionCloseout({
        skipReason: null, activeReview: false, latestReview: latestFromRecord(store.record),
      })).toBe('review');
    }
  });

  it('invalidates a completed decision when safe archive refuses it at turn end', async () => {
    const store: { record?: BuddySessionCloseoutReviewDecision; archived: boolean } = { archived: false };
    await expect(finishBuddySessionCloseoutReview({
      turnOutcome: 'completed',
      decision: { goal_status: 'completed', decided_at: now },
      validate: async () => true,
      persist: async record => { store.record = record; },
      archive: async () => false,
      now,
    })).resolves.toBe('retained');
    expect(store.record?.terminal_outcome).toBe('invalid');
    expect(planBuddySessionCloseout({
      skipReason: null, activeReview: false, latestReview: latestFromRecord(store.record),
    })).toBe('review');
  });

  it('keeps the direct decision outcome guard aligned with stale decisions', () => {
    const decision = { goal_status: 'completed' as const, decided_at: now };
    expect(buddySessionCloseoutDecisionOutcome({ turnOutcome: 'completed', decision })).toBe('archive');
    expect(buddySessionCloseoutDecisionOutcome({ turnOutcome: 'failed', decision })).toBe('retain');
    expect(buddySessionCloseoutDecisionOutcome({ turnOutcome: 'completed', decision, stale: true })).toBe('retain');
    expect(buddySessionCloseoutDecisionOutcome({ turnOutcome: 'completed', decision: { goal_status: 'incomplete', decided_at: now } })).toBe('retain');
    expect(buddySessionCloseoutDecisionOutcome({ turnOutcome: 'completed', decision: undefined })).toBe('retain');
  });
});

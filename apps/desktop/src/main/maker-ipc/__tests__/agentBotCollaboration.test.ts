import { expect, it, vi } from 'vitest';
import type { AgentBotInputTarget } from '../../../shared/buddyParallelDm.js';
import { isAgentBotActivityInputId } from '../../../shared/agentBotActivities.js';
import {
  agentBotCoordinator, checkAgentBotParticipants, discussionEvidence, readAgentBotNextWave,
  runAgentBotDiscussion, summarizeAgentBotParticipants,
} from '../agentBotCollaboration.js';
import { agentBotEvidenceTurnId } from '../agentBotLedger.js';

const first: AgentBotInputTarget = { rootId: 'a', speakerLabel: '成本', state: 'completed',
  collaborationMode: 'round_robin', collaborationRole: 'participant' };
const lead: AgentBotInputTarget = { ...first, rootId: 'b', speakerLabel: '工期', collaborationRole: 'moderator' };

it('routes each review to its native completion channel and uses independent, repeatable receipt IDs', () => {
  const review = agentBotEvidenceTurnId('a', 'input', 'review');
  const reply = agentBotEvidenceTurnId('a', 'input', 'reply');
  expect(review).toBe(agentBotEvidenceTurnId('a', 'input', 'review'));
  expect(new Set([review, reply, agentBotEvidenceTurnId('b', 'input', 'review')]).size).toBe(3);
  expect([review, reply].every(isAgentBotActivityInputId)).toBe(true);
});

it('requires one explicit coordinator independent of list order', () => {
  expect(agentBotCoordinator([first, lead])).toBe(lead);
  expect(agentBotCoordinator([lead, first])).toBe(lead);
  expect(agentBotCoordinator([first, { ...lead, collaborationRole: undefined }])).toBeUndefined();
  expect(agentBotCoordinator([{ ...first, collaborationRole: 'moderator' }, lead])).toBeUndefined();
  expect(agentBotCoordinator([first, { ...lead, collaborationRole: 'reviewer' }])).toBeUndefined();
  expect(agentBotCoordinator([{ ...first, collaborationMode: 'compete_and_review' },
    { ...lead, collaborationMode: 'compete_and_review', collaborationRole: 'reviewer' }])?.rootId).toBe('b');
});

it('keeps a failure visible even when a previous result exists and never infers a contribution from a completed state', () => {
  const observations = [{ rootId: 'a', posts: [{ id: 'x', text: 'old result' }], executions: [{ phase: 'failed' }] }];
  const participants = summarizeAgentBotParticipants([first, lead], observations);
  expect(participants.map(member => member.status)).toEqual(['failed', 'missing']);
  expect(participants[0]?.posts).toEqual(observations[0]!.posts);
  expect(JSON.parse(discussionEvidence([{ ...participants[0], extra: 'x'.repeat(8000) }], 1000)))
    .toMatchObject([{ rootId: 'a', status: 'failed', truncated: true }]);
});

it('honors a moderator decision to summarize despite disagreement and rejects empty follow-ups', async () => {
  expect(() => readAgentBotNextWave('{"next":"continue","question":" "}')).toThrow();
  const next = vi.fn(async (_posts, wave) => readAgentBotNextWave(wave === 1
    ? '{"next":"continue","question":"Which constraint matters?"}' : '{"next":"summarize"}'));
  const posts = await runAgentBotDiscussion(['a', 'b'], {
    read: async () => undefined, next,
    contribute: async turn => ({ rootId: turn.rootId, text: turn.rootId, agrees: false, hasNewInformation: true }),
  });
  expect(posts.map(item => item.rootId)).toEqual(['a', 'b']);
  expect(next).toHaveBeenCalledTimes(2);
});

it('isolates an unavailable discussion from independent work and respects explicit fallback and all-or-nothing scope', async () => {
  const independent = { rootId: 'free', state: 'running' as const };
  const member = { ...first, requestedModel: 'local-only' };
  const unavailable = async () => false;
  const scoped = await checkAgentBotParticipants([member, lead, independent], unavailable);
  expect(scoped.blocked).toEqual(new Set(['a', 'b']));
  expect(scoped.fallback.size).toBe(0);
  const permitted = await checkAgentBotParticipants([{ ...member, allowModelFallback: true }, lead, independent], unavailable);
  expect(permitted.blocked.size).toBe(0);
  expect(permitted.fallback).toEqual(new Set(['a']));
  const all = await checkAgentBotParticipants([{ ...member, groupScope: 'all' }, lead, independent], unavailable);
  expect(all.blocked).toEqual(new Set(['a', 'b', 'free']));
});

it('reserves the moderator budget without treating other assignments as participants', async () => {
  const many = Array.from({ length: 18 }, (_, i) => ({ ...first, rootId: 'p' + i }));
  const { blocked, overflow } = await checkAgentBotParticipants([...many, { rootId: 'extra', state: 'running' }], async () => true);
  expect(overflow).toBe(true);
  expect(blocked.size).toBe(18);
  expect(blocked.has('extra')).toBe(false);
});

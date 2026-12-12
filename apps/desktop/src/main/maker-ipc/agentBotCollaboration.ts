import type { AgentBotInputTarget } from '../../shared/buddyParallelDm.js';
import { agentBotDecisionObject } from './agentBotDecisionReview.js';

export interface AgentBotDiscussionPost {
  rootId: string;
  text: string;
  agrees?: boolean;
  hasNewInformation?: boolean;
  model?: string | null;
}

export const AGENT_BOT_AUTOMATIC_ROUNDS = 6;
export const AGENT_BOT_AUTOMATIC_TURNS = 18;

export async function checkAgentBotParticipants(targets: readonly AgentBotInputTarget[], available: (model: string) => Promise<boolean>) {
  const combined = targets.filter(target => target.collaborationMode === 'round_robin' || target.collaborationMode === 'compete_and_review');
  const overflow = combined.some(target => target.collaborationMode === 'round_robin') && combined.length >= AGENT_BOT_AUTOMATIC_TURNS;
  const blocked = new Set<string>();
  const fallback = new Set<string>();
  const models = new Set(targets.flatMap(t => t.requestedModel ? [t.requestedModel] : []));
  const unsupported = new Set<string>();
  for (const model of models) if (!await available(model)) unsupported.add(model);
  for (const target of targets) {
    if (!target.requestedModel || !unsupported.has(target.requestedModel)) continue;
    if (target.allowModelFallback) fallback.add(target.rootId);
    else blocked.add(target.rootId);
  }
  if (overflow || combined.some(target => blocked.has(target.rootId))) {
    for (const member of combined) blocked.add(member.rootId);
  }
  if (blocked.size && targets.some(target => target.groupScope === 'all')) {
    for (const target of targets) blocked.add(target.rootId);
  }
  return { blocked, fallback, unsupported, overflow };
}

export function readAgentBotDiscussionPost(text: string) {
  const source = text.trim();
  const fenced = /^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i.exec(source);
  try {
    const result = JSON.parse(fenced?.[1] ?? source);
    if (typeof result?.text === 'string' && result.text.trim()) {
      return { text: result.text.trim().slice(0, 12_000), agrees: result.agrees === true, hasNewInformation: result.hasNewInformation !== false };
    }
  } catch {
  }
  return { text: source.slice(0, 12_000), agrees: false, hasNewInformation: true };
}

export function agentBotCoordinator(members: readonly AgentBotInputTarget[]) {
  const mode = members[0]?.collaborationMode;
  if (members.length < 2 || (mode !== 'round_robin' && mode !== 'compete_and_review')
    || members.some(member => member.collaborationMode !== mode)) return;
  const lead = mode === 'round_robin' ? 'moderator' : 'reviewer';
  const selected = members.filter(member => member.collaborationRole === lead);
  if (selected.length === 1 && !members.some(member => member.collaborationRole && member.collaborationRole !== 'participant'
    && member.collaborationRole !== lead)) return selected[0];
}

export function readAgentBotNextWave(text: string) {
  const result = agentBotDecisionObject(text);
  if (result.next === 'summarize') return 'summarize';
  if (result.next === 'continue' && typeof result.question === 'string' && result.question.trim() && result.question.length <= 1200) {
    return { question: result.question.trim() };
  }
  throw new Error('A discussion needs an explicit next step.');
}

export function summarizeAgentBotParticipants<T extends {
  rootId: string; posts: { id: string; text: string }[]; executions: { phase: string; conclusion?: string | null }[];
}>(members: readonly AgentBotInputTarget[], observations: readonly T[]) {
  return members.map(member => {
    const observed = observations.find(item => item.rootId === member.rootId);
    const failed = member.state === 'failed' || member.state === 'interrupted'
      || observed?.executions.some(item => item.phase === 'failed');
    const hasResult = observed?.posts.some(post => post.text.trim()) || observed?.executions.some(item => item.conclusion?.trim());
    const status = failed ? 'failed' : hasResult ? 'answered' : member.collaborationRole === 'reviewer' ? 'reviewing' : 'missing';
    return { ...observed, rootId: member.rootId, role: member.collaborationRole ?? 'participant',
      speakerLabel: member.speakerLabel, requestedModel: member.requestedModel, status };
  });
}

export function discussionEvidence(values: readonly unknown[], budget = 48_000) {
  const quota = Math.max(256, Math.floor((budget - 2) / Math.max(1, values.length)) - 80);
  return JSON.stringify(values.map(value => {
    const raw = JSON.stringify(value);
    if (raw.length <= quota) return value;
    const item = value as { rootId?: string; status?: string };
    return { rootId: item.rootId, status: item.status, truncated: true, excerpt: raw.slice(0, Math.floor(quota / 2)) };
  }));
}

interface AgentBotDiscussionTurn {
  rootId: string;
  hopCount: number;
  maxHops: number;
}

export async function runAgentBotDiscussion(
  roots: readonly string[],
  ports: {
    read(turn: AgentBotDiscussionTurn): Promise<AgentBotDiscussionPost | undefined>;
    contribute(turn: AgentBotDiscussionTurn, recent: readonly AgentBotDiscussionPost[], question: string): Promise<AgentBotDiscussionPost>;
    next(recent: readonly AgentBotDiscussionPost[], round: number): Promise<'summarize' | 'limit' | { question: string }>;
    reserve?(turns: readonly AgentBotDiscussionTurn[], round: number): Promise<boolean>;
    onLimit?(): void;
  },
) {
  const posts: AgentBotDiscussionPost[] = [];
  if (roots.length < 2) return posts;
  const maxHops = Math.min(AGENT_BOT_AUTOMATIC_ROUNDS, Math.floor(AGENT_BOT_AUTOMATIC_TURNS / roots.length)) * roots.length;
  for (let offset = 0; offset < maxHops; offset += roots.length) {
    const prior = posts.slice(-roots.length);
    const directive = await ports.next(prior, offset / roots.length + 1);
    if (directive === 'summarize') return posts;
    if (directive === 'limit') {
      ports.onLimit?.();
      return posts;
    }
    const wave = roots.map((rootId, index) => ({ rootId, hopCount: offset + index, maxHops }));
    const saved = await Promise.all(wave.map(turn => ports.read(turn)));
    if (ports.reserve && !await ports.reserve(wave, offset / roots.length + 1)) {
      ports.onLimit?.();
      return posts;
    }
    const results = await Promise.allSettled(wave.map(async (turn, index) => saved[index] ?? await ports.contribute(turn, prior, directive.question)));
    posts.push(...results.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    }));

  }
  ports.onLimit?.();
  return posts;
}

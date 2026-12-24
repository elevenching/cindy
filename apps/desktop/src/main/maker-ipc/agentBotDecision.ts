import type { AgentBotTargetIntent } from '../../shared/buddyParallelDm.js';
import type { RouteTarget } from './agentBotDuplex.js';
import {
  MAX_AGENT_BOT_DIRECT_REPLY_CHARS,
  MAX_AGENT_BOT_TARGETS,
} from './agent-bot-rules/actionsContract.js';

export { MAX_AGENT_BOT_DIRECT_REPLY_CHARS };

export class AgentBotDecisionProblem extends Error {
  constructor(readonly reason: 'assignment' | 'evidence' | 'coverage' | 'scope' | 'format' | 'reference' | 'target', message: string) {
    super(message);
  }
}

export type AgentBotControl = AgentBotTargetIntent | 'restore' | 'cancel_execution';

export interface AgentBotAuthority {
  mode?: 'now';
  confirmationId?: string;
  retain?: true;
  groupScope?: 'each' | 'all';
}

export interface AgentBotAction extends AgentBotAuthority {
  id: string;
  action: AgentBotControl;
  part?: string;
  executionId?: string;
  conditions?: string[];
}

export interface AgentBotControlFacts {
  text: string;
  pinned?: string;
  requested: AgentBotAction[];
  candidates: { id: string; archived?: boolean; executionIds?: string[] }[];
  confirmation?: { id: string; action: AgentBotControl; publicationId: string; retain?: boolean };
  mixed?: boolean;
}

export interface AgentBotControlGrant {
  id: string;
  action: AgentBotControl;
  executionId?: string;
  revision?: string;
  alreadyArchived?: true;
  requiresConfirmation?: true;
  confirmationId?: string;
  retain: boolean;
  scope: 'each' | 'all';
}

function jsonObjectSource(text: string) {
  const source = text.trim().replace(/^\uFEFF/u, '');
  const fenced = /^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i.exec(source);
  if (fenced) return fenced[1]!;
  const start = source.indexOf('{');
  if (start < 0) return source;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (char === '{') depth++;
    if (char === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  return source;
}

export function agentBotDecisionObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(jsonObjectSource(text));
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected a structured decision.');
  return value as Record<string, unknown>;
}

function evaluateAgentBotActions(input: AgentBotControlFacts): { grants: AgentBotControlGrant[]; reason?: string } {
  const { requested, candidates, confirmation } = input;
  if (!requested.length || requested.length > MAX_AGENT_BOT_TARGETS) return { grants: [], reason: 'requested_count' };
  if (!input.text.trim()) return { grants: [], reason: 'empty_text' };
  if (new Set(requested.map(item => item.id)).size !== requested.length) return { grants: [], reason: 'duplicate_target' };
  const scope = requested[0]!.groupScope ?? 'each';
  if (scope === 'all' && requested.length < 2) return { grants: [], reason: 'group_scope_size' };
  const grants: AgentBotControlGrant[] = [];
  for (const item of requested) {
    const candidate = candidates.find(entry => entry.id === item.id);
    if (!candidate) return { grants: [], reason: 'candidate_missing' };
    const alreadyArchived = Boolean(candidate.archived)
      && (item.action === 'closeout' || item.action === 'closeout_only' || item.action === 'archive_only');
    if (!alreadyArchived && Boolean(candidate.archived) !== (item.action === 'restore')) {
      return { grants: [], reason: 'archive_state_mismatch' };
    }
    if (input.pinned && input.pinned !== item.id) return { grants: [], reason: 'pinned_mismatch' };
    if ((item.groupScope ?? 'each') !== scope) return { grants: [], reason: 'group_scope_mismatch' };
    if (item.part !== undefined && (!item.part.trim() || !input.text.includes(item.part)
      || (!input.mixed && requested.length === 1 && item.part.trim() !== input.text.trim()))) {
      return { grants: [], reason: 'part_mismatch' };
    }
    if (item.conditions?.some(condition => !condition.trim() || !input.text.includes(condition))) {
      return { grants: [], reason: 'condition_mismatch' };
    }
    if (item.action === 'cancel_execution' ? !item.executionId || !candidate.executionIds?.includes(item.executionId)
      : item.executionId !== undefined) {
      return { grants: [], reason: 'execution_mismatch' };
    }
    if (item.confirmationId !== undefined || item.retain) {
      if (!confirmation || requested.length !== 1 || item.confirmationId !== confirmation.publicationId
        || confirmation.id !== item.id || confirmation.action !== item.action
        || (item.retain && (!confirmation.retain || (item.action !== 'closeout' && item.action !== 'closeout_only')))) {
        return { grants: [], reason: 'confirmation_mismatch' };
      }
    }
    grants.push({ id: item.id, action: item.action, executionId: item.executionId,
      ...(alreadyArchived && { alreadyArchived: true as const }),
      ...(item.confirmationId && { requiresConfirmation: true as const, confirmationId: item.confirmationId }),
      retain: item.retain === true, scope });
  }
  return { grants };
}

export function explainAgentBotActionRejection(input: AgentBotControlFacts): string | undefined {
  return evaluateAgentBotActions(input).reason;
}

export function authorizeAgentBotActions(input: AgentBotControlFacts): AgentBotControlGrant[] {
  return evaluateAgentBotActions(input).grants;
}

export function goalReportsReady(reports: readonly {
  phase: string; confirmed: boolean; conclusion?: string; evidence?: string;
}[]) {
  return reports.every(report => report.phase === 'completed' && report.confirmed && report.conclusion?.trim())
    && reports.some(report => report.evidence?.trim());
}

export function goalReceiptProjects<T extends {
  inputIds: readonly string[];
  view: { phase: string };
  directResult?: { failed: boolean };
  delivery?: { uncertain?: boolean };
  closeoutContinuation?: unknown;
  held?: boolean;
}>(projects: T[], source: string | undefined, orderedInputs: readonly string[]): T[] {
  if (!source || !projects.some(project => project.inputIds.includes(source))) return projects;
  const position = orderedInputs.indexOf(source);
  if (position <= 0) return projects;
  const earlier = new Set(orderedInputs.slice(0, position));
  return projects.filter(project => {
    if (project.closeoutContinuation || project.held || !project.inputIds.length
      || !project.inputIds.every(id => earlier.has(id))) return true;
    return project.view.phase !== 'failed' && !project.directResult?.failed && !project.delivery?.uncertain;
  });
}

export function agentBotDeliveryReady(inputId: string | undefined, projects: readonly {
  inputIds?: readonly string[];
  delivery?: { clientId: string; uncertain?: boolean };
  view: { phase: string };
  evidence?: string;
  conclusion?: string;
}[]) {
  return (!inputId || projects.some(project => project.inputIds?.includes(inputId)))
    && goalReportsReady(projects.map(project => ({
      phase: project.view.phase, confirmed: Boolean(project.delivery?.clientId && !project.delivery.uncertain),
      conclusion: project.conclusion, evidence: project.evidence,
    })));
}

export function agentBotAssignmentCoverage(text: string, targets: readonly RouteTarget[]) {
  const covered = new Uint8Array(text.length);
  for (const target of targets) {
    const part = target.part?.trim() || text;
    let cursor = 0;
    for (const segment of part.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
      const start = text.indexOf(segment, cursor);
      if (start < 0) return false;
      cursor = start + segment.length;
      covered.fill(1, start, cursor);
    }
    for (const ref of target.context?.constraints ?? []) covered.fill(1, ref.start, ref.end);
  }
  return !/[^\s\p{P}]/u.test(text.split('').filter((_, index) => !covered[index]).join(''));
}

export function supersededGoalReports<T extends {
  inputIds: readonly string[];
  view: { phase: string };
  delivery?: { clientId: string; uncertain?: boolean };
  held?: boolean;
  closeoutContinuation?: unknown;
  conclusion?: string;
  evidence?: string;
  terminalAt?: number;
}>(projects: T[], source: string, orderedInputs: readonly string[]): Set<T> {
  const reports = goalReceiptProjects(projects, source, orderedInputs);
  const current = reports.filter(project => project.inputIds.includes(source));
  if (!agentBotDeliveryReady(source, reports) || !agentBotDeliveryReady(source, current)) return new Set();
  return new Set(projects.filter(project => !reports.includes(project) && project.terminalAt && project.delivery
    && (project.view.phase === 'failed' || project.view.phase === 'completed')));
}

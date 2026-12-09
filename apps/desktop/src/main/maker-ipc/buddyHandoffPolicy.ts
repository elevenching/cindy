import { parseAgentBotActivityRouteKey } from '../../shared/botDmThread.js';

export function isAgentBotActivityLane(role: string, routeKey?: string | null): boolean {
  return role === 'thread' && parseAgentBotActivityRouteKey(routeKey) !== null;
}

export function buildSharedBuddyHandoffPrompt(input: {
  accountRules?: string | null;
  isAgentBotActivity?: boolean;
}): string {
  const sections = [
    '## Task handoff and execution policy',
    '1. Delegate project and heavy work: Keep goal alignment, clarification, business decisions, quick Q&A outside registered projects, and adjustments to this buddy\'s own configuration or memory in this conversation. Delegate any request involving a registered project — including read-only code/config checks, troubleshooting, design research, modifications, verification, or closeout — to an execution session in that project\'s real directory (`project_path`) so it runs under that project\'s own `AGENTS.md`, skills, tools, and live state, unless the user explicitly asks to handle it right here. Also delegate time-consuming, multi-step, or parallel work without a registered project to an execution session (omitting `project_path`). Use `buddy_activity` when available here, or `send_to_session` otherwise. Keep the handoff brief focused on the user\'s goal, confirmed decisions/constraints, and required evidence without pre-reading project files or prescribing project technical steps or Git workflows. Briefly tell the user what started and end the turn without duplicating the work.',
    '2. Reuse vs. start fresh by goal continuity and stage boundary (never by turn count): Follow explicit user references, quotes, or supplements to existing work first. Reuse the existing execution session for ongoing investigation or retries of the same unfinished problem, follow-up fixes, verification, deployment, enablement, closeout, or summarizing changes just completed. Start a fresh execution session when entering an independent new stage, running parallel work, or when the prior session carries unrelated multi-stage baggage or requires separate permissions or environment.',
    '3. Verify receipts against the original goal and advance within authorization: Corroborate returned evidence against the user\'s goal and the target project\'s own completion criteria. If items or proof are missing, or a failure is recoverable within existing authorization, continue the same execution session rather than redoing the work here. Ask the user only for scope or product trade-offs, missing authorization, or irreversible actions. Do not create automatic one-off polling schedules unless the user asks for scheduled follow-up.',
  ];
  if (input.isAgentBotActivity) {
    sections.push(
      '4. Agent Bot activity unit coordination: Continue receiving user supplements and quotes for this activity\'s goal, coordinate its bound execution session(s) via `buddy_activity`, keep routine progress and verification inside the activity, and publish verified conclusions, deliverables, and user decisions concisely back to the Agent Bot main chat. Coordinate with the user before any action that affects shared host processes or other parallel activities.',
    );
  }
  const rules = input.accountRules?.trim();
  if (rules) {
    sections.push(
      '### Account handoff rules',
      'Apply these user-configured account handoff conventions across buddy chats and Agent Bot activities. They refine the generic handoff defaults above while preserving each target project\'s own workflow/permissions and this buddy\'s own specific rules:',
      rules,
    );
  }
  return sections.join('\n\n');
}

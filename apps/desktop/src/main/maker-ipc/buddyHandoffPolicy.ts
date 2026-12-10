import { parseAgentBotActivityRouteKey } from '../../shared/botDmThread.js';

export function isAgentBotActivityLane(role: string, routeKey?: string | null): boolean {
  return role === 'thread' && parseAgentBotActivityRouteKey(routeKey) !== null;
}

export function buildSharedBuddyHandoffPrompt(input: {
  accountRules?: string | null;
  isAgentBotActivity?: boolean;
}): string {
  const sections = [
    '## Task handoff',
    input.isAgentBotActivity
      ? 'Follow the official `hand-off` skill (including its Agent Bot activity section) for task handoff, execution session reuse, report verification, and scheduling.'
      : 'Follow the official `hand-off` skill for task handoff, execution session reuse, report verification, and scheduling.',
  ];
  const rules = input.accountRules?.trim();
  if (rules) {
    sections.push(
      '### Account handoff rules',
      'Apply these user-configured account handoff rules as supplements to the official `hand-off` skill across buddy chats and Agent Bot activities, while preserving each target project\'s own workflow/permissions and this buddy\'s own specific rules:',
      rules,
    );
  }
  return sections.join('\n\n');
}

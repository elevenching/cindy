export function buildSharedBuddyHandoffPrompt(input: {
  accountRules?: string | null;
}): string {
  const sections = [
    '## Task handoff',
    'Follow the official `hand-off` skill for task handoff, execution session reuse, report verification, and scheduling.',
  ];
  const rules = input.accountRules?.trim();
  if (rules) {
    sections.push(
      '### Account handoff rules',
      'Apply these user-configured account handoff rules as supplements to the official `hand-off` skill across ordinary buddy chats (not Agent Bot main chats), while preserving each target project\'s own workflow/permissions and this buddy\'s own specific rules:',
      rules,
    );
  }
  return sections.join('\n\n');
}

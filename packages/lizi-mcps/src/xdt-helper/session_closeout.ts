import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';

const command = z.strictObject({
  goal_status: z.enum(['completed', 'incomplete']),
  summary: z.string().trim().min(1).max(3000).optional(),
  retained_note: z.string().trim().min(1).max(1000).optional(),
});

export type SessionCloseoutCommand = z.infer<typeof command>;
export type SessionCloseoutCallback = (context: LiziMcpSessionContext, input: SessionCloseoutCommand) => Promise<{
  ok: boolean;
  errorCode?: string;
  message?: string;
  goal_status?: 'completed' | 'incomplete';
}>;

export function registerSessionCloseoutTool(
  registry: XdtHelperToolRegistry,
  getContext: () => LiziMcpSessionContext,
  execute: SessionCloseoutCallback,
): void {
  registry.register({
    name: 'session_closeout',
    category: 'control',
    description: [
      'Report the result of the 24-hour idle closeout review for the current execution session.',
      'Verify the original user goal and intent against the conversation and actual evidence before deciding. Clean only non-deliverable intermediate artifacts, temporary files, debug processes, and resources you own that are safe to discard; preserve deliverables, shared or protected resources, and uncommitted or unmerged work.',
      'Pass goal_status=completed only when the goal is verified complete and cleanup is done; pass goal_status=incomplete when further follow-up is needed. Include a concise summary and any retained_note explaining preserved resources or remaining work. Cindy archives the session after a completed decision when it is safe, or keeps it open for follow-up; do not archive or delete the session yourself.',
      '失败码: UNSUPPORTED_CAPABILITY / HOST_NOT_READY / INVALID_ARGS / CONFLICT。',
    ].join('\n'),
    inputShape: {
      goal_status: command.shape.goal_status.describe('completed = 用户目标已确认完成且清理完成；incomplete = 目标尚未完成或仍需跟进'),
      summary: command.shape.summary.describe('可选：本次收尾复核的核验结论或遗留事项摘要'),
      retained_note: command.shape.retained_note.describe('可选：保留的资源或工作及原因'),
    },
    async handler(args) {
      const parsed = command.safeParse(args);
      const result = parsed.success ? await execute(getContext(), parsed.data) : {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: parsed.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; '),
      };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(!result.ok ? { isError: true } : {}) };
    },
  });
}

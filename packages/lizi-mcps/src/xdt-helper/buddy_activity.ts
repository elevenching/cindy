import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';

const id = z.string().uuid();
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const line = z.string().trim().min(1).max(300);
const message = z.string().trim().min(1).max(12_000);
const workKey = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const activityRootId = z.string().trim().min(1).max(256);
const filePath = z.string().trim().min(1).max(2048);

const replyKind = z.enum(['chat', 'progress', 'question', 'attention', 'delivery']);
const sessionId = z.string().trim().min(1).max(128);
const inputIds = z.array(z.string().trim().min(1).max(1024)).max(24).optional();

const commands = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('dispatch'), key: workKey, title: line.max(120), input_ids: inputIds,
    kind: z.enum(['query', 'project']).optional(), message, project_path: filePath.optional(),
    working_dir: filePath.optional(), previous_activity_id: id.optional(), workbench_url: z.string().max(1024).optional() }),
  z.strictObject({ action: z.literal('read'), activity_id: id.optional() }),
  z.strictObject({ action: z.literal('continue'), activity_id: id, expected_revision: revision, message, input_ids: inputIds }),
  z.strictObject({ action: z.literal('publish'), activity_id: id, expected_revision: revision, conclusion: message,
    delivery: z.literal('current_reply').optional(), evidence: z.string().trim().min(1).max(3000).optional() }),
  z.strictObject({ action: z.literal('post'), key: workKey,
    message_kind: z.enum(['chat', 'progress', 'question', 'attention']), message,
    confirm_action: z.enum(['closeout', 'closeout_only', 'archive_only', 'cancel']).optional() }),
  z.strictObject({ action: z.literal('reply_scope'), message_kind: replyKind,
    input_ids: inputIds }),
  z.strictObject({ action: z.literal('silence') }),
  z.strictObject({ action: z.literal('observe') }),
  z.strictObject({ action: z.literal('cancel_execution'), activity_id: id, expected_revision: revision }),
  z.strictObject({ action: z.literal('wait_for_workers'), activity_id: id, expected_revision: revision,
    worker_ids: z.array(sessionId).min(1).max(8), progress: line }),
  z.strictObject({ action: z.literal('report'), activity_id: id, expected_revision: revision,
    phase: z.enum(['working', 'verifying', 'retrying', 'failed', 'completed']), progress: line, escalate: z.boolean().optional(),
    workbench_url: z.string().max(1024).optional(), conclusion: message.optional(), evidence: z.string().trim().min(1).max(3000).optional() }),
  z.strictObject({ action: z.literal('request_control'), intent: z.enum(['closeout', 'closeout_only', 'archive_only', 'cancel']),
    after_delivery: z.literal(true).optional(), confirmation_id: line.optional(), retain: z.literal(true).optional() }),
  z.strictObject({ action: z.literal('inspect_closeout') }),
  z.strictObject({ action: z.literal('archive_execution'), session_id: sessionId.optional(),
    session_ids: z.array(sessionId).min(1).max(64).optional(), preserve_dirty_worktree: z.boolean().optional() }),
  z.strictObject({ action: z.literal('recycle_temporary'), session_id: sessionId.optional() }),
  z.strictObject({ action: z.literal('commit_closeout'), summary: line.optional(),
    retained_note: z.string().trim().min(1).max(1000).optional(),
    goal_status: z.enum(['completed', 'incomplete']).optional() }),
  z.strictObject({ action: z.literal('list_activities'), include_archived: z.boolean().optional(),
    activity_ids: z.array(activityRootId).min(1).max(64).optional(), include_closeout_check: z.boolean().optional() }),
  z.strictObject({ action: z.literal('manage_activities'), operation: z.enum(['closeout', 'archive_only', 'restore']),
    activity_ids: z.array(activityRootId).min(1).max(64), delegate_complex: z.boolean().optional(),
    guidance: z.string().trim().min(1).max(2000).optional() }),
  z.strictObject({ action: z.literal('coordinate_activities'), mode: z.enum(['consult', 'closeout']),
    targets: z.array(z.strictObject({ activity_id: activityRootId, instruction: z.string().trim().min(1).max(4000) })).min(1).max(24) }),
]);

export type BuddyActivityCommand = z.infer<typeof commands>;
export type BuddyActivityCallback = (context: LiziMcpSessionContext, input: BuddyActivityCommand) => Promise<{
  ok: boolean;
  errorCode?: string;
  message?: string;
  dispatchReceipt?: 'accepted' | 'duplicate';
  activity?: unknown;
  activities?: unknown[];
  orchestration?: unknown;
  closeout?: unknown;
  staged?: boolean;
  blockers?: unknown[];
}>;

export function registerBuddyActivityTool(
  registry: XdtHelperToolRegistry,
  getContext: () => LiziMcpSessionContext,
  execute: BuddyActivityCallback,
): void {
  registry.register({
    name: 'buddy_activity',
    category: 'handoff',
    description: [
      '本机桌面伙伴任务工具。Agent Bot 新任务由主聊直接协调执行会话，activity_id 标识工作记录；执行会话按 read 返回的 orchestration.controls 操作。',
      '派发与续做（dispatch/continue）：传稳定 key、title、message（Agent Bot 可省略 kind；普通伙伴须传 kind=query|project）。已登记项目传 project_path（可选 working_dir）；无项目省略 project_path 且不得传 workbench_url。普通伙伴沿用原会话用 dispatch + previous_activity_id（交接规则见 hand-off 与仅适用普通伙伴的账号「伙伴交接规则」）；Agent Bot 复用执行会话用 read + continue。dispatchReceipt=accepted 表示已受理，duplicate 指向同一活动。',
      '查询与执行回报（read/report/wait_for_workers）：read 查准确 revision 与 executionScope（standalone|registered_project）。执行会话按消息头提示调用 report（phase=working|verifying|retrying|completed|failed，必要时 escalate=true）或 wait_for_workers（登记已派发 Worker 后结束本轮等待宿主接续）；不要另用 send_to_session 发原始报告。',
      '收尾与旧通道控制：inspect_closeout 只读盘点，recycle_temporary 回收登记暂存，commit_closeout 登记经核验结果（闲置复核须传 goal_status=completed|incomplete）；request_control 仅在明确授权收尾/归档/取消整个活动时提交并结束本轮，cancel_execution 仅取消指定执行。旧版协调会话另支持 publish（delivery=current_reply 并入当前最终答复）、post（key+message_kind）、silence（纯受理确认静默）、reply_scope、observe。',
      '跨活动协调（仅限具备权限的会话）：list_activities 查真实 archived/archivedAt 与收尾阻塞，manage_activities 批量 closeout/archive_only/restore（delegate_complex 默认 true），coordinate_activities 定向咨询或收尾；返回 orchestration.status="pending_coordination" 时调用 silence 等待宿主统一汇总。严禁对自身调用或绕过宿主用 send_to_session 联系其他活动。',
    ].join('\n'),
    inputShape: commands.options.reduce<Record<string, z.ZodType>>((shape, variant) => {
      for (const [name, schema] of Object.entries(variant.shape)) {
        if (name !== 'action' && !shape[name]) shape[name] = (schema as z.ZodType).optional();
      }
      return shape;
    }, { message_kind: replyKind.optional(), action: z.enum(['dispatch', 'read', 'continue', 'publish', 'report', 'wait_for_workers', 'cancel_execution', 'post', 'silence', 'observe', 'reply_scope', 'request_control', 'inspect_closeout', 'archive_execution', 'recycle_temporary', 'commit_closeout', 'list_activities', 'manage_activities', 'coordinate_activities']) }),
    async handler(args) {
      const parsed = commands.safeParse(args);
      const control = parsed.success && parsed.data.action === 'request_control' ? parsed.data : undefined;
      const invalidStage = control && ((control.after_delivery && (control.intent !== 'closeout' || control.confirmation_id))
        || (control.retain && (control.intent !== 'closeout' || !control.confirmation_id)));
      const duplicateTargets = parsed.success && parsed.data.action === 'coordinate_activities'
        && new Set(parsed.data.targets.map(target => target.activity_id)).size !== parsed.data.targets.length;
      const result = invalidStage || duplicateTargets
        ? { ok: false, errorCode: 'INVALID_ARGS', message: duplicateTargets ? 'Duplicate activity_id targets are not allowed.' : 'Invalid operation timing or confirmation.' }
        : parsed.success ? await execute(getContext(), parsed.data) : {
        ok: false, errorCode: 'INVALID_ARGS',
        message: parsed.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; '),
      };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(!result.ok ? { isError: true } : {}) };
    },
  });
}

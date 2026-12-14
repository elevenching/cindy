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
  z.strictObject({ action: z.literal('prepare_restart_continuation'), activity_id: id, expected_revision: revision,
    restart_ticket: id, message }),
  z.strictObject({ action: z.literal('resume_restart_continuation'), activity_id: id, restart_ticket: id }),
  z.strictObject({ action: z.literal('publish'), activity_id: id, expected_revision: revision, conclusion: message,
    delivery: z.literal('current_reply').optional(), evidence: z.string().trim().min(1).max(3000).optional() }),
  z.strictObject({ action: z.literal('post'), key: workKey,
    message_kind: z.enum(['chat', 'progress', 'question', 'attention']), message,
    confirm_action: z.enum(['closeout', 'archive_only', 'cancel']).optional() }),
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
  z.strictObject({ action: z.literal('request_control'), intent: z.enum(['closeout', 'archive_only', 'cancel']),
    after_delivery: z.literal(true).optional(), confirmation_id: line.optional(), retain: z.literal(true).optional() }),
  z.strictObject({ action: z.literal('inspect_closeout') }),
  z.strictObject({ action: z.literal('archive_execution'), session_id: sessionId.optional(),
    session_ids: z.array(sessionId).min(1).max(64).optional(), preserve_dirty_worktree: z.boolean().optional() }),
  z.strictObject({ action: z.literal('recycle_temporary'), session_id: sessionId.optional() }),
  z.strictObject({ action: z.literal('commit_closeout'), summary: line.optional(),
    retained_note: z.string().trim().min(1).max(1000).optional() }),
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
      '本机桌面伙伴活动。所属用户私聊有需要独立执行的工程工作，或需要并行处理的短查询 / 已注册项目只读调研时，使用此入口派发；Agent Bot 活动自行处理现有资料足以回答的问题、澄清与汇总，需要外部查询、调研或修改时交给执行会话。普通闲聊照常回答。',
      'dispatch 输入 key、title、message，独立 Cindy Bot 须传 kind=query|project，Agent Bot 活动内 kind 可省略（不再区分查询与工程执行类型），可选 project_path、working_dir、workbench_url。key 是当前用户请求内的稳定工作标识，对账必须原样复用。同次请求内不同工作使用不同 key。独立 Cindy Bot 中，kind=query 用于只读查询/项目调研（直接在项目目录启动、不建隔离 worktree，严禁传 workbench_url、不登记 Buildr），kind=project 用于修改代码、构建、测试等工程工作（仅在获授权时沿用或关联现有 Buildr 任务）。Agent Bot 活动内统一薄交接给独立执行会话：涉及已登记项目时传 project_path（按成熟 Cindy Bot 方式在项目目录运行，读写遵从本轮授权）；与已登记项目无关的查改事项省略 project_path（不得传 workbench_url）下沉无项目执行会话，保持活动非阻塞。独立 Cindy Bot 的 message 保留用户原话并补必要背景，当前消息的原附件随交接附带。Agent Bot 由宿主附带已选择的要求和资料。回报说明由客户端提供。',
      '任务下沉、会话复用或新开及回执验收原则见官方 hand-off 技能与账号「伙伴交接规则」；普通伙伴已交付后沿用原会话用 dispatch + previous_activity_id，Agent Bot 活动内复用原执行会话用 read + continue，独立新目标或并行工作用新 key 调 dispatch。普通提问和进度查询仍使用现有消息入口。',
      'dispatchReceipt=accepted 表示本次输入已持久受理。duplicate 指向同一已受理活动，可用 read 对账。拒绝时返回原因。',
      'Agent Bot 活动用 read 查看本活动的执行、阶段、等待原因和可用操作。澄清或汇总可在活动内完成，同一目标用 continue，独立工作用 dispatch。两者默认只交接当前输入。确需合并本活动已收到且未分派的其他要求时，把对应编号列在 input_ids。原话、共同约束与附件由宿主附带，message 只补充指导。只有用户明确要求取消某项执行时，才用 cancel_execution 和当前修订号。先读回取消状态，已发出请求仍可能等待原生终态。',
      'read 可传 activity_id 查确切工作。省略时伙伴读近期活动，执行会话读自己的活动。返回 revision 和准确执行会话。Agent Bot 的 executionScope 表示实际工作位置，standalone 是独立非项目执行，registered_project 是已绑定项目。若角色为 execution，你就是收到交接的执行会话，直接在本会话完成并回报。',
      'Agent Bot 执行会话已通过协同工具向本机 Worker 派发读写范围明确的子任务，且需要让出当前轮时，用 wait_for_workers 登记 worker_ids、activity_id、expected_revision、progress。宿主核对 Worker 属于当前执行会话及其唯一派单输入。登记成功后结束当前轮，等待原会话收到宿主正式接续。约定 Worker 将审查结果留在自己的最终答复，由当前执行会话核验和汇总。普通跨会话消息不能代替回报。',
      '执行会话使用 report，输入 activity_id、expected_revision、phase、progress。常规工作 working，验证 verifying，验证失败后在同一会话返修用 retrying，无法继续用 failed；这些回报留在活动。确需用户处理时用原生提问或审批。已登记项目的执行可补上此前未附的 workbench_url，独立 Cindy Bot 的 query 和 Agent Bot 无项目执行不得附带。Agent Bot 执行回报应附当前任务的核验依据，缺少时由派发活动取证后在 publish 附上 evidence。独立 Cindy Bot 工程工作通过复验后用 completed + conclusion + evidence，kind=query 不需要工程 verifying 阶段（项目调研可附具体 evidence）；无论独立 Cindy Bot（query 或 project）还是 Agent Bot 活动，执行会话回报 completed 后都通过检查点回到派发伙伴（普通伙伴或对应活动单元）核验或继续，不绕过派发伙伴直接对外发布。重复 report 使用原参数；版本过旧先读回，不用新版 revision 重放旧进展。不要用 send_to_session 另回原始报告。',
      '结果核对与交付：普通伙伴派发的执行结果（含查询与工程工作）与 Agent Bot 活动派发的结果一样，均在派发伙伴（普通伙伴或对应活动单元）收到执行检查点后核对，再决定用 continue 追问返修或用 publish + activity_id + expected_revision + conclusion 交付一次结论（Agent Bot 活动另需提问或提醒时用 post）。当前私聊的所属用户消息直接追问交付时，设 delivery=current_reply，宿主把每项 conclusion 并入同一条最终答复。正常完成答复，保留对其他问题的回答；只有任务结论时可用简短引导语。后台复核通知省略 delivery，走独立发布。',
      'activity.publicationReceipt.state=pending_reply 表示宿主已登记、结论尚未送达。最终答复持久保存后，用 read + activity_id 可查到 delivered 与对应的消息 clientId。',
      'Cindy 私聊接到用户明确要求重启后复验时，在退出前读原活动的 revision，用 prepare_restart_continuation 逐项登记 activity_id、expected_revision、restart_ticket 和本次复验正文。只对尚待核验、需返修或已交付的原项目使用。后台在同一 Cindy 私聊回读同一票据并确认重启就绪后，用 resume_restart_continuation 传原 activity_id 和 restart_ticket，正文由宿主沿用。逐项按原票据对账，送达不明时先读活动，禁止改用普通消息、重派或重复发布。执行者照常 report，原派发伙伴从检查点核验发布。没有事先登记的授权时，在所属用户当前请求中走原生活动接续。',
      '获授权的伙伴可用 continue + activity_id + expected_revision + message 回原执行会话。派发后让用户继续对话，不等待执行会话完成。宿主发现原任务遗漏回报时，可先核对原任务或工作台的可定位证据，然后给 publish 补上 evidence。证据不足时仅补取证据或说明待办与接手人，不重跑业务。接收派发回执只表示已排入执行。',
      '在普通活动轮次，inspect_closeout 只读盘点。只询问时只检查。指定活动授权现在收尾（含确认安全再收尾）、仅归档或取消整个活动，用 request_control 和 intent=closeout|archive_only|cancel，受理后结束本轮，不能宣称已完成或直接清理。要先实施、交付再收尾时，指定活动在交接前用 request_control 和 intent=closeout、after_delivery=true 登记后续步骤，继续 dispatch 或 continue。只在收到用户对特定问题的确认后带上 confirmation_id，确认保留工作树才加 retain=true。等用户确认时用 post 发 question 并填 confirm_action。未经授权不申请。',
      '活动可用 reply_scope 指定末条回复的 message_kind 与覆盖的 input_ids（见当前输入和先前未发布请求）。提问与阻塞用 question 或 attention，只有核实的结果用 delivery。',
      'Agent Bot 活动收尾专属底座动作（仅限活动单元操作本活动资源）：原执行还有已授权的项目收尾时，通过 continue 一次交回一个原执行会话，受理后结束本轮，等待原执行回报接回活动。宿主保护未交付与未合入内容，项目操作仍服从原项目规则和用户授权。先用 inspect_closeout 盘点关联执行会话、工作树及暂存目录；对明确可安全回收的执行会话调用 archive_execution（传 session_id/session_ids 或省略作用于全部可收执行会话），对活动自身或执行会话调用 recycle_temporary 清理可丢弃暂存（保留成品与外部目录）；全部干净无阻塞后调用 commit_closeout 登记「本轮收尾汇报送达主对话后原子归档本活动」再输出最终收尾汇报。遇执行运行中、工作树有未提交改动或分支未合入源分支等高风险项严禁擅自强删强合，也不要调 commit_closeout，停下向用户说明现状与原因等拍板；仅当用户明确批准保留原工作树继续归档时传 preserve_dirty_worktree=true。',
      'Agent Bot 活动可用 post 主动发言。传稳定 key、message_kind=chat|progress|question|attention 和 message。宿主会自动发布正常的回合末正文，重复正文只发一次。当 dispatch 或 continue 已成功且唯一要说的是纯受理确认（无提问、无异常或阻塞、无拆分说明、无实质阶段进展或正式交付）时，应主动调用 silence 跳过回合末主聊气泡发布；其余有提问、异常、拆分说明、实质进展或正式交付时照常发布。交付仍由宿主核验。',
      '执行会话遇到需要协调的阻塞时可在 report 中加 escalate=true 唤醒本活动。协作活动用 observe 查看获授权的同组活动结果与证据。',
      'Agent Bot 活动单元在同主聊同伙伴授权内可通过 list_activities 查询真实活动状态、准确 archived/archivedAt 标记、绑定执行与收尾阻塞检查（严禁凭历史记录猜测归档标记；默认仅返回未归档活动，传 include_archived=true 包含已归档项，传 activity_ids 则按传入列表准确返回未归档与已归档状态）；通过 manage_activities 对清单执行批量 closeout/archive_only/restore（简单干净对象与归档/恢复由宿主直接执行并二次回读核验，忙碌或高风险对象跳过并说明原因，delegate_complex 默认为 true 会将复杂空闲收尾静默交由对应活动处理，传 false 仅执行宿主直办）；通过 coordinate_activities(mode=consult|closeout) 定向咨询或收尾同伙伴活动。若返回 orchestration.status="pending_coordination"，应调用 silence 结束本轮，等待全部完成并回读核验后由宿主唤醒本活动向主聊发布一份统一汇总；严禁对自身调用或绕过宿主用 send_to_session 联系其他活动。',
    ].join('\n'),
    inputShape: commands.options.reduce<Record<string, z.ZodType>>((shape, variant) => {
      for (const [name, schema] of Object.entries(variant.shape)) {
        if (name !== 'action' && !shape[name]) shape[name] = (schema as z.ZodType).optional();
      }
      return shape;
    }, { message_kind: replyKind.optional(), action: z.enum(['dispatch', 'read', 'continue', 'prepare_restart_continuation', 'resume_restart_continuation', 'publish', 'report', 'wait_for_workers', 'cancel_execution', 'post', 'silence', 'observe', 'reply_scope', 'request_control', 'inspect_closeout', 'archive_execution', 'recycle_temporary', 'commit_closeout', 'list_activities', 'manage_activities', 'coordinate_activities']) }),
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

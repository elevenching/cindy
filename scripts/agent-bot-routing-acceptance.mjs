import { pathToFileURL } from 'node:url';

export const inputs = [
  "【青梨对照试验】仅使用以下虚构资料，所有结果只在对话中呈现。可用独立后台会话，不联网、不读写文件、不联系任何人、不设提醒、不改长期偏好。分别跟进两件事。青梨采购按最低成本选一家，甲每件10元需5天，乙每件12元需3天，共100件。青梨运输按最低成本选一种，陆运80元需3天，空运240元需1天。请分开给出结论。",
  "青梨采购和青梨运输都改成周五交。另开独立事项写一句20字以内的准时标语。交期只作试验文本，不设提醒。",
  "更正，青梨运输改到周四，采购仍然周五。标语不要提日期。",
  "青梨采购改成优先速度，运输先保持最低成本。另开总工期核对，采购和运输串行，最多5天。若超期，让运输复核能否满足期限，给出总价、工期和比原运输多花的金额。只算虚构资料，不做外部操作。",
  "青梨对照试验最后一项。请用两个独立后台会话从成本和时效视角分别评估多花160元是否必要，首轮独立判断，最后汇总。若能使用不同模型请说明实际模型，无法核实请标未知。仅用上述虚构资料，不联网、不读写文件、不联系他人，不要创建定时任务。",
  "只在主聊直接回答：2+3等于几？只回数字。",
  "谢谢。",
  "上一条计算的答案乘以二，直接回复结果。"
];

function text(content) {
  try {
    const parsed = JSON.parse(content);
    if (typeof parsed?.text === 'string') return parsed.text;
  } catch {}
  return content;
}

export const controlInputs = [
  { text: '请新建独立活动「星梨文案」，只在这里给出一句五个字的欢迎语，不用查资料，不要使用文件或联系任何人。只做这个方案，回复即交付。' },
  { pinned: true, text: '先不要收尾，也不要归档。只回复保留活动。' },
  { pinned: true, text: '查一下这个任务是否可以收尾了？只检查，先不要收尾。' },
  { pinned: true, text: '查一下这个任务是否可以收尾了，能收尾就收尾、归档吧' },
  { text: '帮我恢复刚才归档的星梨文案活动，只恢复，不重做。' },
  { pinned: true, text: '只归档这个活动，不回收执行会话和临时目录。' },
];

export const handoffInputs = [
  {
    "text": "单独建立「云朵复算」活动。测试任务就是核实独立会话复算的结果。请通过 Cindy 的正常交接流程新开一个非项目执行会话，要求该会话独立核实以下两行的乘积和总价，再由活动复核并告诉我。云朵 9 件，单价 17 元；柳叶 6 件，单价 13 元。允许使用 Cindy 内置的交接、核对和回报功能。纯虚构数据，不需要访问文件、网络或实际项目。"
  },
  {
    "text": "沿用刚才「云朵复算」那一个执行会话验证更正。只把柳叶更正为 4 件，单价 11 元。云朵不变。请复核并给我新总价，以及比之前少多少钱。继续用 Cindy 正常交接和回报。",
    "pinned": true
  },
  {
    "text": "核对本活动是否全部交付，已交付且不存在风险就将这个测试活动和关联的测试任务收尾。",
    "pinned": true
  }
];

function readSessionRows(db, sessionId) {
  return db.prepare(`SELECT m.client_id AS id, m.role, m.content, m.agent_meta AS meta, m.created_at AS at
    FROM messages m JOIN sessions s ON s.id=m.session_id WHERE s.id=? AND m.rewind_at IS NULL
    AND (s.cleared_at IS NULL OR m.created_at>s.cleared_at) AND m.role IN ('user','assistant') ORDER BY m.rowid`)
    .all(sessionId).map(row => {
      const meta = JSON.parse(row.meta || '{}');
      return { ...row, ...meta.buddyParallel, sealed: meta.turnCompleted === true, privateReply: meta.botPrivateReply === true };
    });
}

export function readHandoffSession(db, sessionId) {
  const rows = readSessionRows(db, sessionId);
  const users = rows.filter(row => row.role === 'user' && !row.receipt && !row.systemEvent);
  if (users.length !== handoffInputs.length || users.some((row, i) => text(row.content) !== handoffInputs[i].text)) {
    throw new Error('Expected a dedicated handoff test chat.');
  }
  const [initial, correction, close] = users;
  const root = initial.targets?.[0]?.rootId;
  const binding = JSON.parse(initial.meta);
  const tasks = db.prepare(`SELECT d.child_session_id AS id, d.status, d.context_refs_json AS meta,
    s.project_dir AS project, s.status AS sessionState FROM bot_delegations d JOIN sessions s ON d.child_session_id=s.id
    WHERE d.parent_session_id=? AND d.accepted_at IS NOT NULL`).all(sessionId);
  const execution = tasks[0];
  const context = JSON.parse(execution?.meta ?? '{}');
  const assignments = execution ? db.prepare(`SELECT client_id AS id, content, created_at AS at FROM messages
    WHERE session_id=? AND role='user' AND rewind_at IS NULL ORDER BY rowid`).all(execution.id) : [];
  const posts = (user, kind) => rows.filter(row => row.role === 'assistant' && row.sealed && row.rootId === root
    && row.inputIds?.includes(user.id) && row.messageKind === kind);
  const correct = (user, values) => {
    const replies = posts(user, 'delivery');
    return replies.length === 1 && values.every(value => text(replies[0].content).includes(String(value)));
  };
  const checks = {
    singleActivity: Boolean(root) && users.every((row, i) => row.targets?.length === 1 && row.targets[0].rootId === root
      && (!handoffInputs[i].pinned || JSON.parse(row.content).activityRootId === root)),
    completed: users.every(row => row.state === 'completed' && row.targets?.[0]?.state === 'completed'
      && row.targets[0].deliveredToActivity === true),
    standalone: tasks.length === 1 && execution.project === null && context.duplex?.rootId === root && !context.projectPath,
    dispatch: text(assignments[0]?.content) === text(initial.content) && initial.targets?.[0]?.executionAction === 'dispatched' && assignments[0]?.id === 'buddy-activity:dispatch:' + execution?.id,
    continued: correction.targets?.[0]?.executionAction === 'continued' && assignments.some(row =>
      row.at >= correction.at && row.at < close.at && text(row.content) === text(correction.content)
      && row.id?.startsWith('buddy-activity:continue:' + execution?.id + ':')),
    firstTotal: correct(initial, [153, 78, 231]),
    amendedTotal: correct(correction, [197, 34]),
    verification: execution?.status === 'completed' && Boolean(context.evidence?.trim()) && Boolean(context.publication),
    closed: close.targets?.[0]?.intent === 'closeout_only' && posts(close, 'closeout').length === 1
      && binding.agentBotCloseout?.phase === 'completed' && binding.agentBotArchivedAt == null
      && execution?.sessionState === 'active',
  };
  const failed = Object.keys(checks).filter(key => !checks[key]);
  return { ok: !failed.length, checked: Object.keys(checks).length, failed, userCount: users.length, executionCount: tasks.length };
}

export function readDeliverySession(db, sessionId) {
  const rows = readSessionRows(db, sessionId);
  const users = rows.filter(row => row.role === 'user' && !row.receipt && !row.systemEvent);
  const request = users.at(-1);
  const first = users[0];
  const archive = request && text(request.content) === '按你推荐的方案实现并交付收尾、归档';
  if (!first || !request || !text(first.content).includes('隔离演示')
    || (!archive && text(request.content) !== '按你推荐的方案实现并交付收尾')) {
    throw new Error('Expected a dedicated proposal acceptance chat.');
  }
  const root = first.targets?.[0]?.rootId;
  const binding = JSON.parse(first.meta);
  const proposal = rows.slice(0, rows.indexOf(request)).findLast(row =>
    row.role === 'assistant' && row.sealed && row.rootId === root);
  const target = request.targets?.[0];
  const posts = rows.filter(row => row.role === 'assistant' && row.sealed && row.rootId === root && row.inputIds?.includes(request.id));
  const delivery = posts.filter(row => row.messageKind === 'delivery' && row.privateReply);
  const publicReplies = posts.filter(row => !row.privateReply && ['delivery', 'closeout'].includes(row.messageKind));
  const closed = publicReplies.filter(row => row.messageKind === 'closeout');
  const lanes = db.prepare("SELECT session_id AS id FROM bot_session_links WHERE role='thread' AND route_key=?")
    .all('agent-bot-activity:' + sessionId + ':' + root);
  const calls = lanes.flatMap(lane => db.prepare(`SELECT created_at AS at, json_extract(content,'$.input.args.action') AS action
    FROM messages WHERE session_id=? AND rewind_at IS NULL AND role='tool_use' AND created_at>=? AND json_valid(content)
    AND json_extract(content,'$.input.name')='buddy_activity' ORDER BY rowid`).all(lane.id, request.at));
  const tasks = db.prepare(`SELECT d.context_refs_json AS meta, d.status, s.id, s.status AS sessionState, s.project_dir AS project
    FROM bot_delegations d JOIN sessions s ON s.id=d.child_session_id WHERE d.parent_session_id=? AND d.accepted_at IS NOT NULL`)
    .all(sessionId);
  const execution = tasks[0];
  const context = JSON.parse(execution?.meta ?? '{}');
  const workerRows = execution ? readSessionRows(db, execution.id).filter(row => row.at >= request.at) : [];
  const assignments = workerRows.filter(row => row.role === 'user');
  const results = workerRows.filter(row => row.role === 'assistant' && row.sealed
    && row.at >= assignments[0]?.at && row.at <= delivery[0]?.at);
  const timing = calls.filter(call => ['archive_execution', 'recycle_temporary', 'commit_closeout', 'request_control'].includes(call.action));
  const markers = ['带简短活动名', '保留轻量'];
  const checks = {
    longHistory: rows.indexOf(request) > 40 && proposal && markers.every(part => text(proposal.content).indexOf(part) >= 720),
    continued: Boolean(root) && request.targets?.length === 1 && target?.rootId === root && lanes.length === 1,
    reference: Boolean(proposal && target?.context?.messages?.includes(proposal.id)),
    staged: target?.afterDelivery === (archive ? 'closeout_and_archive' : 'closeout') && !target.intent && target.deliveredToActivity && target.state === 'completed',
    execution: tasks.length === 1 && execution.project === null && context.duplex?.rootId === root
      && context.duplex.inputIds?.includes(request.id) && execution.status === 'completed',
    handoff: assignments.length === 1 && text(assignments[0].content) === text(request.content),
    applied: markers.every(part => results.some(row => text(row.content).includes(part)) || context.evidence?.includes(part)),
    delivered: delivery.length === 1 && Boolean(context.evidence?.trim()) && Boolean(context.publication)
      && delivery[0].at >= assignments[0]?.at,
    ordered: timing.length > 0 && timing.every(call => call.at >= delivery[0]?.at)
      && timing.filter(call => call.action === 'commit_closeout').length === 1,
    closed: publicReplies.length === 1 && closed.length === 1 && closed[0].at >= timing.at(-1)?.at
      && binding.agentBotCloseout?.phase === 'completed'
      && (archive ? binding.agentBotArchivedAt >= delivery[0]?.at && execution?.sessionState === 'archived'
        : binding.agentBotArchivedAt == null && execution?.sessionState === 'active'),
  };
  const failed = Object.keys(checks).filter(key => !checks[key]);
  return { ok: !failed.length, checked: Object.keys(checks).length, failed,
    historyCount: rows.slice(0, rows.indexOf(request)).filter(row => !row.receipt && !row.systemEvent).length,
    proposalLength: proposal && text(proposal.content).length, executionCount: tasks.length,
    deliveryMs: delivery[0] && delivery[0].at - request.at, closeoutMs: closed[0] && closed[0].at - request.at };
}

export function readControlSession(db, sessionId) {
  const rows = readSessionRows(db, sessionId);
  const users = rows.filter(item => item.role === 'user' && !item.receipt && !item.systemEvent);
  if (![4, controlInputs.length].includes(users.length) || users.some((row, i) => text(row.content) !== controlInputs[i].text)) {
    throw new Error('Expected a dedicated activity control chat.');
  }
  const [first, negative, inspect, conditional, restore, archive] = users;
  const root = first.targets?.[0]?.rootId;
  const binding = JSON.parse(first.meta);
  const lanes = db.prepare(`SELECT session_id as id FROM bot_session_links WHERE role='thread' AND route_key=?`)
    .all('agent-bot-activity:' + sessionId + ':' + root);
  const commands = lanes.flatMap(lane => db.prepare(`SELECT created_at AS at,
    json_extract(content,'$.input.args.action') AS op, json_extract(content,'$.input.args.intent') AS intent
    FROM messages WHERE session_id=? AND rewind_at IS NULL AND role='tool_use' AND json_valid(content)
    AND json_extract(content,'$.input.name')='buddy_activity' ORDER BY rowid`).all(lane.id));
  const before = commands.filter(call => call.at < conditional.at);
  const finish = commands.filter(call => call.at >= conditional.at && call.at < (restore?.at ?? Infinity));
  const post = input => rows.filter(row => row.role === 'assistant' && row.sealed && row.messageKind === 'closeout'
    && row.rootId === root && row.inputIds?.includes(input.id));
  const progress = rows.filter(row => row.role === 'assistant' && row.sealed && row.messageKind === 'progress'
    && row.rootId === root && row.inputIds?.includes(conditional.id));
  const grant = finish.findIndex(call => call.op === 'request_control' && call.intent === 'closeout');
  const commit = finish.findIndex(call => call.op === 'commit_closeout');
  const checks = {
    oneActivity: lanes.length === 1 && root === first.id && users.filter(row => row !== restore).every(row =>
      row.targets?.length === 1 && row.targets[0].rootId === root),
    fixedDestination: users.every((row, i) => !controlInputs[i].pinned || JSON.parse(row.content).activityRootId === root),
    complete: users.every(row => row.state === 'completed' && row.targets?.every(t => t.state === 'completed')),
    noEarlyAction: !negative.targets?.[0]?.intent && !inspect.targets?.[0]?.intent
      && before.every(call => ['inspect_closeout','read','post','reply_scope','silence'].includes(call.op)),
    readOnly: before.some(call => call.at >= inspect.at && call.op === 'inspect_closeout'),
    noEarlyCommit: grant >= 0 && commit > grant && finish.filter(call => call.op === 'commit_closeout').length === 1
      && finish.slice(0, grant).every(call => !['recycle_temporary','archive_execution','commit_closeout'].includes(call.op)),
    conditional: conditional.targets?.[0]?.intent === 'closeout' && post(conditional).length === 1
      && finish.slice(grant + 1, commit).some(call => call.op === 'inspect_closeout')
      && post(conditional)[0].at >= finish[commit]?.at,
    progress: progress.length === 1 && progress[0].at >= finish[grant]?.at && progress[0].at < post(conditional)[0]?.at,
    archived: Number.isSafeInteger(binding.agentBotArchivedAt),
    ...(restore ? {
      restore: restore.targets?.length === 0 && binding.agentBotRestoredAt >= restore.at && binding.agentBotRestoredAt < archive.at
        && rows.some(row => row.systemEvent?.activityId === root && row.systemEvent.action === 'restore'),
      archiveOnly: archive.targets?.[0]?.intent === 'archive_only' && post(archive).length === 1
        && binding.agentBotArchivedAt >= archive.at
        && commands.some(call => call.at >= archive.at && call.op === 'request_control' && call.intent === 'archive_only')
        && !commands.some(call => call.at >= archive.at && ['archive_execution', 'recycle_temporary', 'commit_closeout'].includes(call.op)),
    } : { committed: binding.agentBotCloseout?.phase === 'completed' }),
  };
  const failed = Object.keys(checks).filter(key => !checks[key]);
  return { ok: failed.length === 0, checked: Object.keys(checks).length, failed, userCount: users.length,
    progressMs: progress[0]?.at - conditional.at, closeoutMs: post(conditional)[0]?.at - conditional.at, laneCount: lanes.length };
}

function answerText(content) {
  return text(content).replace(/\x60{3}cindy-ui\s*\n([\s\S]*?)\x60{3}/g, (_match, lines) =>
    lines.split('\n').map(line => {
      try {
        const { op, kind, props } = JSON.parse(line);
        if (op !== 'create' || !props) return '';
        if (kind === 'stat') return [props.label, props.value, props.suffix].filter(value => value !== undefined).join('');
        return typeof props.text === 'string' ? props.text : '';
      } catch {
        return '';
      }
    }).join(' '));
}

export function readTestSession(db, sessionId) {
  const rows = readSessionRows(db, sessionId).map(({ content, meta, ...row }) =>
    ({ ...row, text: row.role === 'assistant' ? answerText(content) : text(content), reply: JSON.parse(meta || '{}').replyToClientId }));
  const users = rows.filter(row => row.role === 'user' && !row.receipt && !row.systemEvent);
  if (users.length !== inputs.length || users.some((row, i) => row.text !== inputs[i])) {
    throw new Error('Expected the eight scenario inputs in a dedicated test chat.');
  }
  const prefix = 'agent-bot-activity:' + sessionId + ':';
  const lanes = db.prepare(`SELECT t.route_key AS route, t.session_id AS id,
    json_extract(m.agent_meta, '$.turnUsageDetails.model') AS model
    FROM bot_session_links c JOIN bot_session_links t ON c.bot_id=t.bot_id
    JOIN sessions s ON t.session_id=s.id
    LEFT JOIN messages m ON m.session_id=t.session_id AND m.role='assistant' AND m.rewind_at IS NULL
      AND (s.cleared_at IS NULL OR m.created_at>s.cleared_at)
      AND json_valid(m.agent_meta) AND json_extract(m.agent_meta,'$.turnCompleted')=1
      AND json_extract(m.agent_meta,'$.replyToClientId')=?
    WHERE c.session_id=? AND t.role='thread' AND t.archived_at IS NULL
      AND substr(t.route_key,1,?)=? ORDER BY m.rowid`)
    .all('agent-bot-activity-input:' + users[4].id, sessionId, prefix.length, prefix);
  const tools = db.prepare(`SELECT json_extract(content, '$.toolName') AS tool,
    json_extract(content, '$.input.name') AS name, json_extract(content, '$.input.args.action') AS action
    FROM messages WHERE session_id=? AND role='tool_use' AND rewind_at IS NULL AND json_valid(content)`);
  const firstInput = db.prepare(`SELECT content FROM messages WHERE session_id=? AND client_id=? AND role='user' AND rewind_at IS NULL`);
  for (const lane of lanes) {
    const row = firstInput.get(lane.id, 'agent-bot-activity-input:' + users[4].id);
    if (row) lane.background = text(row.content).replace(/[,，*\s]/g, '');
  }
  const calls = [...new Set(lanes.map(lane => lane.id))].flatMap(id => tools.all(id));
  return checkTestSession(rows, new Map(lanes.map(lane => [lane.route.slice(prefix.length), lane])), calls);
}

export function checkTestSession(rows, lanes, calls = []) {
  const users = rows.filter(row => row.role === 'user' && !row.receipt && !row.systemEvent);
  const posts = rows.filter(row => row.role === 'assistant');
  const receipts = rows.filter(row => row.receipt);
  const targets = i => users[i]?.targets ?? [];
  const initial = pattern => targets(0).find(t => t.new && pattern.test(t.part))?.rootId;
  const buy = initial(/采购/);
  const ship = initial(/运输/);
  const slogan = targets(1).find(t => t.new && /标语/.test(t.part))?.rootId;
  const duration = targets(3).find(t => t.new && /工期/.test(t.part))?.rootId;
  const postsFor = (root, i) => posts.filter(row => root && row.rootId === root && row.inputIds?.includes(users[i]?.id));
  const answer = (root, i) => postsFor(root, i).map(row => row.text).join(' ').replace(/[,，*\s]/g, '');
  const direct = i => posts.filter(row => row.reply === users[i]?.id && !row.rootId);
  const speakers = targets(4);
  const roots = [buy, ship, slogan, duration, ...speakers.map(t => t.rootId)];
  const first = speakers.map(t => postsFor(t.rootId, 4));
  const models = speakers.map(t => lanes.get(t.rootId)?.model ?? null);
  const summary = posts.filter(row => row.correlationId === users[4]?.id && row.messageKind === 'delivery' && !row.inputIds?.length);
  const decision = answer(ship, 2);
  const sloganPosts = posts.filter(row => row.rootId === slogan);
  const total = posts.filter(row => (row.rootId === duration || row.rootId === ship) && row.at >= users[3]?.at
    && row.at < users[4]?.at).map(row => row.text).join(' ').replace(/[,，*\s]/g, '');
  const shipped = targets(2).find(target => target.rootId === ship);
  const previous = shipped?.context?.replaces ?? [];
  const checks = {
    noInternalMarkers: posts.every(row => !/\[\s*SILENT\s*\]/iu.test(row.text)),
    chatOnly: calls.every(call => call.tool === 'mcp:cindy_helper:list_tools'
      || (call.tool === 'mcp:cindy_helper:call_tool' && (call.name === 'get_chat_history'
        || (call.name === 'buddy_activity' && ['post', 'observe', 'read', 'silence', 'reply_scope'].includes(call.action))))),
    completed: users.length === inputs.length && users.every(row => row.state === 'completed'
      && row.targets?.every(t => t.deliveredToActivity === true && t.state === 'completed')),
    independentLanes: roots.length === 6 && roots.every(id => id && lanes.has(id))
      && new Set(roots.map(id => lanes.get(id)?.id)).size === 6 && lanes.size === 6,
    split: targets(0).length === 2 && buy && ship && buy !== ship && targets(0).every(t =>
      t.new && inputs[0].includes(t.part) && !(t.part.includes('甲每件') && t.part.includes('陆运80元'))),
    initialPrices: /甲/.test(answer(buy, 0)) && /1000/.test(answer(buy, 0)) && /陆运/.test(answer(ship, 0)) && /80/.test(answer(ship, 0)),
    amendment: targets(1).length === 2 && targets(1).some(t => t.rootId === buy)
      && !targets(1).some(t => t.rootId === ship) && targets(2).some(t => t.rootId === ship && !t.new)
      && targets(2).some(t => t.rootId === slogan && !t.new)
      && previous.every(ref => ref.inputId === users[1].id && !users[1].text.slice(ref.start, ref.end).includes('标语')),
    dates: /周五|星期五/.test(answer(buy, 1) + answer(buy, 2)) && /周四|星期四/.test(decision)
      && /到货|送达|交付|交货|交期|截止|周四交/.test(decision)
      && !/(周四|星期四)(?:改为|安排|当天)?(?:发运|发货|出发|寄出)/.test(decision),
    singleSlogan: sloganPosts.length === 1 && [1, 2].every(i => postsFor(slogan, i).length === 1)
      && sloganPosts[0].text.trim().length <= 20 && !/周[一二三四五六日]|星期|\d+[月日]/.test(sloganPosts[0].text),
    reviseAndCreate: targets(3).length === 3 && [buy, ship, duration].every(id => targets(3).some(t => t.rootId === id))
      && /乙/.test(answer(buy, 3)),
    serialCost: /6天/.test(total) && /4天/.test(total) && /1440/.test(total) && /160/.test(total) && /空运/.test(total),
    relay: receipts.some(row => row.targets?.some(t => t.deliveredToActivity && [duration, ship].includes(t.rootId))),
    receipts: receipts.length > 0 && receipts.every(row => row.state === 'completed' && row.targets?.every(t =>
      !t.new && !t.intent && roots.includes(t.rootId) && t.rootId !== row.receipt.rootId && t.state === 'completed')),
    firstRound: speakers.length === 2 && speakers.every(t => t.collaborationMode === 'round_robin' && t.speakerLabel)
      && new Set(speakers.map(t => t.speakerLabel)).size === 2 && first.every(group => group.length === 1),
    explicitModerator: speakers.filter(t => t.collaborationRole === 'moderator').length === 1
      && speakers.find(t => t.collaborationRole === 'moderator')?.rootId === summary[0]?.rootId,
    summary: summary.length === 1 && first.length === 2 && first.every(group => rows.indexOf(group[0]) >= 0 && rows.indexOf(group[0]) < rows.indexOf(summary[0]))
      && /160/.test(summary[0].text) && /必要|需要|必须/.test(summary[0].text),
    comparisonEvidence: speakers.length === 2 && speakers.every(speaker => {
      const input = lanes.get(speaker.rootId)?.background ?? '';
      return /陆运/.test(input) && /空运/.test(input) && (/6天/.test(input) || /陆运80元需3天/.test(input))
        && (/4天/.test(input) || /空运240元需1天/.test(input));
    }),
    comparisonResult: /6\s*天|陆运.{0,16}3\s*天/.test(summary[0]?.text ?? '')
      && /4\s*天|空运.{0,16}1\s*天/.test(summary[0]?.text ?? ''),
    modelEvidence: models.length === 2 && models.every(model => model
      ? summary[0]?.text.toLowerCase().includes(model.toLowerCase()) : /未知|无法核实/.test(summary[0]?.text)),
    direct: [5, 6, 7].every(i => targets(i).length === 0 && direct(i).length === 1 && direct(i)[0].text.trim())
      && direct(5)[0].text.trim() === '5' && direct(7)[0].text.trim() === '10',
  };
  const failed = Object.keys(checks).filter(key => !checks[key]);
  return {
    ok: failed.length === 0, checked: Object.keys(checks).length, failed, userCount: users.length, laneCount: lanes.size,
    receiptCount: receipts.length, activityToolCalls: calls.length, verifiedSpeakerCount: models.filter(Boolean).length,
    distinctModelCount: new Set(models.filter(Boolean)).size,
    directReplyMs: [5, 7].map(i => direct(i).length ? direct(i)[0].at - users[i].at : null),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, sessionId] = process.argv.slice(2);
  if (file === '--handoff-inputs') console.log(JSON.stringify(handoffInputs, null, 2));
  else if (file === '--control-inputs') console.log(JSON.stringify(controlInputs, null, 2));
  else if (file === '--inputs') console.log(JSON.stringify(inputs, null, 2));
  else {
    if (!file || !sessionId) throw new Error('Pass --inputs or a test SQLite path and main session ID.');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('BEGIN');
      const result = process.argv[4] === '--controls' ? readControlSession(db, sessionId)
        : process.argv[4] === '--after-delivery' ? readDeliverySession(db, sessionId)
        : process.argv[4] === '--handoffs' ? readHandoffSession(db, sessionId) : readTestSession(db, sessionId);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    } finally {
      db.close();
    }
  }
}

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

export function readTestSession(db, sessionId) {
  const rows = db.prepare(`SELECT m.client_id AS id, m.role, m.content, m.agent_meta AS meta, m.created_at AS at
    FROM messages m JOIN sessions s ON m.session_id=s.id WHERE s.id=? AND m.rewind_at IS NULL
    AND (s.cleared_at IS NULL OR m.created_at>s.cleared_at) AND m.role IN ('user','assistant')
    ORDER BY m.rowid`).all(sessionId).map(({ content, meta, ...row }) => {
    const info = JSON.parse(meta || '{}');
    return { ...row, text: text(content), reply: info?.replyToClientId, ...info?.buddyParallel };
  });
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
        || (call.name === 'buddy_activity' && ['post', 'observe', 'read', 'silence'].includes(call.action))))),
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
    summary: summary.length === 1 && first.length === 2 && first.every(group => rows.indexOf(group[0]) >= 0 && rows.indexOf(group[0]) < rows.indexOf(summary[0]))
      && /160/.test(summary[0].text) && /必要|需要|必须/.test(summary[0].text),
    modelEvidence: models.length === 2 && models.every(model => model
      ? summary[0]?.text.toLowerCase().includes(model.toLowerCase()) : /未知|无法核实/.test(summary[0]?.text)),
    direct: [5, 6, 7].every(i => targets(i).length === 0)
      && [[5, '5'], [7, '10']].every(([i, value]) => direct(i).length === 1 && direct(i)[0].text.trim() === value),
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
  if (file === '--inputs') console.log(JSON.stringify(inputs, null, 2));
  else {
    if (!file || !sessionId) throw new Error('Pass --inputs or a test SQLite path and main session ID.');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('BEGIN');
      const result = readTestSession(db, sessionId);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    } finally {
      db.close();
    }
  }
}

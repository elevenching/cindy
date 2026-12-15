import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { controlInputs, handoffInputs, inputs, readControlSession, readDeliverySession, readHandoffSession, readTestSession } from '../agent-bot-routing-acceptance.mjs';

function fixture(changes = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions(id TEXT, cleared_at INTEGER);
    CREATE TABLE bot_session_links(bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER, session_id TEXT);
    CREATE TABLE messages(client_id TEXT, session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
    INSERT INTO sessions VALUES ('test', NULL);
    INSERT INTO bot_session_links VALUES ('fixture','canonical',NULL,NULL,'test');`);
  let counter = 0;
  const add = (id, role, content, meta, session = 'test') =>
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,NULL)').run(id, session, role, content, JSON.stringify(meta), ++counter);
  const target = (rootId, part, extra = {}) => ({ rootId, part, deliveredToActivity: true, state: 'completed', ...extra });
  const user = (i, targets) => add('u' + i, 'user', JSON.stringify({ text: inputs[i] }), {
    buddyParallel: { rootId: 'u' + i, state: 'completed', targets },
  });
  const post = (rootId, inputIds, text, extra = {}) => add('p' + counter, 'assistant', text, {
    buddyParallel: { rootId, inputIds, messageKind: 'delivery', ...extra },
  });
  const direct = (i, result) => {
    user(i, []);
    add('a' + i, 'assistant', result, { replyToClientId: 'u' + i });
  };
  const speakers = ['cost', 'speed'];
  for (const id of ['buy', 'ship', 'slogan', 'duration', ...speakers]) {
    db.prepare('INSERT INTO sessions VALUES (?, NULL)').run(id);
    db.prepare("INSERT INTO bot_session_links VALUES ('fixture','thread',?,NULL,?)").run('agent-bot-activity:test:' + id, id);
  }
  user(0, [target('buy', '青梨采购按最低成本选一家', { new: {} }), target('ship', '青梨运输按最低成本选一种', { new: {} })]);
  post('buy', ['u0'], '甲，1,000元');
  post('ship', ['u0'], '陆运80元');
  user(1, [target('buy'), target('slogan', '写一句20字以内的准时标语', { new: {} })]);
  user(2, [target('ship'), target('slogan')]);
  post('buy', ['u1'], '周五交付');
  post('ship', ['u2'], changes.deadline ?? '周四交付');
  post('slogan', ['u1', 'u2'], '准时赴约。');
  if (changes.repeat) post('slogan', ['u2'], '不迟到。');
  user(3, [target('buy'), target('ship'), target('duration', '核对总工期', { new: {} })]);
  post('buy', ['u3'], '选乙');
  post('duration', ['u3'], '6天超期');
  post('ship', ['u3'], changes.price ?? '空运4天，合计1440元，增160元');
  add('receipt', 'user', '{}', { buddyParallel: { receipt: { rootId: 'duration' }, state: 'completed',
    targets: [target(changes.self ? 'duration' : 'ship')] } });
  user(4, speakers.map(id => target(id, inputs[4], { new: {}, collaborationMode: 'round_robin', speakerLabel: id,
    collaborationRole: id === 'cost' ? 'moderator' : 'participant' })));
  for (const id of speakers) {
    post(id, ['u4'], '判断', { correlationId: 'u4', messageKind: 'chat' });
    add('agent-bot-activity-input:u4', 'user', changes.background ?? '陆运80元需3天，空运240元需1天', {}, id);
    add(id, 'assistant', 'private text', { replyToClientId: 'agent-bot-activity-input:u4',
      turnCompleted: true, turnUsageDetails: { model: 'model-' + id } }, id);
  }
  post('cost', [], (changes.comparison ?? '160元必要。陆运6天，空运4天共1440元。') + (changes.models ?? 'model-cost 与 model-speed'), { correlationId: 'u4' });
  direct(5, '5');
  if (changes.silent) user(6, []);
  else direct(6, '不客气。');
  if (changes.bypass) {
    post('ship', [], '我会检查。[SILENT]');
    add('outside', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy_helper:call_tool', input: { name: 'send_to_session' } }), {}, 'ship');
  }
  direct(7, '10');
  return db;
}

test('rejects a user message marked complete with no reply or activity', () => {
  const db = fixture({ silent: true });
  try {
    assert.deepEqual(readTestSession(db, 'test').failed, ['direct']);
  } finally {
    db.close();
  }
});

test('checks eight actual test inputs, per-goal deliveries, a sealed model pair and direct replies', () => {
  const db = fixture();
  try {
    const report = readTestSession(db, 'test');
    assert.deepEqual(report.failed, []);
    assert.equal(report.distinctModelCount, 2);
    assert.equal(report.ok, true);
    assert.equal(JSON.stringify(report).includes('private text'), false);
    assert.throws(() => readTestSession(db, 'other'), /dedicated/);
  } finally {
    db.close();
  }
});

test('reads a duration from a visible stat with a separate suffix and ignores numbers in hidden card IDs', () => {
  for (const suffix of [' 天', ' 元']) {
    const card = JSON.stringify({ version: 1, seq: 1, op: 'create', id: '4天', kind: 'stat',
      props: { label: '串行总工期', value: '4', suffix } });
    const db = fixture({ price: '空运共1440元，增加160元。\n```cindy-ui\n' + card + '\n```' });
    try {
      assert.deepEqual(readTestSession(db, 'test').failed, suffix === ' 天' ? [] : ['serialCost']);
    } finally {
      db.close();
    }
  }
});

test('fails when the comparison loses an original condition even if the earlier calculation is correct', () => {
  const db = fixture({ background: '空运4天。', comparison: '陆运时长未知，不确定是否需要多花160元。' });
  try {
    assert.deepEqual(readTestSession(db, 'test').failed, ['comparisonEvidence', 'comparisonResult']);
  } finally {
    db.close();
  }
});

test('requires the accepted long proposal, current delivery and evidence before any cleanup', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE sessions(id TEXT, cleared_at INTEGER, status TEXT, project_dir TEXT);
      CREATE TABLE messages(client_id TEXT, session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
      CREATE TABLE bot_session_links(role TEXT, route_key TEXT, session_id TEXT);
      CREATE TABLE bot_delegations(child_session_id TEXT, parent_session_id TEXT, status TEXT, context_refs_json TEXT, accepted_at INTEGER);
      INSERT INTO sessions VALUES ('test',NULL,'active',NULL),('lane',NULL,'active',NULL),('worker',NULL,'active',NULL);
      INSERT INTO bot_session_links VALUES ('thread','agent-bot-activity:test:root','lane');
      INSERT INTO bot_delegations VALUES ('worker','test','completed','{"duplex":{"rootId":"root","inputIds":["accept"]},"evidence":"ok","publication":{"text":"verified"}}',60);`);
    const add = (id, role, body, at, meta, sid = 'test') =>
      db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,NULL)').run(id, sid, role, JSON.stringify(body), JSON.stringify(meta), at);
    const proposal = '背景'.repeat(400) + '带简短活动名，保留轻量状态';
    const text = '按你推荐的方案实现并交付收尾';
    const post = messageKind => ({ turnCompleted: true, buddyParallel: { rootId: 'root', inputIds: ['accept'], messageKind } });
    add('root', 'user', { text: '隔离演示' }, 1, { buddyParallel: { targets: [{ rootId: 'root' }] },
      agentBotCloseout: { phase: 'completed' } });
    for (let i = 0; i < 42; i++) add('earlier' + i, 'assistant', { text: 'ok' }, i + 2, { turnCompleted: true });
    add('proposal', 'assistant', { text: proposal }, 50, { turnCompleted: true, buddyParallel: { rootId: 'root' } });
    add('accept', 'user', { text }, 51, { buddyParallel: { targets: [{ rootId: 'root', afterDelivery: 'closeout',
      state: 'completed', deliveredToActivity: true, context: { messages: ['proposal'] } }] } });
    add('work', 'user', { text }, 60, {}, 'worker');
    add('result', 'assistant', { text: '已实现带简短活动名，保留轻量状态' }, 65, { turnCompleted: true }, 'worker');
    add('delivery', 'assistant', { text: 'done' }, 70, { ...post('delivery'), botPrivateReply: true });
    add('commit', 'tool_use', { input: { name: 'buddy_activity', args: { action: 'commit_closeout' } } }, 80, {}, 'lane');
    add('final', 'assistant', { text: 'closed' }, 90, post('closeout'));
    assert.equal(readDeliverySession(db, 'test').ok, true);
    add('duplicate', 'assistant', { text: 'duplicate' }, 92, post('delivery'));
    assert.deepEqual(readDeliverySession(db, 'test').failed, ['closed']);
    db.exec("UPDATE messages SET rewind_at=100 WHERE client_id='duplicate'");
    db.exec("UPDATE sessions SET status='archived' WHERE id IN ('lane','worker')");
    db.exec("UPDATE messages SET agent_meta=json_set(agent_meta, '$.agentBotArchivedAt', 99) WHERE client_id='root'");
    assert.deepEqual(readDeliverySession(db, 'test').failed, ['closed']);
    db.prepare("UPDATE messages SET content=?, agent_meta=json_set(agent_meta,'$.buddyParallel.targets[0].afterDelivery','closeout_and_archive') WHERE client_id='accept'")
      .run(JSON.stringify({ text: text + '、归档' }));
    db.prepare("UPDATE messages SET content=? WHERE client_id='work'").run(JSON.stringify({ text: text + '、归档' }));
    assert.equal(readDeliverySession(db, 'test').ok, true);
    db.prepare("UPDATE messages SET content=?, agent_meta=json_set(agent_meta,'$.buddyParallel.targets[0].afterDelivery','closeout') WHERE client_id='accept'")
      .run(JSON.stringify({ text }));
    db.exec("UPDATE messages SET agent_meta=json_remove(agent_meta, '$.agentBotArchivedAt') WHERE client_id='root'");
    db.exec("UPDATE sessions SET status='active' WHERE id IN ('lane','worker')");
    const setBody = db.prepare("UPDATE messages SET content=? WHERE client_id='work'");
    setBody.run(JSON.stringify({ text: text + proposal }));
    assert.deepEqual(readDeliverySession(db, 'test').failed, ['handoff']);
    setBody.run(JSON.stringify({ text }));
    db.exec("UPDATE messages SET rewind_at=100 WHERE client_id='result'");
    assert.deepEqual(readDeliverySession(db, 'test').failed, ['applied']);
    db.exec("UPDATE messages SET rewind_at=NULL WHERE client_id='result'");
    add('early', 'tool_use', { input: { name: 'buddy_activity', args: { action: 'archive_execution' } } }, 59, {}, 'lane');
    db.exec("UPDATE bot_delegations SET context_refs_json=json_set(context_refs_json,'$.duplex.inputIds[0]','other','$.evidence','')");
    assert.deepEqual(readDeliverySession(db, 'test').failed, ['execution', 'delivered', 'ordered']);
    assert.throws(() => readDeliverySession(db, 'other'), /dedicated/);
  } finally {
    db.close();
  }
});

test('a correct final summary cannot mask an earlier missing total, a reinterpreted date, a duplicate or a self-relay', () => {
  const db = fixture({ price: '空运4天，单价240元，增160元', deadline: '周四发运，周日送达',
    repeat: true, self: true, models: '未知' });
  try {
    const report = readTestSession(db, 'test');
    assert.deepEqual(report.failed, ['dates', 'singleSlogan', 'serialCost', 'receipts', 'modelEvidence']);
    assert.equal(report.ok, false);
  } finally {
    db.close();
  }
});

test('flags exposed control markers and a direct lane handoff even with correct answers', () => {
  const db = fixture({ bypass: true });
  try {
    assert.deepEqual(readTestSession(db, 'test').failed, ['noInternalMarkers', 'chatOnly']);
  } finally {
    db.close();
  }
});

function controlFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions(id TEXT, cleared_at INTEGER);
    CREATE TABLE bot_session_links(role TEXT, route_key TEXT, session_id TEXT);
    CREATE TABLE messages(client_id TEXT, session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
    INSERT INTO sessions VALUES ('test',NULL);
    INSERT INTO bot_session_links VALUES ('thread','agent-bot-activity:test:u0','worker');`);
  const add = (id, role, data, at, parallel, meta = {}) =>
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,NULL)').run(id, role === 'tool_use' ? 'worker' : 'test',
      role, JSON.stringify(data), JSON.stringify({ buddyParallel: parallel, ...meta }), at);
  for (const [i, item] of controlInputs.entries()) {
    const intent = i === 3 ? 'closeout' : i === 5 ? 'archive_only' : undefined;
    add('u' + i, 'user', { text: item.text, activityRootId: item.pinned ? 'u0' : undefined }, i * 10, {
      state: 'completed', targets: i === 4 ? [] : [{ rootId: 'u0', state: 'completed', intent }],
    }, i === 0 ? { agentBotArchivedAt: 54, agentBotRestoredAt: 42 } : {});
  }
  const command = (at, action, intent) => add('tool' + at, 'tool_use',
    { input: { name: 'buddy_activity', args: { action, intent } } }, at);
  const post = (at, index, messageKind) => add('a' + at, 'assistant', {}, at,
    { rootId: 'u0', inputIds: ['u' + index], messageKind }, { turnCompleted: true });
  command(21, 'inspect_closeout');
  command(31, 'request_control', 'closeout');
  post(32, 3, 'progress');
  command(33, 'inspect_closeout');
  command(34, 'commit_closeout');
  post(35, 3, 'closeout');
  add('restore', 'user', {}, 42, { systemEvent: { activityId: 'u0', action: 'restore' } });
  command(51, 'request_control', 'archive_only');
  post(54, 5, 'closeout');
  return { db, command };
}

test('verifies actual closeout, an earlier progress update, read-only inspection, restoration and archive-only separately', () => {
  const { db, command } = controlFixture();
  try {
    assert.deepEqual(readControlSession(db, 'test'), { ok: true, checked: 11, failed: [], userCount: 6,
      progressMs: 2, closeoutMs: 5, laneCount: 1 });
    command(14, 'cancel');
    command(52, 'recycle_temporary');
    db.exec("UPDATE messages SET rewind_at=60 WHERE client_id IN ('a32','tool34','restore')");
    assert.deepEqual(readControlSession(db, 'test').failed,
      ['noEarlyAction','noEarlyCommit','conditional','progress','restore','archiveOnly']);
    assert.throws(() => readControlSession(db, 'other'), /dedicated/);
  } finally {
    db.close();
  }
});

test('requires the original execution and verifies that non-project closeout preserves sessions', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE sessions(id TEXT, cleared_at INTEGER, status TEXT, project_dir TEXT);
      CREATE TABLE messages(client_id TEXT, session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
      CREATE TABLE bot_delegations(child_session_id TEXT, parent_session_id TEXT, status TEXT, context_refs_json TEXT, accepted_at INTEGER);
      INSERT INTO sessions VALUES ('test',NULL,'active',NULL),('worker',NULL,'active',NULL);
      INSERT INTO bot_delegations VALUES ('worker','test','completed','{"duplex":{"rootId":"root"},"evidence":"arithmetic","publication":{"text":"published"}}',1);
      INSERT INTO messages VALUES ('buddy-activity:dispatch:worker','worker','user','{}','{}',1,NULL),
        ('buddy-activity:continue:worker:2','worker','user','{}','{}',11,NULL);`);
    const insert = db.prepare("INSERT INTO messages VALUES (?,'test',?,?,?,?,NULL)");
    for (const [i, input] of handoffInputs.entries()) {
      if (i < 2) db.prepare("UPDATE messages SET content=? WHERE session_id='worker' AND created_at=?")
        .run(JSON.stringify({ text: input.text }), i * 10 + 1);
      const id = i ? 'u' + i : 'root';
      const target = { rootId: 'root', state: 'completed', deliveredToActivity: true,
        executionAction: ['dispatched', 'continued'][i], intent: i === 2 ? 'closeout_only' : undefined };
      insert.run(id, 'user', JSON.stringify({ text: input.text, activityRootId: input.pinned ? 'root' : undefined }),
        JSON.stringify({ buddyParallel: { targets: [target], state: 'completed' }, ...(i === 0 && {
          agentBotCloseout: { phase: 'completed' },
        }) }), i * 10);
      insert.run('a' + i, 'assistant', ['153 + 78 = 231', '197, 少34', '收尾完成'][i],
        JSON.stringify({ turnCompleted: true, buddyParallel: { rootId: 'root', inputIds: [id],
          messageKind: i === 2 ? 'closeout' : 'delivery' } }), i * 10 + 3);
    }
    assert.deepEqual(readHandoffSession(db, 'test'), { ok: true, checked: 9, failed: [], userCount: 3, executionCount: 1 });
    db.exec("UPDATE messages SET content='internal envelope' WHERE session_id='worker'");
    assert.deepEqual(readHandoffSession(db, 'test').failed, ['dispatch', 'continued']);
    db.exec(`UPDATE sessions SET status='archived' WHERE id='worker';
      UPDATE bot_delegations SET context_refs_json=json_remove(context_refs_json, '$.evidence');
      UPDATE messages SET rewind_at=40 WHERE client_id='buddy-activity:continue:worker:2';`);
    assert.deepEqual(readHandoffSession(db, 'test').failed, ['dispatch','continued','verification','closed']);
    assert.throws(() => readHandoffSession(db, 'other'), /dedicated/);
  } finally {
    db.close();
  }
});

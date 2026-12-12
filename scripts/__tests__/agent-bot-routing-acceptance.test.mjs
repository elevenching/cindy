import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { inputs, readTestSession } from '../agent-bot-routing-acceptance.mjs';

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
  user(4, speakers.map(id => target(id, inputs[4], { new: {}, collaborationMode: 'round_robin', speakerLabel: id })));
  for (const id of speakers) {
    post(id, ['u4'], '判断', { correlationId: 'u4', messageKind: 'chat' });
    add(id, 'assistant', 'private text', { replyToClientId: 'agent-bot-activity-input:u4',
      turnCompleted: true, turnUsageDetails: { model: 'model-' + id } }, id);
  }
  post('cost', [], '160元必要。4天共1440元。' + (changes.models ?? 'model-cost 与 model-speed'), { correlationId: 'u4' });
  direct(5, '5');
  user(6, []);
  if (changes.bypass) {
    post('ship', [], '我会检查。[SILENT]');
    add('outside', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy_helper:call_tool', input: { name: 'send_to_session' } }), {}, 'ship');
  }
  direct(7, '10');
  return db;
}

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

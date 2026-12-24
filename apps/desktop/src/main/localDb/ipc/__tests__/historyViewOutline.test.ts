import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { historyViewLeaves, projectHistoryView, type HistoryMessageSource } from '@cindy/maker-shared/message-window';
import { historyCheckpointSettled, historyOutlineContent, historyOutlineContentStamp, withHistoryArtifacts } from '../historyViewOutline';
import { createHistoryViewReader } from '../historyViewReader';
import { readLegacyBuddyCodexEvidence } from '../legacyBuddyCodexEvidence';
import { withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';

function outline(role: string, content: unknown, agentMeta: unknown = null, raw = false) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE messages (role TEXT, content TEXT, agent_meta TEXT)');
    db.prepare('INSERT INTO messages VALUES (?, ?, ?)').run(role, raw ? String(content) : JSON.stringify(content), JSON.stringify(agentMeta));
    const query = new SQLiteSyncDialect().sqlToQuery(historyOutlineContent());
    const row = db.prepare(`SELECT ${query.sql} AS content FROM messages`).get(...query.params as string[])!;
    try { return JSON.parse(row.content as string); } catch { return row.content; }
  } finally { db.close(); }
}

function stamp(content: string | null) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE messages (content TEXT)');
    db.prepare('INSERT INTO messages VALUES (?)').run(content);
    const query = new SQLiteSyncDialect().sqlToQuery(historyOutlineContentStamp());
    return db.prepare(`SELECT ${query.sql} AS stamp FROM messages`).get(...query.params as string[])!.stamp as string | null;
  } finally { db.close(); }
}

function legacyStamp(content: string | null): string | null {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE messages (content TEXT)');
    db.prepare('INSERT INTO messages VALUES (?)').run(content);
    return db.prepare("SELECT length(content) || ':' || substr(content, -24) AS stamp FROM messages").get()!.stamp as string | null;
  } finally { db.close(); }
}

describe('SQLite history outline', () => {

  it('reads only the successful terminal for the exact checkpoint attempt', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, agent_meta TEXT)');
      const input = 'buddy-activity:checkpoint:work:2';
      const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, NULL, ?)');
      insert.run('s', input, 'user', '{}');
      insert.run('s', 'receipt', 'tool_result', JSON.stringify({
        botPrivateReply: true, replyToClientId: input, buddyCheckpointRun: 'runtime:2',
      }));
      insert.run('other', input, 'user', JSON.stringify({
        buddyCheckpointTerminal: { run: 'runtime:2', outcome: 'completed' },
      }));
      const query = new SQLiteSyncDialect().sqlToQuery(historyCheckpointSettled());
      const settled = () => db.prepare(`SELECT ${query.sql} AS value FROM messages WHERE client_id = 'receipt'`)
        .get(...query.params as string[])?.value;
      const update = db.prepare('UPDATE messages SET agent_meta = ? WHERE session_id = ? AND client_id = ?');
      expect(settled()).toBe(0);
      for (const [run, outcome, expected] of [
        ['runtime:1', 'completed', 0], ['runtime:2', 'failed', 0], ['runtime:2', 'completed', 1],
      ] as const) {
        update.run(JSON.stringify({ buddyCheckpointTerminal: { run, outcome } }), 's', input);
        expect(settled()).toBe(expected);
      }
    } finally { db.close(); }
  });

  it('uses the indexed native terminal and exact exit receipt after early publication', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'cindy-buddy-evidence-'));
    try {
      const checkpoint = 'buddy-activity:checkpoint:job:9';
      const meta = { botPrivateReply: true, replyToClientId: checkpoint };
      const last = 'exec-result';
      const toolUseId = 'exec-command';
      const at = (id: string, role: string, content: unknown, index: number, agentMeta?: object): HistoryMessageSource =>
        ({ id, clientId: id, role, content, createdAt: new Date(index * 1000).toISOString(), agentMeta });
      const source = [
        at('status', 'assistant', 'Checking', 1, {
          ...meta, turnCompleted: true, assistantPhase: 'commentary',
          nativeForkAnchor: { agentKind: 'codex', sdkSessionId: 'thread', kind: 'turn', id: 'turn' },
        }),
        at('publication', 'assistant', 'Public reply', 2, { turnCompleted: true, assistantPhase: 'final_answer' }),
        { ...at('exec-call', 'tool_use', { toolName: 'exec', input: { command: 'git status' } }, 3, meta), toolUseId },
        { ...at(last, 'tool_result', '{"id":"row","status":"completed"}', 4, meta), toolUseId },
      ];
      const file = path.join(folder, 'rollout.jsonl');
      const nativeEvent = (payload: object) => ({ type: 'event_msg', payload: { turn_id: 'turn', ...payload } });
      const list = async (_session: string, options: { after?: string }) =>
        source.slice(options.after ? source.findIndex(row => row.id === options.after) + 1 : 0).reverse();
      const reader = createHistoryViewReader({
        list,
        outline: async (session, options) => (await list(session, options)).map(withHistoryArtifacts),
        hydrate: async (_session, ids) => source.filter(row => ids.includes(row.id)),
        anchor: async (_session, id) => source.find(row => row.id === id)!,
        running: () => false,
        readLegacyBuddyCodexEvidence: thread => readLegacyBuddyCodexEvidence(file, thread),
      });
      for (const [exitCode, terminal, quiet] of [[0, 'task_complete', true], [2, 'task_complete', false], [0, 'turn_aborted', false]] as const) {
        await writeFile(file, [
          { type: 'session_meta', payload: { id: 'thread' } },
          nativeEvent({ type: 'task_started', root_turn_id: 'turn' }),
          nativeEvent({ type: 'item_completed', thread_id: 'thread',
            item: { id: toolUseId, type: 'CommandExecution', status: 'completed', exit_code: exitCode } }),
          nativeEvent({ type: terminal, root_turn_id: 'turn' }),
        ].map(event => JSON.stringify(event)).join('\n') + '\n');
        const page = await reader.page('s', undefined, true);
        const range = historyViewLeaves(page.items).find(item => item.type === 'work' && item.summary.lastMessageId === last);
        if (!range || range.type !== 'work') throw new Error('Expected an expandable source range');
        expect(range.summary.quietBuddyActivity === true).toBe(quiet);
        expect((await reader.details('s', range.summary)).messages.at(-1)?.id).toBe(last);
      }
    } finally { await rm(folder, { recursive: true }); }
  });


  it.each([
    { scenario: 'successful archive', quiet: true },
    { scenario: 'missing receipt', quiet: false },
    { scenario: 'failed archive', quiet: false },
    { scenario: 'mixed with ordinary work', quiet: false },
  ])('classifies $scenario before hydration and keeps the original detail rows', async ({ scenario, quiet }) => {
    const privateCheckpoint = { botPrivateReply: true, replyToClientId: 'buddy-activity:checkpoint:activity:10' };
    const receipt = (result: Record<string, unknown>) => JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify(result) }],
      ...(result.ok === false ? { isError: true } : {}),
    });
    const start = Date.parse('2026-12-01T09:28:18Z');
    const at = (id: string, role: string, content: unknown, offset: number): HistoryMessageSource => ({
      id, clientId: id, role, content, rowid: offset, createdAt: new Date(start + offset).toISOString(),
    });
    const checkpointTool = (id: string, role: string, content: unknown, offset: number, toolUseId: string) =>
      ({ ...at(id, role, content, offset), agentMeta: privateCheckpoint, toolUseId });
    const publish = checkpointTool('publish', 'tool_use', {
      toolName: 'mcp__cindy_helper__call_tool',
      input: { name: 'buddy_activity', args: { action: 'publish', activity_id: 'activity', expected_revision: 10 } },
    }, 761, 'publish-call');
    const published = {
      ...at('buddy-activity:result:activity', 'assistant', '已完成。[验证证据](xdt-file:///work/check.png)', 768),
      agentMeta: { assistantPhase: 'final_answer', turnCompleted: true },
    };
    const publishResult = checkpointTool('publish-result', 'tool_result',
      receipt({ ok: true, activity: { id: 'activity', phase: 'completed' } }), 775, 'publish-call');
    const archive = checkpointTool('archive', 'tool_use', {
      toolName: 'mcp__cindy_helper__call_tool',
      input: { name: 'archive_sessions', args: { session_ids: ['worker'] } },
    }, 780, 'archive-call');
    const source: HistoryMessageSource[] = [publish, published, publishResult, archive];
    if (scenario !== 'missing receipt') {
      const result = scenario === 'failed archive'
        ? { ok: false, errorCode: 'NOT_FOUND' }
        : { ok: true, status: 'archived', count: 1, changed: [{ session_id: 'worker' }] };
      source.push(checkpointTool('archive-result', 'tool_result', receipt(result), 791, 'archive-call'));
    }
    if (scenario === 'mixed with ordinary work') {
      source.push({
        ...at('read', 'tool_use', { toolName: 'Read', input: { file_path: '/work/check.txt' } }, 800),
        toolUseId: 'read-call',
      }, {
        ...at('read-result', 'tool_result', 'Evidence from a regular user turn', 810),
        toolUseId: 'read-call',
      });
    }

    const list = async (_sessionId: string, options: { after?: string }) => {
      const start = options.after ? source.findIndex((message) => message.id === options.after) + 1 : 0;
      return source.slice(start).reverse();
    };
    const reader = createHistoryViewReader({
      list,
      outline: async (sessionId, options) => (await list(sessionId, options)).map((message) =>
        withHistoryArtifacts({ ...message, content: outline(message.role, message.content, message.agentMeta) })),
      hydrate: async (_sessionId, ids) => source.filter((message) => ids.includes(message.id)),
      anchor: async (_sessionId, id) => source.find((message) => message.id === id)!,
      running: () => false,
    });

    const items = historyViewLeaves((await reader.page('s', undefined, true)).items);
    expect(items.map((item) => item.type)).toEqual(['work', 'messages', 'messages', 'work']);
    const [before, publication, lateReceipt, after] = items;
    expect(publication).toMatchObject({ type: 'messages', messages: [published] });
    expect(lateReceipt).toMatchObject({ type: 'messages', messages: [publishResult] });
    if (before.type !== 'work' || after.type !== 'work') throw new Error('Expected deferred work around the published result');
    expect(before.summary.quietBuddyActivity).toBe(true);
    expect(after.summary.quietBuddyActivity).toBe(quiet ? true : undefined);
    expect((await reader.details('s', before.summary)).messages).toEqual([publish]);
    expect((await reader.details('s', after.summary)).messages).toEqual(source.slice(3));
  });


  it.each(['Cindy gateway', 'ACP run_tool'])(
    'makes a rejected checkpoint and its queued fallback readable on the initial history page for %s', async engine => {
      const acp = engine === 'ACP run_tool';
      const meta = { botPrivateReply: true, replyToClientId: 'buddy-activity:checkpoint:existing:6' };
      const source: HistoryMessageSource[] = [
        { role: 'tool_use', toolUseId: 'review', content: {
          toolName: acp ? 'mcp__cindy_helper__run_tool' : 'mcp__cindy_helper__call_tool',
          input: acp ? { name: 'call_tool', arguments: { name: 'buddy_activity', args: { action: 'continue' } } }
            : { name: 'buddy_activity', args: { action: 'continue' } },
        } },
        { role: 'tool_result', toolUseId: 'review', content: '<tool_use_error>{"ok":false,"errorCode":"STALE_ACTIVITY"}</tool_use_error>' },
        { role: 'tool_use', toolUseId: 'fallback', content: {
          toolName: acp ? 'mcp__cindy_helper__run_tool' : 'cindy_mcp_call_tool',
          input: acp ? { name: 'call_tool', arguments: { name: 'send_to_session', args: { message: 'Private request' } } }
            : { server: 'cindy_helper', tool: 'call_tool', args: { name: 'send_to_session' } },
        } },
        { role: 'tool_result', toolUseId: 'fallback', content: JSON.stringify({
          ok: true, wake_kind: 'queued', target_session_id: 'execution', queued_message_id: 'exact-input',
        }) },
      ].map((row, index) => ({ ...row, id: String(index), clientId: String(index),
        createdAt: new Date(index * 1000).toISOString(), agentMeta: meta }));
      const list = async () => source.slice().reverse();
      const reader = createHistoryViewReader({
        list,
        outline: async () => (await list()).map(row => withHistoryArtifacts({
          ...row, content: outline(row.role, row.content, row.agentMeta),
        })),
        hydrate: async (_session, ids) => source.filter(row => ids.includes(row.id)),
        anchor: async (_session, id) => source.find(row => row.id === id)!,
        running: () => false,
      });
      const items = historyViewLeaves((await reader.page('s', undefined, true)).items);
      expect(items.flatMap(item => item.type === 'messages' ? item.messages : [])).toEqual(source);
      if (acp) expect(outline('tool_use', source[2]!.content, meta)).toMatchObject({
        input: { name: 'call_tool', arguments: { name: 'send_to_session', args: { action: null } } },
      });
    });

  it('waits for the exact host terminal after a tool-only checkpoint publishes', async () => {
    const inputId = 'buddy-activity:checkpoint:job:4';
    const privateMeta = { botPrivateReply: true, replyToClientId: inputId, buddyCheckpointRun: 'host:4' };
    const at = (id: string, role: string, content: unknown, index: number): HistoryMessageSource => ({
      id, clientId: id, role, content, createdAt: new Date(index * 1000).toISOString(),
    });
    const input = at(inputId, 'user', '[UI_ACTION_TRIGGER]Verify', 1);
    const publish = { ...at('published', 'assistant', 'Delivered', 2),
      agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } };
    const call = { ...at('tool', 'tool_use', { toolName: 'exec', input: { command: 'git status' } }, 3),
      toolUseId: 'exec-tool', agentMeta: privateMeta };
    const result = { ...at('result', 'tool_result', 'stdout', 4), toolUseId: 'exec-tool',
      agentMeta: { ...privateMeta, buddyCheckpointExitCode: 0 } };
    const source = [input, publish, call, result];
    let running = true;
    const list = async (_session: string, options: { after?: string }) =>
      source.slice(options.after ? source.findIndex(row => row.id === options.after) + 1 : 0).reverse();
    const reader = createHistoryViewReader({
      list,
      outline: async (session, options) => (await list(session, options)).map(withHistoryArtifacts),
      hydrate: async (_session, ids) => source.filter(row => ids.includes(row.id)),
      anchor: async (_session, id) => source.find(row => row.id === id)!,
      running: () => running,
    });
    const work = async () => {
      const items = historyViewLeaves((await reader.page('s', undefined, true)).items);
      expect(items.some(item => item.type === 'messages' && item.messages.some(row => row.id === 'published'))).toBe(true);
      const range = items.find(item => item.type === 'work' && item.summary.lastMessageId === 'result');
      if (!range || range.type !== 'work') throw new Error('Expected the checkpoint receipt range');
      return range.summary;
    };
    expect((await work()).quietBuddyActivity).toBeUndefined();
    running = false;
    input.agentMeta = { buddyCheckpointTerminal: { run: 'host:4', outcome: 'interrupted' } };
    expect((await work()).quietBuddyActivity).toBeUndefined();
    input.agentMeta = { buddyCheckpointTerminal: { run: 'host:4', outcome: 'completed' } };
    expect((await work()).quietBuddyActivity).toBe(true);
    result.agentMeta.buddyCheckpointExitCode = 2;
    const failed = await work();
    expect(failed.quietBuddyActivity).toBeUndefined();
    expect((await reader.details('s', failed)).messages.at(-1)?.content).toBe('stdout');
  });

  const acpHeader = 'Created At: 2026-12-03T22:08:43+08:00\nCompleted At: 2026-12-03T22:08:48+08:00\n';
  const acpReceipt = (output: string, code = 0) => `${acpHeader}Command exited with code ${code}.\n\nCommand output:\n${output}`;
  const bareAcpReceipt = (output: string, code = 0) => `Command exited with code ${code}.\n\nCommand output:\n${output}`;
  const jsonLines = '{"id":"first","status":"completed"}\n{"id":"second","status":"active"}';
  it.each([
    { scenario: 'Codex JSON lines with private commentary', output: jsonLines, quiet: true },
    { scenario: 'Codex JSON lines without seal', output: jsonLines, quiet: false },
    { scenario: 'Codex JSON lines with malformed tail', output: jsonLines + '\n{"id":', quiet: false },
    { scenario: 'Codex JSON lines with nonterminal receipt', output: jsonLines + '\n{"ok":true,"status":"unknown"}', quiet: false },
    { scenario: 'Codex JSON lines with failed receipt', output: jsonLines + '\n{"ok":false}', quiet: false },
    { scenario: 'Codex JSON lines with a card receipt', output: jsonLines + '\n{"xdt_card_id":"evidence"}', quiet: false },
    { scenario: 'plain command output', output: '## dev...origin/dev [ahead 2]\n', quiet: true },
    { scenario: 'CLI JSON record', output: { id: 'work', status: 'active', revision: 4 }, quiet: true },
    { scenario: 'command failed', output: '<tool_use_error>fatal: unknown revision</tool_use_error>', quiet: false },
    { scenario: 'no receipt', output: undefined, quiet: false },
    { scenario: 'unknown completion despite ok', output: { ok: true, status: 'unknown' }, quiet: false },
    { scenario: 'nonzero exit wrapper', output: 'Chunk ID: example\nWall time: 0.5s\nProcess exited with code 3\nOutput:\ncheck failed', quiet: false },
    { scenario: 'unsealed checkpoint', output: 'working tree clean', quiet: false },
    { scenario: 'yielded command', output: 'Script running with cell ID 12\nWall time: 1s', quiet: false },
    { scenario: 'MCP result with no disposition', output: { id: 'work', status: 'active' }, quiet: false },
    { scenario: 'visible command result', output: 'cindy-media://blobs/evidence.png', quiet: false },
    { scenario: 'ACP successful update', output: acpReceipt('{"id":"work","status":"active","revision":5}\r\n'), quiet: true },
    { scenario: 'ACP bare exit-0 update', output: bareAcpReceipt('{"id":"work","status":"active","revision":4}\r\n'), quiet: true },
    { scenario: 'ACP duration-prefixed exit-0 update', output: 'Duration: 7s\nCommand exited with code 0.\n\nCommand output:\nrev: 53\r\n', quiet: true },
    { scenario: 'ACP no-output exit-0 command', output: 'Command exited with code 0.\n\nNo output from the command.', quiet: true },
    { scenario: 'ACP vertex toolUseId exit-0 update', output: bareAcpReceipt('{"id":"work","status":"active","revision":4}\r\n'), quiet: true },
    { scenario: 'ACP uuid toolUseId exit-0 update', output: bareAcpReceipt('{"id":"work","status":"active","revision":4}\r\n'), quiet: true },
    { scenario: 'ACP failed update', output: acpReceipt('update failed', 1), quiet: false },
    { scenario: 'ACP bare failed update', output: bareAcpReceipt('update failed', 1), quiet: false },
    { scenario: 'ACP duration-prefixed failed update', output: 'Duration: 3s\nCommand exited with code 1.\n\nCommand output:\nfailed', quiet: false },
    { scenario: 'ACP bare exit-0 with embedded failure JSON', output: bareAcpReceipt('{"ok":false,"errorCode":"CONFLICT"}'), quiet: false },
    { scenario: 'ACP unfinished command', output: 'Created At: 2026-12-03T22:08:43+08:00\nCommand is still running.\n', quiet: false },
    { scenario: 'ACP unsealed checkpoint', output: acpReceipt('updated'), quiet: false },
    { scenario: 'ACP status quoted by output', output: `text from a file\n${acpReceipt('example')}`, quiet: false },
    { scenario: 'ACP bare status quoted by output', output: `text from a file\n${bareAcpReceipt('example')}`, quiet: false },
    { scenario: 'ACP non-command tool with the same body', output: acpReceipt('example'), quiet: false },
    { scenario: 'ACP bare non-command tool with the same body', output: bareAcpReceipt('example'), quiet: false },
    { scenario: 'ACP delivered media', output: acpReceipt('{"xdt_image_url":"cindy-media://blobs/evidence.png"}'), quiet: false },
    { scenario: 'ACP command created a file', output: acpReceipt('written'), quiet: false },
  ])('preserves the cold history boundary for $scenario', async ({ scenario, output, quiet }) => {
    const checkpoint = { botPrivateReply: true, botTaskCoordination: true,
      replyToClientId: 'buddy-activity:checkpoint:review:7' };
    const row = (id: string, role: string, content: unknown, second: number): HistoryMessageSource => ({
      id, clientId: id, role, content, createdAt: new Date(Date.UTC(2026, 11, 2, 7, 20, second)).toISOString(),
    });
    const acp = scenario.startsWith('ACP');
    const command = scenario.startsWith('ACP vertex')
      ? 'toolu_vrtx_01P8RW8TCuUvwYVeSzKvYYfH'
      : scenario.startsWith('ACP uuid')
        ? '1db23192-8888-4111-8111-111111111111'
        : acp
          ? 'call_123456789'
          : 'exec-11111111-1111-4111-8111-111111111111';
    const toolUse = (id: string, content: unknown, second: number) => ({
      ...row(id + '-call', 'tool_use', content, second), toolUseId: id, agentMeta: checkpoint,
    });
    const result = (id: string, content: unknown, second: number) => ({
      ...row(id + '-result', 'tool_result', content, second), toolUseId: id, agentMeta: checkpoint,
    });
    const published = { ...row('publication', 'assistant', '结论及[证据](xdt-file:///work/check.png)', 45),
      agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } };
    const commandLine = scenario === 'ACP command created a file' ? 'printf written > /work/report.txt'
      : 'buildr development-workbench update work --json';
    const call = acp ? {
      toolName: commandLine,
      acpKind: scenario.includes('non-command tool') ? 'read' : 'execute',
      input: { CommandLine: commandLine },
    } : scenario.startsWith('MCP') ? { toolName: 'mcp:example:check', input: {} }
      : { toolName: 'exec', input: { command: 'git status --short --branch' } };
    const commentary = {
      ...row('commentary', 'assistant', '正在核对。', 54),
      agentMeta: { ...checkpoint, assistantPhase: 'commentary' },
    };
    const tail = [...(scenario.startsWith('Codex JSON lines') ? [
      toolUse('read-activity', { toolName: 'mcp:cindy_helper:call_tool', input: {} }, 52),
      result('read-activity', { ok: true }, 53),
      commentary,
    ] : []), toolUse(command, call, 55),
      ...(output === undefined ? [] : [result(command, output, 56)]),
      toolUse('activity', { toolName: 'mcp:cindy_helper:call_tool', input: {} }, 57),
      result('activity', { ok: true, activity: { phase: 'completed' } }, 58)];
    const seal = { ...row('private-final', 'assistant', '复核结束。', 59),
      agentMeta: { ...checkpoint, assistantPhase: 'final_answer', turnCompleted: true } };
    const source = [published, ...tail, ...(scenario.endsWith('unsealed checkpoint') || scenario.endsWith('without seal') ? [] : [seal])];
    const list = async (_sessionId: string, options: { after?: string }) => {
      const first = options.after ? source.findIndex(message => message.id === options.after) + 1 : 0;
      return source.slice(first).reverse();
    };
    const reader = createHistoryViewReader({
      list,
      outline: async (sessionId, options) => (await list(sessionId, options)).map(message =>
        withHistoryArtifacts({ ...message, content: outline(message.role, message.content, message.agentMeta,
          scenario.startsWith('Codex JSON lines') && message.id === command + '-result') })),
      hydrate: async (_sessionId, ids) => source.filter(message => ids.includes(message.id)),
      anchor: async (_sessionId, id) => source.find(message => message.id === id)!,
      running: () => false,
    });
    const items = historyViewLeaves((await reader.page('s', undefined, true)).items);
    expect(items[0]).toMatchObject({ type: 'messages', messages: [published] });
    const ranges = items.flatMap(item => item.type === 'work' ? [item.summary] : []);
    if (quiet) {
      expect(ranges.length).toBeGreaterThan(0);
      expect(ranges.every(range => range.quietBuddyActivity === true)).toBe(true);
      const details = await Promise.all(ranges.map(range => reader.details('s', range)));
      const toolRows = (rows: HistoryMessageSource[]) => rows.filter(row => row.role.startsWith('tool_'));
      expect(toolRows(details.flatMap(detail => detail.messages))).toEqual(toolRows(tail));
    } else {
      expect(items.some(item => item.type === 'work' ? !item.summary.quietBuddyActivity
        : item.messages.some(message => message.toolUseId === command))).toBe(true);
    }
    if (scenario === 'ACP command created a file') {
      expect(ranges.flatMap(range => range.artifacts ?? [])).toMatchObject([{ path: '/work/report.txt', source: 'command' }]);
    }
  });

  it('silences bare ACP workbench commands around a published checkpoint conclusion only when settled with exit 0', async () => {
    const checkpointId = 'buddy-activity:checkpoint:f0f35835-dc4b-57fb-ae22-986f8065c812:7';
    const run = 'eb49521c-a627-4100-b300-381d0b705d9d:14';
    const privateMeta = { botPrivateReply: true, botTaskCoordination: true, replyToClientId: checkpointId, buddyCheckpointRun: run };
    const receipt = (result: Record<string, unknown>) => JSON.stringify(result);
    const start = Date.parse('2026-12-09T08:43:28.265Z');
    const row = (id: string, role: string, content: unknown, offset: number, agentMeta: Record<string, unknown> | null, toolUseId?: string): HistoryMessageSource => ({
      id, clientId: id, role, content, createdAt: new Date(start + offset).toISOString(), agentMeta, ...(toolUseId ? { toolUseId } : {}),
    });
    const buildRows = (postExitCode: number, terminalOutcome: 'completed' | 'interrupted'): HistoryMessageSource[] => [
      row(checkpointId, 'user', '[UI_ACTION_TRIGGER]Buddy activity f0f35835-dc4b-57fb-ae22-986f8065c812 is ready for verification.', 0, {
        autoReviewUserText: { kind: 'agent-request' },
        buddyCheckpointTerminal: { run, outcome: terminalOutcome },
      }),
      row('pre-prose', 'assistant', '已回报，我先核对。', 8455, privateMeta),
      row('wb-read-call', 'tool_use', {
        toolUseId: 'call_18329736774648409094',
        toolName: 'buildr development-workbench read eaf2cb8e-1c4c-850a-8458-ca9aa8fa04d6 --json',
        input: { CommandLine: 'buildr development-workbench read eaf2cb8e-1c4c-850a-8458-ca9aa8fa04d6 --json', toolSummary: 'Read UI workbench status' },
        acpKind: 'execute',
      }, 10801, privateMeta, 'call_18329736774648409094'),
      row('wb-read-result', 'tool_result', 'Command exited with code 0.\n\nCommand output:\n{\r\n  "id": "eaf2cb8e-1c4c-850a-8458-ca9aa8fa04d6",\r\n  "revision": 3\r\n}\r\n', 11910, privateMeta, 'call_18329736774648409094'),
      row('publish-call', 'tool_use', {
        toolUseId: 'call_6123153771085239394',
        toolName: 'mcp__cindy_helper__run_tool',
        input: { name: 'call_tool', arguments: { name: 'buddy_activity', args: { action: 'publish', activity_id: 'f0f35835-dc4b-57fb-ae22-986f8065c812', expected_revision: 7 } } },
        acpKind: 'other',
      }, 31958, privateMeta, 'call_6123153771085239394'),
      row('buddy-activity:result:f0f35835-dc4b-57fb-ae22-986f8065c812', 'assistant', '改造已完成并准备好重启前构建。', 31986, {
        turnCompleted: true,
        assistantPhase: 'final_answer',
      }),
      row('publish-result', 'tool_result', receipt({
        ok: true,
        activity: { id: 'f0f35835-dc4b-57fb-ae22-986f8065c812', phase: 'completed' },
      }), 32008, privateMeta, 'call_6123153771085239394'),
      row('wb-update-call', 'tool_use', {
        toolUseId: 'call_6123153771085239591',
        toolName: 'buildr development-workbench update eaf2cb8e-1c4c-850a-8458-ca9aa8fa04d6 --json',
        input: { CommandLine: 'buildr development-workbench update eaf2cb8e-1c4c-850a-8458-ca9aa8fa04d6 --json', toolSummary: 'Update UI workbench snapshot' },
        acpKind: 'execute',
      }, 32019, privateMeta, 'call_6123153771085239591'),
      row('wb-update-result', 'tool_result', `Command exited with code ${postExitCode}.\n\nCommand output:\n{\r\n  "id": "eaf2cb8e-1c4c-850a-8458-ca9aa8fa04d6",\r\n  "revision": 4\r\n}\r\n`, 33166, privateMeta, 'call_6123153771085239591'),
      row('private-close', 'assistant', '结果已发布、工作台已更新。', 59138, { ...privateMeta, turnCompleted: true }),
    ];

    const projectOutline = async (source: HistoryMessageSource[]) => {
      const db = new DatabaseSync(':memory:');
      try {
        db.exec('CREATE TABLE messages (id TEXT, client_id TEXT, session_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, created_at INTEGER, agent_meta TEXT, rewind_at INTEGER)');
        const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)');
        for (const item of source) {
          insert.run(
            item.id,
            item.clientId,
            's',
            item.role,
            typeof item.content === 'string' ? item.content : JSON.stringify(item.content),
            item.toolUseId ?? null,
            Date.parse(item.createdAt),
            item.agentMeta ? JSON.stringify(item.agentMeta) : null,
          );
        }
        const outlineSql = new SQLiteSyncDialect().sqlToQuery(historyOutlineContent());
        const settledSql = new SQLiteSyncDialect().sqlToQuery(historyCheckpointSettled());
        const outlinedRows = db.prepare(
          `SELECT id, client_id AS clientId, role, ${outlineSql.sql} AS content, tool_use_id AS toolUseId, created_at AS createdAt, agent_meta AS agentMeta, ${settledSql.sql} AS settled FROM messages ORDER BY created_at ASC, rowid ASC`,
        ).all(...outlineSql.params as string[], ...settledSql.params as string[]) as Array<{
          id: string; clientId: string; role: string; content: string; toolUseId: string | null; createdAt: number; agentMeta: string | null; settled: number;
        }>;
        const projected = outlinedRows.map((entry) => {
          let parsedContent: unknown = entry.content;
          try { parsedContent = JSON.parse(entry.content); } catch {}
          return withHistoryArtifacts({
            id: entry.id,
            clientId: entry.clientId,
            role: entry.role,
            content: parsedContent,
            toolUseId: entry.toolUseId,
            createdAt: new Date(entry.createdAt).toISOString(),
            agentMeta: entry.agentMeta ? JSON.parse(entry.agentMeta) : null,
            ...(entry.settled === 1 ? { historyBuddyCheckpointSettled: true as const } : {}),
          });
        });
        const list = async (_sessionId: string, options: { after?: string }) => {
          const first = options.after ? source.findIndex((item) => item.id === options.after) + 1 : 0;
          return source.slice(first).reverse();
        };
        const outlineList = async (_sessionId: string, options: { after?: string }) => {
          const first = options.after ? projected.findIndex((item) => item.id === options.after) + 1 : 0;
          return projected.slice(first).reverse();
        };
        const reader = createHistoryViewReader({
          list,
          outline: outlineList,
          hydrate: async (_sessionId, ids) => source.filter((item) => ids.includes(item.id)),
          anchor: async (_sessionId, id) => source.find((item) => item.id === id)!,
          running: () => false,
        });
        return historyViewLeaves((await reader.page('s', undefined, true)).items);
      } finally {
        db.close();
      }
    };

    const quietItems = await projectOutline(buildRows(0, 'completed'));
    const quietWorkRanges = quietItems.flatMap((item) => item.type === 'work' ? [item.summary] : []);
    expect(quietWorkRanges.map((summary) => summary.lastMessageId)).toEqual(['publish-call', 'wb-update-result']);
    expect(quietWorkRanges.every((summary) => summary.quietBuddyActivity === true)).toBe(true);
    expect(quietItems.some((item) => item.type === 'messages' && item.messages.some((rowItem) => rowItem.id === 'buddy-activity:result:f0f35835-dc4b-57fb-ae22-986f8065c812'))).toBe(true);

    const failedItems = await projectOutline(buildRows(1, 'completed'));
    const failedPostRange = failedItems.find((item) => item.type === 'work' && item.summary.lastMessageId === 'wb-update-result');
    expect(failedPostRange?.type).toBe('work');
    expect(failedPostRange?.type === 'work' ? failedPostRange.summary.quietBuddyActivity : 'missing').toBeUndefined();

    const interruptedItems = await projectOutline(buildRows(0, 'interrupted'));
    const interruptedRanges = interruptedItems.flatMap((item) => item.type === 'work' ? [item.summary] : []);
    expect(interruptedRanges).toHaveLength(2);
    expect(interruptedRanges.every((summary) => summary.quietBuddyActivity === undefined)).toBe(true);
  });

  it.each(['mcp:cindy:ghost_call', 'mcp__cindy_ghosts__ghost_call', 'cindy_mcp_call_tool'])(
    'keeps only the plugin target of %s, preserving missing versus null namespace', (toolName) => {
      for (const namespace of [undefined, null, 'acme']) {
        const target = { ghost_id: 'helper', ...(namespace === undefined ? {} : { namespace }) };
        const args = { ...target, tool: 'ping', args: { private: 'secret'.repeat(20000) } };
        const input = toolName === 'cindy_mcp_call_tool' ? { server: 'cindy', tool: 'ghost_call', args } : args;
        const result = outline('tool_use', { toolName, toolUseId: 'call-1', input });
        expect(toolName === 'cindy_mcp_call_tool' ? result.input.args : result.input).toEqual(target);
        expect(JSON.stringify(result)).not.toContain('secret');
        expect(JSON.stringify(result).length).toBeLessThan(250);
        const outlined = withHistoryArtifacts({ id: 'call', clientId: 'call', role: 'tool_use',
          content: result, createdAt: '', agentMeta: { replyToClientId: 'origin', sdkSessionId: 'sdk' } });
        expect(outlined.agentMeta).toEqual({ replyToClientId: 'origin' });
      }
    },
  );
  it('excludes repeated SDK bookkeeping from outlined rows while retaining grouping metadata', () => {
    const agentMeta = { parentUuid: 'agent', model: 'model', delivery: 'steer',
      turnCompleted: true, turnUsageDetails: { totalTokens: 12 }, unknown: 'keep',
      uuid: 'sdk-row', sdkSessionId: 'sdk-session', requestId: 'request',
      replyToClientId: 'reply', usage: { details: 'x'.repeat(20000) } };
    const source = { id: '1', clientId: '1', role: 'thinking', content: '', createdAt: '', agentMeta };
    const projected = withHistoryArtifacts(source);
    expect(projected.agentMeta).toEqual({ parentUuid: 'agent', model: 'model', delivery: 'steer',
      turnCompleted: true, turnUsageDetails: { totalTokens: 12 }, unknown: 'keep' });
    expect(source.agentMeta).toBe(agentMeta);
    expect(source.agentMeta.usage.details).toHaveLength(20000);
  });
  it('stamps a body with a short fact that changes when it is rewritten in place', () => {
    const summary = JSON.stringify('build summary');
    const full = JSON.stringify(`build summary\n${'full log line\n'.repeat(50000)}`);
    expect(stamp(summary)).not.toBe(stamp(full));
    expect(stamp(full)?.length).toBeLessThan(256);
    expect(stamp(JSON.stringify('结果：完成'))).toBe(stamp(JSON.stringify('结果：完成')));
  });
  it('does not weaken the character-based invalidation contract across UTF-8 and text boundaries', () => {
    const tail = 'q'.repeat(120);
    const pairs = [
      [`ab${tail}`, `é${tail}`],
      [`${tail}中文`, `${tail}中义`],
      [`${'😀'.repeat(23)}a`, `${'😀'.repeat(24)}`],
      [`${'😀'.repeat(24)}`, `${'😀'.repeat(23)}😁`],
      [`${'e\u0301'.repeat(30)}${tail}`, `${'e\u0301'.repeat(29)}e${tail}`],
      [JSON.stringify({ result: '完成😀', detail: `${tail}a` }), JSON.stringify({ result: '完成😀', detail: `${tail}b` })],
      [`plain text ${tail}a`, `plain text ${tail}b`],
    ];
    for (const [before, after] of pairs) {
      expect(legacyStamp(before)).not.toBe(legacyStamp(after));
      expect(stamp(before)).not.toBe(stamp(after));
    }
    for (const content of [null, '', `prefix\u0000${'😀'.repeat(30)}`]) {
      expect(stamp(content)).toBe(legacyStamp(content));
    }
  });
  it('does not return folded thinking, tool outputs or file bodies to the main thread', () => {
    const body = 'private heavy body '.repeat(100000);
    expect(JSON.stringify(outline('thinking', { text: body, durationMs: 1000 })).length).toBeLessThan(100);
    expect(outline('thinking', { text: '', durationMs: 0 })).toEqual({ isRedacted: false, durationMs: 0 });
    expect(outline('tool_result', body)).toBe('');
    const content = outline('tool_use', { toolName: 'Write', input: { file_path: '/work/report.md', content: body } });
    expect(JSON.stringify(content)).not.toContain(body);
    const result = withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' });
    expect(result.historyArtifacts).toMatchObject([{ path: '/work/report.md', source: 'tool' }]);
  });
  it('keeps generated pictures at web and xdt image addresses outside reopened folded work', () => {
    const at = (id: number) => new Date(1_700_000_000_000 + id * 1000).toISOString();
    const step = (id: number, toolName: string, url: string): HistoryMessageSource[] => [
      { id: String(id), clientId: `c${id}`, role: 'tool_use', createdAt: at(id),
        content: outline('tool_use', { toolName, toolUseId: `t${id}`, acpKind: 'other', input: {} }) },
      { id: String(id + 1), clientId: `c${id + 1}`, role: 'tool_result', createdAt: at(id + 1), toolUseId: `t${id}`,
        content: outline('tool_result', withToolProcessMedia('Done', [{ kind: 'image', url }])) },
      { id: String(id + 2), clientId: `c${id + 2}`, role: 'assistant', createdAt: at(id + 2), content: `after ${toolName}` },
    ];
    const rows = [
      { id: '0', clientId: 'c0', role: 'user', createdAt: at(0), content: 'Draw a poster' },
      ...step(1, 'Read', 'https://images.example/screen.png'),
      ...step(4, 'generate_image', 'https://images.example/poster.png'),
      ...step(7, 'generate_image', 'xdt-image://fixture/poster.png'),
      { id: '10', clientId: 'c10', role: 'assistant', createdAt: at(10), content: 'Done', agentMeta: { turnCompleted: true } },
    ].map(withHistoryArtifacts);
    const shown = historyViewLeaves(projectHistoryView(rows, false, true))
      .flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.id) : []);
    expect(shown).toEqual(expect.arrayContaining(['5', '8']));
    expect(shown).not.toContain('2');
  });

  it('folds plain-text tool output while keeping artifact candidates and failures', () => {
    const body = 'Checking original UI image catalogs: 55\n'.repeat(50000);
    expect(outline('tool_result', body, null, true)).toBe('');
    expect(outline('tool_result', `<tool_use_error>${body}`, null, true)).toBe('<tool_use_error>');
    expect(outline('tool_result', 'saved cindy-media://blobs/a.png', null, true)).toBe('saved cindy-media://blobs/a.png');
    expect(outline('tool_result', 'xdt-file:///work/report.pdf', null, true)).toBe('xdt-file:///work/report.pdf');
    expect(outline('tool_result', `const xdt_helper = 1;\n${body}`, null, true)).toBe('');
    expect(outline('tool_result', `${body}see xdt-file:///work/report.pdf`, null, true)).toBe('');
  });
  it('keeps visible prose, artifacts and malformed legacy bodies intact', () => {
    expect(outline('assistant', 'Final answer')).toBe('Final answer');
    expect(outline('assistant', 'Internal prose', { parentUuid: 'agent' })).toBe('');
    const media = JSON.stringify({ xdt_image_url: 'cindy-media://blobs/test.png' });
    expect(outline('tool_result', media)).toBe(media);
    expect(outline('tool_result', 'xdt-file://report.pdf')).toBe('xdt-file://report.pdf');
    expect(outline('tool_use', '{broken', null, true)).toBe('{broken');
    expect(() => outline('tool_use', { toolName: 'file_change', input: { changes: ['malformed'] } })).not.toThrow();
  });
  it('retains command file candidates without sending command bodies in the summary', () => {
    const content = outline('tool_use', { toolName: 'Bash', input: { command: 'echo done > /work/report.txt' } });
    const result = withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' });
    expect(result.historyArtifacts).toMatchObject([{ path: '/work/report.txt', source: 'command' }]);
    expect(JSON.stringify(result.historyArtifacts)).not.toContain('echo');
  });
  it.each(['Bash', 'exec'])('bounds long %s command outlines after extracting trailing output paths', (toolName) => {
    const command = `echo '${'x'.repeat(300000)}' > /work/trailing-report.txt`;
    const content = outline('tool_use', { toolName, input: { command, displayCommand: command } });
    const result = withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' });
    expect(JSON.stringify(result).length).toBeLessThan(1500);
    expect(result.historyArtifacts).toMatchObject([{ path: '/work/trailing-report.txt', source: 'command' }]);
    expect(content.input.command).toBe(command);
    const empty = outline('tool_use', { toolName, input: null });
    expect(() => withHistoryArtifacts({ id: '2', clientId: '2', role: 'tool_use', content: empty, createdAt: '' })).not.toThrow();
  });
  it('retains structured failures and rejects malformed file changes', () => {
    for (const result of [{ ok: false }, { success: false }, { status: 'FAILED' }]) {
      expect(outline('tool_result', JSON.stringify(result))).toBe('<tool_use_error>');
    }
    expect(outline('tool_result', JSON.stringify({ ok: true }))).toBe('');
    const content = outline('tool_use', { toolName: 'file_change', input: { changes: [{ path: '/work/no.md', kind: { type: 'add' } }] } });
    expect(withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' }).historyArtifacts).toBeUndefined();
  });
  it('keeps a send_to_session receipt readable', () => {
    const receipt = JSON.stringify({ ok: true, target_session_id: 's-1', wake_kind: 'created', target_title: 'Fix it' });
    expect(outline('tool_result', receipt, null, true)).toEqual(JSON.parse(receipt));
    expect(outline('tool_result', `"target_session_id" "wake_kind" ${'x'.repeat(17_000)}`, null, true)).toBe('');
  });

  it('keeps only the native dispatch metadata needed for a private-chat footer', () => {
    const tool = outline('tool_use', {
      toolName: 'mcp:cindy_helper:call_tool', toolUseId: 'dispatch',
      input: { name: 'buddy_activity', args: { action: 'dispatch', message: 'whole assignment' } },
    });
    expect(tool.input).toEqual({ name: 'buddy_activity', args: { action: 'dispatch' } });
    const receipt = { ok: true, dispatchReceipt: 'accepted', activity: {
      id: 'activity', sessionId: 'original', title: 'Original task', workbenchUrl: 'internal reference',
    } };
    const row = withHistoryArtifacts({
      id: 'receipt', clientId: 'receipt', role: 'tool_result', toolUseId: 'dispatch',
      content: outline('tool_result', JSON.stringify(receipt), null, true), createdAt: '',
    });
    expect(row.content).toEqual({ ...receipt, activity: { id: 'activity', sessionId: 'original', title: 'Original task' } });
  });

  it('keeps document delivery metadata and file suppression without edit bodies', () => {
    const delivery = { toolName: 'cindy_mcp_call_tool', input: { server: 'documents', tool: 'render_pdf', args: { outPath: '/work/report.pdf', htmlPath: '/work/source.html' } } };
    expect(outline('tool_use', delivery)).toEqual(delivery);
    const content = outline('tool_use', { toolName: 'Edit', input: { file_path: '/work/code.ts', old_string: 'heavy', new_string: 'heavy' } });
    const projected = withHistoryArtifacts({ id: '1', clientId: '1', role: 'tool_use', content, createdAt: '2026-09-25T00:00:00Z' });
    expect(projected.historyArtifacts).toMatchObject([{ path: '/work/code.ts', exclude: 'command' }]);
    expect(JSON.stringify(content)).not.toContain('heavy');
  });
});

describe('history artifact inference cache (#5503)', () => {
  it('returns large output-bearing inputs intact without retaining them in the outline cache', async () => {
    const { toolUseOutlineCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const input = { command: 'echo ok > /work/report.txt', outPath: '/work/report.txt', args: { data: '大'.repeat(8192) } };
    const content = outline('tool_use', { toolName: 'Bash', input });
    const row = { id: 'large', clientId: '1', role: 'tool_use' as const, content, createdAt: '2026-09-25T00:00:00Z' };
    const first = withHistoryArtifacts(row);
    expect(first.content).toMatchObject({ input });
    expect(first.historyArtifacts).toMatchObject([{ path: input.outPath }]);
    (first.content as { input: typeof input }).input.args.data = 'changed';
    expect(withHistoryArtifacts(row).content).toMatchObject({ input });
    expect(toolUseOutlineCacheSize()).toBe(0);
  });

  it('returns every output path without caching oversized path lists in either cache', async () => {
    const { commandArtifactCacheSize, toolUseOutlineCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const paths = Array.from({ length: 12 }, (_, i) => `/work/${'a'.repeat(220)}-${i}.txt`);
    const command = paths.map(path => `echo ok > ${path}`).join(' ; ');
    const row = { id: 'many', clientId: '1', role: 'tool_use' as const, createdAt: '2026-09-25T00:00:00Z',
      content: { toolName: 'Bash', input: { command } } };
    expect(withHistoryArtifacts(row).historyArtifacts?.map(item => item.path)).toEqual(paths);
    expect(commandArtifactCacheSize()).toBe(0);
    expect(toolUseOutlineCacheSize()).toBe(0);
  });

  it('keeps long command previews cacheable and preserves split UTF-16 pairs', async () => {
    const { toolUseOutlineCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const command = 'x'.repeat(255) + '🚀'.repeat(4096);
    const row = { id: 'flat', clientId: '1', role: 'tool_use' as const, createdAt: '2026-09-25T00:00:00Z',
      content: { toolName: 'Bash', input: { command, displayCommand: command } } };
    const preview = command.slice(0, 256);
    for (let i = 0; i < 2; i++) {
      expect(withHistoryArtifacts(row).content.input).toEqual({ command: preview, displayCommand: preview });
    }
    expect(toolUseOutlineCacheSize()).toBe(1);
  });

  it('infers command artifacts once per immutable row and keys on command text', async () => {
    const { commandArtifactCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const command = `echo '${'x'.repeat(200000)}' > /work/cached-report.txt`;
    const content = outline('tool_use', { toolName: 'Bash', input: { command } });
    const row = { id: 'row-1', clientId: '1', role: 'tool_use' as const, content, createdAt: '2026-09-25T00:00:00Z' };
    const first = withHistoryArtifacts(row);
    expect(first.historyArtifacts).toMatchObject([{ path: '/work/cached-report.txt', source: 'command' }]);
    expect(commandArtifactCacheSize()).toBe(1);
    const started = performance.now();
    for (let index = 0; index < 50; index += 1) withHistoryArtifacts(row);
    expect(performance.now() - started).toBeLessThan(500);
    expect(commandArtifactCacheSize()).toBe(1);
    const changed = outline('tool_use', { toolName: 'Bash', input: { command: 'echo ok > /work/other.txt' } });
    expect(withHistoryArtifacts({ ...row, content: changed }).historyArtifacts).toMatchObject([{ path: '/work/other.txt' }]);
    expect(commandArtifactCacheSize()).toBe(2);
    const again = withHistoryArtifacts(row);
    again.historyArtifacts!.length = 0;
    expect(withHistoryArtifacts(row).historyArtifacts).toHaveLength(1);
    resetCommandArtifactCache();
  });

  it('reuses whole tool_use outline results without serving stale data on equal-length middle rewrites', async () => {
    const { toolUseOutlineCacheSize, resetCommandArtifactCache } = await import('../historyViewOutline');
    resetCommandArtifactCache();
    const tail = ' # ' + 'z'.repeat(30);
    const firstCmd = `echo a > /work/first-out.txt${tail}`;
    const secondCmd = `echo b > /work/secon-out.txt${tail}`;
    expect(firstCmd.length).toBe(secondCmd.length);
    const sharedStamp = `${firstCmd.length}:same-tail`;
    const firstRow = {
      id: 'rewrite-1',
      clientId: 'c1',
      role: 'tool_use' as const,
      toolUseId: 'tu-1',
      content: outline('tool_use', { toolName: 'Bash', toolUseId: 'tu-1', input: { command: firstCmd } }),
      createdAt: '2026-12-01T00:00:00Z',
      historyContentStamp: sharedStamp,
    };
    const first = withHistoryArtifacts(firstRow);
    expect(first.historyArtifacts).toMatchObject([{ path: '/work/first-out.txt', source: 'command' }]);
    expect(toolUseOutlineCacheSize()).toBe(1);

    const firstInput = (first.content as { input: Record<string, unknown> }).input;
    firstInput.command = 'poisoned';
    if (Array.isArray(firstInput.changes)) firstInput.changes.push({ path: 'poisoned' });
    const hit = withHistoryArtifacts(firstRow);
    const hitInput = (hit.content as { input: Record<string, unknown> }).input;
    expect(hitInput.command).toBe(firstCmd.slice(0, 256));
    expect(hitInput.changes).toEqual([]);
    expect(toolUseOutlineCacheSize()).toBe(1);

    const rewrittenRow = {
      ...firstRow,
      content: outline('tool_use', { toolName: 'Bash', toolUseId: 'tu-1', input: { command: secondCmd } }),
    };
    const rewritten = withHistoryArtifacts(rewrittenRow);
    expect(rewritten.historyArtifacts).toMatchObject([{ path: '/work/secon-out.txt', source: 'command' }]);
    expect(toolUseOutlineCacheSize()).toBe(2);
    resetCommandArtifactCache();
  });
});

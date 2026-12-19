import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { registerBuddyActivityTool } from '../xdt-helper/buddy_activity.js';

function setup() {
  const registry = new XdtHelperToolRegistry();
  const context = { agentKind: 'codex', workingDir: '/tmp', sessionId: 'lane' };
  const execute = vi.fn(async () => ({ ok: true, staged: true }));
  registerBuddyActivityTool(registry, () => context, execute);
  return { registry, execute, context, invoke: (args: Record<string, unknown>) => registry.call('buddy_activity', args) };
}

const binding = { activity_id: '11111111-1111-4111-a111-111111111111', expected_revision: 7 };

describe('Agent Bot activity commands', () => {
  it('distinguishes direct execution reports from coordination permissions', () => {
    const description = setup().registry.get('buddy_activity')?.description;
    expect(description).toContain('主聊直接协调执行会话');
    expect(description).toContain('orchestration.controls');
    expect(description).not.toContain('活动单元');
  });

  it.each([
    { action: 'inspect_closeout' },
    { action: 'request_control', intent: 'closeout' },
    { action: 'request_control', intent: 'archive_only' },
    { action: 'request_control', intent: 'closeout', after_delivery: true },
    { action: 'request_control', intent: 'closeout', confirmation_id: 'question', retain: true },
    { action: 'request_control', intent: 'cancel' },
    { action: 'cancel_execution', ...binding },
    { action: 'dispatch', key: 'lookup', title: 'lookup', message: 'review', input_ids: ['a', 'b'] },
    { action: 'continue', ...binding, message: 'review', input_ids: ['b'] },
    { action: 'publish', ...binding, conclusion: 'done', evidence: 'read back' },
    { action: 'reply_scope', message_kind: 'delivery', input_ids: ['a', 'b'] },
    { action: 'post', message_kind: 'question', key: 'keep', message: 'Finish?', confirm_action: 'closeout' },
  ])('forwards $action without changing its selected inputs or scope', async command => {
    const { invoke, context, execute } = setup();
    const result = await invoke(command);
    expect(result.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledWith(context, command);
  });

  it.each([
    { action: 'list_activities' },
    { action: 'list_activities', include_archived: true, activity_ids: [binding.activity_id], include_closeout_check: true },
    { action: 'manage_activities', operation: 'closeout', activity_ids: [binding.activity_id, '22222222-2222-4222-a222-222222222222'], delegate_complex: false },
    { action: 'manage_activities', operation: 'archive_only', activity_ids: [binding.activity_id], guidance: '先处理纯聊天的活动' },
    { action: 'coordinate_activities', mode: 'consult', targets: [{ activity_id: binding.activity_id, instruction: '现在进展到哪一步' }] },
  ])('forwards $action to the activity host surface', async command => {
    const { invoke, context, execute } = setup();
    const result = await invoke(command);
    expect(result.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledWith(context, command);
  });

  it.each([
    { action: 'manage_activities', operation: 'closeout', activity_ids: [] },
    { action: 'manage_activities', operation: 'delete', activity_ids: [binding.activity_id] },
    { action: 'manage_activities', operation: 'restore', activity_ids: [binding.activity_id], unexpected: true },
    { action: 'coordinate_activities', mode: 'closeout', targets: [] },
    { action: 'coordinate_activities', mode: 'consult', targets: [{ activity_id: binding.activity_id }] },
    { action: 'coordinate_activities', mode: 'consult', targets: [
      { activity_id: binding.activity_id, instruction: 'one' }, { activity_id: binding.activity_id, instruction: 'two' },
    ] },
    { action: 'list_activities', activity_ids: [''] },
  ])('rejects invalid $action coordination input before reaching the activity', async command => {
    const { invoke, execute } = setup();
    await expect(invoke(command)).resolves.toMatchObject({ isError: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'inspect_closeout', preserve_dirty_worktree: true },
    { action: 'request_control', intent: 'restore' },
    { action: 'request_control', intent: 'cancel', after_delivery: true },
    { action: 'request_control', intent: 'closeout', after_delivery: true, confirmation_id: 'other' },
    { action: 'request_control', intent: 'closeout', retain: true },
    { action: 'request_control', intent: 'closeout', ...binding },
    { action: 'reply_scope', message_kind: 'closeout', input_ids: ['a'] },
    { action: 'reply_scope', message_kind: 'chat', input_ids: Array.from({ length: 25 }, (_, i) => String(i)) },
    { action: 'cancel_execution', activity_id: binding.activity_id },
    { action: 'continue', ...binding, message: 'hello', input_ids: [''] },
  ])('rejects invalid $action before reaching the activity', async command => {
    const { invoke, execute } = setup();
    await expect(invoke(command)).resolves.toMatchObject({ isError: true });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('buddy_activity surface gate', () => {
  async function toolNames(available: boolean) {
    const server = createXdtHelperMcpServer({
      buddyActivity: vi.fn(async () => ({ ok: true })),
      buddyActivityAvailable: async () => available,
    }, { agentKind: 'codex', workingDir: '/tmp', sessionId: 'sess-1' });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'buddy-activity-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const listed = await client.callTool({ name: 'list_tools', arguments: { category: 'handoff' } });
      const content = listed.content as Array<{ type: string; text?: string }>;
      const payload = JSON.parse(content[0]?.text ?? '{}') as { tools?: Array<{ name: string }> };
      return (payload.tools ?? []).map(tool => tool.name);
    } finally {
      await client.close();
      await server.close();
    }
  }

  it('hides buddy_activity from ordinary buddy sessions', async () => {
    expect(await toolNames(false)).not.toContain('buddy_activity');
  });

  it('keeps buddy_activity available for Agent Bot sessions', async () => {
    expect(await toolNames(true)).toContain('buddy_activity');
  });
});

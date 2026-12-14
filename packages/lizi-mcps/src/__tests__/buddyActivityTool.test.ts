import { describe, expect, it, vi } from 'vitest';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerBuddyActivityTool } from '../xdt-helper/buddy_activity.js';

function setup() {
  const registry = new XdtHelperToolRegistry();
  const context = { agentKind: 'codex', workingDir: '/tmp', sessionId: 'lane' };
  const execute = vi.fn(async () => ({ ok: true, staged: true }));
  registerBuddyActivityTool(registry, () => context, execute);
  return { execute, context, invoke: (args: Record<string, unknown>) => registry.call('buddy_activity', args) };
}

const binding = { activity_id: '11111111-1111-4111-a111-111111111111', expected_revision: 7 };

describe('Agent Bot activity commands', () => {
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

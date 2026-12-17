import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { registerSessionCloseoutTool } from '../xdt-helper/session_closeout.js';

function setup() {
  const registry = new XdtHelperToolRegistry();
  const context = { agentKind: 'codex', workingDir: '/tmp', sessionId: 'execution' };
  const execute = vi.fn(async () => ({ ok: true, goal_status: 'completed' as const }));
  registerSessionCloseoutTool(registry, () => context, execute);
  return { execute, context, invoke: (args: Record<string, unknown>) => registry.call('session_closeout', args) };
}

describe('session_closeout tool', () => {
  it.each([
    { goal_status: 'completed', summary: 'Goal verified and temporary files removed' },
    { goal_status: 'incomplete', retained_note: 'Waiting for the user to confirm scope' },
  ])('forwards a valid $goal_status review decision', async command => {
    const { invoke, context, execute } = setup();
    const result = await invoke(command);
    expect(result.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledWith(context, command);
  });

  it.each([
    {},
    { goal_status: 'done' },
    { goal_status: 'completed', unexpected: true },
    { goal_status: 'incomplete', retained_note: '' },
  ])('rejects invalid closeout decision %j before reaching the host', async command => {
    const { invoke, execute } = setup();
    await expect(invoke(command)).resolves.toMatchObject({ isError: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it('is hidden unless the active idle closeout review allows it', async () => {
    async function toolNames(available: boolean) {
      const server = createXdtHelperMcpServer({
        sessionCloseout: vi.fn(async () => ({ ok: true })),
        sessionCloseoutAvailable: () => available,
      }, { agentKind: 'codex', workingDir: '/tmp', sessionId: 'execution' });
      const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'session-closeout-test', version: '0.0.0' });
      await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
      try {
        const listed = await client.callTool({ name: 'list_tools', arguments: { category: 'control' } });
        const content = listed.content as Array<{ type: string; text?: string }>;
        const payload = JSON.parse(content[0]?.text ?? '{}') as { tools?: Array<{ name: string }> };
        return (payload.tools ?? []).map(tool => tool.name);
      } finally {
        await client.close();
        await server.close();
      }
    }
    expect(await toolNames(false)).not.toContain('session_closeout');
    expect(await toolNames(true)).toContain('session_closeout');
  });
});

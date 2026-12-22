import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  sessionUpdates: [] as Array<{ patch: Record<string, unknown> }>,
  profileUpdates: [] as Array<{ patch: Record<string, unknown> }>,
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            leftJoin: () => ({
              leftJoin: () => ({ where: () => Promise.resolve(state.rows) }),
            }),
          }),
        }),
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            if ((table as { __table?: string })?.__table === 'sessions') state.sessionUpdates.push({ patch });
            else state.profileUpdates.push({ patch });
            return Promise.resolve();
          },
        }),
      }),
    },
  }),
}));

vi.mock('../../localDb/schema.js', () => ({
  sessions: { __table: 'sessions' },
  botProfiles: { __table: 'botProfiles' },
  botProfileVersions: { __table: 'botProfileVersions' },
  botSessionLinks: { __table: 'botSessionLinks' },
}));

const unbind = vi.hoisted(() => vi.fn());
vi.mock('../../model-groups/sessionBindings.js', () => ({ unbindModelGroupSession: unbind }));

import { migrateAgentBotMainChatModel, readLegacyAgentBotRouterModels } from '../agentBotMainChatModelMigration';
import { planAgentBotMainChatModelMigration } from '../agentBotMainChatModelMigrationCore';

const roots: string[] = [];
const tempRoot = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-bot-main-chat-migration-'));
  roots.push(root);
  return root;
};

beforeEach(() => {
  state.rows = [];
  state.sessionUpdates = [];
  state.profileUpdates = [];
  unbind.mockReset();
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe('Agent Bot main-chat model migration', () => {
  it('migrates the legacy main-chat model to the canonical session and clears legacy profile routes', () => {
    const plan = planAgentBotMainChatModelMigration({
      legacyRoutes: {
        'bot-a': { harness: 'claude', providerId: 'magpie', model: 'qoder-cn/dfmodel', effort: 'high', fastMode: false },
      },
      bots: [{
        botId: 'bot-a',
        currentVersion: 56,
        capabilities: {
          workMode: 'agent-duplex',
          harness: 'acp',
          model: 'claude-opus-5-5',
          providerId: 'acp-plugin:_ns__local__antigravity-personalization-dev:agy',
          effort: 'medium',
          fastMode: false,
          modelGroup: '21e9da68-7cef-480c-afb3-cf96b3e23acb',
          modelChain: [{
            harness: 'acp', model: 'claude-opus-5-5',
            providerId: 'acp-plugin:_ns__local__antigravity-personalization-dev:agy',
            effort: 'medium', fastMode: false, modelGroup: '21e9da68-7cef-480c-afb3-cf96b3e23acb',
          }],
          modelChainOverride: [{
            harness: 'acp', model: 'claude-opus-5-5',
            providerId: 'acp-plugin:_ns__local__antigravity-personalization-dev:agy',
            effort: 'medium', fastMode: false, modelGroup: '21e9da68-7cef-480c-afb3-cf96b3e23acb',
          }],
          modelOverride: { model: 'claude-opus-5-5', providerId: 'acp-plugin:_ns__local__antigravity-personalization-dev:agy', effort: 'medium', fastMode: false },
        },
        session: {
          sessionId: 'canonical-a', agentKind: 'codex', model: 'gpt-6.1-sol',
          providerId: 'openai', effort: 'high', fastMode: false,
        },
      }, {
        botId: 'bot-b',
        currentVersion: 3,
        capabilities: {
          workMode: 'agent-duplex', harness: 'codex', model: 'gpt-6.2-sol', providerId: 'openai',
          effort: 'high', fastMode: false,
          modelChain: [{ harness: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', effort: 'high', fastMode: false }],
          modelChainOverride: null, modelOverride: null,
        },
        session: {
          sessionId: 'canonical-b', agentKind: 'codex', model: 'gpt-6.2-sol',
          providerId: 'openai', effort: 'high', fastMode: false,
        },
      }],
    });
    expect(plan.sessionUpdates).toEqual([{
      botId: 'bot-a',
      sessionId: 'canonical-a',
      route: { harness: 'claude', providerId: 'magpie', model: 'qoder-cn/dfmodel', effort: 'high', fastMode: false },
    }]);
    expect(plan.profileUpdates).toHaveLength(1);
    const cleaned = JSON.parse(plan.profileUpdates[0]!.capabilitiesJson);
    expect(cleaned).toMatchObject({
      workMode: 'agent-duplex',
      harness: 'claude',
      model: 'qoder-cn/dfmodel',
      providerId: 'magpie',
      effort: 'high',
      fastMode: false,
      modelChain: [{ harness: 'claude', providerId: 'magpie', model: 'qoder-cn/dfmodel', effort: 'high', fastMode: false }],
    });
    expect(cleaned).not.toHaveProperty('modelGroup');
  });

  it('removes the legacy router file, updates the canonical session, and leaves task dispatch settings alone', async () => {
    const root = await tempRoot();
    const legacyFile = path.join(root, 'agent-bot-router-model-settings.json');
    const dispatchFile = path.join(root, 'bot-dispatch-model-settings.json');
    await fs.writeFile(legacyFile, JSON.stringify({
      bots: { 'bot-a': { harness: 'claude', providerId: 'magpie', model: 'qoder-cn/dfmodel', effort: 'high', fastMode: false } },
    }));
    const dispatchSettings = JSON.stringify({ modelChain: [{ modelGroup: 'task-group', harness: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', effort: '', fastMode: false }] });
    await fs.writeFile(dispatchFile, dispatchSettings);
    state.rows = [{
      botId: 'bot-a',
      status: 'active',
      currentVersion: 56,
      capabilitiesJson: JSON.stringify({
        workMode: 'agent-duplex',
        modelGroup: '21e9da68-7cef-480c-afb3-cf96b3e23acb',
        modelChain: [{ harness: 'acp', model: 'claude-opus-5-5', providerId: 'acp-plugin:old:agy', effort: 'medium', fastMode: false, modelGroup: '21e9da68-7cef-480c-afb3-cf96b3e23acb' }],
        taskModelOverride: { harness: 'codex', model: 'task-model', providerId: 'openai', effort: '', fastMode: false },
      }),
      sessionId: 'canonical-a',
      agentKind: 'codex',
      model: 'gpt-6.1-sol',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    }];
    const onProfileChanged = vi.fn();
    const onSessionPatched = vi.fn();
    await migrateAgentBotMainChatModel({ ownerRoot: root, onProfileChanged, onSessionPatched });
    expect(state.sessionUpdates).toHaveLength(1);
    expect(state.sessionUpdates[0]!.patch).toMatchObject({
      agentKind: 'cc', model: 'qoder-cn/dfmodel', providerId: 'magpie', effort: 'high', fastMode: false,
      scheduledModelBaseline: null, pendingModelChoice: null,
    });
    expect(unbind).toHaveBeenCalledWith('canonical-a');
    expect(onSessionPatched).toHaveBeenCalledWith('canonical-a', expect.objectContaining({ model: 'qoder-cn/dfmodel' }));
    expect(state.profileUpdates).toHaveLength(1);
    const cleaned = JSON.parse(String(state.profileUpdates[0]!.patch.capabilitiesJson));
    expect(cleaned).toMatchObject({
      harness: 'claude', model: 'qoder-cn/dfmodel', providerId: 'magpie', effort: 'high', fastMode: false,
      taskModelOverride: { harness: 'codex', model: 'task-model', providerId: 'openai', effort: '', fastMode: false },
    });
    expect(cleaned).not.toHaveProperty('modelGroup');
    expect(onProfileChanged).toHaveBeenCalledWith('bot-a');
    expect(await fs.readFile(dispatchFile, 'utf8')).toBe(dispatchSettings);
    await expect(fs.access(legacyFile)).rejects.toThrow();
    expect(await readLegacyAgentBotRouterModels(root)).toEqual({ exists: false, valid: true, bots: {} });
  });
});

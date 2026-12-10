import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import type { CreateSessionOptions, Maker } from '@cindy/maker-core';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionStart } from './companion-start.ts';
import {
  BUDDY_HANDOFF_RULES_FILE_NAME,
  parseStoredBuddyHandoffRules,
} from '../../../desktop/src/main/host-settings/buddyHandoffRulesCore.js';
import { isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { activeDataOwnerId } from '../../../desktop/src/main/ownerContext.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { applyTeammateTemplate, officialHandoffSkillContent } from '../../../desktop/src/main/maker-ipc/botProjectTemplate.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import type { MakerSessionCreateOpts } from '../../../desktop/src/main/maker-ipc/sessionRequest.js';

test('Host createHostCompanionStart reads owner handoff rules and handles official hand-off skill loading', async t => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'host-handoff-'));
  const ownerId = 'owner-host-handoff';
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, ownerId);
  t.after(async () => {
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    rmSync(profile, { recursive: true, force: true });
  });

  const readRulesFromHost = () => (
    isAppSessionBoundaryPending() || !activeDataOwnerId()
      ? null
      : parseStoredBuddyHandoffRules(readAtomicFileSync(ownerScopedUserDataPath(BUDDY_HANDOFF_RULES_FILE_NAME)))
  );

  const accountRule = 'Host account convention: keep user wording verbatim.';
  atomicWriteFileSync(ownerScopedUserDataPath(BUDDY_HANDOFF_RULES_FILE_NAME), JSON.stringify({
    version: 1,
    rules: accountRule,
    updatedAt: Date.now(),
  }), { durable: true });

  const botId = 'cindy-host-test';
  const sessionId = randomUUID();
  const channelSessionId = randomUUID();
  const workingDir = teammateWorkspaceDir(ownerScopedUserDataPath(), botId);
  const now = Date.now();
  await applyTeammateTemplate(workingDir, 'Cindy');

  await db.drizzle.insert(sessions).values([
    { id: sessionId, title: 'Cindy', source: 'bot', workingDir, projectDir: workingDir, workspaceKind: 'project', agentKind: 'pi', model: 'm', createdAt: now, updatedAt: now },
    { id: channelSessionId, title: 'Feishu', source: 'bot', workingDir, projectDir: workingDir, workspaceKind: 'project', agentKind: 'codex', model: 'm', createdAt: now, updatedAt: now },
  ]).run();
  await db.drizzle.insert(botProfiles).values({
    id: botId, displayName: 'Cindy', description: 'Host test buddy', status: 'active', currentVersion: 1, canonicalSessionId: sessionId, createdAt: now, updatedAt: now,
  }).run();
  await db.drizzle.insert(botProfileVersions).values({
    id: randomUUID(), botId, version: 1, identitySource: 'You are Cindy.', capabilitiesJson: JSON.stringify({ projectMode: true, memory: true }), createdAt: now,
  }).run();
  await db.drizzle.insert(botSessionLinks).values([
    { id: randomUUID(), botId, sessionId, profileVersion: 1, role: 'canonical', routeKey: null, createdAt: now },
    { id: randomUUID(), botId, sessionId: channelSessionId, profileVersion: 1, role: 'channel', routeKey: 'im:feishu:chat:1', createdAt: now },
  ]).run();

  const companion = createHostCompanionStart({
    getMaker: () => ({ listAgentSkills: async () => ({ skills: [] }) }) as unknown as Pick<Maker, 'listAgentSkills'>,
    memoryIndex: async () => '',
    getUserName: () => 'Tester',
    readAccountHandoffRules: readRulesFromHost,
    providers: () => [],
    managedSkills: async () => [],
    builtinNames: () => [],
    customServers: async () => [],
    authority: () => true,
    reconcile: async () => null,
  });

  for (const [id, agentKind] of [[sessionId, 'pi'], [channelSessionId, 'codex']] as const) {
    const opts: CreateSessionOptions = { id, agentKind, workingDir, model: 'm' };
    const check = await companion.prepare(id, opts);
    assert.ok(check);
    await companion.hydrate(id, opts, check);
    const hydrated = opts as MakerSessionCreateOpts;
    assert.match(hydrated.botProfileContextPrompt ?? '', /## Task handoff/);
    assert.match(hydrated.botProfileContextPrompt ?? '', /official `hand-off` skill/);
    assert.doesNotMatch(hydrated.botProfileContextPrompt ?? '', /Task handoff and execution policy/);
    assert.match(hydrated.botProfileContextPrompt ?? '', /### Account handoff rules/);
    assert.match(hydrated.botProfileContextPrompt ?? '', new RegExp(accountRule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  rmSync(path.join(workingDir, '.agents', 'skills', 'hand-off'), { recursive: true, force: true });
  const fallbackId = sessionId;
  const fallbackOpts: CreateSessionOptions = { id: fallbackId, agentKind: 'codex', workingDir, model: 'm' };
  const fallbackCheck = await companion.prepare(fallbackId, fallbackOpts);
  assert.ok(fallbackCheck);
  await companion.hydrate(fallbackId, fallbackOpts, fallbackCheck);
  const hydratedFallback = fallbackOpts as MakerSessionCreateOpts;
  const handoffSkill = hydratedFallback.botRuntimeProfile?.skillPolicy.ownSkills?.find(item => item.name === 'hand-off');
  assert.ok(handoffSkill, 'expected official hand-off fallback mount when missing from workspace');
  assert.equal(readAtomicFileSync(handoffSkill.filePath!), officialHandoffSkillContent());

  configureHostOwner({ userDataDir: profile, ownerId: null });
  assert.equal(readRulesFromHost(), null);
});

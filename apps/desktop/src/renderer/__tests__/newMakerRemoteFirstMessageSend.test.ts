import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const source = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'NewMakerDraftRoute.tsx'),
  'utf8',
).replace(/\r\n/g, '\n');

const handoffSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'remoteSessionHandoff.ts'),
  'utf8',
).replace(/\r\n/g, '\n');

describe('NewMakerDraftRoute remote first-message send', () => {
  const remoteFence = source.lastIndexOf(
    'const remoteSendWorkingDir = created.workDir ?? remoteWorkingDir;',
  );
  const remoteSend = source.indexOf(
    'const accepted = await deliverRecoverableHandoff(remoteSessionId, () => makerChatStore.sendMessage(',
    remoteFence,
  );
  const remotePending = source.indexOf('setPending(remoteSessionId, {', remoteFence);
  const remoteNavigate = source.lastIndexOf('navigate(`/cc-agent/${presetSessionId}`', remoteFence);

  it('hands ordinary remote text to the store outbox even when the preview route has already been left', () => {
    expect(remoteFence).toBeGreaterThan(-1);
    expect(remoteSend).toBeGreaterThan(remoteFence);
    expect(remoteNavigate).toBeGreaterThan(-1);
    expect(remoteNavigate).toBeLessThan(remoteSend);
    expect(remotePending).toBeGreaterThan(remoteSend);
    const direct = source.slice(remoteSend, remotePending);
    const holdDraft = direct.indexOf('holdComposerDraftForSend(remoteDraftKey, sourceDraft)');
    expect(holdDraft).toBeGreaterThan(direct.indexOf('onRemoteOptimisticDraftQueued: () => {'));
    expect(holdDraft).toBeLessThan(direct.indexOf('clearSubmittedDraft()'));
    expect(direct).toMatch(/failedPreview\(\);\s*return;\s*\}\s*rememberRecoverableHandoff\(/);
  });

  it('keeps collaboration and slash-command first messages on the SessionView handoff', () => {
    const gate = source.slice(remoteFence, remoteSend);
    expect(gate).toContain('!shouldEnableCollab && !remoteSlashFirst && !!remoteSendWorkingDir');
    expect(gate).toContain('|| !!leadingSlashInvocation(message);');
    expect(gate).not.toContain("capabilityAgentKind === 'pi' && !!leadingSlashInvocation(message)");
    expect(gate).not.toContain('await rewritePiSkillMessageForSend(');
    expect(gate).toContain('if (remoteDirectSend && remoteSendWorkingDir) {');
  });

  it('seeds the chat runtime from the submitted args before the pre-hydration send', () => {
    const seed = source.indexOf('makerChatStore.setSessionRuntime(remoteSessionId, {', remoteFence);
    expect(seed).toBeGreaterThan(remoteFence);
    expect(seed).toBeLessThan(remoteSend);
    const seedBlock = source.slice(seed, source.indexOf('});', seed));
    expect(seedBlock).toContain('agentKind: createArgs.agentKind');
    expect(seedBlock).toContain('sessionProviderId: createArgs.providerId ?? null');
  });

  it('registers the session topic subscription in the outbox preflight, not before navigate', () => {
    const preflight = source.indexOf('beforeEnqueue: async () => {', remoteSend);
    const subscribe = source.indexOf(
      'await ensureActiveRemoteSessionSubscription(deviceId, remoteSessionId);',
      preflight,
    );
    expect(preflight).toBeGreaterThan(remoteSend);
    expect(preflight).toBeGreaterThan(remoteNavigate);
    expect(subscribe).toBeGreaterThan(preflight);
    expect(source.slice(remoteFence, remoteSend)).not.toContain('deviceLink.subscribe(');
    expect(source.slice(preflight, remotePending)).not.toContain('deviceLink.subscribe(');
  });

  it('restores an undelivered first message and withdraws both sidebar overlays', () => {
    const failure = source.indexOf('onRemoteOptimisticFailure: (clientId) => {', remoteSend);
    const block = source.slice(failure, remotePending);
    expect(failure).toBeGreaterThan(remoteSend);
    expect(source.slice(remoteFence, remoteSend)).toContain('const remoteDraftKey = sessionComposerDraftKey(remoteSessionId, deviceId);');
    expect(block).toContain('restoreRemoteOptimisticDraft(remoteDraftKey, { ...recoveryFragment(), clientId });');
    expect(block).toContain('remoteProjectsStore.clearPendingTitlePreview(remoteSessionId)');
    expect(block).toContain('remoteProjectsStore.clearPendingFirstSend(remoteSessionId)');
  });

  it('marks the first send only for the direct path, before the provisional row and refresh land', () => {
    const mark = handoffSource.indexOf(
      'if (p.markFirstSend) remoteProjectsStore.setPendingFirstSend(p.remoteSessionId, p.nowIso);',
    );
    const provisional = handoffSource.indexOf('buildProvisionalRemoteSession({', mark);
    const refresh = handoffSource.indexOf('void refreshRemoteDeviceSessions(', mark);
    expect(mark).toBeGreaterThan(-1);
    expect(provisional).toBeGreaterThan(mark);
    expect(refresh).toBeGreaterThan(mark);

    const sendCommit = source.slice(
      source.indexOf('commitRemoteSessionHandoff({', remoteFence),
      source.indexOf("logTag: 'draft send'", remoteFence) + 120,
    );
    expect(sendCommit).toContain('markFirstSend: remoteDirectSend');
    const goalCommit = source.slice(
      source.indexOf("logTag: 'draft goal'") - 400,
      source.indexOf("logTag: 'draft goal'") + 40,
    );
    expect(goalCommit).not.toContain('markFirstSend');
  });

  it('withdraws the first-send mark on direct failure without enqueueing a view handoff', () => {
    const failedPreview = source.slice(
      source.indexOf('failedPreview = () => {', remoteFence),
      source.indexOf('const rehydratedFiles = await attachmentCopy;', remoteFence),
    );
    expect(failedPreview).toContain('restoreRemoteOptimisticDraft(remoteDraftKey, recoveryFragment())');
    expect(failedPreview).toContain('remoteProjectsStore.clearPendingFirstSend(remoteSessionId)');
    expect(source.slice(remoteSend, remotePending)).toMatch(/failedPreview\(\);\s*return;\s*\}\s*rememberRecoverableHandoff\(/);
  });
});

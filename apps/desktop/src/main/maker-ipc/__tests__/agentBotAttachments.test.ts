import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildMakerUserMessage, type AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  agentBotAttachmentBody,
  agentBotAttachmentIdentity,
  agentBotAttachmentSummary, agentBotMaterialScope, agentBotQuoteFiles,
  prepareAgentBotSendFiles,
  readAgentBotInputBody,
  readAgentBotSendFiles,
} from '../agentBotAttachments.js';

const imageUrl = 'cindy-media://blobs/screenshot.png';
const inline = {
  id: 'screenshot', name: 'screenshot.png', category: 'image', ext: '.png',
  path: 'clipboard://screenshot', mimeType: 'image/png', size: 4, base64: 'Ynl0ZQ==',
};

describe('Agent Bot owner attachments', () => {
  it.each(['', 'Look at the screenshot'])('restores the image as native input from a persisted message with text %j', async text => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-bot-attachments-'));
    try {
      const filePath = path.join(directory, 'screenshot.png');
      const storeImage = vi.fn(async (source: { buffer: Buffer } | { filePath: string }) => {
        if (!('buffer' in source)) throw new Error('Expected inline bytes');
        await writeFile(filePath, source.buffer);
        return imageUrl;
      });
      const requested = readAgentBotSendFiles([inline]);
      const identity = agentBotAttachmentIdentity(requested);
      const files = await prepareAgentBotSendFiles(requested, { resolve: () => filePath, storeImage });
      expect(storeImage).toHaveBeenCalledExactlyOnceWith({ buffer: Buffer.from('byte') }, 'image/png');
      const json = JSON.stringify({ text, activityRootId: 'original-activity', ...agentBotAttachmentBody(files, identity) });
      expect(json).not.toContain(inline.base64);
      expect(JSON.parse(json).images).toEqual([{ url: imageUrl, mimeType: 'image/png', originalName: inline.name }]);
      const restored = readAgentBotInputBody(json);
      expect(restored).toMatchObject({ activityRootId: 'original-activity', duplexAttachmentIdentity: identity });
      expect(agentBotAttachmentSummary(json)).toBe(inline.name);
      const queued = {
        text, files: restored.duplexAttachments,
        chatMessage: { clientId: 'screenshot', role: 'user', content: text, createdAt: '2026-12-07T00:00:00Z' },
      } as AgentInputQueuedMessage;
      expect(buildMakerUserMessage(queued)).toEqual({
        type: 'user',
        content: [
          ...(text ? [{ type: 'text', text }] : []),
          { type: 'image', path: imageUrl, mimeType: 'image/png', pathOrigin: 'desktop-host' },
        ],
      });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it('binds quoted files by reference even when several inputs use the same file id', () => {
    const content = JSON.stringify({ duplexAttachments: [inline, { ...inline, id: 'other' }] });
    const target = { rootId: 'a', state: 'running' as const, attachmentIds: ['input:other'], useQuote: false };
    const meta = { rootId: 'a', state: 'completed' as const, surface: 'agent-duplex' as const,
      targets: [target, { ...target, rootId: 'b', attachmentIds: ['input:screenshot'] }] };
    expect(agentBotMaterialScope(meta, target).readQuote).toBe(false);
    expect(agentBotQuoteFiles(content, meta, target)).toEqual([]);
    expect(agentBotQuoteFiles(content, meta, { ...target, attachmentIds: ['quote:other', 'quote:screenshot'] }).map(f => f.id))
      .toEqual(['other']);
    expect(agentBotQuoteFiles(content, meta, { ...target, rootId: 'c', attachmentIds: ['quote:screenshot'] })).toEqual([]);
    expect(() => readAgentBotSendFiles([inline, inline])).toThrow();
  });

  it('rejects off-host references and distinguishes retries of different attachment bytes', () => {
    expect(() => readAgentBotSendFiles([{ ...inline, url: 'https://example.test/private.png' }])).toThrow();
    expect(agentBotAttachmentIdentity(readAgentBotSendFiles([inline])))
      .not.toEqual(agentBotAttachmentIdentity(readAgentBotSendFiles([{ ...inline, base64: 'bmV3' }])));
    expect(readAgentBotInputBody('historical plain text')).toEqual({});
    expect(readAgentBotInputBody('{"text":"historical","duplexAttachments":true}')).toEqual({ text: 'historical' });
    expect(agentBotAttachmentBody([])).toEqual({});
  });

  it('preserves the local file path and rejects a disappeared file before admission', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-bot-files-'));
    try {
      const filePath = path.join(directory, 'report.pdf');
      await writeFile(filePath, 'sample');
      const input = readAgentBotSendFiles([
        { id: 'pdf', name: 'report.pdf', category: 'pdf', ext: '.pdf', path: filePath, mimeType: 'application/pdf', size: 6 },
      ]);
      const io = { resolve: vi.fn(), storeImage: vi.fn() };
      const files = await prepareAgentBotSendFiles(input, io);
      expect(agentBotAttachmentBody(files)).toMatchObject({ images: [], files: [{ name: 'report.pdf', path: filePath }] });
      expect(io.storeImage).not.toHaveBeenCalled();
      await rm(filePath);
      await expect(prepareAgentBotSendFiles(input, io)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});

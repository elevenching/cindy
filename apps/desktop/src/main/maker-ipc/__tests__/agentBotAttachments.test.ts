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
  prepareAgentBotVisionAttachments,
  readAgentBotInputBody,
  readAgentBotSendFiles,
  selectAgentBotAttachmentsFromSources,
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

  it('delivers clipboard PNG bytes when vision is enabled and reports explicit reasons when unavailable', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-bot-vision-'));
    try {
      const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
      const clipPath = path.join(directory, 'clipboard-1.png');
      const svgPath = path.join(directory, 'vector.svg');
      const largePath = path.join(directory, 'large.png');
      const pdfPath = path.join(directory, 'doc.pdf');
      await writeFile(clipPath, pngBytes);
      await writeFile(svgPath, '<svg/>');
      await writeFile(largePath, Buffer.alloc(64));
      await writeFile(pdfPath, 'pdf');

      const map: Record<string, string> = {
        'cindy-media://blobs/clip.png': clipPath,
        'cindy-media://blobs/missing.png': path.join(directory, 'missing.png'),
        'cindy-media://blobs/vector.svg': svgPath,
        'cindy-media://blobs/large.png': largePath,
      };
      const content = JSON.stringify({
        duplexAttachments: [
          { id: 'clip', name: 'clipboard-1.png', category: 'image', ext: '.png', path: '', mimeType: 'image/png', size: pngBytes.length, url: 'cindy-media://blobs/clip.png' },
          { id: 'missing', name: 'missing.png', category: 'image', ext: '.png', path: '', mimeType: 'image/png', size: 10, url: 'cindy-media://blobs/missing.png' },
          { id: 'svg', name: 'vector.svg', category: 'image', ext: '.svg', path: '', mimeType: 'image/svg+xml', size: 6, url: 'cindy-media://blobs/vector.svg' },
          { id: 'large', name: 'large.png', category: 'image', ext: '.png', path: '', mimeType: 'image/png', size: 64, url: 'cindy-media://blobs/large.png' },
          { id: 'pdf', name: 'doc.pdf', category: 'pdf', ext: '.pdf', path: pdfPath, mimeType: 'application/pdf', size: 3 },
        ],
      });

      const visionOn = await prepareAgentBotVisionAttachments(content, 'input', url => map[url] ?? '', {
        visionEnabled: true,
        maxBytes: 32,
      });
      expect(visionOn.visionImages).toEqual([{ mimeType: 'image/png', data: pngBytes.toString('base64') }]);
      expect(visionOn.attachments).toEqual([
        { id: 'input:clip', name: 'clipboard-1.png', type: 'image/png', available: true, visionDelivered: true },
        { id: 'input:missing', name: 'missing.png', type: 'image/png', available: false, visionDelivered: false, visionUnavailableReason: 'blob_missing' },
        { id: 'input:svg', name: 'vector.svg', type: 'image/svg+xml', available: true, visionDelivered: false, visionUnavailableReason: 'unsupported_format' },
        { id: 'input:large', name: 'large.png', type: 'image/png', available: true, visionDelivered: false, visionUnavailableReason: 'too_large' },
        { id: 'input:pdf', name: 'doc.pdf', type: 'application/pdf', available: true },
      ]);

      const visionOff = await prepareAgentBotVisionAttachments(content, 'input', url => map[url] ?? '', {
        visionEnabled: false,
      });
      expect(visionOff.visionImages).toEqual([]);
      expect(visionOff.attachments[0]).toEqual({
        id: 'input:clip', name: 'clipboard-1.png', type: 'image/png', available: true, visionDelivered: false, visionUnavailableReason: 'model_no_image',
      });

      const readFailed = await prepareAgentBotVisionAttachments(content, 'input', url => map[url] ?? '', {
        visionEnabled: true,
        readBytes: async () => { throw new Error('disk read error'); },
      });
      expect(readFailed.visionImages).toEqual([]);
      expect(readFailed.attachments[0]).toMatchObject({ visionDelivered: false, visionUnavailableReason: 'read_failed' });

      const capped = await prepareAgentBotVisionAttachments(content, 'input', url => map[url] ?? '', {
        visionEnabled: true,
        maxImages: 0,
      });
      expect(capped.visionImages).toEqual([]);
      expect(capped.attachments[0]).toMatchObject({ visionDelivered: false, visionUnavailableReason: 'too_many_images' });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it('resolves multi-turn attachmentSources without broadcasting unrelated files and reports missing IDs', () => {
    const fileA = { id: 'clip-a', name: 'clipboard-a.png', category: 'image' as const, ext: '.png', path: '', mimeType: 'image/png', size: 10, url: 'cindy-media://blobs/a.png' };
    const fileB = { id: 'clip-b', name: 'clipboard-b.png', category: 'image' as const, ext: '.png', path: '', mimeType: 'image/png', size: 11, url: 'cindy-media://blobs/b.png' };
    const unrelated = { id: 'clip-x', name: 'clipboard-x.png', category: 'image' as const, ext: '.png', path: '', mimeType: 'image/png', size: 12, url: 'cindy-media://blobs/x.png' };
    const meta = { rootId: 'goal-1', state: 'running' as const, surface: 'agent-duplex' as const };
    const target = {
      rootId: 'goal-1',
      state: 'running' as const,
      attachmentIds: ['input:clip-b', 'input:clip-a'],
      attachmentSources: { 'input:clip-a': 'turn-1' },
    };
    const resolved = selectAgentBotAttachmentsFromSources({
      currentContent: JSON.stringify({ duplexAttachments: [fileB] }),
      currentInputId: 'turn-3',
      historicalByMessageId: new Map([['turn-1', JSON.stringify({ duplexAttachments: [fileA, unrelated] })]]),
    }, target, meta);
    expect(resolved.missingIds).toEqual([]);
    expect(resolved.files.map(f => f.id)).toEqual(['clip-b', 'clip-a']);

    const missing = selectAgentBotAttachmentsFromSources({
      currentContent: JSON.stringify({ duplexAttachments: [fileB] }),
      currentInputId: 'turn-3',
      historicalByMessageId: new Map(),
    }, { ...target, attachmentIds: ['input:clip-b', 'input:clip-a', 'input:forged'] }, meta);
    expect(missing.missingIds).toEqual(['input:clip-a', 'input:forged']);

    const legacy = selectAgentBotAttachmentsFromSources({
      currentContent: JSON.stringify({ duplexAttachments: [fileB] }),
      currentInputId: 'turn-3',
    }, { rootId: 'goal-1', state: 'running', attachmentIds: ['input:clip-b'] }, meta);
    expect(legacy.missingIds).toEqual([]);
    expect(legacy.files.map(f => f.id)).toEqual(['clip-b']);
  });
});

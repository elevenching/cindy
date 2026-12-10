import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractHandoffSourceAttachments } from '../handoffSourceAttachments';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

describe('extractHandoffSourceAttachments', () => {
  let tempDir = '';

  afterEach(async () => {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
    tempDir = '';
  });

  it('collects authorized images and files across active turn, persisted request, and 1-hop replyQuote without duplicating', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-attach-'));
    const allowedHash = hash('allowed-image');
    const quotedAssistantHash = hash('quoted-assistant-image');
    const unauthorizedHash = hash('unauthorized-image');

    const allowedImgPath = path.join(tempDir, `${allowedHash}.png`);
    const quotedImgPath = path.join(tempDir, `${quotedAssistantHash}.webp`);
    const unauthorizedImgPath = path.join(tempDir, `${unauthorizedHash}.png`);
    const cacheImgPath = path.join(tempDir, 'cached.png');
    const docPath = path.join(tempDir, 'notes.md');
    const missingPath = path.join(tempDir, 'missing.txt');

    await Promise.all([
      fs.writeFile(allowedImgPath, Buffer.from('png-allowed')),
      fs.writeFile(quotedImgPath, Buffer.from('webp-quoted')),
      fs.writeFile(unauthorizedImgPath, Buffer.from('png-secret')),
      fs.writeFile(cacheImgPath, Buffer.from('png-cache')),
      fs.writeFile(docPath, Buffer.from('# Handoff notes\n')),
    ]);

    const allowedUrl = `cindy-media://blobs/${allowedHash}.png`;
    const quotedAssistantUrl = `cindy-media://blobs/${quotedAssistantHash}.webp`;
    const unauthorizedUrl = `cindy-media://blobs/${unauthorizedHash}.png`;
    const validCacheUrl = 'xdt-image://sess-main/cached.png';
    const foreignCacheUrl = 'xdt-image://sess-other/cached.png';

    const rows = new Map<string, { content: string; role: string }>([
      [
        'msg-req',
        {
          role: 'user',
          content: JSON.stringify({
            text: '看这张截图',
            images: [
              { url: allowedUrl, mimeType: 'image/png', originalName: 'right-tab.png' },
              { url: unauthorizedUrl, mimeType: 'image/png', originalName: 'secret.png' },
              { url: foreignCacheUrl, mimeType: 'image/png', originalName: 'foreign.png' },
            ],
            files: [
              { name: 'notes.md', path: docPath },
              { name: 'missing.txt', path: missingPath },
              { name: '../evil.txt', path: docPath },
            ],
            replyQuote: { clientId: 'msg-quoted-assistant', role: 'assistant', excerpt: '对比见图' },
          }),
        },
      ],
      [
        'msg-quoted-assistant',
        {
          role: 'assistant',
          content: JSON.stringify(`对比见图 ![diff](${quotedAssistantUrl})`),
        },
      ],
    ]);

    const files = await extractHandoffSourceAttachments({
      sessionId: 'sess-main',
      requestClientId: 'msg-req',
      activeFiles: [
        {
          id: 'active-1',
          name: 'right-tab.png',
          originalName: 'right-tab.png',
          path: '',
          pathOrigin: 'desktop-host',
          url: allowedUrl,
          ext: '.png',
          size: 11,
          category: 'image',
          mimeType: 'image/png',
          annotated: true,
          annotationRegions: [{ x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.6 }],
        },
        {
          id: 'active-cache',
          name: 'cached.png',
          path: '',
          url: validCacheUrl,
          ext: '.png',
          size: 9,
          category: 'image',
          mimeType: 'image/png',
        },
      ],
      readMessageRow: async (clientId) => rows.get(clientId) ?? null,
      sessionCanReadBlob: async (blobHash, sid) =>
        sid === 'sess-main' && (blobHash === allowedHash || blobHash === quotedAssistantHash),
      resolveMediaPath: (url) => {
        if (url === allowedUrl) return allowedImgPath;
        if (url === quotedAssistantUrl) return quotedImgPath;
        if (url === unauthorizedUrl) return unauthorizedImgPath;
        if (url === validCacheUrl || url === foreignCacheUrl) return cacheImgPath;
        return null;
      },
      statFile: async (filePath) =>
        fs.stat(filePath).then((stat) => ({ isFile: stat.isFile(), size: stat.size }), () => null),
    });

    expect(files.map((item) => ({
      name: item.name,
      category: item.category,
      url: item.url,
      path: item.path,
      annotated: item.annotated,
    }))).toEqual([
      {
        name: 'right-tab.png',
        category: 'image',
        url: allowedUrl,
        path: '',
        annotated: true,
      },
      {
        name: 'cached.png',
        category: 'image',
        url: validCacheUrl,
        path: '',
        annotated: undefined,
      },
      {
        name: 'notes.md',
        category: 'text',
        url: undefined,
        path: docPath,
        annotated: undefined,
      },
      {
        name: 'diff',
        category: 'image',
        url: quotedAssistantUrl,
        path: '',
        annotated: undefined,
      },
    ]);
    expect(files[0]?.annotationRegions).toEqual([{ x0: 0.1, y0: 0.2, x1: 0.4, y1: 0.6 }]);
  });
});

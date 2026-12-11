import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeAnnotationRegions } from '@cindy/maker-shared/image-annotation';
import type { AgentInputSerializedFile } from '../../shared/agentInputQueue.js';
import { isDangerousAttachmentName } from '../../shared/attachmentSafety.js';

const MAX_ATTACHMENTS = 32;
const MAX_INLINE_LENGTH = 32 * 1024 * 1024;

export function readAgentBotSendFiles(value: unknown): AgentInputSerializedFile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) throw new Error('Invalid Agent Bot attachments.');
  let inlineLength = 0;
  return value.map((raw: unknown) => {
    const file = raw as Partial<AgentInputSerializedFile> | null;
    if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 255
      || isDangerousAttachmentName(file.name) || typeof file.path !== 'string' || file.path.length > 16_384
      || typeof file.ext !== 'string' || !/^[.\w+-]{0,32}$/.test(file.ext)
      || typeof file.mimeType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(file.mimeType)
      || file.mimeType.length > 128 || typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size < 0
      || typeof file.id !== 'string' || file.id.length > 256
      || !file.category || !['image', 'pdf', 'text', 'office', 'file'].includes(file.category)
      || (file.url !== undefined && (typeof file.url !== 'string' || file.url.length > 4096
        || !/^(cindy-media|xdt-image):\/\//.test(file.url)))
      || (file.base64 !== undefined && (file.category !== 'image' || typeof file.base64 !== 'string'
        || (inlineLength += file.base64.length) > MAX_INLINE_LENGTH || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.base64)))) {
      throw new Error('Invalid Agent Bot attachment.');
    }
    return {
      id: file.id, name: file.name, path: file.path, ext: file.ext, size: file.size,
      category: file.category, mimeType: file.mimeType, url: file.url, base64: file.base64,
      ...(file.annotated === true ? { annotated: true, annotationRegions: sanitizeAnnotationRegions(file.annotationRegions) } : {}),
    };
  });
}

export function agentBotAttachmentIdentity(files: readonly AgentInputSerializedFile[]): string | undefined {
  if (!files.length) return undefined;
  return createHash('sha256').update(JSON.stringify(files.map(({ name, path, url, base64, mimeType, ext, category, annotated, annotationRegions }) =>
    [name, path, url, base64, mimeType, ext, category, annotated, annotationRegions]))).digest('hex');
}

export async function prepareAgentBotSendFiles(
  files: readonly AgentInputSerializedFile[],
  io: {
    resolve(url: string): string;
    storeImage(source: { buffer: Buffer } | { filePath: string }, mime: string): Promise<string>;
  },
): Promise<AgentInputSerializedFile[]> {
  const prepared: AgentInputSerializedFile[] = [];
  for (const { base64, ...file } of files) {
    let url = file.url;
    if (file.category === 'image' && base64 && !url) {
      url = await io.storeImage({ buffer: Buffer.from(base64, 'base64') }, file.mimeType);
    }
    const source = url ? io.resolve(url) : file.path;
    if (!path.isAbsolute(source) || !(await stat(source)).isFile()) throw new Error('Agent Bot attachment is unavailable.');
    if (file.category === 'image' && !url?.startsWith('cindy-media://')) {
      url = await io.storeImage({ filePath: source }, file.mimeType);
    }
    prepared.push({ ...file, path: file.category === 'image' ? '' : source, url,
      ...(file.category === 'image' ? { pathOrigin: 'desktop-host' as const } : {}) });
  }
  return prepared;
}

export function readAgentBotInputBody(content?: string): {
  duplexAttachments?: AgentInputSerializedFile[];
  duplexAttachmentIdentity?: string;
  activityRootId?: string;
  replyQuote?: { clientId?: string };
} {
  try {
    const body = JSON.parse(content ?? '');
    if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
    if (!Array.isArray(body.duplexAttachments)) delete body.duplexAttachments;
    return body;
  } catch {
    return {};
  }
}

export function agentBotAttachmentBody(files: readonly AgentInputSerializedFile[], identity?: string) {
  if (!files.length) return {};
  return {
    duplexAttachments: files,
    duplexAttachmentIdentity: identity,
    images: files.flatMap(file => file.category === 'image' && file.url
      ? [{ url: file.url, mimeType: file.mimeType, originalName: file.name }] : []),
    files: files.flatMap(file => file.category !== 'image'
      ? [{ name: file.name, path: file.path, ...(file.url ? { url: file.url } : {}) }] : []),
  };
}

export function agentBotAttachmentSummary(content?: string): string {
  const files = readAgentBotInputBody(content).duplexAttachments;
  return files?.map(file => file.name).join(', ') || '';
}

export function selectAgentBotAttachments(content: string | undefined, ids: readonly string[] | undefined, origin: 'input' | 'quote') {
  const files = readAgentBotInputBody(content).duplexAttachments ?? [];
  return ids ? files.filter(file => ids.includes(origin + ':' + file.id)) : files;
}

export async function describeAgentBotAttachments(content: string | undefined, origin: 'input' | 'quote', resolve: (url: string) => string) {
  return Promise.all(selectAgentBotAttachments(content, undefined, origin).map(async file => {
    let available = false;
    try {
      const source = file.url ? resolve(file.url) : file.path;
      available = path.isAbsolute(source) && (await stat(source)).isFile();
    } catch {
    }
    return { id: origin + ':' + file.id, name: file.name, type: file.mimeType, available };
  }));
}

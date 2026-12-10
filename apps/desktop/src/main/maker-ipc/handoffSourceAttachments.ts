import { createHash } from 'node:crypto';
import path from 'node:path';
import { sanitizeAnnotationRegions } from '@cindy/maker-shared/image-annotation';
import type { AgentInputFileCategory, AgentInputSerializedFile } from '../../shared/agentInputQueue.js';
import { isDangerousAttachmentName } from '../../shared/attachmentSafety.js';
import { readChatReplyQuote } from '../../shared/chatReplyQuote.js';
import { taskImageReferences } from '../cindy-media/taskImageMarkdown.js';

const MAX_HANDOFF_FILES = 32;
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const FILE_MAX_BYTES = 50 * 1024 * 1024;
const CINDY_IMAGE_BLOB_RE = /^cindy-media:\/\/blobs\/([a-f0-9]{64})(\.(?:png|jpe?g|gif|webp))$/i;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.yaml', '.yml', '.xml', '.csv', '.tsv', '.log',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift',
  '.c', '.h', '.cpp', '.hpp', '.css', '.scss', '.html', '.sql', '.sh', '.zsh', '.toml', '.ini', '.env',
]);

const OFFICE_EXTS = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf']);

export interface HandoffSourceAttachmentRow {
  content: string;
  role: string;
}

export interface HandoffSourceAttachmentDeps {
  sessionId: string;
  requestClientId?: string;
  activeFiles?: readonly AgentInputSerializedFile[];
  readMessageRow: (clientId: string) => Promise<HandoffSourceAttachmentRow | null>;
  sessionCanReadBlob: (hash: string, sessionId: string) => Promise<boolean>;
  resolveMediaPath: (url: string) => string | null;
  statFile: (filePath: string) => Promise<{ isFile: boolean; size: number } | null>;
}

interface CandidateAttachment {
  id?: string;
  name?: string;
  originalName?: string;
  path?: string;
  url?: string;
  ext?: string;
  size?: number;
  category?: AgentInputFileCategory;
  mimeType?: string;
  annotated?: boolean;
  annotationRegions?: unknown;
}

function stableId(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

function extWithDot(filePathOrName: string): string {
  const ext = path.extname(filePathOrName).toLowerCase();
  return /^\.[a-z0-9+_-]{1,31}$/.test(ext) ? ext : '';
}

function fileCategoryFromExt(ext: string): AgentInputFileCategory {
  if (IMAGE_MIME_BY_EXT[ext]) return 'image';
  if (ext === '.pdf') return 'pdf';
  if (OFFICE_EXTS.has(ext)) return 'office';
  if (TEXT_EXTS.has(ext)) return 'text';
  return 'file';
}

function safeName(rawName: unknown, fallbackPathOrUrl: string, fallback = 'attachment'): string {
  if (typeof rawName === 'string' && rawName.trim() && rawName.length <= 255 && !isDangerousAttachmentName(rawName.trim())) {
    return rawName.trim();
  }
  const normalized = fallbackPathOrUrl.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).split('?')[0] ?? '';
  if (base && base.length <= 255 && !isDangerousAttachmentName(base)) return base;
  return fallback;
}

function parseUserRowCandidates(content: string): {
  candidates: CandidateAttachment[];
  quotedClientId?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { candidates: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { candidates: [] };
  const record = parsed as Record<string, unknown>;
  const candidates: CandidateAttachment[] = [];

  if (Array.isArray(record.duplexAttachments)) {
    for (const item of record.duplexAttachments) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        candidates.push(item as CandidateAttachment);
      }
    }
  }
  if (Array.isArray(record.images)) {
    for (const item of record.images) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const image = item as Record<string, unknown>;
      candidates.push({
        url: typeof image.url === 'string' ? image.url : undefined,
        mimeType: typeof image.mimeType === 'string' ? image.mimeType : undefined,
        originalName: typeof image.originalName === 'string' ? image.originalName
          : typeof image.name === 'string' ? image.name : undefined,
        category: 'image',
      });
    }
  }
  if (Array.isArray(record.files)) {
    for (const item of record.files) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const file = item as Record<string, unknown>;
      candidates.push({
        name: typeof file.name === 'string' ? file.name : undefined,
        path: typeof file.path === 'string' ? file.path : undefined,
        url: typeof file.url === 'string' ? file.url : undefined,
        mimeType: typeof file.mimeType === 'string' ? file.mimeType : undefined,
        ext: typeof file.ext === 'string' ? file.ext : undefined,
        size: typeof file.size === 'number' ? file.size : undefined,
        category: typeof file.category === 'string' ? (file.category as AgentInputFileCategory) : undefined,
      });
    }
  }

  const replyQuote = readChatReplyQuote(record.replyQuote);
  return { candidates, quotedClientId: replyQuote?.clientId };
}

function parseAssistantRowCandidates(content: string): CandidateAttachment[] {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    value = content;
  }
  const text = typeof value === 'string'
    ? value
    : value && typeof value === 'object' && !Array.isArray(value)
      && typeof (value as { text?: unknown }).text === 'string'
      ? (value as { text: string }).text
      : '';
  if (!text) return [];
  const refs = taskImageReferences(text);
  const candidates: CandidateAttachment[] = [];
  for (const ref of refs) {
    if (!ref.url.startsWith('cindy-media://') && !ref.url.startsWith('xdt-image://')) continue;
    candidates.push({
      url: ref.url,
      originalName: ref.alt || undefined,
      category: 'image',
    });
  }
  return candidates;
}

function isSafeXdtImageUrl(url: string, sessionId: string): boolean {
  const prefix = `xdt-image://${sessionId}/`;
  if (!url.startsWith(prefix)) return false;
  const segment = url.slice(prefix.length);
  return Boolean(segment) && segment !== '.' && segment !== '..' && /^[^/\\?#]+$/.test(segment);
}

async function authorizeManagedImageUrl(
  url: string,
  deps: Pick<HandoffSourceAttachmentDeps, 'sessionId' | 'sessionCanReadBlob' | 'resolveMediaPath' | 'statFile'>,
): Promise<{ absPath: string; size: number; ext: string } | null> {
  if (url.startsWith('cindy-media://')) {
    const match = CINDY_IMAGE_BLOB_RE.exec(url);
    if (!match) return null;
    const [, hash, ext] = match;
    if (!await deps.sessionCanReadBlob(hash!, deps.sessionId)) return null;
    const resolved = deps.resolveMediaPath(url);
    if (!resolved || !path.isAbsolute(resolved)) return null;
    const info = await deps.statFile(resolved);
    if (!info?.isFile || info.size <= 0 || info.size > IMAGE_MAX_BYTES) return null;
    return { absPath: resolved, size: info.size, ext: ext!.toLowerCase() };
  }
  if (url.startsWith('xdt-image://')) {
    if (!isSafeXdtImageUrl(url, deps.sessionId)) return null;
    const resolved = deps.resolveMediaPath(url);
    if (!resolved || !path.isAbsolute(resolved)) return null;
    const info = await deps.statFile(resolved);
    if (!info?.isFile || info.size <= 0 || info.size > IMAGE_MAX_BYTES) return null;
    return { absPath: resolved, size: info.size, ext: extWithDot(resolved) || '.png' };
  }
  return null;
}

async function normalizeImageCandidate(
  candidate: CandidateAttachment,
  deps: Pick<HandoffSourceAttachmentDeps, 'sessionId' | 'sessionCanReadBlob' | 'resolveMediaPath' | 'statFile'>,
): Promise<AgentInputSerializedFile | null> {
  const url = typeof candidate.url === 'string' && candidate.url ? candidate.url : undefined;
  const regions = candidate.annotated === true ? sanitizeAnnotationRegions(candidate.annotationRegions) : undefined;
  const annotationFields = candidate.annotated === true
    ? { annotated: true as const, ...(regions ? { annotationRegions: regions } : {}) }
    : {};

  if (url) {
    const authorized = await authorizeManagedImageUrl(url, deps);
    if (!authorized) return null;
    const ext = extWithDot(candidate.ext || authorized.ext || candidate.originalName || candidate.name || url) || authorized.ext;
    const mimeType = typeof candidate.mimeType === 'string' && candidate.mimeType.startsWith('image/')
      ? candidate.mimeType
      : (IMAGE_MIME_BY_EXT[ext] ?? 'image/png');
    const name = safeName(candidate.originalName ?? candidate.name, url, `image${ext}`);
    return {
      id: typeof candidate.id === 'string' && candidate.id ? candidate.id : stableId(`image:${url}`),
      name,
      originalName: name,
      path: '',
      pathOrigin: 'desktop-host',
      url,
      ext,
      size: authorized.size,
      category: 'image',
      mimeType,
      ...annotationFields,
    };
  }

  const localPath = typeof candidate.path === 'string' ? candidate.path : '';
  if (!localPath || localPath.startsWith('clipboard://') || !path.isAbsolute(localPath)) return null;
  const info = await deps.statFile(localPath);
  if (!info?.isFile || info.size <= 0 || info.size > IMAGE_MAX_BYTES) return null;
  const ext = extWithDot(candidate.ext || localPath) || '.png';
  const mimeType = typeof candidate.mimeType === 'string' && candidate.mimeType.startsWith('image/')
    ? candidate.mimeType
    : (IMAGE_MIME_BY_EXT[ext] ?? 'image/png');
  const name = safeName(candidate.originalName ?? candidate.name, localPath, `image${ext}`);
  return {
    id: typeof candidate.id === 'string' && candidate.id ? candidate.id : stableId(`image:${localPath}`),
    name,
    originalName: name,
    path: localPath,
    ext,
    size: info.size,
    category: 'image',
    mimeType,
    ...annotationFields,
  };
}

async function normalizeFileCandidate(
  candidate: CandidateAttachment,
  deps: Pick<HandoffSourceAttachmentDeps, 'statFile'>,
): Promise<AgentInputSerializedFile | null> {
  const filePath = typeof candidate.path === 'string' ? candidate.path : '';
  if (!filePath || !path.isAbsolute(filePath)) return null;
  const name = safeName(candidate.name ?? candidate.originalName, filePath, '');
  if (!name) return null;
  const info = await deps.statFile(filePath);
  if (!info?.isFile || info.size < 0 || info.size > FILE_MAX_BYTES) return null;

  const ext = extWithDot(candidate.ext || name || filePath);
  const category = candidate.category && candidate.category !== 'image'
    ? candidate.category
    : (() => {
        const inferred = fileCategoryFromExt(ext);
        return inferred === 'image' ? 'file' : inferred;
      })();
  const mimeType = typeof candidate.mimeType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(candidate.mimeType)
    ? candidate.mimeType
    : category === 'pdf'
      ? 'application/pdf'
      : category === 'text'
        ? 'text/plain'
        : 'application/octet-stream';

  return {
    id: typeof candidate.id === 'string' && candidate.id ? candidate.id : stableId(`file:${filePath}`),
    name,
    path: filePath,
    ext,
    size: info.size,
    category,
    mimeType,
  };
}

export async function extractHandoffSourceAttachments(
  deps: HandoffSourceAttachmentDeps,
): Promise<AgentInputSerializedFile[]> {
  const candidates: CandidateAttachment[] = [];
  if (deps.activeFiles?.length) {
    for (const file of deps.activeFiles) candidates.push(file);
  }

  let quotedClientId: string | undefined;
  if (deps.requestClientId) {
    const requestRow = await deps.readMessageRow(deps.requestClientId).catch(() => null);
    if (requestRow?.role === 'user') {
      const parsed = parseUserRowCandidates(requestRow.content);
      candidates.push(...parsed.candidates);
      quotedClientId = parsed.quotedClientId;
    }
  }

  if (quotedClientId && quotedClientId !== deps.requestClientId) {
    const quoteRow = await deps.readMessageRow(quotedClientId).catch(() => null);
    if (quoteRow?.role === 'user') {
      candidates.push(...parseUserRowCandidates(quoteRow.content).candidates);
    } else if (quoteRow?.role === 'assistant') {
      candidates.push(...parseAssistantRowCandidates(quoteRow.content));
    }
  }

  const out: AgentInputSerializedFile[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (out.length >= MAX_HANDOFF_FILES) break;
    const isImage = candidate.category === 'image'
      || (!candidate.category && !candidate.path && Boolean(candidate.url));
    const normalized = isImage
      ? await normalizeImageCandidate(candidate, deps)
      : await normalizeFileCandidate(candidate, deps);
    if (!normalized) continue;
    const dedupeKey = normalized.category === 'image'
      ? `image:${normalized.url || normalized.path}`
      : `file:${normalized.path || normalized.url}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(normalized);
  }
  return out;
}

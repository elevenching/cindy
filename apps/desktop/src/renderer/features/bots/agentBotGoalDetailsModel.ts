import type { ChatMessage } from '@/lib/makerChatStore';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import type { BuddyActivityPhase, BuddyActivityView } from '../../../shared/buddyActivity';

export type AgentBotGoalTab = 'overview' | 'tasks' | 'materials' | 'progress';
export type AgentBotProgressFilter = 'all' | 'key';
export type AgentBotProgressKind = 'result' | 'progress' | 'request' | 'milestone';
export type AgentBotMaterialType = 'document' | 'spreadsheet' | 'image' | 'code' | 'other';
export type AgentBotTaskGroup = 'active' | 'attention' | 'done';

export interface AgentBotProgressEntry {
  id: string;
  at: number;
  seq: number;
  kind: AgentBotProgressKind;
  key: boolean;
  long: boolean;
  preview: string;
  content: string;
  title?: string;
  clientId?: string;
}

export interface AgentBotProgressDay {
  dayKey: string;
  at: number;
  entries: AgentBotProgressEntry[];
}

export interface AgentBotProgressCopy {
  phase(phase: BuddyActivityPhase): string;
  startedSession(title: string): string;
  openSession: string;
}

export interface AgentBotMaterialFile {
  path: string;
  name: string;
  directory: string;
  directoryLabel: string;
  type: AgentBotMaterialType;
}

export interface AgentBotMaterialGroup {
  directory: string;
  directoryLabel: string;
  files: AgentBotMaterialFile[];
}

export interface AgentBotTaskEntry {
  key: string;
  project: BuddyActivityView;
  group: AgentBotTaskGroup;
}

const ABSOLUTE_FILE_PATH = /^(?:\/|[A-Za-z]:[\\/])/;
const LONG_PREVIEW_LENGTH = 160;
const LONG_PREVIEW_LINES = 4;

const MATERIAL_TYPES_BY_EXTENSION: Record<string, AgentBotMaterialType> = {
  md: 'document',
  markdown: 'document',
  txt: 'document',
  pdf: 'document',
  doc: 'document',
  docx: 'document',
  log: 'document',
  rtf: 'document',
  csv: 'spreadsheet',
  xls: 'spreadsheet',
  xlsx: 'spreadsheet',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  svg: 'image',
  bmp: 'image',
  heic: 'image',
  ts: 'code',
  tsx: 'code',
  js: 'code',
  jsx: 'code',
  mjs: 'code',
  cjs: 'code',
  json: 'code',
  yaml: 'code',
  yml: 'code',
  sh: 'code',
  bash: 'code',
  sql: 'code',
  html: 'code',
  css: 'code',
  scss: 'code',
  py: 'code',
  go: 'code',
  rs: 'code',
  java: 'code',
  kt: 'code',
  swift: 'code',
  c: 'code',
  h: 'code',
  cpp: 'code',
  toml: 'code',
  xml: 'code',
};

const TASK_GROUP_BY_PHASE: Record<BuddyActivityPhase, AgentBotTaskGroup> = {
  queued: 'active',
  working: 'active',
  verifying: 'active',
  retrying: 'active',
  reviewing: 'active',
  waiting: 'attention',
  failed: 'attention',
  completed: 'done',
};

const STATE_PHASE: Record<AgentBotActivityItem['state'], BuddyActivityPhase> = {
  waiting: 'waiting',
  running: 'working',
  reviewing: 'reviewing',
  completed: 'completed',
  failed: 'failed',
};

export function goalStatePhase(state: AgentBotActivityItem['state']): BuddyActivityPhase {
  return STATE_PHASE[state];
}

export function markdownToPreview(raw: string): string {
  const protectedText: string[] = [];
  const protect = (text: string) => {
    protectedText.push(text.trim());
    return `\uE000${protectedText.length - 1}\uE001`;
  };
  let text = raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, (_match, code: string) => protect(code))
    .replace(/```[^\n]*\n?([\s\S]*)$/g, (_match, code: string) => protect(code))
    .replace(/`([^`\n]+)`/g, (_match, code: string) => protect(code));
  text = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(^|[^\w])__([^_\n]+)__(?=[^\w]|$)/g, '$1$2')
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1$2')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/<[^>]+>/g, ' ');
  text = text.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => protectedText[Number(index)] ?? '');
  return text.replace(/\s+/g, ' ').trim();
}

export function isGoalResultMessage(message: ChatMessage, latestResultId?: string): boolean {
  if (latestResultId && message.clientId === latestResultId) return true;
  const messageKind = message.buddyParallel?.messageKind;
  if (messageKind === 'delivery' || messageKind === 'closeout') return true;
  if (messageKind) return false;
  return message.clientId.startsWith('buddy-activity:result:');
}

function splitLeadingHeading(raw: string): { title?: string; content: string } {
  const lines = raw.split('\n');
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;
  const heading = lines[index]?.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
  if (!heading) return { content: raw };
  const title = markdownToPreview(heading[1]);
  if (!title) return { content: raw };
  return { title, content: lines.slice(index + 1).join('\n').trim() };
}

function isLongEntry(content: string, preview: string): boolean {
  const nonEmptyLines = content.split('\n').filter(line => line.trim()).length;
  return preview.length > LONG_PREVIEW_LENGTH || nonEmptyLines > LONG_PREVIEW_LINES;
}

function messageText(message: ChatMessage): string {
  const content = message.content?.trim() ?? '';
  if (content) return content;
  return (message.files ?? []).map(file => file.name).join('、').trim();
}

export function buildGoalProgressEntries(
  activity: AgentBotActivityItem,
  messages: readonly ChatMessage[],
  copy: AgentBotProgressCopy,
): AgentBotProgressEntry[] {
  const entries: AgentBotProgressEntry[] = [];
  const prepared = messages.flatMap((message) => {
    if ((message.role !== 'user' && message.role !== 'assistant')
      || message.buddyParallel?.systemEvent || message.buddyParallel?.receipt) return [];
    const raw = messageText(message);
    if (!raw) return [];
    return [{ message, raw, at: Date.parse(message.createdAt ?? '') || 0 }];
  });
  const latestResultId = activity.transcript?.latestResult?.sessionId ? undefined : activity.transcript?.latestResult?.clientId;
  let seq = 0;
  for (const { message, raw, at } of prepared) {
    seq += 1;
    if (message.role === 'user') {
      const preview = markdownToPreview(raw);
      entries.push({
        id: `message:${message.clientId || seq}`,
        at,
        seq,
        kind: 'request',
        key: false,
        long: isLongEntry(raw, preview),
        preview,
        content: raw,
        clientId: message.clientId,
      });
      continue;
    }
    const split = splitLeadingHeading(raw);
    const content = split.title ? split.content : raw;
    const preview = markdownToPreview(content) || markdownToPreview(split.title ?? '');
    const result = isGoalResultMessage(message, latestResultId);
    entries.push({
      id: `message:${message.clientId || seq}`,
      at,
      seq,
      kind: result ? 'result' : 'progress',
      key: result,
      long: isLongEntry(content, preview),
      preview,
      content,
      title: split.title,
      clientId: message.clientId,
    });
  }
  for (const project of activity.projects) {
    const times = activity.executionTimes?.[project.id];
    if (!times) continue;
    const phase = copy.phase(project.phase);
    const progress = project.progress?.trim() ?? '';
    const result = activity.transcript?.latestResult;
    const delivered = project.phase === 'completed' && result?.sessionId === project.sessionId
      && times.resultClientId && times.resultClientId === result?.clientId;
    const title = project.title?.trim() || copy.openSession;
    const content = [phase, progress && progress !== phase ? progress : ''].filter(Boolean).join('\n\n');
    const preview = markdownToPreview(content);
    seq += 1;
    entries.push({
      id: `execution:${project.id}`,
      at: times.updatedAt,
      seq,
      kind: delivered ? 'result' : 'progress',
      key: true,
      long: isLongEntry(content, preview),
      preview,
      content,
      title,
    });
    if (times.startedAt < times.updatedAt) {
      seq += 1;
      const text = copy.startedSession(title);
      entries.push({
        id: `start:${project.id}`,
        at: times.startedAt,
        seq,
        kind: 'milestone',
        key: true,
        long: false,
        preview: text,
        content: text,
      });
    }
  }
  return entries.sort((left, right) => right.at - left.at || right.seq - left.seq);
}

export function goalDayKey(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return 'unknown';
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function buildGoalProgressDays(entries: readonly AgentBotProgressEntry[]): AgentBotProgressDay[] {
  const days = new Map<string, AgentBotProgressDay>();
  for (const entry of entries) {
    const dayKey = goalDayKey(entry.at);
    const existing = days.get(dayKey);
    if (existing) {
      existing.entries.push(entry);
    } else {
      days.set(dayKey, { dayKey, at: entry.at, entries: [entry] });
    }
  }
  return [...days.values()];
}

export function isSameLocalDay(left: number, right: number): boolean {
  return goalDayKey(left) === goalDayKey(right);
}

export function collectGoalMaterialPaths(
  materials: readonly string[] | undefined,
  messages: readonly ChatMessage[],
): string[] {
  const paths = new Set<string>();
  for (const path of materials ?? []) {
    const trimmed = path.trim();
    if (trimmed) paths.add(trimmed);
  }
  for (const message of messages) {
    for (const file of message.files ?? []) {
      if (ABSOLUTE_FILE_PATH.test(file.path)) paths.add(file.path);
    }
  }
  return [...paths];
}

export function materialTypeForName(name: string): AgentBotMaterialType {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'other';
  return MATERIAL_TYPES_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? 'other';
}

export function compactDirectoryLabel(directory: string): string {
  const segments = directory.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return directory;
  if (segments.length <= 3) return segments.join('/');
  return `…/${segments.slice(-3).join('/')}`;
}

function disambiguateDirectoryLabels(directories: readonly string[]): Map<string, string> {
  const unique = [...new Set(directories)];
  const segmentsByDirectory = new Map(unique.map(directory => [
    directory,
    directory.split(/[\\/]+/).filter(Boolean),
  ]));
  const levels = new Map(unique.map(directory => [directory, 0]));
  const maxLevels = new Map(unique.map(directory => [
    directory,
    Math.max(0, (segmentsByDirectory.get(directory)?.length ?? 0) - 2),
  ]));
  const labelFor = (directory: string): string => {
    const segments = segmentsByDirectory.get(directory) ?? [];
    const level = levels.get(directory) ?? 0;
    if (level === 0) return compactDirectoryLabel(directory) || directory;
    if (segments.length <= 2) return segments.join('/') || directory;
    const prefix = segments.slice(0, -2);
    const suffix = segments.slice(-2).join('/');
    const width = Math.min(level, prefix.length);
    return `${prefix.slice(-width).join('/')}/…/${suffix}`;
  };
  for (let guard = 0; guard < 256; guard += 1) {
    const groups = new Map<string, string[]>();
    for (const directory of unique) {
      const label = labelFor(directory);
      const group = groups.get(label);
      if (group) group.push(directory);
      else groups.set(label, [directory]);
    }
    const collisions = [...groups.values()].filter(group => group.length > 1);
    if (!collisions.length) break;
    let advanced = false;
    for (const group of collisions) {
      for (const directory of group) {
        const level = levels.get(directory) ?? 0;
        if (level < (maxLevels.get(directory) ?? 0)) {
          levels.set(directory, level + 1);
          advanced = true;
        }
      }
    }
    if (!advanced) break;
  }
  const finalGroups = new Map<string, string[]>();
  for (const directory of unique) {
    const label = labelFor(directory);
    const group = finalGroups.get(label);
    if (group) group.push(directory);
    else finalGroups.set(label, [directory]);
  }
  const labels = new Map<string, string>();
  for (const [label, group] of finalGroups) {
    for (const directory of group) {
      labels.set(directory, group.length === 1 ? label : directory);
    }
  }
  return labels;
}

function splitPath(rawPath: string): { name: string; directory: string } {
  const normalized = rawPath.replace(/[\\/]+$/, '');
  const slash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (slash < 0) return { name: normalized, directory: '' };
  const name = normalized.slice(slash + 1) || normalized;
  const directory = normalized.slice(0, slash) || '/';
  return { name, directory };
}

export function deriveGoalMaterials(paths: readonly string[]): AgentBotMaterialFile[] {
  const seen = new Set<string>();
  const baseFiles: Array<{ path: string; name: string; directory: string; type: AgentBotMaterialType }> = [];
  for (const rawPath of paths) {
    const path = rawPath.trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const { name, directory } = splitPath(path);
    baseFiles.push({ path, name, directory, type: materialTypeForName(name) });
  }
  const labels = disambiguateDirectoryLabels(baseFiles.map(file => file.directory));
  return baseFiles.map(file => ({
    ...file,
    directoryLabel: labels.get(file.directory) ?? (file.directory || file.directory),
  }));
}

export function filterGoalMaterials(
  files: readonly AgentBotMaterialFile[],
  query: string,
  type: AgentBotMaterialType | 'all',
): AgentBotMaterialFile[] {
  const normalized = query.trim().toLocaleLowerCase();
  return files.filter(file =>
    (type === 'all' || file.type === type)
    && (!normalized || `${file.name} ${file.path}`.toLocaleLowerCase().includes(normalized)));
}

export function groupGoalMaterialsByDirectory(
  files: readonly AgentBotMaterialFile[],
): AgentBotMaterialGroup[] {
  const groups = new Map<string, AgentBotMaterialGroup>();
  for (const file of files) {
    const existing = groups.get(file.directory);
    if (existing) {
      existing.files.push(file);
    } else {
      groups.set(file.directory, {
        directory: file.directory,
        directoryLabel: file.directoryLabel,
        files: [file],
      });
    }
  }
  return [...groups.values()];
}

export function buildGoalTasks(activity: AgentBotActivityItem): AgentBotTaskEntry[] {
  const tasks = new Map<string, BuddyActivityView>();
  for (const project of activity.projects) {
    if (project.sessionId) tasks.set(project.sessionId, project);
  }
  return [...tasks.entries()].map(([key, project]) => ({
    key,
    project,
    group: TASK_GROUP_BY_PHASE[project.phase] ?? 'done',
  }));
}

export function latestGoalResult(
  activity: AgentBotActivityItem,
  entries: readonly AgentBotProgressEntry[],
): { clientId?: string; summary: string; entry?: AgentBotProgressEntry } | null {
  const latestClientId = activity.transcript?.latestResult?.clientId;
  const latestSummary = activity.transcript?.latestResult?.summary?.trim() ?? '';
  const matched = latestClientId && !activity.transcript?.latestResult?.sessionId
    ? entries.find(item => item.clientId === latestClientId)
    : undefined;
  const fallback = latestClientId || activity.executionUpdated ? undefined : entries.find(item => item.kind === 'result');
  const entry = matched ?? fallback;
  const summary = latestSummary || entry?.preview.trim() || '';
  if (!summary) return null;
  return { clientId: latestClientId ?? entry?.clientId, summary, entry };
}

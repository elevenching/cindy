import { sql, type SQL } from 'drizzle-orm';
import { describeToolUse, createdPathsFromDescriptor } from '@cindy/maker-shared/tool-use-descriptor';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { hasVisibleHistoryResult, readBuddyDispatchReceipt, type HistoryMessageSource } from '@cindy/maker-shared/message-window';
import { extractCommandOutputPathCandidates } from '../../../shared/commandOutputPaths';
import { BUDDY_ACTIVITY_CHECKPOINT_PREFIX, buddyActivityToolOutcome, buddyActivityExecReceiptKind, isPrivateBuddyActivityProcess, isQuietBuddyActivityAcpCommandResult } from '../../../shared/buddyActivity';
import { GHOST_CALL_TOOL_NAMES } from '../../../shared/ghost';
import { messages } from '../schema';

export function historyCheckpointSettled(clearedAt?: number | null): SQL<number> {
  const meta = sql`CASE WHEN json_valid(${messages.agentMeta}) THEN ${messages.agentMeta} END`;
  const run = sql`json_extract(${meta}, '$.buddyCheckpointRun')`;
  const input = sql`json_extract(${meta}, '$.replyToClientId')`;
  return sql<number>`CASE WHEN ${run} IS NOT NULL AND json_extract(${meta}, '$.botPrivateReply') = 1
      AND substr(${input}, 1, ${BUDDY_ACTIVITY_CHECKPOINT_PREFIX.length}) = ${BUDDY_ACTIVITY_CHECKPOINT_PREFIX}
    THEN EXISTS (SELECT 1 FROM messages AS checkpoint
      WHERE checkpoint.session_id = ${messages.sessionId} AND checkpoint.client_id = ${input}
        AND checkpoint.role = 'user' AND checkpoint.rewind_at IS NULL
        ${clearedAt == null ? sql`` : sql`AND checkpoint.created_at > ${clearedAt}`}
        AND CASE WHEN json_valid(checkpoint.agent_meta) THEN
          json_extract(checkpoint.agent_meta, '$.buddyCheckpointTerminal.run') = ${run}
          AND json_extract(checkpoint.agent_meta, '$.buddyCheckpointTerminal.outcome') = 'completed'
        END)
    ELSE 0 END`;
}

export function historyOutlineContent(): SQL<string> {
  const body = messages.content;
  const callNames = sql.join(GHOST_CALL_TOOL_NAMES.map(name => sql`${name}`), sql`, `);
  const pluginTarget = (path: string) => sql`CASE WHEN json_type(${body}, ${`${path}.namespace`}) IS NULL
    THEN json_object('ghost_id', json_extract(${body}, ${`${path}.ghost_id`}))
    ELSE json_object('ghost_id', json_extract(${body}, ${`${path}.ghost_id`}),
      'namespace', json_extract(${body}, ${`${path}.namespace`})) END`;
  const metadata = sql`CASE WHEN json_valid(${messages.agentMeta}) THEN ${messages.agentMeta} END`;
  const privateCheckpoint = sql`json_extract(${metadata}, '$.botPrivateReply') = 1
    AND substr(json_extract(${metadata}, '$.replyToClientId'), 1, ${BUDDY_ACTIVITY_CHECKPOINT_PREFIX.length}) = ${BUDDY_ACTIVITY_CHECKPOINT_PREFIX}`;
  const acpCommand = sql`json_extract(${body}, '$.acpKind') = 'execute' AND ${privateCheckpoint}`;
  return sql<string>`CASE
    WHEN ${messages.role} = 'tool_result' AND length(CAST(${body} AS BLOB)) <= 8192
      AND ${privateCheckpoint}
      THEN ${body}
    WHEN ${messages.role} = 'tool_result' AND NOT json_valid(${body})
      AND NOT (length(${body}) <= 16384
        AND (instr(${body}, 'xdt-file://') > 0 OR instr(${body}, 'cindy-media://') > 0))
      THEN json_quote(CASE WHEN instr(${body}, '<tool_use_error>') > 0 THEN '<tool_use_error>' ELSE '' END)
    WHEN NOT json_valid(${body}) THEN ${body}
    WHEN ${messages.role} = 'thinking' THEN json_object('isRedacted', json(CASE
      WHEN (json_type(${body}, '$') = 'text' AND length(json_extract(${body}, '$')) > 0)
        OR length(json_extract(${body}, '$.text')) > 0 OR json_extract(${body}, '$.isRedacted') = 1
      THEN 'true' ELSE 'false' END),
      'durationMs', json_extract(${body}, '$.durationMs'))
    WHEN ${messages.role} = 'tool_use' AND (
      COALESCE(json_extract(${body}, '$.input.outPath'), json_extract(${body}, '$.input.out_path'),
        json_extract(${body}, '$.input.outputPath'), json_extract(${body}, '$.input.output_path'),
        json_extract(${body}, '$.input.args.outPath'), json_extract(${body}, '$.input.args.out_path'),
        json_extract(${body}, '$.input.args.outputPath'), json_extract(${body}, '$.input.args.output_path')) IS NOT NULL
      ) THEN ${body}
    WHEN ${messages.role} = 'tool_use' AND (
      json_extract(${body}, '$.toolName') IN (${callNames})
      OR (json_extract(${body}, '$.toolName') = 'cindy_mcp_call_tool'
        AND ('mcp:' || json_extract(${body}, '$.input.server') || ':' || json_extract(${body}, '$.input.tool')) IN (${callNames})))
      THEN json_object('toolName', json_extract(${body}, '$.toolName'),
        'toolUseId', json_extract(${body}, '$.toolUseId'),
        'input', CASE WHEN json_extract(${body}, '$.toolName') = 'cindy_mcp_call_tool'
          THEN json_object('server', json_extract(${body}, '$.input.server'),
            'tool', json_extract(${body}, '$.input.tool'), 'args', ${pluginTarget('$.input.args')})
          ELSE ${pluginTarget('$.input')} END)
    WHEN ${messages.role} = 'tool_use' THEN json_object(
      'toolName', json_extract(${body}, '$.toolName'),
      'toolUseId', json_extract(${body}, '$.toolUseId'),
      'acpKind', CASE WHEN ${acpCommand} THEN 'execute' END,
      'input', CASE
        WHEN json_extract(${body}, '$.toolName') IN ('mcp:cindy_helper:call_tool', 'mcp__cindy_helper__call_tool')
          AND json_extract(${body}, '$.input.name') IN ('buddy_activity', 'send_to_session')
          THEN json_object('name', json_extract(${body}, '$.input.name'),
            'args', json_object('action', json_extract(${body}, '$.input.args.action')))
        WHEN json_extract(${body}, '$.toolName') IN ('mcp:cindy_helper:run_tool', 'mcp__cindy_helper__run_tool')
          AND json_extract(${body}, '$.input.name') = 'call_tool'
          AND json_extract(${body}, '$.input.arguments.name') IN ('buddy_activity', 'send_to_session')
          THEN json_object('name', 'call_tool',
            'arguments', json_object('name', json_extract(${body}, '$.input.arguments.name'),
              'args', json_object('action', json_extract(${body}, '$.input.arguments.args.action'))))
        WHEN json_extract(${body}, '$.toolName') IN ('mcp:cindy_helper:buddy_activity', 'mcp__cindy_helper__buddy_activity')
          THEN json_object('action', json_extract(${body}, '$.input.action'))
        WHEN json_extract(${body}, '$.toolName') = 'cindy_mcp_call_tool'
          THEN json_object('server', json_extract(${body}, '$.input.server'), 'tool', json_extract(${body}, '$.input.tool'),
            'args', CASE WHEN json_extract(${body}, '$.input.server') = 'cindy_helper'
              AND json_extract(${body}, '$.input.args.name') IN ('buddy_activity', 'send_to_session')
              THEN json_object('name', json_extract(${body}, '$.input.args.name'),
                'args', json_object('action', json_extract(${body}, '$.input.args.args.action'))) END)
        ELSE json_object('file_path', json_extract(${body}, '$.input.file_path'),
          'path', json_extract(${body}, '$.input.path'),
          'command', CASE WHEN ${acpCommand} THEN COALESCE(
            NULLIF(json_extract(${body}, '$.input.command'), ''),
            NULLIF(json_extract(${body}, '$.input.CommandLine'), ''), json_extract(${body}, '$.input.cmd'))
            ELSE json_extract(${body}, '$.input.command') END,
          'displayCommand', json_extract(${body}, '$.input.displayCommand'),
          'changes', json(COALESCE((SELECT json_group_array(json_object('path', json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.path'),
            'kind', json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.kind'),
            'move_path', json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.move_path'),
            'movePath', json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.movePath'),
            'diff', CASE WHEN json_type(CASE WHEN json_valid(value) THEN value ELSE '{}' END, '$.diff') = 'text' THEN '' END))
            FROM json_each(${body}, '$.input.changes')), '[]')))
        END)
    WHEN ${messages.role} = 'tool_result'
      AND instr(${body}, 'xdt_') = 0 AND instr(${body}, 'xdt-file:') = 0 AND instr(${body}, 'cindy-media:') = 0
      -- Handoff and dispatch receipts reach the turn footer during paged reads.
      AND NOT (length(CAST(${body} AS BLOB)) <= 8192 AND instr(${body}, 'dispatchReceipt') > 0 AND instr(${body}, 'sessionId') > 0)
      AND NOT (length(${body}) <= 16384 AND instr(${body}, '"target_session_id"') > 0 AND instr(${body}, '"wake_kind"') > 0)
      AND NOT (length(${body}) <= 16384 AND instr(${body}, 'cindy_process_media') > 0)
      THEN json_quote(CASE WHEN instr(${body}, '<tool_use_error>') > 0 OR CASE
        WHEN json_valid(json_extract(${body}, '$')) THEN
          json_extract(json_extract(${body}, '$'), '$.ok') IS 0
          OR json_extract(json_extract(${body}, '$'), '$.success') IS 0
          OR lower(json_extract(json_extract(${body}, '$'), '$.status')) IN ('error', 'failed', 'failure')
        ELSE 0 END THEN '<tool_use_error>' ELSE '' END)
    WHEN ${messages.role} = 'assistant'
      AND length(CASE WHEN json_valid(${messages.agentMeta}) THEN json_extract(${messages.agentMeta}, '$.parentUuid') END) > 0 THEN json_quote('')
    ELSE ${body} END`;
}


const COMMAND_ARTIFACT_CACHE_LIMIT = 2048;
const MAX_CACHE_ENTRY_CHARS = 2048;
const commandArtifactCache = new Map<string, readonly string[]>();

function fitsHistoryCache(key: string, value: unknown): boolean {
  return key.length <= MAX_CACHE_ENTRY_CHARS && key.length + JSON.stringify(value).length <= MAX_CACHE_ENTRY_CHARS;
}

function commandArtifactCacheKey(id: string, command: string): string {
  let hash = 2166136261;
  for (let index = 0; index < command.length; index += 1) {
    hash ^= command.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${id}\u0000${command.length}\u0000${hash >>> 0}`;
}

function cachedCommandArtifacts(id: string, command: string): readonly string[] {
  const key = commandArtifactCacheKey(id, command);
  const hit = commandArtifactCache.get(key);
  if (hit) {
    commandArtifactCache.delete(key);
    commandArtifactCache.set(key, hit);
    return hit;
  }
  const paths = extractCommandOutputPathCandidates(command);
  if (!fitsHistoryCache(key, paths)) return paths;
  if (commandArtifactCache.size >= COMMAND_ARTIFACT_CACHE_LIMIT) {
    const oldest = commandArtifactCache.keys().next().value;
    if (oldest !== undefined) commandArtifactCache.delete(oldest);
  }
  const compactPaths = paths.length && command.length > MAX_CACHE_ENTRY_CHARS ? structuredClone(paths) : paths;
  commandArtifactCache.set(key, compactPaths);
  return compactPaths;
}

interface CachedToolUseArtifactSpec {
  readonly path: string;
  readonly source: 'command' | 'tool';
  readonly exclude?: 'command' | 'all';
  readonly toolUseId?: string;
}

interface CachedToolUseOutline {
  readonly isCommand: boolean;
  readonly truncatedInput: Readonly<Record<string, unknown>> | null;
  readonly truncatedInputHasNested: boolean;
  readonly artifacts: readonly CachedToolUseArtifactSpec[];
}

const TOOL_USE_OUTLINE_CACHE_LIMIT = 4096;
const toolUseOutlineCache = new Map<string, CachedToolUseOutline>();

function hashStringPair(text: string): string {
  let forward = 2166136261;
  let backward = 3245307887;
  const last = text.length - 1;
  for (let index = 0; index <= last; index += 1) {
    forward = Math.imul(forward ^ text.charCodeAt(index), 16777619);
    backward = Math.imul(backward ^ text.charCodeAt(last - index), 604107029);
  }
  return `${text.length}:${forward >>> 0}:${backward >>> 0}`;
}

function hashToolUseContent(content: unknown): string {
  if (typeof content === 'string') return `s:${hashStringPair(content)}`;
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return `j:${hashStringPair(JSON.stringify(content) ?? '')}`;
  }
  const record = content as Record<string, unknown>;
  const input = record.input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const inp = input as Record<string, unknown>;
    const keys = Object.keys(inp);
    const parts: string[] = [
      typeof record.toolName === 'string' ? record.toolName : '',
      typeof record.toolUseId === 'string' ? record.toolUseId : '',
      typeof record.acpKind === 'string' ? record.acpKind : '',
      typeof record.mcpToolName === 'string' ? record.mcpToolName : '',
      Array.isArray(record.acpLocations) ? hashStringPair(JSON.stringify(record.acpLocations) ?? '') : '',
    ];
    for (const key of keys) {
      const value = inp[key];
      if (typeof value === 'string') {
        parts.push(`${key}=s:${hashStringPair(value)}`);
      } else if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
        parts.push(`${key}=p:${String(value)}`);
      } else {
        parts.push(`${key}=j:${hashStringPair(JSON.stringify(value) ?? '')}`);
      }
    }
    return `o:${parts.join('\u0001')}`;
  }
  return `j:${hashStringPair(JSON.stringify(content) ?? '')}`;
}

function toolUseOutlineCacheKey(row: HistoryMessageSource): string {
  return `${row.id}\u0000${row.toolUseId ?? ''}\u0000${row.historyContentStamp ?? ''}\u0000${hashToolUseContent(row.content)}`;
}

function getCachedToolUseOutline(key: string): CachedToolUseOutline | undefined {
  const hit = toolUseOutlineCache.get(key);
  if (!hit) return undefined;
  toolUseOutlineCache.delete(key);
  toolUseOutlineCache.set(key, hit);
  return hit;
}

function setCachedToolUseOutline(key: string, entry: CachedToolUseOutline): void {
  if (!fitsHistoryCache(key, entry)) return;
  if (toolUseOutlineCache.size >= TOOL_USE_OUTLINE_CACHE_LIMIT) {
    const oldest = toolUseOutlineCache.keys().next().value;
    if (oldest !== undefined) toolUseOutlineCache.delete(oldest);
  }
  toolUseOutlineCache.set(key, entry.truncatedInputHasNested ? structuredClone(entry) : entry);
}

export function commandArtifactCacheSize(): number {
  return commandArtifactCache.size;
}
export function toolUseOutlineCacheSize(): number {
  return toolUseOutlineCache.size;
}
export function resetCommandArtifactCache(): void {
  commandArtifactCache.clear();
  toolUseOutlineCache.clear();
}

export function historyOutlineContentStamp(): SQL<string> {
  return sql<string>`CASE
    WHEN typeof(${messages.content}) <> 'text'
      OR instr(CAST(${messages.content} AS BLOB), x'00') > 0
      THEN length(${messages.content}) || ':' || substr(${messages.content}, -24)
    ELSE length(${messages.content}) || ':' || hex(
      substr(CAST(${messages.content} AS BLOB), -96))
    END`;
}

function cloneTruncatedInput(
  input: Readonly<Record<string, unknown>> | null,
  hasNested: boolean,
): Record<string, unknown> {
  if (!input) return {};
  return hasNested ? structuredClone(input) as Record<string, unknown> : { ...input };
}

function materializeToolUseOutline<T extends HistoryMessageSource>(
  row: T,
  cached: CachedToolUseOutline,
): T & Pick<HistoryMessageSource, 'historyArtifacts'> {
  const outlined = cached.isCommand
    ? {
        ...row,
        content: {
          ...(row.content as object),
          input: cloneTruncatedInput(cached.truncatedInput, cached.truncatedInputHasNested),
        },
      }
    : row;
  if (!cached.artifacts.length) return outlined;
  return {
    ...outlined,
    historyArtifacts: cached.artifacts.map((spec) => ({
      path: spec.path,
      source: spec.source,
      ...(spec.exclude ? { exclude: spec.exclude } : {}),
      createdAt: row.createdAt,
      toolUseId: spec.toolUseId,
    })),
  };
}

export function withHistoryArtifacts<T extends HistoryMessageSource>(row: T): T & Pick<HistoryMessageSource, 'historyArtifacts'> {
  const quiet = !!row.agentMeta && isPrivateBuddyActivityProcess(row.agentMeta);
  if (row.agentMeta) {
    const { uuid: _uuid, sdkSessionId: _sdkSessionId, requestId: _requestId,
      replyToClientId, usage: _usage, ...agentMeta } = row.agentMeta as Record<string, unknown>;
    const pluginCall = row.role === 'tool_use'
      && GHOST_CALL_TOOL_NAMES.some(name => name === parseMessageToolUse(row).toolName);
    if (typeof replyToClientId === 'string' && (quiet || pluginCall)) agentMeta.replyToClientId = replyToClientId;
    row = { ...row, agentMeta };
  }
  if (row.role === 'tool_result') {
    const dispatch = readBuddyDispatchReceipt(row.content);
    if (dispatch) return { ...row, content: {
      ok: dispatch.disposition === 'accepted',
      dispatchReceipt: dispatch.disposition,
      activity: { id: dispatch.id, sessionId: dispatch.sessionId, title: dispatch.title },
    } };
  }
  if (quiet && row.role === 'tool_result' && !hasVisibleHistoryResult(row.content)) {
    const outcome = buddyActivityToolOutcome(row.content);
    const execReceipt = row.toolUseId?.startsWith('exec-') ? buddyActivityExecReceiptKind(row.content)
      : row.toolUseId && isQuietBuddyActivityAcpCommandResult(row.content) ? 'output' : undefined;
    return {
      ...row,
      content: outcome === 'success' ? { ok: true } : outcome === 'failure' ? '<tool_use_error>' : '',
      ...(execReceipt ? { historyBuddyExecReceipt: execReceipt } : {}),
    };
  }
  if (row.role !== 'tool_use') return row;
  const cacheKey = toolUseOutlineCacheKey(row);
  const cached = getCachedToolUseOutline(cacheKey);
  if (cached) return materializeToolUseOutline(row, cached);
  const tool = parseMessageToolUse(row);
  const descriptor = describeToolUse(tool.toolName, tool.input, {
    ...(tool.acpKind ? { acpKind: tool.acpKind } : {}),
    ...(tool.acpLocations ? { acpLocations: tool.acpLocations } : {}),
    ...(tool.mcpToolName ? { mcpToolName: tool.mcpToolName } : {}),
    includeCommandIntent: false,
  });
  const paths = descriptor.kind === 'command'
    ? [...cachedCommandArtifacts(String(row.id), descriptor.command)] : createdPathsFromDescriptor(descriptor);
  const exclusions = descriptor.kind === 'file' && descriptor.action === 'edit'
    ? [{ path: descriptor.filePath, exclude: 'command' as const }]
    : descriptor.kind === 'fileChange' ? descriptor.changes.filter((change) => change.action !== 'add')
      .map((change) => ({ path: change.path, exclude: change.action === 'delete' || change.action === 'move' ? 'all' as const : 'command' as const })) : [];
  const isCommand = descriptor.kind === 'command';
  let truncatedInputHasNested = false;
  const truncatedInput = isCommand
    ? Object.fromEntries(Object.entries((tool.input ?? {}) as Record<string, unknown>).map(([key, value]) => {
        const next = (key === 'command' || key === 'CommandLine' || key === 'cmd' || key === 'displayCommand') && typeof value === 'string' && value.length > 256
          ? Buffer.from(value.slice(0, 256), 'utf16le').toString('utf16le') : value;
        if (next !== null && typeof next === 'object') truncatedInputHasNested = true;
        return [key, next];
      }))
    : null;
  const artifacts: CachedToolUseArtifactSpec[] = [
    ...paths.map((path) => ({
      path,
      source: (isCommand ? 'command' : 'tool') as 'command' | 'tool',
      toolUseId: tool.toolUseId,
    })),
    ...exclusions.map((file) => ({
      path: file.path,
      exclude: file.exclude,
      source: 'tool' as const,
      toolUseId: tool.toolUseId,
    })),
  ];
  const entry: CachedToolUseOutline = {
    isCommand,
    truncatedInput,
    truncatedInputHasNested,
    artifacts,
  };
  setCachedToolUseOutline(cacheKey, entry);
  return materializeToolUseOutline(row, entry);
}

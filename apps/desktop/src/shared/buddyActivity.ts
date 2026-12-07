import { extractToolResultDiagnostics, parseToolResultCompactionMarker } from '@cindy/maker-shared/tool-result-compaction';
import { isContentToolFailureLike } from '@cindy/maker-shared/message-presentation';
import { hasVisibleHistoryResult } from '@cindy/maker-shared/message-window';

export const BUDDY_ACTIVITY_ROW_PREFIX = 'activity:';
export const BUDDY_ACTIVITY_CHECKPOINT_PREFIX = 'buddy-activity:checkpoint:';
export const BUDDY_ACTIVITY_DECISION_PREFIX = 'buddy-activity:decision:';
export const BUDDY_ACTIVITY_MISSING_RECEIPT_PREFIX = 'buddy-activity:missing-receipt:';

/** Accept only the native dispatch operation. Other buddy tools can mention the
 * same session without having handed it any work. */
export function isBuddyDispatchCall(call: { toolName?: string; toolInput?: unknown }): boolean {
  const name = call.toolName?.replace(/^mcp__/, 'mcp:').replace(/__/g, ':');
  let value = call.toolInput;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return false; }
  }
  const input = value as { name?: unknown; action?: unknown; server?: unknown; tool?: unknown;
    args?: { action?: unknown; name?: unknown; args?: { action?: unknown } } } | undefined;
  return (name === 'mcp:cindy_helper:buddy_activity' && input?.action === 'dispatch')
    || (name === 'mcp:cindy_helper:call_tool' && input?.name === 'buddy_activity' && input.args?.action === 'dispatch')
    || (name === 'cindy_mcp_call_tool' && input?.server === 'cindy_helper' && input.tool === 'call_tool'
      && input.args?.name === 'buddy_activity' && input.args.args?.action === 'dispatch');
}

export function isBuddyActivityCheckpoint(inputId: string | null | undefined): boolean {
  return inputId?.startsWith(BUDDY_ACTIVITY_CHECKPOINT_PREFIX) === true;
}

export function isPrivateBuddyActivityProcess(meta: {
  botPrivateReply?: unknown;
  replyToClientId?: unknown;
}): boolean {
  return meta.botPrivateReply === true && typeof meta.replyToClientId === 'string'
    && isBuddyActivityCheckpoint(meta.replyToClientId);
}

export function buddyActivityToolOutcome(output: unknown, toolName?: string): 'success' | 'failure' | undefined {
  const result = parseToolResultCompactionMarker(output)?.diagnostics ?? extractToolResultDiagnostics(output);
  if (result?.ok === false || result?.isError === true || result?.outcomeUnknown === true
    || result?.outcome === 'failed' || result?.outcome === 'unknown'
    || result?.effect === 'refused' || result?.effect === 'unverifiable') return 'failure';
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  if (isContentToolFailureLike({ body: '', secondaryBody: text })) return 'failure';
  const exec = toolName === 'exec' ? buddyActivityExecReceiptKind(output) : undefined;
  if (exec === 'failure') return 'failure';
  if (exec !== 'unresolved' && result?.ok === true) return 'success';
}

const UNRESOLVED_EXEC_STATUS = /^(?:pending|running|in[_ -]?progress|unknown|interrupted|declined|cancell?ed|failed|timed[_ -]?out|timeout)$/i;

/** Codex may persist stdout in place of the exit-code summary. Ordinary output
 * is only a receipt shape, and does not prove the command's exit status. */
export function buddyActivityExecReceiptKind(output: unknown): 'output' | 'failure' | 'unresolved' | undefined {
  let body = output;
  if (typeof body === 'string') {
    const text = body.trim();
    if (!text || text.length > 8192 || text.includes('[tool result truncated:')) return;
    if (/(?:^|\r?\n)(?:Script running with cell ID|Process running with session ID)\b/i.test(text)
      || UNRESOLVED_EXEC_STATUS.test(text)) return 'unresolved';
    if (/^Exit\s+(?!0$)-?\d+$/i.test(text)
      || /^(?:Chunk ID:[^\r\n]+\r?\nWall time:[^\r\n]+\r?\n)?Process exited with code (?!0(?:\s|$))-?\d+(?:\s|$)/i.test(text)) return 'failure';
    if (!text.startsWith('{') && !text.startsWith('[')) return 'output';
    try {
      body = JSON.parse(text);
    } catch {
      // Some CLI batches emit one JSON object per line. Check every record
      // conservatively before treating the batch as ordinary stdout.
      const lines = text.split(/\r?\n/);
      if (!text.startsWith('{') || lines.length < 2) return;
      let allOutput = true;
      for (const line of lines) {
        let record: unknown;
        try { record = JSON.parse(line); } catch { return; }
        const kind = buddyActivityExecRecordKind(record);
        if (buddyActivityToolOutcome(record) === 'failure') return 'failure';
        if (kind === 'unresolved') return 'unresolved';
        if (kind !== 'output' || hasVisibleHistoryResult(record)) allOutput = false;
      }
      return allOutput ? 'output' : undefined;
    }
  }
  return buddyActivityExecRecordKind(body);
}

function buddyActivityExecRecordKind(body: unknown): 'output' | 'unresolved' | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const record = body as Record<string, unknown>;
  if (typeof record.status === 'string' && UNRESOLVED_EXEC_STATUS.test(record.status.trim())) return 'unresolved';
  if (Object.keys(record).length > 0 && record.type !== 'tool_result_compacted' && record.truncated !== true
    && !Array.isArray(record.content) && !['ok', 'success', 'isError', 'is_error', 'outcome', 'outcome_unknown',
      'effect', 'errorCode', 'exitCode', 'exit_code'].some(key => key in record)) return 'output';
}

export function isBuddyActivityAcpCommand(tool: { toolUseId?: string; acpKind?: string }): boolean {
  return tool.acpKind === 'execute' && tool.toolUseId?.startsWith('call_') === true;
}

const ACP_COMMAND_TIMESTAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})`;
const ACP_SUCCESS_HEADER = new RegExp(
  String.raw`^Created At: ${ACP_COMMAND_TIMESTAMP}\r?\nCompleted At: ${ACP_COMMAND_TIMESTAMP}\r?\n`
  + String.raw`Command exited with code 0\.\r?\n\r?\nCommand output:(?:\r?\n|$)`,
);

/** A matching private ACP execute call may have a terminal receipt before stdout. */
export function isQuietBuddyActivityAcpCommandResult(output: unknown): boolean {
  if (typeof output !== 'string' || output.length > 8192 || output.includes('[tool result truncated:')) return false;
  const header = ACP_SUCCESS_HEADER.exec(output);
  if (!header || buddyActivityToolOutcome(output) === 'failure') return false;
  const stdout = output.slice(header[0].length);
  return !hasVisibleHistoryResult(stdout) && buddyActivityToolOutcome(stdout) !== 'failure';
}

export type BuddyActivityKind = 'query' | 'project';

export type BuddyActivityPhase =
  | 'queued' | 'working' | 'verifying' | 'retrying' | 'waiting' | 'reviewing' | 'failed' | 'completed';

export interface BuddyActivityView {
  id: string;
  kind?: BuddyActivityKind;
  requestClientId?: string;
  title: string;
  projectPath?: string | null;
  projectName?: string | null;
  phase: BuddyActivityPhase;
  progress: string | null;
  sessionId: string | null;
  workbenchUrl: string | null;
  revision: number;
  archivedWorkers?: { sessionId: string; title: string }[];
}

export type BuddyActivityListResult =
  | { ok: true; activities: BuddyActivityView[] }
  | { ok: false; errorCode: string; message: string };

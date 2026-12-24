import { extractToolResultDiagnostics, parseToolResultCompactionMarker } from '@cindy/maker-shared/tool-result-compaction';
import { isContentToolFailureLike } from '@cindy/maker-shared/message-presentation';
import { hasVisibleHistoryResult } from '@cindy/maker-shared/message-window';

export const BUDDY_ACTIVITY_ROW_PREFIX = 'activity:';
export const BUDDY_ACTIVITY_RESULT_PREFIX = 'buddy-activity:result:';
export const BUDDY_ACTIVITY_CHECKPOINT_PREFIX = 'buddy-activity:checkpoint:';
export const BUDDY_ACTIVITY_DECISION_PREFIX = 'buddy-activity:decision:';
export const BUDDY_ACTIVITY_MISSING_RECEIPT_PREFIX = 'buddy-activity:missing-receipt:';

export interface BuddyActivityQuestionSource {
  sessionId: string;
  requestId: string;
  messageClientId: string;
  taskLink: string;
}

type HelperToolCall = { toolName?: string; mcpToolName?: string; toolInput?: unknown };

function readHelperToolInvocation(name: string, input: Record<string, unknown> | undefined) {
  if (name === 'mcp:cindy_helper:run_tool' && input?.name === 'call_tool') {
    return readToolPayload(input.arguments);
  }
  if (name === 'cindy_mcp_call_tool' && input?.server === 'cindy_helper' && input.tool === 'call_tool') {
    return readToolPayload(input.args);
  }
  if (name === 'mcp:cindy_helper:call_tool') return input;
}

function helperToolName(call: HelperToolCall): string {
  return (call.mcpToolName ?? call.toolName ?? '').replace(/^mcp__/, 'mcp:').replace(/__/g, ':');
}

export function readBuddyActivityCall(call: HelperToolCall) {
  const name = helperToolName(call);
  const input = readToolPayload(call.toolInput);
  if (name === 'mcp:cindy_helper:buddy_activity') return input;
  const invocation = readHelperToolInvocation(name, input);
  if (invocation?.name === 'buddy_activity') return readToolPayload(invocation.args);
}

export function isBuddyDispatchCall(call: HelperToolCall): boolean {
  return readBuddyActivityCall(call)?.action === 'dispatch';
}

export function isBuddyActivityDuplexAssignmentInput(inputId: string | null | undefined): boolean {
  return Boolean(inputId?.startsWith('buddy-activity:dispatch:') || inputId?.startsWith('buddy-activity:continue:'));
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

export function isSendToSession(call: HelperToolCall): boolean {
  const name = helperToolName(call);
  if (/(?:^|:)send_to_session$/.test(name)) return true;
  if (!/(?:call_tool|run_tool)$/.test(name)) return false;
  const input = readToolPayload(call.toolInput);
  return readHelperToolInvocation(name, input)?.name === 'send_to_session'
    || (name.endsWith('call_tool') && input?.name === 'send_to_session');
}

export function readToolPayload(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 5) return;
  if (typeof value === 'string') {
    try { return readToolPayload(JSON.parse(value), depth + 1); } catch { return; }
  }
  if (Array.isArray(value)) {
    for (const part of value) {
      const found = readToolPayload(part?.text ?? part, depth + 1);
      if (found) return found;
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.content) && record.ok === undefined) {
    return record.isError === true ? undefined : readToolPayload(record.content, depth + 1);
  }
  return record;
}

export function readSessionHandoffReceipt(content: unknown): Record<string, unknown> | null {
  const receipt = readToolPayload(content);
  return receipt?.ok === true && receipt.isError !== true && typeof receipt.target_session_id === 'string' && receipt.target_session_id.trim()
    ? receipt : null;
}

export function readBuddyCheckpointIdentity(clientId: string | undefined) {
  if (!clientId?.startsWith(BUDDY_ACTIVITY_CHECKPOINT_PREFIX)) return;
  const match = /^([^:]+):([1-9]\d*)$/.exec(clientId.slice(BUDDY_ACTIVITY_CHECKPOINT_PREFIX.length));
  if (match) return { activityId: match[1]!, revision: Number(match[2]) };
}

export function readBuddyCheckpointContinuation(replyToClientId: string | undefined, result: unknown) {
  const checkpoint = readBuddyCheckpointIdentity(replyToClientId);
  const payload = readToolPayload(result);
  const activity = payload?.ok === true ? readToolPayload(payload.activity) : undefined;
  if (checkpoint && activity?.id === checkpoint.activityId && typeof activity.sessionId === 'string') {
    return { sessionId: activity.sessionId, clientId: `buddy-activity:continue:${checkpoint.activityId}:${checkpoint.revision}` };
  }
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
  return tool.acpKind === 'execute' && typeof tool.toolUseId === 'string' && tool.toolUseId.length > 0;
}

const ACP_COMMAND_TIMESTAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})`;
const ACP_COMMAND_DURATION = String.raw`\d+(?:\.\d+)?(?:ms|h|m|s)(?:[ ]*\d+(?:\.\d+)?(?:ms|h|m|s))*`;
const ACP_COMMAND_PREFIX =
  String.raw`(?:Created At: ${ACP_COMMAND_TIMESTAMP}\r?\nCompleted At: ${ACP_COMMAND_TIMESTAMP}\r?\n)?`
  + String.raw`(?:Duration: ${ACP_COMMAND_DURATION}\r?\n)?`;
const ACP_SUCCESS_HEADER = new RegExp(
  String.raw`^${ACP_COMMAND_PREFIX}Command exited with code 0\.\r?\n\r?\nCommand output:(?:\r?\n|$)`,
);
const ACP_SUCCESS_NO_OUTPUT = new RegExp(
  String.raw`^${ACP_COMMAND_PREFIX}Command exited with code 0\.(?:\r?\n\r?\nNo output from the command\.)?\s*$`,
);

export function isQuietBuddyActivityAcpCommandResult(output: unknown): boolean {
  if (typeof output !== 'string' || output.length > 8192 || output.includes('[tool result truncated:')) return false;
  if (ACP_SUCCESS_NO_OUTPUT.test(output)) return true;
  const header = ACP_SUCCESS_HEADER.exec(output);
  if (!header || buddyActivityToolOutcome(output) === 'failure') return false;
  const stdout = output.slice(header[0].length);
  return !hasVisibleHistoryResult(stdout) && buddyActivityToolOutcome(stdout) !== 'failure';
}

export type BuddyActivityKind = 'query' | 'project';

export type BuddyActivityPhase =
  | 'queued' | 'working' | 'verifying' | 'retrying' | 'waiting' | 'reviewing' | 'failed' | 'completed';

export interface BuddyActivityView {
  superseded?: true;
  id: string;
  kind?: BuddyActivityKind;
  requestClientId?: string;
  title: string;
  projectPath?: string | null;
  projectName?: string | null;
  phase: BuddyActivityPhase;
  waitingForWorkers?: true;
  cancellation?: 'requested' | 'stopped' | 'unconfirmed';
  progress: string | null;
  sessionId: string | null;
  workbenchUrl: string | null;
  revision: number;
  archivedWorkers?: { sessionId: string; title: string }[];
}

export type BuddyActivityListResult =
  | { ok: true; activities: BuddyActivityView[] }
  | { ok: false; errorCode: string; message: string };

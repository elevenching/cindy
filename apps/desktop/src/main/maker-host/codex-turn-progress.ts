const listeners = new Map<string, (turnId: string) => void>();

export function subscribeCodexTurnProgress(sessionId: string, progress: (turnId: string) => void) {
  listeners.set(sessionId, progress);
  return () => {
    if (listeners.get(sessionId) === progress) listeners.delete(sessionId);
  };
}

export function captureCodexTurnProgress(sessionId: string, turnId: string) {
  const notify = listeners.get(sessionId);
  if (!notify || !turnId) return;
  return (event: Record<string, unknown>) => {
    if (listeners.get(sessionId) !== notify) return;
    if (event.type === 'response.output_item.added') {
      const item = event.item as { type?: unknown } | undefined;
      if (item?.type !== 'custom_tool_call' && item?.type !== 'function_call') return;
    } else if (event.type === 'response.custom_tool_call_input.delta' || event.type === 'response.function_call_arguments.delta') {
      if (typeof event.delta !== 'string' || !/[^\s\p{Cf}\p{Cc}]/u.test(event.delta)) return;
    } else return;
    notify(turnId);
  };
}

export function mayContainCodexToolProgress(frame: string | Buffer) {
  return frame.includes('"response.output_item.added"') || frame.includes('"response.custom_tool_call_input.delta"')
    || frame.includes('"response.function_call_arguments.delta"');
}

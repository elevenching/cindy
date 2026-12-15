/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { expect, it, vi } from 'vitest';
import { computePinnedScrollTop } from '@cindy/maker-shared/turn-top-anchor';

const source = ts.createSourceFile('MessageStream.tsx', readFileSync(
  resolve(__dirname, '../components/chat/MessageStream.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = source.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageStream')!;
const statement = component.body!.statements.find(node => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some(d => d.name.getText(source) === 'scrollToBottomSmooth'))!;
const code = ts.transpileModule(statement.getText(source) + '\nreturn scrollToBottomSmooth;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const latestPinPolicy = codeBetween('const allowTopAnchor =', 'let anchorTopInContent');
const observeNewTurn = codeBetween('const manualBottomRequestedAt =', 'lastUserMsgIdRef.current = userMessageObservation.baselineUserMessageId;');

function codeBetween(start: string, end: string): string {
  const startIndex = source.text.indexOf(start);
  const endIndex = source.text.indexOf(end, startIndex);
  if (startIndex < 0 || endIndex < 0) throw new Error('Missing scroll policy');
  return source.text.slice(startIndex, endIndex);
}

it('measures the latest window after its React commit when jumping out of history', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let jump: () => void = () => {};
  const scroll = vi.fn();
  const manualBottomRequestedAtRef = { current: null as number | null };
  const restoreCancelledRef = { current: false };
  const restoringRef = { current: true };
  const prevScrollHeightRef = { current: 3000 };
  const prevScrollTopAtLoadRef = { current: 200 };
  function Fixture() {
    const [firstKey, setFirstVisibleItemKey] = useState<string | null>('old-history');
    const scrollRef = useRef<HTMLDivElement>(null);
    const bindings = {
      useCallback: (callback: () => void) => callback, flushSync, scrollRef,
      contentRef: { current: null }, agentBotTimeline: true,
      manualBottomRequestedAtRef, restoreCancelledRef, prevScrollHeightRef, prevScrollTopAtLoadRef,
      restoringRef, cancelFocusJump: vi.fn(),
      chipJumpGenerationRef: { current: null }, finishChipJump: vi.fn(),
      setUnreadKeys: vi.fn(), NO_UNREAD_KEYS: new Set(), setIsNearBottom: vi.fn(), isNearBottomRef: { current: false },
      beginProgrammaticScroll: () => 1, setFirstVisibleItemKey,
      syncMessageViewport: vi.fn(),
      finishProgrammaticScroll: () => false, refreshViewportAnchor: vi.fn(), CHIP_JUMP_SAFETY_MS: 1000,
    };
    jump = new Function(...Object.keys(bindings), code)(...Object.values(bindings));
    return <div ref={scrollRef} data-window={firstKey ?? 'latest'} />;
  }
  try {
    await act(async () => root.render(<Fixture />));
    const element = host.firstElementChild as HTMLDivElement;
    Object.defineProperty(element, 'scrollHeight', { get: () => element.dataset.window === 'latest' ? 8000 : 3000 });
    element.scrollTo = scroll;
    await act(async () => jump());
    expect(element.dataset.window).toBe('latest');
    expect(scroll).toHaveBeenCalledWith({ top: 8000, behavior: 'instant' });
    expect(restoreCancelledRef.current).toBe(true);
    expect(restoringRef.current).toBe(false);
    expect(prevScrollHeightRef.current).toBe(0);
    expect(prevScrollTopAtLoadRef.current).toBe(0);

    const requestedAt = manualBottomRequestedAtRef.current!;
    const observeUserMessage = new Function('manualBottomRequestedAtRef', 'userMessageObservation',
      'lastUserMsg', observeNewTurn);
    const allowTopAnchor = new Function('el', 'latestReplyKey', 'manualBottomRequestedAtRef',
      'explicitBottomOverrideKeyRef', latestPinPolicy + 'return allowTopAnchor;');
    const pinAfterRefresh = () => computePinnedScrollTop({
      scrollHeight: 2500,
      clientHeight: 600,
      anchorTopInContent: 400,
      replyHeightPx: 800,
      allowTopAnchor: allowTopAnchor({ clientHeight: 600 }, 'refreshed-reply',
        manualBottomRequestedAtRef, { current: null }),
    });

    expect(pinAfterRefresh().scrollTop).toBe(1900);
    observeUserMessage(manualBottomRequestedAtRef, { isNewUserSend: true },
      { createdAt: new Date(requestedAt - 1000).toISOString() });
    expect(pinAfterRefresh().scrollTop).toBe(1900);
    observeUserMessage(manualBottomRequestedAtRef, { isNewUserSend: true },
      { createdAt: new Date(requestedAt + 1000).toISOString() });
    expect(pinAfterRefresh().scrollTop).toBe(384);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.clearAllTimers(); vi.useRealTimers();
  }
});

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalIdleTimeout = process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;

function createNoopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createDeps(): AgentDeps {
  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: true };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv() {
      return {};
    },
  };
  return {
    auth,
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: createNoopLogger(),
  };
}

function createControlledStream() {
  const items: unknown[] = [];
  let waiter: { resolve: (r: IteratorResult<unknown>) => void; reject: (e: unknown) => void } | null = null;
  let ended = false;

  function pump(): void {
    if (!waiter) return;
    if (items.length > 0) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: false, value: items.shift() });
    } else if (ended) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: true, value: undefined });
    }
  }

  return {
    emit(msg: unknown): void {
      items.push(msg);
      pump();
    },
    end(): void {
      ended = true;
      pump();
    },
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<unknown>>((resolve, reject) => {
            waiter = { resolve, reject };
            pump();
          }),
      };
    },
  };
}

function createFakeQuery(stream: ReturnType<typeof createControlledStream>) {
  return {
    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function startSessionWithStream() {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-turn-progress-'));
  tempDirs.push(configDir);
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-turn-progress-'));
  tempDirs.push(workingDir);

  const stream = createControlledStream();
  const fakeQuery = createFakeQuery(stream);
  sdkMock.query.mockImplementation((options: unknown) => {
    const prompt = (options as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    if (prompt) {
      void (async () => {
        try {
          for await (const item of prompt) { void item; }
        } catch { }
      })();
    }
    return fakeQuery;
  });

  const agent = new ClaudeCodeAgent(createDeps());
  const handle = await agent.startSession({
    sessionId: 'session-turn-progress',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
  });

  const events: AgentEvent[] = [];
  const collected = (async () => {
    for await (const ev of handle.events()) {
      events.push(ev);
    }
  })();

  return { handle, stream, fakeQuery, events, collected };
}

afterEach(async () => {
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalIdleTimeout === undefined) delete process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
  else process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = originalIdleTimeout;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Claude Code turn progress', () => {
  it('notifies progress on stream activity, retries and compaction until unsubscribed', async () => {
    delete process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
    const session = await startSessionWithStream();
    const progress = vi.fn();
    const unsubscribe = session.handle.subscribeTurnProgress!(progress);
    try {
      await session.handle.send({ type: 'user', content: 'work' });
      expect(progress).not.toHaveBeenCalled();

      session.stream.emit({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg-1', model: 'claude-opus-4-6' } },
      });
      await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(1));

      session.stream.emit({
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 10,
        error_status: 502,
        error: 'bad gateway',
      });
      await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(2));

      session.stream.emit({ type: 'system', subtype: 'status', status: 'compacting' });
      await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(3));
      expect(session.handle.isModelWaitPaused?.()).toBe(true);

      session.stream.emit({
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'auto', pre_tokens: 100, post_tokens: 20 },
      });
      await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(4));
      expect(session.handle.isModelWaitPaused?.()).toBe(false);

      session.stream.emit({ type: 'system', subtype: 'init', session_id: 'sdk-session-id' });
      session.stream.emit({ type: 'system', subtype: 'status', status: 'thinking' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(progress).toHaveBeenCalledTimes(4);

      unsubscribe();
      session.stream.emit({ type: 'tool_progress', tool_name: 'Bash' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(progress).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
      session.stream.end();
      await session.handle.close().catch(() => undefined);
      await session.collected;
    }
  });
});

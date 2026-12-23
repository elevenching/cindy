import { execFileSync } from 'node:child_process';
import path from 'node:path';

export interface ReapCrashpadHandlersOptions {
  database: string;
  platform?: NodeJS.Platform;
  readProcessTable?: () => string;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

function normalizeDatabase(database: string): string {
  return path.resolve(database).replace(/\/+$/, '');
}

function readProcessTable(): string {
  return execFileSync('/bin/ps', ['-ww', '-axo', 'pid=,command='], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 3_000,
    env: { ...process.env, LC_ALL: 'C' },
  });
}

export function parseCrashpadHandlerPids(table: string, database: string): number[] {
  const target = normalizeDatabase(database);
  const pids: number[] = [];
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const command = match[2]!.trim();
    if (!/\b(?:chrome_)?crashpad_handler(?:\s|$)/.test(command)) continue;
    const databaseMatch = /(?:^|\s)--database=(.+?)(?=\s--|$)/.exec(command);
    if (!databaseMatch) continue;
    let handlerDatabase: string;
    try {
      handlerDatabase = normalizeDatabase(databaseMatch[1]!.trim());
    } catch {
      continue;
    }
    if (handlerDatabase === target) pids.push(Number(match[1]));
  }
  return pids;
}

export function reapOwnCrashpadHandlers(options: ReapCrashpadHandlersOptions): number[] {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' || !options.database) return [];
  let table: string;
  try {
    table = (options.readProcessTable ?? readProcessTable)();
  } catch {
    return [];
  }
  const kill = options.kill ?? ((pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal); });
  const killed: number[] = [];
  for (const pid of parseCrashpadHandlerPids(table, options.database)) {
    if (pid === process.pid) continue;
    try {
      kill(pid, 'SIGTERM');
      killed.push(pid);
    } catch {
      continue;
    }
  }
  return killed;
}

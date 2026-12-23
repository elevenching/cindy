import { describe, expect, it, vi } from 'vitest';
import { parseCrashpadHandlerPids, reapOwnCrashpadHandlers } from '../crashpadHandlerCleanup';

const database = '/Users/example/Library/Application Support/Cindy-dev2-my-cindy/Crashpad';

function processLine(pid: number, command: string): string {
  return ` ${pid} ${command}`;
}

describe('parseCrashpadHandlerPids', () => {
  it('matches only crashpad handlers using the target database, including paths with spaces', () => {
    const table = [
      processLine(100, '/Applications/Cindy Dev.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --no-rate-limit --database=' + database + ' --annotation=prod=Electron'),
      processLine(101, '/Applications/Other.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --database=/tmp/other/Crashpad --annotation=prod=Electron'),
      processLine(102, '/Applications/Cindy Dev.app/Contents/MacOS/Electron --database=' + database),
      processLine(103, '/Applications/Cindy Dev.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=renderer'),
    ].join('\n');
    expect(parseCrashpadHandlerPids(table, database)).toEqual([100]);
    expect(parseCrashpadHandlerPids(table, database + '/')).toEqual([100]);
  });
});

describe('reapOwnCrashpadHandlers', () => {
  it('signals matching handler processes and ignores killers that report ESRCH-like failures', () => {
    const table = [
      processLine(100, '/Applications/Cindy Dev.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --database=' + database),
      processLine(101, '/Applications/Other.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --database=/tmp/other/Crashpad'),
    ].join('\n');
    const kill = vi.fn((pid: number) => {
      if (pid === 100) return;
      throw new Error('unexpected');
    });
    expect(reapOwnCrashpadHandlers({ database, platform: 'darwin', readProcessTable: () => table, kill })).toEqual([100]);
    expect(kill).toHaveBeenCalledExactlyOnceWith(100, 'SIGTERM');
  });

  it('skips reaping when the database is unavailable or the platform has no compatible process table', () => {
    const readProcessTable = vi.fn(() => '');
    const kill = vi.fn();
    expect(reapOwnCrashpadHandlers({ database: '', platform: 'darwin', readProcessTable, kill })).toEqual([]);
    expect(reapOwnCrashpadHandlers({ database, platform: 'win32', readProcessTable, kill })).toEqual([]);
    expect(readProcessTable).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });
});

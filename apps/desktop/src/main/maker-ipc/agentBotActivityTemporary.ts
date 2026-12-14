import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { BUDDY_ACTIVITY_TEMPORARY_FILES_HEADER } from '../../shared/buddyActivityContext.js';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export interface AgentBotTemporaryScope {
  parentSessionId: string;
  rootId: string;
  sessionId: string;
}

interface TemporaryOwner {
  root: string;
  registryRoot: string;
  assertCurrent(): void;
  isBusy?(): boolean;
}

type Result = 'removed' | 'retained' | 'pending';
const resourceId = /^[a-f0-9]{64}$/;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export async function hasAgentBotTemporary(owner: TemporaryOwner, scope: AgentBotTemporaryScope) {
  try {
    return Boolean(await scopeDirectory(owner, scope, owner.root) || await scopeDirectory(owner, scope, owner.registryRoot));
  } catch {
    owner.assertCurrent();
    return true;
  }
}

export interface AgentBotTemporaryInspection {
  hasRegistered: boolean;
  registeredCount: number;
  hasUnregisteredEntries: boolean;
  activeIds: string[];
}

export async function inspectAgentBotTemporary(
  owner: TemporaryOwner,
  scope: AgentBotTemporaryScope,
): Promise<AgentBotTemporaryInspection> {
  let directory: string | undefined;
  let registry: string | undefined;
  try {
    directory = await scopeDirectory(owner, scope, owner.root);
    registry = await scopeDirectory(owner, scope, owner.registryRoot);
  } catch {
    owner.assertCurrent();
    return { hasRegistered: true, registeredCount: 0, hasUnregisteredEntries: true, activeIds: [] };
  }
  if (!registry) {
    return { hasRegistered: false, registeredCount: 0, hasUnregisteredEntries: Boolean(directory), activeIds: [] };
  }
  const dirEntries = directory ? new Set(await readdir(directory)) : new Set<string>();
  const activeIds: string[] = [];
  for (const manifest of await readdir(registry)) {
    const id = manifest.endsWith('.json') ? manifest.slice(0, -5) : '';
    if (!resourceId.test(id)) continue;
    dirEntries.delete(id);
    dirEntries.delete(id + '.recycling');
    if (directory && (await readFileStats(join(directory, id)) || await readFileStats(join(directory, id + '.recycling')))) {
      activeIds.push(id);
    }
  }
  return {
    hasRegistered: activeIds.length > 0,
    registeredCount: activeIds.length,
    hasUnregisteredEntries: dirEntries.size > 0,
    activeIds,
  };
}

export async function hasAgentBotTemporaryContents(owner: TemporaryOwner, scope: AgentBotTemporaryScope) {
  try {
    const directory = await scopeDirectory(owner, scope, owner.root);
    if (!directory) return false;
    const registry = await scopeDirectory(owner, scope, owner.registryRoot);
    for (const id of await readdir(directory)) {
      if (!registry || !resourceId.test(id)) return true;
      const manifest = await readTemporaryIdentity(join(registry, id + '.json'));
      const entry = join(directory, id);
      if (!manifest || !await matches(entry, manifest) || (await readdir(entry)).length) return true;
    }
    return false;
  } catch {
    owner.assertCurrent();
    return true;
  }
}

async function readFileStats(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

const identity = (value: BigIntStats) => [value.dev, value.ino, value.birthtimeNs].map(String).join(':');

async function scopeDirectory(owner: TemporaryOwner, scope: AgentBotTemporaryScope, root: string, create = false) {
  owner.assertCurrent();
  const parent = await realpath(dirname(root));
  const base = join(parent, basename(root));
  const directory = join(base, digest(JSON.stringify([scope.parentSessionId, scope.rootId, scope.sessionId])));
  for (const path of [base, directory]) {
    if (create) {
      owner.assertCurrent();
      await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    const current = await readFileStats(path);
    if (!current) return undefined;
    if (!current.isDirectory() || await realpath(path) !== path) throw new Error('Temporary directory identity changed');
  }
  return directory;
}

async function matches(path: string, expected: string) {
  const current = await readFileStats(path);
  return Boolean(current?.isDirectory() && identity(current) === expected && await realpath(path) === path);
}

async function readTemporaryIdentity(manifest: string): Promise<string | undefined> {
  const record = await readFileStats(manifest);
  if (!record?.isFile() || record.nlink !== 1n || record.size > 256n) return undefined;
  try {
    const data = JSON.parse(await readFile(manifest, 'utf8')) as { version?: number; identity?: unknown } | null;
    if (data?.version === 1 && typeof data.identity === 'string' && /^\d+:\d+:-?\d+$/.test(data.identity)) return data.identity;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export async function withAgentBotTemporaryAssignment(
  owner: TemporaryOwner, scope: AgentBotTemporaryScope, inputId: string, message: string,
) {
  const directory = await scopeDirectory(owner, scope, owner.root, true);
  const registry = await scopeDirectory(owner, scope, owner.registryRoot, true);
  if (!directory || !registry) throw new Error('Temporary directory could not be verified');
  const id = digest(inputId);
  const path = join(directory, id);
  const manifest = join(registry, id + '.json');
  if (!await readFileStats(manifest)) {
    owner.assertCurrent();
    await mkdir(path, { mode: 0o700 });
    const current = await readFileStats(path);
    if (!current?.isDirectory() || await realpath(path) !== path) throw new Error('Temporary directory identity changed');
    owner.assertCurrent();
    await writeFile(manifest, JSON.stringify({ version: 1, identity: identity(current) }), { flag: 'wx', mode: 0o600 });
  }
  const expected = await readTemporaryIdentity(manifest);
  if (!expected || !await matches(path, expected)) {
    throw new Error('The original temporary directory is unavailable');
  }
  owner.assertCurrent();
  return {
    path,
    message: message + '\n\n' + BUDDY_ACTIVITY_TEMPORARY_FILES_HEADER + '\n'
      + 'Use this host-registered directory for disposable intermediate files: ' + path + '\n'
      + 'Activity closeout may remove this directory. Store deliverables and verification evidence in their durable project or delivery location.',
  };
}

async function canRemoveTree(path: string, expected: string, references: readonly string[], shownPath = path) {
  if (!await matches(path, expected)) return false;
  const related = references.map(text => {
    try { return decodeURIComponent(text); } catch { return text; }
  });
  if (related.some(text => text.includes(shownPath))) return false;
  const root = await lstat(path, { bigint: true });
  let count = 0;
  const dirs = [path];
  while (dirs.length) {
    for (const entry of await readdir(dirs.pop()!, { withFileTypes: true })) {
      const file = join(entry.parentPath, entry.name);
      const current = await readFileStats(file);
      if (++count > 10_000 || !current || current.dev !== root.dev || entry.name === '.git') return false;
      if (current.isDirectory() && await realpath(file) === file) dirs.push(file);
      else if (!current.isFile() || current.nlink !== 1n) return false;
      if (related.some(text => text.includes(entry.name))) return false;
    }
  }
  return true;
}

export async function recycleAgentBotTemporary(
  owner: TemporaryOwner, scope: AgentBotTemporaryScope, references: readonly string[],
): Promise<Result[]> {
  let directory: string | undefined;
  let registry: string | undefined;
  try {
    directory = await scopeDirectory(owner, scope, owner.root);
    registry = await scopeDirectory(owner, scope, owner.registryRoot);
  } catch {
    owner.assertCurrent();
    return ['retained'];
  }
  const entries = new Set(directory ? await readdir(directory) : []);
  const results: Result[] = [];
  const records = registry ? (await readdir(registry)).map(name => ({ name, path: join(registry, name) })) : [];
  for (const { name: manifest, path: record } of records) {
    const id = manifest.endsWith('.json') ? manifest.slice(0, -5) : '';
    if (!resourceId.test(id)) {
      results.push('retained');
      continue;
    }
    const live = directory ? join(directory, id) : undefined;
    const retired = live ? live + '.recycling' : undefined;
    entries.delete(id);
    entries.delete(id + '.recycling');
    try {
      owner.assertCurrent();
      const expected = await readTemporaryIdentity(record);
      const present = live && await readFileStats(live);
      const moved = retired && await readFileStats(retired);
      if (!expected || (present && moved)) {
        results.push('retained');
        continue;
      }
      if (live && retired) {
        if (present) {
          if (!await canRemoveTree(live, expected, references)) {
            results.push('retained');
            continue;
          }
          owner.assertCurrent();
          if (owner.isBusy?.()) { results.push('pending'); continue; }
          await rename(live, retired);
        }
        if (present || moved) {
          if (!await canRemoveTree(retired, expected, references, live)) {
            if (!await readFileStats(live) && await matches(retired, expected) && !owner.isBusy?.()) {
              owner.assertCurrent();
              await rename(retired, live);
            }
            results.push('retained');
            continue;
          }
          owner.assertCurrent();
          if (owner.isBusy?.()) { results.push('pending'); continue; }
          await rm(retired, { recursive: true });
        }
        if (await readFileStats(live) || await readFileStats(retired)) {
          results.push('pending');
          continue;
        }
      }
      if (await readTemporaryIdentity(record) !== expected) {
        results.push('retained');
        continue;
      }
      owner.assertCurrent();
      if (owner.isBusy?.()) { results.push('pending'); continue; }
      await unlink(record);
      results.push(await readFileStats(record) ? 'pending' : 'removed');
    } catch {
      owner.assertCurrent();
      results.push('pending');
    }
  }
  if (entries.size) results.push('retained');
  for (const candidate of [directory, registry]) {
    if (!candidate) continue;
    try {
      owner.assertCurrent();
      if (owner.isBusy?.()) { results.push('pending'); continue; }
      if ((await readdir(candidate)).length) continue;
      await rmdir(candidate);
      results.push(await readFileStats(candidate) ? 'pending' : 'removed');
    } catch (error) {
      owner.assertCurrent();
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT') continue;
      results.push(code === 'ENOTEMPTY' || code === 'EEXIST' ? 'retained' : 'pending');
    }
  }
  return [...new Set(results)];
}

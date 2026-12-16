import fs from 'node:fs';
import path from 'node:path';
import { readOnlyGitExec } from '../worktree/readOnlyGit.js';

export type HandoffWorkingDirValidation =
  | { ok: true; dir: string }
  | { ok: false; message: string };

export async function validateHandoffWorkingDir(
  rawDir: string,
): Promise<HandoffWorkingDirValidation> {
  const trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
  if (trimmed.length === 0) {
    return { ok: false, message: 'working_dir 不能为空' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, message: `working_dir 必须是绝对路径:${trimmed}` };
  }
  let dir: string;
  try {
    dir = await fs.promises.realpath(path.resolve(trimmed));
  } catch {
    return { ok: false, message: `working_dir 不存在或不可访问:${path.resolve(trimmed)}` };
  }
  try {
    const st = await fs.promises.stat(dir);
    if (!st.isDirectory()) return { ok: false, message: `working_dir 不是目录:${dir}` };
  } catch {
    return { ok: false, message: `working_dir 不存在或不可访问:${dir}` };
  }
  return { ok: true, dir };
}

function isWithinDirectory(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function handoffGitCommonDirectory(directory: string): Promise<string | null> {
  try {
    const { stdout } = await readOnlyGitExec(['rev-parse', '--path-format=absolute', '--git-common-dir'],
      directory, { timeoutMs: 1500 });
    return await fs.promises.realpath(stdout.trim());
  } catch {
    return null;
  }
}

export async function handoffDirectoryBelongsToProject(
  projectDir: string,
  workingDir: string,
  managedWorktree?: { path: string; baseRepo: string } | null,
): Promise<boolean> {
  const project = await validateHandoffWorkingDir(projectDir);
  if (!project.ok) return false;
  let directory = await validateHandoffWorkingDir(workingDir);
  if (!directory.ok) {
    if (!managedWorktree || path.relative(managedWorktree.path, workingDir) !== '') return false;
    const missing = await fs.promises.lstat(workingDir).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
    if (!missing) return false;
    directory = await validateHandoffWorkingDir(managedWorktree.baseRepo);
    if (!directory.ok) return false;
  }
  if (isWithinDirectory(project.dir, directory.dir)) return true;
  const commonDir = await handoffGitCommonDirectory(directory.dir);
  if (!commonDir) return false;
  if (isWithinDirectory(project.dir, commonDir)) return true;
  const projectCommonDir = await handoffGitCommonDirectory(project.dir);
  return projectCommonDir !== null && path.relative(projectCommonDir, commonDir) === '';
}

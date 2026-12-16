import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { handoffDirectoryBelongsToProject, validateHandoffWorkingDir } from '../handoffWorkingDir.js';

const dir = mkdtempSync(path.join(tmpdir(), 'cindy-handoff-wd-'));
const realDir = await (await import('node:fs')).promises.realpath(dir);
const file = path.join(dir, 'plain.txt');
writeFileSync(file, 'x');

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('validateHandoffWorkingDir', () => {
  it('已存在目录(绝对路径)→ ok 且返回规范化路径', async () => {
    expect(await validateHandoffWorkingDir(dir)).toEqual({ ok: true, dir: realDir });
  });

  it('带前后空白的合法路径 → trim 后通过,返回规范化路径(review 反馈)', async () => {
    expect(await validateHandoffWorkingDir(`  ${dir}  `)).toEqual({
      ok: true,
      dir: realDir,
    });
  });

  it('相对路径 → 报绝对路径要求', async () => {
    const r = await validateHandoffWorkingDir('relative/path');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('绝对路径');
  });

  it('不存在的路径 → 报不存在', async () => {
    const r = await validateHandoffWorkingDir(path.join(dir, 'nope'));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('不存在');
  });

  it('指向文件 → 报不是目录', async () => {
    const r = await validateHandoffWorkingDir(file);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('不是目录');
  });

  it('软链目录 → 返回真身路径(review 反馈:base repo 解析看真身)', async () => {
    const linkPath = path.join(dir, 'link-to-dir');
    const target = path.join(dir, 'real-target');
    const { mkdirSync, promises, symlinkSync } = await import('node:fs');
    mkdirSync(target);
    try {
      symlinkSync(target, linkPath, 'dir');
    } catch {
      return;
    }
    expect(await validateHandoffWorkingDir(linkPath)).toEqual({
      ok: true,
      dir: await promises.realpath(target),
    });
  });

  it('空串 / 纯空白 → 报不能为空', async () => {
    for (const input of ['', '   ']) {
      const r = await validateHandoffWorkingDir(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain('不能为空');
    }
  });
});

it('accepts a project child repository and its worktree, and rejects an unrelated directory', async () => {
  const project = path.join(dir, 'project');
  const repo = path.join(project, 'repositories', 'service');
  const checkout = path.join(dir, 'service-checkout');
  const unrelated = path.join(dir, 'project-other');
  mkdirSync(repo, { recursive: true });
  mkdirSync(unrelated);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false',
    'commit', '-q', '--allow-empty', '-m', 'fixture'], { cwd: repo });
  execFileSync('git', ['worktree', 'add', '-q', '--detach', checkout], { cwd: repo });
  expect(await handoffDirectoryBelongsToProject(project, project)).toBe(true);
  expect(await handoffDirectoryBelongsToProject(project, repo)).toBe(true);
  expect(await handoffDirectoryBelongsToProject(project, checkout)).toBe(true);
  expect(await handoffDirectoryBelongsToProject(checkout, repo)).toBe(true);
  expect(await handoffDirectoryBelongsToProject(project, unrelated)).toBe(false);
  const hibernated = path.join(dir, 'hibernated');
  expect(await handoffDirectoryBelongsToProject(project, hibernated, { path: hibernated, baseRepo: repo })).toBe(true);
  expect(await handoffDirectoryBelongsToProject(project, hibernated, { path: hibernated, baseRepo: unrelated })).toBe(false);
});

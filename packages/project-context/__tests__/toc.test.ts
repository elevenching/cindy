import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolvePaths } from '../src/config.js';
import { writeManifest } from '../src/manifest.js';
import { renderToc } from '../src/toc.js';

test('renderToc keeps indexes above the old limit and below 10 MiB', (t) => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'pctx-toc-'));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));

  const paths = resolvePaths(repoRoot);
  const modulePath = path.join(paths.modulesDir, 'module.md');
  mkdirSync(paths.modulesDir, { recursive: true });
  writeFileSync(modulePath, '## 是什么\n\n' + 'x'.repeat(220) + '\n', { encoding: 'utf8' });
  writeManifest(
    paths.manifestPath,
    Array.from({ length: 3_000 }, (_, index) => ({
      id: `module-${index}`,
      path: 'modules/module.md',
      type: 'module' as const,
      covers: ['packages/example/**'],
    })),
  );

  const oldLimitResult = renderToc(paths);

  assert.equal(oldLimitResult.truncated, false);
  assert.equal(oldLimitResult.entries, 3_000);
  assert.ok(Buffer.byteLength(oldLimitResult.body, 'utf8') > 500 * 1024);

  writeManifest(
    paths.manifestPath,
    Array.from({ length: 30_000 }, (_, index) => ({
      id: `large-module-${index}`,
      path: 'modules/module.md',
      type: 'module' as const,
      covers: ['packages/example/**'],
    })),
  );
  const nearLimitResult = renderToc(paths);

  assert.equal(nearLimitResult.truncated, false);
  assert.equal(nearLimitResult.entries, 30_000);
  const nearLimitBytes = Buffer.byteLength(nearLimitResult.body, 'utf8');
  assert.ok(nearLimitBytes > 9 * 1024 * 1024);
  assert.ok(nearLimitBytes < 10 * 1024 * 1024);
});

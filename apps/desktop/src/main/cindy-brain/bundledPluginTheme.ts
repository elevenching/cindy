import fs from 'node:fs';
import path from 'node:path';

import { loadLocalThemesSync } from '../local-themes/loader';
import { broadcastLocalThemes } from '../local-themes/register';
import { writeLocalTheme } from '../local-themes/writer';

/**
 * A plugin may ship `bundled-theme/` so installing the plugin also installs its
 * Cindy theme. This is not a separate import. Failures must not roll back the
 * plugin install; the page still opens without the theme.
 */
export async function installBundledPluginTheme(pluginDir: string): Promise<void> {
  const root = path.join(pluginDir, 'bundled-theme');
  const manifestPath = path.join(root, 'cindy.json');
  let manifest: { type?: string; themes?: unknown };
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return;
  }
  if (manifest.type !== 'theme' || !Array.isArray(manifest.themes)) return;
  const existing = loadLocalThemesSync();
  const have = new Set(
    (existing.themes ?? []).map(theme => `${theme.family ?? ''}:${theme.type}:${theme.name}`),
  );
  let wrote = false;
  for (const relative of manifest.themes) {
    if (typeof relative !== 'string' || relative.includes('..') || path.isAbsolute(relative)) continue;
    const file = path.join(root, relative);
    if (!file.startsWith(root + path.sep)) continue;
    let theme: { id?: string; name?: string; type?: string; family?: string; colors?: Record<string, string> };
    try {
      theme = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if ((theme.type !== 'light' && theme.type !== 'dark') || typeof theme.name !== 'string' || !theme.colors) continue;
    const key = `${theme.family ?? ''}:${theme.type}:${theme.name}`;
    if (have.has(key)) continue;
    const result = await writeLocalTheme({
      baseId: `${theme.name}-${theme.type}`.toLowerCase().replace(/[^a-z0-9_-]+/g, '-'),
      theme: {
        id: typeof theme.id === 'string' ? theme.id : `${theme.name}-${theme.type}`,
        name: theme.name,
        type: theme.type,
        ...(typeof theme.family === 'string' ? { family: theme.family } : {}),
        colors: theme.colors,
      },
    });
    if (result.success) {
      wrote = true;
      have.add(key);
    }
  }
  if (wrote) await broadcastLocalThemes();
}

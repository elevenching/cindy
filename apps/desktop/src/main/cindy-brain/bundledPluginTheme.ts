import { createHash } from 'node:crypto';
import { parseLocalThemeDocument, type LocalThemeDocument } from '../../shared/local-themes.js';
import { replacePluginThemeChoices } from '../local-themes/loader.js';
import { broadcastLocalThemes } from '../local-themes/register.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { resolveGhostContentPathSync } from './ghostContentTree.js';

interface ThemeSource {
  id: string;
  dir: string;
  revision: string;
}

function readThemeFile(dir: string, relative: string) {
  if (!relative.endsWith('.json') || relative.includes('\\') || relative.includes(':')
    || relative.split('/').some(part => !part || part === '.' || part === '..')) return;
  try {
    const file = resolveGhostContentPathSync(dir, `bundled-theme/${relative}`, { expect: 'file', label: 'plugin theme' });
    const bytes = readBoundedFileNoFollowSync(file, 128 * 1024, { containWithin: dir });
    if (bytes) return JSON.parse(bytes.toString('utf8'));
  } catch {
    return;
  }
}

export function readBundledPluginThemes({ id, dir }: ThemeSource): LocalThemeDocument[] {
  const manifest = readThemeFile(dir, 'cindy.json');
  if (manifest?.type !== 'theme' || !Array.isArray(manifest.themes)) return [];
  const result: LocalThemeDocument[] = [];
  for (const file of manifest.themes.slice(0, 16)) {
    if (typeof file !== 'string') continue;
    const raw = readThemeFile(dir, file);
    if (!raw) continue;
    const hash = createHash('sha256').update(JSON.stringify([id, file])).digest('hex');
    try {
      result.push(parseLocalThemeDocument({
        id: `plugin-${hash}`, name: raw.name, family: raw.family, type: raw.type, colors: raw.colors,
      }));
    } catch {
      continue;
    }
  }
  return result;
}

let previous: { key: string; current: () => boolean } | undefined;

export function refreshBundledPluginThemes(sources: ThemeSource[], current: () => boolean): void {
  const key = JSON.stringify(sources);
  if (previous?.key === key && previous.current()) return;
  const themes = sources.flatMap(readBundledPluginThemes);
  if (!current()) return;
  previous = { key, current };
  if (!replacePluginThemeChoices(themes, current)) return;
  void broadcastLocalThemes(() => {
    if (!current() || previous?.current !== current) throw new Error('Plugin themes changed');
  }).catch(() => {});
}

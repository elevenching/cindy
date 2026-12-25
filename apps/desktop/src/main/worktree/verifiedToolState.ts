import type fs from 'node:fs/promises';
import path from 'node:path';

export async function verifiedToolState(installed: string, file: string, size: number, physical: typeof fs) {
  const run = /^\.pnpm-task-run-state-v1\/([a-f0-9]{64})\.([a-f0-9-]+)\.(finished|published|jsonl)$/.exec(installed);
  if (run) {
    if (run[3] !== 'jsonl') return size === 0;
    if (size > 1024) return false;
    const state = JSON.parse(await physical.readFile(file, 'utf8'));
    return state.version === 1 && state.invocation === run[1] && state.run === run[2] && Object.keys(state).length === 3;
  }
  if (installed.endsWith('.tsbuildinfo') && size < 16 * 1024 * 1024) {
    const data = JSON.parse(await physical.readFile(file, 'utf8'));
    return typeof data.version === 'string' && Array.isArray(data.fileNames) && Array.isArray(data.fileInfos)
      && data.fileNames.length > 0 && data.fileNames.length === data.fileInfos.length && Array.isArray(data.root)
      && Object.keys(data).every(key => ['fileNames', 'fileIdsList', 'fileInfos', 'root', 'resolvedRoot', 'options',
        'referencedMap', 'semanticDiagnosticsPerFile', 'emitDiagnosticsPerFile', 'affectedFilesPendingEmit',
        'emitSignatures', 'latestChangedDtsFile', 'errors', 'checkPending', 'version'].includes(key));
  }
  return false;
}

export async function verifiedElectronCache(directory: string, original: string, name: string, physical: typeof fs) {
  const prefix = 'node_modules/.cache/cindy-ui-check/';
  const source = 'node_modules/electron/dist/Electron.app/';
  const file = path.join(directory, name);
  const rel = name.slice(prefix.length);
  if (rel === 'fingerprint.json') {
    const stat = await physical.lstat(file);
    if (!stat.isFile() || stat.size > 4096) return false;
    const data = JSON.parse(await physical.readFile(file, 'utf8'));
    return data.realExec === path.join(original, source, 'Contents/MacOS/Electron')
      && /^[a-f0-9]{64}$/.test(data.plistSha256) && typeof data.version === 'string'
      && Number.isFinite(data.execSize) && Number.isFinite(data.execMtimeMs) && Object.keys(data).length === 5;
  }
  if (rel !== 'Electron.app/Contents/Info.plist') return false;
  const plist = await physical.readFile(path.join(directory, source, 'Contents/Info.plist'), 'utf8');
  return (await physical.lstat(file)).isFile() && await physical.readFile(file, 'utf8') === plist.replace(
    /<\/dict>(?=\s*<\/plist>\s*$)/, '\t<key>LSUIElement</key>\n\t<true/>\n</dict>');
}

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { officialHandoffSkillContent } from './botProjectTemplate.js';
import { parseBotSkillFile } from './botSkillStore.js';

export async function collectOfficialHandoffSkillMount(userDataDir: string) {
  const source = officialHandoffSkillContent();
  const parsed = parseBotSkillFile(source);
  const version = createHash('sha256').update(source).digest('hex');
  const pluginRoot = path.join(userDataDir, 'managed-teammate-skills', `hand-off-${version}`);
  const skillPath = path.join(pluginRoot, 'skills', 'hand-off');
  const filePath = path.join(skillPath, 'SKILL.md');
  const manifestPath = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
  for (const [target, content] of [
    [filePath, source],
    [manifestPath, JSON.stringify({ name: 'hand-off', version: '1.0.0', description: parsed.description })],
  ]) {
    if (await fs.readFile(target, 'utf8').catch(() => null) === content) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, content, 'utf8');
      await fs.rename(temporary, target);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  return {
    pluginRoot,
    skill: {
      name: 'hand-off',
      description: parsed.description,
      path: skillPath,
      filePath,
    },
  };
}

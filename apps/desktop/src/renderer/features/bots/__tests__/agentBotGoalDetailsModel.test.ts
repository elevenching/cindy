import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { AgentBotActivityItem } from '../../../../shared/agentBotActivities';
import {
  buildGoalProgressDays,
  buildGoalProgressEntries,
  buildGoalTasks,
  collectGoalMaterialPaths,
  compactDirectoryLabel,
  deriveGoalMaterials,
  filterGoalMaterials,
  goalDayKey,
  groupGoalMaterialsByDirectory,
  isGoalResultMessage,
  isSameLocalDay,
  latestGoalResult,
  markdownToPreview,
  materialTypeForName,
} from '../agentBotGoalDetailsModel';

const copy = {
  phase: (phase: string) => `phase:${phase}`,
  startedSession: (title: string) => `started:${title}`,
  openSession: 'Open task',
};

function atLocalNoon(dayOffset: number) {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + dayOffset);
  return date.getTime();
}

function activityWith(overrides: Partial<AgentBotActivityItem> = {}): AgentBotActivityItem {
  return {
    rootId: 'root-1',
    title: 'Goal',
    sessionId: 'lead-1',
    updatedAt: atLocalNoon(0),
    state: 'running',
    canSupplement: true,
    projects: [],
    ...overrides,
  };
}

function messagesFixture(): ChatMessage[] {
  const today = atLocalNoon(0);
  const yesterday = atLocalNoon(-1);
  return [
    {
      clientId: 'user-1',
      role: 'user',
      content: '请核查权限并跳过无权限猪源',
      createdAt: new Date(today - 120_000).toISOString(),
      files: [{ name: 'report.md', path: '/work/sync-service/docs/report.md' }],
    } as ChatMessage,
    {
      clientId: 'reply-1',
      role: 'assistant',
      content: '# 已完成修改并通过验证\n\n**新希望猪源明确返回无查看权限（`accessDetail=false`）时，直接跳过同步。**\n\n- 不再请求详情、写库或触发补偿重试。\n- 有权限的猪源保持原有同步逻辑。\n- 已同步的历史数据保持不变。\n\n全部 1,022 项单元测试通过，构建成功。仓库另有 6 项无关的既有规范检查失败，目前代码尚未提交、合入及部署，待收尾交付。',
      createdAt: new Date(today - 60_000).toISOString(),
      files: [{ name: 'relative.txt', path: 'relative.txt' }],
    } as ChatMessage,
    {
      clientId: 'reply-old',
      role: 'assistant',
      content: '初步核查：权限接口返回 accessDetail 字段。',
      createdAt: new Date(yesterday).toISOString(),
    } as ChatMessage,
    {
      clientId: 'system-1',
      role: 'assistant',
      content: 'system card content',
      createdAt: new Date(today - 600_000).toISOString(),
      buddyParallel: { receipt: true } as never,
    } as ChatMessage,
  ];
}

describe('agentBotGoalDetailsModel', () => {
  it('strips markdown syntax for scan previews while keeping code and identifiers', () => {
    expect(markdownToPreview('# 标题\n\n**加粗 `code`**\n\n- 第一项 [链接](https://example.com)\n1. 第二项\n\n```ts\nconst a = 1\n```'))
      .toBe('标题 加粗 code 第一项 链接 第二项 const a = 1');
    expect(markdownToPreview('```ts\nconst foo_bar = 1;\n```')).toBe('const foo_bar = 1;');
    expect(markdownToPreview('检查 `foo_bar.ts` 和 `a*b` 以及 **完成** 与 _强调_')).toBe('检查 foo_bar.ts 和 a*b 以及 完成 与 强调');
    expect(markdownToPreview('foo_bar_baz 与 __双下划线__ 保持 foo__bar')).toBe('foo_bar_baz 与 双下划线 保持 foo__bar');
    expect(markdownToPreview('```\nfoo_bar.ts\n```')).toBe('foo_bar.ts');
  });

  it('builds newest-first progress entries with kinds, titles and key flags', () => {
    const today = atLocalNoon(0);
    const entries = buildGoalProgressEntries(
      activityWith({
        executionTimes: { job: { startedAt: today - 300_000, updatedAt: today - 240_000 } },
        projects: [{
          id: 'job',
          title: '核查权限逻辑',
          phase: 'verifying',
          progress: '正在做 OpenSpec 预检',
          sessionId: 'exec-1',
          workbenchUrl: null,
          revision: 1,
        }],
        transcript: {
          companionName: 'Cindy',
          next: null,
          messages: [],
          latestResult: { clientId: 'reply-1', summary: '已完成修改并通过验证' },
        },
      }),
      messagesFixture(),
      copy,
    );
    expect(entries.map(entry => entry.id)).toEqual([
      'message:reply-1',
      'message:user-1',
      'execution:job',
      'start:job',
      'message:reply-old',
    ]);
    const result = entries[0]!;
    expect(result.kind).toBe('result');
    expect(result.key).toBe(true);
    expect(result.long).toBe(true);
    expect(result.title).toBe('已完成修改并通过验证');
    expect(result.content).not.toContain('# 已完成修改并通过验证');
    expect(result.preview).toContain('新希望猪源明确返回无查看权限（accessDetail=false）');
    expect(result.preview).not.toContain('**');
    const request = entries[1]!;
    expect(request.kind).toBe('request');
    expect(request.key).toBe(false);
    const execution = entries[2]!;
    expect(execution.kind).toBe('progress');
    expect(execution.title).toBe('核查权限逻辑');
    expect(execution.content).toContain('phase:verifying');
    expect(execution.content).toContain('正在做 OpenSpec 预检');
    expect(entries[3]!.kind).toBe('milestone');
    expect(entries[3]!.content).toBe('started:核查权限逻辑');
    expect(entries[4]!.kind).toBe('progress');
    expect(entries[4]!.preview).not.toContain('**');
    expect(entries.some(entry => entry.preview.includes('system card content'))).toBe(false);
  });

  it('keeps ordinary assistant progress when no delivery or closeout exists', () => {
    const entries = buildGoalProgressEntries(activityWith(), messagesFixture(), copy);
    const reply = entries.find(entry => entry.clientId === 'reply-1');
    expect(reply?.kind).toBe('progress');
    expect(reply?.key).toBe(false);
    expect(entries.find(entry => entry.clientId === 'reply-old')?.kind).toBe('progress');
    expect(latestGoalResult(activityWith(), entries)).toBeNull();
  });

  it('recognizes delivery, closeout and legacy result messages from backend semantics', () => {
    const base = atLocalNoon(0);
    const iso = (offset: number) => new Date(base + offset).toISOString();
    const message = (clientId: string, content: string, messageKind?: string, offset = 0): ChatMessage => ({
      clientId,
      role: 'assistant',
      content,
      createdAt: iso(offset),
      ...(messageKind ? {
        buddyParallel: { rootId: 'root-1', state: 'completed', surface: 'agent-duplex', messageKind } as never,
      } : {}),
    } as ChatMessage);
    expect(isGoalResultMessage(message('delivery', 'Delivered', 'delivery'), undefined)).toBe(true);
    expect(isGoalResultMessage(message('closeout', 'Closed', 'closeout'), undefined)).toBe(true);
    expect(isGoalResultMessage(message('progress', 'Checking, please wait', 'progress'), undefined)).toBe(false);
    expect(isGoalResultMessage(message('chat', 'Chatting', 'chat'), undefined)).toBe(false);
    expect(isGoalResultMessage(message('attention', 'Needs attention', 'attention'), undefined)).toBe(false);
    expect(isGoalResultMessage(message('question', 'Question', 'question'), undefined)).toBe(false);
    expect(isGoalResultMessage(message('buddy-activity:result:old', 'Legacy result'), undefined)).toBe(true);
    expect(isGoalResultMessage(message('legacy-result', 'Latest legacy result'), 'legacy-result')).toBe(true);
    const entries = buildGoalProgressEntries(activityWith(), [
      message('progress', '现在还在检查，请稍等。', 'progress', -3000),
      message('delivery', '**正式交付结果**', 'delivery', -1000),
      message('closeout', '目标已收尾。', 'closeout', -2000),
      message('buddy-activity:result:old', '历史交付结果', undefined, -4000),
    ], copy);
    expect(entries.map(entry => [entry.clientId, entry.kind, entry.key])).toEqual([
      ['delivery', 'result', true],
      ['closeout', 'result', true],
      ['progress', 'progress', false],
      ['buddy-activity:result:old', 'result', true],
    ]);
    expect(latestGoalResult(activityWith(), entries)).toMatchObject({
      clientId: 'delivery',
      summary: expect.stringContaining('正式交付结果'),
    });
  });

  it('keeps a backend latestResult separate from an older result entry', () => {
    const at = new Date(atLocalNoon(0)).toISOString();
    const olderDelivery = {
      clientId: 'older-delivery', role: 'assistant', content: 'Older delivery', createdAt: at,
      buddyParallel: { rootId: 'root-1', state: 'completed', surface: 'agent-duplex', messageKind: 'delivery' },
    } as ChatMessage;
    const entries = buildGoalProgressEntries(activityWith({
      transcript: {
        companionName: 'Cindy', next: null, messages: [],
        latestResult: { clientId: 'latest-not-loaded', summary: 'Latest backend summary' },
      },
    }), [olderDelivery], copy);
    expect(entries[0]?.kind).toBe('result');
    expect(latestGoalResult(activityWith({
      transcript: {
        companionName: 'Cindy', next: null, messages: [],
        latestResult: { clientId: 'latest-not-loaded', summary: 'Latest backend summary' },
      },
    }), entries)).toEqual({
      clientId: 'latest-not-loaded',
      summary: 'Latest backend summary',
      entry: undefined,
    });
  });

  it('keeps code-only long messages visible in preview and marks them long', () => {
    const at = new Date(atLocalNoon(0)).toISOString();
    const code = '```ts\nexport const foo_bar = 1;\nexport function baz_qux() {\n  return foo_bar + 1;\n}\n```';
    const entries = buildGoalProgressEntries(activityWith({
      transcript: {
        companionName: 'Cindy', next: null, messages: [],
        latestResult: { clientId: 'code-result', summary: 'Code result' },
      },
    }), [{
      clientId: 'code-result', role: 'assistant', content: code, createdAt: at,
    } as ChatMessage], copy);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.kind).toBe('result');
    expect(entries[0]!.preview).toBe('export const foo_bar = 1; export function baz_qux() { return foo_bar + 1; }');
    expect(entries[0]!.long).toBe(true);
  });

  it('groups entries by local day and detects today/yesterday', () => {
    const entries = buildGoalProgressEntries(activityWith(), messagesFixture(), copy);
    const days = buildGoalProgressDays(entries);
    expect(days.map(day => day.dayKey)).toEqual([goalDayKey(atLocalNoon(0)), goalDayKey(atLocalNoon(-1))]);
    expect(days[0]!.entries).toHaveLength(2);
    expect(days[1]!.entries).toHaveLength(1);
    expect(isSameLocalDay(atLocalNoon(0), atLocalNoon(0) + 1000)).toBe(true);
    expect(isSameLocalDay(atLocalNoon(0), atLocalNoon(-1))).toBe(false);
    expect(goalDayKey(0)).toBe('unknown');
  });

  it('derives materials with compact directories and distinct material types', () => {
    const paths = collectGoalMaterialPaths(
      ['/work/report.md', '/work/report.md', '/work/sync-service/reports/report.md'],
      messagesFixture(),
    );
    expect(paths).toEqual([
      '/work/report.md',
      '/work/sync-service/reports/report.md',
      '/work/sync-service/docs/report.md',
    ]);
    const files = deriveGoalMaterials([
      ...paths,
      '/work/sync-service/assets/新希望猪源列表.png',
      '/work/sync-service/src/sync/猪源同步.ts',
      '/work/sync-service/reports/2026-12-18/猪源清单.xlsx',
      '/work/tmp/旧版备份.tar.gz',
      'C:\\work\\docs\\notes.md',
    ]);
    expect(files.map(file => [file.name, file.directoryLabel, file.type])).toEqual([
      ['report.md', 'work', 'document'],
      ['report.md', 'work/sync-service/reports', 'document'],
      ['report.md', 'work/sync-service/docs', 'document'],
      ['新希望猪源列表.png', 'work/sync-service/assets', 'image'],
      ['猪源同步.ts', '…/sync-service/src/sync', 'code'],
      ['猪源清单.xlsx', '…/sync-service/reports/2026-12-18', 'spreadsheet'],
      ['旧版备份.tar.gz', 'work/tmp', 'other'],
      ['notes.md', 'C:/work/docs', 'document'],
    ]);
    expect(compactDirectoryLabel('/a/b/c/d')).toBe('…/b/c/d');
    expect(materialTypeForName('Dockerfile')).toBe('other');
    expect(materialTypeForName('.env')).toBe('other');
  });

  it('disambiguates identical directory suffixes at the visible label start', () => {
    const files = deriveGoalMaterials([
      '/A/work/sync/docs/report.md',
      '/B/work/sync/docs/report.md',
      '/very/A/shared/docs/extra/notes.md',
      '/very/B/shared/docs/extra/notes.md',
      '/A/work/sync/docs/requirements.md',
    ]);
    expect(files.map(file => [file.path, file.directoryLabel])).toEqual([
      ['/A/work/sync/docs/report.md', 'A/work/…/sync/docs'],
      ['/B/work/sync/docs/report.md', 'B/work/…/sync/docs'],
      ['/very/A/shared/docs/extra/notes.md', 'A/shared/…/docs/extra'],
      ['/very/B/shared/docs/extra/notes.md', 'B/shared/…/docs/extra'],
      ['/A/work/sync/docs/requirements.md', 'A/work/…/sync/docs'],
    ]);
    const groups = groupGoalMaterialsByDirectory(files);
    expect(groups.map(group => [group.directoryLabel, group.files.length])).toEqual([
      ['A/work/…/sync/docs', 2],
      ['B/work/…/sync/docs', 1],
      ['A/shared/…/docs/extra', 1],
      ['B/shared/…/docs/extra', 1],
    ]);
  });

  it('keeps four cross-group same-name paths globally distinct', () => {
    const paths = [
      '/A/work/sync/docs/report.md',
      '/B/work/sync/docs/report.md',
      '/A/data/sync/docs/report.md',
      '/B/data/sync/docs/report.md',
    ];
    const files = deriveGoalMaterials(paths);
    expect(files.map(file => [file.path, file.directoryLabel])).toEqual([
      ['/A/work/sync/docs/report.md', 'A/work/…/sync/docs'],
      ['/B/work/sync/docs/report.md', 'B/work/…/sync/docs'],
      ['/A/data/sync/docs/report.md', 'A/data/…/sync/docs'],
      ['/B/data/sync/docs/report.md', 'B/data/…/sync/docs'],
    ]);
    expect(new Set(files.map(file => file.directoryLabel)).size).toBe(4);
    const groups = groupGoalMaterialsByDirectory(files);
    expect(groups.map(group => group.directoryLabel)).toEqual([
      'A/work/…/sync/docs',
      'B/work/…/sync/docs',
      'A/data/…/sync/docs',
      'B/data/…/sync/docs',
    ]);
  });

  it('filters and groups materials while preserving same-name directory differences', () => {
    const files = deriveGoalMaterials([
      '/work/sync-service/docs/report.md',
      '/work/sync-service/reports/report.md',
      '/work/sync-service/docs/requirements.md',
      '/work/sync-service/assets/flow.png',
    ]);
    const sameName = filterGoalMaterials(files, 'report.md', 'all');
    expect(sameName.map(file => [file.name, file.directoryLabel])).toEqual([
      ['report.md', 'work/sync-service/docs'],
      ['report.md', 'work/sync-service/reports'],
    ]);
    expect(filterGoalMaterials(files, '', 'image').map(file => file.name)).toEqual(['flow.png']);
    expect(filterGoalMaterials(files, 'reports/report', 'all').map(file => file.name)).toEqual(['report.md']);
    const groups = groupGoalMaterialsByDirectory(files);
    expect(groups.map(group => [group.directoryLabel, group.files.length])).toEqual([
      ['work/sync-service/docs', 2],
      ['work/sync-service/reports', 1],
      ['work/sync-service/assets', 1],
    ]);
  });

  it('groups tasks by phase and dedupes repeated task session ids', () => {
    const base = { progress: null, workbenchUrl: null, revision: 1 };
    const activity = activityWith({
      projects: [
        { ...base, id: 'a', title: 'Verifying', phase: 'verifying', sessionId: 'exec-1' },
        { ...base, id: 'b', title: 'Waiting', phase: 'waiting', sessionId: 'exec-2' },
        { ...base, id: 'c', title: 'Completed 1', phase: 'completed', sessionId: 'exec-3' },
        { ...base, id: 'd', title: 'Completed 2', phase: 'completed', sessionId: 'exec-4' },
        { ...base, id: 'e', title: 'No session', phase: 'completed', sessionId: null },
        { ...base, id: 'a2', title: 'Verifying renamed', phase: 'working', sessionId: 'exec-1' },
      ],
    });
    const tasks = buildGoalTasks(activity);
    expect(tasks.map(task => [task.key, task.project.title, task.group])).toEqual([
      ['exec-1', 'Verifying renamed', 'active'],
      ['exec-2', 'Waiting', 'attention'],
      ['exec-3', 'Completed 1', 'done'],
      ['exec-4', 'Completed 2', 'done'],
    ]);
  });

  it('keeps historical deliveries in the timeline and isolates task result IDs from main-chat IDs', () => {
    const earlier = { id: 'cancel', clientId: 'cancel', kind: 'result' as const, at: 100, seq: 0,
      key: true, long: false, content: '已取消', preview: '已取消' };
    const activity = activityWith({ executionUpdated: true });
    expect(latestGoalResult(activity, [earlier])).toBeNull();
    activity.transcript = { companionName: 'Cindy', messages: [], next: null,
      latestResult: { sessionId: 'execution', clientId: 'cancel', summary: '已交付方案' } };
    expect(latestGoalResult(activity, [earlier])).toEqual({ clientId: 'cancel', summary: '已交付方案', entry: undefined });
    activity.projects = [{ id: 'one', sessionId: 'execution', phase: 'completed', title: '独立设计',
      progress: '已交付方案', revision: 1, workbenchUrl: null }];
    activity.executionTimes = { one: { startedAt: 100, updatedAt: 200, resultClientId: 'cancel' } };
    expect(buildGoalProgressEntries(activity, [], copy)[0]?.kind).toBe('result');
    activity.executionTimes.one!.resultClientId = 'other';
    expect(buildGoalProgressEntries(activity, [], copy)[0]?.kind).toBe('progress');
    const progress = { clientId: 'update', role: 'assistant', buddyParallel: { messageKind: 'progress' } } as ChatMessage;
    expect(isGoalResultMessage(progress)).toBe(false);
    expect(isGoalResultMessage(progress, 'update')).toBe(true);
  });

  it('picks the latest result summary only from transcript or semantic result entries', () => {
    const entries = buildGoalProgressEntries(activityWith(), messagesFixture(), copy);
    expect(latestGoalResult(activityWith({
      transcript: {
        companionName: 'Cindy',
        next: null,
        messages: [],
        latestResult: { clientId: 'reply-1', summary: 'Summary from transcript' },
      },
    }), entries)).toMatchObject({ clientId: 'reply-1', summary: 'Summary from transcript' });
    expect(latestGoalResult(activityWith(), entries)).toBeNull();
    expect(latestGoalResult(activityWith({ transcript: { companionName: 'Cindy', next: null, messages: [] } }), [])).toBeNull();
  });
});

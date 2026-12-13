import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { AgentBotUserActivityFooter } from '@/features/bots/AgentBotMessageActivityFooter';
import { UserMessage } from '@/components/chat/UserMessage';
import type { ParallelBuddyMeta } from '../../../src/shared/buddyParallelDm';
import { ctx, mountPage } from '../../ui-page/harness';
import { questionPage } from './question';

const rows: Array<{ text: string; meta: ParallelBuddyMeta }> = [
  { text: '能收尾就收尾吧', meta: { rootId: 'unbound', surface: 'agent-duplex', state: 'failed', targets: [] } },
  { text: '先让两位同事分别核对', meta: { rootId: 'stopped', surface: 'agent-duplex', state: 'interrupted', targets: [] } },
  { text: '运输方案提前到周四', meta: { rootId: 'bound', surface: 'agent-duplex', state: 'failed',
    targets: [{ rootId: 'transport', state: 'failed' }] } },
  { text: '追加到上次的采购活动', meta: { rootId: 'legacy', surface: 'agent-duplex', state: 'completed' } },
  { text: '只在主聊回答', meta: { rootId: 'direct', surface: 'agent-duplex', state: 'completed', targets: [] } },
];

void mountPage(ctx.case.endsWith('-question') ? questionPage : {
  route: '/cc-agent/main',
  host: { maker: { getCapabilities: async () => ({ availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] }) } },
  render: () => (
    <div className="mx-auto flex max-w-[680px] flex-col gap-6 p-6" data-ui-page-subject>
      {rows.map(({ text, meta }) => (
        <div key={meta.rootId} data-fixture-input={meta.rootId}>
          <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/project" content={text}
            sessionId="main" messageClientId={meta.rootId} agentKind="codex" simplifiedBotConversation
            activityFooter={<AgentBotUserActivityFooter botId="bot" sessionId="main" clientId={meta.rootId} meta={meta} />} />
        </div>
      ))}
    </div>
  ),
});

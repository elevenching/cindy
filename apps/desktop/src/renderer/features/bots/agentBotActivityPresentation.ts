import type { PartnerTaskStatus } from '@cindy/maker-shared/partner-workspace-tasks';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';

export const agentBotActivityVisualStatus: Record<AgentBotActivityItem['state'], PartnerTaskStatus> = {
  waiting: 'awaiting',
  running: 'running',
  reviewing: 'running',
  failed: 'error',
  completed: 'done',
};

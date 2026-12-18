import { useState, type ReactNode } from 'react';
import { FileText, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSessionLinkTarget } from '@/components/chat/SessionLinkChip';
import { openExternalFileInSidebarFileBrowser } from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { buildSessionMessageDeepLink } from '@/lib/deepLink';
import type { ChatMessage } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';
import type { AgentBotActivityItem } from '../../../shared/agentBotActivities';
import type { BuddyActivityView } from '../../../shared/buddyActivity';
import { BotRelativeTimestamp } from './BotRelativeTimestamp';

type OpenMessage = (clientId: string, target: ReturnType<typeof useSessionLinkTarget>) => void;
type Step = { key: string; at: number; text: string; clientId?: string };

function MessageLink({ sessionId, clientId, onOpen }: { sessionId: string; clientId: string; onOpen: OpenMessage }) {
  const { t } = useTranslation();
  const target = useSessionLinkTarget(buildSessionMessageDeepLink(sessionId, clientId, { deviceId: 'local' }));
  return <button type="button" onClick={() => onOpen(clientId, target)} title={t('bots.activity.openSourceMessage')}
    aria-label={t('bots.activity.openSourceMessage')} className="rounded-md p-1 hover:bg-[var(--surface-hover)] hover:text-foreground">
    <MessageSquare size={13} aria-hidden />
  </button>;
}

function ProgressStep({ step, sessionId, onOpen }: { step: Step; sessionId: string; onOpen: OpenMessage }) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useTranslation();
  return <li className="relative border-l border-[var(--border-default)] pb-3 pl-4 last:border-transparent last:pb-0">
    <span aria-hidden className="absolute -left-1 top-1.5 size-2 rounded-full bg-[var(--text-tertiary)]" />
    <div className="flex min-h-5 items-center gap-1 text-11 tabular-nums text-[var(--text-tertiary)]">
      <BotRelativeTimestamp timestampAt={step.at} />
      {step.clientId && <MessageLink sessionId={sessionId} clientId={step.clientId} onOpen={onOpen} />}
    </div>
    <p className="whitespace-pre-wrap break-words text-13 leading-relaxed text-[var(--text-secondary)]">
      {step.text.length > 200 && !expanded ? step.text.slice(0, 200) + '…' : step.text}
    </p>
    {step.text.length > 200 && <button type="button" aria-expanded={expanded}
      className="mt-1 text-12 text-[var(--text-secondary)] hover:underline" onClick={() => setExpanded(!expanded)}>
      {t(expanded ? 'bots.glance.showLess' : 'bots.glance.showMore')}
    </button>}
  </li>;
}

const heading = 'mb-2 text-13 font-semibold text-[var(--text-primary)]';

export function AgentBotGoalDetails({ activity, messages, sessionId, onOpenMessage, renderSession, loadingMore, loadMore }: {
  activity: AgentBotActivityItem;
  messages: readonly ChatMessage[];
  sessionId: string;
  onOpenMessage: OpenMessage;
  renderSession(project: BuddyActivityView): ReactNode;
  loadingMore: boolean;
  loadMore(): Promise<boolean>;
}) {
  const { t } = useTranslation();
  const files = new Set(activity.materials);
  const steps: Step[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (message.buddyParallel?.systemEvent || message.buddyParallel?.receipt) continue;
    for (const file of message.files ?? []) {
      if (/^(?:\/|[A-Za-z]:[\\/])/.test(file.path)) files.add(file.path);
    }
    const text = message.content.trim() || message.files?.map(file => file.name).join('、');
    if (text) steps.push({ key: message.clientId, at: Date.parse(message.createdAt ?? '') || 0, text, clientId: message.clientId });
  }
  const sessions = new Map<string, BuddyActivityView>();
  for (const project of activity.projects) {
    if (project.sessionId) sessions.set(project.sessionId, project);
    const times = activity.executionTimes?.[project.id];
    if (!times) continue;
    const phase = t(`bots.activity.phase.${project.phase}`);
    const progress = project.progress?.trim();
    steps.push({ key: `execution-${project.id}`, at: times.updatedAt,
      text: [project.title, phase, progress !== phase ? progress : undefined].filter(Boolean).join(' · ') });
    if (times.startedAt < times.updatedAt) steps.push({ key: `start-${project.id}`, at: times.startedAt,
      text: t('bots.activity.startedSession', { title: project.title }) });
  }
  steps.reverse().sort((left, right) => right.at - left.at);
  const preview = async (path: string) => {
    try {
      await openExternalFileInSidebarFileBrowser(sessionId, path);
    } catch {
      toast.error(t('bots.glance.openFailed'));
    }
  };
  return <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-4 py-4">
    {activity.description && <section>
      <h3 className={heading}>{t('bots.activity.goalDescription')}</h3>
      <p className="whitespace-pre-wrap break-words text-13 leading-relaxed text-[var(--text-secondary)]">{activity.description}</p>
    </section>}
    {(steps.length > 0 || activity.transcript?.next) && <section>
      <h3 className={heading}>{t('bots.activity.goalProgress')}</h3>
      <ol className="ml-1">{steps.map(step => <ProgressStep key={step.key} step={step} sessionId={sessionId} onOpen={onOpenMessage} />)}</ol>
      {activity.transcript?.next && <button type="button" className="mt-2 text-12 text-[var(--text-secondary)] hover:underline"
        disabled={loadingMore} onClick={() => void loadMore()}>{t(loadingMore ? 'bots.activity.loading' : 'bots.glance.showMore')}</button>}
    </section>}
    {sessions.size > 0 && <section aria-label={t('bots.activity.relatedSessions')}>
      <h3 className={heading}>{t('bots.activity.relatedSessions')} · {sessions.size}</h3>
      <div className="space-y-1.5">{[...sessions.values()].map(renderSession)}</div>
    </section>}
    {files.size > 0 && <section>
      <h3 className={heading}>{t('bots.activity.materials')} · {files.size}</h3>
      {[...files].map(path => <button type="button" key={path} title={path} onClick={() => void preview(path)}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-13 hover:bg-[var(--surface-hover)]">
        <FileText size={15} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
        <span className="truncate">{path.split(/[\\/]/).at(-1)}</span>
      </button>)}
    </section>}
  </div>;
}

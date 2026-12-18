import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { SearchInput } from '@/components/ui/search-input';
import { cn } from '@/lib/utils';
import {
  filterGoalMaterials,
  groupGoalMaterialsByDirectory,
  type AgentBotMaterialFile,
  type AgentBotMaterialType,
} from './agentBotGoalDetailsModel';

const MATERIAL_FILTERS: readonly (AgentBotMaterialType | 'all')[] = [
  'all',
  'document',
  'spreadsheet',
  'image',
  'code',
  'other',
];

const MATERIAL_TYPE_LABEL_KEYS: Record<AgentBotMaterialType | 'all', string> = {
  all: 'bots.activity.files.all',
  document: 'bots.activity.files.types.document',
  spreadsheet: 'bots.activity.files.types.spreadsheet',
  image: 'bots.activity.files.types.image',
  code: 'bots.activity.files.types.code',
  other: 'bots.activity.files.types.other',
};

function MaterialRow({ file, onPreview }: { file: AgentBotMaterialFile; onPreview(path: string): void }) {
  return (
    <button
      type="button"
      title={file.path}
      data-material-path={file.path}
      onClick={() => onPreview(file.path)}
      className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
    >
      <FileTypeIcon name={file.name} size={15} className="shrink-0 text-[var(--text-secondary-mid)]" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-13 font-medium leading-[1.45] text-[var(--text-primary)]">{file.name}</span>
        <span className="mt-0.5 block truncate text-12 leading-[1.4] text-[var(--text-secondary-mid)]">{file.directoryLabel}</span>
      </span>
    </button>
  );
}

export function AgentBotGoalMaterials({
  files,
  onPreview,
}: {
  files: readonly AgentBotMaterialFile[];
  onPreview(path: string): void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<AgentBotMaterialType | 'all'>('all');
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const typeCounts = useMemo(() => {
    const counts: Record<AgentBotMaterialType, number> = {
      document: 0,
      spreadsheet: 0,
      image: 0,
      code: 0,
      other: 0,
    };
    for (const file of files) counts[file.type] += 1;
    return counts;
  }, [files]);
  const filtered = useMemo(() => filterGoalMaterials(files, query, typeFilter), [files, query, typeFilter]);
  const groups = useMemo(() => groupGoalMaterialsByDirectory(filtered), [filtered]);
  const filtering = Boolean(query.trim()) || typeFilter !== 'all';
  const reset = () => {
    setQuery('');
    setTypeFilter('all');
  };
  const toggleSet = (
    setter: Dispatch<SetStateAction<ReadonlySet<string>>>,
    key: string,
  ) => {
    setter(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  return (
    <section
      role="tabpanel"
      id="agent-bot-goal-panel-materials"
      aria-labelledby="agent-bot-goal-tab-materials"
      className="flex flex-col"
    >
      <h2 className="mb-2 text-14 font-semibold leading-[1.45] text-[var(--text-primary)]">
        {t('bots.activity.filesTitle', { count: files.length })}
      </h2>
      <div className="mb-2.5">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={t('bots.activity.files.search')}
          aria-label={t('bots.activity.files.search')}
        />
      </div>
      <div className="mb-2.5 flex flex-wrap items-center gap-1.5" role="group" aria-label={t('bots.activity.tabs.materials')}>
        {MATERIAL_FILTERS.map(type => {
          const active = typeFilter === type;
          const count = type === 'all' ? files.length : typeCounts[type];
          return (
            <button
              key={type}
              type="button"
              aria-pressed={active}
              onClick={() => setTypeFilter(type)}
              className={cn(
                'inline-flex h-7 items-center gap-1 rounded-full border px-2 text-12 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                active
                  ? 'border-transparent bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]'
                  : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary-mid)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              {t(MATERIAL_TYPE_LABEL_KEYS[type])}
              <span className="tabular-nums">{count}</span>
            </button>
          );
        })}
      </div>
      <div className="mb-1.5 flex min-h-5 items-center justify-between gap-2 text-12 leading-[1.45] text-[var(--text-secondary-mid)]">
        <span>
          {filtering
            ? `${t('bots.activity.files.found', { count: filtered.length })}${typeFilter === 'all' ? '' : ` · ${t(MATERIAL_TYPE_LABEL_KEYS[typeFilter])}`}`
            : t('bots.activity.files.grouped', { count: files.length })}
        </span>
        {filtering && (
          <button
            type="button"
            onClick={reset}
            className="shrink-0 text-12 font-medium text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 hover:decoration-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            {t('bots.activity.files.clearFilter')}
          </button>
        )}
      </div>
      {files.length === 0 ? (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-6 text-center text-13 text-[var(--text-secondary-mid)]">
          {t('bots.activity.files.emptyAll')}
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-6 text-center text-13 text-[var(--text-secondary-mid)]">
          {t('bots.activity.files.empty')}
          <div className="mt-2">
            <button
              type="button"
              onClick={reset}
              className="text-12 font-medium text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 hover:decoration-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              {t('bots.activity.files.reset')}
            </button>
          </div>
        </div>
      ) : filtering ? (
        <div className="border-t border-[var(--border-default)] pt-1">
          {filtered.map(file => <MaterialRow key={file.path} file={file} onPreview={onPreview} />)}
        </div>
      ) : (
        <div>
          {groups.map(group => {
            const collapsed = collapsedGroups.has(group.directory);
            const expanded = expandedGroups.has(group.directory);
            const shown = expanded ? group.files : group.files.slice(0, 2);
            const rest = group.files.length - 2;
            return (
              <section key={group.directory} className="border-t border-[var(--border-default)] pb-1">
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  data-material-group={group.directory}
                  onClick={() => toggleSet(setCollapsedGroups, group.directory)}
                  title={group.directory}
                  className="flex w-full items-center justify-between gap-2 px-0.5 py-2 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <span className="inline-flex min-w-0 items-center gap-1 text-12 font-semibold text-[var(--text-primary-body-strong)]">
                    <ChevronDown size={14} className={cn('shrink-0 transition-transform', collapsed && '-rotate-90')} aria-hidden />
                    <span className="truncate">{group.directoryLabel}</span>
                  </span>
                  <span className="shrink-0 text-12 tabular-nums text-[var(--text-secondary-mid)]">
                    {t('bots.activity.countItems', { count: group.files.length })}
                  </span>
                </button>
                {!collapsed && shown.map(file => <MaterialRow key={file.path} file={file} onPreview={onPreview} />)}
                {!collapsed && group.files.length > 2 && (
                  <button
                    type="button"
                    onClick={() => toggleSet(setExpandedGroups, group.directory)}
                    className="mb-1 ml-6 inline-flex h-7 items-center rounded-lg px-1.5 text-12 font-medium text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    {expanded
                      ? t('bots.activity.files.collapseGroup')
                      : t('bots.activity.files.expandGroup', { count: rest })}
                  </button>
                )}
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}

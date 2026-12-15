import { useTranslation } from 'react-i18next';

export function AssignmentSource({ original }: { original: string }) {
  const { t } = useTranslation();
  return <details className="ml-auto min-w-0 max-w-full text-12 text-[var(--text-secondary)]">
    <summary className="cursor-pointer text-right">{t('chat.ghostHook.viewOriginal')}</summary>
    <div className="select-text whitespace-pre-wrap break-words">{original}</div>
  </details>;
}

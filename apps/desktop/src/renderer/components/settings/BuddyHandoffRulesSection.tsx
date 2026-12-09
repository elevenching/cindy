import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsField } from '@/components/ui/settings-rows';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import appI18n from 'i18next';
import { cn } from '@/lib/utils';
import { useBuddyHandoffRules } from '@/hooks/useBuddyHandoffRules';
import { toast } from '@/lib/toast';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import { BUDDY_HANDOFF_RULES_MAX_LENGTH, type BuddyHandoffRulesSyncScope } from '../../../shared/appPreferenceControl';

export function BuddyHandoffRulesSection() {
  const {
    value,
    customized,
    revision,
    syncScope,
    synced,
    ownerKey,
    setValue,
    resetValue,
  } = useBuddyHandoffRules();
  return (
    <BuddyHandoffRulesEditor
      value={value}
      ready={revision !== null}
      unavailable={false}
      customized={customized}
      revision={revision}
      syncScope={syncScope}
      synced={synced}
      ownerKey={ownerKey}
      setValue={setValue}
      resetValue={resetValue}
    />
  );
}

export interface BuddyHandoffRulesEditorProps {
  value: string;
  ready: boolean;
  unavailable: boolean;
  customized: boolean;
  revision: string | null;
  syncScope: BuddyHandoffRulesSyncScope;
  synced: boolean;
  ownerKey: string;
  setValue(value: string, revision: string): Promise<void> | void;
  resetValue(revision: string): Promise<void> | void;
  onDirtyChange?(dirty: boolean): void;
}

export function BuddyHandoffRulesEditor({
  value,
  ready,
  unavailable,
  customized,
  revision,
  syncScope,
  synced,
  ownerKey,
  setValue,
  resetValue,
  onDirtyChange,
}: BuddyHandoffRulesEditorProps) {
  const { t } = useTranslation();
  const setting = useSettingDefinition(personalizationDetailsSettings.buddyHandoffRulesInput);

  const [draft, setDraft] = useState({ value, revision, ownerKey });
  const previousValue = useRef(value);
  const [saving, setSaving] = useState(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const savingRef = useRef(false);

  useEffect(() => {
    const previous = previousValue.current;
    previousValue.current = value;
    setDraft((current) =>
      current.ownerKey !== ownerKey || current.value === previous || current.value === value
        ? { value, revision, ownerKey }
        : current,
    );
  }, [value, revision, ownerKey]);

  const currentValue = draft.ownerKey === ownerKey ? draft.value : value;
  const voice = useFieldVoiceInput({
    draftKey: `buddy-handoff-rules:${ownerKey}`,
    inputRef: textareaRef,
    value: currentValue,
    onChange: (next) =>
      setDraft((current) => ({
        value: next,
        revision: current.value === value ? revision : current.revision,
        ownerKey,
      })),
    disabled: !ready || saving,
  });

  const length = voice.displayText.length;
  const overLimit = length > BUDDY_HANDOFF_RULES_MAX_LENGTH;
  const dirty = voice.displayText !== value;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  const conflicted = dirty && draft.revision !== revision;
  const busy = saving || stoppingVoice;
  const canSave = ready && dirty && !overLimit && !busy && !conflicted;

  const handleSave = useCallback(async () => {
    if (!canSave || !draft.revision || savingRef.current) return;
    savingRef.current = true;
    let finalValue = currentValue;
    if (voice.isBusy) {
      setStoppingVoice(true);
      try {
        const stoppedValue = await voice.stop();
        if (stoppedValue === null) {
          savingRef.current = false;
          return;
        }
        finalValue = stoppedValue;
      } finally {
        setStoppingVoice(false);
      }
      if (finalValue.length > BUDDY_HANDOFF_RULES_MAX_LENGTH || finalValue === value) {
        savingRef.current = false;
        return;
      }
    }
    setSaving(true);
    try {
      await setValue(finalValue, draft.revision);
      toast.success(t('settings.buddyHandoffRules.toast.saved'));
    } catch {
      toast.error(t('hostSettings.saveFailed'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [canSave, currentValue, draft.revision, setValue, t, value, voice.isBusy, voice.stop]);

  const handleReset = useCallback(async () => {
    if (!ready || !revision || !customized || busy || conflicted || savingRef.current) return;
    if (voice.isBusy) void voice.cancel();
    savingRef.current = true;
    setSaving(true);
    try {
      await resetValue(revision);
      toast.success(t('settings.buddyHandoffRules.toast.saved'));
    } catch {
      toast.error(t('hostSettings.saveFailed'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [ready, revision, customized, busy, conflicted, resetValue, t, voice.cancel, voice.isBusy]);

  const counter = `${length.toLocaleString(appI18n.language)} / ${BUDDY_HANDOFF_RULES_MAX_LENGTH.toLocaleString(appI18n.language)}`;
  const scopeNoticeKey = syncScope === 'account-cloud'
    ? synced
      ? 'settings.buddyHandoffRules.scopeCloudSynced'
      : 'settings.buddyHandoffRules.scopeCloudPending'
    : 'settings.buddyHandoffRules.scopeLocalOnly';

  return (
    <SettingsCard>
      <SettingsField title={setting.title} hint={setting.description}>
        <div
          className={cn(
            'flex flex-col rounded-lg',
            'bg-[var(--settings-input-bg)]',
            'border border-[var(--settings-input-border)]',
            'focus-within:border-[var(--settings-input-border-focus)]',
            'transition-colors',
          )}
        >
          <textarea
            {...setting.anchorProps}
            {...setting.controlProps}
            ref={textareaRef}
            value={voice.displayText}
            readOnly={voice.isBusy}
            disabled={!ready || saving}
            onChange={(e) =>
              setDraft((current) => ({
                value: e.target.value,
                revision: current.value === value ? revision : current.revision,
                ownerKey,
              }))
            }
            placeholder={t('settings.buddyHandoffRules.placeholder')}
            aria-label={t('settings.buddyHandoffRules.ariaLabel')}
            rows={8}
            className={cn(
              'min-h-[176px] w-full resize-y bg-transparent',
              'px-4 pt-3.5 pb-1',
              'text-13 leading-[1.6] text-[var(--settings-input-text)]',
              'placeholder:font-normal placeholder:text-[var(--settings-input-placeholder)]',
              'outline-none',
            )}
            style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
          />
          <div className="flex items-center justify-end px-2.5 pb-2.5 pt-1">
            <VoiceInputButton {...voice.buttonProps} testId="buddy-handoff-rules-voice" tipSide="top" />
          </div>
        </div>
        <FieldVoiceInputNotice {...voice.noticeProps} />

        <p className="text-12 text-[var(--settings-source-meta)]">
          {t(scopeNoticeKey)}
        </p>

        {(unavailable || conflicted) && (
          <p role="status" className="text-13 text-[var(--settings-section-desc)]">
            {t(unavailable ? 'hostSettings.loadFailed' : 'hostSettings.changed')}
          </p>
        )}
        <div className="flex items-center justify-between gap-3">
          <p
            className={cn(
              'text-12 tabular-nums',
              overLimit
                ? 'text-[var(--settings-error-text)]'
                : 'text-[var(--settings-source-meta)]',
            )}
            style={{ letterSpacing: '0.12px' }}
            aria-live="polite"
          >
            {counter}
            {overLimit ? t('settings.buddyHandoffRules.overLimit') : ''}
          </p>

          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              type="button"
              onClick={handleReset}
              disabled={!ready || !customized || busy || conflicted}
            >
              {t('settings.buddyHandoffRules.reset')}
            </Button>
            <Button
              {...setting.controlProps}
              variant="cta"
              size="md"
              compact
              type="button"
              onClick={handleSave}
              disabled={!canSave}
              loading={busy}
            >
              {t('settings.buddyHandoffRules.save')}
            </Button>
          </div>
        </div>
      </SettingsField>
    </SettingsCard>
  );
}

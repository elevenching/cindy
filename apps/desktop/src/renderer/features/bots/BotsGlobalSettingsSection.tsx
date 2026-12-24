import { additionalSettings } from '@/components/settings/AdditionalSettings.settings-search';
import { useSettingDefinition } from '@/components/settings/useSettingDefinition';
import { useBotTranslation } from './botPronounContext';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useComposerFollowUpPreference } from '@/hooks/useComposerFollowUpPreference';
import { useBotFollowUpPreference } from './useBotFollowUpPreference';
import { useBotPendingTaskOpenTargetPreference } from './useBotPendingTaskOpenTargetPreference';
import { useBotReplyTargetPreference } from './useBotReplyTargetPreference';

export function BotsGlobalSettingsSection() {
  const { t } = useBotTranslation();
  const replySetting = useSettingDefinition(additionalSettings.botReplyTarget, t);
  const followUpSetting = useSettingDefinition(additionalSettings.botFollowUpBehavior, t);
  const replyTarget = useBotReplyTargetPreference();
  const botFollowUp = useBotFollowUpPreference();
  const globalFollowUp = useComposerFollowUpPreference();

  const followUpHint = botFollowUp.preference === 'follow'
    ? t('bots.globalSettings.followUp.hintFollow', {
        current: t(`settings.composer.followUp.options.${globalFollowUp.preference}`),
      })
    : t(`bots.globalSettings.followUp.hint${botFollowUp.preference === 'steer' ? 'Steer' : 'Queue'}`);
  const openTargetSetting = useSettingDefinition(additionalSettings.botPendingTaskOpenTarget, t);
  const openTarget = useBotPendingTaskOpenTargetPreference();

  return (
    <SettingsSection title={t('bots.globalSettings.title')}>
      <SettingsCard>
        <SettingsRow
          {...replySetting.anchorProps}
          title={replySetting.title}
          hint={replySetting.description}
          trailing={
            <Switch {...replySetting.controlProps}
              aria-label={replySetting.title}
              className="shrink-0"
              checked={replyTarget.enabled}
              onCheckedChange={(value) => replyTarget.setEnabled(value === true)}
            />
          }
        />
        <SettingsRow
          {...followUpSetting.anchorProps}
          className="cindy-segmented-row"
          title={followUpSetting.title}
          hint={followUpHint}
          trailing={
            <div className="cindy-segmented-row-actions">
              <SegmentedControl
                {...followUpSetting.controlProps}
                aria-label={t('bots.globalSettings.followUp.ariaLabel')}
                value={botFollowUp.preference}
                onValueChange={botFollowUp.setPreference}
                options={followUpSetting.options}
              />
            </div>
          }
        />
        <SettingsRow
          {...openTargetSetting.anchorProps}
          className="cindy-segmented-row"
          title={openTargetSetting.title}
          hint={openTargetSetting.description}
          trailing={
            <div className="cindy-segmented-row-actions">
              <SegmentedControl
                {...openTargetSetting.controlProps}
                aria-label={openTargetSetting.title}
                value={openTarget.target}
                onValueChange={openTarget.setTarget}
                options={openTargetSetting.options}
              />
            </div>
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}

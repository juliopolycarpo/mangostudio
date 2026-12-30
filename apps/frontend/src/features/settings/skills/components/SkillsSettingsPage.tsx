/**
 * Skills settings page: third-party source opt-ins plus per-skill toggles.
 */

import { Sparkles } from 'lucide-react';

import { SettingsPage } from '@/components/settings/SettingsPage';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { SettingsLoadError, SettingsLoading } from '@/components/settings/SettingsStates';
import { Callout } from '@/components/ui/Callout';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_LG } from '@/lib/icon-sizes';

import { useSkillSettings } from '../hooks/use-skill-settings';
import { SkillRow } from './SkillRow';
import { SkillSourceToggles } from './SkillSourceToggles';

export function SkillsSettingsPage() {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.skills;
  const { skills, sources, isLoading, error, refetch } = useSkillSettings();

  return (
    <SettingsPage title={s.title} description={s.description}>
      {error && <SettingsLoadError message={s.loadError} onRetry={() => void refetch()} />}
      {isLoading ? (
        <SettingsLoading shape="card" count={2} />
      ) : !sources ? null : (
        <>
          <SkillSourceToggles sources={sources} />

          {skills.length === 0 ? (
            <Card padded={false}>
              <EmptyState icon={<Sparkles size={ICON_LG} />} title={s.noSkills} />
            </Card>
          ) : (
            <SettingsSection
              title={s.installedTitle}
              notice={
                skills.some((skill) => skill.shadowed) ? (
                  <Callout tone="info">{s.shadowedNotice}</Callout>
                ) : undefined
              }
            >
              {skills.map((skill) => (
                <SkillRow key={skill.key} descriptor={skill} />
              ))}
            </SettingsSection>
          )}
        </>
      )}
    </SettingsPage>
  );
}

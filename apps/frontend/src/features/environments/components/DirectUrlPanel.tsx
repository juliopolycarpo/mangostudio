/**
 * Direct URL half of an environment card: the address the hub dials and the
 * write-only serve token stored in the OS secret store.
 */

import type { Environment, HttpEnvironmentConfig } from '@mangostudio/shared/environments';
import {
  hasHttpScheme,
  shouldWarnPlaintextHttpRuntime,
} from '@mangostudio/shared/environments/values';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Input } from '@/components/ui/Input';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_MD } from '@/lib/icon-sizes';
import { resolveApiErrorMessage } from '@/lib/utils';

import { useRuntimeLifecycleQuery, useUpdateEnvironmentMutation } from '../queries';
import { runtimeShellCommands } from '../runtime-command';
import { CommandGroup, EntityPanel } from './EntityPanel';
import { ServiceInstallStep, ShellCommandLines } from './ShellCommandLines';

function parseUrl(address: string): URL | null {
  try {
    return new URL(address);
  } catch {
    return null;
  }
}

function serveListenArgs(url: URL | null): string {
  if (!url) return 'serve --listen <host:port>';
  // The runtime does not serve TLS: the proxy that does already has the address's own port.
  if (url.protocol === 'https:') {
    return `serve --listen 127.0.0.1:${url.port === '8787' ? '8788' : '8787'}`;
  }
  return `serve --listen ${url.hostname}:${url.port || '80'}`;
}

interface DirectUrlPanelProps {
  readonly environment: Environment;
}

function httpConfig(environment: Environment): HttpEnvironmentConfig {
  const config = environment.config as Partial<HttpEnvironmentConfig>;
  return { baseUrl: typeof config.baseUrl === 'string' ? config.baseUrl : '' };
}

export function DirectUrlPanel({ environment }: DirectUrlPanelProps) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities.directUrl;
  const update = useUpdateEnvironmentMutation();
  const lifecycle = useRuntimeLifecycleQuery(environment.id, true);
  const shells = runtimeShellCommands(lifecycle.data?.manualCommands);
  const initial = httpConfig(environment);
  // `null` until someone types: an untouched address follows the stored one.
  const [baseUrlDraft, setBaseUrlDraft] = useState<string | null>(null);
  const baseUrl = baseUrlDraft ?? initial.baseUrl;
  const [baseUrlLeft, setBaseUrlLeft] = useState(false);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);

  const trimmedBaseUrl = baseUrl.trim();
  const trimmedToken = token.trim();
  const baseChanged = baseUrlDraft !== null && trimmedBaseUrl !== initial.baseUrl;
  const schemeMissing = baseChanged && trimmedBaseUrl.length > 0 && !hasHttpScheme(trimmedBaseUrl);
  const canSave =
    !schemeMissing && ((baseChanged && trimmedBaseUrl.length > 0) || trimmedToken.length > 0);
  const servedUrl = parseUrl(trimmedBaseUrl || initial.baseUrl);
  const warnPlaintext = shouldWarnPlaintextHttpRuntime(trimmedBaseUrl);

  const save = async () => {
    if (!canSave) return;
    setError(null);
    try {
      await update.mutateAsync({
        id: environment.id,
        updates: {
          ...(baseChanged ? { config: { baseUrl: trimmedBaseUrl } } : {}),
          ...(trimmedToken ? { token: trimmedToken } : {}),
        },
      });
      // Anything typed while this was in flight has not been saved, and is kept.
      setToken((current) => (current === token ? '' : current));
      setBaseUrlDraft((current) => (current === baseUrlDraft ? null : current));
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, labels.saveFailed));
    }
  };

  return (
    <EntityPanel
      testId="direct-url-panel"
      icon={<KeyRound size={ICON_MD} />}
      title={labels.title}
      description={labels.description}
    >
      <Input
        id={`direct-url-base-${environment.id}`}
        label={labels.baseUrlLabel}
        value={baseUrl}
        // Not while the first address is still being typed: "h" is a start, not a mistake.
        error={schemeMissing && baseUrlLeft ? labels.schemeMissing : undefined}
        hint={labels.baseUrlHint}
        onBlur={() => setBaseUrlLeft(true)}
        onChange={(event) => setBaseUrlDraft(event.target.value)}
      />

      {warnPlaintext ? <Callout tone="warning">{labels.plaintextWarning}</Callout> : null}

      <div className="space-y-1">
        <Input
          id={`direct-url-token-${environment.id}`}
          label={labels.tokenLabel}
          type="password"
          autoComplete="off"
          value={token}
          placeholder={environment.hasRuntimeToken ? '••••••••' : undefined}
          onChange={(event) => setToken(event.target.value)}
        />
        <p className="text-xs text-fg-muted">{labels.tokenHint}</p>
        <p className="text-xs text-fg-muted">
          {environment.hasRuntimeToken ? labels.tokenSet : labels.tokenMissing}
        </p>
      </div>

      {error ? (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      ) : null}

      <Button
        variant="secondary"
        disabled={!canSave}
        loading={update.isPending}
        onClick={() => void save()}
      >
        {environment.hasRuntimeToken && trimmedToken ? labels.tokenReplace : labels.tokenSave}
      </Button>

      <CommandGroup
        title={labels.stepServe}
        hint={servedUrl?.protocol === 'https:' ? labels.serveBehindProxy : undefined}
      >
        <ShellCommandLines
          powerShellLabel={labels.stepServePowerShell}
          shells={shells}
          command={({ runtime }) => `${runtime} ${serveListenArgs(servedUrl)}`}
        />
        <ServiceInstallStep
          shells={shells}
          label={labels.stepService}
          powerShellLabel={labels.stepServePowerShell}
          hint={labels.serviceHint}
        />
      </CommandGroup>
    </EntityPanel>
  );
}

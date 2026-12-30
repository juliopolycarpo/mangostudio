import type { Environment, RuntimeRemoval } from '@mangostudio/shared/environments';
import type { RuntimeCapabilityManifest } from '@mangostudio/shared/runtime-contract';
import { Cable, Check, Pencil, Plus, Server, Trash2, Unplug, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Checkbox } from '@/components/ui/Checkbox';
import { Chip } from '@/components/ui/Chip';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { FIELD_CLASS } from '@/components/ui/Input';
import { StatusDot } from '@/components/ui/StatusDot';
import { useToast } from '@/components/ui/Toast';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD } from '@/lib/icon-sizes';
import { isComposingKey } from '@/lib/keyboard';
import { secretsLeftMessage, secretsLeftTone } from '@/lib/secrets-left-message';
import { ApiError, cn, resolveApiErrorMessage } from '@/lib/utils';

import { formatBytes, toolchainSummary } from '../format';
import { useCachedRuntimeStatuses } from '../hooks/use-runtime-status';
import { MachineOnboardingWizard } from '../onboarding/MachineOnboardingWizard';
import {
  useConnectEnvironmentMutation,
  useDisconnectEnvironmentMutation,
  useEnvironmentEntitiesQuery,
  useEnvironmentUsageQuery,
  useRemoveEnvironmentMutation,
  useRuntimeLifecycleQuery,
  useRuntimeSlotBytesQuery,
  useUpdateEnvironmentMutation,
} from '../queries';
import { installedRuntimeCommand } from '../runtime-command';
import { AddEnvironmentDialog } from './AddEnvironmentDialog';
import { ContainerPanel } from './ContainerPanel';
import { CopyLine } from './CopyLine';
import { DirectUrlPanel } from './DirectUrlPanel';
import { EntityPanel } from './EntityPanel';
import { ENVIRONMENT_STATE_TONE } from './environment-status-tone';
import { EnvironmentPageState } from './EnvironmentPageState';
import { EnvironmentUsageNote, isEnvironmentUsed } from './EnvironmentUsageNote';
import { InstallTrustToggle } from './InstallTrustToggle';
import { RuntimeLifecyclePanel } from './RuntimeLifecyclePanel';
import { RuntimePairingPanel } from './RuntimePairingPanel';
import { SshPanel } from './SshPanel';
import { TOOL_CARD_SURFACE } from './ToolCard';

export function EnvironmentEntitiesOverview() {
  const { t } = useI18n(environmentsMessages);
  const environments = useEnvironmentEntitiesQuery();
  const [adding, setAdding] = useState(false);
  const [onboarding, setOnboarding] = useState(false);

  return (
    <section className="space-y-3" data-testid="overview-environments">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-fg">{t.environments.entities.title}</h2>
          <p className="text-sm text-fg-muted">{t.environments.entities.description}</p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => setAdding(true)}>
          <Plus size={ICON_MD} />
          {t.environments.entities.add.trigger}
        </Button>
      </div>

      {adding ? (
        <AddEnvironmentDialog
          onClose={() => setAdding(false)}
          onStartOnboarding={() => {
            setAdding(false);
            setOnboarding(true);
          }}
        />
      ) : null}

      {onboarding ? <MachineOnboardingWizard onClose={() => setOnboarding(false)} /> : null}

      {environments.isPending && !environments.data ? (
        <EnvironmentPageState variant="loading" size="section" />
      ) : environments.isError && !environments.data ? (
        <EnvironmentPageState
          variant="error"
          size="section"
          onRetry={() => void environments.refetch()}
        />
      ) : (
        <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3">
          {(environments.data ?? []).map((environment) => (
            <EnvironmentEntityCard key={environment.id} environment={environment} />
          ))}
        </div>
      )}
    </section>
  );
}

function EnvironmentEntityCard({ environment }: { environment: Environment }) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities;
  const { toast } = useToast();
  const connect = useConnectEnvironmentMutation();
  const disconnect = useDisconnectEnvironmentMutation();
  const update = useUpdateEnvironmentMutation();
  const remove = useRemoveEnvironmentMutation();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(environment.name);
  const [actionError, setActionError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removeRuntime, setRemoveRuntime] = useState(false);
  const removableRuntime =
    environment.transportKind === 'wsl' || environment.transportKind === 'ssh';
  const runtimeRemoval = useRuntimeLifecycleQuery(environment.id, removing && removableRuntime);
  const slotBytes = useRuntimeSlotBytesQuery(
    environment.id,
    removing && runtimeRemoval.data?.runtimeRemoval?.allowed === true
  );
  const usage = useEnvironmentUsageQuery(environment.id, removing);
  const busy = connect.isPending || disconnect.isPending || update.isPending || remove.isPending;
  const editButton = useRef<HTMLButtonElement>(null);
  const editEnded = useRef(false);
  // The control that ended the edit is gone with it, which leaves the focus on the page body.
  // Not before the save has settled: until then the button is disabled and takes no focus.
  useEffect(() => {
    if (editing || busy || !editEnded.current) return;
    editEnded.current = false;
    if (document.activeElement === document.body) editButton.current?.focus();
  }, [editing, busy]);
  const state = environment.status.state;
  // An attempt can take minutes (a cold image pull may run for half an hour), so its button stops
  // it. The hub answers a Connect only when it settles, which makes a pending one an attempt too.
  const canDisconnect = state === 'connected' || state === 'connecting' || connect.isPending;
  const connectStopped = useRef(false);
  const updating = environment.status.updating === true;
  // The flag only means something while the attempt is still open; a stale one
  // on a settled status would read as a hang that is already over.
  const handshaking = state === 'connecting' && environment.status.handshaking === true;

  const runConnectionAction = async () => {
    setActionError(null);
    try {
      if (canDisconnect) {
        connectStopped.current = connect.isPending;
        await disconnect.mutateAsync(environment.id);
        return;
      }
      connectStopped.current = false;
      await connect.mutateAsync(environment.id).catch((error: unknown) => {
        // The hub refuses the attempt it was asked to stop; that is not a failure to report.
        if (!connectStopped.current) throw error;
      });
    } catch (error) {
      connectStopped.current = false;
      setActionError(
        error instanceof ApiError && error.details?.reason === 'credential-refused'
          ? labels.directUrl.tokenRefused
          : resolveApiErrorMessage(error, labels.actionFailed)
      );
    }
  };

  const endEditing = () => {
    editEnded.current = true;
    setEditing(false);
  };

  const saveName = async () => {
    const nextName = name.trim();
    if (!nextName || nextName === environment.name) {
      cancelEditing();
      return;
    }
    setActionError(null);
    try {
      await update.mutateAsync({ id: environment.id, updates: { name: nextName } });
      endEditing();
    } catch (error) {
      setActionError(resolveApiErrorMessage(error, labels.updateFailed));
    }
  };

  const cancelEditing = () => {
    setName(environment.name);
    endEditing();
  };

  const removeEnvironment = async () => {
    setRemoveError(null);
    try {
      const { secretsLeft } = await remove.mutateAsync({ id: environment.id, removeRuntime });
      setRemoving(false);
      if (secretsLeft) {
        toast(secretsLeftMessage(secretsLeft, labels.tokenLeft), secretsLeftTone(secretsLeft));
      }
    } catch (error) {
      if (error instanceof ApiError && error.details?.reason === 'runtime-not-removable') {
        setRemoveRuntime(false);
        setRemoveError(labels.runtimeNoLongerRemovable);
        void runtimeRemoval.refetch();
        return;
      }
      if (error instanceof ApiError && error.details?.reason === 'still-used') {
        // A chat or server took the environment after the dialog had read its uses.
        const { data } = await usage.refetch();
        if (isEnvironmentUsed(data)) return;
      }
      setRemoveError(resolveApiErrorMessage(error, labels.removeFailed));
    }
  };

  return (
    <article
      // A grid item is as wide as its longest command unless it may shrink.
      className={cn(TOOL_CARD_SURFACE, 'min-w-0 space-y-3 p-4')}
      data-testid="environment-entity-card"
      data-environment-id={environment.id}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <Server size={ICON_MD} className="mt-0.5 shrink-0 text-fg-muted" aria-hidden="true" />
          <div className="min-w-0">
            {editing ? (
              <label className="block">
                <span className="sr-only">{labels.nameLabel}</span>
                <input
                  value={name}
                  // eslint-disable-next-line jsx-a11y/no-autofocus -- "Edit name" opens this field at the other end of the card; focus also scrolls to it.
                  autoFocus
                  onChange={(event) => setName(event.target.value)}
                  onKeyDown={(event) => {
                    if (isComposingKey(event.nativeEvent)) return;
                    // The field sits outside a form, so Enter and Escape have
                    // to be bound here to reach the Save and Cancel buttons.
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      if (!busy) void saveName();
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      cancelEditing();
                    }
                  }}
                  className={FIELD_CLASS}
                />
              </label>
            ) : (
              <h3 className="truncate text-sm font-semibold text-fg">{environment.name}</h3>
            )}
            {/* The plain facts read as one phrase joined by " · ", the way inline
                metadata is joined across this area; a badge is kept only for a
                state that needs a pill. */}
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
              <span>
                {[
                  labels.transport[environment.transportKind],
                  ...(environment.virtual ? [labels.virtual] : []),
                  ...(environment.enabled ? [] : [labels.disabled]),
                ].join(' · ')}
              </span>
              {environment.transportKind === 'container' ? (
                <Badge>{labels.container.badge}</Badge>
              ) : null}
              {environment.status.offlineRuntimeCache ? (
                <Badge variant="info" title={labels.offlineCacheHint}>
                  {labels.offlineCache}
                </Badge>
              ) : null}
            </p>
          </div>
        </div>
        <span className="flex shrink-0 items-center gap-2 text-xs text-fg-muted">
          {/* A binary handoff reads as a live operation, not as the outage it looks like. */}
          <StatusDot
            tone={updating ? 'warning' : ENVIRONMENT_STATE_TONE[state]}
            pulse={updating || state === 'connecting'}
          />
          {updating
            ? labels.status.updating
            : environment.status.pullingImage
              ? labels.status.pulling
              : handshaking
                ? labels.handshakingLabel
                : environment.status.boundElsewhere
                  ? labels.status.boundElsewhere
                  : labels.status[state]}
        </span>
      </div>

      {handshaking ? (
        <p className="text-xs text-fg-muted" data-testid="environment-handshaking">
          {labels.handshakingHint}
        </p>
      ) : null}

      {environment.status.boundElsewhere ? (
        <Callout tone="warning" data-testid="environment-bound-elsewhere">
          {labels.boundElsewhereHint}
        </Callout>
      ) : null}

      {environment.status.localFailureReason ? (
        <Callout tone="warning" data-testid="local-failure-reason">
          {labels.local.reason[environment.status.localFailureReason]}
        </Callout>
      ) : null}

      <CapabilityChips environment={environment} />

      <ToolchainSummaryLine environment={environment} />

      <RuntimeRelease environment={environment} />

      <PermissionsRow environment={environment} />

      <RuntimeLifecyclePanel environment={environment} />

      {environment.transportKind === 'websocket' ? (
        <RuntimePairingPanel environmentId={environment.id} />
      ) : null}

      {environment.transportKind === 'http' ? <DirectUrlPanel environment={environment} /> : null}

      {environment.transportKind === 'ssh' ? <SshPanel environment={environment} /> : null}

      {environment.transportKind === 'container' ? (
        <ContainerPanel environment={environment} />
      ) : null}

      <InstallTrustToggle environment={environment} />

      {actionError ? (
        <Callout tone="danger" role="alert">
          {actionError}
        </Callout>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t border-stroke pt-3">
        {/* A paired runtime dials in by itself: the hub cannot connect it, and one it
            disconnects is back a second later. Revoking its token is what ends it. */}
        {environment.transportKind === 'websocket' ? null : (
          <Button
            variant="secondary"
            size="sm"
            onClick={(event) => {
              // The second half of a double click on Connect would stop what the first one started.
              if (event.detail < 2) void runConnectionAction();
            }}
            disabled={
              disconnect.isPending || update.isPending || remove.isPending || !environment.enabled
            }
          >
            {canDisconnect ? <Unplug size={ICON_MD} /> : <Cable size={ICON_MD} />}
            {canDisconnect ? labels.disconnect : labels.connect}
          </Button>
        )}

        {!environment.virtual && editing ? (
          <>
            <Button variant="secondary" size="sm" onClick={() => void saveName()} disabled={busy}>
              <Check size={ICON_MD} />
              {labels.save}
            </Button>
            <Button variant="subtle" size="sm" onClick={cancelEditing} disabled={busy}>
              <X size={ICON_MD} />
              {labels.cancel}
            </Button>
          </>
        ) : null}

        {!environment.virtual && !editing ? (
          <>
            <Button
              ref={editButton}
              variant="subtle"
              size="sm"
              onClick={() => {
                setName(environment.name);
                setEditing(true);
              }}
              disabled={busy}
            >
              <Pencil size={ICON_MD} />
              {labels.edit}
            </Button>
            <Button
              variant="subtle-danger"
              size="sm"
              onClick={() => {
                setRemoveRuntime(false);
                setRemoveError(null);
                setRemoving(true);
              }}
              disabled={busy}
              className="ml-auto"
            >
              <Trash2 size={ICON_MD} />
              {labels.remove}
            </Button>
          </>
        ) : null}
      </div>

      {removing ? (
        <ConfirmDialog
          title={labels.removeDialogTitle}
          description={formatMessage(labels.removeConfirm, { name: environment.name })}
          entityName={environment.name}
          confirmLabel={labels.remove}
          cancelLabel={labels.cancel}
          isPending={remove.isPending}
          confirmDisabled={isEnvironmentUsed(usage.data)}
          onCancel={() => setRemoving(false)}
          onConfirm={() => void removeEnvironment()}
        >
          {isEnvironmentUsed(usage.data) ? (
            <EnvironmentUsageNote usage={usage.data} />
          ) : (
            <RuntimeKeptNote removal={runtimeRemoval.data?.runtimeRemoval} />
          )}
          {runtimeRemoval.data?.runtimeRemoval?.allowed && !isEnvironmentUsed(usage.data) ? (
            <label className="flex cursor-pointer items-start gap-2 rounded-sm bg-control px-3 py-2 text-left text-sm text-fg">
              <Checkbox
                checked={removeRuntime}
                onChange={(event) => setRemoveRuntime(event.target.checked)}
                className="mt-0.5"
              />
              <span>
                {formatMessage(labels.removeRuntimeBytes, {
                  bytes: slotBytes.data ? formatBytes(slotBytes.data) : '—',
                })}
              </span>
            </label>
          ) : null}
          {removeError ? (
            <Callout tone="danger" role="alert">
              {removeError}
            </Callout>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </article>
  );
}

/** Why the runtime stays on the machine, where removing it is not on offer. */
function RuntimeKeptNote({ removal }: { removal: RuntimeRemoval | undefined }) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities;
  if (!removal || removal.allowed) return null;
  const text =
    removal.reason === 'custom-path'
      ? formatMessage(labels.runtimeKeptCustomPath, { path: removal.runtimePath })
      : formatMessage(labels.runtimeKeptShared, {
          environments: [
            ...removal.environments,
            ...(removal.otherAccounts ? [labels.runtimeKeptOtherAccounts] : []),
          ].join(', '),
        });
  return <Callout className="break-words text-left">{text}</Callout>;
}

/**
 * "Node {version} ({source}) · Bun {version}" for this machine, read off its
 * own runtime statuses.
 *
 * Reads the query cache and never fetches. The full runtime probe spawns
 * `bun`, `node`, `fnm` and `git` (plus `winget` on Windows) on the machine, and
 * a grid of cards would fan that across the fleet to print one decorative line.
 * The runtimes screen or the local overview put these statuses in the cache; a
 * machine nobody has probed yet shows no line. Renders nothing rather than a
 * loading state — the line either has an answer or it does not exist yet.
 */
function ToolchainSummaryLine({ environment }: { environment: Environment }) {
  const { t } = useI18n(environmentsMessages);
  const runtimes = useCachedRuntimeStatuses(environment.id);
  const summary = toolchainSummary(t, runtimes.data);
  if (!summary) return null;

  return (
    <p className="text-xs text-fg-muted" data-testid="environment-toolchain-summary">
      {summary}
    </p>
  );
}

/**
 * Which release answered on the other end.
 *
 * Only shown once it drifts from the hub's. A runtime the hub spawns is always
 * its own release, so printing a version on every card would be noise; a
 * runtime that dials in is installed on someone else's machine and may sit a
 * release behind, which the hub allows on purpose — and something allowed
 * silently is something nobody fixes.
 */
function RuntimeRelease({ environment }: { environment: Environment }) {
  const { t } = useI18n(environmentsMessages);
  const { runtimeVersion, runtimeVersionDrift } = environment.status;
  if (!runtimeVersion || !runtimeVersionDrift) return null;

  return (
    <Callout tone="warning">
      {formatMessage(t.environments.entities.runtimeVersionDrift, { version: runtimeVersion })}
    </Callout>
  );
}

function CapabilityChips({ environment }: { environment: Environment }) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities;
  const manifest = environment.status.manifest;
  if (!manifest) {
    return <p className="text-xs text-fg-subtle">{labels.noManifest}</p>;
  }

  const chips = [
    formatMessage(labels.platform, { platform: manifest.platform, arch: manifest.arch }),
    manifest.git.available
      ? formatMessage(labels.git, { version: manifest.git.version ?? '' }).trim()
      : labels.gitUnavailable,
    manifest.shells.length > 0
      ? formatMessage(labels.shells, { shells: manifest.shells.join(', ') })
      : undefined,
    manifest.features.checkpoints ? labels.checkpoints : undefined,
  ].filter((chip): chip is string => Boolean(chip));

  return (
    <ul className="flex list-none flex-wrap gap-2" aria-label={labels.description}>
      {chips.map((chip) => (
        <li key={chip}>
          <Chip>{chip}</Chip>
        </li>
      ))}
    </ul>
  );
}

const FEATURE_KEYS = [
  'tools',
  'git',
  'probing',
  'mcp',
  'library',
  'checkpoints',
  'fsRead',
  'fsWrite',
  'shell',
  'update',
] as const satisfies ReadonlyArray<keyof RuntimeCapabilityManifest['features']>;

/**
 * Consent the connected machine recorded. Shown when the profile is narrower
 * than full, or when any feature flag is explicitly false — distinct from the
 * disconnected `noManifest` copy above.
 */
function PermissionsRow({ environment }: { environment: Environment }) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities.permissions;
  const manifest = environment.status.manifest;
  const lifecycle = useRuntimeLifecycleQuery(environment.id, Boolean(manifest));
  if (!manifest) return null;

  const denied = FEATURE_KEYS.filter((key) => isRefused(manifest, key));
  const profile = manifest.profile;
  const narrowed = (profile !== undefined && profile !== 'full') || denied.length > 0;
  if (!narrowed) return null;

  // The path the runtime itself reports: it is on no `PATH` over there, and an
  // SSH environment may keep it anywhere.
  const setupCommand = installedRuntimeCommand(
    lifecycle.data?.health?.binaryPath ?? 'mangostudio-runtime',
    `setup --slot ${setupSlotFor(environment)}`
  );
  const stale = lifecycle.data?.stale === true;

  return (
    <EntityPanel
      testId="environment-permissions"
      title={labels.title}
      meta={
        <>
          {profile ? <Badge>{labels.profile[profile]}</Badge> : null}
          {stale ? <Badge variant="warning">{t.environments.entities.runtime.stale}</Badge> : null}
        </>
      }
    >
      {denied.length > 0 ? (
        <div className="space-y-1">
          <p className="text-xs text-fg-muted">{labels.deniedIntro}</p>
          <ul className="flex list-none flex-wrap gap-2">
            {denied.map((capability) => {
              const capabilityLabels = t.environments.entities.permissions.capabilities;
              const label =
                capability in capabilityLabels
                  ? capabilityLabels[capability as keyof typeof capabilityLabels]
                  : capability;
              return (
                <li key={capability}>
                  <Chip>{label}</Chip>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {denied.includes('shell') ? null : (
        <Callout tone="warning">{labels.allowShellHonesty}</Callout>
      )}

      {lifecycle.isPending ? null : <CopyLine label={labels.setupCommand} value={setupCommand} />}
    </EntityPanel>
  );
}

/**
 * Whether the machine's owner refused a capability, as opposed to the machine
 * not having it. `features` is the intersection of the two, so it cannot tell
 * them apart on its own: a full-consent machine with no git binary reports
 * `features.git === false` and would otherwise be listed here as denied.
 * Peers that predate `allow` have only the intersection to offer.
 */
function isRefused(
  manifest: RuntimeCapabilityManifest,
  key: (typeof FEATURE_KEYS)[number]
): boolean {
  const allow = manifest.allow;
  if (!allow) return manifest.features[key] === false;
  // `tools` is a summary of the allow set rather than a member of it; it is
  // false only when every capability below it already reads as denied.
  return key in allow ? allow[key as keyof typeof allow] === false : false;
}

function setupSlotFor(environment: Environment): 'host' | 'wsl' | 'remote' {
  if (environment.transportKind === 'in-process') return 'host';
  if (environment.transportKind === 'wsl') return 'wsl';
  return 'remote';
}

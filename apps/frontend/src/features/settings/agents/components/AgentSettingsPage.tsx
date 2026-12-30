import type {
  AgentProfile,
  AgentProfileListResponse,
  AgentProfileUpsertBody,
  CreateAgentProfileBody,
  UserAgentId,
} from '@mangostudio/shared/agents';
import type { ModelCatalogResponse, ModelOption } from '@mangostudio/shared/catalog';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { SettingsPage } from '@/components/settings/SettingsPage';
import { SettingsLoadError, SettingsLoading } from '@/components/settings/SettingsStates';
import { UnsavedChangesGuard } from '@/components/settings/UnsavedChangesGuard';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { useToast } from '@/components/ui/Toast';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { useModelCatalog } from '@/hooks/use-model-catalog';
import { ICON_LG, ICON_SM } from '@/lib/icon-sizes';
import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

import { toolSettingsListQueryOptions } from '../../tools/queries';
import {
  createAgentProfile,
  deleteAgentProfile,
  previewAgentMarkdown,
  updateAgentProfile,
} from '../api';
import { agentSettingsKeys, agentSettingsListQueryOptions } from '../queries';
import { AgentEditor, type EditableAgentProfile } from './AgentEditor';
import { AgentList } from './AgentList';

const NEW_AGENT_ID = 'user:new-agent' as const;

export function AgentSettingsPage() {
  const { t } = useI18n(settingsMessages);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const labels = t.settings.agents;
  const agentsQuery = useQuery(agentSettingsListQueryOptions());
  const toolsQuery = useQuery(toolSettingsListQueryOptions());
  const modelCatalogQuery = useModelCatalog();
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [newAgent, setNewAgent] = useState<EditableAgentProfile | null>(null);
  const [isEditorDirty, setEditorDirty] = useState(false);
  /** The agent asked for while the open one had unsaved work, until the user answers. */
  const [agentIdPendingOpen, setAgentIdPendingOpen] = useState<string | null>(null);
  const [agentPendingDelete, setAgentPendingDelete] = useState<AgentProfile | null>(null);

  const openAgentRef = useRef<EditableAgentProfile | null>(null);

  const agents = useMemo(() => agentsQuery.data?.agents ?? [], [agentsQuery.data?.agents]);
  const modelOptions = useMemo(
    () => buildAgentModelOptions(modelCatalogQuery.catalog),
    [modelCatalogQuery.catalog]
  );
  const selectedAgent = useMemo(() => {
    if (newAgent) return newAgent;
    const selected = agents.find((agent) => agent.id === selectedAgentId);
    if (selected) return selected;
    // Deleted in another tab. Unsaved work on it stays on screen; its save will be refused.
    const open = openAgentRef.current;
    if (isEditorDirty && open !== null && open.id === selectedAgentId) return open;
    return agents[0] ?? null;
  }, [agents, isEditorDirty, newAgent, selectedAgentId]);

  useEffect(() => {
    openAgentRef.current = selectedAgent;
  }, [selectedAgent]);

  const openAgent = (agentId: string) => {
    setNewAgent(
      agentId === NEW_AGENT_ID
        ? createNewAgent(labels.newAgentName, labels.newAgentDescription)
        : null
    );
    setSelectedAgentId(agentId);
  };

  const requestAgent = (agentId: string) => {
    if (agentId === selectedAgent?.id) return;
    if (isEditorDirty) setAgentIdPendingOpen(agentId);
    else openAgent(agentId);
  };

  const invalidateAgents = () =>
    queryClient.invalidateQueries({ queryKey: agentSettingsKeys.list() });

  const saveMutation = useMutation({
    // Migrated from ESLint
    mutationFn: async ({ agent, body, revision }: SaveAgentInput) => {
      if (agent.kind === 'user' && agent.id === NEW_AGENT_ID) {
        const createBody: CreateAgentProfileBody = {
          ...body,
          ...(agent.slug ? { slug: agent.slug } : {}),
        };
        return createAgentProfile(createBody);
      }
      return updateAgentProfile(agent.id, body, revision);
    },
    onSuccess: async (agent, { newAgent: created }) => {
      // The user may be editing another agent by now. The selection moves only from the
      // draft this one was created from, or to pin the first agent, open by default.
      if (created) setNewAgent((current) => (current === created ? null : current));
      setSelectedAgentId((current) =>
        current === null || (created && current === NEW_AGENT_ID) ? agent.id : current
      );
      // The editor compares revisions, so it must see this save even if the refetch fails.
      queryClient.setQueryData<AgentProfileListResponse>(agentSettingsKeys.list(), (current) =>
        current === undefined
          ? current
          : { agents: current.agents.map((known) => (known.id === agent.id ? agent : known)) }
      );
      await invalidateAgents();
      toast(labels.saved, 'success');
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.code === ERROR_CODES.CONFLICT) {
        // The editor then shows what to do about the newer version.
        await invalidateAgents();
        toast(t.settings.editConflict.refused, 'error');
        return;
      }
      toast(resolveApiErrorMessage(error, labels.saveError), 'error');
    },
  });

  const previewMutation = useMutation({
    mutationFn: ({ markdown, agentId }: PreviewMarkdownInput) =>
      previewAgentMarkdown({
        markdown,
        id: agentId.startsWith('user:') ? (agentId as UserAgentId) : undefined,
      }),
    onSuccess: () => {
      toast(labels.previewed, 'success');
    },
    onError: (error) => {
      toast(resolveApiErrorMessage(error, labels.previewError), 'error');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (agentId: string) => deleteAgentProfile(agentId),
    onSuccess: async () => {
      setAgentPendingDelete(null);
      setSelectedAgentId(null);
      await invalidateAgents();
      toast(labels.deleted, 'success');
    },
    onError: (error) => {
      toast(resolveApiErrorMessage(error, labels.deleteError), 'error');
    },
  });

  const page = { title: labels.title, description: labels.description };

  if (agentsQuery.isLoading || toolsQuery.isLoading) {
    return (
      <SettingsPage {...page}>
        <SettingsLoading shape="card" count={2} />
      </SettingsPage>
    );
  }

  const loadError =
    agentsQuery.error || toolsQuery.error ? (
      <SettingsLoadError
        message={labels.loadError}
        onRetry={() => {
          void agentsQuery.refetch();
          void toolsQuery.refetch();
        }}
      />
    ) : null;

  // Only without data: a refetch that fails must not unmount the open editor.
  if (!agentsQuery.data || !toolsQuery.data) {
    return <SettingsPage {...page}>{loadError}</SettingsPage>;
  }

  const createAction = (
    <Button type="button" variant="secondary" size="sm" onClick={() => requestAgent(NEW_AGENT_ID)}>
      <Plus size={ICON_SM} />
      {labels.create}
    </Button>
  );

  if (agents.length === 0 && !newAgent) {
    return (
      // The empty state's own action is the way in, so the header does not
      // draw a second "Create agent" beside it (patterns.md, Empty).
      <SettingsPage {...page}>
        {loadError}
        <Card padded={false}>
          <EmptyState
            icon={<Bot size={ICON_LG} />}
            title={labels.emptyStateTitle}
            hint={labels.emptyStateDescription}
            action={createAction}
          />
        </Card>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage {...page} actions={createAction}>
      {loadError}
      <AgentList
        agents={newAgent ? [newAgent, ...agents] : agents}
        selectedAgentId={selectedAgent?.id ?? null}
        ariaLabel={labels.title}
        builtInAgentsTitle={labels.builtInAgents}
        userAgentsTitle={labels.userAgents}
        onSelect={requestAgent}
      />

      {selectedAgent && (
        <AgentEditor
          key={selectedAgent.id}
          agent={selectedAgent}
          allAgents={agents}
          tools={toolsQuery.data?.tools ?? []}
          modelOptions={modelOptions}
          labels={labels}
          isNew={selectedAgent.id === NEW_AGENT_ID}
          isSaving={saveMutation.isPending}
          isPreviewing={previewMutation.isPending}
          // The mutation reports its own failure.
          onSave={(agent, body, revision) =>
            saveMutation.mutateAsync({ agent, body, revision, newAgent }).catch(() => null)
          }
          onPreviewMarkdown={async (markdown, agentId) => {
            const preview = await previewMutation.mutateAsync({
              markdown,
              agentId: agentId,
            });
            return preview.profile;
          }}
          onDelete={setAgentPendingDelete}
          onCancelNew={() => setNewAgent(null)}
          onDirtyChange={setEditorDirty}
        />
      )}

      {isEditorDirty && <UnsavedChangesGuard />}

      {agentIdPendingOpen && selectedAgent && (
        <ConfirmDialog
          title={labels.confirmResetTitle}
          description={labels.confirmResetDescription}
          entityName={selectedAgent.name}
          confirmLabel={labels.confirmReset}
          cancelLabel={labels.cancel}
          onConfirm={() => {
            setAgentIdPendingOpen(null);
            openAgent(agentIdPendingOpen);
          }}
          onCancel={() => setAgentIdPendingOpen(null)}
        />
      )}

      {agentPendingDelete && (
        <ConfirmDialog
          title={labels.deleteTitle}
          description={labels.deleteDescription}
          entityName={agentPendingDelete.name}
          confirmLabel={labels.deleteConfirm}
          cancelLabel={labels.cancel}
          isPending={deleteMutation.isPending}
          onConfirm={() => deleteMutation.mutate(agentPendingDelete.id)}
          onCancel={() => setAgentPendingDelete(null)}
        />
      )}
    </SettingsPage>
  );
}

interface SaveAgentInput {
  readonly agent: EditableAgentProfile;
  readonly body: AgentProfileUpsertBody;
  /** What the edit was made on; absent for a new agent. */
  readonly revision: string | undefined;
  /** The unsaved draft this creates an agent from, or null for an update. */
  readonly newAgent: EditableAgentProfile | null;
}

interface PreviewMarkdownInput {
  readonly markdown: string;
  readonly agentId: string;
}

function createNewAgent(name: string, description: string): EditableAgentProfile {
  return {
    id: NEW_AGENT_ID,
    name,
    description,
    kind: 'user',
    role: 'primary',
    source: { type: 'markdown' },
    systemPrompt: '',
    toolNames: [],
    toolsEnabled: true,
    subagentIds: [],
    metadata: {},
    slug: '',
  };
}

function buildAgentModelOptions(catalog: ModelCatalogResponse) {
  const source = catalog.textModels.length > 0 ? catalog.textModels : catalog.allModels;
  const byId = new Map<string, ModelOption>();
  for (const option of source) {
    if (!byId.has(option.modelId)) byId.set(option.modelId, option);
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      const providerCmp = String(a.provider ?? '').localeCompare(String(b.provider ?? ''));
      if (providerCmp !== 0) return providerCmp;
      return a.displayName.localeCompare(b.displayName);
    })
    .map((option) => {
      const label =
        option.displayName && option.displayName !== option.modelId
          ? `${option.displayName} (${option.modelId})`
          : option.modelId;
      return { value: option.modelId, label };
    });
}

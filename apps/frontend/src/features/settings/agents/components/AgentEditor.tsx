import {
  type AgentProfile,
  type AgentProfileUpsertBody,
  serializeAgentMarkdown,
} from '@mangostudio/shared/agents';
import { useCallback, useEffect, useState } from 'react';

import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';

import type { AgentEditorMode, AgentEditorProps, EditableAgentProfile } from './AgentEditor.types';
import { AgentEditorActionBar, AgentEditorHeader } from './AgentEditorChrome';
import { AgentFriendlyEditor, AgentRawMarkdownSection } from './AgentEditorSections';

export type { EditableAgentProfile } from './AgentEditor.types';

function areAgentsEqual(a: EditableAgentProfile, b: EditableAgentProfile): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.role === b.role &&
    a.systemPrompt === b.systemPrompt &&
    a.model === b.model &&
    a.thinkingEnabled === b.thinkingEnabled &&
    a.reasoningEffort === b.reasoningEffort &&
    a.maxToolIterations === b.maxToolIterations &&
    a.toolsEnabled === b.toolsEnabled &&
    JSON.stringify(a.toolNames) === JSON.stringify(b.toolNames) &&
    JSON.stringify(a.subagentIds) === JSON.stringify(b.subagentIds) &&
    JSON.stringify(a.metadata) === JSON.stringify(b.metadata) &&
    a.slug === b.slug
  );
}

export function AgentEditor({
  agent,
  allAgents,
  tools,
  modelOptions,
  labels,
  isNew,
  isSaving,
  isPreviewing,
  onSave,
  onPreviewMarkdown,
  onDelete,
  onCancelNew,
  onDirtyChange,
}: AgentEditorProps) {
  const [draft, setDraft] = useState<EditableAgentProfile>(agent);
  const [mode, setMode] = useState<AgentEditorMode>('friendly');
  const [rawMarkdown, setRawMarkdown] = useState(() => serializeAgentMarkdown(agent));
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  /**
   * The last save: the draft as sent, and what the hub stored for it. The two
   * differ where the hub trims, and that difference is not unsaved work. The
   * fields keep the text as typed, so a line break at the caret survives.
   */
  const [lastSave, setLastSave] = useState<{
    readonly sent: EditableAgentProfile;
    readonly stored: AgentProfile;
  } | null>(null);

  // The fields cannot change while the raw view is open, so any difference between
  // the two is text typed there that the draft does not hold yet.
  const hasRawEdits = mode === 'raw' && rawMarkdown !== serializeAgentMarkdown(draft);
  const isDraftStored =
    areAgentsEqual(draft, agent) ||
    (lastSave !== null &&
      areAgentsEqual(draft, lastSave.sent) &&
      areAgentsEqual(agent, lastSave.stored));
  const dirty = hasRawEdits || !isDraftStored;
  const isUserAgent = draft.kind === 'user';
  const title = isNew ? labels.createTitle : draft.name;

  const updateDraft = (partial: Partial<EditableAgentProfile>) => {
    setDraft((current) => ({ ...current, ...partial }));
  };

  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  /** Reads the raw text into the draft. Null when the server refused the text. */
  const applyRawMarkdown = useCallback(async (): Promise<EditableAgentProfile | null> => {
    try {
      const profile = await onPreviewMarkdown(rawMarkdown, draft.id);
      const next = { ...profile, slug: draft.slug };
      setDraft(next);
      setRawMarkdown(serializeAgentMarkdown(profile));
      return next;
    } catch {
      // The page reports the failure; the text stays as typed so it can be fixed.
      return null;
    }
  }, [draft.id, draft.slug, onPreviewMarkdown, rawMarkdown]);

  const handleModeChange = async (next: AgentEditorMode) => {
    if (isPreviewing) return;
    // The raw view starts from what the fields say now, not from what was saved,
    // and the fields from what the raw text says. Text they cannot show stays open.
    if (next === 'raw') setRawMarkdown(serializeAgentMarkdown(draft));
    else if (hasRawEdits && !(await applyRawMarkdown())) return;
    setMode(next);
  };

  const handleSave = useCallback(async () => {
    const current = hasRawEdits ? await applyRawMarkdown() : draft;
    if (!current) return;
    const stored = await onSave(current, createUpsertBody(current));
    if (stored) setLastSave({ sent: current, stored });
  }, [applyRawMarkdown, draft, hasRawEdits, onSave]);

  const handleReset = useCallback(() => {
    if (dirty) {
      setShowResetConfirm(true);
      return;
    }
    if (isNew) {
      onCancelNew();
      return;
    }
    setDraft(agent);
    setRawMarkdown(serializeAgentMarkdown(agent));
  }, [dirty, isNew, agent, onCancelNew]);

  const confirmReset = useCallback(() => {
    setShowResetConfirm(false);
    if (isNew) {
      onCancelNew();
      return;
    }
    setDraft(agent);
    setRawMarkdown(serializeAgentMarkdown(agent));
  }, [isNew, agent, onCancelNew]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 's') {
        event.preventDefault();
        if (!isSaving && !isPreviewing && dirty) {
          void handleSave();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleSave, isSaving, isPreviewing, dirty]);

  return (
    <Card padded={false}>
      <AgentEditorHeader
        title={title}
        draft={draft}
        labels={labels}
        mode={mode}
        dirty={dirty}
        isUserAgent={isUserAgent}
        onModeChange={(next) => void handleModeChange(next)}
      />

      {/* Creating ends in the saved agent's own editor, so nothing typed here after
          Save would be kept. */}
      <div className="space-y-6 p-4 sm:p-6" inert={isNew && isSaving}>
        {mode === 'raw' && isUserAgent ? (
          <AgentRawMarkdownSection
            labels={labels}
            rawMarkdown={rawMarkdown}
            isPreviewing={isPreviewing}
            onChange={setRawMarkdown}
            onPreview={() => void applyRawMarkdown()}
          />
        ) : (
          <AgentFriendlyEditor
            draft={draft}
            allAgents={allAgents}
            tools={tools}
            modelOptions={modelOptions}
            labels={labels}
            isNew={isNew}
            isUserAgent={isUserAgent}
            onDraftChange={updateDraft}
          />
        )}
      </div>

      <AgentEditorActionBar
        draft={draft}
        labels={labels}
        isUserAgent={isUserAgent}
        isNew={isNew}
        isSaving={isSaving}
        isPreviewing={isPreviewing}
        dirty={dirty}
        onDelete={onDelete}
        onReset={handleReset}
        onSave={() => void handleSave()}
      />

      {showResetConfirm && (
        <ConfirmDialog
          title={labels.confirmResetTitle}
          description={labels.confirmResetDescription}
          entityName={draft.name}
          confirmLabel={labels.confirmReset}
          cancelLabel={labels.cancel}
          onConfirm={confirmReset}
          onCancel={() => setShowResetConfirm(false)}
        />
      )}
    </Card>
  );
}

function createUpsertBody(agent: EditableAgentProfile): AgentProfileUpsertBody {
  return {
    name: agent.name,
    description: agent.description,
    role: agent.role,
    systemPrompt: agent.systemPrompt,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.thinkingEnabled !== undefined ? { thinkingEnabled: agent.thinkingEnabled } : {}),
    ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : {}),
    ...(agent.maxToolIterations ? { maxToolIterations: agent.maxToolIterations } : {}),
    toolNames: agent.toolNames,
    toolsEnabled: agent.toolsEnabled,
    subagentIds: agent.subagentIds,
    metadata: agent.metadata,
  };
}

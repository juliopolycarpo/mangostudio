import { type AgentProfileUpsertBody, serializeAgentMarkdown } from '@mangostudio/shared/agents';
import { useCallback, useEffect, useState } from 'react';

import { EditConflictNotice } from '@/components/settings/EditConflictNotice';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { rebaseDraft } from '@/lib/rebase-draft';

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
    a.frontmatter === b.frontmatter &&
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
  /** The stored agent the draft was made on. `agent` moves on when another tab saves. */
  const [base, setBase] = useState<EditableAgentProfile>(agent);
  /**
   * The draft that was sent to store `base`, when this editor did. The two differ
   * where the hub trims, and that difference is not unsaved work. The fields keep
   * the text as typed, so a line break at the caret survives.
   */
  const [sentDraft, setSentDraft] = useState<EditableAgentProfile | null>(null);
  /** Spans the save and the refetch after it, where `agent` is already the result of this save. */
  const [isSaveInFlight, setSaveInFlight] = useState(false);

  // The fields cannot change while the raw view is open, so any difference between
  // the two is text typed there that the draft does not hold yet.
  const hasRawEdits = mode === 'raw' && rawMarkdown !== serializeAgentMarkdown(draft);
  const isDraftStored =
    areAgentsEqual(draft, base) || (sentDraft !== null && areAgentsEqual(draft, sentDraft));
  const dirty = hasRawEdits || !isDraftStored;
  const isAgentNewer = !isNew && !isSaveInFlight && agent.revision !== base.revision;
  const isUserAgent = draft.kind === 'user';
  const title = isNew ? labels.createTitle : draft.name;

  const updateDraft = (partial: Partial<EditableAgentProfile>) => {
    setDraft((current) => ({ ...current, ...partial }));
  };

  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  const loadStored = useCallback(() => {
    setBase(agent);
    setDraft(agent);
    setRawMarkdown(serializeAgentMarkdown(agent));
    setSentDraft(null);
  }, [agent]);

  // Nothing typed is at stake, so the editor follows what another tab saved.
  useEffect(() => {
    if (isAgentNewer && !dirty) loadStored();
  }, [dirty, isAgentNewer, loadStored]);

  /** Puts the edited fields over the newer agent. Raw text is one piece, so it stays as typed. */
  const keepDraft = () => {
    setBase(agent);
    setSentDraft(null);
    if (hasRawEdits) return;
    const rebased = rebaseDraft(sentDraft ?? base, draft, agent);
    setDraft(rebased);
    setRawMarkdown(serializeAgentMarkdown(rebased));
  };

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
    setSaveInFlight(true);
    const stored = await onSave(current, createUpsertBody(current), base.revision);
    if (stored) {
      setBase(stored);
      setSentDraft(current);
    }
    setSaveInFlight(false);
  }, [applyRawMarkdown, base.revision, draft, hasRawEdits, onSave]);

  const handleReset = useCallback(() => {
    if (dirty) {
      setShowResetConfirm(true);
      return;
    }
    if (isNew) {
      onCancelNew();
      return;
    }
    loadStored();
  }, [dirty, isNew, loadStored, onCancelNew]);

  const confirmReset = useCallback(() => {
    setShowResetConfirm(false);
    if (isNew) {
      onCancelNew();
      return;
    }
    loadStored();
  }, [isNew, loadStored, onCancelNew]);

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
        {isAgentNewer && dirty && (
          <EditConflictNotice onLoadSaved={loadStored} onKeepMine={keepDraft} />
        )}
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
            storedAllTools={base.toolNames.includes('*')}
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
    ...(agent.frontmatter !== undefined ? { frontmatter: agent.frontmatter } : {}),
  };
}

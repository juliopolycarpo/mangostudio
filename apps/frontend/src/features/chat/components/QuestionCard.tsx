import { formatQuestionAnswers, type QuestionAnswer } from '@mangostudio/shared/questions';
import type { MessagePart } from '@mangostudio/shared/types';
import { useId, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Chip } from '@/components/ui/Chip';
import { SectionCard } from '@/components/ui/SectionCard';
import { Textarea } from '@/components/ui/Textarea';
import { useI18n } from '@/hooks/use-i18n';
import { discardUnsentDraft, keepUnsentDraft, readUnsentDraft } from '@/lib/unsent-drafts';

import { ChoiceButton } from './ChoiceButton';

type QuestionPart = Extract<MessagePart, { type: 'question' }>;

interface QuestionAnswerDraft {
  readonly selectedLabels: ReadonlyArray<string>;
  readonly freeText: string;
}

interface QuestionCardProps {
  /** The message asking: tool call ids repeat across turns with some providers. */
  messageId: string;
  part: QuestionPart;
  /** Present only while the card is answerable (last message, no generation). */
  onSubmit?: (prompt: string) => void;
}

/**
 * Interactive card for an ask_user_question tool call: option buttons plus a
 * free-text "own answer" per question, submitted as one user message. Renders
 * inert (read-only) when no submit callback is provided.
 *
 * Usage: <QuestionCard messageId={msg.id} part={part} onSubmit={onQuestionSubmit} />
 */
export function QuestionCard({ messageId, part, onSubmit }: QuestionCardProps) {
  const { t } = useI18n();
  const labels = t.chat.question;
  const idBase = useId();
  // The row unmounts when it scrolls away, so the answer is kept outside it too.
  const draftKey = `question:${messageId}:${part.toolCallId}`;
  const [drafts, setDrafts] = useState<ReadonlyArray<QuestionAnswerDraft>>(
    () =>
      readUnsentDraft(draftKey) ?? part.questions.map(() => ({ selectedLabels: [], freeText: '' }))
  );
  const interactive = Boolean(onSubmit);

  const updateDraft = (index: number, patch: Partial<QuestionAnswerDraft>) => {
    const next = drafts.map((draft, draftIndex) =>
      draftIndex === index ? { ...draft, ...patch } : draft
    );
    setDrafts(next);
    keepUnsentDraft(draftKey, next);
  };

  const toggleOption = (questionIndex: number, label: string, allowMultiple: boolean) => {
    const draft = drafts[questionIndex];
    if (!draft) return;
    const isSelected = draft.selectedLabels.includes(label);
    const selectedLabels = allowMultiple
      ? isSelected
        ? draft.selectedLabels.filter((selected) => selected !== label)
        : [...draft.selectedLabels, label]
      : isSelected
        ? []
        : [label];
    updateDraft(questionIndex, { selectedLabels });
  };

  const allAnswered = drafts.every(
    (draft) => draft.selectedLabels.length > 0 || draft.freeText.trim().length > 0
  );

  const handleSubmit = () => {
    if (!onSubmit || !allAnswered) return;
    const answers: QuestionAnswer[] = part.questions.map((question, index) => {
      const draft = drafts[index];
      const freeText = draft?.freeText.trim();
      return {
        question: question.question,
        ...(question.header ? { header: question.header } : {}),
        selectedLabels: [...(draft?.selectedLabels ?? [])],
        ...(freeText ? { freeText } : {}),
      };
    });
    discardUnsentDraft(draftKey);
    onSubmit(formatQuestionAnswers(answers, { intro: labels.answersIntro }));
  };

  return (
    <SectionCard
      label={interactive ? labels.title : labels.answered}
      className="w-full max-w-(--timeline-card-max) gap-4 text-sm text-fg"
    >
      {part.questions.map((question, questionIndex) => {
        const draft = drafts[questionIndex];
        return (
          <div
            // Questions are position-stable within a card, so the index is a
            // valid identity and avoids collisions on duplicate question text.
            // eslint-disable-next-line react/no-array-index-key -- no per-question id exists
            key={`${part.toolCallId}-q-${questionIndex}`}
            className="space-y-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              {/* A category tag, not a status: the square chip, so the only round
                  thing near the question is not mistaken for an outcome. */}
              {question.header && <Chip>{question.header}</Chip>}
              <p id={`${idBase}-q${questionIndex}`} className="font-medium text-fg">
                {question.question}
              </p>
            </div>
            {question.allowMultiple && (
              <p id={`${idBase}-q${questionIndex}-hint`} className="text-xs text-fg-muted">
                {labels.multiSelectHint}
              </p>
            )}
            {/* The options are one answer to the question above them, so they are
                a group named by it (and described by the "select one or more"
                line when that applies), and each option's face is a circle or a
                square: a single-select and a multi-select no longer sound or
                look the same. */}
            <fieldset
              aria-labelledby={`${idBase}-q${questionIndex}`}
              aria-describedby={
                question.allowMultiple ? `${idBase}-q${questionIndex}-hint` : undefined
              }
              className="min-w-0 space-y-2"
            >
              {question.options.map((option) => (
                <ChoiceButton
                  key={option.label}
                  kind={question.allowMultiple ? 'several' : 'one'}
                  selected={draft?.selectedLabels.includes(option.label) ?? false}
                  disabled={!interactive}
                  onClick={() =>
                    toggleOption(questionIndex, option.label, question.allowMultiple ?? false)
                  }
                >
                  <span className="block font-medium text-fg">{option.label}</span>
                  {option.description && (
                    <span className="block text-xs text-fg-muted">{option.description}</span>
                  )}
                </ChoiceButton>
              ))}
            </fieldset>
            {interactive && (
              <Textarea
                value={draft?.freeText ?? ''}
                onChange={(event) => updateDraft(questionIndex, { freeText: event.target.value })}
                placeholder={labels.ownAnswerPlaceholder}
                rows={1}
                // One line that grows with what is typed, up to a cap. The
                // resize grip is for a field that is meant to be dragged
                // taller; on a one-row answer box it read as a stray glyph in
                // the corner. Engines without `field-sizing` keep the single
                // row and scroll inside it.
                className="field-sizing-content max-h-40 min-h-8 resize-none"
              />
            )}
          </div>
        );
      })}

      {interactive && (
        <div className="flex justify-end">
          <Button type="button" disabled={!allAnswered} onClick={handleSubmit}>
            {labels.submit}
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

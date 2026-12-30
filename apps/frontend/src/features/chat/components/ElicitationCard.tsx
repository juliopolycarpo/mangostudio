/**
 * Interactive card for an MCP form elicitation mid tool call. Posts accept /
 * decline / cancel to `POST /mcp/elicitations/:id/respond` so the awaited MCP
 * call can resume. Unlike QuestionCard, this stays interactive while the turn
 * is still streaming.
 */

import type { Messages } from '@mangostudio/shared/i18n';
import type {
  McpElicitationField,
  McpElicitationStatus,
  RespondMcpElicitationBody,
} from '@mangostudio/shared/mcp';
import type { MessagePart } from '@mangostudio/shared/types';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { FIELD_CLASS } from '@/components/ui/Input';
import { SectionCard } from '@/components/ui/SectionCard';
import { messageKeys } from '@/features/chat/queries';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { discardUnsentDraft, keepUnsentDraft, readUnsentDraft } from '@/lib/unsent-drafts';
import { resolveApiErrorMessage } from '@/lib/utils';
import { McpElicitationGoneError, respondMcpElicitation } from '@/services/mcp-elicitation-service';

import { ChoiceButton } from './ChoiceButton';

type ElicitationPart = Extract<MessagePart, { type: 'mcp_elicitation' }>;

type FieldValue = string | number | boolean | string[];

interface ElicitationCardProps {
  part: ElicitationPart;
}

/**
 * Usage: <ElicitationCard part={part} />
 */
export function ElicitationCard({ part }: ElicitationCardProps) {
  const { t } = useI18n();
  const labels = t.chat.elicitation;
  const queryClient = useQueryClient();
  // Kept outside the row, which unmounts when it scrolls away. Memory only: a field may
  // hold a secret.
  const draftKey = `elicitation:${part.elicitationId}`;
  const [values, setValues] = useState<Record<string, FieldValue>>(
    () => readUnsentDraft(draftKey) ?? initialValues(part.fields)
  );
  const [optimisticStatus, setOptimisticStatus] = useState<McpElicitationStatus | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Whether `values` are what was sent from here. They are stored nowhere, so a reload, a
  // remount or an answer from another page leaves only the server's defaults.
  const [sentFromHere, setSentFromHere] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The server part is authoritative: any terminal status streamed or
  // refetched into the prop wins over local submission state.
  const status = part.status !== 'pending' ? part.status : (optimisticStatus ?? 'pending');
  const interactive = status === 'pending';
  const showsValues = interactive || (status === 'accepted' && sentFromHere);
  // Answered, declined or cancelled, here or elsewhere: the typed values are spent.
  useEffect(() => {
    if (!interactive) discardUnsentDraft(draftKey);
  }, [interactive, draftKey]);

  const setField = (name: string, value: FieldValue) => {
    const next = { ...values, [name]: value };
    setValues(next);
    keepUnsentDraft(draftKey, next);
  };

  // What the browser cannot check: blank text, and options that are buttons.
  const canSubmit = part.fields.every((field) => {
    const value = values[field.name];
    if (field.kind === 'multi_enum') {
      const count = Array.isArray(value) ? value.length : 0;
      if (count === 0) return !field.required;
      return count >= (field.minItems ?? 1) && count <= (field.maxItems ?? count);
    }
    if (!field.required) return true;
    if (field.kind === 'boolean') return typeof value === 'boolean';
    if (field.kind === 'number' || field.kind === 'integer') {
      return typeof value === 'number';
    }
    return typeof value === 'string' && value.trim().length > 0;
  });

  const respond = async (body: RespondMcpElicitationBody) => {
    if (!interactive || submitting) return;
    setSubmitting(true);
    setError(null);
    // Set before the request: the streamed status can arrive ahead of its response.
    setSentFromHere(body.action === 'accept');
    try {
      const result = await respondMcpElicitation(part.elicitationId, body);
      // Also here: the card may be gone, and its effect with it.
      discardUnsentDraft(draftKey);
      setOptimisticStatus(result.status);
    } catch (respondError) {
      setSentFromHere(false);
      if (respondError instanceof McpElicitationGoneError) {
        // Stale card: the server already resolved this elicitation. Refetch
        // the owning messages so the persisted terminal state (if any)
        // replaces the pending prop instead of inventing a status here.
        await queryClient.invalidateQueries({ queryKey: messageKeys.lists() });
      } else {
        setError(resolveApiErrorMessage(respondError, labels.submitError));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const title =
    status === 'pending'
      ? labels.title
      : status === 'accepted'
        ? labels.answered
        : status === 'declined'
          ? labels.declined
          : labels.cancelled;

  return (
    <SectionCard
      label={title}
      action={
        <span className="terminal-chip">
          {formatMessage(labels.fromServer, { server: part.serverSlug })}
        </span>
      }
      className="w-full max-w-(--timeline-card-max) gap-4 text-sm text-fg"
    >
      <p className="whitespace-pre-wrap font-medium text-fg">{part.message}</p>

      {/* A form, so the browser checks each input against the limits the server
          gave (range, length, email, URL) and names the field that fails. */}
      <form
        className="contents"
        onSubmit={(event) => {
          event.preventDefault();
          void respond({ action: 'accept', content: buildContent(part.fields, values) });
        }}
      >
        {!showsValues && (
          <>
            {part.fields.length > 0 && (
              <ul className="space-y-1">
                {part.fields.map((field) => (
                  <li key={field.name} className="font-medium text-fg">
                    {field.title ?? field.name}
                  </li>
                ))}
              </ul>
            )}
            {status === 'accepted' && (
              <p className="text-xs text-fg-muted">{labels.answersNotKept}</p>
            )}
          </>
        )}

        {showsValues &&
          part.fields.map((field) => (
            <FieldEditor
              key={field.name}
              field={field}
              value={values[field.name]}
              interactive={interactive}
              multiSelectHint={multiSelectHint(field, labels)}
              requiredHint={labels.requiredHint}
              booleanTrue={labels.booleanTrue}
              booleanFalse={labels.booleanFalse}
              onChange={(value) => setField(field.name, value)}
            />
          ))}

        {interactive && error && <Callout tone="danger" title={error} />}

        {interactive && (
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={submitting}
              onClick={() => void respond({ action: 'cancel' })}
            >
              {labels.cancel}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={submitting}
              onClick={() => void respond({ action: 'decline' })}
            >
              {labels.decline}
            </Button>
            <Button type="submit" disabled={!canSubmit || submitting}>
              {labels.submit}
            </Button>
          </div>
        )}
      </form>
    </SectionCard>
  );
}

function FieldEditor({
  field,
  value,
  interactive,
  multiSelectHint,
  requiredHint,
  booleanTrue,
  booleanFalse,
  onChange,
}: {
  field: McpElicitationField;
  value: FieldValue | undefined;
  interactive: boolean;
  multiSelectHint: string;
  requiredHint: string;
  booleanTrue: string;
  booleanFalse: string;
  onChange: (value: FieldValue) => void;
}) {
  const label = field.title ?? field.name;
  const idBase = useId();
  const labelId = `${idBase}-label`;
  const descriptionId = field.description ? `${idBase}-description` : undefined;
  const hintId = field.kind === 'multi_enum' ? `${idBase}-hint` : undefined;
  // What the field is described by: its own explanation, then the "select one or
  // more" line when it takes several — the same wiring `QuestionCard` gives a question.
  const describedBy = [descriptionId, hintId].filter(Boolean).join(' ') || undefined;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <p id={labelId} className="font-medium text-fg">
          {label}
        </p>
        {field.required && <span className="text-xs text-fg-muted">{requiredHint}</span>}
      </div>
      {field.description && (
        <p id={descriptionId} className="text-xs text-fg-muted">
          {field.description}
        </p>
      )}

      {field.kind === 'enum' || field.kind === 'multi_enum' ? (
        <>
          {field.kind === 'multi_enum' && (
            <p id={hintId} className="text-xs text-fg-muted">
              {multiSelectHint}
            </p>
          )}
          {/* One answer to the field above, so a group named by it, as a question's
              options are. */}
          <fieldset
            aria-labelledby={labelId}
            aria-describedby={describedBy}
            className="min-w-0 space-y-2"
          >
            {(field.options ?? []).map((option) => {
              const selected =
                field.kind === 'multi_enum'
                  ? Array.isArray(value) && value.includes(option.value)
                  : value === option.value;
              return (
                <ChoiceButton
                  key={option.value}
                  kind={field.kind === 'multi_enum' ? 'several' : 'one'}
                  selected={selected}
                  disabled={!interactive}
                  onClick={() => {
                    if (field.kind === 'multi_enum') {
                      const current = Array.isArray(value) ? value : [];
                      onChange(
                        selected
                          ? current.filter((entry) => entry !== option.value)
                          : [...current, option.value]
                      );
                      return;
                    }
                    onChange(selected ? '' : option.value);
                  }}
                >
                  <span className="font-medium text-fg">{option.label}</span>
                </ChoiceButton>
              );
            })}
          </fieldset>
        </>
      ) : field.kind === 'boolean' ? (
        <fieldset
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          className="flex min-w-0 gap-2"
        >
          {[true, false].map((option) => (
            <ChoiceButton
              key={String(option)}
              kind="one"
              selected={value === option}
              disabled={!interactive}
              onClick={() => onChange(option)}
              className="w-auto"
            >
              {option ? booleanTrue : booleanFalse}
            </ChoiceButton>
          ))}
        </fieldset>
      ) : (
        <input
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          type={
            field.kind === 'number' || field.kind === 'integer'
              ? 'number'
              : field.format === 'email'
                ? 'email'
                : field.format === 'uri'
                  ? 'url'
                  : field.format === 'date'
                    ? 'date'
                    : field.format === 'date-time'
                      ? 'datetime-local'
                      : 'text'
          }
          disabled={!interactive}
          value={typeof value === 'number' || typeof value === 'string' ? value : ''}
          min={field.minimum}
          max={field.maximum}
          minLength={field.minLength}
          maxLength={field.maxLength}
          // `any`: the default step refuses decimals, and seconds in a date-time.
          step={field.kind === 'integer' ? 1 : 'any'}
          onChange={(event) => {
            if (field.kind === 'number' || field.kind === 'integer') {
              // Also empty while the text is only the start of a number, as in "-" or
              // "1e". React writes any other value back over that text.
              const next = event.target.value;
              onChange(next === '' ? '' : Number(next));
              return;
            }
            onChange(event.target.value);
          }}
          className={FIELD_CLASS}
        />
      )}
    </div>
  );
}

/** How many options the field takes, when the server set a limit. */
function multiSelectHint(
  field: McpElicitationField,
  labels: Messages['chat']['elicitation']
): string {
  if (field.minItems === undefined && field.maxItems === undefined) return labels.multiSelectHint;
  const min = Math.max(field.minItems ?? 1, 1);
  const max = field.maxItems ?? field.options?.length ?? min;
  return formatMessage(labels.multiSelectCountHint, {
    count: min === max ? String(min) : `${min}-${max}`,
  });
}

/**
 * The instant as a `datetime-local` input takes it: local time, no zone. Empty
 * for text that is not a date, which the input would refuse as well.
 */
function toDateTimeLocal(instant: string): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return '';
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  // The form the input itself uses: seconds only when there are any.
  return shifted.toISOString().replace(/(:00)?\.000Z$|Z$/, '');
}

function initialValues(fields: ReadonlyArray<McpElicitationField>): Record<string, FieldValue> {
  const values: Record<string, FieldValue> = {};
  for (const field of fields) {
    if (field.default !== undefined) {
      values[field.name] =
        field.format === 'date-time' && typeof field.default === 'string'
          ? toDateTimeLocal(field.default)
          : field.default;
      continue;
    }
    if (field.kind === 'boolean') values[field.name] = false;
    else if (field.kind === 'multi_enum') values[field.name] = [];
    else values[field.name] = '';
  }
  return values;
}

function buildContent(
  fields: ReadonlyArray<McpElicitationField>,
  values: Record<string, FieldValue>
): Record<string, string | number | boolean | string[]> {
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const value = values[field.name];
    if (value === undefined) continue;
    if (field.kind === 'number' || field.kind === 'integer') {
      if (typeof value !== 'number') continue;
      content[field.name] = value;
      continue;
    }
    if (field.kind === 'multi_enum') {
      if (!Array.isArray(value) || value.length === 0) continue;
      content[field.name] = value;
      continue;
    }
    if (field.kind === 'boolean') {
      if (typeof value !== 'boolean') continue;
      content[field.name] = value;
      continue;
    }
    if (typeof value !== 'string' || value.trim().length === 0) continue;
    // The input's value has no time zone, and the MCP `date-time` format needs one.
    content[field.name] = field.format === 'date-time' ? new Date(value).toISOString() : value;
  }
  return content;
}

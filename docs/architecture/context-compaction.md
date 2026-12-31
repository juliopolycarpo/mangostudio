# Context Compaction

When a conversation approaches the model's context window limit, MangoStudio warns the user and offers compaction options. This document explains the snapshot system, severity thresholds, and compaction flows.

## Context Snapshot

After each turn, the orchestrator computes a `ContextSnapshot`:

```typescript
interface ContextSnapshot {
  estimatedInputTokens: number;
  contextLimit: number; // Model's max input tokens
  estimatedUsageRatio: number; // 0–1 fraction of context consumed
  providerReportedInputTokens?: number;
  mode: ContinuationDisplayMode;
}
```

### Estimation

- Characters are converted to tokens using a ~4 chars/token estimate.
- When the provider reports actual input token usage, that value takes priority over the estimate.
- The snapshot includes: system prompt length + history text + tool definitions + turn-local character count.

### Persistence

The computed `ContextSnapshot` above belongs to `context-policy.ts`. `buildPersistedContextSnapshot` adds `severity` and `lastUpdatedAt` before serializing to `chats.lastContextState`. The public `context_info` SSE event carries estimated tokens, limit, ratio, mode, severity and `done: false`; it omits `providerReportedInputTokens` and `lastUpdatedAt`. See [`SSEContextEventSchema`](../../apps/shared/src/streaming/schemas.ts).

## Severity Thresholds

The default bands:

| Ratio  | Severity   | Action                             |
| ------ | ---------- | ---------------------------------- |
| 0–69%  | `normal`   | No warning                         |
| 70–84% | `info`     | Neutral ring, no warning           |
| 85–91% | `warning`  | `warning` ring + optional callout  |
| 92–96% | `danger`   | `danger` ring + compaction callout |
| 97%+   | `critical` | `danger` ring + immediate callout  |

Display thresholds are defined in [`chat/context-severity.ts`](../../apps/shared/src/chat/context-severity.ts) and re-exported by `context-policy.ts`. The context rings start `warning`, `danger` and `critical` at the user's own warning, danger and hard stop thresholds, like the warning callout does. The persisted `severity` always uses the defaults.

## Context Ring

The `ContextRing` component draws the usage ratio as a partially filled SVG ring, in the sidebar's
chat rows and in the composer:

- **Size:** 20×20px in the sidebar, with the percentage inside at 8px. 16×16px in the composer,
  which prints the percentage beside the ring at a readable size (`showValue={false}`).
- **Colors:** `normal` and `info` use the neutral `fg` token, `warning` uses `warning`, and `danger`
  and `critical` share `danger`.

## Compaction Callout

When severity reaches `warning` or above, the `ContextWarningCallout` appears in the chat feed above the input bar with three actions:

1. **Compact and continue** — Summarizes the current chat's history, clears provider state, and continues in the same chat.
2. **Start summarized chat** — Creates a new chat with a summary of the current conversation as context.
3. **Continue anyway** — Dismisses the warning and proceeds without compaction.

The first two wait while a reply is running. So does the automatic action of `auto_compact_current_chat`
and `continue_with_summary_new_chat`: the page starts it once the reply has ended, one time for that
usage report. It does not start for a report with mode `compacted`, whose context is the summary itself.

Both automatic actions follow only the chat's latest reply, on the page that streamed it, while that page
still shows the chat. Other open pages show the callout, so one reply is summarized once. A chat that is
already full when it is opened shows the callout instead. Moving the user to a new chat would make the old
one impossible to read, and compacting it would spend a model call and drop the provider's state for a
chat the user may only want to read. The callout still keeps the next message from running into the limit.

### `compactChatUseCase`

1. Refuses with 409 `CONFLICT` while a turn is generating in the chat.
2. Notes the time of the newest message, then loads the message history.
3. Formats as `User: ... / Assistant: ...` pairs.
4. Calls a dedicated summarization model with a fixed system prompt.
5. Persists the summary as one message with a `system_event` and a `text` part, at the time from step 2, so messages sent meanwhile come after it and stay in the history.
6. Clears `chats.lastProviderState` (forces replay on next turn).
7. Updates `chats.lastContextState` with mode `compacted`.

### `summarizeToNewChatUseCase`

1. Refuses with 409 `CONFLICT` while a turn is generating in the source chat.
2. Summarizes the source chat's history.
3. Creates a new chat with the same title and model config.
4. Persists the summary as a `summary_handoff` event in the new chat.
5. The new chat starts with a clean context window.

When the provider refuses to write the summary, for a full context or an exhausted quota, both routes
answer 502 with its reason, API keys replaced, and leave the chats as they were. The page shows that
reason in a notice.

## Provider-Side Compaction

Stateful providers (OpenAI, Gemini) support server-side compaction:

- **OpenAI** — `context_management` parameter with `compact_threshold`. Automatically compacts the conversation server-side when the threshold is reached.
- **Gemini** — Built-in interaction compaction handled transparently by the API.

Only OpenAI's requests read `providerCompactionEnabled`: it is on by default and can be turned off in Settings → Providers → OpenAI. The other providers show no switch. Subagents follow the same setting. A request that still sends `contextSettings.providerCompactionEnabled` is accepted and the field is ignored.

## Context Policy Functions

`context-policy.ts` provides:

| Function                          | Purpose                                                      |
| --------------------------------- | ------------------------------------------------------------ |
| `getModelContextLimit(modelName)` | Returns the model's max input tokens from the curated lookup |
| `computeContextSnapshot(...)`     | Estimates token usage and continuation mode                  |
| `getContextSeverity(ratio)`       | Maps ratio to severity band                                  |

### Model Context Limits

The curated model table uses this lookup priority:

1. Exact model name match.
2. Longest prefix match.
3. Legacy family heuristics after exact/prefix matches.
4. Fallback: 128,000 tokens.

ChatGPT connectors use the windows of the Codex backend instead, which are smaller than the public API's:
`getChatGptContextLimit()` has them per model, and 272,000 tokens at most for a model it does not list.

## Context Settings (User-Configurable)

Users can configure compaction behavior in Settings → Context:

| Setting                 | Default         | Purpose                                                                     |
| ----------------------- | --------------- | --------------------------------------------------------------------------- |
| `compactionBehavior`    | `ask`           | `ask`, `auto_compact_current_chat`, `continue_with_summary_new_chat`, `off` |
| `warningThreshold`      | `0.85`          | Warning ratio                                                               |
| `dangerThreshold`       | `0.92`          | Danger ratio                                                                |
| `hardStopThreshold`     | `0.97`          | Ratio of the strongest warning; it stops nothing                            |
| `preferredSummaryModel` | `current_model` | Summary model selection                                                     |

Canonical fields: `ContextSettingsSchema` in `apps/shared/src/chat/schemas.ts`; defaults: `DEFAULT_CONTEXT_SETTINGS` in `apps/shared/src/app-settings/defaults.ts`.

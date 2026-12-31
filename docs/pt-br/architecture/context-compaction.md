# Compactação De Contexto

Quando uma conversa se aproxima do limite da janela de contexto do modelo, o MangoStudio avisa o usuário e oferece opções de compactação. Este documento explica o sistema de snapshots, os limiares de severidade e os fluxos de compactação.

## Snapshot De Contexto

Depois de cada turno, o orquestrador calcula um `ContextSnapshot`:

```typescript
interface ContextSnapshot {
  estimatedInputTokens: number;
  contextLimit: number; // máximo de tokens de entrada do modelo
  estimatedUsageRatio: number; // fração de 0–1 do contexto consumido
  providerReportedInputTokens?: number;
  mode: ContinuationDisplayMode;
}
```

### Estimativa

- Caracteres são convertidos em tokens usando uma estimativa de aproximadamente 4 caracteres por token.
- Quando o provedor informa o uso real de tokens de entrada, esse valor tem prioridade sobre a estimativa.
- O snapshot inclui: tamanho do system prompt + texto do histórico + definições de tools + contagem de caracteres local ao turno.

### Persistência

O `ContextSnapshot` calculado acima pertence a `context-policy.ts`. `buildPersistedContextSnapshot` adiciona `severity` e `lastUpdatedAt` antes de serializar em `chats.lastContextState`. O evento público SSE `context_info` leva tokens estimados, limite, razão, modo, severidade e `done: false`; omite `providerReportedInputTokens` e `lastUpdatedAt`. Consulte [`SSEContextEventSchema`](../../../apps/shared/src/streaming/schemas.ts).

## Limiares De Severidade

As faixas padrão:

| Razão  | Severidade | Ação                                   |
| ------ | ---------- | -------------------------------------- |
| 0–69%  | `normal`   | Sem aviso                              |
| 70–84% | `info`     | Anel neutro, sem aviso                 |
| 85–91% | `warning`  | Anel `warning` + callout opcional      |
| 92–96% | `danger`   | Anel `danger` + callout de compactação |
| 97%+   | `critical` | Anel `danger` + callout imediato       |

Os limiares de exibição são definidos em [`chat/context-severity.ts`](../../../apps/shared/src/chat/context-severity.ts) e reexportados por `context-policy.ts`. Os anéis de contexto iniciam `warning`, `danger` e `critical` nos limiares de aviso, perigo e parada definidos pelo usuário, como o callout de aviso. A `severity` persistida sempre usa os padrões.

## Context Ring

O componente `ContextRing` desenha a razão de uso como um anel SVG parcialmente preenchido, nas
linhas de chat da sidebar e no composer:

- **Tamanho:** 20×20px na sidebar, com o percentual dentro em 8px. 16×16px no composer, que mostra
  o percentual ao lado do anel em tamanho legível (`showValue={false}`).
- **Cores:** `normal` e `info` usam o token neutro `fg`, `warning` usa `warning`, e `danger` e
  `critical` compartilham `danger`.

## Callout De Compactação

Quando a severidade chega a `warning` ou acima, o `ContextWarningCallout` aparece no feed do chat acima da barra de input com três ações:

1. **Compactar e continuar** — Resume o histórico do chat atual, limpa o estado do provedor e continua no mesmo chat.
2. **Iniciar chat resumido** — Cria um novo chat com um resumo da conversa atual como contexto.
3. **Continuar assim mesmo** — Dispensa o aviso e prossegue sem compactação.

As duas primeiras esperam enquanto uma resposta está em andamento. A ação automática de
`auto_compact_current_chat` e `continue_with_summary_new_chat` também: a página a inicia quando a
resposta termina, uma vez para aquele relatório de uso. Ela não inicia para um relatório com modo
`compacted`, cujo contexto é o próprio resumo.

As duas ações automáticas seguem apenas a resposta mais recente do chat, na página que a transmitiu e
enquanto ela ainda mostra o chat. As outras páginas abertas mostram o callout, e uma resposta é resumida uma só vez.
Um chat que já está cheio ao ser aberto mostra o callout. Levar o usuário a um novo chat tornaria o antigo
impossível de ler, e compactá-lo gastaria uma chamada de modelo e descartaria o estado do provedor de um
chat que o usuário talvez só queira ler. O callout ainda impede que a próxima mensagem bata no limite.

### `compactChatUseCase`

1. Recusa com 409 `CONFLICT` enquanto um turno está gerando no chat.
2. Anota o horário da mensagem mais nova e carrega o histórico de mensagens.
3. Formata como pares `User: ... / Assistant: ...`.
4. Chama um modelo dedicado de sumarização com um system prompt fixo.
5. Persiste o resumo como uma mensagem com uma parte `system_event` e uma `text`, no horário do passo 2, para que mensagens enviadas nesse meio-tempo fiquem depois dele e continuem no histórico.
6. Limpa `chats.lastProviderState`, forçando replay no próximo turno.
7. Atualiza `chats.lastContextState` com modo `compacted`.

### `summarizeToNewChatUseCase`

1. Recusa com 409 `CONFLICT` enquanto um turno está gerando no chat de origem.
2. Resume o histórico do chat de origem.
3. Cria um novo chat com o mesmo título e a mesma configuração de modelo.
4. Persiste o resumo como um evento `summary_handoff` no novo chat.
5. O novo chat começa com uma janela de contexto limpa.

Quando o provedor se recusa a escrever o resumo, por contexto cheio ou cota esgotada, as duas rotas
respondem 502 com o motivo dele, com as chaves de API substituídas, e deixam os chats como estavam. A
página mostra esse motivo em um aviso.

## Compactação No Lado Do Provedor

Provedores stateful como OpenAI e Gemini suportam compactação no servidor:

- **OpenAI** — parâmetro `context_management` com `compact_threshold`. A conversa é compactada automaticamente no servidor quando o limiar é atingido.
- **Gemini** — compactação de interações embutida e tratada de forma transparente pela API.

A compactação no lado do provedor é habilitada por padrão e pode ser desligada por provedor em Settings → Providers (`providerCompactionEnabled`). Os subagentes seguem a mesma configuração. Uma requisição que ainda envia `contextSettings.providerCompactionEnabled` é aceita e o campo é ignorado.

## Funções Da Política De Contexto

`context-policy.ts` fornece:

| Função                            | Finalidade                                      |
| --------------------------------- | ----------------------------------------------- |
| `getModelContextLimit(modelName)` | Retorna o máximo de tokens de entrada do modelo |
| `computeContextSnapshot(...)`     | Estima uso de tokens e modo de continuação      |
| `getContextSeverity(ratio)`       | Mapeia a razão para a faixa de severidade       |

### Limites De Contexto Dos Modelos

A tabela curada de modelos usa esta prioridade de lookup:

1. Match exato pelo nome do modelo.
2. Match pelo prefixo mais longo.
3. Heurísticas legadas por família após os matches exatos/por prefixo.
4. Fallback: 128.000 tokens.

Conectores ChatGPT usam as janelas do backend do Codex, menores que as da API pública:
`getChatGptContextLimit()` as define por modelo, com no máximo 272.000 tokens para um modelo fora da lista.

## Configurações De Contexto (Configuráveis Pelo Usuário)

Usuários podem configurar o comportamento de compactação em Settings → Context:

| Configuração            | Padrão          | Finalidade                                                                  |
| ----------------------- | --------------- | --------------------------------------------------------------------------- |
| `compactionBehavior`    | `ask`           | `ask`, `auto_compact_current_chat`, `continue_with_summary_new_chat`, `off` |
| `warningThreshold`      | `0.85`          | Razão de aviso                                                              |
| `dangerThreshold`       | `0.92`          | Razão de perigo                                                             |
| `hardStopThreshold`     | `0.97`          | Razão do aviso mais forte; não interrompe nada                              |
| `preferredSummaryModel` | `current_model` | Seleção de modelo de resumo                                                 |

Campos canônicos: `ContextSettingsSchema` em `apps/shared/src/chat/schemas.ts`; defaults: `DEFAULT_CONTEXT_SETTINGS` em `apps/shared/src/app-settings/defaults.ts`.

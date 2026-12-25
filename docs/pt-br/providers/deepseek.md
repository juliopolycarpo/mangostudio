# Provedor DeepSeek

O DeepSeek é modelado como um provedor de primeira classe, e não apenas como um connector OpenAI-compatible, para expor capacidades específicas do DeepSeek, como tokens de reasoning, prefix caching e continuação local ao turno.

## Tipo De Provedor

- **Provider ID:** `deepseek`
- **Base URL:** `https://api.deepseek.com` (configurável)
- **SDK:** `openai` (SDK da OpenAI apontado para a base URL do DeepSeek)
- **Formato wire:** API OpenAI Chat Completions

## Estratégia De Continuação

O DeepSeek usa continuação **turn-local**, sem cursor durável:

1. **Todo turno do usuário começa do zero** — Replay completo do histórico persistido em toda request. Não existe `previous_response_id` nem `previous_interaction_id`.
2. **Estado local ao turno** — `streamStatelessChatTurn` acumula `loopMessages` durante as iterações de tool call.
3. **Sem estado cross-turn** — `loopMessages` é filtrado por `decideTurnPersistence` e nunca é salvo em `chats.lastProviderState`.
4. **Prefixo estável** — Prompt de sistema, definições de tools em ordem determinística e histórico persistido mantêm um prefixo estável entre turnos para maximizar cache hits.

## Reasoning / Thinking

O DeepSeek suporta modos de thinking pelos modelos `deepseek-flash` e `deepseek-v4-*`.

### Ciclo de vida de `reasoning_content`

1. **Durante o streaming** — Eventos `reasoning_delta` são emitidos enquanto o modelo pensa.
2. **Nos loops de tools** — O `reasoning_content` acumulado **precisa** ser incluído na mensagem do assistente devolvida ao provedor na iteração seguinte. Omitir isso causa erros HTTP 400. `openai/stateless-chat-turn.ts` passa esse campo explicitamente ao construir loop messages.
3. **Após a conclusão do turno** — `reasoning_content` é removido da mensagem final quando não há tool calls pendentes. Nunca é persistido em `messages.content` nem carregado entre turnos do usuário, preservando a estabilidade do prefixo para cache hits.

### Mapeamento De `ReasoningEffort`

| Valor Mango | Valor na API DeepSeek |
| ----------- | --------------------- |
| `low`       | `low`                 |
| `medium`    | `high`                |
| `high`      | `high`                |
| `xhigh`     | `high`                |
| `max`       | `max`                 |

O MangoStudio oferece os três níveis do DeepSeek: `low`, `high` (o padrão) e `max`. `medium` e `xhigh` ainda podem vir de um agente salvo ou de uma requisição, e são mapeados como o DeepSeek os mapeia.

O DeepSeek [pensa por padrão](https://api-docs.deepseek.com/guides/thinking_mode). Com o thinking desligado, uma requisição ao `deepseek-flash` ou a um modelo V4 leva `thinking: { type: 'disabled' }`.

### System Prompt

Quando thinking está habilitado, uma instrução de idioma é anexada ao prompt de sistema:

```
Write reasoning in the same language as the user message.
```

## Prompt Caching

O DeepSeek [usa cache em toda requisição por conta própria](https://api-docs.deepseek.com/guides/kv_cache) e não aceita opção para mudar isso. Comportamento do cache:

- **Todos os modelos** reportam `promptCaching: true` no catálogo, e as configurações do provedor reportam `promptCachingSupported: true` sem `promptCachePreferences`.
- A estratégia de **prefixo estável** mantém prompt de sistema + definições de tools + histórico persistido consistentes entre turnos para maximizar cache hit rate.

## Tool Calling

Tool calling é suportado apenas nos modelos `deepseek-flash` e `deepseek-v4-*`.

- Tools são mapeadas para o formato `ChatCompletionTool[]`.
- Definições de tools incluem `tool_choice: 'auto'` quando tools estão disponíveis.
- `reasoning_content` é preservado nas mensagens do loop de tools.

## Catálogo De Modelos

**Dinâmico:** carregado do endpoint `/models` do DeepSeek com timeout de 5 segundos.

**Fallback** quando a API está indisponível:

- `deepseek-flash`
- `deepseek-v4-pro`

Modelos são filtrados para excluir embeddings, TTS e whisper.

### Capacidades Dos Modelos

| Modelo              | Tools | Reasoning | Prompt caching | Contexto  |
| ------------------- | ----- | --------- | -------------- | --------- |
| `deepseek-flash`    | Sim   | Sim       | Sim            | 1.048.576 |
| `deepseek-v4-pro`   | Sim   | Sim       | Sim            | 1.048.576 |
| `deepseek-v4-flash` | Sim   | Sim       | Sim            | 1.048.576 |

O DeepSeek [ainda aceita](https://api-docs.deepseek.com/quick_start/pricing) `deepseek-v4-flash` e o atende com o modelo `deepseek-flash`. Ele [anunciou](https://api-docs.deepseek.com/updates/) o fim de `deepseek-chat` e `deepseek-reasoner` para 2026-07-24. Um chat em um deles continua com ele; quando o DeepSeek recusa a requisição, o erro diz para escolher outro modelo.

## Validação Da Base URL

Antes de qualquer chamada à API, a base URL é validada contra endereços privados e loopback por `validateBaseUrl`. Isso evita ataques SSRF por meio de base URLs configuradas pelo usuário.

## Comparação Com OpenAI-compatible

| Aspecto             | DeepSeek                      | OpenAI-compatible            |
| ------------------- | ----------------------------- | ---------------------------- |
| Tipo de provedor    | `deepseek` de primeira classe | `openai-compatible` genérico |
| Tokens de reasoning | campo `reasoning_content`     | depende do endpoint          |
| Prompt caching      | nativo, automático            | depende do endpoint          |
| Continuação         | local ao turno                | local ao turno               |
| Catálogo de modelos | API do DeepSeek               | por endpoint                 |
| Suporte a tools     | apenas modelos Flash e v4     | depende do endpoint          |

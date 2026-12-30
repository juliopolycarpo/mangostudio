# Arquitetura De Settings

O MangoStudio tem três camadas independentes de settings, cada uma com sua própria persistência, API e módulo no frontend.

## Taxonomia De Settings

| Camada                | O que controla                                        | Tabela de persistência   | Escopo                       |
| --------------------- | ----------------------------------------------------- | ------------------------ | ---------------------------- |
| **App Settings**      | Defaults de geração, configuração de prompt, contexto | `user_app_settings`      | Um blob por usuário          |
| **Provider Settings** | Configuração de runtime por provedor                  | `user_provider_settings` | Um blob por usuário+provedor |
| **Tool Settings**     | Enable/disable de tools e overrides de parâmetros     | `user_tool_settings`     | Uma linha por usuário+tool   |

## App Settings

Controlam preferências globais que valem para todos os provedores e tools.

**Seleção de campos armazenados** (contrato completo em [`AppSettingsSchema`](../../../apps/shared/src/app-settings/schemas.ts), com [defaults](../../../apps/shared/src/app-settings/defaults.ts)):

| Campo             | Tipo              | Padrão                    |
| ----------------- | ----------------- | ------------------------- |
| `promptSettings`  | `PromptSettings`  | Prompts padrão do sistema |
| `contextSettings` | `ContextSettings` | Defaults de compactação   |

Tema e idioma são preferências do frontend em `localStorage`, controladas por `apps/frontend/src/hooks/use-theme.tsx` e `use-i18n.tsx`. Não fazem parte de `AppSettings`. Outros grupos persistidos incluem multiagente, título de chat, workspace, Git, exibição de chat, API externa, agentes externos e perfis; consulte seus formatos no schema.

`thinkingEnabled`, `reasoningEffort` e `maxToolIterations` foram aposentados aqui: ficam nas [configurações do provedor](#shape-das-runtime-settings). `globalImageQuality` também foi aposentado, porque nenhum pedido de imagem o lia: o padrão que vale é o `defaultQuality` da tool `generate_image`. O `PUT` ainda os aceita de abas abertas antes da mudança e não armazena nada.

**API:**

```
GET  /api/settings/app    → Retorna AppSettingsResponse (AppSettings + revision + libraryLocationDefaultsPending)
PUT  /api/settings/app    → Mescla um patch e retorna AppSettingsResponse normalizado
```

O repositório grava por compare-and-swap do JSON lido, incluindo uma versão
opaca privada renovada em cada gravação, sem usar timestamps como revisão.
Criações concorrentes usam insert-or-do-nothing. O perdedor recebe HTTP 409 com
`ApiErrorResponse` e código `CONFLICT`, sem invalidar settings. O frontend
mostra a falha e busca o estado atual; a próxima ação recompõe apenas o patch
pretendido, sem repetir automaticamente um subtree antigo de onboarding ou
biblioteca. Se essa busca falha, o cache permanece invalidado: onboarding e
biblioteca exigem uma leitura bem-sucedida antes de recompor o patch; auto-save
recusa a edição e inicia nova leitura. Saves aguardados também rejeitam a
operação, sem liberar uma ação dependente de consentimento sem confirmação.
Rajadas de auto-save ainda na fila, baseadas no snapshot recusado, são
descartadas com indicação de falha.

Toda resposta inclui uma entity tag opaca em `revision`. O cliente envia esse
valor sem alteração no header `If-Match` ao salvar uma edição construída sobre
o snapshot. O servidor valida a revisão antes da mesclagem e mantém o
compare-and-swap durante a gravação. Um snapshot antigo do cliente recebe o
mesmo HTTP 409 `CONFLICT`, mesmo quando a leitura no repositório começa depois
da gravação vencedora. Leituras não criam registros nem alteram a revisão;
toda gravação bem-sucedida renova a revisão, inclusive sem mudar preferências.

O frontend preserva a revisão do snapshot nas edições otimistas e rajadas de
auto-save na fila. Edições posteriores usam a revisão de uma gravação
confirmada, sem atribuir a um rascunho antigo a revisão nova do cache. Clientes
que omitem `If-Match` mantêm a garantia de concorrência do repositório e devem
tratar 409 buscando settings atuais e reconstruindo a edição.

Quais locais da biblioteca vêm ligados por padrão é detectado a partir das CLIs
de agente instaladas na máquina do hub, e a primeira detecção após o hub iniciar
pode levar segundos. O `GET` nunca espera por ela: enquanto não existe um valor
detectado, responde as configurações salvas sobre defaults provisórios estáticos
com `libraryLocationDefaultsPending: true` e, quando a detecção termina, publica
uma invalidação `app` de configurações para cada usuário que recebeu essa
resposta. Clientes não devem exibir nem regravar a habilitação de locais da
biblioteca enquanto a flag estiver ligada. O `PUT` sempre espera a detecção,
então sua resposta nunca é provisória e uma escrita nunca grava o placeholder.

**O corpo do PUT é um patch, não um snapshot.** Todo campo é opcional; o
servidor sobrepõe o que chega ao registro que já tem e depois normaliza. Duas
consequências, e ambas são o objetivo: um cliente sobrevive a todo campo que o
schema ganhar depois, em vez de ser recusado por omitir um que nunca conheceu, e
clientes evitam enviar campos não relacionados. Esse formato não garante
atomicidade de operações concorrentes de leitura/mesclagem/escrita.

A regra, por inteiro:

- uma chave omitida mantém o que está guardado;
- um campo enviado substitui por inteiro o que estava guardado nele. Um membro
  opcional que o patch deixa de fora é uma limpeza, não uma omissão — é assim
  que "a máquina mudou, esqueça aquela pasta" se diz;
- arrays substituem pelo mesmo motivo — mesclar por índice tornaria "remova a
  segunda regra" inexprimível;
- só os contêineres _acima_ desses campos mesclam: `profileSettings` e o registro
  de um perfil, cujos filhos têm donos diferentes;
- `null` em uma chave que o aceita reseta aquela subárvore para o padrão. É assim
  que uma subárvore inteira é limpa, e funciona porque a normalização roda
  _depois_ da mesclagem.

A unidade de um patch é um campo de topo inteiro: envie `contextSettings` e você
envia tudo dele, e meia subárvore é recusada em vez de completada com padrões.
Um campo só é endereçável mais fundo onde suas partes têm donos independentes —
`profileSettings.<id>.libraryLocations` e `.onboarding` são escritos por telas
diferentes, então cada um é opcional por conta própria.

As settings ficam em um único blob JSON na coluna `settingsJson`. Na leitura, `normalizeAppSettings()` trata dados parciais ou inválidos, caindo para defaults em qualquer campo ausente ou incorreto.

### Prompt Settings (subobjeto)

Controlam prompts de sistema e configuração de arquivos de regra:

- `textSystemPrompt` — prompt de sistema para geração de texto
- `imageSystemPrompt` — instruções enviadas com cada imagem que a tool `generate_image` faz, antes do prompt da própria imagem
- `agentsMd` — conteúdo de `AGENTS.md` usado como injeção no prompt
- `claudeMd` — conteúdo de `CLAUDE.md` usado como injeção no prompt
- `customRules` — arquivos de regra definidos pelo usuário com path, estado habilitado, papel de injeção e frequência de envio

Em um chat de texto, a base é o prompt de sistema do agente selecionado. O agente embutido Default
usa `textSystemPrompt` enquanto o prompt próprio dele está vazio. O valor é lido a cada turno, então
uma mudança chega à próxima mensagem, não importa o que mais foi salvo no agente. Um prompt escrito
no agente Default substitui `textSystemPrompt` até ser limpo, e a página de Prompts avisa isso. Os
endpoints de agentes devolvem só o prompt próprio: `systemPrompt` vazio em `default` significa que
ele segue a configuração. Nenhum outro agente usa `textSystemPrompt`.

Versões anteriores a esta regra copiavam `textSystemPrompt` para o agente Default sempre que ele era
salvo. Essa cópia conta como prompt próprio; limpe-a uma vez para voltar a seguir a configuração.

Os arquivos de regras habilitados são somados ao agente que estiver no chat. Uma regra enviada no
system prompt vai em todas as mensagens: o system prompt não faz parte do histórico, então a
frequência não se aplica e a página não a oferece. Uma regra enviada como mensagem do usuário pode
ir sempre ou só no primeiro prompt, que o histórico repete depois. "Primeiro prompt" é a primeira
mensagem do usuário no chat, contando pedidos de imagem, e de novo a primeira depois de uma
compactação, que tira as mensagens anteriores do histórico.

Os arquivos de regras não são somados a:

- agentes externos (Claude Code, Codex e os demais), que leem os próprios arquivos de instruções;
- subagentes, que recebem o próprio prompt e a tarefa escrita pelo agente principal;
- `POST /api/respond`, que não aceita `promptSettings`.

### Context Settings (subobjeto)

Controlam o comportamento da janela de contexto:

Consulte [Configurações de contexto](../architecture/context-compaction.md#configurações-de-contexto-configuráveis-pelo-usuário) para os campos e defaults atuais.

## Provider Settings

Controlam o comportamento de runtime por provedor. Cada provedor possui uma policy que define quais settings se aplicam.

**API:**

```
GET  /api/settings/providers              → Lista todos os descritores de provedor
GET  /api/settings/providers/:provider    → Um descritor específico
PUT  /api/settings/providers/:provider    → Atualiza provider settings
```

### Policy De Provider Settings

Cada tipo de provedor tem uma policy hardcoded em `provider-settings-policy.ts`:

As flags descrevem suporte configurável no MangoStudio, não todo o comportamento do fornecedor. Cursor está descontinuado e mantido apenas para settings existentes; execução e nova configuração estão bloqueadas.

| Provedor               | Toggle de thinking | Prompt caching | Tools | Structured output |
| ---------------------- | ------------------ | -------------- | ----- | ----------------- |
| Gemini                 | Sim                | Sim            | Sim   | Sim               |
| OpenAI                 | Sim                | Sim            | Sim   | Sim               |
| OpenAI-compatible      | Não                | Não            | Sim   | Sim               |
| Anthropic              | Sim                | Sim            | Sim   | Não               |
| DeepSeek               | Sim                | Sim            | Sim   | Não               |
| Cursor (descontinuado) | Sim                | Não            | Sim   | Não               |
| ChatGPT                | Sim                | Não            | Sim   | Não               |

`promptCachePreferences` lista as escolhas de cache que uma requisição consegue cumprir, e a página de configurações oferece só essas:

| Provedor  | Escolhas                       | O que é enviado                                                                                                              |
| --------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Anthropic | `auto`, `stable-prefix`, `off` | `cache_control` no prompt do sistema, nas tools e na conversa; só nos dois primeiros; em nada                                |
| OpenAI    | `auto`, `off`                  | `off` envia `prompt_cache_options.mode: 'explicit'` sem breakpoint a partir do GPT-5.6; modelos anteriores sempre usam cache |
| Outros    | nenhuma                        | Nada. O Gemini documenta uma opção de saída via `cache_control` que passa a valer em 2027-01-12                              |

Os settings são normalizados contra a policy do provedor em toda leitura e escrita. Por exemplo, Anthropic sempre retorna `structuredOutputSupported: false` independentemente do dado salvo.

### Shape Das Runtime Settings

Use `ProviderRuntimeSettings`, derivado do schema em `@mangostudio/shared/provider-settings`; o [schema canônico](../../../apps/shared/src/provider-settings/schemas.ts) inclui `provider`, `thinkingEnabled`, `reasoningEffort`, `maxToolIterations` e `providerCompactionEnabled` obrigatórios, e `maxOutputTokens`, `promptCachePreference` (`auto` / `stable-prefix` / `off`) e `parallelToolCallsEnabled` opcionais. O hub preenche os obrigatórios com valores padrão, então toda resposta os traz; o corpo de um `PUT` pode omitir qualquer campo, o que mantém o valor salvo. `maxOutputTokens: null` remove o limite.

`maxOutputTokens` vai em cada turno de agente. Na Anthropic o limite inclui o raciocínio: o orçamento de raciocínio usa no máximo metade dele, e abaixo de 2048 o raciocínio é omitido. O ChatGPT não aceita limite, então seu descriptor traz `maxOutputTokensLimit: null` e a página de configurações esconde o campo.

Um turno usa o raciocínio, o esforço de raciocínio e o limite de iterações de tools do primeiro destes que define um valor:

1. O agente selecionado, quando o usuário salvou um valor nele.
2. A requisição (`thinkingEnabled`, `reasoningEffort`, `maxToolIterations`).
3. A configuração do provedor.

Um agente embutido que ninguém salvou não carrega nenhum dos três. Os outros campos, incluindo a compactação pelo provedor, vêm da configuração do provedor. `buildGenerationConfig()` transforma o resultado nas opções da chamada ao provedor em turnos com streaming, em `/api/respond` e em subagentes.

Sem valor salvo, o raciocínio fica desligado em todos os provedores, a compactação pelo provedor fica ligada e um turno pode usar 1.000 iterações de tools. O esforço padrão é `medium`, ou `high` no DeepSeek.

A migration `072_carry_app_turn_settings_to_providers` trouxe para cá os valores aposentados do nível do aplicativo. Um provedor sem configurações salvas recebeu os valores diferentes do padrão. Onde o provedor já tinha configurações salvas, raciocínio e compactação só continuaram ligados se estavam ligados nos dois lugares, e ficou o menor limite de iterações. O esforço do aplicativo substituiu o do provedor quando este estava no padrão ou era maior.

## Tool Settings

Controlam quais tools ficam habilitadas e quais valores de parâmetro cada usuário usa.

**API:**

```
GET  /api/settings/tools              → Lista todos os descritores de tool com settings
PUT  /api/settings/tools/:toolName    → Atualiza os settings de uma tool
```

Cada linha de tool tem uma coluna dedicada `enabled` como inteiro 0/1 e um blob `parametersJson`. Os settings são validados contra `parameterDescriptors` da tool no momento da escrita; valores inválidos retornam HTTP 422.

### Parameter Descriptors

Cada tool declara seus parâmetros configuráveis:

```typescript
interface ToolParameterDescriptor {
  name: string;
  label: string;
  description?: string;
  type: 'string' | 'number' | 'boolean' | 'select' | 'string_list' | 'path_list';
  required: boolean;
  defaultValue?: string | number | boolean | string[] | PathListItem[];
  min?: number;
  max?: number;
  options?: Array<{ value: string; label: string }>;
  modelType?: 'image'; // para seletores de modelo alimentados por catálogo
}

interface PathListItem {
  path: string;
  enabled: boolean;
}
```

## Fluxo De Settings

```
Componente do frontend
    │
    ▼
Hook (TanStack Query: useQuery / useMutation)
    │
    ▼
Eden Treaty Client (chamadas de API tipadas)
    │
    ▼
Rota Elysia (auth + validação TypeBox)
    │
    ▼
Application Service
    ├─ validação (ownership, restrições da policy)
    ├─ normalização (merge com defaults, clamp de valores)
    ├─ repository (upsert com Kysely)
    │
    ▼
Resposta (tipada via shared contracts)
```

Todas as queries de settings usam `staleTime` de 30 segundos no TanStack Query. Mutations invalidam automaticamente suas listas correspondentes em caso de sucesso.

## O mesmo formulário em duas abas

Uma mudança salva é anunciada às outras abas do usuário, que buscam a seção de novo.

- **Agentes e servidores MCP** salvam o formulário inteiro. Por isso, cada gravação informa a
  `revision` em que foi feita, e o hub recusa uma antiga com 409 `CONFLICT`. Um formulário sem
  edições mostra a versão mais nova. Um formulário com edições as mantém e oferece duas saídas:
  manter os campos editados sobre a versão mais nova ou carregar a versão mais nova.
- **Configurações de provedores e de ferramentas** são salvas sozinhas e não têm um botão que possa
  ser recusado. Elas enviam só os campos editados, e o hub os mescla; assim, abas que editam campos
  diferentes mantêm as duas mudanças. Quando as duas editam o mesmo campo, vale a última gravação.
- **Skills** têm um único interruptor cada. Essa mudança não é anunciada às outras abas.

## Migração: `localStorage` → Banco De Dados

Originalmente, app settings eram persistidos em `localStorage` do browser via `useGlobalSettings()`. O PR #210 migrou isso para uma API com persistência em banco:

1. **Contratos compartilhados** — novo módulo `app-settings` com schemas TypeBox e defaults.
2. **Módulo da API** — rotas HTTP de `app-settings` + application service + repository + migração 018.
3. **Migração do frontend** — `useGlobalSettings()` foi refatorado de leitura/escrita em `localStorage` para TanStack Query usando a API.

Provider settings e tool settings sempre foram persistidos em banco desde sua introdução.

## Adicionando Um Novo Setting

Para uma preferência da conta (app settings):

1. Adicione o campo a `apps/shared/src/app-settings/schemas.ts` e o valor padrão a `defaults.ts`. A
   API guarda as configurações como um só documento, então rota, service e repository não mudam.
2. Adicione o setter a `apps/frontend/src/hooks/use-global-settings.ts` e a linha à página de
   configurações.
3. Adicione o texto da linha a cada idioma em `apps/shared/src/i18n/`.
4. Se o setting afetar comportamento no momento da geração, conecte-o ao serviço apropriado, como `resolve-turn-context.ts`, por onde todo turno de texto passa.

# Visão Geral Da Arquitetura

O MangoStudio segue uma arquitetura modular inspirada em DDD distribuída em três workspaces. Este documento explica as decisões de design, as responsabilidades de cada camada e o fluxo de dados.

## Mapa Dos Workspaces

| Workspace       | Papel                            | Stack                                                                      |
| --------------- | -------------------------------- | -------------------------------------------------------------------------- |
| `apps/api`      | Servidor de API backend          | Elysia, Better Auth, Kysely + SQLite                                       |
| `apps/frontend` | SPA do navegador                 | React 19, TanStack Router/Query, Tailwind CSS v4, bundle via `Bun.build()` |
| `apps/shared`   | Contratos agnósticos a framework | Tipos TypeScript, schemas TypeBox, dicionários i18n                        |

### Protocolo e componentes Rust

O Mango Protocol tem versionamento próprio e a linha de releases `protocol-v*`, separada
da aplicação. `spec/` contém a especificação, schemas e fixtures; `packages/protocol/`
publica `@mangostudio/protocol` no npm; `crates/mango-protocol/` publica `mango-protocol`
no crates.io. O guia de contribuição é `packages/protocol/AGENTS.md`; os
[guias de adoção e conformance](../../protocol/README.md) usam fallback em inglês.

`crates/mangostudio-runtime/` é o host de execução e `crates/mangostudio-launcher/`
é o launcher `mangostudio` publicado no crates.io; ambos seguem a versão da aplicação.
`crates/mangostudio-runtime-contract/` contém o contrato interno gerado, com a versão
do protocolo do workspace, sem uma linha pública de releases independente. Os crates estáveis
compartilham o workspace Cargo da raiz, lockfile, edição, toolchain e política de lint.
`crates/mango-protocol/fuzz` é um workspace nightly excluído, com lockfile próprio.

## Arquitetura Dos Módulos Da API

A API é organizada em módulos de domínio dentro de `apps/api/src/modules/`. Cada módulo segue uma estrutura inspirada em DDD:

```
modules/<domain>/
  application/     → Serviços de caso de uso (lógica de orquestração)
  domain/          → Regras e entidades de domínio (opcional, omitido em módulos simples)
  http/            → Definições de rotas Elysia
  infrastructure/  → Implementações de repositório/persistência
```

### Responsabilidades Das Camadas

**`application/`** — Serviços de orquestração que implementam casos de uso de negócio. Coordenam repositórios, serviços e lógica de domínio. Exemplos:

- `stream-text-turn.ts` — o loop principal de geração que orquestra provedores, tools e continuação.
- `create-chat.ts` — cria um novo chat com validação de ownership.
- `prompt-composer.ts` — monta prompts de sistema com composição de regras.

**`domain/`** — Funções puras e tipos que descrevem invariantes do domínio. Só existe quando as regras de negócio precisam de isolamento em relação à infraestrutura. Exemplos:

- `chat-ownership.ts` — regras de validação de ownership.
- `connector.ts` — validação da entidade connector.

**`http/`** — Plugins de rota Elysia que tratam preocupações HTTP, como parsing de request, guards de autenticação e serialização de resposta. Eles delegam para serviços de aplicação.

**`infrastructure/`** — Implementações de repositório com Kysely que abstraem queries SQL atrás de interfaces tipadas. Um repositório por aggregate root.

### Módulos selecionados

| Módulo              | Camadas | Responsabilidades                                                                  |
| ------------------- | ------- | ---------------------------------------------------------------------------------- |
| `chats`             | A/D/H/I | CRUD de chats, ownership, compactação de contexto                                  |
| `messages`          | A/D/H/I | Persistência de mensagens, consultas da galeria                                    |
| `generation`        | A/D/H/I | Streaming de turnos de texto, geração de imagem, resolução de modelo               |
| `connectors`        | A/D/H/I | Gerenciamento de chaves de API, enable/disable de modelos, persistência de secrets |
| `app-settings`      | A/H/I   | Configurações globais do usuário (defaults de geração, prompts, contexto)          |
| `provider-settings` | A/H/I   | Configuração de runtime por provedor (cache, reasoning, tokens)                    |
| `tool-settings`     | A/H/I   | Enable/disable de tools e overrides de parâmetros                                  |
| `prompt-rules`      | A/H     | Composição de prompts de sistema e resolução de arquivos de regra                  |
| `attachments`       | A/I     | Upload de arquivos, validação, storage e entrega ao provedor                       |
| `realtime`          | H       | Invalidação de cache por cookie e limitada ao usuário                              |
| `activity`          | A/D/H/I | O log de "o que mudou" da conta; vários módulos escrevem, um lê                    |

A = Application, D = Domain, H = HTTP, I = Infrastructure

### Quando Pular Camadas

Módulos simples pulam camadas que só adicionariam cerimônia sem gerar valor:

- **Sem `domain/`** — quando as regras de negócio são autoevidentes (por exemplo, `app-settings` é um wrapper CRUD simples com normalização).
- **Sem `http/`** — quando o módulo é puramente infraestrutural (por exemplo, `generated-images/` só possui repositório).
- **Sem `application/`** — apenas para módulos de ponte cujo trabalho de política e dados é
  delegado a serviços existentes (por exemplo, `realtime` delega o fan-out ao barramento
  realtime e as verificações de ownership a `chats`).

## Fluxo De Dados

### Request Típico Da API

```
Browser (Eden Treaty)
  │
  ▼
Elysia Route (http/)
  ├─ middleware requireAuth
  ├─ validação do body com TypeBox
  │
  ▼
Application Service (application/)
  ├─ verificação de ownership (domain/)
  ├─ lógica de negócio
  ├─ chamadas a repositórios (infrastructure/)
  │
  ▼
Resposta (tipada via shared contracts)
```

### Request De Streaming (Chat)

```
Browser (fetch + ReadableStream)
  │
  ▼
respond-stream-routes.ts
  ├─ validação prévia (ownership, conteúdo, modelo)
  │
  ▼
stream-text-turn.ts (orquestrador)
  ├─ resolve modelo + provedor
  ├─ compõe prompt rules
  ├─ decide estratégia de continuação
  ├─ chama provider.generateAgentTurnStream()
  ├─ executa tools (se o modelo chamá-las)
  ├─ envia resultados das tools de volta ao provedor
  └─ persiste o turno → produz eventos SSE
```

### Execução Hub/Runtime

Todo runtime, inclusive o Local, é o `mangostudio-runtime` construído com cargo a partir de
`crates/mangostudio-runtime`. O hub inicia o Local na própria máquina via stdio: o binário
irmão ao lado de um hub standalone ou, num checkout do código-fonte, o build mais recente de
`target/debug` ou `target/release`, que o `bun run dev` compila antes. `MANGOSTUDIO_RUNTIME_BINARY`
sobrepõe os dois, e um binário ausente faz a conexão falhar indicando `cargo build -p
mangostudio-runtime` em vez de recorrer a outro runtime. Veja
[`hub-runtime.md`](../../architecture/hub-runtime.md).

### Invalidação Em Tempo Real

`/api/ws` é uma ponte somente de invalidação entre o bus no processo, limitado
ao usuário, e as abas autenticadas do navegador. Os dados de entidades
continuam trafegando por HTTP. Veja [`realtime.md`](./realtime.md) para o
protocolo, os limites de segurança, as restrições, o modelo de degradação e o
fluxo de extensão de tópicos.

## Preocupações Transversais

### Auth

O Better Auth gerencia sessões via autenticação baseada em cookies. O plugin
`auth-middleware.ts` decora rotas com `requireAuth`, que valida a sessão e injeta
o contexto do usuário. Automação externa usa chaves de API com escopo: o cliente
envia `x-api-key`, `apiKeyGuard` aplica o toggle por usuário e o escopo, e o
Better Auth resolve a chave no mesmo caminho de sessão para `requireAuth`
continuar igual. Veja [`reference/external-api.md`](./../reference/external-api.md).

### Tratamento De Erros

- Erros de API usam `ApiErrorResponse` de `@mangostudio/shared/errors`: `{ error: string, code?: string, details?: Record<string, string> }`. O HTTP status é carregado pela resposta, não pelo body.
- Erros de streaming usam `SSEErrorEvent` de `@mangostudio/shared/streaming`: `{ type: 'error', error, done: true }`.
- Erros de domínio estendem `Error` com códigos tipados, como `ChatNotFoundError` e `ToolParameterError`.
- O plugin centralizado `error-handler.ts` mapeia exceções lançadas para respostas HTTP.
- Um hook `mapResponse` ou `afterResponse` que precisa do status da resposta o lê com `resolveStatus(responseValue, set)` de `plugins/error-negotiation.ts`, nunca só com `set.status`. Um retorno `status(code, body)` carrega o código no objeto retornado, enquanto uma rota atribui `set.status`; `resolveStatus` lê o que a resposta realmente usou. `tests/unit/plugins/error-status-hooks.test.ts` fixa o caso em que um handler define um status de sucesso e depois lança.

### Rate Limiting

Há um rate limiter em memória (`rate-limit.ts`) que conta requests por (bucket,
id do cliente). A função `classify` (`rate-limit-policy.ts`) classifica cada
request em um bucket — `health`, `auth`, `general` (sessão no navegador) e
`api-key` (requests com `x-api-key`) usam contadores independentes para
automação não afetar sessões no mesmo IP. O `general` é o mais amplo deles: os
buckets mais estreitos limitam uma operação cara cada um, enquanto o `general`
limita carregamentos de página comuns, e um carregamento são muitos requests. O
id do cliente é o IP, exceto no bucket `api-key`, que conta por id de chave
verificado do Better Auth (`rate-limit-client-id.ts`). O limiter e o
`apiKeyGuard` compartilham uma única verificação memoizada por request
(`api-key-verification.ts`), e uma chave que não verifica mantém o contador por
IP, então girar valores inválidos de `x-api-key` não gera contadores novos.
Requests bloqueados retornam `429` como `ApiErrorResponse`
(`code: RATE_LIMITED`) com header `Retry-After`. Os contadores expirados são
limpos sob demanda. Com `trustProxy` habilitado, o IP do chamador é a última entrada do
`X-Forwarded-For`, a que o proxy escreveu (`lib/client-ip.ts`).

### Validação

- Bodies de request são validados via schemas TypeBox nos contratos compartilhados.
- Shapes de resposta são validados em testes de integração com `Value.Check`.
- Uploads de attachment são validados por MIME type, magic bytes, tamanho e correção de UTF-8.

### Instalações Em Ambientes

O hub pode instalar runtimes suportados e CLIs de agentes na própria máquina e em outros ambientes. A
requisição escolhe uma receita definida no código, nunca um comando. Downloads e saída têm limite, as
execuções de cada usuário ficam registradas e o log é um stream SSE bruto. As instalações vêm
desligadas. Outro ambiente precisa da própria autorização `allowInstalls`, e as verificações da máquina
do hub não valem para ele. O modelo de ameaças e as proteções estão em
[`environment-installs.md`](../../architecture/environment-installs.md) (em inglês).

## Arquitetura De Provedores

Os provedores implementam a interface `AIProvider`. O provider registry mapeia tipos de provedor para implementações. Camadas principais de abstração:

```
stream-text-turn.ts (orquestrador)
  │
  ├─ resolve-model.ts → seleciona provedor + modelo
  ├─ continuation-runtime.ts → decide estratégia
  │
  ▼
Implementação do provedor (ex.: gemini/interactions-stream.ts)
  ├─ generateAgentTurnStream() → produz AgentEvent[]
  ├─ continuation-envelope.ts → serializa estado do cursor
  │
  ▼
Formato de wire do provedor (Gemini / OpenAI / Anthropic / DeepSeek)
```

Veja [`continuation.md`](./continuation.md) para a arquitetura completa de continuação e [`../providers/development.md`](../providers/development.md) para o guia de integração de provedores.

## Arquitetura Do Frontend

```
routes/                → páginas file-based do TanStack Router
  _authenticated/      → rotas protegidas por autenticação
    index.tsx           → Chat (padrão)
    home.tsx            → Painel inicial
    gallery.tsx         → Galeria de imagens
    settings.tsx        → Layout de configurações
    studio.tsx          → Workspace de imagem
    terminal.tsx        → Terminal ao vivo
    environments.tsx    → Layout de ambientes
    environments/       → Toolchains, agentes, saúde, máquina e runtimes
      library.tsx       → Layout da Library (abas de segundo nível)
      library/          → Cobertura, backups e detalhe de recurso
    library/            → Redirecionamentos de bookmarks antigos /library/*

features/              → módulos de feature por domínio
  chat/                → UI, componentes, hooks e serviços de chat
  environments/        → Ambientes, saúde e ações de instalação
  library/             → Cobertura, divergência e propagação
  gallery/             → página da galeria + queries
  generation/          → hooks e tipos de geração de texto/imagem
  settings/            → submódulos de settings (app, connectors, providers, tools, prompts)
  sidebar/             → sidebar + context ring

components/            → componentes compartilhados de UI
  ui/                  → primitivas do design system (Button, Input, Card etc.)
  layout/              → Header, Layout, ModelSelector, ThinkingToggle
  MarkdownContent.tsx  → renderização de markdown com syntax highlighting
```

### Fluxo De Dados No Frontend

```
TanStack Query (cache + invalidação)
  │
  ▼
Eden Treaty Client (cliente de API tipado)
  │
  ▼
Elysia API (servidor)
```

## Pacote Shared

O pacote shared é agnóstico a framework e pode ser importado tanto pela API quanto pelo frontend:

```
shared/src/
  <module>/            → contratos por módulo + schemas TypeBox
  realtime/            → mensagens de invalidação WebSocket, tópicos e códigos de fechamento
  runtime-contract/    → métodos, capabilities, eventos, manifest e erros do hub/runtime
    methods/           → Um módulo de schema por família de método (fs, mcp, library, …)
    generated/         → Catálogo e schemas emitidos, base de um runtime fora do TypeScript
  streaming/           → tipos e schemas de eventos SSE
  types/               → tipos de domínio (provider, agent-events, gallery)
  i18n/                → dicionários em Português/Inglês + sistema de tipos
  test-utils/          → mock factories compartilhadas
```

Imports entre workspaces usam nomes de pacote (`@mangostudio/shared`), nunca caminhos relativos.

O código do browser importa constantes de UI e helpers puros pelos subpaths `environments/values`,
`external-agents/values`, `library/values`, `runtime-home/values` e `generation/values`.
Os limites de logs usam `machine/limits`, o limite de quadros SSE usa `streaming/limits` e o
limite de lote do git usa `git/limits`; o frontend importa só tipos do barrel `streaming`, pois
importá-lo em runtime coloca todos os schemas de chunk no chunk de entrada. Por exemplo:

```ts
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
```

Os entrypoints originais de cada contexto continuam exportando os schemas completos do contrato.
Os pequenos schemas de escolhas são compartilhados entre esses contratos e os valores leves;
os validadores mantêm suas verificações TypeBox. `apps/shared/tests/unit/browser-values.test.ts`
verifica os exports de compatibilidade e as escolhas derivadas dos schemas.

`apps/shared/package.json` lista em `sideEffects` os módulos que executam código ao carregar (hoje
só `library/registry.ts`, que verifica a própria consistência). O bundler do Bun respeita o campo:
um módulo fora da lista é descartado por inteiro quando nada do que ele exporta é usado, então um
barrel importado pelo frontend para uma constante não carrega mais todos os schemas reexportados.
Ele não descarta um schema dentro de um módulo que o frontend usa, por isso as constantes ainda
vão para um subpath `limits` ou `values`.
`scripts/tests/shared-side-effects-declaration.unit.test.ts` falha quando um módulo compartilhado
ganha um comando de nível superior que não está na lista.

## Banco De Dados

SQLite via Kysely. O registro ordenado em `apps/api/src/db/migrations/index.ts`
é a fonte de verdade das migrações. O hub roda o banco de arquivo em WAL mode
(`apps/api/src/db/database.ts`) e baixa `synchronous` para `NORMAL` depois que as migrações terminam;
escritas que guardam um passo que o banco não consegue desfazer, e revogações (tokens de pareamento,
chaves de API, as requisições de autenticação que apagam ou trocam uma credencial), são gravadas em `FULL` por `runDurably` e
`withFullDurability` (`apps/api/src/db/durability.ts`). O que uma queda de energia pode e não pode perder está em
[deployment](../operations/deployment.md#banco-de-dados). As famílias de tabelas incluem:

- Tabelas centrais: `chats`, `messages`, `generated_images`, `chat_attachments`
- Tabelas de auth: schema padrão do Better Auth (5 tabelas)
- Tabelas de settings: `user_app_settings`, `user_provider_settings`, `user_tool_settings`

Colunas usam `camelCase`; tabelas usam `snake_case`. Aliases tipados do Kysely seguem o padrão `<Entity>Select`, `<Entity>Insert`, `<Entity>Update`.

## Build Standalone

`bun run build:binary` compila o hub com AOT nativo do Bun, remoção de recursos não usados do runtime, ESM e source maps externos; em produção também aplica minificação. O plugin de build do Elysia compila as rotas no mesmo build. Um build Linux de produção ou com `--require-aot-order` repete a compilação com uma ordem de funções gravada do mesmo programa (`--aot-order`). O frontend é embarcado e o `mangostudio-runtime` construído com cargo fica ao lado do hub. A compilação nativa exige o SO, arquitetura e libc do Bun em execução. O CI gera os 8 alvos em hosts correspondentes, usando Alpine para musl, depois verifica e agrega os pares. `--compiler bytecode` explícito mantém a compilação cruzada com runtimes Rust pré-construídos (`--runtime-dir`); veja [releasing.md](../reference/releasing.md#como-o-binário-do-runtime-é-construído). O banco de dados usa `~/.mango/database.sqlite` por padrão.

Cada runtime é um binário nativo construído com LTO fat e `panic = "unwind"` (o isolamento de panics dos handlers depende disso): alvos Linux gnu linkam no piso glibc 2.17, alvos musl são estáticos, o Windows linka o runtime C do MSVC estaticamente, e todo binário informa a versão da release gravada nele. Os assets da release, inclusive os binários do runtime, estão num `SHA256SUMS` com attestation; [runtime-metrics.md](../reference/runtime-metrics.md) registra os tamanhos.

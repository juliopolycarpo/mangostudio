<div align="center">
  <img
    width="1200"
    height="475"
    alt="GHBanner"
    src="https://github.com/user-attachments/assets/b9f25ec1-2619-44a6-af6a-00e8f6fb2731"
  />
</div>

# MangoStudio

[![CI](https://github.com/juliopolycarpo/mangostudio/actions/workflows/ci.yml/badge.svg)](https://github.com/juliopolycarpo/mangostudio/actions/workflows/ci.yml)
[![Release](https://github.com/juliopolycarpo/mangostudio/actions/workflows/release.yml/badge.svg)](https://github.com/juliopolycarpo/mangostudio/actions/workflows/release.yml)

Estúdio de geração de imagens e chat alimentado por IA com suporte a modelos Gemini, compatíveis com OpenAI, Anthropic, DeepSeek e ChatGPT.

> 🇺🇸 [Read in English](../../README.md)

## Instalar

Execute o MangoStudio sem clonar o repositório. Cada canal distribui o mesmo
binário pré-compilado e verifica
downloads contra `SHA256SUMS` quando aplicável.

| Canal                  | Comando                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| npm / bun              | `npm i -g mangostudio` / `bun add -g mangostudio`                                                                                        |
| Homebrew (macOS/Linux) | `brew install juliopolycarpo/tap/mangostudio`                                                                                            |
| Scoop (Windows)        | `scoop bucket add juliopolycarpo https://github.com/juliopolycarpo/scoop-bucket` e depois `scoop install mangostudio`                    |
| Cargo                  | `cargo install mangostudio` (app completo; veja [detalhes do launcher](../../crates/mangostudio-launcher/README.md))                     |
| Docker                 | `docker run -d --name mangostudio -p 3001:3001 -v mango-data:/data -e BETTER_AUTH_SECRET="<segredo>" ghcr.io/juliopolycarpo/mangostudio` |
| Manual                 | Baixe em [GitHub Releases](https://github.com/juliopolycarpo/mangostudio/releases/latest) e verifique com `SHA256SUMS`                   |

No Docker, troque `<segredo>` por pelo menos 32 caracteres aleatórios, por exemplo os de
`openssl rand -base64 32`, e guarde o valor: o container não inicia sem ele, e um valor novo desconecta
todos. Os dados ficam no volume `mango-data`. Pare com `docker stop -t 20 mangostudio`, para que as
respostas em andamento possam terminar. Veja o
[deploy com Docker](operations/deployment.md#docker).

O app pré-compilado não precisa de um compilador Rust local. `cargo install mangostudio` compila
o launcher e exige Rust 1.100.0 ou mais recente e um compilador C. Veja a
[política de suporte e releases Rust](reference/releasing.md#suporte-rust-e-releases) ao migrar
do Rust 1.96 ou 1.97.

Início rápido pelo pacote publicado (Node.js 18+ no PATH para o wrapper):

```bash
bun add -g mangostudio
mangostudio serve           # executa o servidor instalado em foreground
```

Verificado em 2026-10-22: o pacote `latest` é `0.1.1`; uma instalação Linux
isolada executou `mangostudio --version` com sucesso. Essa CLI estável usa `serve`;
os comandos `setup`, serviço e atualização descritos abaixo existem em builds mais novos.
Configure um segredo de autenticação de pelo menos 32 caracteres antes de servir
quando a versão instalada não oferecer configuração interativa.

O executável standalone não precisa de Node.js nem Bun. O comando do pacote é um
wrapper JavaScript com shebang Node e `engines.node >=18`; instalá-lo com Bun não
remove esse requisito no PATH. Executar explicitamente
`bun /caminho/para/mangostudio/bin/mangostudio.js <comando>` também é suportado; veja
[o guia do wrapper em inglês](../../packages/cli/README.md).

No Alpine (musl), use o arquivo manual da release correspondente e instale
`libstdc++` (`apk add libstdc++`). O wrapper não tem pacote musl.

Em builds mais novos, `setup` é o único comando de que uma instalação nova precisa: gera um segredo de
autenticação se não houver, pergunta se o hub deve continuar rodando depois do
logout, inicia (ou reaproveita um já em execução) e abre. Por SSH ele imprime o
endereço e uma linha de encaminhamento de porta em vez de fingir que abriu uma
janela. `mangostudio serve` e `mangostudio service install` continuam sendo os
equivalentes diretos.

Na primeira vez que você entra, o navegador abre um fluxo curto de configuração
— pasta, toolchain, quem responde, e uma pergunta de verdade no seu próprio
projeto. Todo passo é pulável e refazível em **Configurações → Geral**. Veja
[`docs/pt-br/guides/first-run.md`](guides/first-run.md).

No Windows, use o canal de pacotes com Node.js 18+ ou Scoop (veja a tabela).
O canal Cargo instala um [launcher pequeno](../../crates/mangostudio-launcher/README.md)
que baixa um arquivo verificado por checksum na primeira execução.

**Disponibilidade dos instaladores estáveis (2026-10-22):** a release GitHub mais
recente, `v0.1.1`, contém arquivos de plataforma e `SHA256SUMS`, mas não
`install.sh` ou `install.ps1`. As URLs `releases/latest/download/install.*` não
conseguem instalá-la. Scripts em `scripts/install/` e a automação atual não provam
que esses assets existem em uma release antiga. Use um canal de pacotes acima ou
[a extração manual](operations/deployment.md#deploy-manual-de-binário).
As cópias do site não são recomendadas aqui sem evidência funcional do par
script/arquivo selecionado.

### Atualizar

`mangostudio upgrade` (alias `update`) descobre como o binário foi instalado e
atualiza no lugar ou entrega a tarefa à ferramenta que é dona dele:

| Instalado via                 | Atualização                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Instalador shell / PowerShell | `mangostudio upgrade` — também `--canary`, `--canary <sha7>`, `--version x.y.z`, `--rollback`, `--check`           |
| npm / bun / pnpm              | `npm i -g mangostudio@latest` (`bun add -g` / `pnpm add -g`); `mangostudio upgrade --yes` executa no macOS e Linux |
| Homebrew                      | `brew upgrade mangostudio` (somente stable)                                                                        |
| Scoop                         | `scoop update mangostudio` (somente stable)                                                                        |
| Cargo                         | `cargo install mangostudio --locked`                                                                               |
| Docker                        | `docker pull ghcr.io/juliopolycarpo/mangostudio:<versão>` e recrie o container                                     |

O hub verifica uma vez por dia se há release mais nova; `mangostudio status`,
`mangostudio doctor` e a página "Esta máquina" avisam quando existe uma, e a
página consegue aplicá-la na própria máquina do hub. `[updates] check = false`
no `config.toml`, `MANGO_UPDATES_CHECK=false`, `NO_UPDATE_NOTIFIER`,
`DO_NOT_TRACK` ou `CI` desligam a verificação.

`mangostudio` é um CLI de binário único que gerencia um servidor local:

```bash
mangostudio serve [host|port|host:port] # foreground (padrão localhost:3001)
mangostudio serve lan:3001 -d           # background (logs em ~/.mango/logs/)
mangostudio service install # mantém rodando após logout e reboot
mangostudio status         # mostra a instância em execução
mangostudio restart        # reinicia do jeito que foi iniciado
mangostudio logs -f        # acompanha o log do servidor
mangostudio stop           # encerramento gracioso
mangostudio doctor         # diagnóstico de ambiente
```

Execute `mangostudio` sem argumentos para a lista completa de comandos. Veja
[`docs/reference/cli.md`](../reference/cli.md) para detalhes.

Na primeira execução, `mangostudio serve` pode gerar um `BETTER_AUTH_SECRET` forte
e armazená-lo em `~/.mango/.env` ou `~/.mango/config.toml`. Configure chaves de
provedor como `GEMINI_API_KEY` quando estiver pronto para usar modelos hospedados. Configurações
opcionais de runtime incluem `API_HOST`, `API_PORT` e `DATABASE_PATH`.
Veja [`mangostudio`](../../packages/cli/README.md) para o ambiente completo.
Para deploy em container, veja [`docs/operations/deployment.md`](../operations/deployment.md#docker).

## Pré-requisitos (desenvolvimento)

- [Bun](https://bun.sh/) na versão de [`.bun-version`](../../.bun-version) —
  selecione a [release oficial correspondente](https://github.com/oven-sh/bun/releases)
- Rust 1.100.0 ou mais recente via [rustup](https://rustup.rs/) (`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`). O hub inicia o
  Local como o `mangostudio-runtime` construído com cargo, e o `rust-toolchain.toml` fixa a
  versão que o rustup instala no primeiro build.
- Uma ou mais chaves de API ou contas com login para provedores suportados
  (Gemini, compatíveis com OpenAI, Anthropic, DeepSeek, ChatGPT)

## Desenvolver a partir do código-fonte

1. Clone o repositório:

   ```bash
   git clone <repo-url>
   cd mangostudio
   ```

2. Instale as dependências:

   ```bash
   bun install
   ```

3. Inicie os servidores de desenvolvimento:

   ```bash
   bun run dev
   ```

   Primeiro ele executa `cargo build -p mangostudio-runtime --locked` — o runtime Local que o hub
   inicia —; sem cargo ele para e mostra o comando do rustup, e `MANGOSTUDIO_RUNTIME_BINARY`
   aponta para um binário já construído. Depois inicia:
   - **API** em `http://localhost:3001` (Elysia + Kysely/SQLite)
   - **Frontend** servido pela mesma API em `http://localhost:3001` (React, empacotado com Bun)

## Configuração de Conectores (Secrets)

O MangoStudio possui um sistema flexível de múltiplos conectores que permite gerenciar várias chaves de API com diferentes níveis de persistência.

### Métodos de Persistência Suportados

1. **OS secret store** — Armazenamento nativo seguro do sistema operacional (via `Bun.secrets`). Recomendado para maior segurança.
2. **config.toml** — Armazena chaves em `~/.mango/config.toml`. Ideal para compartilhar chaves entre instâncias ou ferramentas CLI.
3. **Arquivo .env** — Adiciona variáveis ao arquivo `~/.mango/.env`.

### Como Configurar

Acesse a página **Configurações** na interface do MangoStudio para adicionar e gerenciar conectores.

Para cada conector, é possível habilitar ou desabilitar modelos específicos (ex: Gemini 2.5 Flash, Gemini 2.0 Flash Image). O MangoStudio seleciona automaticamente o conector correto com base no modelo ativo no chat.

### Provedores Suportados

| Provedor          | Credencial                                  | Notas                                        |
| ----------------- | ------------------------------------------- | -------------------------------------------- |
| Gemini            | Chave de API                                | Modelos de texto e imagem                    |
| OpenAI            | Chave de API                                | IDs opcionais de organização/projeto         |
| Compatível OpenAI | Chave de API + base URL                     | Endpoints compatíveis customizados           |
| Anthropic         | Chave de API                                | Modelos Claude de texto                      |
| DeepSeek          | Chave de API                                | Provedor de reasoning de primeira classe     |
| ChatGPT           | Login pelo navegador com assinatura ChatGPT | Armazena tokens rotativos no OS secret store |

### Sincronização via Terminal

Você pode adicionar chaves manualmente em `~/.mango/config.toml`:

```toml
[gemini_api_keys]
pessoal = "sua-chave-aqui"
trabalho = "outra-chave-aqui"
```

O MangoStudio sincroniza essas chaves automaticamente ao carregar a página de Configurações ou ao iniciar uma geração.

As chaves que você escreve à mão são compartilhadas por todos os usuários do hub. Uma chave que um
usuário adiciona nas Configurações com o método `config.toml` pertence só a ele: o hub também anota o
nome dela em uma segunda tabela, por exemplo `[gemini_api_keys_private]`, e nunca compartilha uma
chave listada ali, mesmo depois que o conector ou a conta do dono deixa de existir. Para compartilhar
uma chave assim, apague a linha dela nessa tabela quando o conector não existir mais.

### Cursor

O Cursor **não** é um conector. Ele roda como agente externo — escolha-o no seletor de
runner do compositor e ele usa o seu próprio login, regras e configuração MCP do Cursor
CLI. O provider Cursor mantido pelo MangoStudio foi descontinuado: conectores existentes
continuam editáveis, mas não executam mais turnos. Veja
[docs/providers/cursor.md](../providers/cursor.md).

### Conector De Assinatura ChatGPT

O provedor **ChatGPT** usa login pelo navegador em vez de chave de API. Ele inicia
um servidor temporário de callback na porta `1455`, armazena tokens OAuth
rotativos no OS secret store e usa os modelos disponíveis no plano ChatGPT
conectado. Veja [providers/chatgpt.md](providers/chatgpt.md) para
detalhes e notas de port-forwarding em hosts remotos.

## Estrutura do Projeto

```
mangostudio/
├── .mango/            # Templates de configuração de exemplo
│   └── config.toml.example
├── apps/
│   ├── api/
│   │   └── src/
│   │       ├── lib/                # Config, runtime paths, SPA guard
│   │       ├── modules/            # Módulos de domínio (inspirados em DDD)
│   │       │   ├── chats/          # application/ domain/ http/ infrastructure/
│   │       │   ├── messages/       # application/ domain/ http/ infrastructure/
│   │       │   ├── generation/     # application/ domain/ http/ infrastructure/
│   │       │   ├── connectors/     # application/ domain/ http/ infrastructure/
│   │       │   ├── app-settings/   # application/ http/ infrastructure/
│   │       │   ├── provider-settings/  # application/ http/ infrastructure/
│   │       │   ├── tool-settings/  # application/ http/ infrastructure/
│   │       │   ├── prompt-rules/   # application/ http/
│   │       │   └── attachments/    # application/ infrastructure/
│   │       ├── plugins/            # Auth guard, rate limiting, error handler
│   │       ├── services/           # Provedores de IA, tools, secrets, imagens geradas
│   │       │   ├── providers/      # Implementações multi-provedor + infra core
│   │       │   ├── tools/          # Registro de ferramentas + ferramentas built-in
│   │       │   └── generated-images/  # Armazenamento de imagens geradas
│   │       └── db/                 # Kysely + SQLite + migrações
│   ├── frontend/
│   │   └── src/
│   │       ├── components/
│   │       │   └── ui/             # Design system (Button, Input, Card, Spinner, Toast, Toggle)
│   │       ├── features/           # Módulos de feature (chat, gallery, generation, settings, sidebar)
│   │       ├── hooks/              # React hooks (use-i18n, use-app-state, use-model-catalog…)
│   │       └── routes/             # Páginas TanStack Router
│   └── shared/
│       └── src/
│           ├── <module>/           # Contratos + schemas por módulo (chat, connectors…)
│           ├── streaming/          # Tipos e schemas de eventos SSE
│           ├── types/              # Tipos de domínio (provider, agent-events, gallery)
│           ├── i18n/               # Dicionários pt-BR / en + tipos
│           └── test-utils/         # Mock factories compartilhadas
├── docs/
│   ├── README.md                   # Hub da documentação
│   ├── architecture/              # Arquitetura e fluxos transversais
│   ├── features/                  # Documentação por área do produto
│   ├── design/                    # Design system flat: tokens, componentes, padrões
│   ├── providers/                 # Guias e notas por provedor
│   ├── reference/                 # API, testes e mapas de arquivos
│   ├── guides/                    # Guias práticos para contribuição
│   ├── operations/                # Deploy e segurança
│   └── pt-br/                     # Traduções curadas em Português
├── package.json                    # Raiz do Bun workspace
└── tsconfig.json                   # Configuração base de TypeScript
```

## Scripts Principais

| Comando                          | Descrição                                                              |
| -------------------------------- | ---------------------------------------------------------------------- |
| `bun install`                    | Instala todas as dependências do workspace                             |
| `bun run dev`                    | Inicia todos os servidores de dev simultaneamente                      |
| `bun run dev --api`              | Inicia apenas o servidor de dev da API                                 |
| `bun run build`                  | Build do frontend para produção                                        |
| `bun run build --binary`         | Gera os binários standalone do host (hub + runtime cargo)              |
| `bun run check`                  | Executa Bun lint/fmt, ciclos de importação e typecheck                 |
| `bun run code-health`            | Verifica código e dependências não utilizados com Knip                 |
| `bun run code-health:production` | Confere as declarações de dependências do código distribuído           |
| `bun run test`                   | Executa as lanes unit e integration                                    |
| `bun run test --unit`            | Executa apenas as suítes unitárias                                     |
| `bun run test:e2e:setup`         | Instala Playwright Chromium para browser smoke                         |
| `bun run test --e2e`             | Executa a suíte end-to-end com Playwright (opt-in)                     |
| `bun run test --coverage`        | Coleta cobertura de testes nos workspaces aplicáveis                   |
| `bun run test:scripts`           | Executa testes de automação em `scripts/`                              |
| `bun run fix`                    | Aplica correções do Bun lint e formato                                 |
| `bun run verify`                 | Sequência local: check, test --coverage, build --all                   |
| `bun run clean`                  | Remove dist, relatórios locais de teste, coverage e artefatos de build |

`verify` executa a sequência local de checks, cobertura e build. Os testes TypeScript do protocolo
omitidos pela cobertura, os gates completos de Rust/protocolo e o smoke hospedado ficam
separados; veja o [checklist de validação](reference/testing.md#checklist-de-verificação).

## Ferramentas de Desenvolvimento

| Ferramenta      | Escopo                                                  | Funcionalidade Principal                             |
| --------------- | ------------------------------------------------------- | ---------------------------------------------------- |
| **Bun lint**    | JavaScript, TypeScript, JSX                             | Lint configurado em `bunfig.toml`                    |
| **Bun fmt**     | Código, JSON, CSS, HTML, Markdown/MDC/MDX, TOML, YAML   | Formatação configurada em `bunfig.toml`              |
| **Scan ciclos** | JavaScript e TypeScript                                 | Ciclos de valores, tipos e imports do próprio módulo |
| **Knip**        | Grafos de entrypoints da raiz e dos workspaces          | Detecção de código e dependências não utilizados     |
| **lefthook**    | Git hooks (pre-commit)                                  | Gerenciador de hooks Git para validação em commit    |
| **jscpd**       | Todos os arquivos fonte                                 | Detecção de código duplicado                         |
| **bun:test**    | Testes unitários e de integração de todos os workspaces | Executor nativo rápido com cobertura LCOV            |
| **Playwright**  | Testes end-to-end no Chromium                           | Automação de navegador para fluxos de auth           |

O CLI Bun usa a versão fixada pelo repositório. As demais ferramentas continuam como devDependencies; nenhuma instalação global é necessária.

## Validação Local

### Git Hooks

Um hook [lefthook](https://github.com/evilmartians/lefthook) de pre-commit é instalado automaticamente via `bun install` (através do script `prepare`). Ele executa lint e formatação em sequência a cada `git commit`:

| Hook             | Gatilho      | Arquivos alvo                    | Comando                                                 |
| ---------------- | ------------ | -------------------------------- | ------------------------------------------------------- |
| `bun-lint`       | `pre-commit` | JavaScript e TypeScript          | `bun lint --staged --fix --no-script --no-warn-ignored` |
| `bun-fmt`        | `pre-commit` | Código e documentação suportados | `bun fmt --staged`                                      |
| `check-affected` | `pre-commit` | Todos os arquivos staged         | `bun run check --staged --skip-format`                  |

Arquivos formatados são re-adicionados ao stage automaticamente. Todos os hooks devem ser bem-sucedidos para o commit prosseguir.

### Verificações Manuais

- `bun run check` — verifica todos os workspaces e as políticas da raiz; `bun run check --help` e [`scripts/check.ts`](../../scripts/check.ts) definem o contrato completo das lanes.
- `bun run check --staged` — apenas os workspaces afetados pelos arquivos staged (usado pelo hook pre-commit).
- `bun run check --changed` — apenas os workspaces modificados em relação a `origin/main`.
- `bun run fix --staged` — correção automática apenas nos workspaces afetados.

## Arquitetura

| Camada       | Tecnologias                                                                     |
| ------------ | ------------------------------------------------------------------------------- |
| **Frontend** | React 19, Tailwind CSS v4, TanStack Router/Query, bundle via `Bun.build()`      |
| **API**      | Elysia, Better Auth, rate limiting nativo, arquitetura modular inspirada em DDD |
| **Banco**    | SQLite via Kysely (query builder type-safe)                                     |
| **IA**       | Multi-provedor (Gemini, OpenAI, Anthropic, DeepSeek, OpenAI-compatible)         |
| **Runtime**  | Bun — sem dependência de Node.js                                                |
| **i18n**     | Dicionário TypeScript puro em `@mangostudio/shared/i18n`                        |

## Configuração do Editor

O Zed usa Bun fmt pela interface de formatador externo. O VS Code oferece as tarefas `lint` e `format`; a formatação automática está desativada porque Bun não fornece um language server de editor. Um hook `PreToolUse` do Claude Code (`.claude/hooks/protect-generated.mjs`) bloqueia edições manuais em arquivos gerados, como `CHANGELOG.md`, lockfiles e `routeTree.gen.ts`, e indica o comando que os regenera.

## Qualidade de Código

### Lint e formatação

`bun lint` e `bun fmt` são as ferramentas padrão do repositório. Regras, sobrescritas e exclusões
de arquivos ficam em [`bunfig.toml`](../../bunfig.toml). Consulte o [guia de ferramentas Bun](../reference/bun-tooling.md)
para conhecer a cobertura e os detalhes da migração. Editores usam Bun fmt quando a interface de
formatador externo permite; o VS Code oferece as tarefas `lint` e `format`, pois Bun não fornece
um language server de editor. Os hooks de agentes executam lint e formatação em JavaScript e
TypeScript e formatam arquivos de dados e documentação suportados. Dockerfiles ficam excluídos.

### Ciclos de dependência

`bun run check` executa uma análise dedicada do grafo JavaScript e TypeScript para ciclos de
imports de valores, tipos e do próprio módulo. Ela inclui arquivos gerados e ignorados pelo Git,
excluindo dependências e caches do repositório. A análise permanece separada de `bun lint` porque
a regra `import/no-cycle` do Bun ignora imports somente de tipos.

### Detecção de Código Duplicado

Verificada via `jscpd` durante CI (qa-gate). A configuração é definida diretamente em `scripts/qa-gate/collect/duplication.ts`.

## Design System

O frontend usa um design system próprio em `apps/frontend/src/components/ui/`:

- **`Button`** — variantes `primary`, `secondary`, `subtle`, `subtle-danger`, `danger`; prop `loading`
- **`Input`** — label, mensagem de erro, spread de `InputHTMLAttributes`
- **`Card`** — superfície plana com borda fina
- **`Spinner`** — indicador de carregamento com tamanhos `sm`, `md`, `lg`
- **`Toast`** — notificações não-bloqueantes via hook `useToast()`
- **`Toggle`** — interruptor com foco em acessibilidade

## Internacionalização (i18n)

Strings de UI centralizadas em `@mangostudio/shared/i18n`. Suporte a en (padrão) e pt-BR, com detecção automática via `navigator.language`.

```tsx
import { useI18n } from '@/hooks/use-i18n';

function MyComponent() {
  const { t } = useI18n();
  return <h1>{t.auth.loginTitle}</h1>;
}
```

O tipo `Messages` é inferido diretamente do dicionário `pt-BR.ts` (`as const`). Adicionar uma chave sem tradução em inglês (`en.ts`, ou `en-<nome>.ts` para as chaves próprias de uma feature) gera erro de compilação.

## Documentação

- [`../README.md`](../README.md) — índice de toda a documentação e [lista completa de fallbacks em inglês](../README.md#portuguese-coverage-and-english-fallbacks)
- [`./guides/contributor-quickstart.md`](./guides/contributor-quickstart.md) — onboarding rápido para contribuidores
- [`./architecture/continuation.md`](./architecture/continuation.md) — arquitetura de continuação
- [`./design/README.md`](./design/README.md) — design system flat: princípios, índice e testes que o fazem valer
- [`./providers/development.md`](./providers/development.md) — guia de integração de provedores
- [`./reference/cli.md`](./reference/cli.md) — referência da CLI e canais de instalação
- [`./reference/ci.md`](./reference/ci.md) — gates agregados e checks obrigatórios
- [`./reference/releasing.md`](./reference/releasing.md) — runbook de release e canais de distribuição
- [`./reference/runtime-metrics.md`](./reference/runtime-metrics.md) — tamanho, perfil de build e volume de código do runtime Rust
- [`./reference/testing.md`](./reference/testing.md) — estratégia e guia de testes
- [`./reference/agent-playbooks.md`](./reference/agent-playbooks.md) — mapas de arquivos por feature
- [`./reference/labels.md`](./reference/labels.md) — taxonomia de labels de classificação
- [`./operations/deployment.md`](./operations/deployment.md) — deploy e builds standalone
- [`./operations/backup.md`](./operations/backup.md) — backup dos dados do usuário
- [`./operations/security.md`](./operations/security.md) — política e modelo de segurança
- [`./CONTRIBUTING.md`](./CONTRIBUTING.md) — diretrizes de contribuição em Português

## Cobertura em Português e fallbacks

As páginas de `docs/` têm uma versão em português no mesmo caminho dentro de `pt-br/`, exceto as da
[lista das páginas disponíveis apenas em inglês](../README.md#portuguese-coverage-and-english-fallbacks).
As pastas seguem a organização em inglês onde há traduções. Ao editar uma
página que já tem tradução, atualize as duas versões na mesma tarefa.

- [Library e tarefas por chat](reference/agent-playbooks.md#library-e-tarefas-por-chat) — mapas em inglês.
- [Ambientes](features/environments.md) e [agentes externos](../architecture/external-agents.md) (inglês).
- [MCP](../reference/mcp.md) (inglês) e [terminal](features/terminal.md).
- [Build do frontend](../architecture/frontend-build.md) e [Mango Protocol](../protocol/README.md) (inglês).
- [CI](reference/ci.md), [gates](../reference/ci-gates.md) (inglês) e
  [automação de segurança](../../.github/CONTRIBUTING.md#security-automation) (inglês).

## Notas de Build Standalone

`bun run build:binary` compila o hub com AOT nativo do Bun e remoção de recursos não usados do runtime, embarca o frontend e coloca o `mangostudio-runtime` construído com cargo ao lado em `.mango/out/<platform>/`. O alvo padrão corresponde ao SO, arquitetura e libc do Bun em execução; um `--platform` diferente falha antes do trabalho de frontend ou runtime. Para compilação cruzada, selecione explicitamente `--compiler bytecode` e forneça runtimes Rust pré-construídos com `--runtime-dir <dir>` (veja [releasing](reference/releasing.md#como-o-binário-do-runtime-é-construído)).

- O banco de dados é persistido em `~/.mango/database.sqlite` por padrão.
- Os assets do frontend são embarcados no executável em tempo de compilação.

## Licença

Este projeto está licenciado sob a [Licença MIT](../../LICENSE).

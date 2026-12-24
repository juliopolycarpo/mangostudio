# Estratégia De Testes

Este monorepo usa uma arquitetura de testes orientada a workspaces em `apps/*/tests`. O código de produção permanece em `src/`, e os testes são agrupados por intenção como `unit` ou `integration`.

## Estrutura De Diretórios

```text
apps/
  api/
    tests/
      unit/
      integration/
      support/
        harness/   # create-api-test-app.ts
        mocks/     # colaboradores fake

  frontend/
    tests/
      unit/
      integration/
      support/
        setup/     # dom-setup.ts + bun.setup.ts (preloads do bunfig)
        harness/   # render.tsx, render-with-router.tsx, timers.ts
        mocks/     # create-fetch-scenario.ts (apenas testes de hooks em happy-dom)

  shared/
    tests/
      unit/
```

`support/` é reservado para helpers que removem duplicação real dentro de um workspace. Só crie subpastas que sejam usadas imediatamente.

## Taxonomia De Testes

- `unit`: isola um hook, componente, serviço, módulo de rota ou utilitário.
- `integration`: cobre um fluxo que atravessa fronteiras de módulos dentro do mesmo workspace.
- `browser-smoke`: suíte mínima em Playwright Chromium cobrindo o fluxo end-to-end de auth.

## Runners Por Workspace

| Workspace       | Runner     | Ambiente                                          |
| --------------- | ---------- | ------------------------------------------------- |
| `apps/api`      | `bun test` | Bun native                                        |
| `apps/frontend` | `bun test` | Bun native para lógica pura, happy-dom para React |
| `apps/shared`   | `bun:test` | Bun native                                        |

## Scripts Da Raiz

```bash
bun run check               # format + lint + typecheck em todos os workspaces
bun run code-health         # relatório do Knip sobre código e dependências não utilizados
bun run code-health:production  # declarações de dependências do código distribuído
bun run test                # unit + integration (e2e é opt-in)
bun run test --unit         # suítes unit da API, shared e frontend
bun run test --integration  # suítes de integração da API e frontend
bun run test:e2e:setup     # instala Playwright Chromium + dependências do SO
bun run test --e2e          # auth smoke suite em Playwright Chromium (opt-in)
bun run test --coverage     # coleta de cobertura nos workspaces aplicáveis
bun run test --all          # todas as lanes, incluindo e2e
bun run test --changed      # só os testes afetados desde merge-base HEAD origin/main
bun run test --changed --base <ref>  # ... desde merge-base HEAD <ref>
bun run verify              # sequência local: check → test --coverage → build --all
```

`--changed` é um loop local rápido, não um gate. Ele compara o merge-base com a
working tree (arquivos commitados, staged, unstaged e untracked) e passa
`bun test --changed=<merge-base>` para cada lane, que mantém só os arquivos de
teste cujo grafo de imports alcança um arquivo alterado. A varredura do Bun
para no symlink de workspace — no 1.4.2 uma edição em `apps/shared` não
seleciona nenhum teste da api ou do frontend — e nunca vê um arquivo que é lido
em vez de importado. Por isso uma lane roda inteira quando mudou um workspace
que ela importa pelo nome do pacote (`CHANGED_LANE_DEPENDENCIES` em
`scripts/lib/test.ts`, fixado contra os manifests), quando mudou um arquivo
dela que não é módulo, ou, na lane da raiz, quando mudou qualquer arquivo que
não é módulo. A lane do protocolo só roda quando a superfície do protocolo
mudou. O runner imprime o modo e o motivo de cada lane antes de começar. Ele
recusa `--coverage`, porque os pisos precisam da suíte inteira; `--e2e` continua
rodando inteiro. Um teste que lê código como texto em vez de importá-lo é
invisível para o `--changed`, então o CI continua rodando tudo.

### Taxonomia de lanes

| Lane        | Nome da task       | Workspaces            | Runner              | Cache Turbo |
| ----------- | ------------------ | --------------------- | ------------------- | ----------- |
| unit        | `test:unit`        | api, frontend, shared | bun test            | sim         |
| integration | `test:integration` | api, frontend         | bun test            | não         |
| coverage    | `test:coverage`    | api, frontend, shared | bun test            | não         |
| e2e         | —                  | root (browser-smoke)  | Playwright Chromium | —           |
| scripts     | `//#test:scripts`  | root                  | bun test            | sim         |

### Workers das lanes

`scripts/run-test-workers.ts` executa as lanes largas do `bun run test`:

- **Unit da API e scripts da raiz** são um único `bun test --parallel=N --isolate=modules`. O
  Bun distribui os arquivos, indica o arquivo de um worker que morre e escreve o relatório
  JUnit. O runner cuida do que o Bun não faz: reprova um arquivo sem nenhum caso de teste,
  define a largura, encerra toda a árvore de processos em uma interrupção e descarta um
  arquivo de timings cortado, com o qual o Bun se recusa a iniciar.
- **Integration da API** continua dividida em processos separados, por pesos versionados em
  `scripts/lib/test-lane-weights.ts`. Os arquivos dela compartilham o grafo de módulos, então
  os vizinhos de um arquivo precisam ser função do commit. Isolar os módulos custa 58% mais CPU
  e de 5 a 18 s a mais por execução.

A largura padrão é seis (quatro na integration), limitada à metade dos núcleos. No Windows é um,
e dois nos scripts da raiz. `MANGO_TEST_WORKERS=<1-8>` substitui o padrão. O relatório vai para
`.mango/artifacts/test-workers/<lane>.xml`, longe da evidência de cobertura. As medições estão no
[guia em inglês](../../reference/testing.md#api-unit-workers).

## Browser Smoke

Suíte Playwright Chromium em `tests/browser-smoke/`. Cobre o fluxo completo de auth contra uma stack real em `:3001` — um único servidor entregando a API e o frontend.

```bash
bun run test:e2e:setup
bun run test --e2e
```

`bun run test:e2e:production` compila o frontend de produção (incluindo React Compiler) e
executa o pré-requisito de terminal mais `grid-late-card-state.spec.ts` e
`motion-presets.spec.ts`. `playwright.production.config.ts` reutiliza o home temporário,
autenticação compartilhada, ordem do terminal e políticas do config padrão. O hub
estático inicia com `bun apps/api/src/index.ts serve` na raiz do repositório para localizar
o bundle compilado. As duas fases usam o supervisor de comandos mantido: uma falha no build
impede o Playwright, e o cancelamento aguarda a limpeza da árvore de processos sob sua posse.
Build e Playwright compartilham o passo de smoke de dez minutos em CI.
A cobertura é restrita a essas regressões de renderização; o comando padrão continua usando
a stack de desenvolvimento.

O workflow hospedado executa legs independentes de desenvolvimento e produção, com
`fail-fast: false`. Uma falha em qualquer leg reprova o agregado de browser e os dois gates
de CI. Produção usa os artefatos `playwright-results-production` e
`playwright-report-production`; desenvolvimento mantém os nomes existentes. As duas legs usam a mesma imagem
do Playwright e o artefato do runtime Local da execução atual.

Rode `bun run test:e2e:setup` uma vez em uma máquina nova ou quando o Playwright avisar que o binário do Chromium está ausente. O script encapsula `bunx playwright install --with-deps chromium`, então instala apenas o navegador usado por esta suíte e evita comandos `npx`.

Em CI, as duas suítes rodam em uma imagem do Playwright fixada por digest no Ubuntu 26.04
x64. A imagem fornece o Chromium e suas dependências de sistema. Ao mudar a versão do
Playwright no `bun.lock`, atualize a tag e o digest em `.github/workflows/browser-smoke.yml`.

`playwright.config.ts` na raiz do repositório inicia o servidor via `webServer` antes de rodar os testes. Em CI, força `workers: 1` e faz upload de traces e screenshots em caso de falha.

A suíte é hermética. O `playwright.config.ts` cria um diretório novo `<tmpdir>/mangostudio-smoke-<aleatório>` por execução e inicia o hub com `HOME` (e `USERPROFILE`) apontando para ele; assim o banco, uploads, checkpoints, `run/`, `logs/` e o `config.toml` e `.env` que o hub lê ficam em `<tmpdir>/mangostudio-smoke-<aleatório>/.mango` — nada é lido nem escrito no seu `~/.mango` real. `MANGO_HOME` sozinho não resolveria, porque move apenas o home do runtime. As variáveis de armazenamento do hub (`DATABASE_PATH`, `UPLOADS_DIR`, `MANGO_HOME` e as demais) também são fixadas no home temporário, então uma delas exportada no seu shell não redireciona a suíte de volta aos dados reais, e os tokens de conectores vão para um secret store em arquivo dentro dele, não para o keychain do SO. O hub define explicitamente `127.0.0.1` (`API_HOST`) e `ALLOW_SIGN_UP=true` (várias specs criam uma conta própria) para a suíte sempre usar loopback IPv4, independentemente de arquivos de configuração e do padrão normal `localhost`. `CARGO_HOME` e `RUSTUP_HOME` mantêm os valores reais para que o `cargo build` do servidor de dev ainda encontre seu toolchain. O diretório é removido quando a execução termina.

A suíte nunca se conecta a um hub que já está rodando, porque o home desse hub é aquele com que ele foi iniciado. Um hub de dev em `:3001` faz a execução falhar com "already used"; pare-o antes. O servidor web também recebe `SIGTERM` ao encerrar, então a cadeia `bun run dev` → `bun ./scripts/dev.ts` → `bun run dev` → `bun run --watch` não deixa um hub escutando em `:3001` depois. O runner de dev encerra essa cadeia inteira com `SIGTERM` ou `SIGINT`. `scripts/tests/browser-smoke-hermetic.unit.test.ts` falha, citando o caminho resolvido e o formato esperado `<tmpdir>/mangostudio-smoke-<aleatório>`, se o config algum dia resolver o home do hub para outro lugar. Para inspecionar os dados de uma execução, exporte `MANGO_SMOKE_HOME=<tmpdir>/mangostudio-smoke-<nome>` antes de rodar: esse diretório é usado como está e não é apagado.

O projeto `terminal` roda `terminal.spec.ts` antes de qualquer outro spec. Um terminal Local precisa da atestação de host de usuário único, e o hub a retira pelo resto do processo quando uma segunda conta se conecta (`auth-flow.spec.ts`, `two-tab-rename.spec.ts` e todo chamador de `newSignedInContext` cadastram uma). A ordem vem de `teardown: 'chromium'` no projeto `terminal`, não de `dependencies: ['terminal']` no `chromium`: o Playwright pula um projeto cuja dependência falhou, então uma falha intermitente do terminal reportava todos os outros specs como pulados, enquanto um projeto de teardown roda depois do projeto de setup, tenha ele passado ou falhado. Agora um spec de terminal que falha falha sozinho. Selecionar `terminal.spec.ts` (ou `--project=terminal`) também enfileira o `chromium`, porque o teardown acompanha o projeto de setup; acrescente `--no-deps` para rodar só o spec de terminal. `scripts/tests/browser-smoke-hermetic.unit.test.ts` fixa esse formato e confere que todo spec que cadastra uma conta cai no projeto que roda depois do `terminal`.

Os helpers compartilhados ficam em `tests/browser-smoke/support/`. Um spec que depende das configurações da conta, ou que não pode compartilhar seus chats, abre páginas a partir de `newSignedInContext(browser, label, run)` (`own-account.ts`), e `createBoundChat(page, title, { workdir, text })` (`chats.ts`) cria um chat com diretório de trabalho, então o seletor de pasta não abre.

O servidor web é `bun run dev --api`, que executa `cargo build -p mangostudio-runtime --locked` antes de o hub iniciar, porque o hub inicia o Local como esse binário. O CI baixa o binário compilado uma vez por run, e `MANGOSTUDIO_RUNTIME_BINARY` faz o `bun run dev` pular o próprio build (veja [Binário do runtime no CI](#binário-do-runtime-no-ci)).

Cenários em `tests/browser-smoke/auth-flow.spec.ts`:

1. A página `/login` renderiza
2. A página `/signup` renderiza
3. Signup com email aleatório único → entra na área autenticada
4. Logout → redireciona para login
5. Login novamente com as mesmas credenciais → retorna à área autenticada

| Lane            | Runner                  | Ambiente             |
| --------------- | ----------------------- | -------------------- |
| `browser-smoke` | `playwright` (Chromium) | browser real + stack |

## Binary Smoke

`scripts/test-build.ts` compila o binário standalone para uma plataforma alvo, valida o
layout do pacote e sobe o binário em runners de CI compatíveis para exercitar rotas HTTP
centrais, a recusa da descontinuação do Cursor e a validação do conector ChatGPT.

```bash
PLATFORM=linux-x64 bun run scripts/test-build.ts
```

Em hosts Windows, use `PLATFORM=windows-x64`. O workflow de CI `Smoke — Binary` executa
esse script nas seis plataformas nativas.

A etapa de runtime cria um usuário descartável, envia um conector Cursor com chave fake e
garante que o binário o recusa com `410` — o Cursor é um provider descontinuado, e a recusa
precisa valer no executável distribuído, não apenas onde um seletor escondeu a opção. A
resposta e o stderr do servidor continuam sendo verificados contra falhas de resolução de
módulo como `Cannot find module` ou `./642.js`. Ele também conclui um login OAuth loopback
do ChatGPT contra o servidor fake de auth/backend e valida o conector e o catálogo de
modelos. O smoke permanece hermético ao apontar `MANGO_CHATGPT_AUTH_BASE_URL` /
`MANGO_CHATGPT_BASE_URL` para o servidor fake do ChatGPT. Os tokens fake do ChatGPT usam
`MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR` dentro do home temporário do smoke, então o
binário nunca grava esses tokens no OS secret store do usuário. Nenhuma chamada real é feita
às APIs do Cursor ou ChatGPT.

A última etapa executa o `mangostudio stop` compilado contra o hub que o smoke iniciou, no mesmo
`MANGO_HOME`. Ela falha a menos que `stop` saia com 0 sem aviso de kill forçado (no Windows,
`stop` pede ao hub que se encerre e recorre a `TerminateProcess` com um aviso impresso; o
fallback também sai com 0), o processo do hub saia com 0 em até 10 s, `server.json` tenha
sumido e uma conexão à porta do smoke seja recusada. Se a etapa falhar, a limpeza do próprio
smoke ainda encerra o hub que ele iniciou, e nada além dele.

O smoke do ChatGPT precisa da porta de callback `1455`. Quando a porta já está ocupada, o
script imprime uma mensagem de skip para essa etapa e mantém o restante do smoke binário
ativo.

| Lane           | Runner          | Ambiente                            |
| -------------- | --------------- | ----------------------------------- |
| `smoke-binary` | `test-build.ts` | binário compilado no OS/arch nativo |

## Scripts Por Workspace

### API

```bash
bun run --filter @mangostudio/api test:unit
bun run --filter @mangostudio/api test:integration
```

> **O Local precisa do binário do runtime.** O hub inicia o Local como o
> `mangostudio-runtime` em Rust, então todo teste da API que alcança o Local o inicia.
> Compile-o antes com `cargo build -p mangostudio-runtime` ou aponte
> `MANGOSTUDIO_RUNTIME_BINARY` para um binário; sem nenhum dos dois, esses testes falham
> com `RuntimeBinaryNotFoundError` e o comando de build — não há fallback para
> TypeScript. `tests/integration/services/local-rust-runtime.integration.test.ts`
> qualifica o próprio Local pelo conector real: o slot `host`, a atestação de dono
> único, a revogação de terminais, o encerramento do processo filho ao desconectar e um
> home escrito pelo runtime TypeScript. Nenhum teste da API importa o runtime TypeScript
> nem o inicia pelo caminho; `runtime-module-allow-list.test.ts` falha a lane se algum o
> fizer.
>
> **O Local é um processo filho.** `createLocalRuntimeConnector` inicia o binário
> `mangostudio-runtime` a cada conexão, então uma suíte que conecta o Local por teste
> inicia e faz o handshake de um runtime por teste. Conecte uma vez por arquivo
> (`tests/support/fixtures/local-runtime-user.ts`); as suítes de checkpoint são o exemplo.
> Fechar a conexão aguarda o processo filho encerrar.

> **A lane unit com cache usa o conteúdo do binário na chave.** `test:unit` é uma task do
> Turbo com cache. O Turbo calcula o hash do _caminho_ que `MANGOSTUDIO_RUNTIME_BINARY`
> informa (a task permite `MANGOSTUDIO_*`), nunca do arquivo, e um build padrão em
> `target/debug` nem entra na chave; por isso um runtime recompilado ou substituído
> reaproveitava o resultado gravado com o binário antigo. O `bun run test` agora calcula
> uma vez, antes de o Turbo iniciar, o SHA-256 do binário que os testes iniciam e o exporta
> como `MANGOSTUDIO_RUNTIME_BINARY_SHA256`: substituir os bytes é um cache miss, um binário
> inalterado é um hit, e nem o caminho nem o mtime contam. O binário é o que
> `MANGOSTUDIO_RUNTIME_BINARY` informa (caminho relativo a partir de `apps/api`, onde os
> testes rodam) ou, sem ele, o mais recente entre `target/debug` e `target/release` em
> `CARGO_TARGET_DIR`, com `debug` vencendo o empate — a mesma resolução de
> `resolveRustRuntimeBinary` e do hub, fixada por
> `scripts/tests/runtime-binary-digest.unit.test.ts`. Sem binário, a variável é omitida e
> os testes são ignorados ou falham com a própria mensagem. O hub nunca lê a variável, então
> `apps/api/src/lib/config.ts` não muda. A lista permitida é compartilhada por toda task
> `test:unit` da mesma execução do Turbo, então um novo build do runtime também reexecuta os
> testes unitários do frontend e do shared. O `bun run test` é a entrada suportada: um
> `turbo run test:unit` direto pula o `scripts/test.ts` e não recebe o digest, sem ficar
> pior do que antes.

#### Home descartável

As lanes unit e integration da API rodam em um home descartável. O código sob teste deriva
`~/.mango`, `~/.claude`, `~/.ssh` e seus perfis de shell de `homedir()`, e o Bun respeita
`HOME` apenas quando um processo **inicia** — uma atribuição em runtime a `process.env.HOME`
é ignorada, então um preload ou um teste não consegue redirecioná-lo. Por isso os scripts
`test:unit`, `test:integration` e `test:coverage:*` de `apps/api` iniciam o `bun test` por
`scripts/with-test-home.ts`, que cria um `<tmpdir>/mangostudio-test-home-<aleatório>` novo,
inicia os testes com `HOME` (e `USERPROFILE`) apontando para ele e o remove quando a execução
termina. `test:unit` e `test:integration` chegam ao launcher pelo runner de workers
(`scripts/run-test-workers.ts`): a lane unit tem um home só, e cada worker da integration tem
o seu. Isso cobre
`bun run test`, os shards de CI atrás do watchdog, o
orquestrador de cobertura e um `bun run test:unit` direto em `apps/api`; o workflow noturno de
ordem aleatória encapsula o seu `bun test` da mesma forma. Os outros pontos de entrada de CI que
iniciam testes da API fazem o mesmo: a qualificação com o binário real
(`scripts/ci/rust-lanes.ts qualify`) e o smoke de container
(`scripts/release/smoke-container-pairing.sh`, que prepara a imagem com o ambiente real e inicia
só a suíte sob o launcher com `--keep-build-version`, para que o runtime de release montado
continue igual ao `VERSION` do hub; a suíte recebe de volta os `XDG_DATA_HOME`, `XDG_CONFIG_HOME`,
`XDG_RUNTIME_DIR` e `DOCKER_CONFIG` reais, para que um engine rootless ache seu armazenamento e
sessão).
`scripts/tests/api-lanes-hermetic.unit.test.ts` falha se um novo workflow ou script de CI iniciar
esses testes sem o launcher.

O que o launcher define, além do home:

- `CARGO_HOME`, `RUSTUP_HOME`, `BUN_INSTALL` e `BUN_INSTALL_CACHE_DIR` mantêm seus valores
  reais (um valor exportado vence), então mover o home não esconde o toolchain nem faz o Bun
  baixar o cache de novo. `MANGOSTUDIO_RUNTIME_BINARY` e toda outra variável herdada passam
  intactas.
- `GIT_CONFIG_GLOBAL` nomeia uma configuração global do Git que o launcher escreve dentro do
  home. Ela contém apenas `gc.auto=0`, `maintenance.auto=false` e `core.fsmonitor=false`, então o
  Git nunca deixa um processo destacado segurando um repositório de fixture depois de uma
  requisição, e a política de assinatura, a identidade e o `core.hooksPath` de quem desenvolve
  nunca chegam aos repositórios de fixture que os testes montam. O launcher mantém a configuração
  de sistema ligada (sem `GIT_CONFIG_NOSYSTEM`): o Git do runtime não recebe essa variável, e os
  testes de paridade precisam que o Git iniciado pelo teste e o iniciado pelo runtime leiam a
  mesma configuração. Uma fixture que monta o próprio `env` para o
  `git` deve repassá-la (`tests/support/git-fixture-env.ts`); do contrário o Git volta ao
  `~/.gitconfig` real. `initFixtureRepository` e `runFixtureGit` (`tests/support/git-repository.ts`)
  já fazem isso e também fixam no repositório a identidade, a assinatura, os hooks e o fim de
  linha, para o Git que as rotas executam.
- `MANGOSTUDIO_REAL_HOME` carrega o home original do launcher. O preload da API aborta a lane
  com os valores recebido e esperado quando `homedir()` ainda é igual a ele, que é como um
  launcher cujo `HOME` não teve efeito é pego antes do primeiro teste. Uma execução sem a
  variável é um `bun test` direto e também é abortada, a menos que o home tenha o formato de
  home de teste.

Um `bun test` direto em `apps/api` ignora o launcher, e o preload o recusa: `os.homedir()` ignora
um `process.env.HOME` alterado em tempo de execução, então o preload não consegue redirecionar o
home e aborta com o home recebido e o launcher a usar, em vez de escrever no seu `~/.mango` real.
Ele aceita uma execução com `MANGOSTUDIO_REAL_HOME` definido (o launcher) ou cujo `homedir()` já
seja um diretório `mangostudio-test-home-*`; um `MANGO_HOME` exportado dentro do `~/.mango` real
também é recusado. Não há opção para desativar a recusa. Use os scripts do pacote a partir da raiz: `bun run --filter @mangostudio/api test:unit` ou
`bun run --filter @mangostudio/api test:integration`. Eles também entram no workspace da API,
onde `bunfig.toml` fornece o preload. Para selecionar um arquivo, preserve os dois limites:

```bash
(cd apps/api && bun ../../scripts/with-test-home.ts bun test --timeout 15000 tests/unit/services/preload-smoke.test.ts)
```

`scripts/tests/api-lanes-hermetic.unit.test.ts` falha, nomeando o `homedir()`
resolvido e o formato esperado `<tmpdir>/mangostudio-test-home-<aleatório>`, se um script de
lane da API deixar de passar por ele. O launcher reutiliza a criação, verificação de formato
e remoção protegidas de `scripts/lib/temp-home.ts`, sobre as quais o home do browser-smoke é
construído: ele só remove um filho direto do diretório temporário do SO com o nome esperado e
recusa segmentos `..`. Uma execução encerrada com `SIGKILL` não consegue limpar e deixa o
diretório no diretório temporário do SO.

As lanes de frontend, shared, protocol e scripts da raiz foram verificadas com um spy de
`node:fs` e não leem nem escrevem o home real (apenas percursos `lstat` dos ancestrais do
próprio home nos testes de contenção de caminho), então não precisam do launcher. As lanes de
frontend, shared e protocol rodam sem ele, assim como `test:scripts`, o comando dos scripts da
raiz na cobertura e no CI. Só a execução comum dos scripts da raiz (`test:scripts:workers`) passa
por ele, pelo runner de workers.

O suporte da API vive em `apps/api/tests/support/`:

- `harness/create-api-test-app.ts` — envolve plugins de rota em uma app Elysia mínima para testes via `app.handle()`
- `harness/json-request.ts` — `jsonRequest(path, method, body?, headers?)` monta a requisição para `app.handle()`
- `providers/fake-agent-provider.ts` — `FakeAgentProvider` executa turnos de agente roteirizados, e
  `useProviderOverride()` registra um fake para um teste e devolve o provider real
- `remove-fixture-dir.ts` — `useFixtureDirs(role)` cria diretórios temporários e os remove depois
  de cada teste, ou do arquivo com `'all'`; chame-o abaixo do hook que encerra os processos filhos
- `mocks/` — colaboradores fake, como secret stores

### Frontend

```bash
bun run --filter @mangostudio/frontend test:unit
bun run --filter @mangostudio/frontend test:integration
bun run --filter @mangostudio/frontend test:coverage
```

O suporte do frontend vive em `apps/frontend/tests/support/`:

- `setup/dom-setup.ts` + `setup/bun.setup.ts` — URL da janela do happy-dom e bootstrap de runtime (preloads do bunfig, nessa ordem)
- `harness/render.tsx` — superfície mínima de render com providers
- `mocks/create-fetch-scenario.ts` — registry de fetch por método/path **apenas para testes de hooks React**
- `fixtures/` — `localEnvironment(overrides)` e `externalAgentDescriptor(overrides)`, entidades completas e válidas em que o teste informa só os campos que importam para ele

### Shared

```bash
bun run --filter @mangostudio/shared test:unit
```

`shared` mantém utilitários de teste de runtime em `src/test-utils/`, mas os testes do workspace vivem em `apps/shared/tests/unit/`.

## Escrevendo Testes

### Integração da API — com validação de schema Typebox

```typescript
import { describe, expect, it } from 'bun:test';
import Type from 'typebox';
import Value from 'typebox/value';
import { settingsRoutes } from '../../../src/routes/settings';
import { createApiTestApp } from '../../support/harness/create-api-test-app';

// O plugin de rota usa .group('/settings', ...) — sem prefixo /api nos testes
const app = createApiTestApp(settingsRoutes);

const ResponseSchema = Type.Object({
  configured: Type.Boolean(),
  status: Type.Union([Type.Literal('idle'), Type.Literal('ready'), Type.Literal('error')]),
  allModels: Type.Array(Type.Any()),
});

describe('settingsRoutes', () => {
  it('validates response shape with Typebox', async () => {
    const response = await app.handle(new Request('http://localhost/settings/models'));
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(Value.Check(ResponseSchema, payload)).toBe(true);
  });
});
```

> **Importante**: plugins de rota usam `.group('/path', ...)` sem o prefixo `/api`. Esse prefixo é adicionado em `app.ts` por `new Elysia({ prefix: '/api' })`. URLs de teste devem usar apenas o group path do plugin.

### Exemplo Unitário Da API

```typescript
import { describe, expect, it } from 'bun:test';
import {
  InvalidGeminiApiKeyError,
  validateGeminiApiKey,
} from '../../../src/services/providers/gemini/secret';

describe('validateGeminiApiKey', () => {
  it('rejects the key when Gemini answers 401', async () => {
    const fakeRejectingFetch = () => Promise.resolve(new Response('{}', { status: 401 }));

    await expect(validateGeminiApiKey('bad-key', fakeRejectingFetch)).rejects.toBeInstanceOf(
      InvalidGeminiApiKeyError
    );
  });
});
```

### Integração No Frontend — testes de hooks React com fetch mock

`create-fetch-scenario.ts` é limitado a **testes de hooks React** em happy-dom. Não use isso para testes de contrato da API.

```tsx
import { render, screen } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const fetchScenario = installFetchScenario();

it('reports a missing key', async () => {
  fetchScenario.respondWithJson('GET', '/api/settings/connectors', {
    body: { connectors: [] },
  });

  render(<SettingsPage {...props} />);
  await screen.findByText('Not Configured');
});
```

`installFetchScenario()` instala o cenário antes de cada teste do escopo que o chama e o restaura depois, o que também descarta as respostas do teste. Registre as respostas no teste ou em um `beforeEach`, nunca no nível do módulo. Use `createFetchScenario()` diretamente só quando um teste precisa do `fetch` intacto até um dado momento.

## Regras De Suporte

- Não adicione subpastas `support` vazias por simetria.
- Mantenha helpers locais ao arquivo de teste, a menos que removam duplicação real entre múltiplos arquivos.
- Prefira um harness explícito em vez de múltiplas camadas de abstração.
- Mantenha mocks focados em seams reais de request ou dependência.
- Para validação de contratos da API, use `Value.Check` com schema TypeBox inline.

## Testes De Módulo (API)

Módulos de domínio da API colocam testes no diretório de workspace `tests/`:

```
apps/api/tests/
  unit/modules/<module-name>/         # testes unitários para serviços de aplicação
  integration/modules/<module-name>/  # testes de integração usando createApiTestApp
```

Testes de integração de módulo usam `createApiTestApp` com o plugin HTTP do módulo. URLs de teste devem usar o group path do plugin, sem o prefixo `/api`.

## Matriz De Testes De Continuação / Provedores

Consulte `../architecture/continuation.md` e `../providers/development.md` para a arquitetura e o guia de desenvolvimento. A matriz cobre três camadas:

### Motor de decisão (`continuation.test.ts`)

Testes de função pura em `apps/api/tests/unit/services/providers/continuation.test.ts`:

| Teste                          | O que valida                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| Parse/serialização do envelope | Identidade de round-trip, null/undefined/inválido, versão do schema e requisitos de cursor |
| Validação do envelope          | Detecção de mismatch entre provedor, modelo, system prompt e toolset                       |
| `decideContinuation`           | Decisões `continue_with_cursor`, `degrade_to_replay` e `start_replay`                      |
| `decideTurnPersistence`        | Persistência de cursor durável e filtro de `stateless-loop`                                |
| Troca de provedor              | OpenAI→Gemini degrada no primeiro turno e usa cursor Gemini no segundo                     |

### Replay builders (`replay-builder.test.ts`)

Testes em `apps/api/tests/unit/services/providers/replay-builder.test.ts`:

- formato de replay de cada provedor
- conteúdo apenas de texto, apenas tool call ou misto
- histórico vazio e compatibilidade retroativa com texto simples

### Tratamento específico de perda de cursor

Cada teste de stream por provedor deve cobrir:

- primeiro turno sem cursor → replay completo
- continuação por cursor → input mínimo
- perda de cursor sem tool results → retry com replay
- perda de cursor com tool results → abort com `tool_result_cursor_loss`

---

## Cobertura

Os relatórios de cobertura são escritos em `.mango/artifacts/coverage/`, um
diretório por workspace; o LCOV do frontend fica em
`.mango/artifacts/coverage/frontend/lcov.info`:

```bash
bun run --filter @mangostudio/frontend test:coverage
```

**O frontend tem pisos de cobertura total** — lines 81 / functions 76 /
statements 81 / branches 53, medidos em 2026-08-21 sobre a suíte completa e
arredondados para baixo com ~1pt de folga. Os pisos vivem em
`scripts/lib/test-lanes.ts` e são aplicados por
`scripts/qa-gate/enforce-coverage-thresholds.ts`, encadeado dentro do próprio
`test:coverage` — um estouro falha a mesma invocação que o CI observa. O
`coverageThreshold` do `bunfig.toml` não serve para isso: no Bun 1.4.2 ele
ainda é aplicado por _arquivo_ e um estouro não imprime nada
([oven-sh/bun#17028](https://github.com/oven-sh/bun/issues/17028), ainda
aberta). No 1.4.0 ele também ficava silenciosamente inerte com
`coverageReporter = ["lcov"]` sem `"text"`; no 1.4.2 isso não se reproduz.

## Erros Não Tratados Com Contagens Verdes

Uma execução do frontend pode imprimir todos os arquivos e todos os testes como
passed, depois um bloco `# Unhandled error between tests`, e ainda assim sair
com código 1. Isso não é flake. Não rode de novo. O CI já falhou corretamente. As
contagens verdes é que fazem parecer ruído.

O mecanismo é sempre o mesmo. Algo sobrevive ao teste que o iniciou — um
timer, um chunk `lazy()`, um `fetch` sem resposta — e aterrissa depois que o
ambiente dele se foi, atribuído a qualquer arquivo que estivesse rodando. Só
reproduz quando a suíte está carregada o bastante para o callback cair nesse
intervalo, então não aparece num teste local de um arquivo só, e reexecutar o
job no CI é cara ou coroa.

### Onde olhar

A stack no log do job nomeia a biblioteca que vazou. O arquivo "originated in"
é onde a execução estava quando o timer disparou, não onde o timer foi
agendado. Tratar esse caminho como o dono do bug é metade do custo dessa
classe.

### Como achar o dono

Faça log dentro do hook ou módulo suspeito e rode a suíte inteira. O arquivo
que reporta o erro quase nunca é o que agendou o timer.

### A regra

Um componente que agenda um timer limpa esse timer no unmount. Um teste nunca
monta um cliente de terceiro cujo teardown é adiado.

### Instâncias conhecidas

- `4d936696`. `ToastProvider` agendava um `setTimeout` de 4s por toast e nunca
  o limpava. O arquivo originated-in foi
  `tests/unit/components/git-panel.test.tsx`.
- `b96e319a`. `useRealtimeInvalidation` lê a sessão do Better Auth, então
  todo componente que sincroniza qualquer coisa subscrevia o atom de sessão.
  O nanostores derruba um atom 1s depois do último listener sair, e esse
  disposer remove um listener de `window`. 18 arquivos de teste montavam o
  cliente real. O arquivo originated-in foi
  `tests/unit/features/library/backup-list.test.tsx`.

O relatório de QA e o step summary do job Test começam por esses headlines
quando a suíte falhou, e apontam para cá.

## Binário Do Runtime No CI

Toda lane que inicia um hub precisa do binário `mangostudio-runtime` que o Local executa.
`.github/workflows/local-runtime.yml` o compila uma vez por run de CI (um build debug para
Linux, com o cache do cargo) e o envia como `local-runtime-linux-x64`. A action composta
`.github/actions/local-runtime` baixa esse artefato — ou compila o binário ela mesma quando
nenhum artefato é informado —, pede `--version` a ele e exporta `MANGOSTUDIO_RUNTIME_BINARY`
para o resto do job. Um binário ausente ou quebrado falha esse passo pelo nome, em vez de
aparecer como falhas de conexão do Local espalhadas. O artefato também leva o exemplo
`fake_cursor_agent`, compilado em uma invocação própria do cargo e exportado como
`MANGOSTUDIO_FAKE_CURSOR_AGENT`, para que as suítes de qualificação de agentes externos rodem
nos shards comuns em vez de serem puladas.

- `test.yml` recebe o nome do artefato no input obrigatório `runtime_artifact`, e todo
  shard roda a action antes dos testes. A lane do frontend não precisa dele.
- `browser-smoke.yml` recebe o mesmo input; um dispatch manual não tem artefato e compila
  no próprio job.
- `randomized-order-nightly.yml` o compila nas lanes da api.
- `real-binary-qualification` do `cargo-shim.yml` compila o próprio e roda, no macOS e no
  Windows, todo arquivo de teste da api que importa
  `tests/support/rust-runtime-binary.ts`, direta ou indiretamente por outro módulo de suporte,
  exceto o smoke ao vivo opcional listado em `OPT_IN_TESTS`.
  `scripts/lib/rust-lanes.ts` descobre esses arquivos e define os caminhos que tornam a lane
  relevante, então um novo teste com Rust não exige editar o workflow;
  `scripts/tests/rust-lanes.unit.test.ts` falha se algum ficar de fora.
  O Ubuntu roda esses arquivos nos shards comuns do CI com o mesmo runtime debug e
  agente de teste. `scripts/tests/qualification-shards.unit.test.ts` verifica que todo
  arquivo de qualificação descoberto pertence a uma lane de cobertura com shards e que
  cada shard recebe os dois binários de `local-runtime.yml` antes dos testes. Se faltar
  um arquivo ou o handoff do artefato, a verificação falha pelo nome.

## Retenção De Artefatos No CI

O CI usa cinco políticas de retenção. Siga a política correspondente ao adicionar um upload.

| Classe                    | Exemplos                                                                                      | Política                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Reexecução de testes      | `test-timings-baseline-<attempt>`, `test-shard-<n>`, `test-shard-frontend`, `qa-test-metrics` | 30 dias. Jobs reexecutados podem reutilizar esses artefatos.           |
| Handoff entre jobs        | `qa-rust-coverage` (→ qa-metrics), `local-runtime-linux-x64` (build → shards, browser smoke)  | 1 dia — consumido dentro do mesmo run                                  |
| Diagnóstico de falha      | saída bruta de cobertura, traces e relatório HTML do Playwright                               | 7–14 dias, enviados apenas com `if: failure()`                         |
| Assets de release         | binários e pacotes preparados no pipeline de release                                          | 30 dias                                                                |
| Baselines de push na main | envelopes `qa-metrics` de runs verdes de CI na `main`                                         | 90 dias — baselines por SHA exato para relatórios de QA de PRs futuros |

Runs verdes resumem seu resultado no step summary (`$GITHUB_STEP_SUMMARY`) em vez
de enviar artefatos que só existem em caso de sucesso. O workflow de browser-smoke
mantém um input de `workflow_dispatch` (`always_upload_report`) para enviar o
relatório HTML de um run verde quando necessário.

## Checklist De Verificação

Antes de fazer merge, rode:

```bash
bun run check
bun run test
# Sequência local de checks, cobertura e build:
bun run verify
```

`bun run verify` executa `check → test --coverage → build --all` e para na primeira
falha. A fase de cobertura não agenda os testes TypeScript do protocolo; adicione
`bun run protocol:test --ts-only` para cobri-los. A fase unit do `bun run test` comum
inclui essa suíte do protocolo.

Mudanças relevantes ainda exigem os gates completos de Rust e do protocolo:
siga a [validação do workspace Rust](../../reference/testing.md#rust-workspace-tests)
e `bun run protocol:check && bun run protocol:test`. O complemento só de TypeScript
não substitui Rust, combinações de features ou qualificação de interoperabilidade.
Rode browser e binary smoke separadamente com `bun run test --e2e` e
`PLATFORM=linux-x64 bun run scripts/test-build.ts` em runners compatíveis.

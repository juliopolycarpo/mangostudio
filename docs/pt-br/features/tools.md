# Sistema De Tools

O MangoStudio suporta tool calling agnóstico a provedor durante turnos de chat. Modelos podem chamar tools, o sistema as executa e os resultados são devolvidos ao modelo em loop.

## Arquitetura

```
Camada HTTP (tool-settings-routes.ts)
    │
Camada de aplicação (tool-settings-service.ts)
    │── usa ──→ Registry (registry.ts)
    │── usa ──→ Settings Policy (settings-policy.ts)
    │── usa ──→ Repository (tool-settings-repository.ts)
                    │
                DB: user_tool_settings
                    │
Inicialização (app.ts → registerApplicationServices())
    │── chama ──→ registerTools() (register-tools.ts)
    │── chama ──→ register() de cada builtin → Registry (registry.ts)
    │
Camada de tools (types.ts + registry.ts)
    │
Camada do provedor (tool-mapper.ts) ──→ formatos wire específicos
```

## Ciclo De Vida Das Tools

1. **Registro** — `app.ts` chama `registerApplicationServices()`, que chama `registerTools()`. Esse registrador invoca explicitamente a função `register()` exportada por cada módulo builtin, que chama `registerTool()`. Importar um builtin sozinho não o registra.
2. **Resolução de capacidades** — No momento do chat, `resolveAgentRuntime()` carrega os tool settings salvos e chama `resolveToolCandidates()` com as tools registradas, perfil do agente e manifesto do runtime selecionado. Settings efetivos combinam defaults com valores salvos, e `effectiveToolDefinitions()` retorna as `ToolDefinition[]` expostas.
3. **Mapeamento do formato wire** — `tool-mapper.ts` converte `ToolDefinition[]` para o formato específico do provedor, como function tools da OpenAI ou function declarations do Gemini.
4. **Modelo chama a tool** — O provedor faz streaming de eventos `tool_call_started`, `tool_call_arguments_delta` e `tool_call_completed`.
5. **Execução** — `executeTool()` faz lookup da tool, verifica se ela está habilitada para o usuário, aplica merge de settings e executa o executor.
6. **Devolução do resultado** — Tool results são serializados e enviados ao modelo na próxima iteração do loop.
7. **Nova iteração** — Os passos 4–6 se repetem até que o modelo produza uma resposta em texto ou o limite máximo de iterações seja atingido.

### Inspeção De Capacidades E Conexões MCP Lazy

Servidores MCP habilitados também são conectados de forma lazy quando o inspetor de capacidades
do chat é aberto. O inspetor executa a mesma listagem de tools em cache usada no início de um
turno, garantindo que a projeção corresponda exatamente ao que o chat, o modelo e o agente
selecionados enviariam ao provedor. A conexão é compartilhada com o pipeline do turno, portanto a
inspeção também aquece o próximo turno.

Isso significa que abrir o inspetor pode iniciar um servidor stdio habilitado ou abrir uma sessão
MCP remota habilitada, embora a projeção seja lida por um endpoint `GET`. Desabilite o servidor em
**Settings → MCP** quando ele não deve ser iniciado nem acessado. Essa escolha entre paridade e
efeito colateral é intencional; consulte
[#540](https://github.com/juliopolycarpo/mangostudio/issues/540).

## Tipos Centrais

### ToolDefinition

```typescript
interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema; // JSON Schema dos argumentos da tool
}
```

### RegisteredTool

```typescript
interface RegisteredTool {
  definition: ToolDefinition;
  buildDefinition?: (settings: EffectiveToolSettings) => ToolDefinition;
  settings: ToolSettingsMetadata;
  execute: (args: unknown, context: ToolContext) => Promise<unknown>;
}
```

### ToolSettingsMetadata

```typescript
interface ToolSettingsMetadata {
  title: string;
  description: string;
  category: 'system' | 'image' | 'interaction';
  enabledByDefault: boolean;
  canDisable: boolean;
  defaultParameters: Record<string, unknown>;
  parameterDescriptors: ToolParameterDescriptor[];
}
```

O título, a descrição e os textos dos parâmetros aqui ficam em inglês, e as páginas de configurações
só os usam para uma tool da qual não têm texto. O texto que o leitor vê está em `settings.tools` dos
[dicionários](../architecture/i18n.md): `builtin` pelo nome da tool, `parameters` pelo nome do
parâmetro e `parametersOf` para um parâmetro que tem outro sentido em uma tool.
`tool-texts.test.ts` falha quando uma tool ou um parâmetro registrado não tem texto. O modelo lê
`definition`, que continua em inglês.

## Tools Built-in

As seções abaixo são exemplos selecionados, não uma referência exaustiva de schemas. O
[registrador da inicialização](../../../apps/api/src/services/tools/register-tools.ts) define os
registros incluídos; cada [módulo builtin](../../../apps/api/src/services/tools/builtin/) define
seu schema, settings e executor. Uma função de registro pode registrar várias tools, como em
`todo.ts`.

| Família                       | Nomes representativos de tools                                                                       | Finalidade                                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Imagens e horário             | `generate_image`, `get_current_datetime`                                                             | Gerar imagens ou informar o horário atual                               |
| Leitura e busca no filesystem | `read_file`, `list_directory`, `glob`, `grep`                                                        | Inspecionar arquivos e buscar caminhos ou texto                         |
| Alterações no filesystem      | `write_file`, `edit_file`, `replace_range`, `apply_patch`, `create_file`, `delete_file`, `move_file` | Criar, alterar, remover ou mover arquivos                               |
| Shells                        | `bash`, `zsh`, `powershell`                                                                          | Executar comandos em um shell disponível no runtime                     |
| Delegação e skills            | `delegate_to_agent`, `skill`                                                                         | Delegar trabalho delimitado ou carregar instruções de skills instaladas |
| Interação e tarefas           | `ask_user_question`, `todo_write`, `todo_read`                                                       | Apresentar perguntas ou manter a lista de tarefas do chat               |

O registro torna a tool descobrível no registry e nos tool settings; ele não garante que todos
os turnos do modelo possam chamá-la. Allowlists do agente e settings do usuário filtram a
exposição. Tools que usam o runtime também declaram `requiredCapabilities` (como `fsRead`, `fsWrite`
ou `shell`), e o manifesto de capacidades do ambiente selecionado pode retê-las quando essa
máquina nega consentimento. As definições de shell também exigem o interpretador correspondente
no manifesto; shells vêm desabilitados nos settings do usuário. A delegação tem sua própria
verificação de elegibilidade por turno. Consulte a
[resolução de capacidades](../../../apps/api/src/modules/generation/application/resolve-capability-candidates.ts)
e a [disponibilidade de delegação](../../../apps/api/src/modules/generation/application/delegate-tool-availability.ts).

Chats podem vincular um diretório de trabalho no ambiente de runtime selecionado. Tools de
filesystem resolvem argumentos `path` / `cwd` relativos a partir desse diretório, e o system
prompt do agente anuncia esse caminho. `read_file` exige um `path` explícito; `list_directory` e
`grep` usam o diretório vinculado quando `path` é omitido. Sem diretório vinculado, forneça um
caminho absoluto, pois caminhos ausentes ou relativos são rejeitados. `glob` usa o diretório vinculado quando `cwd` é omitido e, sem ele, exige um `cwd`
absoluto. Shells também usam o diretório vinculado quando `cwd` é omitido; sem ele, deixam o
`cwd` para o padrão do runtime selecionado. O diretório de trabalho do host da API não é um
fallback para um ambiente remoto. Com restrição habilitada, a política de contenção de caminhos
se aplica às tools roteadas. Consulte o
[resolvedor de caminhos](../../../apps/api/src/services/tools/builtin/_fs-utils.ts) e o
[resolvedor de cwd do glob](../../../apps/api/src/services/tools/builtin/glob.ts).

**A convenção de caminhos vale nos dois sentidos: um caminho que uma tool
reporta pode ser passado para outra tool e chegar no mesmo arquivo.** Todo
caminho em uma lista de resultados — `grep.matches[].file`, `glob.matches[]` — é
relativo ao diretório de trabalho do chat, e não à raiz da busca que a chamada
nomeou. Dois casos reportam caminho absoluto, porque um relativo seria pior que
verboso: um chat sem diretório de trabalho vinculado, e um match que cai fora do
diretório de trabalho. A setting `absolute` do `glob` continua sendo o opt-out
explícito e mantém o significado de "me dê caminhos absolutos". Ecos de entrada
(`grep.path`, `glob.cwd`) não são resultados e voltam como recebidos ou como
resolvidos.

### `generate_image`

Cria uma ou mais imagens via modelos de geração de imagem durante um turno de chat de texto.

- **Nome da tool:** `generate_image`
- **Categoria:** `image`
- **Parâmetros:** `prompt` (obrigatório), `count` (de 1 até `maxImagesPerCall`), `model`, e `quality` só enquanto `letAiDecideQuality` está ligado
- **Settings:** `timeoutSeconds` (5s–1200s, padrão 600s), `maxImagesPerCall`, `defaultQuality`, `defaultModel`, `letAiDecideQuality`
- **Execução:** Planeja imagens com `createGenerateImageToolPlan()`, produz resultados por imagem via streaming e resume tudo em um único resultado. As imagens são feitas uma após a outra, e `timeoutSeconds` vale para a chamada inteira: o padrão reserva 150 segundos para cada uma das quatro imagens que uma chamada pode fazer por padrão. Aumente o valor junto com `maxImagesPerCall`. A chamada de um subagente também termina no timeout do subagente. Quando só parte das imagens foi feita, a chamada conta como falha e o resultado diz quantas faltam, para o modelo não a dar como concluída; as imagens prontas são mantidas. `notes` no resultado diz o que não foi atendido: imagens acima de `maxImagesPerCall`, uma `quality` que as configurações do usuário fixam ou um tamanho que o modelo de imagem não oferece. O `imageSystemPrompt` do usuário acompanha cada imagem. Veja [tamanhos de imagem](image-generation.md#tamanhos-de-imagem).

### `get_current_datetime`

Retorna a data e hora atuais em um fuso horário e locale solicitados.

- **Nome da tool:** `get_current_datetime`
- **Categoria:** `system`
- **Parâmetros:** `timezone` (IANA, ex. `America/Sao_Paulo`), `locale` (BCP 47, ex. `pt-BR`)
- **Execução:** Valida o timezone, formata via `Intl.DateTimeFormat` e retorna UTC ISO + datetime localizado + offset.

### `read_file`

Lê o conteúdo de um arquivo do disco, como texto numerado por linha ou como bytes brutos.

- **Nome da tool:** `read_file`
- **Categoria:** `system`
- **Parâmetros:**
  - `path` (obrigatório, absoluto, começando com `~`, ou relativo ao diretório de trabalho do chat)
  - `startLine` (opcional, base 1; padrão `1`; apenas para `view: 'text'`)
  - `maxLines` (opcional; padrão `2000`, máximo `5000`; apenas para `view: 'text'`)
  - `view` (opcional, `text` | `hex` | `base64`; padrão `text`)
- **Settings:** `allowedPaths`, `deniedPaths` (listas de caminhos; aplicadas por `resolveAndValidatePath`)
- **Execução:** Lê por um único descritor de arquivo, e o teto de tamanho limita os bytes que o
  descritor entrega, não o tamanho que o `stat` declara — um arquivo que subdeclara o próprio
  tamanho ou que cresce durante a leitura é recusado no teto, não lido além dele. O `sha256` do
  arquivo inteiro sempre é registrado no ledger de freshness, mesmo em leitura parcial. Formato
  do resultado: `{ content, path, size, sha256, totalLines, startLine, endLine, truncated }`, mais
  `view` quando ele não é `text`.
- **`view: 'text'`** (teto de 10 MiB): devolve conteúdo numerado (estilo `cat -n`) da janela pedida
  e rejeita qualquer arquivo com byte NUL nos primeiros 8 KiB, nomeando as views de bytes na
  recusa. Limites por linha e por bytes da janela podem marcar `truncated` e acrescentar um aviso
  para usar `startLine`/`maxLines`.
- **`view: 'hex'` / `view: 'base64'`** (teto de 256 KiB): devolve os bytes do arquivo transcodificados,
  para qualquer arquivo, sem estrutura de linhas (`totalLines: 0`) e sem janela — o resultado
  inteiro chega ao modelo, e é por isso que o teto é muito menor. Um arquivo acima dele é recusado
  em vez de truncado. `startLine`/`maxLines` são rejeitados junto de uma view de bytes em vez de
  descartados. Uma view de bytes registra freshness exatamente como uma leitura de texto, e é isso
  que torna satisfazível a guarda de leitura-antes-de-sobrescrever do `write_file` para um arquivo
  binário — nenhum argumento de bypass existe no `write_file`.

### Finais de linha nas edições de arquivo

Os modelos escrevem quebras de linha LF simples, mesmo depois de ler um arquivo com finais CRLF.
Quando toda quebra de linha do arquivo é CRLF e a chamada não tem nenhum carriage return,
`edit_file`, `replace_range` e `apply_patch` comparam as quebras de linha da chamada como CRLF e
gravam as linhas novas com CRLF. Em um arquivo com finais misturados, ou quando a chamada tem um
carriage return, o texto é comparado e gravado como veio. As linhas que a chamada não substitui
mantêm seus finais.

`write_file`, `create_file` e o `Add File` do `apply_patch` gravam o conteúdo como veio. Eles
fornecem o arquivo inteiro, então o resultado tem os finais de linha do conteúdo, e o `write_file`
é a forma de um modelo converter um arquivo CRLF para LF.

Quem faz isso é o runtime, não o hub. Um ambiente com um runtime mais antigo grava quebras LF
simples e recusa um `edit_file` de várias linhas em um arquivo CRLF, até que o runtime seja
atualizado.

### `list_directory`

Lista arquivos e diretórios em um caminho.

- **Nome da tool:** `list_directory`
- **Categoria:** `system`
- **Parâmetros:** `path` (opcional, absoluto, começando com `~`, ou relativo ao diretório de trabalho do chat; padrão é o diretório vinculado e, sem ele, exige um caminho absoluto)
- **Settings:** `allowedPaths`, `deniedPaths`
- **Execução:** [`list-directory.ts`](../../../apps/api/src/services/tools/builtin/list-directory.ts) resolve o caminho de destino e chama `runtime.fs.listDirectory()` no runtime selecionado, retornando `{ path, entries: { name, type }[] }`.

### `glob`

Encontra caminhos do filesystem que correspondem a um padrão glob no runtime selecionado.

- **Nome da tool:** `glob`
- **Categoria:** `system`
- **Parâmetros:** `pattern` (obrigatório, suporta `*`, `**`, `?`, `[]`, `{a,b}`, `!`), `cwd` (diretório base opcional; absoluto, começando com `~`, ou relativo ao diretório de trabalho do chat; padrão é o diretório de trabalho do chat; exige um `cwd` absoluto quando não há diretório vinculado)
- **Settings:** `allowedPaths`, `deniedPaths`, `maxResults` (1–5.000; padrão 200), `includeDotfiles` (padrão `false`), `absolute` (padrão `false`)
- **Execução:** [`glob.ts`](../../../apps/api/src/services/tools/builtin/glob.ts) resolve o `cwd` de destino e chama `runtime.fs.glob()` com o limite de resultados e a política de caminhos. O runtime encontra arquivos e diretórios correspondentes e sinaliza `truncated` ao atingir o limite ou quando precisa deixar de fora um diretório que não pode ler.
- **Diretórios ignorados:** Uma busca não entra em um diretório chamado `node_modules`, a menos que `pattern` ou `cwd` cite `node_modules`; o próprio diretório ainda pode ser um resultado. As dependências costumam ter mais arquivos que o projeto e esgotariam o limite de resultados. `skippedNodeModules` no resultado conta os diretórios deixados de fora. Arquivos e diretórios ocultos ficam de fora, a menos que `pattern` ou `cwd` os cite ou `includeDotfiles` esteja ligado; `skippedHidden` conta os que o padrão alcançaria, exceto `.git`. Outros diretórios gerados, como `dist`, `target` ou `vendor`, são pesquisados, porque projetos também guardam arquivos próprios com esses nomes. Um runtime remoto anterior a esta regra também pesquisa `node_modules`.
- **Profundidade:** `pattern` é comparado com o caminho relativo a `cwd`: `*.ts` encontra arquivos diretamente em `cwd`, `**/*.ts` em qualquer profundidade. O filtro `glob` do [`grep`](#grep) é diferente para um padrão sem barra.
- **Exclusão:** um `!` no início lista o que o resto do padrão não encontra, comparando com o caminho inteiro: `!**/*.test.ts` deixa de fora testes em qualquer profundidade, `!*.ts` apenas os arquivos `.ts` diretamente em `cwd`. Arquivos ocultos e `node_modules` continuam de fora como acima, e um padrão de exclusão não os cita. Um runtime remoto anterior a esta regra aplica o `!` só ao primeiro componente do caminho.
- **Caminhos do resultado:** reancorados do `cwd` para o diretório de trabalho do chat, para que um
  match possa ser passado direto para o `read_file`. `absolute: true` faz opt-out e devolve caminhos
  absolutos.

### `grep`

Pesquisa nos arquivos por linhas que correspondam a uma expressão regular.

- **Nome da tool:** `grep`
- **Categoria:** `system`
- **Parâmetros:** `pattern` (regex obrigatória), `path` (arquivo ou diretório opcional; absoluto, começando com `~`, ou relativo ao diretório de trabalho do chat; padrão é o diretório vinculado e, sem ele, exige um caminho absoluto), `glob` (filtro opcional para buscas em diretório), `caseInsensitive`
- **Settings:** `allowedPaths`, `deniedPaths`, `maxResults` (1–5.000; padrão 100), `maxMatchesPerFile` (padrão 20), `maxFileSizeBytes` (padrão 1 MB), `includeDotfiles`
- **Filtro:** um `glob` sem barra compara nomes de arquivo em qualquer profundidade, então `*.ts` encontra `src/a.ts`. Com barra, compara caminhos relativos à pasta pesquisada, como o [`glob`](#glob): `src/*.ts`, ou `./*.ts` para a própria pasta. Um `!` no início exclui o que o resto encontra, nas mesmas duas formas: `!*.test.ts` pula esses nomes em qualquer profundidade, `!src/lib/**` pula essa pasta ([`glob`](#glob), "Exclusão").
- **Finais de linha:** as linhas terminam em um line feed, e um carriage return antes dele faz parte da quebra de linha: em um arquivo CRLF, `;$` encontra o mesmo que em um arquivo LF, e `text` vem sem o carriage return. Um padrão que pede um carriage return (`\r$`) o mantém nas linhas, então ainda encontra arquivos CRLF. Um runtime remoto anterior a esta regra mantém o carriage return em todas as linhas.
- **Arquivos deixados de fora:** Uma busca em pasta deixa de fora entradas ocultas, arquivos acima de `maxFileSizeBytes`, arquivos binários (byte nulo nos primeiros 8 KiB) e arquivos que não consegue ler. O resultado os conta em `skippedHidden`, `skippedLargeFiles`, `skippedBinaryFiles` e `skippedUnreadableFiles`, cada um só quando houver algum, e `filesScanned` conta apenas os arquivos pesquisados. Um arquivo citado em `path` é pesquisado até 10 MB, ou até `maxFileSizeBytes` quando esse valor é maior; se não puder ser pesquisado, a chamada falha com o motivo. Um arquivo citado que informa tamanho 0, como os de `/proc`, é lido; uma busca em pasta não lê esses arquivos. Um arquivo que passa do limite enquanto é lido é pesquisado até a última linha inteira dentro do limite, e o resultado indica `truncated`. Um runtime remoto anterior a estas regras compara `*.ts` só diretamente na pasta e pula arquivos sem contar.
- **Segurança:** A janela de detecção é compartilhada com o `read_file`, então um arquivo que o grep pesquisa é um arquivo que o `read_file` abre. O runtime valida a expressão regular JavaScript e reporta padrões inválidos como `GrepPatternError`.
- **Execução:** [`grep.ts`](../../../apps/api/src/services/tools/builtin/grep.ts) resolve o caminho de destino e chama `runtime.fs.grep()` com o padrão, filtro glob opcional, limites e política de caminhos. O runtime pesquisa o arquivo ou diretório e retorna matches `{ file, line, text }`. Uma linha com mais de 2.000 caracteres é cortada e termina em `…[truncated]`, como no `read_file`. `truncated` também indica um diretório que ele não pode ler ou um arquivo que não conseguiu terminar.
- **Diretórios ignorados:** `node_modules` fica de fora a menos que `path` ou `glob` o cite, pela mesma regra de [`glob`](#glob), e `skippedNodeModules` conta os diretórios deixados de fora.
- **Caminhos do resultado:** `matches[].file` é reancorado da raiz da busca para o diretório de
  trabalho do chat, tanto em buscas por diretório quanto por arquivo único, para que um match possa
  ser passado direto para o `read_file`.

### `bash` / `zsh` / `powershell`

Executam um comando de shell e retornam `stdout`, `stderr`, código de saída e tempo capturados. As três tools compartilham uma única implementação (`buildShellTool`) e diferem apenas pelo interpretador.

- **Nomes das tools:** `bash`, `zsh`, `powershell`
- **Categoria:** `system`
- **Parâmetros:** `command` (obrigatório), `cwd` (diretório de trabalho opcional; absoluto, começando com `~`, ou relativo ao diretório de trabalho do chat)
- **Settings:** `timeoutSeconds` (5s–600s, padrão 30s), `maxOutputBytes` (1KB–1MB por stream, padrão 100KB), `checkpointWorkspaceWrites` (padrão desligado; guarda uma cópia dos arquivos listados pelo Git no diretório do chat em volta de cada comando, para que reverter possa restaurá-los, até 500 arquivos / 16 MiB, com cerca de 0,1–1,5 s a mais por comando; um arquivo que outro programa edita durante o comando conta como do comando)
- **Disponibilidade:** `registerTools()` registra as três definições. A resolução de capacidades do turno expõe apenas shells listados no manifesto do runtime selecionado, exigindo também consentimento para shell e ativação pelo usuário. O `PATH` do host da API não decide a disponibilidade de shells em um ambiente remoto.
- **Segurança:** Desabilitadas por padrão (`enabledByDefault: false`); exigem ativação explícita. O runtime selecionado aplica o timeout de execução e o limite `maxOutputBytes` por stream (sinalizado por `truncated`). Abort do pai (cancelamento do usuário ou encerramento do stream) é rastreado separadamente do timeout e não aparece como erro de timeout. No Linux e no macOS, um comando interrompido recebe SIGTERM e tem dois segundos para se encerrar antes de ser morto; no Windows ele é encerrado de imediato.
- **Processos em segundo plano:** O que um comando deixa em execução é encerrado quando ele retorna, mesmo com `nohup`. O código de saída não mostra isso, então o resultado traz `endedBackgroundProcesses: true` e a descrição da tool diz o mesmo. No Linux e no macOS, um processo que foi para a própria sessão (`setsid`) não é encerrado nem informado.
- **Concorrência:** Um runtime executa até 16 comandos de shell ao mesmo tempo, em slots próprios, então eles nunca seguram chamadas de git, `gh` ou health. Outros 16 podem esperar. O timeout começa quando há um slot livre; um comando que encontra a fila cheia, ou espera 60 segundos, falha com uma mensagem que diz que ele não foi executado.
- **Execução:** [`_shell-tool.ts`](../../../apps/api/src/services/tools/builtin/_shell-tool.ts) resolve o cliente do runtime selecionado, diretório de trabalho, toolchain e política de ambiente, e chama `runtime.shell.run()`. O runtime Rust controla o spawn do interpretador, captura de saída e limpeza do processo. O campo retornado `ShellCommandResult.termination.kind` é `exited`, `timed_out`, `aborted` ou `signalled`; o hub transforma resultados de timeout e abort nos erros de tool correspondentes. O resultado de erro mantém o `stdout` e o `stderr` capturados até ali, dentro de `maxOutputBytes`, com `truncated: true` quando um stream tinha chegado a esse limite. A descrição da tool enviada ao modelo cita o `timeoutSeconds` em vigor.

## Settings Policy

A settings policy em `settings-policy.ts` oferece funções puras para:

| Função                                      | Finalidade                                             |
| ------------------------------------------- | ------------------------------------------------------ |
| `getDefaultToolSettings(tool)`              | Retorna defaults a partir dos metadados da tool        |
| `mergeToolSettings(tool, saved?, updates?)` | Faz merge em três etapas: defaults < saved < overrides |
| `normalizeToolParameters(tool, params)`     | Valida nomes, tipos, min/max e valores permitidos      |

Um parâmetro `string` cujo texto precisa nomear algo traz `format` (`timezone` ou `locale`). `assertToolParameterTexts()` recusa um valor novo que o `Intl` não conhece, e a página avisa antes de enviar. Valores já gravados não são verificados: um valor recusado devolveria a tool inteira aos padrões.

A normalização de parâmetros lança `ToolParameterError` com mensagem descritiva quando valores são inválidos. `executeTool()` captura isso via `getSafeEffectiveToolSettings()` e cai para defaults para evitar que settings corrompidos quebrem a execução da tool.

Builtins de execução longa expõem `timeoutSeconds`: 5–600 com padrão 30 em `bash`, `zsh` e `powershell`, 5–1200 com padrão 600 em `generate_image`. A camada de execução do chat lê esse valor e cancela a chamada quando o orçamento estoura; tools de shell também repassam o sinal de abort para encerrar processos filhos em timeout ou cancelamento em vez de deixá-los órfãos. Tools de shell distinguem timeout de abort do pai em `ShellCommandResult.termination`, de modo que apenas timeouts genuínos exibem a mensagem de timeout. Tools sem `timeoutSeconds` mantêm o padrão de 30 segundos.

## API De Tool Settings

### `GET /api/settings/tools`

Retorna todas as tools registradas com seus settings efetivos para o usuário atual.

Resposta: `ToolSettingsListResponse`

```typescript
{
  tools: ToolSettingsDescriptor[];
}
```

### `PUT /api/settings/tools/:toolName`

Atualiza os settings de uma tool, incluindo estado `enabled` e parâmetros.

Request: `UpdateToolSettingsBody`

```typescript
{
  enabled?: boolean;
  parameters?: Record<string, unknown>;
}
```

Retorna 422 com `ToolSettingsError` se os parâmetros forem inválidos ou se a tool não puder ser desabilitada.

## Tool Mapper

`tool-mapper.ts` converte `ToolDefinition` internas para formatos wire específicos:

| Provedor            | Mapper                           | Formato                                                       |
| ------------------- | -------------------------------- | ------------------------------------------------------------- |
| OpenAI Responses    | `toolDefsToResponsesAPI()`       | `{ type: 'function', name, description, parameters, strict }` |
| Gemini Interactions | `toolDefsToGeminiInteractions()` | `{ name, description, parameters }`                           |
| OpenAI-compatible   | `toolDefsToChatCompletions()`    | `ChatCompletionTool[]`                                        |

A API OpenAI Responses aplica `strict: true` quando o schema _derivado_ satisfaz os requisitos
do strict mode (`type: object`, `additionalProperties: false`, todas as propriedades
obrigatórias **em qualquer nível de aninhamento**, sem `oneOf`/`anyOf`/`allOf`/`not`/`$ref`/`minLength`/`maxLength`).
`toStrictSchema` produz esse dialeto no limite do Responses; os schemas de origem permanecem
JSON Schema comum.

Espera-se que toda ferramenta embutida passe depois da transformação. Uma ferramenta que
falhe em `isStrictCompatible` no schema derivado deve ser corrigida, e não isentada —
`tests/unit/services/providers/tool-mapper-strict.test.ts` verifica `strict: true` por id de
ferramenta.

### Argumentos opcionais são opcionais

Escreva JSON Schema comum: um argumento opcional usa um único `type` e fica de fora de
`required`, e `minLength`/`maxLength` permanecem na origem para o Anthropic e o Gemini
anunciarem o limite. O OpenAI Responses não tem chave opcional, então `toStrictSchema`
deriva esse dialeto no limite: toda propriedade entra em `required`, as chaves que eram
opcionais viram uma união anulável (`type: ['string', 'null']`), e os limites de
comprimento são descartados. O executor continua a aplicá-los.

```jsonc
// origem (JSON Schema comum)                 // fio do Responses (derivado)
{ "properties": { "startLine": {              { "properties": { "startLine": {
    "type": "integer", "minimum": 1 } },          "type": ["integer", "null"], "minimum": 1 } },
  "required": ["path"] }                        "required": ["path", "startLine"] }
```

Os helpers de parsing em `services/tools/arg-parsing.ts` leem `null` como "ausente", de modo
que um modelo que envia null (Responses strict) e um que omite a chave seguem o mesmo
caminho. `minimum`/`maximum` numéricos, `enum`, `pattern` e `minItems`/`maxItems` sobrevivem
nos dois dialetos.

### Argumentos malformados são rejeitados, não substituídos

Um argumento presente com o tipo errado gera `ToolArgumentError` (classificado como
`validation_failed`) em vez de recorrer a um padrão. Substituir um valor transforma um engano
corrigível em uma resposta errada plausível: o `grep` descartando uma flag
`caseInsensitive: "true"` devolve um conjunto vazio que o modelo lê como "o símbolo não
existe", e `list_directory({"path": 42})` devolvendo o diretório de trabalho é lido como uma
listagem bem-sucedida do diretório que o modelo nomeou.

A regra vale apenas para saída do modelo. **Configurações** armazenadas continuam sendo
coagidas aos seus padrões — `clampIntegerSetting` e `getStringSetting` — porque não há um
turno do modelo a quem entregar um erro corrigível.

## Adicionando Uma Nova Tool

1. Crie o arquivo da tool em `apps/api/src/services/tools/builtin/`.
2. Defina `ToolDefinition`, `ToolSettingsMetadata` e a função `execute`.
3. Exporte uma função `register(): void` que chame `registerTool()`; mantenha o registro fora da inicialização do módulo.
4. Importe essa função em `apps/api/src/services/tools/register-tools.ts` e invoque-a dentro de `registerTools()`. A inicialização já chama o registrador por meio de `registerApplicationServices()`.
5. Se a tool precisar de comportamento dependente de settings, forneça um callback `buildDefinition`.
6. Adicione schemas TypeBox de request/response nos contratos compartilhados se a tool tiver sua própria superfície de API.
7. Adicione o nome da tool em `apps/api/tests/support/registration-expectations.ts`. Teste seu executor, merge de settings e registro/descoberta; os testes existentes de registro e strict schema usam essa lista de expectativas.
8. Para I/O no runtime, declare as capacidades que exigem consentimento e encaminhe as operações pelo cliente do runtime selecionado. O registro não deve contornar consentimento nem políticas de exposição do agente/usuário.

### Exemplo Mínimo

Crie `apps/api/src/services/tools/builtin/my-tool.ts`:

```typescript
import { getRequiredString } from '../arg-parsing';
import { registerTool } from '../registry';
import type { RegisteredTool } from '../types';

const MY_TOOL: RegisteredTool = {
  definition: {
    name: 'my_tool',
    description: 'Does something useful.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Input value' },
      },
      required: ['input'],
      additionalProperties: false,
    },
  },
  settings: {
    title: 'My Tool',
    description: 'A custom tool for specific tasks.',
    category: 'interaction',
    enabledByDefault: true,
    canDisable: true,
    defaultParameters: {},
    parameterDescriptors: [],
  },
  execute: async (args) => {
    const input = getRequiredString(args.input, 'input');
    return { result: `Processed: ${input}` };
  },
};

export function register(): void {
  registerTool(MY_TOOL);
}
```

Depois, conecte-a ao registrador existente (preserve os outros imports e chamadas):

```typescript
// apps/api/src/services/tools/register-tools.ts
import { register as registerMyTool } from './builtin/my-tool';

export function registerTools(): void {
  // ...existing builtin registrations...
  registerMyTool();
}
```

O caminho completo é `app.ts` → `registerApplicationServices()` → `registerTools()` →
`registerMyTool()` → `registerTool(MY_TOOL)`. Após a inicialização, `getTool('my_tool')` e
`getToolDescriptors()` a descobrem. O exemplo vem habilitado por padrão, e a resolução de
capacidades por turno inclui sua definição na requisição ao provedor quando as políticas de
agente e usuário descritas acima permitem. Execute os testes de registro, preload-smoke e strict schema pelos
[comandos isolados de teste da API](../reference/testing.md); não adicione um import a `tools/index.ts`.

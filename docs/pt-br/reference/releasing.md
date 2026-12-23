# Releases

O MangoStudio é distribuído como binários standalone (GitHub Releases), imagem
Docker no GHCR, CLI npm (`mangostudio`), tap Homebrew, bucket Scoop
(Windows) e crate launcher no crates.io (`cargo install mangostudio`). O
changelog é gerado a partir de Conventional Commits com
[git-cliff](https://git-cliff.org) na preparação da release e verificado no
momento da tag; nada é editado manualmente.

> 🇺🇸 [English version](../../reference/releasing.md)

## Suporte Rust e releases

Builds do código-fonte Rust e novas releases de crates Rust usam um único mínimo de Rust 1.100.0.
O mínimo único compartilhado foi introduzido na 1.99.0, substituindo o piso 1.97.0 do workspace,
que seguia stable-minus-two, e a exceção 1.96.0 do launcher, e agora passa para a 1.100.0. Todo
crate estável herda o `rust-version` do workspace raiz, e o pin de desenvolvimento também é
1.100.0. A regra vale para o launcher publicado `mangostudio` e o SDK Rust `mango-protocol`, além dos crates não publicados do runtime. O SDK de agentes externos mantém
seu próprio mínimo e sua política de releases.

Quem compila o launcher com Rust 1.99 ou anterior precisa atualizar o compilador antes de instalar
uma release que contenha este mínimo:

```bash
rustup toolchain install 1.100.0 --profile minimal
cargo +1.100.0 install mangostudio --locked
```

Contribuidores podem deixar o rustup instalar o compilador do `rust-toolchain.toml`. Remova ou
atualize um override antigo de `RUSTUP_TOOLCHAIN` ou uma seleção explícita de
`cargo +1.99.0` (ou anterior). Consumidores do SDK Rust também precisam atualizar o compilador
local e do CI antes de adotar uma release com o novo mínimo. Os metadados de crates já publicados
continuam iguais; quem precisa de um compilador antigo pode manter uma versão publicada cujo
`rust-version` o aceite. O SDK TypeScript e os usuários dos binários pré-compilados do app não
passam a precisar de um compilador Rust local. `cargo binstall` não compila quando encontra um
arquivo pré-compilado compatível, mas a compilação do launcher como fallback exige Rust 1.100.0
ou mais recente.

O launcher mantém a versão da aplicação e a linha de releases com tags `v*`. O SDK Rust mantém a
versão dos pacotes do protocolo e a linha `protocol-v*`; compartilhar o compilador mínimo não
une suas versões. Trate isso como uma mudança intencional de compatibilidade de código-fonte nas
notas das próximas releases da aplicação e do protocolo que a incluírem. Gere cada changelog
pela preparação normal da sua linha de releases e revise a seção para incluir o requisito de
Rust 1.100 e a migração. Escolha versões de pacotes pelas regras de release existentes. Esta
mudança não altera versões de pacotes nem a versão do wire; changelogs gerados nunca são editados
manualmente.

## Assinante confiável da release

Os workflows da aplicação e do protocolo verificam uma tag anotada e assinada
com SSH no commit do checkout antes de executar código da tag ou publicar em
qualquer canal. O verificador, sua versão do Bun e a política pública vêm de
`main` protegido, independentemente da tag autenticada. O verificador roda no
arquivo extraído confiável, com carregamento automático de `.env` desativado,
para impedir que a configuração Bun da candidata execute um preload antes da
autenticação. A política pública em `.github/release-allowed-signers` confia em `julio@polycarpo.dev`,
fingerprint ED25519 `SHA256:2dqX4aQDayJuTK97HAXfcMlVrcfuPEsatwTAn4sxDSo`, para
assinaturas Git. Uma tag sem assinatura, outro assinante, uma política ausente
ou uma tag apontando para outro commit falha no gate. O nome assinado da tag
deve corresponder ao ref e à versão da release, para impedir reutilização da
assinatura sob outro nome. A release manual da aplicação exige exatamente o
ref de tag `v<versão>`. O bypass de verificação da fonte não pula essas checagens.
A rotação da chave exige atualização revisada da
política pública; nenhuma chave privada fica no repositório. As checagens de
ancestralidade e a idempotência de reexecução continuam valendo. Os dry runs
testam tags temporárias confiáveis, sem assinatura e não confiáveis localmente,
sem publicá-las.

## Contrato one-shot

Com os secrets abaixo configurados, a release é `bun run release:prepare
<versão>`, um commit e o push de uma tag semver assinada (`v0.2.0`). O workflow
valida o lockstep de versão e o changelog pré-tag, gera todos os artefatos e
publica cada canal de forma independente. A tag carrega o próprio
`CHANGELOG.md` — nada é escrito de volta em `main` após a release.

| Secret                      | Usado por                                                | Escopo                                                                                                                      |
| --------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `NPM_TOKEN`                 | `npm-publish` (env opcional)                             | Token legado só quando `workflow_dispatch` define `allow_legacy_npm_token=true`                                             |
| `DIST_REPOS_TOKEN`          | `homebrew`, `scoop`                                      | Secret do environment `release` — PAT fine-grained com contents read/write no tap Homebrew e no bucket Scoop                |
| `CARGO_REGISTRY_TOKEN`      | `cargo-publish` (opcional)                               | Token legado do crates.io usado só quando `workflow_dispatch` define `allow_legacy_cargo_token=true`                        |
| _(built-in `GITHUB_TOKEN`)_ | `github-release`, `docker`, o canal canary, attestations | Sem setup extra — releases por tag concedem `packages: write` para GHCR e `id-token: write` para OIDC do crates.io e do npm |

### Environment `release`

As credenciais de publish estável vivem no GitHub Environment `release`, não
como secrets soltos no repositório:

- **Branches e tags de deployment:** restritas a tags `v*.*.*`.
- **Reviewers obrigatórios:** nenhum — o push de uma tag ainda libera a release
  sem intervenção.
- **Jobs que o declaram:** `github-release`, `docker`, `npm-publish`,
  `homebrew`, `scoop` e `cargo-publish`. Um novo canal de publish entra neste
  environment; não se adiciona um secret de repositório.
- **Canary fica de fora:** `.github/workflows/canary.yml` publica diariamente a partir
  do último CI de push bem-sucedido em `main`, o que a regra de tag bloquearia.
  Usa Trusted Publishing OIDC pelo workflow `canary.yml`, com environment `canary`.
- **Dispatch manual:** como o environment é restrito a tags, um
  `workflow_dispatch` de `release.yml` precisa apontar para uma ref de tag
  `v*.*.*` (`gh workflow run release.yml --ref v0.2.0`), não para um branch.

### Checklist de setup único

Complete uma vez por fork ou org antes do primeiro push de tag:

1. Crie o tap Homebrew compartilhado [`juliopolycarpo/homebrew-tap`](https://github.com/juliopolycarpo/homebrew-tap) com diretório `Formula/`.
2. Crie o bucket Scoop compartilhado [`juliopolycarpo/scoop-bucket`](https://github.com/juliopolycarpo/scoop-bucket) com diretório `bucket/`.
3. Reserve o nome do crate `mangostudio` no [crates.io](https://crates.io) e gere um token de API só se ainda precisar do fallback legado temporário.
4. Configure Trusted Publishing no crates.io para o crate `mangostudio`: **Settings -> Trusted Publishing -> Add -> GitHub**, repository owner `juliopolycarpo`, repository name `mangostudio`, workflow filename `release.yml`, e deixe o campo de environment vazio. O job `cargo-publish` declara `environment: release`, mas configs do crates.io sem environment continuam batendo — só preencha o environment no crates.io se quiser exigir um de propósito.
5. Crie o GitHub Environment `release` (regra de tag `v*.*.*`, sem reviewers) e adicione `DIST_REPOS_TOKEN` como secret do **environment**. Mantenha `NPM_TOKEN` no environment só enquanto o escape hatch `allow_legacy_npm_token` ainda puder ser necessário. Mantenha `CARGO_REGISTRY_TOKEN` só enquanto o escape hatch `allow_legacy_cargo_token` ainda for necessário. Depois de uma release verde pelo environment, remova o `DIST_REPOS_TOKEN` de nível de repositório.
6. Depois que uma release provar que `cargo-publish` gerou o token de Trusted Publishing, revogue e remova `CARGO_REGISTRY_TOKEN`.
7. Configure duas entradas de Trusted Publishing no npm para cada pacote abaixo, em **Settings -> Trusted Publisher**. Ambas usam owner `juliopolycarpo`, repository `mangostudio` e ação `npm publish` (habilite publicação direta):
   - Releases estáveis: workflow `release.yml`, GitHub Environment `release`.
   - Canary: workflow `canary.yml`, GitHub Environment `canary`. Atualize o trusted publisher de `ci.yml` ao habilitar o workflow diário. O job de publicação npm concede `id-token: write`.

   Crie o GitHub Environment `canary` com deployment restrito ao branch `main`, sem reviewers obrigatórios e sem tempo de espera. O job npm canary declara esse environment; seu publish via OIDC não precisa de secret de token npm. Assim, a publicação diária de canary a partir de um `main` verde continua automática.

   O inventário mantido de empacotamento npm inclui `mangostudio`, `@mangostudio/cli-linux-x64`, `@mangostudio/cli-linux-arm64`, `@mangostudio/cli-darwin-x64`, `@mangostudio/cli-darwin-arm64`, `@mangostudio/cli-win32-x64` e `@mangostudio/cli-win32-arm64`. Configure cada pacote. Veja os [requisitos de Trusted Publishing do npm](https://docs.npmjs.com/trusted-publishers/).

   Uma nova configuração de publisher precisa de um publish bem-sucedido em até 48 horas; esse primeiro publish a valida. Recrie uma configuração expirada, pois editá-la não reinicia o prazo. Veja a [janela de validação do publisher no npm](https://github.blog/changelog/2026-10-02-unvalidated-npm-trusted-publishing-configurations-now-expire/).

   A configuração no registry é separada do workflow no repositório. Verifique o primeiro canary publicado conferindo todas as versões esperadas, a dist-tag `canary` e a proveniência. Check local ou dry run não prova autorização no npm. Após um canary via OIDC bem-sucedido, remova o `NPM_TOKEN` do repositório se nenhum outro workflow o usar. Mantenha publicação por token habilitada apenas enquanto o dispatch legado explícito de release estável for necessário.

8. Após a primeira release estável verde via OIDC no npm, remova o `NPM_TOKEN` do environment `release` se o caminho legado não for mais necessário.
9. Após o primeiro push no GHCR, defina a visibilidade do pacote `ghcr.io/juliopolycarpo/mangostudio` como **public** nas configurações de pacotes do GitHub.
10. Não é preciso token extra nem ajuste de proteção de branch para o changelog: `CHANGELOG.md` entra em `main` no commit de preparação da release (`bun run release:prepare`) **antes** do push da tag, e o workflow de release apenas verifica que ele está lá.

## Nomenclatura de assets de release

Todo canal downstream (Homebrew, Scoop, launcher Cargo, os scripts de
instalação em `scripts/install/`) codifica estes nomes públicos de assets. Não os
renomeie sem atualizar todos os templates e instaladores na mesma release.

| Asset                                        | Notas                              |
| -------------------------------------------- | ---------------------------------- |
| `mangostudio-<version>-<platform>.tar.gz`    | Plataformas Linux e macOS          |
| `mangostudio-<version>-<platform>.zip`       | Plataformas Windows                |
| `mangostudio-<version>-frontend-dist.tar.gz` | Bundle do frontend apenas          |
| `SHA256SUMS`                                 | Checksums de todos os assets acima |

Cada arquivo de plataforma atual tem **raiz plana**: `mangostudio` (ou
`mangostudio.exe`), `mangostudio-runtime` (ou `mangostudio-runtime.exe`) e
`README.md` — sem diretório de plataforma aninhado. Mantenha os dois binários
juntos para que o hub possa iniciar ambientes stdio. O binário do hub embarca a
UI do frontend; nenhum diretório de assets vizinho é necessário em tempo de execução.

A automação atual copia os scripts de instalação de `scripts/install/` para
`release-assets/` e os lista em `SHA256SUMS` ao lado dos arquivos que instalam.
Isso não prova sua presença em releases antigas: em 2026-10-22, a estável mais
recente `v0.1.1` não contém `install.sh` nem `install.ps1`. Use os pacotes ou
arquivos manuais do README; veja a
[disponibilidade dos scripts instaladores](#disponibilidade-dos-scripts-instaladores).
O código atual do hub embute os mesmos bytes e os executa localmente em
`mangostudio upgrade` (`--local`, `--use`, `--prune`, `--uninstall`); o dry-run
compara `mangostudio __installer sh` com o arquivo do repositório para que os
dois não divirjam.

### Como o binário do runtime é construído

O hub usa AOT nativo do Bun; `mangostudio-runtime` é o binário cargo de
`crates/mangostudio-runtime`. `distribution-build.yml` prepara o frontend e o
harness de smoke binário uma vez e chama `.github/workflows/runtime-build.yml`
para os oito alvos Rust, em várias chamadas: os alvos Linux separados dos de
macOS e Windows. Cada produtor nativo começa quando o frontend preparado e os
runtimes Linux estão prontos, então executa:

```bash
bun run build:binary --platform <host-correspondente> --runtime-dir .mango/runtime-prebuilt --reuse-frontend
```

Seis produtores executam diretamente em runners Linux glibc, macOS e Windows
x64/arm64 correspondentes. Outros dois executam em Alpine nos runners Linux
x64/arm64 para musl. O `scripts/compile-hub.ts` compila o hub com
`Bun.build`: AOT, trim com os recursos de `scripts/lib/hub-trim.ts` removidos,
ESM, source maps externos e minificação em produção, com as rotas do app compiladas pelo plugin
de build do Elysia. Um alvo nativo
diferente do host falha antes do trabalho de frontend ou runtime. Builds de
distribuição exigem registros de produtores nativos; bytecode é um fallback
explícito e nunca os substitui silenciosamente.

Um produtor Linux (glibc e musl) com `--require-aot-order` compila o hub duas vezes; `--production`
passado explicitamente faz o mesmo, e um build local simples, de smoke ou de teste não. A primeira
passada define `aotRecordOrder`; o build inicia esse binário num home descartável com
ambiente em lista de permissão, executa a mesma carga de requisições do benchmark de footprint, o
encerra e passa o arquivo gravado à compilação final como `aotOrder`. O arquivo numera as
funções por posição, e o Bun não confere se ele pertence ao programa (só avisa quando o arquivo não é
um arquivo de ordem), então o build grava a partir do binário que vai distribuir e esvazia antes o
diretório da ordem. Se o hub de gravação não inicia, não escreve o arquivo, escreve algo que não é um
arquivo de ordem, passa dos 120 s, ou o Bun informa que não pôde usar o arquivo, um build local
avisa e distribui o hub sem ordem, e um build que a exige falha, para que nenhum hub saia sem o
layout por acidente. O binário de gravação é apagado após a compilação final; o arquivo de ordem
fica em `.mango/aot-order/<plataforma>/`, seu SHA-256 é o `aotOrderSha256` do recibo de compilação e
o artefato do hub nativo o carrega. Produtores macOS e Windows compilam uma vez e registram o motivo.

O `distribution-build.yml` recebe as plataformas que precisam gravar em `aot_order_platforms` (ids
separados por espaço, ou `all`; vazio por padrão). O `release.yml` passa `all`; o `ci.yml` passa
`all` nos pushes, porque o Canary diário promove esses pacotes, e só `linux-x64` nos pull requests,
o hub que o dry run de release reaproveita.

Um hub Linux que grava roda com o runtime da sua plataforma ao lado, então a ordem cobre também o
código que um hub executa com o Local conectado. O job do hub baixa
`runtime-<sha do código>-<plataforma>` para `.mango/runtime-prebuilt` e passa esse diretório como
`--aot-runtime-dir` (ou `AOT_RUNTIME_DIR`); o build coloca `<dir>/<plataforma>/mangostudio-runtime`
ao lado do hub de gravação e falha quando o arquivo falta ou quando o hub não o lançou como processo
filho depois da carga. O runtime precisa carregar a versão de release do hub ao lado do qual roda, o
que a chamada de runtime da distribuição garante. Por isso os jobs do hub dependem (`needs`) das
duas chamadas que constroem runtimes Linux (`runtime`, para x64 e x64 musl, e `runtime-linux-arm64`,
para os dois alvos arm64, que a verificação dele também espera). Os runtimes de macOS e Windows
ligados nativamente são uma chamada própria (`runtime-hosts`), que só o job de empacotamento espera,
para que as etapas lentas do Windows não segurem os hubs. Reproduzido em 40 execuções recentes, isso move o
job de empacotamento por uma mediana de 13 s num pull request e por nenhum tempo num push com perfil
de distribuição; veja [runtime-metrics.md](runtime-metrics.md#binário-do-hub-ordem-de-funções-aot)
para a medição.

`--reuse-frontend` aceita `apps/frontend/dist/build-info.json` somente quando
o build preparado e o checkout estão limpos, apontam para o mesmo HEAD e usam
o mesmo modo de build. Ele preserva o horário original e regenera os caminhos
absolutos de embed em cada host nativo. Cada produtor instala as dependências
com lockfile congelado da mesma fonte. A compilação nativa usa o Bun em execução
e seu runtime; não baixa runtime Bun para outro alvo. `.bun-version` fixa a
versão estável do Bun.

O job de agregação verifica o conjunto completo de alvos, SHA da fonte, estado
limpo, versão da release, modo de build, horário comum, identidade do compilador
nativo, checksums dos pares e cabeçalhos executáveis antes do empacotamento.
Ele restaura as permissões Unix para `0755` após o transporte dos artefatos e
escreve um único README standalone. As etapas existentes de pacote npm, arquivos,
manifesto, bundles e atestação consomem `.mango/out/<platform>/`; os nomes dos
arquivos e o layout de dois binários permanecem iguais. Os toolchains Rust são:

| Plataformas                          | Runner           | Alvo Rust / toolchain                                           |
| ------------------------------------ | ---------------- | --------------------------------------------------------------- |
| `linux-x64`, `linux-arm64`           | `ubuntu-latest`  | `<arch>-unknown-linux-gnu.2.17` via cargo-zigbuild (piso glibc) |
| `linux-x64-musl`, `linux-arm64-musl` | `ubuntu-latest`  | `<arch>-unknown-linux-musl` via cargo-zigbuild (estático)       |
| `darwin-x64`, `darwin-arm64`         | `macos-latest`   | `x86_64-apple-darwin` / `aarch64-apple-darwin`, Xcode           |
| `windows-x64`, `windows-arm64`       | `windows-latest` | `x86_64-pc-windows-msvc` / `aarch64-pc-windows-msvc`, MSVC      |

- **Piso de glibc: 2.17.** O hub compilado com Bun já exige `GLIBC_2.17` (seu
  símbolo versionado mais alto nas duas arquiteturas), então linkar o runtime no
  mesmo piso não acrescenta requisito ao par. `GLIBC_FLOOR` em
  `scripts/lib/runtime-build.ts` é o único lugar que o nomeia.
- **Dependências C e assembly.** `aws-lc-sys` (TLS), `ring` (hash e bytes
  aleatórios nos crates `mango-agent`) e `rquickjs-sys` são compilados por alvo. No Linux o zig é o toolchain C deles;
  `windows-arm64` é compilado de forma cruzada na imagem Windows x64, que traz as
  bibliotecas MSVC ARM64 e o clang de que `ring` e `aws-lc-sys` precisam.
- **CRT estático no Windows.** `.cargo/config.toml` linka o runtime C do MSVC
  estaticamente (`+crt-static`). Um CRT dinâmico importa `VCRUNTIME140.dll`, que
  vem do Visual C++ Redistributable e não do Windows, e o runtime não iniciaria
  numa máquina sem ele. A verificação de staging rejeita qualquer runtime
  Windows que importe DLLs `VCRUNTIME*`/`MSVCP*`.
- **Link reproduzível no Windows.** A mesma tabela passa `/Brepro` ao
  `link.exe`, que deriva o timestamp do PE e os carimbos do diretório de debug
  da própria imagem, não do relógio. Sem ele, dois builds das mesmas entradas
  diferiam em 24 bytes.
- **Perfil de release.** O `[profile.release]` do workspace constrói o runtime com
  `opt-level = 3`, LTO fat, uma codegen unit e `strip = true`; veja
  [runtime-metrics.md](runtime-metrics.md) para o custo em tamanho e tempo de
  build. Ele mantém `panic = "unwind"` de propósito: o isolamento de panics dos
  handlers captura o unwind, então o crate se recusa a compilar com
  `panic = "abort"`.
- **Pins.** Rust vem de `rust-toolchain.toml`; zig é baixado com versão e
  SHA-256 fixos (`ZIG_VERSION`/`ZIG_SHA256`); cargo-zigbuild é instalado em
  versão fixa pelo `taiki-e/install-action`, que verifica o checksum.
- **Versão.** A versão da release não entra na compilação: o cargo gera os mesmos
  bytes para qualquer versão, e `scripts/lib/runtime-stamp.ts` a grava em um slot
  fixo da cópia preparada, depois do link. O runtime a imprime sozinha em
  `--version`, a linha que o doctor do hub e o provisionamento WSL/SSH comparam
  literalmente. Um binário sem carimbo (`cargo build`, `cargo test`) informa a
  versão do manifesto.
- **Digest das entradas.** Em um push para a main, cada job de runtime shipping
  calcula um hash de tudo que determina o binário sem carimbo
  (`scripts/lib/runtime-input-digest.ts`): os arquivos versionados dos cinco
  crates que o runtime linka (sem `tests/`, `examples/` e `benches/`),
  `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `.cargo/config.toml`, o
  `.gitattributes` da raiz (suas regras de fim de linha definem os bytes que um
  runner Windows baixa), os JSON gerados do contrato do runtime e o `login.json` que os crates embutem, a
  action setup-zigbuild, o comando do cargo, o perfil, o ambiente que afeta a
  compilação e as versões de `rustc`, zig e cargo-zigbuild que o job observa. Ele
  envia a saída do próprio cargo, que o carimbo nunca toca, como
  `runtime-unstamped-<plataforma>-<digest>` com um `receipt.json` (sete dias) e
  imprime o digest ao lado do SHA-256 do binário no resumo do step, para que um
  mantenedor confira que duas execuções com o mesmo digest geraram o mesmo
  binário. Uma falha nesses steps só emite um aviso. A
  imagem do runner, o Xcode, o MSVC e o compilador C ficam no recibo, não no
  digest: mudam quase toda semana e o job não consegue fixá-los. Nomes de
  artefato são forjáveis: qualquer um calcula o digest, e uma execução de pull
  request, inclusive de um fork, guarda artefatos neste repositório sob o seu
  próprio arquivo de workflow, então o `if` só da main e o produtor
  autodeclarado no recibo não provam nada. Quem consumir deve localizar o
  artefato listando as execuções do chamador deste workflow com evento push,
  branch main e repositório de origem igual ao repositório base, e verificar
  essa execução pela API do Actions, nunca só pelo nome do artefato.
  `runtime-input-digest-policy.unit.test.ts` falha quando um crate passa a ler um
  arquivo ou variável que o digest não cobre. Localmente, `bun
./scripts/ci/runtime-input-digest.ts digest --platform linux-x64-musl
--profile shipping` o imprime (`--manifest` mostra as entradas, `--allow-dirty`
  inclui as não commitadas).
- **Reuso de um runtime sem carimbo.** Um push para a main pode pular o cargo e
  carimbar o binário sem carimbo de uma execução anterior. Fica desligado até um
  mantenedor rodar `gh variable set RUNTIME_REUSE --body true` (`gh variable
delete RUNTIME_REUSE` desliga) e vale só para o perfil shipping de um push
  para a main (nunca pull request, perfil light, dispatch ou release, que sempre
  compilam). Depois do step do digest, `scripts/ci/runtime-base-reuse.ts` lista as
  execuções recentes do CI deste repositório (no máximo 100 execuções, 5
  candidatas, 60 s) e só aceita uma candidata quando tudo isto vale: um push do
  `ci.yml` na main deste repositório, lido como a primeira tentativa
  (`attempts/1`, então um re-run posterior do produtor não muda nada); o job
  `Runtime <plataforma>` dela, nessa tentativa, teve sucesso (a execução pode
  ter sido cancelada depois, por isso decide o job, não a execução); o commit
  dela é ancestral deste; exatamente um artefato não expirado tem este digest e
  foi criado enquanto esse job rodava. O download confere o SHA-256 do ZIP com
  o digest que a API registrou no upload; a verificação então exige que o
  `receipt.json` seja válido pela leitura estrita e que o SHA-256 do binário
  nele seja igual ao do binário extraído. O binário precisa estar sem carimbo e
  com o cabeçalho correto. Toda recusa e todo erro até esse ponto voltam ao
  cargo com um aviso. Com a base verificada, o mesmo `build-runtime.ts` faz o
  staging, carimba e verifica (`--prebuilt-unstamped`), e uma falha aí falha o
  job em vez de compilar em silêncio; o próximo push escolheria a mesma base,
  então a anotação de erro do job manda rodar `gh variable set RUNTIME_REUSE
--body false` (ou apagar a variável) e dar push de novo para compilar do
  código-fonte. O reuso também exige um acerto exato do `rust-cache`, senão o
  post step salvaria um `target/` vazio sob a chave. A base reusada não é enviada
  de novo: seus sete dias continuam contando a partir da execução que a
  compilou, e um registro de 30 dias
  `runtime-reuse-<plataforma>-<execução>-<digest>-<sha256>`, mais o resumo do
  step, dizem qual execução produziu os bytes. Nomes de jobs, saídas e
  artefatos seguintes não mudam. O Canary lê o step marcador `Use reused
runtime base` e esse registro, e recusa uma origem cujo registro ou produtor
  falhe nas mesmas regras (veja `canary-validation.md`). Para forçar uma
  recompilação, defina a variável com qualquer valor diferente de `true` (ou
  apague-a), ou mude qualquer entrada do digest, o que dá à compilação um
  digest que nenhuma execução anterior tem. `runtime-base-reuse-policy.unit.test.ts` fixa
  o portão, o fallback, a permissão `actions: read` e que releases estáveis
  compilam do código-fonte.
- **Verificações.** `scripts/build-runtime.ts` e o staging com `--runtime-dir`
  leem o cabeçalho de cada binário (`scripts/lib/executable-header.ts`): formato,
  CPU, loader glibc ou binário estático, e nenhum símbolo `GLIBC_` acima do piso.
  Um runtime executável na máquina também precisa responder `--version` com a
  versão da release.

Localmente, `bun run build --binary --platform <host>` roda
`cargo build --release --locked -p mangostudio-runtime --target <triple>` para o
alvo do próprio host. A compilação nativa suporta apenas a plataforma/libc do
host correspondente. Para outro alvo, selecione explicitamente `--compiler bytecode`
e forneça um runtime pré-construído. O modo bytecode suporta os 8 alvos e seleciona
todos quando `--platform` é omitido. `--runtime-dir <dir>` (ou `RUNTIME_DIR`) usa o layout
`<dir>/<platform-id>/mangostudio-runtime[.exe]` — por exemplo, de
`bun run build:runtime --platform linux-arm64 --zig --out <dir>`. Um arquivo
ausente é um erro que o nomeia; o build nunca usa outro runtime no lugar.

### Proveniência da distribuição

O manifesto de distribuição usa schema versão 5. Cada alvo registra `compiler`
(`mode`, `version`, `revision`, `sha256` do executável) junto da proveniência de
`bunRuntime`. Os campos globais `bunVersion` e `bunRevision` descrevem o host de
empacotamento; o registro de cada alvo identifica o Bun que compilou seu hub.
As verificações de fonte, lockfile e plataforma continuam obrigatórias quando o
canal canary flutuante resolve revisões diferentes entre hosts.

Os perfis Rust continuam `light` para PRs e `shipping` para releases e canary.
O consumidor valida `runtimeProfile` antes de publicar; bundles `light` são
rejeitados quando se exige `shipping`. O schema não muda nomes nem layout dos
arquivos, e bundles de schemas anteriores são rejeitados. A agregação mantém as
etapas existentes de checksum e atestação dos bundles.

## Fonte da versão

Existe **uma** versão de release. A `version` do `package.json` raiz é canônica;
a variável de ambiente `VERSION` (definida pelo workflow a partir da tag) a
sobrescreve. `bun run check:versions` valida lockstep entre root, workspaces,
`packages/cli`, `crates/mangostudio-launcher/Cargo.toml` e a entrada do launcher
no `Cargo.lock` raiz. A versão do protocolo no mesmo lockfile continua independente.

## Títulos de pull request

O squash merge usa o título do PR como assunto do commit, e o `cliff.toml` define
`filter_unconventional = true` e agrupa commits apenas pelos tipos que seus
`commit_parsers` nomeiam. Um título com outro tipo chega à `main` e some do
`CHANGELOG.md` e das notas da release sem aviso.

O workflow `PR title` (`.github/workflows/pr-title.yml`, job `Title has a changelog type`)
executa `scripts/ci/check-pr-title.ts` em todo PR para `main` e reprova um título que não seja
`type(scope): summary` ou `type: summary`, com `!` opcional antes dos dois-pontos, um tipo da
lista abaixo, um resumo e nenhum espaço no início ou no fim. A falha mostra o título recebido e o
formato esperado. Os tipos são lidos do `cliff.toml` na hora da verificação, então os dois não
divergem: um parser que agrupa o tipo inteiro (`^feat`) o adiciona, enquanto um parser de skip
(`^chore\(release\)`) e um restrito a escopo (`^build\(deps\)`) não adicionam nada.

Tipos permitidos: `feat`, `fix`, `perf`, `refactor`, `security`, `migration`, `docs`, `test`, `ci`,
`build`, `style`, `chore`, `revert`.

O workflow faz checkout da branch base, não do head do PR, então um PR não afrouxa a verificação
nem adiciona um tipo ao `cliff.toml` para se aprovar. Um tipo novo passa a valer em títulos depois
que sua mudança está na `main`. Duas configurações do repositório ficam fora do workflow e decidem
se ele protege alguma coisa:

- O ruleset da `main` precisa exigir o contexto `Title has a changelog type` pelo nome. O workflow
  não faz parte de nenhum gate agregado, então uma verificação vermelha que não é exigida ainda
  faz merge.
- A configuração de título do squash precisa ser `PR_TITLE`. Com `COMMIT_OR_PR_TITLE`, o GitHub
  faz squash de um PR de commit único com o assunto desse commit, e o título não é o que entra.

## Canal canary

`.github/workflows/canary.yml` roda diariamente às 06:17 UTC e aceita
`workflow_dispatch` manual em `main`. O job `source` seleciona o último run
bem-sucedido de `ci.yml` por push em `main`, valida o SHA e resolve a versão
canary desse commit. A seleção congela ID, tentativa bem-sucedida, número
original do run, SHA, repositório e workflow; um rerun antigo não ultrapassa
um push mais novo. Reruns completos restauram o snapshot `source.json` original.

O seletor lista só os runs criados nos últimos 30 dias (`CANARY_SOURCE_WINDOW_DAYS`,
o valor de push de `publication_retention_days` em `ci.yml`). Os bundles de
distribuição de um run mais antigo já expiraram, então ele não pode ser promovido, e
listar todos os pushes bem-sucedidos crescia a cada merge até o limite de 1000
resultados da API. A janela é um filtro `created=>=` na listagem, e o `created_at`
do vencedor também é conferido contra ela. Se nada na janela qualifica, o erro a
nomeia: `expected a completed successful main push CI run created since <data ISO> |
received: none`. Runs indicados explicitamente, por `recover_source_run_id` ou por um
snapshot `source.json` restaurado, são lidos individualmente e não têm janela.

O job `approve` qualifica os produtores de validação e reutiliza os três
artefatos shipping desse CI, sem recompilar. Exige CI Gate, builder, seis smokes
nativos, container, análises CodeQL no mesmo SHA (as de Rust podem ser cobertas
por uma análise anterior da main) e Cargo Shim/Protocol quando relevantes. O seed de cache continua obrigatório pelo resultado do CI completo.
IDs imutáveis, digest ZIP, tentativa produtora e proveniência vinculam os bytes
ao manifesto original. Artefatos PR/light, expirados, ausentes ou conflitantes
falham; não há fallback de rebuild.

O código publicador executa na revisão confiável do workflow; os bytes da
aplicação vêm do CI selecionado. O recibo registra as duas revisões, manifesto,
horário original de build e qualificação. Checkout não muda claims de OIDC ou
proveniência. A política exige definições produtoras compatíveis; veja a
[qualificação em inglês](../../reference/canary-validation.md). Os jobs que
auditam os dois canais recebem `contents: write` no escopo do job para incluir
visibilidade dos drafts; os comandos de auditoria só leem. Apenas o publicador
GitHub altera releases, sem persistir credenciais de checkout.

Este repositório tem **releases imutáveis** habilitadas, então o canary não é
mais uma pre-release rolling: ele corta **uma release por commit verde**,
com tag `v<versão>` usando a versão com SHA que os binários reportam (ex.:
`v0.1.1-canary.abc1234`). Os assets não são mais renomeados para uma versão
rolling — mantêm o nome de build, por exemplo
`mangostudio-0.1.1-canary.abc1234-linux-x64.tar.gz`. A pre-release rolling
`v<root>-canary` publicada antes de 2026-09-16 fica congelada e imutável;
nada a republica, e hubs instalados a partir dela continuam resolvendo-a.
Consuma builds canary via npm ou pelos arquivos da pre-release mais recente:

```bash
# npm — a dist-tag `canary`; `latest` nunca é tocado
npm install -g mangostudio@canary

# GitHub Releases — os arquivos da pre-release canary mais recente e SHA256SUMS
gh release download --repo juliopolycarpo/mangostudio \
  "$(gh release list --repo juliopolycarpo/mangostudio --json tagName,isPrerelease \
    --jq 'map(select(.isPrerelease and (.tagName | test("-canary")))) | first | .tagName')"

# Um hub instalado — canary mais recente, ou um commit específico
mangostudio upgrade --canary
mangostudio upgrade --canary 1234abc
```

- **GitHub Releases** (`github-release-canary`): uma pre-release `v<versão>`
  por commit verde em `main`, com seus assets e `SHA256SUMS`. Releases antigas
  são podadas por `scripts/release/prune-canary-releases.ts` (mantém 14 por
  padrão), junto com suas tags — o ruleset `release tags` exclui
  `refs/tags/v*-canary.*`; qualquer outra tag `v*` continua sem poder ser
  apagada nem movida. A janela conta apenas releases publicadas: um upload
  interrompido nunca desaloja um build que os hubs ainda usam, e o draft que ele
  deixou para trás é apagado de qualquer forma.
- **npm** (`npm-canary`): `mangostudio@<versão>` na dist-tag `canary`, então
  `latest` nunca aponta para um canary.

Nada reconstrói mais uma tag canary a partir de uma versão: `install.sh
--canary`, `install.ps1 -Canary` e a verificação de atualização do hub sempre
resolvem a pre-release canary mais recente na lista de releases do GitHub.
Essa consulta é anônima por padrão e divide o limite de 60 requisições por hora
do IP. Defina `GITHUB_TOKEN` (ou `GH_TOKEN`, se a primeira não existir) e os dois
instaladores enviam `Authorization: Bearer <token>` somente a `api.github.com`;
os downloads dos assets nunca recebem o token. O hub lê as mesmas variáveis nas
próprias chamadas a `api.github.com` (a verificação de atualização estável e a
lista de releases canary usada pela verificação e por `mangostudio upgrade
--canary`) e restringe o cabeçalho a esse host: ele é descartado em um
redirecionamento para outro host e nunca vai para downloads de `github.com`. O
`mangostudio upgrade` entrega ao script embutido um arquivo já baixado, então o
script não faz chamada à API e não recebe as variáveis. Um hub iniciado com
`serve -d` só as enxerga se elas sobreviverem ao ambiente destacado, o que hoje
não acontece.

Os canais publicam de forma independente após aprovação. Antes de declarar
no-op, a verificação baixa os sete pacotes npm e compara arquivos, hashes e
permissões com o manifesto aprovado; também exige a tag fonte e todos os assets
imutáveis da release GitHub. Somente HTTP 404 prova ausência. Erros de rede,
registry ou API falham.

A recuperação publica apenas versões ausentes, plataformas antes do wrapper,
e repara somente as dist-tags `canary`. Todos os sete Trusted Publishers devem
usar `canary.yml`, environment `canary`, com **Allow npm dist-tag** habilitado.
Um draft GitHub compatível recebe apenas assets ausentes e só se torna público
quando o conjunto completo confere. Conflitos falham sem sobrescrever assets,
versões ou tags; `latest` permanece igual.

O grupo `canary-publish` serializa runs manuais e agendados com
`cancel-in-progress: false`. Cada publicador relê o estado externo antes de
escrever, inclusive em **Re-run failed jobs**, e recusa regressão ou divergência
de fonte. Uma versão antiga completa pode ser no-op superado se as sete tags
apontarem para a mesma versão descendente. Falha ou cancelamento pode deixar
publicação parcial; o resumo informa resultados e evidências, sem prometer rollback.

Snapshots de fonte, reservas de aprovação e os três bundles de publicação do
CI principal retêm por 30 dias desde sua produção; inputs temporários e bundles
de smoke retêm por sete dias. Todo job de aprovação bem-sucedido, inclusive
no-op e recuperação, preserva o arquivo original atestado. A release publicada
também carrega `promotion.json`, o bundle original de checksums do builder e o
arquivo original de aprovação, vinculados pelo `SHA256SUMS` atestado pelo
publicador. Isso permite verificar uma versão completa após os artefatos Actions
expirarem. Recuperar publicação parcial ainda exige os payloads originais
faltantes: se expiraram ou foram apagados, falha e exige nova versão fonte.
Reserva apagada nunca é substituída silenciosamente por outro build. Releases
superadas removidas pela janela de retenção não são recriadas por reruns antigos. Aliases rolling
legados `v<root>-canary` ficam fora da ordenação por SHA; releases com SHA
continuam exigindo imutabilidade e ancestralidade comprovada.

Ressalvas:

- `ghcr.io/juliopolycarpo/mangostudio:canary` e `:canary-<sha7>` não são mais
  atualizados. As tags GHCR canary existentes permanecem no registry até serem
  limpas manualmente. Releases por tag ainda publicam o conjunto completo de
  imagens Docker.
- O workflow não publica mais canaries no crates.io. Veja o
  [registro histórico de canary Cargo](#registro-histórico-de-canary-cargo); ele
  não prova resolução do canary mais recente hoje.
- Tags `v<version>-canary.<sha7>` continuam excluídas do trigger de release
  (`!v*-canary*`) como guarda para tags antigas ou manuais.

## Cortar uma release

Releases são orientadas por tag. A partir de um `main` atualizado:

1. Prepare a release — um comando faz bump de todos os manifests lockstep,
   regenera `CHANGELOG.md` com git-cliff e re-executa
   `check:versions --expect` como autoverificação:

   ```bash
   bun run release:prepare 0.2.0
   ```

2. Faça commit da árvore preparada como o commit de preparação da release
   (`cliff.toml` ignora commits `chore(release)`, então ele nunca reentra em um
   changelog futuro):

   ```bash
   git add -A && git commit -s -S -m "chore(release): v0.2.0"
   ```

3. Depois que esse commit entrar em `main` (pelo fluxo normal de PR), crie e
   faça push da tag (deve coincidir com a versão commitada):

   ```bash
   git tag -s v0.2.0 -m "v0.2.0"
   git push origin v0.2.0
   ```

Uma tag cujo commit não tenha a seção de changelog ou uma versão em lockstep
falha no job `prepare` antes de qualquer artefato ser produzido, apontando a
correção (`bun run release:prepare`). O mesmo job recusa liberar um commit que
não seja ancestral de `origin/main` ou cujo **job `Gate` agregado do `ci.yml`**
não tenha concluído com `success`. A verificação resolve a própria run de push em
`main` do `ci.yml` para o commit e lê seu job `Gate`. O contexto simples da API
`Gate` também é emitido por Cargo Shim e Protocol CI, então o contexto sozinho não
identifica o produtor. Push de tag não pode pular esse gate de proveniência, e um gate
ainda em execução também bloqueia —
espere o CI ficar verde em `main` antes de empurrar a tag. Só
**`workflow_dispatch`** pode definir `allow_unverified_source=true` como escape
deliberado (registrado como aviso no workflow); use quando a run de CI sumiu da
API mas o commit ainda é o da release, e mencione o bypass nas notas de release.

**Re-run failed jobs** é sempre seguro: jobs de canal são independentes — uma
falha nunca bloqueia as outras. Versões npm já publicadas são ignoradas, e um
re-run contra uma GitHub Release já publicada verifica os assets em vez de
reenviá-los — releases imutáveis não podem receber clobber. Para durabilidade
extra: artefatos de build retêm por
30 dias, o job `docker` retenta cada push multi-arch contra o artefato de
distribuição verificado, e o job `release-summary` (sempre executa) escreve uma
tabela ✅/❌ por canal mais o resultado de auth/provenance do npm e do crates.io.

O workflow executa 14 jobs: `prepare`, `build`, `verify-build`, `github-release`, `docker`,
`verify-image`, `npm-publish`, `homebrew`, `scoop`, `cargo-publish`,
`verify-release`, `verify-cargo`, `verify-homebrew` e
`release-summary`. Veja a
[versão em inglês](../../reference/releasing.md#cutting-a-release) para a tabela
completa de jobs e detalhes por canal (npm, Docker, Homebrew, Scoop, crates.io).

### Registro histórico de canary Cargo

O registro de publicação anterior a 2026-09-16 descrevia um launcher
`<root>-canary` publicado manualmente e uma pre-release GitHub `v<root>-canary`
congelada. É evidência histórica desse par versionado, não uma promessa de que
uma versão raiz atual tem crate canary ou de que o launcher resolve o canary mais
recente. O launcher constrói a URL da release a partir da própria versão exata
do crate e faz três tentativas totais de download (duas repetições); launchers
`*-canary` se comportam como os estáveis: uma instalação completa dessa versão
exata inicia sem nenhuma requisição, porque uma release nunca muda sob a sua
versão. Verifique o
registro e os assets correspondentes antes de usar um par antigo hoje.

### Disponibilidade dos scripts instaladores

A automação atual prepara `install.sh` e `install.ps1` em `release-assets/` e os
inclui em `SHA256SUMS`; isso não prova sua presença em releases antigas.
Em 2026-10-22, a estável mais recente `v0.1.1` não tem esses scripts, então as URLs
`releases/latest/download/install.*` falham. Use os pacotes ou arquivos manuais do
README até existir um par script/arquivo publicado e compatível. Espelhos do site
exigem a mesma verificação funcional; HTTP bem-sucedido é insuficiente.

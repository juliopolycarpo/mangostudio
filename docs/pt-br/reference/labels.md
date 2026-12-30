# Labels de Classificação

Todo pull request precisa carregar pelo menos uma label `area:` ou `type:`, e toda issue deve
carregar exatamente uma label `type:` mais uma label `status:`. Esta página é a taxonomia
completa por trás dessas regras.

## O que é aplicado por quem

[`.github/labeler.yml`](../../../.github/labeler.yml) é o mapa canônico de globs de arquivos
alterados para labels. O workflow `Labeler` executa o job `label`, chamado
`Apply path-based labels`; seu step `Verify classification labels` falha um PR sem label
`area:` ou `type:`. O contexto obrigatório da API em `main` é `Apply path-based labels`, não
o nome do step — veja [`ci.md`](./ci.md#proteção-de-branch--checks-obrigatórios).

A cada push em um PR de outro autor que não o Dependabot, o workflow remove as labels
definidas no mapa quando nenhum arquivo alterado continua correspondendo a elas. Com 3.000
ou mais arquivos alterados, o labeler deixa de adicionar e remover labels por caminho, pois
a lista do GitHub pode estar incompleta. Se o PR não tiver classificação, adicione uma label
`area:` ou `type:` manualmente e execute o check novamente. Labels fora
do mapa, incluindo tipos atribuídos apenas manualmente, permanecem intactas. PRs do Dependabot
mantêm suas labels de ecossistema configuradas, que podem classificar atualizações de
dependências além do mapa de arquivos alterados.

O roteamento de donos do PR roda como um step posterior do mesmo job (uma espera por runner por
push, não duas): atribui o autor e solicita review de quem já commitou nos arquivos alterados
pelo PR (histórico da branch base), então não precisa de configuração de dono por label. Ele
ignora PRs em draft, roda de novo em `ready_for_review` e usa `continue-on-error`: uma falha de
roteamento aparece como annotation de aviso e nunca reprova `Apply path-based labels`.

Em issues, labels `area:` são opcionais, mas encorajadas quando a área afetada é clara — elas
carregam o mesmo sinal de roteamento que em PRs. O workflow `issue-triage.yml` aplica a parte
`type:`/`status:`: adiciona `status: needs triage` na abertura quando nenhuma label `status:`
está presente, e aplica `status: needs author` mais um comentário único quando uma issue
**aberta** tem zero ou várias labels `type:`. Issues fechadas são deixadas em paz para que a
limpeza de labels não gere novas cobranças.

## `area:` (onde)

- `area: build` — `scripts/**`, `.mango/**`, `apps/api/src/lib/{config,runtime-paths}.ts`, `tsconfig*.json`, `turbo.jsonc`, `cliff.toml`, `Cargo.{toml,lock}` da raiz, `.cargo/**`, `rust-toolchain.toml`, `.bun-version`, `Dockerfile*`, `.dockerignore`
- `area: cli` — `apps/api/src/cli/**`, `apps/api/src/index.ts`, `apps/api/src/server/**`, `apps/api/src/lib/{server-state,mango-paths}.ts`, `crates/mangostudio-launcher/**`, `packages/cli/**`
- `area: tooling` — `bunfig.toml`, `lefthook.yml`, `.editorconfig`, `.gitattributes`, `.gitmessage`, `.gitignore`, `.vscode/**`, `.zed/**`, `knip.json`, `rustfmt.toml`, `.claude/**`, `.cursor/rules/**`, `.agents/skills/**`
- `area: db` — `apps/api/src/db/**`
- `area: docs` — `docs/**`, `*.md` na raiz e em qualquer app, pacote, crate ou em `scripts/`, `LICENSE`, `.github/**/*.md`, templates de issue/PR
- `area: frontend` — `apps/frontend/**`
- `area: api` — `apps/api/**`
- `area: shared` — `apps/shared/**`
- `area: runtime` — contratos e implementações de hub/runtime, incluindo a especificação, os SDKs e os scripts do protocolo; [o bloco `area: runtime`](../../../.github/labeler.yml) mantém os globs exatos
- `area: git` — `apps/api/src/modules/{git,github}/**`, `apps/frontend/src/features/workspace/**`, `apps/shared/src/{git,github}/**`
- `area: auth` — entrypoints de auth + `tests/browser-smoke/auth-flow.spec.ts`
- `area: chat` — `apps/api/src/modules/{chats,messages}/**`, `apps/frontend/src/features/chat/**`, `apps/shared/src/chat/**`
- `area: generation` — `apps/api/src/modules/generation/**`, `apps/frontend/src/features/generation/**`, `apps/frontend/src/services/generation-service.ts`, `apps/shared/src/generation/**`
- `area: gallery` — API de imagens geradas + storage + galeria no frontend
- `area: providers` — adaptadores de provider, `apps/shared/src/catalog/**`, hook do catálogo de modelos
- `area: connectors` — módulos de connector, secret store, `apps/shared/src/connectors/**`
- `area: settings` — módulos de settings de app/provider/tool + settings no frontend
- `area: tools` — registro de tools, settings de tools, `apps/shared/src/tool-settings/**`
- `area: skills` — `apps/api/src/modules/skills/**`, `apps/frontend/src/features/settings/skills/**`, `apps/shared/src/skills/**`
- `area: mcp` — `apps/api/src/services/mcp/**`, `apps/api/src/modules/mcp-servers/**`, `crates/mangostudio-runtime-cold/src/mcp/**`, `apps/frontend/src/features/settings/mcp/**`, `apps/shared/src/mcp/**`
- `area: i18n` — `apps/shared/src/i18n/**`
- `area: components` — `apps/frontend/src/components/**`

## `type:` (o quê)

- `type: ci` — `.github/{workflows,actions,codeql,labeler.yml,dependabot.yml,CODEOWNERS,release-allowed-signers}`
- `type: dependencies` — `package.json`, `bun.lock`, `deny.toml`, `patches/**` (também aplicada automaticamente pelo Dependabot nos ecossistemas `bun`, `github-actions`, `cargo` e `docker`)
- `type: test` — `**/*.{test,spec}.{ts,tsx}`, `scripts/tests/**`, `tests/**`, `playwright*.config.ts`, `.config/nextest.toml`
- `type: refactor` — manual, espelha o tipo `refactor` de Conventional Commit
- `type: perf` — manual, espelha o tipo `perf` de Conventional Commit
- `type: docs` — manual, espelha o tipo `docs` de Conventional Commit
- `type: security` — manual, mudanças sensíveis a segurança
- `type: hardening` — manual, trabalho defensivo que fecha uma classe de bugs
- `type: chore` — manual, manutenção que não se encaixa em nenhum outro tipo
- `type: bug`, `type: feature`, `type: migration`, `type: question` — manual / padrões dos templates de issue

## `ci:` (como o CI executa)

Aplicada manualmente em um pull request; nenhum glob e nenhum workflow a aplica, e ela não
conta como classificação `area:` ou `type:`. Crie-a uma vez nas configurações de labels do
repositório antes do primeiro uso.

- `ci: full` — restaura o conjunto completo de lanes em um pull request do Dependabot, que de outra forma roda um conjunto leve cujos gates se recusam a liberar o merge. Adicione-a e comente `@dependabot rebase`; se o Dependabot responder que o pull request já está atualizado, use `@dependabot recreate` ou "Re-run all jobs" em CI, Cargo Shim e Protocol CI. Veja [`ci.md`](./ci.md#conjunto-leve-de-lanes-para-pull-requests-do-dependabot)

## `status:` (somente issues)

Issues carregam exatamente uma label `status:`. Nenhum glob aplica essas labels — o
`issue-triage.yml` semeia a primeira e os mantenedores a movem manualmente a partir daí.

- `status: needs triage` — padrão na abertura (templates de issue e o backstop do `issue-triage.yml`)
- `status: needs author` — aguardando o autor; também aplicada automaticamente quando uma issue aberta tem zero ou várias labels `type:`
- `status: accepted` — triada e aceita, ainda não iniciada
- `status: in progress` — em desenvolvimento ativo
- `status: blocked` — aceita, mas aguardando algo externo

## Adicionar ou mover uma label

Mantenha novas labels e mudanças de glob em sincronia entre `.github/labeler.yml`,
`.github/dependabot.yml` e esta página. `scripts/tests/labeler.unit.test.ts` garante que o
conjunto de labels `area:`/`type:` documentado aqui é igual ao definido em `.github/labeler.yml`
(mais as labels manuais acima), então uma label adicionada em um lugar e não no outro falha o
teste pelo nome. O texto dos globs em cada item, a seção `ci:` e a lista de `status:` **não**
são verificados — mantenha-os corretos manualmente. `scripts/lib/lane-mode.ts` é dono do nome
`ci: full`; `lane-mode.unit.test.ts` confere que as duas versões desta página o escrevem.

## Relacionado

- Checks obrigatórios e gates agregados: [`ci.md`](./ci.md)
- Fluxo de contribuição: [`../guides/contributor-quickstart.md`](../guides/contributor-quickstart.md)

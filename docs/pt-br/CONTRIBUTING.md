# Contribuindo com o MangoStudio

Obrigado pelo seu interesse em contribuir com o MangoStudio!

> 🇺🇸 [Read in English](../../.github/CONTRIBUTING.md)

## Pré-requisitos

- [Bun](https://bun.sh/) na versão exata de [`.bun-version`](../../.bun-version) —
  selecione a [release oficial correspondente](https://github.com/oven-sh/bun/releases)
- Rust 1.100.0 ou mais recente via [rustup](https://rustup.rs/) — `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`. O hub inicia o
  Local como o `mangostudio-runtime` construído com cargo; o `bun run dev` o compila antes, e o
  `rust-toolchain.toml` fixa a versão
- Git com assinatura de commits configurada (veja [Diretrizes de Commit](#diretrizes-de-commit))

`.bun-version`, `packageManager` e `@types/bun` usam a mesma versão do Bun. Veja [`docs/reference/tooling.md`](../reference/tooling.md#bun).

## Configuração do Ambiente

```bash
# Clone o repositório
git clone <repo-url>
cd mangostudio

# Instale todas as dependências do workspace
bun install

# Copie e configure
mkdir -p ~/.mango
# -n preserva uma configuração que você já tenha
cp -n .mango/config.toml.example ~/.mango/config.toml
cp -n .mango/.env.example ~/.mango/.env
# Edite ~/.mango/.env e adicione suas chaves de API
```

O [quickstart de contribuição](./guides/contributor-quickstart.md) traz os mesmos passos para PowerShell.

## Fluxo de Desenvolvimento

```bash
# Inicia o servidor de dev (API e frontend em :3001)
bun run dev
```

## Mapa da Documentação

- [`../README.md`](../README.md) — índice completo e [fallbacks em inglês](../README.md#portuguese-coverage-and-english-fallbacks)
- [`guides/contributor-quickstart.md`](guides/contributor-quickstart.md) — caminho mais curto para começar a contribuir
- [`reference/testing.md`](reference/testing.md) — taxonomia de testes, runners e regras de suporte
- [`reference/agent-playbooks.md`](reference/agent-playbooks.md) — mapa de arquivos por feature e áreas com fallback
- [Build do frontend](../architecture/frontend-build.md) e [Mango Protocol](../protocol/README.md) — inglês
- [Automação de segurança](../../.github/CONTRIBUTING.md#security-automation) — inglês; CodeQL, Dependency Review e Dependency Audit

## Padrões de Código

Consulte [`AGENTS.md`](../../AGENTS.md) para o guia completo de estilo, convenções de nomes, regras de i18n e diretrizes de testes. Pontos principais:

- TypeScript em todo o projeto — nenhum arquivo `.js` puro
- Indentação de 2 espaços, aspas simples, ponto e vírgula
- Todas as strings visíveis ao usuário devem vir de `@mangostudio/shared/i18n` — nunca codifique texto diretamente
- Hooks que contêm JSX devem usar a extensão `.tsx`
- Arquivos `CLAUDE.md` com `@imports`
- Agentes de IA: use [`AGENTS.md`](../../AGENTS.md) como fonte de orientações agnósticas
- Extras só do Cursor (incluindo notas da VM Cursor Cloud) ficam em
  [`.cursor/rules/`](../../.cursor/rules/). Não duplique `AGENTS.md` lá; o Cursor já carrega
  esse arquivo automaticamente.

## Executando os Testes

```bash
# Qualidade de código
bun run check

# Todas as suítes
bun run test

# Apenas unitários
bun run test --unit

# Apenas integração
bun run test --integration

# Setup end-to-end, depois teste
bun run test:e2e:setup
bun run test --e2e
```

## Checks e Verificação de Tipos

```bash
bun run check
```

Inclui Bun lint/fmt, verificação de ciclos de importação e verificação de tipos TypeScript em todos os workspaces. Veja `bun run check --help` e [`scripts/check.ts`](../../scripts/check.ts) para o contrato completo do comando, incluindo verificações de código não utilizado, contratos gerados, lockfile e protocolo. O lint usa regras e exclusões em `bunfig.toml`; o scan de ciclos continua separado para incluir imports de tipos e arquivos gerados ou ignorados pelo Git.

## Build

```bash
bun run build
```

Gera o build do frontend com `Bun.build()` (`apps/frontend/build.ts`) por padrão. Use `bun run build --binary` para binários standalone.

## Diretrizes de Commit

Este projeto usa [Conventional Commits](https://www.conventionalcommits.org/). Todo commit deve ser assinado pelo backend configurado no Git (incluindo SSH ou GPG) e incluir um sign-off:

```bash
git commit -S -s -m "feat(scope): short imperative summary"
```

Configure a chave e o backend de assinatura no Git antes de fazer commit. `-S` usa essa configuração; `-s` adiciona o sign-off DCO a partir da sua identidade do Git. Deixe o Git gerar o trailer.

Tipos comuns: `feat`, `fix`, `chore`, `test`, `docs`, `refactor`, `ci`.

Mantenha cada commit com escopo único. Prefira vários commits pequenos a um único commit grande.

**Todas as mensagens de commit devem ser escritas em inglês.**

## Template de Mensagem de Commit

Configure o Git para pré-preencher o editor de commit com o template do projeto:

```bash
git config commit.template .gitmessage
```

Esta é uma configuração local única. O template está em `.gitmessage` na raiz do repositório.

## Processo de Pull Request

1. Crie um branch a partir de `main` com um nome descritivo (ex: `feat/add-gallery-empty-state`).
2. Execute a suíte de validação completa localmente antes de fazer push:
   ```bash
   bun run check && bun run test
   # Sequência local de checks, cobertura e build:
   bun run verify
   ```
   `verify` executa `check → test --coverage → build --all` e para na primeira falha. A fase de cobertura omite os testes TypeScript do protocolo; adicione `bun run protocol:test --ts-only`. Rust, validação completa do protocolo e smoke hospedado continuam separados; siga o [checklist de validação](reference/testing.md#checklist-de-verificação) da área afetada.
3. Abra um PR contra `main` e preencha o template de PR.
4. PRs exigem que todas as verificações de CI passem antes do merge.
5. Screenshots ou GIFs são obrigatórios para mudanças de UI.

## Migrações de Banco de Dados

Se sua mudança exigir uma migração de schema, adicione o arquivo de migração em `apps/api/src/db/migrations/`, importe e liste-o no `index.ts` dessa pasta e verifique que ele é aplicado corretamente:

```bash
DATABASE_PATH=:memory: bun run --filter @mangostudio/api migrate
```

No PowerShell:

```powershell
$env:DATABASE_PATH = ':memory:'
bun run --filter @mangostudio/api migrate
Remove-Item Env:DATABASE_PATH
```

`:memory:` aplica todas as migrações a um banco vazio e não guarda nada. Sem `DATABASE_PATH`, o comando migra o seu próprio banco, por padrão `~/.mango/database.sqlite`, que um código mais antigo passa a recusar.

## Segurança

Nunca faça commit de arquivos `.env` populados ou chaves de API. O `GEMINI_API_KEY` é acessado apenas no lado do servidor e não deve ser exposto ao bundle do frontend.

Se você descobrir uma vulnerabilidade de segurança, por favor reporte-a de forma privada em vez de abrir uma issue pública.

# Início Rápido Para Contribuidores

Use este guia quando quiser o caminho mais curto entre o clone do repositório e uma alteração validada.

## 1. Configuração

Você precisa do [Bun](https://bun.sh/) na versão de [`.bun-version`](../../../.bun-version)
(selecione a [release oficial correspondente](https://github.com/oven-sh/bun/releases))
e do Rust 1.100.0 ou mais recente instalado pelo
[rustup](https://rustup.rs/) (`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`).
O hub inicia o Local como o binário `mangostudio-runtime` compilado pelo cargo, e o
`rust-toolchain.toml` fixa a versão que o rustup instala no primeiro build.

```bash
git clone <repo-url>
cd mangostudio
bun install
```

Configuração local opcional:

```bash
mkdir -p ~/.mango
# -n preserva uma configuração que você já tenha
cp -n .mango/config.toml.example ~/.mango/config.toml
cp -n .mango/.env.example ~/.mango/.env
```

No PowerShell:

```powershell
New-Item -ItemType Directory -Force "$HOME\.mango" | Out-Null
if (-not (Test-Path "$HOME\.mango\config.toml")) {
  Copy-Item .mango\config.toml.example "$HOME\.mango\config.toml"
}
if (-not (Test-Path "$HOME\.mango\.env")) {
  Copy-Item .mango\.env.example "$HOME\.mango\.env"
}
```

O exemplo não traz um auth secret. `bun run dev` gera um na primeira vez que você o executa em um
terminal e pergunta onde guardá-lo.

## 2. Rodar A Aplicação

```bash
bun run dev
```

Ele executa `cargo build -p mangostudio-runtime --locked` antes, para que o Local tenha um binário para
iniciar; defina `MANGOSTUDIO_RUNTIME_BINARY` para usar um que você já compilou. Os testes da API
que alcançam o Local precisam do mesmo binário.

Ele usa o seu próprio `~/.mango`, com seus chats e configurações. Depois que uma branch com uma
migração nova rodou ali, um código mais antigo recusa o banco; o [guia de backup](../operations/backup.md#cópias-do-banco-feitas-antes-de-uma-atualização) explica
como restaurar a cópia feita antes da migração, que não tem o que você escreveu desde então.

URLs locais padrão:

- App e API: `http://localhost:3001`

Nada observa o frontend. Depois de editar um arquivo do frontend, reconstrua e atualize o
navegador — não há HMR, então a atualização é necessária de qualquer forma:

```bash
bun run --filter @mangostudio/frontend build
```

## 3. Saber Por Onde Começar

- Leia [`../../../AGENTS.md`](../../../AGENTS.md) para regras e roteamento do repositório.
- Use [`../reference/agent-playbooks.md`](../reference/agent-playbooks.md) quando precisar de um mapa de arquivos por feature.
- Use [`../reference/testing.md`](../reference/testing.md) antes de adicionar ou alterar comportamento.
- Use [`../architecture/overview.md`](../architecture/overview.md) para o layout dos workspaces e módulos.

## 4. Git Hooks

Um hook [lefthook](https://github.com/evilmartians/lefthook) de pre-commit é instalado automaticamente durante `bun install`. Ele executa estas verificações em cada commit:

| Verificação     | Gatilho      | Arquivos alvo                    | Impede o commit em caso de                                           |
| --------------- | ------------ | -------------------------------- | -------------------------------------------------------------------- |
| Bun lint        | `pre-commit` | JavaScript e TypeScript          | Erros de lint                                                        |
| Bun fmt         | `pre-commit` | Código e documentação suportados | Erros de formatação                                                  |
| Checks afetados | `pre-commit` | Todos os arquivos staged         | Erros de validação dos workspaces e checks relevantes do repositório |

Arquivos formatados são re-adicionados ao stage automaticamente. O comando de checks afetados
é `bun run check --staged --skip-format`: executa lint, ciclos de importação e tipos dos
workspaces, além de checks relevantes do repositório. A formatação fica com os hooks anteriores;
Dockerfiles não são formatados. A etapa de checks afetados é ignorada durante merge ou rebase.
[`lefthook.yml`](../../../lefthook.yml) define a configuração dos hooks.

## 5. Comandos Comuns

```bash
bun run check
bun run test
bun run verify   # sequência local: check → test --coverage → build --all
bun run build
```

O primeiro `bun run check` de cada checkout ou worktree precisa de rede: ele baixa do GitHub as
ferramentas fixadas de lint de workflows para `.mango/artifacts/tools/`.

`verify` omite a suíte de testes TypeScript do protocolo na fase de cobertura; adicione
`bun run protocol:test --ts-only`. Rust, checks completos do protocolo e smoke hospedado têm
comandos separados no [checklist de validação](../reference/testing.md#checklist-de-verificação).

Lanes direcionadas:

```bash
bun run test --unit
bun run test --integration
bun run test:e2e:setup  # instala Chromium antes do primeiro e2e
bun run test --e2e
bun run check --staged    # apenas workspaces afetados pelos arquivos staged
bun run fix --staged      # correção automática apenas nos workspaces afetados
```

## 6. Fluxo Diário

1. Comece pela rota, componente, hook, serviço ou contrato mais próximo.
2. Expanda uma camada por vez em vez de ler o repositório inteiro.
3. Mantenha as alterações focadas em uma preocupação.
4. Rode `bun run check` após cada conjunto de mudanças.
5. Antes do handoff ou PR, rode `bun run verify` (ou `bun run check && bun run test` para uma passagem mais leve).

## 7. Documentos Relacionados

- [`../../../.github/CONTRIBUTING.md`](../../../.github/CONTRIBUTING.md) para política de contribuição e regras de commit
- [`../reference/api.md`](../reference/api.md) para o mapa de endpoints
- [`../operations/deployment.md`](../operations/deployment.md) para builds standalone

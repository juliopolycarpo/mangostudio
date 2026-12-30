# Deploy

O MangoStudio pode ser implantado como binários standalone específicos por plataforma com assets do frontend embutidos.

## Docker

Imagens de release são publicadas no GitHub Container Registry. A imagem padrão
usa Debian Bookworm; imagens Alpine usam o sufixo `-alpine`:

```bash
# Uma vez só. Guarde este arquivo: o container não inicia sem o segredo, e um segredo novo
# desconecta todos.
(umask 077 && echo "BETTER_AUTH_SECRET=$(openssl rand -base64 32)" > mangostudio.env)

docker run -d --name mangostudio \
  -p 3001:3001 \
  -v mango-data:/data \
  --env-file mangostudio.env \
  -e GEMINI_API_KEY="sua-chave" \
  ghcr.io/juliopolycarpo/mangostudio:0.1.0

# Parar. Os segundos a mais deixam uma resposta em andamento terminar.
docker stop -t 20 mangostudio
```

Com Compose:

```yaml
services:
  mangostudio:
    image: ghcr.io/juliopolycarpo/mangostudio:0.1.0
    stop_grace_period: 20s
    ports:
      - "3001:3001"
    volumes:
      - mango-data:/data
    environment:
      BETTER_AUTH_SECRET: ${BETTER_AUTH_SECRET:?coloque no .env ao lado deste arquivo}
      GEMINI_API_KEY: ${GEMINI_API_KEY:-}

volumes:
  mango-data:
```

O Compose lê o `.env` ao lado do arquivo. Escreva ali `BETTER_AUTH_SECRET=<valor>` uma vez e guarde.

Para atualizar, baixe a imagem nova, pare e remova o container e execute-o de novo com o mesmo
volume e o mesmo segredo (`docker pull`, `docker stop -t 20 mangostudio`, `docker rm mangostudio`).
Com Compose, troque a tag e execute `docker compose up -d`. Uma versão nova pode alterar o banco ao
iniciar, e uma versão antiga não abre o banco alterado. Voltar para uma tag antiga exige então
repor a cópia que o hub salvou antes da alteração, em `/data/.mango/database-copies`. Veja
[as cópias do banco feitas antes de uma atualização](backup.md#cópias-do-banco-feitas-antes-de-uma-atualização).

A imagem define `HOME=/data`, então os arquivos de runtime padrão ficam no volume
montado (`/data/.mango/…`). O container escuta em todas as interfaces, e a primeira
conta é de quem abrir o hub primeiro: abra-o e crie a sua logo após o `docker run`.
Para aceitar mais contas, use `-e ALLOW_SIGN_UP=true` (veja [Contas](#contas)). Após o primeiro push no GHCR, pode ser necessário
alterar a visibilidade do pacote para **public** nas configurações do GitHub.

## Deploy manual de binário

Para instalação bare-metal sem gerenciador de pacotes, baixe o arquivo de
plataforma e `SHA256SUMS` do
[GitHub Releases](https://github.com/juliopolycarpo/mangostudio/releases/latest)
e verifique antes de extrair:

```bash
VERSION=0.1.0
PLATFORM=linux-x64
curl -LO "https://github.com/juliopolycarpo/mangostudio/releases/download/v${VERSION}/SHA256SUMS"
curl -LO "https://github.com/juliopolycarpo/mangostudio/releases/download/v${VERSION}/mangostudio-${VERSION}-${PLATFORM}.tar.gz"

grep "mangostudio-${VERSION}-${PLATFORM}.tar.gz" SHA256SUMS | sha256sum -c -
# Crie o destino antes de tar -C (sudo é necessário para /opt).
sudo install -d -m 0755 /opt/mangostudio
sudo tar -xzf "mangostudio-${VERSION}-${PLATFORM}.tar.gz" -C /opt/mangostudio
```

Arquivos Windows usam `.zip` (`windows-x64`, `windows-arm64`). Nomes e layout
estão documentados em
[`docs/reference/releasing.md`](../../reference/releasing.md#release-asset-naming).

## Build De Produção

```bash
bun run build:binary # build nativo para o SO, arquitetura e libc deste host
# Fallback explícito de compilação cruzada em bytecode, com os 8 runtimes Rust prontos:
bun run build:binary --compiler bytecode --runtime-dir .mango/runtime-prebuilt
```

O build nativo compila o hub com AOT do Bun, remoção de recursos não usados do runtime,
minificação em produção, ESM e source maps externos. Ele embarca o frontend em
`.mango/out/<platform>/mangostudio` e coloca o `mangostudio-runtime` construído com cargo ao
lado. Um `--platform` diferente do host falha antes do trabalho de frontend ou runtime,
mesmo com `--runtime-dir`.

`--runtime-dir <dir>` fornece `<dir>/<platform>/mangostudio-runtime[.exe]`; sem ele, cargo
constrói o runtime local. A compilação cruzada exige `--compiler bytecode` e um runtime
pré-construído para cada alvo solicitado. Sem `--platform`, o modo bytecode seleciona os
8 alvos. Veja [releasing.md](../reference/releasing.md#como-o-binário-do-runtime-é-construído).

Para um frontend preparado, `--reuse-frontend` exige `apps/frontend/dist/build-info.json`
do mesmo HEAD limpo e modo de build, com `gitDirty: false`. Ele preserva o horário original
do build e regenera os caminhos absolutos de embed no host atual.

## Alvos De Plataforma

| Plataforma         | Arquitetura | Variante      |
| ------------------ | ----------- | ------------- |
| `linux-x64`        | x86_64      | glibc         |
| `linux-x64-musl`   | x86_64      | musl (Alpine) |
| `linux-arm64`      | ARM64       | glibc         |
| `linux-arm64-musl` | ARM64       | musl (Alpine) |
| `windows-x64`      | x86_64      | —             |
| `windows-arm64`    | ARM64       | —             |
| `darwin-x64`       | x86_64      | —             |
| `darwin-arm64`     | ARM64       | —             |

## Layout Do Binário

```
.mango/out/linux-x64/
  ├── mangostudio          # Hub compilado com Bun (frontend embarcado)
  ├── mangostudio-runtime  # Runtime construído com cargo; iniciado como Local
  ├── run.sh               # Script auxiliar de inicialização
  └── README.md            # Notas da plataforma
```

O binário serve a SPA do frontend embarcada. Rotas da API são servidas sob `/api/`, e rotas SPA fazem fallback para `index.html`.

Os dois binários são uma unidade: o hub inicia o `mangostudio-runtime` ao lado do próprio
executável, e o handshake do protocolo recusa um runtime de outra versão. Mantenha os dois
juntos ao copiar um build e atualize ambos de uma vez.

## Requisitos Do Binário Do Runtime

O runtime é um binário Rust nativo, sem interpretador nem runtime compartilhado para instalar:

- **Linux glibc** (`linux-x64`, `linux-arm64`): glibc 2.17 ou mais novo, o mesmo piso do hub.
- **Linux musl** (`*-musl`): o runtime é linkado estaticamente e não precisa de pacotes extras. O
  hub é um binário compilado pelo Bun que linka `libstdc++` dinamicamente, então um Alpine puro
  precisa de `apk add libstdc++` antes de executar o hub do arquivo `*-musl` correspondente.
  Use a [extração manual](#deploy-manual-de-binário); a estável mais recente `v0.1.1`
  não tem assets de scripts instaladores (verificado em 2026-10-22).
- **Windows**: o runtime C do MSVC é linkado estaticamente, então o Visual C++ Redistributable
  não é necessário.
- **macOS**: um binário por arquitetura (`darwin-x64`, `darwin-arm64`).

`mangostudio-runtime --version` imprime só a versão da release; `mangostudio doctor` e o
provisionamento WSL/SSH a comparam com a do hub. Todo asset da release, inclusive os binários
crus do runtime, está no `SHA256SUMS`, e o `SHA256SUMS` tem uma attestation de proveniência de
build:

```bash
gh attestation verify SHA256SUMS --repo juliopolycarpo/mangostudio
```

Veja [releasing.md](../reference/releasing.md#como-o-binário-do-runtime-é-construído) para
como cada alvo é construído e verificado.

## Configuração

### Um arquivo que o hub não consegue usar

O hub não inicia com um `config.toml` que não consegue ler ou interpretar, e o mesmo vale para um
`.env` ao lado dele que não consegue ler. O erro informa o arquivo, a linha e o motivo. Um arquivo
ausente não é problema. Um tipo errado também impede o início nas chaves que decidem quem entra,
onde o hub escuta e qual banco ele abre: tudo em `[security]`, `server.host`, `server.port`,
`database.path`, `auth.secret`, `auth.url` e `terminal.enabled`. Nas demais chaves o hub usa o
padrão e avisa na saída de início e no `mangostudio doctor`. Chaves desconhecidas são aceitas.

Enquanto o arquivo não puder ser carregado:

- `serve`, `restart`, `upgrade`, `setup`, `backup`, `env`, `library`, `service install`, `start` e
  `restart`, e `reset-password` sem um hub em execução, recusam.
- `doctor`, `status`, `logs`, `stop`, `killserver`, `open`, `version`, `help`, `service status`,
  `stop` e `uninstall` continuam funcionando.
- `upgrade --rollback` instala a versão anterior e não reinicia o hub.
- Um hub já em execução mantém os valores que carregou. Ele não grava no arquivo e se recusa a
  reiniciar ou instalar o serviço pela página da máquina.

### Caminhos

`~` é a pasta pessoal do usuário que executa o hub. O binário standalone resolve um caminho relativo
a partir da pasta do `config.toml`; um checkout do código resolve a partir da raiz do repositório.
Versões anteriores resolviam a partir de `/` no binário e não expandiam `~`. Quando só o local
antigo tem os dados, o hub continua usando esse local e avisa no início.

### Contas

Uma conta pode rodar comandos na máquina do hub como o usuário de sistema do hub, então um hub
não aceita contas novas de qualquer um que o alcance. A primeira conta sempre pode ser criada.
Depois dela, o cadastro fica fechado: a página de login diz isso e a API responde 403 com o código
`SIGN_UP_CLOSED`. As contas que já existem não são afetadas.

**Mudança de padrão incompatível:** versões anteriores aceitavam qualquer pessoa. Para permitir
mais contas, abra o cadastro com `ALLOW_SIGN_UP=true` (ambiente ou `.env`) ou no config.toml, e
reinicie o hub:

```toml
[security]
allowSignUp = true
```

Desligue de novo depois que elas se cadastrarem.

Quem esqueceu a senha volta a entrar com
[`mangostudio reset-password`](../reference/cli.md#reset-password) na máquina do hub.

Um hub que escuta além do loopback e não tem nenhuma conta mostra um aviso ao iniciar, porque quem
o abrir primeiro fica com a primeira conta. Crie a sua antes de expor o hub: inicie-o uma vez em
`localhost`, cadastre-se e reinicie-o com o host público.

#### Excluir um chat ou uma conta

Uma exclusão apaga primeiro as linhas e depois os arquivos que só elas nomeavam: anexos, imagens
geradas que nada mais referencia e as cópias guardadas para desfazer alterações. O hub grava esses
nomes junto com a exclusão, então um hub que para no meio remove os arquivos ao iniciar. Um arquivo
que ele não consegue remover, como um aberto por outro programa, é tentado de novo na próxima
exclusão ou início, e o log mostra `not_removed_yet`.

#### Excluir uma conta

Configurações > Conta exclui a conta depois de pedir a senha dela. O hub para o que a conta tem em
execução e remove chats, imagens geradas, anexos, checkpoints, configurações, sessões, chaves de
API, chaves de provedores guardadas (chaveiro, config.toml e `.env`) e máquinas com seus
pareamentos. Enquanto isso nada novo começa para a conta, e o hub espera as requisições que já
estava atendendo, como um conector sendo adicionado; se uma não terminar em 20 segundos, a conta
fica e você pode excluí-la de novo.

Quando uma chave guardada não pode ser removida, por exemplo porque o chaveiro está bloqueado, o hub
avisa e mantém a conta; exclua de novo depois de resolver isso. Os conectores removidos antes disso
continuam removidos. O hub não registra se um servidor MCP tem segredos no chaveiro. Se o chaveiro
não responde, como em uma máquina que não tem um, a conta é excluída, e o hub guarda os nomes dessas
entradas e tenta removê-las cada vez que inicia.

Depois de uma queda, ou a conta ainda existe e pode ser excluída de novo, ou já se foi e o hub
remove ao iniciar o que sobrou.

O texto de uma linha excluída fica no arquivo do banco até que algo seja gravado por cima. Por isso,
depois da exclusão, o hub grava por cima dele e do que chats excluídos antes deixaram ali. Com até
128 MB de dados isso é um passo só, e ninguém é atendido enquanto ele dura: cerca de 1,3 segundo com
100 MB em um SSD. Em um banco maior, o hub grava por cima do espaço livre, um megabyte por vez, e
atende requisições nos intervalos: menos de 2 segundos para uma conta de 100 MB em um banco de 1 GB.
Nesse caso podem restar fragmentos de mensagens excluídas entre as linhas de outras contas. Para
remover também esses, pare o hub e rode `sqlite3 ~/.mango/database.sqlite VACUUM`: cerca de 12
segundos por GB, com tanto espaço livre em disco quanto o banco ocupa. Se o hub parar antes de
terminar, ele continua ao iniciar.

Ficam:

- Repositórios, worktrees e arquivos da biblioteca, com os backups que o hub fez deles.
- O runtime em outras máquinas. Ele é recusado quando se conecta de novo. Para removê-lo, exclua o
  ambiente com a opção de remover o runtime antes de excluir a conta.
- Conectores compartilhados pelo hub inteiro: chaves no config.toml ou no `.env` que ninguém
  adicionou pelo navegador.
- Imagens enviadas pelo antigo `POST /upload`, porque o hub não registra quem as enviou.
- Logins de CLIs de fornecedores, que pertencem à conta do sistema operacional.
- Backups feitos antes e qualquer outra cópia do arquivo do banco, como um snapshot do disco. O hub
  também não grava por cima dos blocos de disco dos arquivos que remove.
- Os arquivos de log do hub.
- As cópias em `database-copies`, salvas antes de atualizações, enquanto o hub tem outras contas:
  elas precisam dessas cópias para voltar a uma versão anterior. Atualizações seguintes as
  substituem. Excluir a última conta apaga as cópias.

Quando a última conta é excluída, o cadastro abre de novo apenas em um hub que só a própria máquina
alcança. Ele fica fechado quando o hub escuta além do loopback, quando `auth.url`, `publicUrl` ou
uma origem permitida não é um endereço de loopback, quando `trustProxy` está ligado, e para qualquer
requisição que traga um cabeçalho de proxy ou peça outro nome de host. A próxima conta poderia rodar
comandos na máquina sem ninguém por perto. Inicie o hub com `ALLOW_SIGN_UP=true` para criar uma conta
ali. O hub não enxerga um proxy que não está configurado em lugar nenhum e não adiciona cabeçalho,
então defina `auth.url` atrás de um proxy.

### Aviso de atualização do bind padrão

**Mudança de padrão incompatível:** um hub sem host configurado agora escuta em
`localhost`, em foreground e detached. Instalações que dependiam de acesso LAN
implícito devem optar por `mangostudio serve 0.0.0.0` (ou `serve lan`),
`API_HOST=0.0.0.0` ou `[server] host = "0.0.0.0"` no config.toml. O host da CLI
prevalece sobre `API_HOST`; o ambiente do processo prevalece sobre o `.env` ao
lado do config.toml, depois TOML e depois o padrão. Hosts explícitos mantêm seu
comportamento.

As duas variantes Docker definem `MANGOSTUDIO_DEFAULT_API_HOST=0.0.0.0` para
manter portas publicadas acessíveis por padrão. Esse padrão exclusivo do processo
fica abaixo do host explícito da CLI, de `API_HOST` (processo ou `.env` adjacente)
e do host de um TOML montado.
Autenticação, terminação TLS e origens permitidas do navegador continuam exigindo
sua configuração normal. O exemplo em todas as interfaces abaixo é uma opção
explícita de acesso remoto.

A configuração de produção usa `~/.mango/config.toml` e `~/.mango/.env` para o usuário do processo:

```toml
[server]
host = "0.0.0.0"
port = 3001
# Como pares fora deste processo alcançam o hub, o que é uma pergunta diferente
# de como ele faz o bind. Obrigatório para runtimes WebSocket pareados: o cartão
# de pareamento não tem outra forma de imprimir o endereço que eles discam, e um
# cabeçalho de requisição seria um palpite falsificável. Env: PUBLIC_URL.
publicUrl = "https://seu-dominio.com"
# Apenas para deploy dividido, em que o bundle do frontend é servido a partir de
# uma origem diferente desta API. É somado às origens do próprio servidor, nunca
# as substitui. Cada entrada precisa ser um scheme://host[:port] puro — caminho,
# barra final ou porta padrão explícita falham na inicialização, porque cada
# gate compara o cabeçalho Origin do navegador por string exata. Env:
# ALLOWED_ORIGINS (separado por vírgulas), que substitui esta lista.
allowedOrigins = ["https://studio.example.com"]

[database]
path = "/var/lib/mangostudio/database.sqlite"

[uploads]
dir = "/var/lib/mangostudio/uploads"

[images]
dir = "/var/lib/mangostudio/images"

[agents]
dir = "/var/lib/mangostudio/agents"

[auth]
# A saída de: openssl rand -base64 32
secret = "<segredo aleatório>"
url = "https://your-domain.com"
```

**Obrigatório em produção:**

- Defina `auth.secret` como uma string aleatória forte com 32 ou mais caracteres.
- Defina `auth.url` com a URL pública da aplicação.
- Dê ao hub um nome de host próprio. Ele não pode ser servido sob um caminho como
  `https://example.com/mango`, e se recusa a iniciar com um `auth.url` assim.
- Use um reverse proxy para terminação TLS.
- Crie a sua conta antes que outros alcancem o hub ([Contas](#contas)).

### Deploy dividido

`allowedOrigins` é só metade de um deploy dividido. Ele diz a esta API de qual origem aceitar
requisições; o bundle também precisa saber onde a API está. Extraia
`mangostudio-<versão>-frontend-dist.tar.gz` e edite o `config.js` ao lado do `index.html`:

```js
window.__MANGO_CONFIG__ = { apiUrl: 'https://api.example.com' };
```

Não é preciso rebuildar — o arquivo é lido no carregamento da página e tem precedência sobre
qualquer valor embutido em tempo de build. Deixe `apiUrl` vazio (o padrão distribuído) para
usar a origem que serviu a página, que é o que tanto uma instalação de origem única quanto o
binário standalone querem. `MANGO_API_URL` define o mesmo valor em tempo de build, para quem
compila o bundle por conta própria. Veja `docs/architecture/frontend-build.md`.

Os dois nomes precisam pertencer ao mesmo site, como `studio.example.com` e `api.example.com`: o
cookie de sessão é `SameSite=Lax`, então o navegador não o envia a partir de outro site. O host
estático precisa responder `index.html` para um caminho que não é um arquivo, ou recarregar uma
página falha.

## Banco De Dados

O banco SQLite usa `~/.mango/database.sqlite` por padrão. Em produção, configure um path persistente:

```toml
[database]
path = "/var/lib/mangostudio/database.sqlite"
```

SQLite com WAL mode é adequado para deploys single-server. O arquivo de banco deve ser incluído em rotinas de backup regulares.

O hub roda o banco em WAL mode e, depois que as migrações terminam, baixa `PRAGMA synchronous` de `FULL`
para `NORMAL`. Em `NORMAL`, um commit é acrescentado ao write-ahead log sem fsync, e o log é sincronizado
quando o SQLite faz o checkpoint dele no arquivo principal. Se o sistema de arquivos não der WAL mode ao
hub, ele mantém `FULL` e registra `synchronous_kept_full`.

Toda conexão começa em `FULL`: o hub define esse nível explicitamente depois de mudar para WAL. O macOS usa
o SQLite da Apple, cujo padrão em WAL é `NORMAL`, então uma conexão que abre um arquivo WAL ali rodaria as
migrações abaixo de `FULL`.

No macOS, o `fsync` chega só ao cache do disco. O `F_FULLFSYNC` chega ao armazenamento estável, e o SQLite
só o usa em sincronizações comuns quando `PRAGMA fullfsync` está ligado; a build da Apple já o usa nos
checkpoints (`checkpoint_fullfsync` vem ligado). Depois das migrações, o hub define `fullfsync = 1` no
macOS, de modo que as escritas sempre sincronizadas abaixo sobrevivam a uma queda de energia, e não só a
uma falha do sistema operacional. Commits em `NORMAL` não sincronizam, então escritas comuns não pagam
nada; cada commit sempre sincronizado paga, uma vez por chamada de ferramenta que não seja uma leitura
simples. Em um runner macOS hospedado do GitHub (disco virtual), a mediana de um commit em `FULL` foi de
1,1 a 1,3 ms com a opção e de 0,1 a 0,2 ms sem ela, em três execuções de 290 commits. O tempo de descarga
de um disco físico é diferente. As migrações mantêm o `fsync` simples.

O que uma falha custa depende do que falhou:

- **O hub cai ou é encerrado à força.** Nada se perde: o sistema operacional ainda guarda as páginas
  escritas.
- **Queda de energia ou falha do sistema operacional.** Qualquer commit dos últimos 30 segundos, mais ou
  menos (o intervalo de writeback do sistema operacional), pode se perder, a menos que seja uma das
  escritas abaixo. São o final de uma resposta em streaming (a próxima inicialização marca esse turno
  como interrompido), logins recentes (esses usuários entram de novo), mudanças de configuração e outras
  edições comuns. O banco continua consistente, porque o SQLite nunca aplica metade de um commit.
- **Sempre sincronizadas (`FULL`).** Dois tipos de escrita são gravados em `FULL`, e o fsync do log também
  persiste todo commit anterior a elas:
  - Marcadores de efeito colateral de ferramenta: o checkpoint que registra uma chamada de ferramenta
    como em execução (qualquer ferramenta que não seja uma leitura simples), cada imagem gerada
    concluída, o recibo gravado antes de um turno de agente externo ser enviado e o resultado de uma
    geração de imagem avulsa. O hub espera esse checkpoint antes de iniciar a ferramenta, então uma queda
    do processo ou de energia não deixa uma chamada que foi executada registrada como não iniciada. Se o
    checkpoint não puder ser gravado, a ferramenta não inicia e o modelo recebe um erro. Isso vale também
    para a geração de imagem. Uma chamada cancelada enquanto o marcador é gravado não inicia e
    normalmente fica registrada como `cancelled`; se o hub cair antes de isso ser salvo, a recuperação
    encontra o marcador `running` e trata o resultado como desconhecido. Isso custa um fsync por chamada
    desse tipo.
  - Revogações: substituir ou revogar um token de pareamento do runtime, revogar uma chave de API e as
    requisições de autenticação que apagam ou trocam uma credencial (logout, revogar uma ou todas as
    sessões, trocar ou redefinir a senha, atualizar ou apagar uma chave de API). Login, cadastro e
    leituras de sessão ficam em `NORMAL`. Uma credencial que você foi avisado de que acabou não volta.

As migrações rodam em `FULL`, antes de a conexão ser rebaixada, então mantêm a mesma durabilidade de antes
desta mudança, e a janela em que uma queda de energia pode interromper uma atualização não é maior do que
era.

### Quem pode ler os dados

No Linux e no macOS, o hub cria `~/.mango` e as pastas de uploads, imagens e cópias para desfazer com
modo 0700, e os arquivos nelas, o banco, `config.toml` e `.env` com 0600. Só a conta que roda o hub
pode lê-los. No Windows vale a lista de acesso da pasta do perfil.

Versões antigas deixavam qualquer conta da máquina lê-los. A cada início, o hub remove o acesso de
outros dessas pastas, também quando estão configuradas fora de `~/.mango`, e do banco, de
`config.toml` e de `.env`. Ele não toca em links nem em arquivos de outra conta. O acesso do grupo
fica, caso você o tenha dado a uma conta de backup. Mesmo assim, arquivos novos são fechados ao
grupo: faça essa conta executar `mangostudio backup` como o usuário do hub, ou copie os dados como
root.

Com uma pasta do host montada em `/data`, os dados pertencem ao usuário do contêiner. Leia-os no host
como root ou por `docker exec`.

Um disco sem permissões, como exFAT e alguns compartilhamentos de rede, mantém o acesso definido
pelas opções de montagem. O hub inicia assim mesmo. Quando o disco recusa a mudança, o log tem uma
linha `still_open_to_other_accounts` com os caminhos.

O runtime trata `audit.log` e os logs de instalações do mesmo modo em cada máquina.

## Reverse Proxy

### nginx

```nginx
# Fora do bloco server, no contexto http. Um arquivo em conf.d/ já está nele.
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name your-domain.com;

    ssl_certificate /etc/ssl/certs/your-cert.pem;
    ssl_certificate_key /etc/ssl/private/your-key.pem;

    # Comprime o bundle do frontend e JSON. text/html entra sempre que o gzip
    # está ligado; text/event-stream fica de fora, então o SSE não é comprimido.
    gzip on;
    gzip_vary on;
    gzip_types text/css text/javascript application/javascript application/json image/svg+xml;

    # O nginx recusa mais que 1 MB por padrão. Anexos vão até 20 MB.
    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;

        # A aplicação, os terminais e os runtimes pareados usam WebSockets.
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Necessário para streaming SSE. O timeout também cobre um WebSocket parado.
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

### Caddy

```
your-domain.com {
    # Comprime o bundle do frontend e JSON. A lista é explícita porque a padrão
    # casa text/*, o que também comprime SSE (text/event-stream) quando um
    # evento passa de 512 bytes.
    encode zstd gzip {
        match {
            header Content-Type text/html*
            header Content-Type text/css*
            header Content-Type text/javascript*
            header Content-Type application/javascript*
            header Content-Type application/json*
            header Content-Type image/svg+xml*
        }
    }
    reverse_proxy 127.0.0.1:3001
}
```

### Compressão

O hub serve o bundle do frontend sem compressão e deixa a compressão para o proxy. Os dois
exemplos acima comprimem: o arquivo JavaScript principal cai de cerca de 1,8 MB para cerca de
0,6 MB na rede, o que importa no acesso remoto (um navegador na mesma máquina ganha pouco).
Fontes e imagens já são comprimidas e não entram na lista.

Respostas SSE (`text/event-stream`) ficam sem compressão de propósito, para que cada evento
chegue ao navegador assim que o hub o envia. Se você ampliar alguma das listas, mantenha
`text/event-stream` fora dela e mantenha `proxy_buffering off` no nginx.

Se outro proxy, load balancer ou CDN ficar na frente do nginx e adicionar o header de requisição
`Via`, o nginx trata a requisição como proxied e, por padrão, não aplica gzip. Nesse cenário,
adicione `gzip_proxied any;` ao lado de `gzip on;`.

Para conferir um deploy, peça um asset com hash da página com `GET` e leia os headers
(`curl -I` envia `HEAD`, e um proxy em geral não comprime uma resposta só com headers, então
ele pode não imprimir `Content-Encoding` mesmo quando o `GET` vem comprimido):

```bash
curl -sS -o /dev/null -D - -H 'Accept-Encoding: gzip' \
  https://your-domain.com/assets/main-<hash>.js | grep -i '^content-encoding:'
```

Uma resposta comprimida imprime o header `Content-Encoding: gzip` (a caixa varia conforme o
proxy). Nenhuma saída (e o `grep` saindo com 1) significa que o proxy enviou o arquivo sem
compressão. Para conferir o caminho zstd do Caddy, envie `Accept-Encoding: zstd` e espere `zstd`.

### Confiar nos headers de proxy

Atrás de um reverse proxy (incluindo Docker atrás de nginx/Caddy/load balancer),
o peer do socket é o proxy, não o cliente, então por padrão todos os chamadores
caem em um único contador de rate limit. Defina `TRUST_PROXY=true` (env) ou
`trustProxy = true` em `[security]` no `config.toml` para que o hub use o
endereço do cliente que vem no header `X-Forwarded-For` definido pelo proxy.

A mesma configuração decide o guard de superfície local que protege as
instalações de ambiente e as ações de máquina (`/api/machine/restart`,
`/api/machine/service`, `/api/machine/logs`). Esse guard pergunta se o browser
está no teclado desta máquina, e o peer do socket não responde isso atrás de um
proxy — todo chamador chega de loopback. Com `TRUST_PROXY=true` quem responde é o
cliente encaminhado, então uma sessão remota autenticada é corretamente recusada.

O hub lê a **última** entrada do `X-Forwarded-For`, no guard e em todos os limites. O
`$proxy_add_x_forwarded_for` do nginx _acrescenta_ o endereço que viu ao que o chamador
mandou, então a última entrada é a que o seu proxy escreveu. As anteriores são o que o
próprio chamador diz: um browser remoto pode pôr `X-Forwarded-For: 127.0.0.1` numa
requisição, e um cliente que escolhesse o próprio endereço nunca chegaria a um limite. O
Caddy descarta a lista do chamador e envia uma única entrada, a menos que o chamador
esteja em `trusted_proxies`. O hub não lê `X-Real-IP` nem `CF-Connecting-IP`, porque um
chamador também pode mandá-los.

Todo limite conta um cliente IPv6 pela rede /64 dele, porque um só cliente costuma ter
todos os endereços dela. Login e cadastro aceitam três tentativas em dez segundos. Quando o hub vê um único endereço para todos, todos dividem essas
tentativas, e qualquer um pode bloquear os outros enquanto continuar tentando.
Isso acontece atrás de um proxy sem `TRUST_PROXY=true`, atrás de um proxy que não
define `X-Forwarded-For` e em um container cuja rede reescreve o endereço de
origem (Docker Desktop e Docker rootless).

> **Só habilite isso atrás de um proxy que de fato define esses headers.** Com
> exposição direta à internet, ou atrás de algo que repassa o `X-Forwarded-For`
> do chamador sem acrescentar nada, um header confiável permite que qualquer
> cliente forje seu IP — burlando o rate limiting e passando pelo guard de
> superfície local.

#### Quando há um CDN na frente do proxy

Nesse caso a última entrada é o endereço do servidor do CDN, então todos que passam pelo
mesmo servidor dividem os limites dele. Diga ao seu proxy quais endereços são do CDN, e
ele repassa o do cliente. Liste só as faixas que o CDN publica: quem se conecta de uma
faixa confiável escolhe o endereço que o hub vê.

No nginx, o `$proxy_add_x_forwarded_for` já acrescenta o endereço corrigido:

```nginx
# No bloco server, uma linha por faixa do CDN.
set_real_ip_from 203.0.113.0/24;
real_ip_header X-Forwarded-For;
real_ip_recursive on;
```

No Caddy, só o `trusted_proxies` ainda deixa o endereço do CDN no fim da lista, então
substitua também o header:

```caddyfile
{
    servers {
        trusted_proxies static 203.0.113.0/24
        trusted_proxies_strict
    }
}

chat.example.com {
    reverse_proxy 127.0.0.1:3001 {
        header_up X-Forwarded-For {client_ip}
    }
}
```

O mesmo vale para dois proxies seus em sequência: o interno, que fala com o hub, precisa do
endereço do externo.

#### Quando o proxy não define header encaminhado

Um proxy que repassa sem `X-Forwarded-For` — um bloco `location` do nginx sem
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` — deixa o guard
apenas com o peer do socket para ler, e esse peer é o próprio proxy, em loopback.
Aí todo browser remoto passa por uma verificação que significa "no teclado desta
máquina".

`ALLOW_DIRECT_LOOPBACK` (env) ou `allowDirectLoopback` em `[security]` decide o
que acontece nesse caso. O padrão é `true`: uma requisição sem encaminhamento é
julgada pelo peer do socket, exatamente como antes de `TRUST_PROXY` ser ligado,
então um browser que fala direto com o hub — passando por cima do proxy em
`localhost:3001` — mantém a página da máquina e suas instalações.

```toml
[security]
trustProxy = true
allowDirectLoopback = false
```

Defina `false` quando o proxy à frente deste hub não define `X-Forwarded-For` e
você não pode mudar isso. Uma requisição sem encaminhamento passa a ser recusada
como `client-unverified` em vez de aceita como local — um motivo distinto de
`client-not-loopback`, então a página diz que o endereço não pôde ser
estabelecido em vez de afirmar que o chamador está em outro lugar. Requisições
diretas à porta do hub são recusadas junto, e a CLI (`mangostudio restart`,
`mangostudio service install`) continua sendo o caminho.

## Serviço systemd

Uma unit de sistema para um servidor, com os binários do
[deploy manual](#deploy-manual-de-binário) em `/opt/mangostudio`. Para um hub na sua própria conta,
`mangostudio service install` cria uma unit de usuário. Crie a conta que executa o hub:

```bash
sudo useradd --system --create-home --home-dir /var/lib/mangostudio --shell /usr/sbin/nologin mangostudio
sudo install -d -o mangostudio -g mangostudio -m 0700 /var/lib/mangostudio/.mango
```

Dê a ele um segredo de autenticação, uma vez só. Uma unit não tem terminal onde gerar um, então sem
ele o hub encerra na hora:

```bash
echo "BETTER_AUTH_SECRET=$(openssl rand -base64 32)" |
  sudo -u mangostudio tee /var/lib/mangostudio/.mango/.env > /dev/null
```

O hub lê `/var/lib/mangostudio/.mango/config.toml` e `.env`. Salve a unit em
`/etc/systemd/system/mangostudio.service`:

```ini
[Unit]
Description=MangoStudio
After=network.target

[Service]
Type=simple
User=mangostudio
WorkingDirectory=/opt/mangostudio
ExecStart=/opt/mangostudio/mangostudio serve
Restart=on-failure
RestartSec=5
Environment="HOME=/var/lib/mangostudio"

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mangostudio
```

### Atualizar uma instalação manual

`mangostudio upgrade` não substitui binários extraídos à mão. Verifique o arquivo novo como acima e:

```bash
sudo systemctl stop mangostudio
sudo tar -xzf "mangostudio-${VERSION}-${PLATFORM}.tar.gz" -C /opt/mangostudio
sudo systemctl start mangostudio
```

Para voltar, faça o mesmo com o arquivo da versão anterior. Uma versão nova pode alterar o banco ao
iniciar, e uma versão antiga não abre o banco alterado: reponha antes a cópia anterior à alteração,
como em [cópias do banco feitas antes de uma atualização](backup.md#cópias-do-banco-feitas-antes-de-uma-atualização).

## Smoke Testing

Valide o binário antes do deploy:

```bash
PLATFORM=linux-x64 bun run scripts/test-build.ts
```

O rebuild exige SO, arquitetura e libc correspondentes ao host. Para um alvo
pré-construído com manifesto, `SKIP_BUILD=1` também exige `SOURCE_SHA` e
`DISTRIBUTION_CHANNEL`. Alvos de outra plataforma recebem verificações de layout
e checksum; verificações de comportamento só executam quando o host suporta o alvo.

Para alvos executáveis, isso verifica:

- se o binário existe e é executável
- se os assets do frontend estão presentes, como `index.html`, JS e CSS
- se o endpoint de health responde com `GET /api/health`
- se o fallback da SPA serve `index.html` para rotas não API
- se as rotas da API não estão sendo interceptadas pelo fallback da SPA
- se as rotas de auth retornam as respostas esperadas

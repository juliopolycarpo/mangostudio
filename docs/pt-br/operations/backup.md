# Backup portátil dos dados do usuário

Pare o Hub (`mangostudio stop`) e os editores, runtimes e ferramentas externas que escrevem
nos dados configurados. Execute em um diretório privado:

```sh
mangostudio backup /destino/privado/dados.tar.gz
mangostudio backup /destino/privado/dados.tar.gz --no-checkpoints
```

Esta versão define o schema 1 do arquivo. Não existe comando de restore; não extraia o
arquivo sobre uma instalação em execução. O backup resolve os caminhos configurados do
banco, uploads, imagens geradas, avatares, agentes, skills e checkpoints. Também leva seus
comandos de barra (`commands/`) e as instruções globais (`AGENTS.md`) da pasta do `config.toml`,
normalmente `~/.mango`; se um dos dois for um link simbólico, ele fica de fora e é listado.
Checkpoints são incluídos por padrão. Perfis, preferências e histórico estão no banco. Raízes opcionais
ausentes são registradas.

Quando a captura precisa parar, ela cita o item como o arquivo o chamaria
(`uploads/album/gato.png`) e diz o que fazer. Ela para diante de um arquivo sem permissão de
leitura, de uma raiz configurada que é link simbólico (mesmo sem destino), de um limite e de
qualquer mudança durante a execução. Um item dentro de uma raiz que o arquivo não comporta não
interrompe a captura: links simbólicos, hard links, arquivos especiais, nomes que alguns
sistemas não aceitam e o segundo de dois nomes que só diferem em maiúsculas ficam de fora. O
comando mostra esses itens com o motivo, até 20, e lista todos em `skipped` no
`manifest.json`. O conteúdo de uma pasta dessa lista também fica de fora. As raízes configuradas não podem se sobrepor, mesmo quando os
checkpoints são omitidos. O destino deve ficar fora dessas raízes.
Antes de preparar os arquivos, a captura recusa destinos existentes e caminhos reservados para configuração ou segredos, mesmo quando esses
arquivos estão ausentes. Corrija links simbólicos sem destino nos caminhos configurados
antes da captura. Configure caminhos explícitos sem componentes `..`. Remover `..` após
um link intermediário pode selecionar um diretório diferente do que a aplicação lê.

## Consistência e privacidade

A inicialização do Hub e a captura usam a mesma trava SQLite exclusiva ao lado do banco.
O sistema libera a posse se o processo morrer; nunca remova o banco de trava enquanto
algum processo puder usá-lo. O banco e o arquivo de trava precisam ser arquivos regulares
com um único link. Um Hub antigo ativo também é recusado pelo arquivo de estado. Ao
encerrar, o Hub aguarda as gerações aceitas terminarem antes de liberar a trava. Se o
prazo de encerramento se esgotar, o Hub sai com erro e o sistema libera a trava na saída.
Durante a cópia, uma reserva de escrita SQLite impede alterações no banco. O snapshot inclui
as páginas confirmadas do WAL. Com o Hub parado, não há escritas de mídia da aplicação.
Identidade, tamanho e timestamps dos arquivos e diretórios são comparados antes de publicar;
qualquer alteração observada provoca falha. Escritores externos devem estar parados: isso
não é um snapshot global do sistema de arquivos nem proteção contra editores concorrentes
hostis. Workspaces remotos e arquivos fora das raízes configuradas ficam de fora.

config.toml bruto, .env, chaveiros do sistema e credenciais de fornecedores nunca são
copiados. O config portátil contém somente schema e mapeamento das raízes por padrão.
A cópia privada do banco mantém histórico, usuários, referências de mídia, perfis e
preferências da aplicação, skills habilitadas, tarefas, checkpoints e identidades de
ferramentas. Ambientes e MCP preservam apenas metadados desabilitados, sem parâmetros,
variáveis, URLs ou configuração de transporte. As configurações de providers mantêm
somente as opções, os números e as escolhas fixas conhecidas. Overrides de ferramentas e
agentes são omitidos conservadoramente. Credenciais de contas, hashes de senha, sessões,
verificações, chaves de API, tokens de pareamento, metadados de segredos, continuidade de
providers, auditoria, instalações e linhas de tabelas desconhecidas são removidos. A
redaction e o vacuum alteram somente a cópia privada. O ledger de migrações permanece;
a futura restauração deve validar sua compatibilidade. Os registros de operações mantêm
seus IDs e resultados finais para preservar as referências das preferências. A captura
remove as cópias privadas dos resultados e marca operações aceitas ou em execução como
não resolvidas.

A leitura exclui nomes conhecidos de credenciais, tokens, segredos, variantes .env,
formatos de chaves privadas, identidades SSH, .git, node_modules, caches, logs, audit e run.
Também ficam de fora os caminhos resolvidos de segredos gerenciados e os arquivos
temporários das gravações atômicas de segredos.
O conteúdo do usuário restante é copiado literalmente: conversas, uploads, skills e
checkpoints podem conter segredos inseridos pelo usuário. A política exclui credenciais
gerenciadas pela aplicação; ela não identifica segredos arbitrários em texto ou binários.
Proteja e inspecione o arquivo.

```sh
mangostudio backup /destino/privado/dados.tar.gz --include-secrets
```

A opção avisa e exporta **somente o segredo de autenticação resolvido do Hub**, identificado
como `hub-auth-secret` no manifesto. Chaveiros, conectores e credenciais gerenciadas por
fornecedores continuam excluídos. Ambientes e conectores exigem reautorização após recuperar;
metadados não garantem conexão em outra máquina.

## Formato, limites e resultados

O tar gzip contém membros regulares manifest.json, database.sqlite, config.json e arquivos
sob IDs de raízes. O manifesto schema-first registra versões, data, modo de consistência,
origens configuradas, exclusões, opções e SHA-256/tamanho de cada membro de dados. Hashes
não estabelecem confiança. A futura restauração deverá validar caminhos, tipos e limites.

O arquivo é escrito em fluxo, então a memória não cresce com o tamanho dos dados; cresce com o
número de arquivos, porque o manifesto cita cada um. Limites: 200.000 entradas lidas, 200.000
membros de dados, 256 GiB por arquivo (incluindo o banco), 1 TiB de dados expandidos e
profundidade 32. O destino precisa de espaço para o arquivo, e a pasta do banco, até terminar, para duas
cópias dele. A compressão usa gzip nível 6. Nomes com mais de 100 bytes ou não ASCII e arquivos de
8 GiB ou mais usam um cabeçalho pax, que todo `tar` atual lê. Para conferir os hashes, extraia em
uma pasta nova e privada; a [página em inglês](../../operations/backup.md#format-limits-and-outcomes)
traz os comandos. Nomes reservados do Windows, caracteres proibidos, pontos/espaços finais e
colisões de caixa/Unicode ficam de fora. As cópias do banco são feitas em uma pasta
`.mango-backup-database-*` ao lado do banco, nunca no destino, porque a primeira ainda contém
credenciais; a próxima captura remove as que uma interrupção deixou. O restante do staging fica ao
lado do destino. Ambos usam diretório 0700 e arquivos 0600 em POSIX. No Windows, whoami resolve o SID do usuário e icacls remove grants herdados e concede acesso
somente a esse usuário antes de copiar dados. Se isso falhar, a captura é recusada. Use também
um diretório de destino privado. Tamanho, permissões e sincronização do arquivo usam o mesmo
descritor aberto. Quando O_NOFOLLOW é suportado, um link simbólico substituído é recusado.
A publicação ainda usa um nome dentro do staging privado: a proteção impede alterações
por outras contas sem privilégios, não por um processo hostil executado como o mesmo usuário.
Cancelamentos
são observados entre operações limitadas; uma operação SQLite em curso termina
antes da observação do cancelamento.
Ctrl+C, SIGTERM e o fechamento do terminal cancelam a captura, que remove o staging antes de
terminar. Um sinal repetido em até 5 segundos não muda nada. Se a limpeza travar, por exemplo em
um compartilhamento de rede que parou de responder, Ctrl+C ou SIGTERM depois desses 5 segundos
encerra o processo na hora e pode deixar as pastas de staging.

Um backup cuja saída vai para um arquivo continua quando o terminal fecha. Para um hub grande por SSH,
use `nohup mangostudio backup <arquivo> > backup.log 2>&1 &` e leia o log para ver o resultado.

O arquivo é sincronizado e publicado por hard link atômico exclusivo. Em um sistema de arquivos
sem hard links, como exFAT e alguns compartilhamentos de rede, a captura cria um arquivo vazio com
o nome final e depois renomeia o arquivo completo sobre ele. Nenhuma das duas formas substitui um
arquivo existente, mas uma interrupção entre os dois passos pode deixar o arquivo vazio, que pode
ser apagado. Falhas e cancelamentos antes da publicação não deixam arquivo no destino. Depois que
o arquivo recebe o nome, um cancelamento preserva o arquivo completo e uma falha na limpeza gera um aviso. Uma
interrupção ou falha na limpeza pode deixar o staging privado `.mango-backup-*`. Remova-o
após confirmar que o processo parou. Uma interrupção após a publicação pode deixar um
arquivo completo sem mensagem de sucesso. Verifique o manifesto e os hashes dos membros
antes de usar o arquivo.

## Cópias do banco feitas antes de uma atualização

Uma versão nova pode alterar o banco ao iniciar. Uma versão mais antiga não abre o banco
alterado e informa qual versão consegue. `mangostudio serve -d` mostra a mesma mensagem que
`mangostudio serve`. A versão vem da tabela `hub_schema_versions`, onde cada início registra a
versão em execução e a última migração dela. Um banco atualizado por uma versão anterior a essa
tabela não tem versão para citar.

Antes de alterar um banco existente, o Hub salva uma cópia em `database-copies`, ao lado do
banco (`~/.mango/database-copies` por padrão):

- O nome traz a versão que fez a alteração e o horário em UTC, por exemplo
  `database.sqlite.before-0.3.0-20270104T091500Z.sqlite`.
- As duas cópias mais novas são mantidas. As antigas são apagadas depois que a atualização dá
  certo. Arquivos com outros nomes nunca são tocados.
- A cópia contém tudo o que está no banco, inclusive credenciais. Em POSIX o diretório é 0700
  e o arquivo 0600.
- É uma cópia só do banco: não inclui uploads, imagens, skills nem checkpoints.
- O Hub mantém a trava do banco enquanto copia e migra, então um backup ou um segundo Hub não
  roda ao mesmo tempo.
- A cópia precisa de espaço livre para o dobro do tamanho do banco, mais 64 MiB. Com menos, ou
  se a cópia falhar por outro motivo, o Hub registra um aviso e atualiza o banco sem cópia. A
  atualização é uma única transação: se falhar, o banco fica como estava.

O MangoStudio nunca restaura uma cópia sozinho, porque o banco atual pode ter conversas mais
novas. Para voltar a uma cópia manualmente:

1. Pare o Hub com `mangostudio stop`, ou `mangostudio service stop` se for um serviço. Para a
   [unit de sistema](deployment.md#serviço-systemd), use `sudo systemctl stop mangostudio`.
2. Mova `database.sqlite`, `database.sqlite-wal` e `database.sqlite-shm` (os dois últimos podem
   não existir) para outra pasta. Mova os três juntos: um `-wal` esquecido não pertence à cópia
   e pode danificá-la. Guarde-os, pois contêm tudo o que foi salvo depois da atualização.
3. Copie também as pastas `images`, `uploads`, `tool-images` e `checkpoints` (em `~/.mango` por
   padrão) para essa outra pasta. Copie, não mova: a versão antiga precisa dos arquivos que as
   conversas dela mostram. Ela também apaga arquivos que só o banco mais novo lista. Muitas versões
   apagam toda imagem gerada há mais de um dia que o próprio banco não conhece, e qualquer versão
   apaga os arquivos de uma conversa que você exclui e as cópias mais antigas para desfazer
   alterações.
4. Copie o arquivo de `database-copies` para `database.sqlite` no lugar antigo.
5. Instale a versão antiga, por exemplo com `mangostudio upgrade --rollback --no-restart`, e
   inicie-a.

Tudo o que foi salvo depois da atualização falta na cópia. Para voltar, instale a versão nova,
pare o Hub e mova os arquivos do passo 2 de volta. Depois copie de volta os arquivos que faltam
nas pastas do passo 3, sem substituir nenhum.

`mangostudio upgrade --rollback` lê o banco primeiro. Quando a versão anterior não consegue
abri-lo, ou nada mostra que consegue, o comando mostra um aviso com as cópias antes de
perguntar ou continuar.

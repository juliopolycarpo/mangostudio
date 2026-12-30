# Primeira execução

Tudo abaixo é opcional. O MangoStudio funciona se você pular tudo — o fluxo de
configuração existe para que ninguém precise _adivinhar_ o que configurar
primeiro, não para trancar a aplicação atrás de um formulário.

> 🇺🇸 [Read in English](../../guides/first-run.md)

## Do binário instalado até o navegador

```bash
mangostudio setup
```

Um comando leva uma instalação nova até um hub funcionando:

1. gera e guarda um `BETTER_AUTH_SECRET` se nenhum estiver configurado;
2. pergunta se deve instalar o serviço em segundo plano (veja abaixo);
3. inicia o hub, ou reaproveita um que já esteja rodando;
4. abre no navegador e imprime o endereço.

Um hub que já está servindo nunca é reiniciado. Um arquivo de estado deixado por
um que travou é limpo e substituído.

**Em uma máquina sem display** — por SSH, em um contêiner, em um servidor sem
interface — nada finge abrir um navegador. O endereço é impresso junto com uma
linha de encaminhamento de porta:

```
MangoStudio is running at http://localhost:3001
No browser can be opened from here. Open that address on this machine, or
forward the port: ssh -L 3001:localhost:3001 <this-host>
```

**Em um script**, `--service` ou `--no-service` é obrigatório. Instalar uma
unidade de serviço é uma mudança na máquina que sobrevive ao comando, então sem
ninguém no teclado a resposta é recusada em vez de presumida em qualquer
direção:

```bash
mangostudio setup --no-service --no-open
```

`--no-open` imprime a URL em vez de abrir qualquer coisa.

Um script não recebe a pergunta de onde guardar o segredo gerado: ele vai para
`~/.mango/.env`. O `setup` nunca substitui um segredo que já está lá, e não
guarda nenhum quando `BETTER_AUTH_SECRET` vem do ambiente. Se essa variável
estiver definida mas vazia, ele para e avisa.

## O fluxo de configuração no navegador

Na primeira vez que você entra, o MangoStudio abre a **Configuração** em vez da
página de chat. São seis passos, todos puláveis, e nenhum deles é a única forma
de fazer o que faz.

| Passo             | O que pergunta                                                        |
| ----------------- | --------------------------------------------------------------------- |
| **Boas-vindas**   | Nada. Diz onde as coisas rodam e o que você está escolhendo.          |
| **Pasta**         | Qual projeto o agente lê e edita.                                     |
| **Toolchain**     | Se há Node ou Bun na máquina, e instala um se não houver.             |
| **Agentes**       | Quem responde: um modelo com a sua chave, ou uma CLI de agente local. |
| **Sempre ativo**  | Se o hub deve sobreviver a logout e reinicialização.                  |
| **Primeiro chat** | Uma pergunta de verdade, na pasta que você escolheu.                  |

O progresso pertence à sua conta, não ao navegador: fechar a aba e voltar
retoma de onde você estava, em qualquer dispositivo.

### O que "retomar" significa de verdade

O fluxo não lembra em que passo você estava. Ele lê o que a máquina diz _agora_
e abre na primeira pergunta ainda sem resposta. Então:

- apague a pasta escolhida, e ele reabre em **Pasta**;
- desconecte uma CLI de agente, e ele reabre em **Agentes**;
- instale o Node por fora, e o **Toolchain** simplesmente fica pronto.

Uma requisição que ainda não respondeu aparece como _Verificando_, nunca como
_não feito_ — uma rede lenta não pode arrastar você de volta por passos que já
terminou.

### Pular

**Pular por enquanto** marca um passo como pulado e segue adiante. Ele aparece
num passo que ainda pergunta alguma coisa: não em **Boas-vindas**, que não
pergunta nada, nem num passo que a máquina já satisfaz, onde **Continuar** é o
caminho. **Pular a configuração**, no alto da página ao lado de **Sair**,
registra o fluxo inteiro como concluído e leva você para a página que estava
pedindo. Nenhum dos dois envia mensagem nem cria chat.

Para refazer: **Configurações → Geral → Refazer a configuração**. Isso limpa o
registro de progresso e mais nada — seus chats, seus logins de fornecedores e
suas configurações de máquina continuam exatamente como estão.

## Passos que não podem ser feitos de onde você está

Dois passos dependem de _onde o navegador está_, não da conta:

- **Sempre ativo** instala uma unidade de serviço para o processo do próprio
  hub. Se você abriu o MangoStudio de outro computador — ou a plataforma não tem
  gerenciador de serviços por usuário — o passo diz isso e entrega o comando
  para rodar lá.
- **Agentes** oferece as CLIs de agente instaladas na máquina escolhida. Elas
  entram com a conta do próprio fornecedor, em um terminal daquela máquina; o
  MangoStudio nunca vê essas credenciais e nunca as pede.

## Se você esquecer a senha

O cadastro fecha assim que existe uma conta, então não dá para criar outra. Em um terminal na
máquina do hub, como o usuário que roda o hub, rode:

```bash
mangostudio reset-password
```

Ele pede uma nova senha, encerra as sessões da conta e deixa todo o resto como está. Veja
[reset-password](../reference/cli.md#reset-password).

## Uma segunda pessoa no mesmo hub

Por padrão, o hub aceita uma conta. Para aceitar outra pessoa, defina `ALLOW_SIGN_UP=true` em
`~/.mango/.env`, reinicie o hub, deixe a pessoa se cadastrar e remova a opção. A conta dela pode
rodar comandos na máquina do hub como o seu usuário de sistema. Veja
[Contas](../operations/deployment.md#contas).

Os logins de CLIs de agente na máquina Local pertencem à conta de sistema
operacional em que o hub roda. Assim que existe uma segunda conta MangoStudio no
mesmo hub, esses logins deixam de ser oferecidos — eles não são da segunda
pessoa, e o MangoStudio não vai fingir que são compartilhando uma conta de
fornecedor entre dois usuários.

As opções da segunda pessoa são usar uma chave de provider de modelo, ou
adicionar uma máquina própria em **Ambientes**, o que lhe dá logins de agente
isolados. O fluxo diz isso no passo **Agentes** em vez de mostrar um runner que
todo envio recusaria.

## O primeiro chat

O último passo cria um chat na pasta escolhida, apontado para o runner
escolhido, e envia a mensagem da caixa. É sempre um clique explícito — nada é
enviado só por chegar no passo.

Antes de cada pedido, o setup salva o ID da operação e a entrada exata no seu
perfil. Recarregar ou perder a confirmação mantém esse ID. O hub aceita um
pedido por ID; repeti-lo recupera o recibo em vez de criar outro chat ou turno.
Um ID diferente pode enviar legitimamente o mesmo texto.

O passo mostra o estado aceito, em execução, concluído, falhou ou incerto, e o
motivo dado pelo hub quando um pedido foi recusado ou falhou. Um turno aceito que falhou oferece **Iniciar novo pedido**. Se o resultado for
incerto, confira a conversa antes: o trabalho externo pode já ter sido
executado. Iniciar outro pedido exige uma ação explícita; o setup nunca repete
automaticamente trabalho incerto. Abrir a conversa ou pular continua disponível.

O passo só considera que houve resposta quando a mensagem da operação concluída
está presente com uma resposta. Registros antigos sem IDs de operação continuam
usando a transcrição para essa verificação. Os recibos ficam disponíveis por
sete dias; IDs expirados não podem ser reutilizados. O [contrato de operações](../../architecture/product-operations.md)
descreve autorização, reinício e retenção.

Se o runner for uma CLI de agente que você ainda não usou, o aviso de terceiros
aparece aqui, e a pergunta de confiança no workspace aparece na primeira vez que
um fornecedor é apontado para uma pasta. São os mesmos diálogos que o compositor
levanta, respondidos uma vez.

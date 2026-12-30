export const messages = {
  auth: {
    loginTitle: 'Entrar',
    signupTitle: 'Criar conta',
    emailLabel: 'Email',
    emailPlaceholder: 'seu@email.com',
    passwordLabel: 'Senha',
    passwordHint: 'Pelo menos 8 caracteres',
    nameLabel: 'Nome',
    namePlaceholder: 'Maria Silva',
    loginButton: 'Entrar',
    loginLoading: 'Entrando…',
    signupButton: 'Criar conta',
    signupLoading: 'Criando…',
    loginLink: 'Fazer login',
    signupLink: 'Criar conta',
    noAccount: 'Não tem conta?',
    hasAccount: 'Já tem conta?',
    loginError: 'Não foi possível entrar. Confira o email e a senha e tente de novo.',
    signupError: 'Não foi possível criar a conta. Confira os dados e tente de novo.',
    signupClosed: 'Este hub não está aceitando novas contas.',
    signupClosedHint:
      'Se você precisa de uma, peça a quem administra este hub para definir ALLOW_SIGN_UP=true e reiniciá-lo.',
    forgotPassword: 'Esqueceu a senha? Rode isto em um terminal no computador do hub:',
    addressNotAllowed: 'Este hub não aceita login em {origin}.',
    addressNotAllowedHint:
      'Abra-o pelo endereço IP ou no próprio computador dele, ou peça para adicionar {origin} a allowedOrigins em [server] no config.toml.',
    hubUnreachable:
      'Não foi possível acessar o MangoStudio. Confira se ele está em execução e tente de novo.',
    logoutButton: 'Sair',
    logoutLoading: 'Saindo…',
    logoutError: 'Erro ao sair. Tente novamente.',
  },

  chat: {
    newChat: 'Novo chat',
    /** Como um chat se chama até o primeiro prompt dar um nome a ele. */
    untitled: 'Novo chat',
    deleted: 'Chat excluído',
    stopFailed: 'Não foi possível parar a resposta. Tente de novo.',
    newChatFailed: 'Não foi possível iniciar o chat. Sua mensagem voltou para o campo de texto.',
    createFailed: 'Não foi possível iniciar um novo chat. Tente novamente.',
    newChatRunnerFailed: 'Não foi possível iniciar o chat nesse executor. Tente novamente.',
    newChatWorkdirFailed: 'Não foi possível iniciar o chat nessa pasta. Tente novamente.',
    editTitle: 'Editar título',
    deleteTitle: 'Excluir chat',
    deleteConfirmTitle: 'Excluir este chat?',
    deleteConfirmDescription: 'Isto exclui o chat e todas as suas mensagens, sem volta.',
    deleteImagesOne: '{count} imagem criada nele também é excluída, inclusive da galeria.',
    deleteImagesOther: '{count} imagens criadas nele também são excluídas, inclusive da galeria.',
    deleteImagesAny: 'As imagens criadas nele também são excluídas, inclusive da galeria.',
    deleteCancel: 'Cancelar',
    deleteFailed: 'Não foi possível excluir o chat. Tente novamente.',
    renameFailed: 'Não foi possível renomear o chat. Tente novamente.',
    modelChangeFailed: 'Não foi possível trocar o modelo. Tente novamente.',
    runnerChangeFailed: 'Não foi possível trocar o executor. Tente novamente.',
    runnerModelChangeFailed: 'Não foi possível salvar o modelo e o esforço. Tente novamente.',
    permissionsChangeFailed: 'Não foi possível alterar as permissões. Tente novamente.',
    toolRestrictionChangeFailed:
      'Não foi possível alterar a restrição de ferramentas. Tente novamente.',
    sendStoppedUnsavedChoice:
      'Nada foi enviado, porque o novo executor ou as novas permissões não foram salvos. Confira e envie de novo.',
    sectionLabel: 'Chats',
    input: {
      send: 'Enviar',
      stop: 'Parar',
      placeholder: 'Pergunte ao modelo de IA…',
      /** Usado no lugar de `placeholder` quando uma CLI de fornecedor conduz o chat. */
      placeholderRunner: 'Enviar mensagem para o {agent}…',
      createImages: 'Criar imagens',
      createImagesHint: 'Sugerir ao modelo que use a ferramenta de geração de imagens',
      selectAgent: 'Selecionar agente',
      agentsLoading: 'Carregando agentes…',
      mcpMenuButton: 'Prompts e recursos MCP',
      mcpPromptsSection: 'Prompts',
      mcpResourcesSection: 'Recursos',
      mcpMenuEmpty: 'Seus servidores MCP não expõem prompts nem recursos.',
      mcpNeedsChat: 'Abra um chat antes de anexar recursos.',
      mcpAttachFailed: 'Não foi possível anexar o recurso. Tente novamente.',
      mcpInsertFailed: 'Não foi possível inserir o prompt. Tente novamente.',
      mcpLoadFailed: 'Não foi possível carregar os prompts e recursos MCP.',
      slashMenuLabel: 'Comandos de barra',
      slashMenuEmpty: 'Nenhum comando corresponde.',
      slashMenuLoading: 'Procurando comandos…',
      slashMenuOrigin: {
        session: 'sessão',
        library: 'em disco',
        skill: 'skill',
        builtin: 'integrado',
      },
      slashBuiltIn: {
        clear: 'Iniciar um novo chat',
        model: 'Trocar o modelo deste chat: /model <nome>',
      },
      slashModelSwitched: 'Modelo alterado para {model}.',
      slashModelUsage: 'Informe o modelo: /model <nome>. Modelo atual: {model}.',
      slashModelNone: 'Nenhum modelo corresponde a “{query}”.',
      slashModelAmbiguous:
        '“{query}” corresponde a mais de um modelo: {models}. Digite mais do nome.',
      mcpPromptArgsTitle: 'Argumentos do prompt',
      mcpPromptInsert: 'Inserir',
      mcpPromptCancel: 'Cancelar',
      mcpArgRequired: 'Obrigatório',
      removeAttachment: 'Remover anexo',
      selectEnvironment: 'Selecionar ambiente de execução',
      environmentsLoading: 'Carregando ambientes…',
      environmentUpdateFailed: 'Não foi possível trocar o ambiente de execução.',
      attachFiles: 'Anexar',
      attachFilesHint:
        'Anexe imagens, PDFs ou arquivos de texto de até {size} MB cada. Você também pode colar ou soltar.',
      dropHint: 'Solte para anexar',
      attachUploading: 'Enviando {name}…',
      sendWaitsForUpload: 'Você poderá enviar quando o upload terminar.',
      attachFailed: 'Não foi possível anexar {name}.',
      attachTooLarge: 'Não foi possível anexar {name}: o limite é de {size} MB por arquivo.',
      attachEmpty: 'Não foi possível anexar {name}: arquivos vazios não são aceitos.',
      attachNeedsChat: 'Abra um chat antes de anexar arquivos.',
      showControls: 'Mostrar controles do chat',
      hideControls: 'Ocultar controles do chat',
      agentLabel: 'agente',
      agentLocked:
        'Bloqueado após o primeiro turno — escolha um runner no cabeçalho para iniciar um novo chat.',
      modelLabel: 'modelo',
      environmentLabel: 'env',
      environmentLocked:
        'Bloqueado quando o primeiro turno começa — este chat mantém o ambiente em que começou.',
      environmentOnlyOne: 'O único ambiente até agora. Adicione outro em Ambientes.',
      /**
       * A chave da linha de status para o esforço de raciocínio. Curta de
       * propósito: o título `Esforço de raciocínio` do seletor é longo demais
       * para uma faixa que já carrega outras cinco chaves.
       */
      effortLabel: 'esforço',
    },
    capabilities: {
      button: 'Capacidades',
      title: 'Capacidades ativas',
      loadError: 'Não foi possível carregar as capacidades. Tente novamente.',
      needsChat: 'Abra um chat para inspecionar as capacidades.',
      builtinsSection: 'Ferramentas nativas',
      mcpSection: 'Servidores MCP',
      skillsSection: 'Skills',
      enabledCount: '{enabled}/{total} ativas',
      toolCountOne: '{count} ferramenta',
      toolCountOther: '{count} ferramentas',
      stateEnabled: 'Ativa',
      stateDisabled: 'Desativada',
      stateUnavailable: 'Indisponível',
      mcpEmpty: 'Nenhum servidor MCP configurado.',
      skillsEmpty: 'Nenhuma skill descoberta.',
      showEnabled: 'Mostrar ativas ({count})',
      hideEnabled: 'Ocultar ativas ({count})',
      manageTools: 'Configurar ferramentas',
      manageMcp: 'Configurar MCP',
      manageSkills: 'Configurar skills',
      manageAgent: 'Configurar agente',
      reasons: {
        'agent-tools-disabled': 'o perfil do agente desativa ferramentas',
        'agent-allowlist': 'fora da lista de permissões do agente',
        'tool-setting-disabled': 'desativada nas configurações de ferramentas',
        'environment-unsupported': 'não é compatível com o ambiente selecionado',
        'runtime-denied': 'recusada por {environmentName}',
        'server-disabled': 'servidor desativado',
        'server-unavailable': 'servidor indisponível',
        'delegation-disabled': 'delegação desativada nas configurações multi-agente',
        'skill-invalid': 'skill inválida',
        'skill-disabled': 'desativada nas configurações de skills',
        'skill-shadowed': 'sombreada por uma fonte de maior precedência',
        'skill-precedence-unverified':
          'não foi possível verificar um local de skills de maior prioridade',
        'skill-tool-disabled': 'a ferramenta de skills não está ativa',
      },
      /** Substituted for the hub's own machine, whose API name is not copy. */
      localEnvironment: 'esta máquina',
      health: {
        connected: 'conectado',
        connecting: 'conectando',
        disconnected: 'desconectado',
        error: 'com erro',
        disabled: 'desativado',
      },
    },
    feed: {
      emptyTitle: 'Inicie um chat ou crie uma imagem',
      emptySubtitle: 'Ative Criar imagens para gerar arte',
      loadingOlder: 'Carregando mensagens anteriores…',
      generatingImage: 'Gerando imagem…',
      statusGenerating: 'Gerando',
      statusThinking: 'Pensando',
      statusResponding: 'Respondendo',
      statusWorking: 'Trabalhando',
      statusAwaitingUser: 'Aguardando você',
      modelFallback: 'Modelo de IA',
      modelStatus: '{status} com {model}',
      download: 'Baixar',
      imageUnavailable: 'Imagem não disponível',
      imageUnavailableHint: 'A imagem foi excluída, movida ou ainda não está acessível.',
      generatedImageAlt: 'Imagem gerada',
      referenceImageAlt: 'Imagem de referência',
      imageGenerationFailed: 'Falha ao gerar imagem',
      styleParams: 'Parâmetros de estilo',
      thoughtFor: 'Pensou por {time}',
      generatedIn: 'Gerada em {time}',
      respondedIn: 'Respondeu em {time}',
      failedAfter: 'Falhou após {time}',
      stoppedAfter: 'Interrompido após {time}',
      toolLoopRoundsOne: 'Parou após {count} rodada de chamadas de ferramentas.',
      toolLoopRoundsOther: 'Parou após {count} rodadas de chamadas de ferramentas.',
      noResponse: 'Sem resposta',
      neuralDiffusionPath: 'Usando o caminho de difusão neural.',
      createImageBadge: 'Criar imagem',
      mcpImageAlt: 'Imagem retornada por uma ferramenta MCP',
      mcpResourceFile: 'Arquivo de recurso',
      mcpMediaSource: 'De {source}',
      subagentPendingName: 'Subagente',
      subagentStatusCompleted: 'Concluído',
      subagentStatusFailed: 'Falhou',
      subagentStatusAborted: 'Abortado',
      subagentStatusTimeout: 'Tempo esgotado',
      subagentToolsOne: '{count} ferramenta',
      subagentToolsOther: '{count} ferramentas',
      subagentNoTools: 'Sem ferramentas',
      subagentLastMessage: 'Última mensagem',
      subagentMessages: 'Mensagens',
      subagentToolCalls: 'Chamadas de ferramenta',
      subagentLifecycle: 'Ciclo de vida',
      subagentLifecycleDelegationStarted: 'Delegação iniciada',
      subagentLifecycleDelegationCompleted: 'Delegação concluída',
      subagentLifecycleDelegationFailed: 'Delegação falhou',
      subagentLifecycleAttempt: 'Tentativa {attempt}',
      subagentLifecycleRecovered: 'Resposta recuperada',
      subagentLifecycleTimeout: 'Tempo esgotado',
      subagentLifecycleFallback: 'Resposta fallback criada',
    },
    question: {
      title: 'A IA precisa da sua decisão',
      submit: 'Enviar respostas',
      ownAnswerPlaceholder: 'Ou escreva sua própria resposta…',
      multiSelectHint: 'Selecione uma ou mais opções',
      answersIntro: 'Minhas respostas às suas perguntas:',
      answered: 'Respondido',
    },
    elicitation: {
      title: 'Um servidor MCP precisa da sua entrada',
      fromServer: 'De {server}',
      submit: 'Enviar',
      decline: 'Recusar',
      cancel: 'Cancelar',
      answered: 'Respondido',
      declined: 'Recusado',
      cancelled: 'Cancelado',
      requiredHint: 'Obrigatório',
      multiSelectHint: 'Selecione uma ou mais opções',
      multiSelectCountHint: 'Número de opções a selecionar: {count}',
      booleanTrue: 'Sim',
      booleanFalse: 'Não',
      submitError: 'Não foi possível enviar sua resposta. Tente de novo.',
      answersNotKept: 'As respostas não são guardadas depois do envio.',
    },
    todo: {
      title: 'Lista de tarefas',
      summary: '{completed}/{total} concluídas',
      statusPending: 'Pendente',
      statusInProgress: 'Em andamento',
      statusCompleted: 'Concluída',
      empty: 'Lista de tarefas limpa',
      panelCurrent: 'atual: {task}',
      panelExpand: 'Mostrar tarefas',
      panelCollapse: 'Ocultar tarefas',
    },
    context: {
      label: 'Contexto',
      title: 'O contexto está quase cheio',
      tokens: '~{used} / {limit} tokens',
      modeStateful: 'Stateful',
      modeStatelessLoop: 'Loop stateless',
      modeLabel: 'Modo',
      modeReplay: 'Replay',
      modeCompacted: 'Compactado',
      modeDegraded: 'Degradado',
      warning: 'Este chat está se aproximando do limite de contexto do modelo.',
      danger: 'O MangoStudio pode precisar compactar ou sair do modo stateful.',
      critical: 'A próxima mensagem pode não caber no contexto do modelo.',
      keepHistory: 'As mensagens originais continuam no histórico por padrão.',
      compactAction: 'Compactar e continuar',
      newChatAction: 'Iniciar chat resumido',
      continueAction: 'Continuar assim mesmo',
      compactPending: 'Compactando…',
      compactedSuccess: 'Chat compactado',
      summarizedChatSuccess: 'Chat resumido iniciado',
      summarizedChatReady: 'Chat resumido iniciado a partir de “{title}”',
      compactFailed: 'Falha ao compactar o chat',
      summarizedChatFailed: 'Falha ao iniciar o chat resumido',
      namedNotice: '“{title}”: {message}',
    },
    recovery: {
      title: 'Turno do agente interrompido',
      detail:
        'O MangoStudio salvou o progresso durável mais recente. Revise os resultados das ferramentas antes de continuar.',
      completedCalls: 'Ferramentas concluídas ({count})',
      incompleteCalls: 'Ferramentas incompletas ({count})',
      retryHint:
        'Somente ferramentas incompletas selecionadas podem ser repetidas. Ferramentas de leitura são selecionadas por padrão.',
      safeRead: 'Somente leitura',
      confirmationRequired: 'Pode alterar dados',
      unknownSafety: 'Segurança desconhecida',
      failed: 'falhou',
      resume: 'Continuar turno',
      resuming: 'Continuando…',
      dismiss: 'Dispensar',
      dismissing: 'Dispensando…',
      resumeUserMessage: 'Continue o turno interrompido a partir do progresso salvo.',
      actionFailed: 'Não foi possível atualizar o turno interrompido. Tente novamente.',
      reason: {
        clientDisconnect: 'O cliente desconectou enquanto o agente estava trabalhando.',
        serverRestart: 'O servidor reiniciou enquanto o agente estava trabalhando.',
        providerError: 'O provedor encerrou o turno com um erro.',
        userCancelled: 'O turno foi interrompido antes de terminar.',
        toolLoopExhausted: 'O turno atingiu o limite de iterações de ferramentas.',
        unknown: 'O turno terminou antes que a conclusão pudesse ser confirmada.',
      },
    },
    deprecatedModel: {
      title: 'O MangoStudio não executa mais modelos {provider}',
      body: 'Este chat está configurado com {model}. O {provider} agora roda como um agente de CLI próprio, dono das próprias ferramentas e aprovações, então continuar lá significa um novo chat — este mantém o histórico. Escolha outro modelo abaixo para continuar neste chat.',
      continueInNewChat: 'Iniciar um novo chat com o CLI {target}',
      runnerUnavailable:
        'O CLI {target} não está disponível neste ambiente. Instale e entre, ou escolha outro modelo abaixo.',
      dismiss: 'Dispensar',
      forkFailed: 'Não foi possível iniciar o novo chat. Tente novamente.',
    },
    fallback: {
      toReplay:
        'Continuação stateful não está mais disponível. Continuando com replay do transcript.',
      generic: 'Modo do chat alterado de {from} para {to}.',
    },
    continuation: {
      title: {
        providerChanged:
          'Estado {fromProvider} {fromMode} não pode ser reutilizado por {provider}. Transcript reproduzido e continuação {provider} {toMode} iniciada.',
        modelChanged:
          'Modelo alterado para {model}. Transcript reproduzido em {provider} {toMode}.',
        systemPromptChanged:
          'System prompt alterado. Transcript reproduzido em {provider} {toMode}.',
        toolsetChanged:
          'Conjunto de ferramentas alterado. Transcript reproduzido em {provider} {toMode}.',
        agentChanged: 'Agente alterado. Transcript reproduzido em {provider} {toMode}.',
        agentRuntimeChanged:
          'Configurações do agente alteradas. Transcript reproduzido em {provider} {toMode}.',
        cursorExpired: 'Cursor {provider} {fromMode} expirou. Usando replay do transcript.',
        cursorInvalid: 'Cursor {provider} {fromMode} foi invalidado. Usando replay do transcript.',
        toolResultCursorLoss:
          'Cursor {provider} {fromMode} perdido durante execução de ferramenta. Resposta pode estar incompleta.',
        envelopeMalformed:
          'Estado de continuação armazenado era inválido. Reiniciando com replay do transcript.',
      },
      recovered: '(recuperado)',
      notRecovered: '(não recuperado)',
    },
    cursorLost: 'Cursor perdido — fallback para {detail}',
    toolLoopExhausted: 'Limite de iterações de ferramentas atingido',
    copyCode: 'Copiar código',
    codeCopied: 'Copiado!',
    copyMessage: 'Copiar mensagem',
    messageCopied: 'Mensagem copiada!',
    fileCheckpoints: {
      revert: 'Reverter alterações em arquivos',
      reverting: 'Revertendo…',
      confirmTitle: 'Reverter as alterações em arquivos desta mensagem?',
      confirmBody:
        'Isso restaura ou remove arquivos alterados neste turno do assistente. Edições suas depois disso podem impedir a reversão.',
      confirmBodyNothingRecorded:
        'Nenhuma cópia foi salva do que este turno pode ter alterado, então não há arquivos para restaurar.',
      confirmAction: 'Reverter arquivos',
      shellCaptureNote:
        'As alterações de comandos de shell são encontradas comparando os arquivos antes e depois, então esta reversão também pode desfazer edições que outro programa fez enquanto um comando rodava.',
      changedByOthersNote:
        'Você ou outro programa também alterou estes arquivos durante este turno. A reversão remove essas alterações também. Copie antes o que quiser manter.',
      cancel: 'Cancelar',
      close: 'Fechar',
      uncheckpointedShell:
        'Este turno também executou comandos de shell. Quaisquer alterações feitas por comandos de shell não têm checkpoint e não serão revertidas.',
      uncheckpointedMcp:
        'Este turno também executou ferramentas MCP. Quaisquer arquivos que elas tenham alterado não têm checkpoint e não serão revertidos.',
      uncheckpointedBoth:
        'Este turno também executou comandos de shell e ferramentas MCP. Quaisquer alterações feitas por comandos de shell ou ferramentas MCP não têm checkpoint e não serão revertidas.',
      unrecordedFileNote:
        'Uma ferramenta de arquivo deste turno parou antes de o conteúdo anterior ser salvo. Confira estes arquivos: a reversão pode não restaurá-los.',
      revertedWithUnrecorded:
        'Uma ferramenta de arquivo parou antes de o conteúdo anterior ser salvo, então parte das alterações dela pode continuar.',
      // Pares Um/Outro: o resultado da reversão é reescrito por combinação de
      // fontes sem cobertura (ver `uncheckpointed-copy.ts`), e cada frase
      // concorda com a contagem.
      revertedOne: '{count} arquivo revertido.',
      revertedOther: '{count} arquivos revertidos.',
      revertedWithShellOne:
        '{count} arquivo revertido. Quaisquer alterações feitas por comandos de shell não foram revertidas.',
      revertedWithShellOther:
        '{count} arquivos revertidos. Quaisquer alterações feitas por comandos de shell não foram revertidas.',
      revertedWithMcpOne:
        '{count} arquivo revertido. Quaisquer alterações feitas por ferramentas MCP não foram revertidas.',
      revertedWithMcpOther:
        '{count} arquivos revertidos. Quaisquer alterações feitas por ferramentas MCP não foram revertidas.',
      revertedWithBothOne:
        '{count} arquivo revertido. Quaisquer alterações feitas por comandos de shell ou ferramentas MCP não foram revertidas.',
      revertedWithBothOther:
        '{count} arquivos revertidos. Quaisquer alterações feitas por comandos de shell ou ferramentas MCP não foram revertidas.',
      /** By the reason in the 409; the dialog shows the path between the two. */
      conflicts: {
        changed: {
          title: 'Não foi possível reverter: este arquivo mudou depois da mensagem',
          hint: 'Desfaça essa mudança e reverta de novo.',
        },
        'in-the-way': {
          title: 'Não foi possível reverter: isto está no caminho',
          hint: 'Mova para outro lugar e reverta de novo.',
        },
        'no-copy': {
          title: 'Não foi possível reverter: não há cópia deste arquivo de antes da mensagem',
          hint: 'Nenhum arquivo foi alterado. Se a pasta usa Git, você pode restaurar o arquivo por ele.',
        },
        'runtime-too-old': {
          title:
            'Não foi possível reverter: este arquivo é grande demais para o runtime desta máquina',
          hint: 'Nenhum arquivo foi alterado. Atualize o runtime em Ambientes e reverta de novo.',
        },
      },
      outsideWorkdir:
        'Não foi possível reverter: esta mensagem alterou arquivos fora do diretório de trabalho, e as ferramentas estão restritas a ele.',
      failed: 'Não foi possível reverter as alterações em arquivos.',
    },
    scrollToBottom: 'Ir para o final',
    systemEvents: {
      chatCompacted: 'Contexto compactado em um resumo',
      summaryHandoff: 'Este chat começou a partir de um resumo anterior',
      cursorInternalToolCall: 'Cursor usou {tool}',
      externalSessionAdopted: 'Continuando uma sessão do {vendor} iniciada fora do MangoStudio',
    },
  },

  /**
   * O hub de estado do workspace. Vive na tela de conversa nova e, quando a
   * rota `/home` existir, nela também — por isso é um grupo próprio em vez de
   * mais chaves dentro de `chat`.
   */
  home: {
    nav: 'Início',
    filesChangedOne: '{count} arquivo alterado',
    filesChangedOther: '{count} arquivos alterados',
    greeting: {
      morning: 'Bom dia, {name}.',
      afternoon: 'Boa tarde, {name}.',
      evening: 'Boa noite, {name}.',
      // A sessão nem sempre traz um nome; o cumprimento não some por isso.
      morningAnonymous: 'Bom dia.',
      afternoonAnonymous: 'Boa tarde.',
      eveningAnonymous: 'Boa noite.',
      subtitle: 'Este é o estado do seu workspace agora.',
      dashboardSubtitle: 'Todos os workspaces, máquinas e agentes desta conta.',
    },
    workspaces: {
      label: 'Workspaces',
      clean: 'árvore limpa',
      // Pares `*One` / `*Other`: o componente escolhe pela contagem (`usePlural`).
      sessionsOne: '{count} chat',
      sessionsOther: '{count} chats',
      noSessions: 'Nenhum chat aqui ainda',
      continueLatest: 'Continuar',
      continueSession: 'Continuar {title}',
      newChatHere: 'Novo chat aqui',
      newChatHereIn: 'Novo chat em {folder}',
      moreOne: 'E mais {count} pasta.',
      moreOther: 'E mais {count} pastas.',
      empty: 'Nenhuma pasta ainda',
      emptyHint: 'Inicie um chat e aponte-o para um projeto para vê-lo aqui.',
    },
    machines: {
      label: 'Máquinas',
      // Não "Abrir ambientes": o card de falhas ao lado já usa esse rótulo.
      open: 'Gerenciar máquinas',
      navAlertsOne: '{count} aviso',
      navAlertsOther: '{count} avisos',
    },
    toolchain: {
      label: 'Toolchain',
      open: 'Abrir saúde',
      empty: 'Nada detectado nesta máquina ainda.',
      allClear: 'Tudo que o toolchain reporta está pronto.',
    },
    /**
     * O card só aparece quando há revisões esperando, então não existe chave de
     * estado vazio: um card vazio é a coisa que o painel promete não mostrar.
     */
    github: {
      label: 'Revisões esperando',
      row: '{repo} #{number}',
    },
    workspace: {
      label: 'Workspace',
      cleanTree: 'árvore limpa',
      synced: 'sincronizado com origin',
      noUpstream: 'sem upstream',
      detached: 'HEAD desanexado em {hash}',
      noWorkdir: 'Este chat ainda não aponta para uma pasta.',
      chooseWorkdir: 'Escolher pasta',
      notARepo: 'Esta pasta não é um repositório Git.',
      unavailable: 'Git não está disponível neste ambiente.',
    },
    agents: {
      label: 'Agentes',
      empty: 'Nenhum CLI de agente detectado neste ambiente.',
      discoveryFailed: 'Não foi possível verificar os CLIs de agente neste ambiente.',
      manage: 'Gerenciar agentes',
      quotaRefresh: 'Atualizar cota',
      sessionsThisWeek: '{count} nesta semana',
      // As palavras curtas do selo de cada agente; o motivo completo fica no title.
      ready: 'Pronto',
      notInstalled: 'Não instalado',
      signedOut: 'Sem sessão iniciada',
      needsApproval: 'Requer aprovação',
      unavailable: 'Indisponível',
      unconfirmed: 'Não confirmado',
    },
    skills: {
      label: 'Skills',
      labelDivergentOne: 'Skills — {count} divergência',
      labelDivergentOther: 'Skills — {count} divergências',
      // Quem lê uma versão que os outros não confirmam, e com quem discorda.
      divergenceBody: 'Versão diferente em {outliers} do que em {agreeing}.',
      divergenceBodyNoMajority: 'Cópias diferentes desta skill em {targets}.',
      moreOne: 'Mais {count} skill divergente.',
      moreOther: 'Mais {count} skills divergentes.',
      propagate: 'Propagar',
      viewDiff: 'Ver diff',
      // Deliberadamente neutro: viver em um só agente costuma ser intencional.
      singleTargetOne: '{count} skill vive em apenas um agente.',
      singleTargetOther: '{count} skills vivem em apenas um agente.',
      openLibrary: 'Abrir na biblioteca',
    },
    // O mesmo card varrendo todos os tipos: frases próprias, não um substantivo
    // interpolado na cópia de skills — concordância não sobrevive a um slot.
    library: {
      label: 'Biblioteca',
      labelDivergentOne: 'Biblioteca — {count} divergência',
      labelDivergentOther: 'Biblioteca — {count} divergências',
      divergenceBody: 'Versão diferente em {outliers} do que em {agreeing}.',
      divergenceBodyNoMajority: 'Cópias diferentes deste recurso em {targets}.',
      moreOne: 'Mais {count} recurso divergente.',
      moreOther: 'Mais {count} recursos divergentes.',
      propagate: 'Propagar',
      viewDiff: 'Ver diff',
      singleTargetOne: '{count} recurso vive em apenas um agente.',
      singleTargetOther: '{count} recursos vivem em apenas um agente.',
      openLibrary: 'Abrir na biblioteca',
    },
    uncommitted: {
      label: 'Trabalho não commitado',
      unpushedOne: '{count} não enviado',
      unpushedOther: '{count} não enviados',
      open: 'Abrir {title}',
    },
    environments: {
      label: 'Ambientes',
      disconnected: 'não conectado',
      failed: 'falhou',
      open: 'Abrir ambientes',
    },
    starters: {
      label: 'Comece por',
      reviewChanges: 'Revise minhas alterações não commitadas',
      commitMessage: 'Escreva a mensagem de commit para o que mudou',
      branchSummary: 'Resuma o que mudou nesta branch',
      explainCodebase: 'Explique este repositório para mim',
      writeTests: 'Escreva testes para o código alterado recentemente',
      explainConcept: 'Explique um conceito complexo de forma simples',
      pythonScript: 'Escreva um script em Python para…',
      debug: 'Me ajude a depurar um problema',
    },
    activity: {
      label: 'Atividade',
      empty: 'Nada por aqui ainda.',
      sinceLastVisit: 'Desde sua última visita',
      newCountOne: '{count} novo',
      newCountOther: '{count} novos',
      today: 'Hoje',
      yesterday: 'Ontem',
      chatCreated: 'Iniciou {title}',
      turnCompleted: '{runner} respondeu em {title}',
      commitCreated: 'Commitou "{subject}"',
      commitCreatedOnBranch: 'Commitou "{subject}" em {branch}',
      branchPushed: 'Fez push de {branch} para {remote}',
      propagationApplied: 'Propagou {name} para {targets}',
      propagationAppliedNoTargets: 'Propagou {name}',
      quotaRefreshed: 'Cota de {target} em {used}%, era {previous}%',
      environmentConnected: '{name} reconectou',
      environmentDisconnected: '{name} desconectou',
      environmentError: '{name} não conseguiu conectar',
      // As formas curtas da idade de um evento, para uma coluna de largura fixa: "agora", "5min", "2h".
      timeNow: 'agora',
      timeMinutes: '{count}min',
      timeHours: '{count}h',
      timeDays: '{count}d',
      timeMonths: '{count}m',
      timeYears: '{count}a',
    },
  },

  studio: {
    title: 'Studio',
    subtitle: 'Crie imagens e reveja o que já saiu daqui.',
    generate: {
      label: 'Criar imagens',
      description: 'Abre o chat com a ferramenta de imagem já ligada. Descreva o que você quer.',
      action: 'Começar no chat',
    },
    recent: {
      label: 'Recentes',
      empty: 'Nada gerado ainda.',
      error: 'Não foi possível carregar as imagens recentes.',
      viewAll: 'Ver tudo',
    },
  },

  gallery: {
    title: 'Galeria',
    empty: 'Suas criações aparecerão aqui.',
    loadError: 'Não foi possível carregar suas imagens.',
    download: 'Baixar imagem completa',
    downloadImage: 'Baixar imagem',
    viewImage: 'Ver imagem: {prompt}',
    lightboxLabel: 'Visualização da imagem',
    close: 'Fechar imagem',
  },

  settings: {
    autoSave: {
      saving: 'Salvando…',
      saved: 'Salvo',
      error: 'Não salvo',
      textKept: 'Não foi salvo. Seu texto continua aqui, e editá-lo o envia de novo.',
    },
    groups: {
      general: 'Preferências',
      models: 'Modelos e provedores',
      agents: 'Agentes e ferramentas',
      integrations: 'Integrações',
      observability: 'Observabilidade',
    },
    tabs: {
      general: 'Geral',
      account: 'Conta',
      connectors: 'Conectores',
      providers: 'Provedores',
      appearance: 'Aparência',
      context: 'Contexto',
      git: 'Git',
      agents: 'Agentes',
      prompts: 'Prompts',
      tools: 'Ferramentas',
      skills: 'Skills',
      mcp: 'MCP',
      externalApi: 'API externa',
      externalAgents: 'Agentes externos',
      metrics: 'Métricas',
      logs: 'Logs',
    },
    git: {
      title: 'Git',
      description: 'Configure como os commits criados no painel do repositório são atribuídos.',
      signCommitsLabel: 'Assinar commits',
      signCommitsDescription: 'Usa a chave de assinatura da configuração do Git — GPG ou SSH.',
      signOffLabel: 'Adicionar trailer Signed-off-by',
      signOffDescription:
        'Adiciona a identidade configurada no Git como aprovação DCO em cada commit.',
      commitMessages: {
        title: 'Mensagens de commit',
        description:
          'Gere uma sugestão editável usando as alterações selecionadas e o histórico do repositório.',
        dataNotice:
          'O diff selecionado e os assuntos de commits recentes são enviados ao provedor do modelo configurado.',
        modelLabel: 'Modelo preferido',
        modelDescription: 'Use o modelo de texto do chat ou escolha um modelo específico.',
        modelCurrent: 'Usar o modelo atual do chat',
        promptLabel: 'Prompt do sistema',
        promptDescription: 'Oriente o estilo e o conteúdo da mensagem gerada.',
        resetPrompt: 'Restaurar padrão',
        maxDiffLabel: 'Tamanho máximo do diff',
        maxDiffDescription: 'Limite de conteúdo do diff enviado ao modelo, entre 16 e 512 KB.',
      },
    },
    context: {
      title: 'Contexto',
      description: 'Controle quando o MangoStudio avisa, compacta ou continua em um chat resumido.',
      keepHistory: 'A compactação mantém o transcript original salvo até você limpá-lo depois.',
      behaviorLabel: 'Comportamento de compactação',
      behaviorDescription: 'Escolha o que acontece quando um chat atinge o limite de aviso.',
      behaviorOptions: {
        ask: 'Perguntar sempre',
        autoCompact: 'Compactar o chat atual automaticamente',
        newChat: 'Continuar em um chat resumido',
        off: 'Desativar avisos',
      },
      warningThresholdLabel: 'Limite de aviso',
      warningThresholdDescription:
        'Mostrar ações de compactação quando o uso de contexto atingir esta porcentagem da janela.',
      dangerThresholdLabel: 'Limite de perigo',
      dangerThresholdDescription:
        'Reforçar o texto do aviso nesta porcentagem da janela, antes do limite crítico.',
      hardStopThresholdLabel: 'Limite crítico',
      hardStopThresholdDescription:
        'Mostrar o aviso mais forte a partir desta porcentagem da janela. O chat não é interrompido.',
      thresholdsLabel: 'Limites',
      thresholdsDescription:
        'Quando o aviso de contexto aparece e quando fica mais forte, como fração da janela.',
      summaryModelLabel: 'Modelo preferido para resumo',
      summaryModelDescription:
        'Use o modelo atual do chat ou force um modelo de texto específico para os resumos.',
      summaryModelCurrent: 'Usar o modelo atual do chat',
    },
    prompts: {
      description:
        'Os prompts de sistema enviados com cada chat e imagem, e os arquivos de regras somados a eles.',
      defaultPromptsLabel: 'Prompts padrão',
      ruleFilesLabel: 'Arquivos de regras',
      customRulesLabel: 'Regras personalizadas',
      customRulesDescription:
        'Adicione caminhos para arquivos .md personalizados que serão incluídos nas requisições.',
      textSystemPromptLabel: 'System prompt de texto padrão',
      textSystemPromptHint:
        'Usado pelo agente Default nos chats de texto enquanto ele não tem um system prompt próprio. Os outros agentes usam só o deles.',
      defaultAgentOwnPromptTitle: 'O agente Default tem um system prompt próprio',
      defaultAgentOwnPromptHint:
        'Os chats dele usam esse prompt, então mudanças aqui não chegam a eles. Limpe o prompt do agente Default para usar este.',
      openAgents: 'Abrir agentes',
      textSystemPromptPlaceholder:
        'ex. Você é um parceiro criativo útil. Seja conciso e perspicaz…',
      imageSystemPromptLabel: 'System prompt de imagem padrão',
      imageSystemPromptHint: 'Enviado antes do prompt de cada imagem que um chat gera.',
      imageSystemPromptPlaceholder:
        'ex. Sempre gere imagens em estilo cinemático com iluminação dramática…',
      enabledLabel: 'Ativado',
      injectionRoleLabel: 'Função de injeção',
      injectionRoleHint: 'Uma regra no system prompt vai em todas as mensagens.',
      injectionRoleSystem: 'Enviar como system prompt',
      injectionRoleUser: 'Enviar como user prompt',
      frequencyLabel: 'Frequência',
      frequencyFirstTurn: 'Enviar apenas no primeiro prompt',
      frequencyHint: 'Enviar uma vez por chat é o recomendado.',
      frequencyEveryTurn: 'Enviar sempre',
      addRule: 'Adicionar regra',
      customRulesEmpty: 'Nenhuma regra personalizada ainda',
      customRulesEmptyHint:
        'Aponte uma regra para um arquivo Markdown para incluí-lo em cada requisição.',
      removeRule: 'Remover',
      rulePathLabel: 'Caminho',
      rulePathPlaceholder: 'ex. ~/meus-projetos/regras.md',
      rulePathProblem: 'Este arquivo não é enviado: {reason}',
    },
    editConflict: {
      title: 'Isto foi alterado em outro lugar',
      description:
        'Outra aba ou programa salvou uma versão mais nova depois que você começou. Suas edições continuam aqui e não foram salvas.',
      keepMine: 'Manter minhas edições',
      loadSaved: 'Carregar a versão salva',
      refused: 'Não foi salvo: uma versão mais nova foi salva em outro lugar.',
    },
    agents: {
      title: 'Agentes',
      description: 'Configure agentes integrados e agentes em Markdown para fluxos de trabalho.',
      create: 'Criar agente',
      createTitle: 'Novo agente',
      newAgentName: 'Novo agente',
      newAgentDescription: 'Descreva quando este agente deve ser usado.',
      builtInDescriptions: {
        default: 'Perfil padrão, voltado para executar tarefas.',
        explore: 'Subagente integrado para pesquisa delimitada e exploração do código.',
      },
      builtIn: 'Integrado',
      user: 'Usuário',
      name: 'Nome',
      slug: 'Slug do arquivo',
      agentDescription: 'Descrição',
      role: 'Função',
      roles: {
        primary: 'Primário',
        subagent: 'Subagente',
        both: 'Ambos',
      },
      systemPrompt: 'System prompt',
      systemPromptEmptyHint:
        'Sem instruções: o modelo recebe só os seus arquivos de regras, a pasta de trabalho, as skills e as tarefas. O texto daqui vem antes delas.',
      systemPromptDefaultAgentHint:
        'Enquanto estiver vazio, o agente usa o "System prompt de texto padrão" das configurações de Prompts.',
      model: 'Modelo sobrescrito',
      modelDefaultOption: 'Usar o modelo padrão do agente',
      thinking: 'Raciocínio',
      thinkingDefaultOption: 'Usar a configuração do provedor',
      thinkingOn: 'Ligado',
      thinkingOff: 'Desligado',
      reasoningEffort: 'Esforço de raciocínio',
      reasoningEffortDefaultOption: 'Usar o padrão do provedor',
      reasoningEfforts: {
        low: 'Baixo',
        medium: 'Médio',
        high: 'Alto',
        xhigh: 'Extra alto',
        max: 'Máximo',
      },
      maxToolIterations: 'Máx. iterações de ferramentas',
      toolsEnabled: 'Ferramentas ativadas',
      toolAllowlist: 'Ferramentas permitidas',
      allTools: 'Todas as ferramentas, incluindo as adicionadas depois',
      noTools: 'Nenhuma ferramenta disponível.',
      subagents: 'Subagentes permitidos',
      noSubagents: 'Nenhum subagente elegível existe ainda.',
      path: 'Caminho',
      friendlyMode: 'Campos',
      rawMode: 'Markdown',
      rawMarkdown: 'Markdown bruto',
      preview: 'Pré-visualizar',
      previewing: 'Pré-visualizando…',
      save: 'Salvar',
      saving: 'Salvando…',
      reset: 'Restaurar',
      delete: 'Excluir',
      cancel: 'Cancelar',
      saved: 'Agente salvo',
      deleted: 'Agente excluído',
      previewed: 'Markdown validado',
      loadError: 'Falha ao carregar agentes',
      saveError: 'Falha ao salvar agente',
      deleteError: 'Falha ao excluir agente',
      previewError: 'Falha ao pré-visualizar agente',
      deleteTitle: 'Excluir este agente?',
      deleteDescription:
        'Este agente em Markdown será removido do disco. Os chats que o usam continuam com o Default.',
      deleteConfirm: 'Excluir agente',
      sectionIdentity: 'Identidade',
      sectionBehavior: 'Comportamento',
      sectionReasoning: 'Raciocínio',
      sectionTools: 'Ferramentas',
      unsavedChanges: 'Alterações não salvas',
      confirmResetTitle: 'Descartar alterações?',
      confirmResetDescription: 'Quaisquer alterações não salvas serão perdidas.',
      confirmReset: 'Descartar',
      emptyStateTitle: 'Nenhum agente ainda',
      emptyStateDescription: 'Crie seu primeiro agente para começar.',
      builtInAgents: 'Agentes integrados',
      userAgents: 'Agentes personalizados',
    },
    account: {
      title: 'Conta',
      description: 'Sua senha e os navegadores conectados a esta conta.',
      nameLabel: 'Nome',
      emailLabel: 'Email',
      passwordLabel: 'Senha',
      passwordHint: 'As chaves de API continuam funcionando quando ela muda.',
      cancel: 'Cancelar',
      changePassword: {
        open: 'Trocar',
        title: 'Trocar senha',
        currentLabel: 'Senha atual',
        newLabel: 'Nova senha',
        repeatLabel: 'Repita a nova senha',
        lengthHint: 'De {min} a {max} caracteres',
        endOthersLabel: 'Encerrar as outras sessões',
        endOthersHint:
          'Todos os outros navegadores precisam entrar com a nova senha. Este continua conectado.',
        submit: 'Trocar senha',
        submitting: 'Trocando…',
        currentRequired: 'Digite sua senha atual',
        wrongCurrent: 'Esta não é a sua senha atual',
        mismatch: 'As duas senhas são diferentes',
        changed: 'Senha trocada',
        changedEverywhere: 'Senha trocada. As outras sessões foram encerradas.',
        failed: 'Não foi possível trocar a senha. Tente de novo.',
      },
      sessions: {
        title: 'Sessões',
        description: 'Todos os navegadores conectados a esta conta.',
        deviceName: '{browser} no {system}',
        unknownDevice: 'Navegador desconhecido',
        age: 'Entrou em {signedIn} · último uso em {lastUsed}',
        current: 'Este navegador',
        end: 'Encerrar',
        endLabel: 'Encerrar a sessão de {device}',
        endTitle: 'Encerrar esta sessão?',
        endConfirm: 'Esse navegador se desconecta na hora e precisa entrar de novo.',
        endOthers: 'Encerrar as outras',
        endOthersTitle: 'Encerrar todas as outras sessões?',
        endOthersConfirm:
          'Todos os outros navegadores se desconectam na hora e precisam entrar de novo. Este continua conectado.',
        ended: 'Sessão encerrada',
        othersEnded: 'As outras sessões foram encerradas',
        endFailed: 'Não foi possível encerrar a sessão',
        loadError: 'Não foi possível carregar as sessões',
      },
      deletion: {
        label: 'Excluir conta',
        hint: 'Remove seus chats, arquivos, chaves e máquinas deste hub.',
        open: 'Excluir',
        title: 'Excluir esta conta?',
        description:
          'Isto para tudo o que você tem em execução e remove seus chats, imagens, anexos, checkpoints, configurações, chaves de API, chaves de provedores e máquinas pareadas. Não pode ser desfeito. Seus repositórios, worktrees e arquivos da biblioteca ficam.',
        machines:
          'O runtime do MangoStudio continua instalado em {machines}. Para removê-lo também, exclua antes esses ambientes com a opção de remover o runtime.',
        copiesDeleted:
          'As cópias do banco de dados que o hub salvou antes de atualizações também contêm esta conta, então são excluídas junto. Depois disso não dá para voltar a uma versão mais antiga.',
        copiesKept:
          'As cópias do banco de dados que o hub salvou antes de atualizações ainda contêm esta conta. Elas ficam por causa das outras contas, e o hub as exclui depois de atualizações futuras.',
        signUpOpen: 'Esta é a única conta. Depois, quem abrir este hub pode criar a primeira.',
        signUpClosed:
          'Esta é a única conta, e outras máquinas alcançam este hub. O cadastro fica fechado até você iniciar o hub com ALLOW_SIGN_UP=true.',
        passwordLabel: 'Sua senha',
        passwordRequired: 'Digite sua senha',
        wrongPassword: 'Esta não é a sua senha',
        submit: 'Excluir conta',
        submitting: 'Excluindo…',
        deleted: 'Conta excluída',
        keyNotRemoved:
          'Uma chave guardada não pôde ser removida, então a conta ainda existe. Verifique se o chaveiro está desbloqueado e se config.toml e .env podem ser gravados, e exclua de novo. Suas chaves de API e outras sessões já foram encerradas, e alguns dos seus conectores e as chaves deles podem já ter sido removidos.',
        busy: 'Algo desta conta ainda está terminando, então ela não foi excluída. Tente de novo em instantes. Suas chaves de API e outras sessões já foram encerradas.',
        failed: 'Não foi possível excluir a conta. Tente de novo.',
      },
    },
    general: {
      languageLabel: 'Idioma',
      languageDescription: 'Idioma da interface do usuário',
      chatTitlesLabel: 'Títulos dos chats',
      chatTitlesDescription: 'Dê a cada novo chat um nome a partir do primeiro prompt.',
      chatTitlesToggleLabel: 'Renomear novos chats automaticamente',
      chatTitleSourceLabel: 'Origem do título',
      chatTitleSourcePrompt: 'Texto inicial do prompt',
      chatTitleSourceModel: 'Gerar com um modelo',
      chatTitleModelLabel: 'Modelo para título',
      chatTitleModelDescription:
        'Use o modelo atual do chat ou force um modelo de texto específico para gerar títulos.',
      chatTitleModelCurrent: 'Usar o modelo atual do chat',
      chatTitlePrefixLengthLabel: 'Tamanho do título por prompt',
      chatTitlePrefixLengthDescription:
        'Use os primeiros caracteres do prompt quando um chat com timestamp receber a primeira mensagem.',
      chatTitlePrefixLengthHint: '{value} caracteres',
      multiAgentLabel: 'Turnos multiagente',
      multiAgentDescription:
        'Permita que agentes deleguem trabalho delimitado a subagentes configurados durante um turno.',
      multiAgentEnabledLabel: 'Ativar delegação',
      traceVisibilityLabel: 'Mostrar cartões de subagentes',
      traceVisibilityDescription:
        'Mostre no chat um cartão para cada execução de subagente. Desativar esta opção apenas oculta os cartões.',
      maxDepthLabel: 'Profundidade máxima de delegação',
      maxSubagentCallsLabel: 'Máx. chamadas de subagentes',
      timeoutLabel: 'Timeout do subagente',
      defaultMaxTurnsLabel: 'Turnos padrão do subagente',
      secondsHint: '{value}s',
    },
    connectors: {
      title: 'Conectores',
      description: 'As contas e chaves de API que o MangoStudio usa para acessar cada provedor.',
      addButton: 'Adicionar conector',
      emptyTitle: 'Nenhum conector encontrado',
      emptyDescription: 'Adicione sua primeira chave de API para começar a gerar.',
      loadError: 'Falha ao carregar conectores',
      deleteTitle: 'Excluir este conector?',
      deleteConfirm: 'Isso remove o conector e suas credenciais armazenadas.',
      addModalTitle: 'Adicionar conector',
      addModalDescription: 'Escolha o provedor, configure a chave de API e o armazenamento.',
      chatgptAddModalDescription:
        'Conecte uma assinatura ChatGPT pelo navegador. Nenhuma chave de API é necessária.',
      providerLabel: 'Provedor',
      baseUrlLabel: 'URL base',
      baseUrlRequired: 'A URL base é obrigatória para conectores compatíveis com OpenAI.',
      baseUrlPlaceholder: 'https://api.example.com/v1',
      deepseekBaseUrlPlaceholder: 'https://api.deepseek.com',
      organizationIdLabel: 'Organization ID (opcional)',
      organizationIdPlaceholder: 'org-…',
      organizationIdHelper:
        'Necessário apenas para chaves associadas a uma organização específica.',
      projectIdLabel: 'Project ID (opcional)',
      projectIdPlaceholder: 'proj_…',
      projectIdHelper: 'Necessário para chaves de projeto restrito no OpenAI.',
      nameLabel: 'Nome',
      namePlaceholder: 'ex. Projeto pessoal',
      apiKeyLabel: 'Chave de API',
      apiKeyPlaceholder: '••••••••••••••••',
      showApiKey: 'Mostrar chave de API',
      hideApiKey: 'Ocultar chave de API',
      saveToLabel: 'Salvar em',
      sources: {
        bunSecrets: 'Armazenamento seguro do SO',
        bunSecretsDesc: 'Armazenamento seguro nativo',
        configFile: 'config.toml',
        configFileDesc: '~/.mango/config.toml',
        envFile: 'Arquivo .env',
        envFileDesc: '~/.mango/.env',
        none: 'Sem chave salva',
      },
      cancelButton: 'Cancelar',
      addConnectorButton: 'Adicionar conector',
      validating: 'Validando…',
      chatgptOAuthTitle: 'Entrar com ChatGPT',
      chatgptOAuthDescription:
        'O MangoStudio abrirá o login da OpenAI e salvará tokens rotativos no armazenamento seguro do sistema.',
      chatgptSignInButton: 'Entrar com ChatGPT',
      chatgptSigningIn: 'Abrindo login…',
      chatgptWaitingTitle: 'Conclua o login no navegador',
      chatgptWaitingDescription:
        'Depois da aprovação, este conector aparecerá aqui com seus modelos ChatGPT.',
      chatgptRemoteAccessHint:
        'O navegador precisa conseguir acessar este computador para concluir o retorno local.',
      chatgptCancelSignIn: 'Cancelar login',
      chatgptPortBusyError:
        'A porta 1455 já está em uso. Feche qualquer `codex login` em execução e tente novamente.',
      chatgptDeniedError: 'O login do ChatGPT não foi concluído. Tente novamente.',
      chatgptExpiredError: 'A sessão de login expirou. Inicie o login novamente.',
      chatgptFailedError: 'Falha ao iniciar o login do ChatGPT.',
      chatgptPopupBlocked:
        'O navegador bloqueou a janela de login. Permita pop-ups para o MangoStudio e tente novamente.',
      chatgptNameRequired: 'Nome é obrigatório para conectar o ChatGPT.',
      chatgptReauthWarning:
        'Esta sessão ChatGPT expirou ou foi revogada. Entre novamente para usar este conector.',
      chatgptReauthenticate: 'Reautenticar',
      chatgptReauthenticating: 'Aguardando login…',
      chatgptReconnectSuccess: 'ChatGPT reconectado.',
      chatgptSignedInAs: 'Conectado como {account}',
      chatgptSeeMetrics: 'Ver métricas',
      chatgptAccountUnknown: 'Conta ChatGPT',
      chatgptPlanBadge: 'Plano {plan}',
      chatgptPlanPlus: 'Plus',
      chatgptPlanPro: 'Pro',
      chatgptPlanTeam: 'Team',
      chatgptPlanFree: 'Free',
      chatgptPlanUnknown: 'Desconhecido',
      chatgptPlanCustom: '{plan}',
      chatgptUsageWindowHours: 'Limite de {hours}h',
      chatgptUsageWindowDays: 'Limite de {days} dias',
      chatgptUsagePrimaryFallback: 'Limite da sessão',
      chatgptUsageSecondaryFallback: 'Limite semanal',
      chatgptUsageUsed: '{percent}% usado',
      chatgptUsageResets: 'reinicia em {time}',
      chatgptUsageLimitReached: 'Limite atingido',
      chatgptUsageResetCreditsOne: '{count} crédito de reinício',
      chatgptUsageResetCreditsOther: '{count} créditos de reinício',
      chatgptUsageResetCreditsNextExpiry: 'próximo expira em {time}',
      chatgptUsageCreditsBalance: 'Créditos: {balance}',
      chatgptUsageCreditsUnlimited: 'Créditos ilimitados',
      chatgptUsageUpdated: 'atualizado há {time}',
      chatgptCreditFallbackTitle: 'Reset de limite',
      chatgptCreditStatusAvailable: 'Disponível',
      chatgptCreditStatusRedeeming: 'Resgatando',
      chatgptCreditStatusRedeemed: 'Resgatado',
      chatgptCreditStatusExpired: 'Expirado',
      chatgptCreditGranted: 'concedido em {date}',
      chatgptCreditExpires: 'expira em {time}',
      chatgptRedeemButton: 'Usar um reset de limite',
      chatgptRedeeming: 'Resgatando…',
      chatgptRedeemConfirmTitle: 'Usar um reset de limite?',
      chatgptRedeemConfirmBodyOne:
        'Isso gasta seu único crédito de reset para restaurar janelas de limite esgotadas. Não pode ser desfeito.',
      chatgptRedeemConfirmBodyOther:
        'Isso gasta um dos seus {count} créditos de reset para restaurar janelas de limite esgotadas. Não pode ser desfeito.',
      chatgptRedeemConfirmRestoresOne: 'Seu último reset restaurou {count} janela.',
      chatgptRedeemConfirmRestoresOther: 'Seu último reset restaurou {count} janelas.',
      chatgptRedeemConfirmAction: 'Usar reset',
      chatgptRedeemSuccessOne: 'Limite resetado — {count} janela restaurada.',
      chatgptRedeemSuccessOther: 'Limite resetado — {count} janelas restauradas.',
      chatgptRedeemNothingToReset:
        'Nada para resetar — nenhuma janela de limite está esgotada no momento.',
      chatgptRedeemNoCredit: 'Não há créditos de reset disponíveis nesta conta.',
      chatgptRedeemAlreadyRedeemed: 'Este reset já foi resgatado.',
      chatgptRedeemFailed:
        'Não foi possível resgatar o crédito de reset. Tentar novamente não gasta um segundo crédito.',
      chatgptPromoDismiss: 'Dispensar anúncio',
      chatgptStatsToggle: 'Estatísticas de uso',
      chatgptStatsLoading: 'Carregando estatísticas de uso…',
      chatgptStatsEmpty: 'Nenhuma estatística de uso disponível para esta conta.',
      chatgptStatsLifetime: 'Tokens no total',
      chatgptStatsPeakDay: 'Pico diário',
      chatgptStatsLongestTurn: 'Turno mais longo',
      chatgptStatsCurrentStreak: 'Sequência atual',
      chatgptStatsLongestStreak: 'Maior sequência',
      chatgptStatsStreakValueOne: '{count} dia',
      chatgptStatsStreakValueOther: '{count} dias',
      chatgptStatsChartTitle: 'Tokens por dia — últimos 30 dias',
      chatgptStatsDayTokens: '{date}: {tokens} tokens',
      chatgptPaceOnPace: 'no ritmo',
      chatgptPaceRunningHot: 'ritmo acelerado',
      chatgptPaceProjected: 'pode esgotar em {time}',
      chatgptHistoryToggle: 'Histórico de uso',
      chatgptHistoryLoading: 'Carregando histórico de uso…',
      chatgptHistoryEmpty: 'Nenhum histórico de uso registrado ainda.',
      chatgptHistoryChartTitle: 'Limite semanal — últimos {days} dias',
      chatgptHistoryPoint: '{time}: {percent}% usado',
      chatgptHistoryDisclaimer:
        'Uso conforme observado pelo MangoStudio; outros apps consomem a mesma cota entre atualizações.',
      chatgptAlertThresholdLabel: 'Alertas de cota',
      chatgptAlertThresholdOff: 'Desligado',
      chatgptAlertThresholdOption: 'Em {percent}%',
      chatgptAlertThresholdCrossed: '{name}: {window} está em {percent}% da cota',
      chatgptAlertWindowReset: '{name}: {window} reiniciou — sua cota voltou',
      deprecatedBadge: 'Legado',
      deprecatedConnectorNote:
        'O MangoStudio não executa mais este provedor. Sua chave e seus modelos continuam aqui, mas os turnos são recusados — use o runner Cursor CLI no seletor de runner do chat.',
      modelsModalTitle: 'Escolher modelos disponíveis',
      modelsModalDescription: 'Os modelos habilitados para',
      modelsModalDescriptionSuffix: 'estarão disponíveis no chat.',
      textModelsLabel: 'Modelos de texto',
      imageModelsLabel: 'Modelos de imagem',
      doneButton: 'Concluído',
      configureModels: 'Configurar modelos',
      modelsButton: 'Modelos',
      deleteConnector: 'Excluir conector',
      statusConnected: 'Conectado',
      statusNeedsSignIn: 'Requer novo login',
      statusNotConfigured: 'Não configurado',
      sharedConnector: 'Compartilhado',
      managedExternally: 'Gerenciado externamente via configuração do ambiente.',
      sharedDeleteBlocked:
        'Este conector compartilhado precisa ser removido do arquivo de configuração.',
      searchModelsPlaceholder: 'Buscar modelos por nome ou ID…',
      noModelsDiscovered: 'Nenhum modelo foi descoberto para este conector ainda.',
      modelNotListed: 'Fora da lista de modelos deste conector',
      noModelsEnabled: 'Nenhum modelo ativado',
      addSuccess: 'Conector adicionado. Escolha os modelos que quer usar.',
      deleteSuccess: 'Conector excluído com sucesso!',
      secretsLeft: {
        keychain:
          'Conector excluído, mas o chaveiro da máquina do hub não removeu a chave salva, que ainda pode estar lá. Para concluir, apague estas entradas de "mangostudio" nesse chaveiro: {entries}',
        file: 'Conector excluído, mas o hub não conseguiu remover a chave salva do arquivo secrets.json. Para concluir, apague estas entradas nesse arquivo: {entries}',
      },
      errorRequired: 'Nome e chave de API são obrigatórios.',
      keyCheckErrors: {
        'key-rejected':
          'O provedor rejeitou a chave de API (HTTP {status}). Verifique se a chave é válida e tem acesso à conta, organização ou projeto.',
        'request-refused':
          'O provedor recusou a requisição usada para verificar a chave (HTTP {status}). Verifique a URL base e as configurações do conector.',
        'provider-unavailable':
          'Não foi possível verificar a chave porque o provedor não respondeu ou está com falhas. Tente novamente.',
      },
      failedToLoad: 'Falha ao carregar conectores',
      failedToAdd: 'Falha ao adicionar conector',
      failedToDelete: 'Falha ao excluir conector',
      keyNotRemoved:
        'Não foi possível remover a chave de {file}, então o conector não foi excluído. Verifique se o arquivo é válido e pode ser gravado e tente novamente.',
      failedToUpdateModels: 'Falha ao atualizar modelos',
    },
    providers: {
      title: 'Provedores de IA',
      backToMenu: 'Voltar para provedores',
      sectionReasoning: 'Raciocínio',
      sectionTools: 'Configuração de ferramentas',
      sectionCache: 'Cache e compactação',
      sectionCacheOnly: 'Cache',
      sectionCompaction: 'Compactação',
      saving: 'Salvando…',
      saveError: 'Falha ao salvar configurações do provedor',
      loadError: 'Falha ao carregar provedores',
      perProviderSettings:
        'Configurações de execução de cada provedor. Um valor salvo em um agente tem precedência.',
      noProviders: 'Nenhum provedor de IA disponível.',
      detailDescription:
        'Configurações de execução de {provider}. Um valor salvo em um agente tem precedência.',
      thinkingEnabled: 'Ativar raciocínio',
      thinkingEnabledHint:
        'Deixa o modelo raciocinar antes de responder. Mais lento, e usa mais tokens.',
      thinkingAlwaysOnHint:
        'Alguns modelos sempre raciocinam. Com isto desligado, eles usam o menor esforço de raciocínio.',
      reasoningEffort: 'Esforço de raciocínio',
      reasoningEffortHint: 'Quanto tempo o modelo raciocina antes de responder.',
      maxOutputTokens: 'Máx. tokens de saída',
      maxToolIterations: 'Máx. iterações de ferramentas',
      maxToolIterationsHint:
        'O máximo de rodadas de chamada de ferramentas que o modelo pode fazer em um turno.',
      parallelToolCalls: 'Chamadas paralelas de ferramentas',
      parallelToolCallsHint:
        'Deixa o modelo pedir várias ferramentas num só passo, em vez de uma por vez.',
      compaction: 'Compactação pelo provedor',
      compactionHint:
        'Deixa o provedor compactar o próprio estado da conversa perto do seu limite de aviso de contexto.',
      cachePreference: 'Preferência de cache de prompt',
      cachePreferenceHint:
        'Guardar em cache o início repetido de cada prompt deixa os turnos seguintes mais rápidos e baratos.',
      cacheAlwaysOnHint: 'Alguns modelos sempre usam cache. "Desligado" não muda isso neles.',
      cacheAuto: 'Automático',
      cacheStablePrefix: 'Só o prompt do sistema e as ferramentas',
      cacheOff: 'Desligado',
      capabilityThinking: 'Raciocínio',
      capabilityTools: 'Ferramentas',
      capabilityCaching: 'Cache',
      maxOutputTokensPlaceholder: 'Padrão',
      maxOutputTokensHint: 'De 1 a {limit}. Deixe vazio para usar o padrão do provedor.',
      deprecatedBadge: 'Legado',
      deprecatedNote:
        'O MangoStudio não executa mais este provedor. As configurações aqui não afetam turnos — use o runner CLI do Cursor no seletor de runner do chat.',
    },
    tools: {
      title: 'Ferramentas',
      description: 'Ative ou desative ferramentas e configure seus parâmetros.',
      categories: {
        system: 'Sistema',
        image: 'Imagem',
        interaction: 'Interação',
        mcp: 'MCP',
      },
      cannotDisable: 'Esta ferramenta não pode ser desativada.',
      saving: 'Salvando…',
      loadError: 'Falha ao carregar ferramentas',
      saveError: 'Falha ao salvar as configurações da ferramenta',
      noTools: 'Nenhuma ferramenta disponível.',
      autoModelOption: 'Automático (primeiro disponível)',
      /** By the tool's own name. A tool that is not here shows the English the hub sends. */
      builtin: {
        get_current_datetime: {
          title: 'Data e hora atuais',
          description: 'Permite que o modelo consulte a data e a hora atuais.',
        },
        generate_image: {
          title: 'Geração de imagens',
          description: 'Permite que modelos de texto gerem imagens enquanto respondem em um chat.',
        },
        read_file: {
          title: 'Ler arquivo',
          description:
            'Permite que o modelo leia arquivos do disco, como texto ou como bytes brutos.',
        },
        write_file: {
          title: 'Escrever arquivo',
          description: 'Permite que o modelo escreva conteúdo de texto em arquivos no disco.',
        },
        edit_file: {
          title: 'Editar arquivo',
          description: 'Permite que o modelo substitua texto exato em arquivos lidos neste chat.',
        },
        replace_range: {
          title: 'Substituir trecho',
          description:
            'Permite que o modelo substitua trechos de linhas em arquivos lidos neste chat.',
        },
        apply_patch: {
          title: 'Aplicar patch',
          description:
            'Permite que o modelo aplique alterações ancoradas por contexto em vários arquivos de texto de uma só vez. Os arquivos de destino devem permanecer graváveis exclusivamente pelo MangoStudio durante a execução.',
        },
        create_file: {
          title: 'Criar arquivo',
          description:
            'Permite que o modelo crie novos arquivos de texto sem sobrescrever caminhos existentes.',
        },
        delete_file: {
          title: 'Excluir arquivo',
          description: 'Permite que o modelo exclua arquivos regulares lidos neste chat.',
        },
        move_file: {
          title: 'Mover arquivo',
          description:
            'Permite que o modelo mova ou renomeie arquivos regulares sem sobrescrever caminhos existentes.',
        },
        list_directory: {
          title: 'Listar diretório',
          description: 'Permite que o modelo liste arquivos e diretórios no disco.',
        },
        glob: {
          title: 'Encontrar arquivos (glob)',
          description: 'Permite que o modelo encontre arquivos e diretórios por padrão glob.',
        },
        grep: {
          title: 'Pesquisar em arquivos (grep)',
          description:
            'Permite que o modelo pesquise o conteúdo de arquivos com expressões regulares.',
        },
        delegate_to_agent: {
          title: 'Delegar a um agente',
          description:
            'Permite que agentes principais deleguem tarefas delimitadas aos subagentes configurados.',
        },
        skill: {
          title: 'Skills',
          description:
            'Permite que o modelo carregue as Agent Skills instaladas e os arquivos que as acompanham.',
        },
        ask_user_question: {
          title: 'Fazer perguntas ao usuário',
          description:
            'Permite que o modelo faça perguntas de múltipla escolha no meio de uma tarefa, em um cartão no chat.',
        },
        todo_write: {
          title: 'Escrever lista de tarefas',
          description:
            'Permite que o modelo mantenha uma lista de tarefas para trabalhos com várias etapas, exibida como checklist no chat.',
        },
        todo_read: {
          title: 'Ler lista de tarefas',
          description: 'Permite que o modelo releia a lista de tarefas do chat.',
        },
        bash: {
          title: 'Shell Bash',
          description: 'Permite que o modelo execute comandos com o shell Bash.',
        },
        zsh: {
          title: 'Shell Zsh',
          description: 'Permite que o modelo execute comandos com o shell Zsh.',
        },
        powershell: {
          title: 'PowerShell',
          description: 'Permite que o modelo execute comandos com o PowerShell.',
        },
      },
      /** By parameter name, the same for every tool that has it. */
      parameters: {
        allowedPaths: {
          label: 'Caminhos permitidos',
          description: 'Caminhos que a ferramenta pode acessar. Deixe vazio para permitir todos.',
        },
        deniedPaths: {
          label: 'Caminhos negados',
          description:
            'Caminhos que a ferramenta não pode acessar. Deixe vazio para não negar nenhum.',
        },
        timezone: {
          label: 'Fuso horário padrão',
          description:
            'Fuso horário IANA usado quando o modelo não informa um, como America/Sao_Paulo.',
        },
        locale: {
          label: 'Localidade padrão',
          description: 'Localidade BCP 47 usada quando o modelo não informa uma, como pt-BR.',
        },
        letAiDecideQuality: {
          label: 'IA decide a qualidade',
          description:
            'Quando ativado, a IA pode escolher diferentes tamanhos de imagem por solicitação.',
        },
        defaultQuality: {
          label: 'Qualidade de imagem padrão',
          description: 'Qualidade usada quando o modelo não pede uma.',
        },
        maxImagesPerCall: {
          label: 'Máximo de imagens por chamada',
          description: 'Limite de uma única chamada da ferramenta, mesmo que o modelo peça mais.',
        },
        defaultModel: {
          label: 'Modelo de imagem padrão',
          description: 'Automático usa o primeiro modelo de imagem disponível.',
        },
        maxResults: {
          label: 'Máximo de resultados',
          description: 'O maior número de resultados que uma única chamada retorna.',
        },
        maxMatchesPerFile: {
          label: 'Máximo de resultados por arquivo',
          description: 'Impede que um único arquivo ocupe toda a lista de resultados.',
        },
        maxFileSizeBytes: {
          label: 'Tamanho máximo de arquivo (bytes)',
          description:
            'Uma pesquisa em pasta pula e conta os arquivos maiores que isso, para não ficar lenta. Um arquivo indicado diretamente é pesquisado até 10 MB.',
        },
        includeDotfiles: {
          label: 'Incluir arquivos ocultos',
          description: 'Quando ativado, inclui arquivos e diretórios cujo nome começa com ".".',
        },
        absolute: {
          label: 'Retornar caminhos absolutos',
          description:
            'Quando ativado, os resultados são caminhos absolutos em vez de relativos à pasta do chat.',
        },
        timeoutSeconds: {
          label: 'Tempo limite (segundos)',
          description:
            'Tempo máximo que esta ferramenta pode rodar antes de a execução ser cancelada.',
        },
        maxOutputBytes: {
          label: 'Saída máxima (bytes)',
          description: 'Limite do que é capturado de stdout e stderr, para cada um.',
        },
        allowedEnvVars: {
          label: 'Variáveis secretas repassadas',
          description:
            'Nomes exatos de variáveis de ambiente que os comandos recebem mesmo quando parecem segredos (ex.: GITHUB_TOKEN). Uma por linha. Deixe vazio para reter todo segredo detectado.',
        },
        deniedEnvVars: {
          label: 'Variáveis bloqueadas',
          description:
            'Nomes exatos de variáveis de ambiente que os comandos nunca recebem, além dos segredos detectados. Uma por linha.',
        },
        checkpointWorkspaceWrites: {
          label: 'Registrar alterações na pasta de trabalho',
          description:
            'Antes de cada comando, registra os arquivos que o git rastreia ou rastrearia na pasta de trabalho do chat (até 500 arquivos e 16 MiB) e depois o que o comando alterou, para que uma reversão possa restaurar. Acrescenta o custo desse registro a cada comando. Não cobre arquivos ignorados pelo git, caminhos fora da pasta de trabalho nem o estado do próprio git. As alterações são encontradas comparando os arquivos antes e depois do comando, então um arquivo que outro programa editar durante a execução é registrado como do comando e também é desfeito na reversão. Quando a pasta não é um repositório git ou passa dos limites, o diálogo de reversão mantém o aviso sobre o shell.',
        },
      },
      /** Why the text typed for a parameter is not saved, by what it must name. */
      invalidText: {
        timezone: 'O fuso horário “{value}” não existe. Use um nome como America/Sao_Paulo.',
        locale: '“{value}” não é uma localidade. Use um código como pt-BR.',
      },
      /** A parameter that means something else on one tool. */
      parametersOf: {
        generate_image: {
          timeoutSeconds: {
            label: 'Tempo limite (segundos)',
            description:
              'Tempo máximo de uma chamada. As imagens dela são feitas uma após a outra e dividem esse tempo.',
          },
        },
      },
      pathList: {
        add: 'Adicionar',
        edit: 'Editar {path}',
        delete: 'Excluir {path}',
        pathPlaceholder: 'ex. /home/usuario/projetos',
      },
    },
    mcp: {
      title: 'Servidores MCP',
      description:
        'Gerencie servidores Model Context Protocol e disponibilize suas ferramentas nos chats. Um servidor se conecta ao ser salvo; use Testar para verificá-lo de novo.',
      addServer: 'Adicionar servidor',
      editServer: 'Editar servidor',
      empty:
        'Nenhum servidor MCP ainda. Adicione um para disponibilizar suas ferramentas nos chats.',
      loadError: 'Falha ao carregar servidores MCP',
      addSuccess: 'Servidor adicionado',
      updateSuccess: 'Servidor atualizado',
      deleteSuccess: 'Servidor excluído',
      secretsLeft: {
        keychain:
          'Servidor excluído, mas o chaveiro da máquina do hub não removeu as credenciais salvas, que ainda podem estar lá. Para concluir, apague estas entradas de "mangostudio" nesse chaveiro: {entries}',
        file: 'Servidor excluído, mas o hub não conseguiu remover as credenciais salvas do arquivo secrets.json. Para concluir, apague estas entradas nesse arquivo: {entries}',
        unconfirmed:
          'Servidor excluído. O hub não conseguiu verificar se havia credenciais salvas. Se havia, apague estas entradas do chaveiro ou do secrets.json do hub: {entries}',
      },
      failedToAdd: 'Falha ao adicionar servidor',
      failedToUpdate: 'Falha ao atualizar servidor',
      secretNotStored:
        'Nada foi salvo, porque o hub não conseguiu guardar os valores secretos. Verifique o chaveiro ou o gerenciador de credenciais na máquina do hub e salve de novo.',
      failedToDelete: 'Falha ao excluir servidor',
      transportLabel: 'Transporte',
      transports: {
        stdio: 'stdio',
        http: 'HTTP',
      },
      environmentLabel: 'Ambiente',
      environmentHint:
        'Onde este servidor roda. Um comando stdio é iniciado lá, e uma URL HTTP é acessada de lá — então um endereço que só resolve naquela máquina funciona.',
      environmentsLoading: 'Carregando ambientes…',
      remoteSecretNotice:
        'Os segredos deste servidor são enviados para {environment} ao conectar, e mantidos na memória daquela máquina enquanto a sessão durar. Atribua apenas a máquinas em que você confia com essas credenciais.',
      remoteSecretNoticeTitle: 'Segredos viajam para esta máquina',
      status: {
        connected: 'Conectado',
        connecting: 'Conectando',
        error: 'Erro',
        disconnected: 'Desconectado',
      },
      nameLabel: 'Nome',
      namePlaceholder: 'ex. GitHub',
      slugLabel: 'Slug',
      slugPlaceholder: 'ex. github',
      slugHint:
        'Letras minúsculas, números e hífens. Prefixa os nomes das ferramentas deste servidor.',
      commandLabel: 'Comando',
      commandPlaceholder: 'ex. bunx',
      commandHint: 'Só o programa. Adicione cada argumento dele abaixo, um por campo.',
      argsLabel: 'Argumentos',
      argPlaceholder: 'ex. @modelcontextprotocol/server-everything',
      envLabel: 'Variáveis de ambiente',
      envHint: 'Os valores são armazenados como texto simples. Não coloque segredos aqui.',
      secretEnvLabel: 'Variáveis de ambiente secretas',
      secretEnvHint:
        'Os valores são somente-escrita e ficam no cofre de segredos do sistema. Novas entradas substituem o conjunto salvo.',
      storedSecretEnvValue: 'valor secreto salvo',
      urlLabel: 'URL',
      urlPlaceholder: 'ex. https://example.com/mcp',
      headersLabel: 'Cabeçalhos de autenticação',
      headersHint:
        'Os valores dos cabeçalhos são somente-escrita: valores salvos permanecem ocultos, e salvar novos cabeçalhos substitui todo o conjunto armazenado.',
      storedHeaderValue: 'valor salvo',
      keyPlaceholder: 'Nome',
      valuePlaceholder: 'Valor',
      addEntry: 'Adicionar',
      addArgument: 'Adicionar argumento',
      addVariable: 'Adicionar variável',
      addSecretVariable: 'Adicionar variável secreta',
      addHeader: 'Adicionar cabeçalho',
      noArguments: 'Nenhum argumento.',
      noVariables: 'Nenhuma variável.',
      noSecretVariables: 'Nenhuma variável secreta.',
      noHeaders: 'Nenhum cabeçalho.',
      removeEntry: 'Remover',
      enabledLabel: 'Ativado',
      disabledLabel: 'Desativado',
      timeoutLabel: 'Timeout (ms)',
      timeoutHint: 'Limite por requisição. Deixe vazio para usar o padrão.',
      stdioTrustWarning:
        'Este comando é executado como um processo local com as permissões do seu usuário. Adicione apenas servidores confiáveis.',
      nameRequired: 'O nome é obrigatório',
      slugRequired: 'O slug é obrigatório',
      slugInvalid: 'O slug deve conter letras minúsculas, números e hífens simples',
      commandRequired: 'O comando é obrigatório',
      urlRequired: 'A URL é obrigatória',
      saveButton: 'Salvar',
      savingButton: 'Salvando…',
      cancelButton: 'Cancelar',
      editButton: 'Editar',
      testButton: 'Testar',
      testingButton: 'Testando…',
      testSuccessOne: 'Conectado — {count} ferramenta disponível',
      testSuccessOther: 'Conectado — {count} ferramentas disponíveis',
      testFailed: 'Falha na conexão',
      testFailedTitle: 'Não foi possível conectar a “{name}”',
      testFailedHint: 'Confira o endereço e as credenciais e teste de novo.',
      testFailedCommandHint:
        'Confira o comando, os argumentos e as variáveis e teste de novo. O comando é só o programa: cada argumento tem o seu campo.',
      moreActions: 'Mais ações para {name}',
      showTools: 'Mostrar ferramentas',
      hideTools: 'Ocultar ferramentas',
      noToolsDiscovered:
        'Nenhuma ferramenta descoberta ainda. Teste a conexão para atualizar a lista.',
      toolsLoadError: 'Falha ao carregar as ferramentas deste servidor',
      resources: {
        show: 'Mostrar recursos',
        hide: 'Ocultar recursos',
        empty: 'Nenhum recurso disponível.',
        notSupported: 'Este servidor não expõe recursos.',
        loadError: 'Falha ao carregar os recursos deste servidor',
        readFailed: 'Falha ao ler o recurso',
        preview: 'Visualizar',
        binaryNotice: 'Conteúdo binário ({mime}) — anexe pelo compositor do chat para usá-lo.',
      },
      deleteServer: 'Excluir servidor',
      deleteTitle: 'Excluir este servidor?',
      deleteConfirm: 'Isso remove o servidor e seus cabeçalhos de autenticação armazenados.',
      import: {
        button: 'Importar',
        title: 'Importar servidores MCP',
        sourcePath: 'Caminho do arquivo',
        sourceJson: 'Colar JSON',
        pathLabel: 'Caminho',
        pathPlaceholder: 'ex. ~/.cursor/mcp.json',
        pathHint: 'Caminho .json absoluto (ou iniciando com ~) na máquina que executa a API.',
        jsonLabel: 'JSON',
        jsonPlaceholder: '"mcpServers": …',
        sourceRequired: 'Informe um caminho ou JSON',
        previewButton: 'Pré-visualizar',
        previewingButton: 'Carregando…',
        backButton: 'Voltar',
        emptyPreview: 'Nenhum servidor encontrado nesta origem.',
        reasons: {
          'duplicate-slug': 'Já existe um servidor com este slug',
          'duplicate-in-source': 'Slug duplicado nesta origem',
          'unsupported-transport': 'Transporte não suportado',
          'placeholder-value': 'Contém um valor de placeholder',
          'invalid-entry': 'Entrada de servidor malformada',
          'invalid-slug': 'Não é possível derivar um slug válido deste nome',
        },
      },
      portability: {
        exportButton: 'Exportar',
        exportTitle: 'Exportar servidores MCP',
        exportDescription:
          'Escolha os servidores. O arquivo portátil contém configurações e nomes de segredos, nunca os valores secretos.',
        selectAll: 'Selecionar todos',
        selectNone: 'Limpar seleção',
        selectedCount: 'Selecionados: {count}',
        previewExport: 'Pré-visualizar exportação',
        exporting: 'Preparando…',
        exportFailed: 'Falha na exportação',
        copyJson: 'Copiar JSON',
        copiedJson: 'JSON copiado',
        copyJsonFailed:
          'Não foi possível copiar para a área de transferência. Baixe o arquivo em vez disso.',
        downloadJson: 'Baixar JSON',
        importDescription:
          'Revise cada adição, omissão, substituição ou cópia antes de aplicar a configuração em uma única transação.',
        sourceFile: 'Escolher arquivo',
        fileLabel: 'Arquivo JSON',
        fileHint: 'O arquivo é lido no navegador e enviado como texto para pré-visualização.',
        previewFailed: 'Não foi possível pré-visualizar esta configuração',
        applyFailed: 'Não foi possível aplicar esta configuração',
        reviewTitle: 'Revisar mudanças',
        stdioTrustWarning:
          'Os comandos abaixo são executados como processos locais com as permissões do seu usuário. Adicione apenas servidores confiáveis.',
        conflictsTitle: 'Conflitos',
        replacementTargetLabel: 'Servidor a substituir',
        replacementTargetNone: 'Nenhum servidor elegível',
        replaceBlockedBySlug:
          'Substituir este servidor não liberará o slug "{slug}", que pertence a "{holderName}".',
        noConflicts: 'Nenhum conflito detectado',
        decisionLabel: 'Decisão para {name}',
        decisions: {
          add: 'Adicionar',
          skip: 'Ignorar',
          replace: 'Substituir',
          copy: 'Importar como cópia',
        },
        conflictKeys: {
          fingerprint: 'configuração exata',
          slug: 'slug',
          name: 'nome',
          url: 'URL',
          'command-args': 'comando e argumentos',
        },
        copyIdentity: 'A cópia será salva como {name} ({slug}).',
        replacementStaysOn: 'O substituto continua em {environment} e ficará ativado.',
        replacementStaysOff: 'O substituto continua em {environment} e ficará desativado.',
        addedOff: 'Este servidor será adicionado desativado.',
        removedSecretsTitle: 'Substituir remove segredos armazenados',
        removedSecretsHint: 'A importação não os contém, e eles não podem ser lidos de volta.',
        removedSecretEnvNames: 'Variáveis de ambiente: {names}',
        removedHeaderNames: 'Cabeçalhos: {names}',
        literalSecretWarning:
          '{name} contém um literal com formato de credencial. Ele será convertido para armazenamento secreto somente-escrita.',
        referenceSecretWarning: 'Informe um valor de destino para o segredo não resolvido {name}.',
        secretValueLabel: 'Valor secreto para {name}',
        redactedValue: 'oculto',
        applyButton: 'Aplicar mudanças',
        applying: 'Aplicando…',
        secretsLeft: {
          keychain:
            'O chaveiro da máquina do hub não removeu as credenciais dos servidores substituídos, que ainda podem estar lá. Para concluir, apague estas entradas de "mangostudio" nesse chaveiro: {entries}',
          file: 'O hub não conseguiu remover as credenciais dos servidores substituídos do arquivo secrets.json. Para concluir, apague estas entradas nesse arquivo: {entries}',
          unconfirmed:
            'O hub não conseguiu verificar se os servidores substituídos tinham credenciais salvas. Se tinham, apague estas entradas do chaveiro ou do secrets.json do hub: {entries}',
        },
        summaryTitle: 'Importação concluída',
        summaryAdded: 'Adicionados: {count}',
        summaryReplaced: 'Substituídos: {count}',
        summaryCopied: 'Copiados: {count}',
        summarySkipped: 'Ignorados: {count}',
        summaryInvalid: 'Inválidos: {count}',
        done: 'Concluir',
      },
    },
    externalApi: {
      title: 'API externa',
      description:
        'Permita que scripts e outras ferramentas chamem esta instância com uma chave de API em vez de uma sessão no navegador. As chaves nunca funcionam nas rotas de autenticação.',
      enableLabel: 'Ativar acesso à API externa',
      enableDescription:
        'Quando desativado, todas as chaves desta conta são recusadas mesmo que ainda apareçam na lista abaixo.',
      disabledNotice:
        'O acesso à API externa está desativado. As chaves existentes continuam listadas, mas toda requisição que as apresentar é recusada.',
      keysTitle: 'Chaves de API',
      createKey: 'Criar chave',
      createDisabledAtCap:
        'Limite de {max} chaves ativas atingido. Revogue uma antes de criar outra.',
      empty:
        'Nenhuma chave de API ainda. Crie uma para autenticar automações contra esta instância.',
      loadError: 'Falha ao carregar chaves de API',
      revokeSuccess: 'Chave de API revogada',
      failedToCreate: 'Falha ao criar chave de API',
      failedToRevoke: 'Falha ao revogar chave de API',
      columns: {
        name: 'Nome',
        scope: 'Escopo',
        key: 'Chave',
        created: 'Criada',
        expires: 'Expira',
        lastUsed: 'Último uso',
        actions: 'Ações',
      },
      neverExpires: 'Nunca',
      neverUsed: 'Nunca',
      inactive: 'Inativa',
      expired: 'Expirada',
      unnamed: 'Sem nome',
      scope: {
        'read-only': 'Somente leitura',
        full: 'Completo',
      },
      scopeHint: {
        'read-only': 'Permite apenas GET, HEAD e OPTIONS.',
        full: 'Permite todos os métodos HTTP em rotas que não sejam de autenticação.',
      },
      createDialog: {
        title: 'Criar chave de API',
        description:
          'Uma chave permite que um script ou ferramenta chame esta instância sem uma sessão de navegador.',
        nameLabel: 'Nome',
        namePlaceholder: 'ex. pipeline de CI',
        nameRequired: 'O nome é obrigatório',
        scopeLabel: 'Escopo',
        expiresLabel: 'Expira em',
        expiresHint: 'Dias, de 1 a {max}. Deixe vazio para uma chave que não expira.',
        expiresPlaceholder: 'Nunca',
        expiresInvalid: 'Informe um número inteiro entre 1 e {max}, ou deixe vazio.',
        createButton: 'Criar',
        creatingButton: 'Criando…',
        cancelButton: 'Cancelar',
      },
      reveal: {
        title: 'Copie sua chave de API',
        notice:
          'Esta é a única vez em que a chave em texto puro é mostrada. Guarde-a em local seguro.',
        usage: 'Envie a chave neste cabeçalho em cada requisição:',
        copy: 'Copiar chave',
        copied: 'Copiada',
        copyFailed: 'Não foi possível copiar para a área de transferência.',
        done: 'Concluir',
      },
      revoke: {
        title: 'Revogar esta chave de API?',
        confirm: 'Requisições que a apresentarem deixam de funcionar imediatamente.',
        confirmButton: 'Revogar',
        cancelButton: 'Cancelar',
      },
    },
    skills: {
      title: 'Skills',
      description:
        'Ative Agent Skills instaladas e escolha quais locais da biblioteca devem ser lidos.',
      sourcesTitle: 'Fontes de skills',
      installedTitle: 'Skills instaladas',
      sourcesDescription:
        'Skills em ~/.mango/skills estão sempre disponíveis. Alterne outros locais detectados ou force uma nova leitura do disco.',
      sourceLabels: {
        mango: 'MangoStudio',
        agents: 'Agents',
        claude: 'Claude',
      },
      sourceNotFound: 'Diretório não encontrado',
      refreshLibrary: 'Atualizar biblioteca',
      refreshingLibrary: 'Atualizando…',
      refreshLibraryFailed:
        'Não foi possível atualizar a biblioteca. Os resultados existentes continuam visíveis.',
      invalidBadge: 'Inválida',
      shadowedBadge: 'Sombreada',
      precedenceUnverifiedHint:
        'Esta cópia fica indisponível até que um local de skills de maior prioridade possa ser verificado.',
      shadowedHint:
        'Uma fonte de maior prioridade fornece uma skill com o mesmo nome, então esta cópia está inativa.',
      shadowedNotice:
        'As skills marcadas como “Sombreada” têm o mesmo nome de uma skill de uma fonte de maior prioridade, então essas cópias estão inativas.',
      loadError: 'Falha ao carregar skills',
      saveError: 'Falha ao salvar a configuração da skill',
      noSkills: 'Nenhuma skill instalada.',
    },
    metrics: {
      title: 'Métricas',
      description:
        'Seu uso de cada provedor, com a taxa de acerto de cache e os timeouts de probes de todo o hub.',
      refresh: 'Atualizar',
      chatgptUsageEmpty: 'Nenhum dado de uso disponível para esta conta ainda.',
      failedToLoad: 'Falha ao carregar métricas',
      empty: 'Nenhuma métrica de provedor foi registrada ainda.',
      generatedAtLabel: 'Última atualização: {value}',
      totalProbeTimeoutsLabel: 'Timeouts de probe: {value}',
      cacheSectionTitle: 'Taxa de acerto de cache',
      probeSectionTitle: 'Timeouts de probe por operação',
      usageSectionTitle: 'Uso',
      usageTextTurnsLabel: 'Turnos de texto',
      usageImageGenerationsLabel: 'Gerações de imagem',
      usageInputTokensLabel: '~Tokens',
      usageInputTokensHint: 'Estimativa, não cobrança. Reportado pelo provedor quando disponível.',
      usageLastUsedLabel: 'Último uso',
      usageLastUsedAgoLabel: 'há {time}',
      cacheLabel: 'Cache',
      hitsLabel: 'Acertos',
      missesLabel: 'Falhas',
      hitRateLabel: 'Taxa de acerto',
      caches: {
        sdkClient: 'Cliente SDK',
        preparedRuntime: 'Runtime preparado',
      },
      operations: {
        healthcheck: 'Healthcheck',
        modelList: 'Listagem de modelos',
      },
    },
    logs: {
      title: 'Logs',
      description: 'Timeouts recentes de probes de provedor capturados pelo processo atual.',
      refresh: 'Atualizar',
      failedToLoad: 'Falha ao carregar logs',
      generatedAtLabel: 'Última atualização: {value}',
      empty: 'Nenhum evento recente de timeout de probe de provedor.',
      emptyHint:
        'Um timeout aparece aqui quando um provedor demora a responder a uma verificação de saúde ou à listagem de modelos.',
      operationLabel: 'Operação',
      externalAgentDiscovery: {
        title: 'Descoberta de agentes externos',
        description:
          'Como cada agente do ambiente selecionado foi descrito pela \u00faltima vez \u2014 consultado agora ou lembrado de uma consulta anterior.',
        empty: 'Nenhum agente externo foi descrito para este ambiente.',
        loadFailed: 'Não foi possível verificar os agentes externos deste ambiente.',
        live: 'Consultado',
        cached: 'Do cache',
        notReported: 'Sem dados',
        attempts: '{count} tentativas',
      },
      eventKinds: {
        probeTimeout: 'Timeout de probe',
      },
      operations: {
        healthcheck: 'Healthcheck',
        modelList: 'Listagem de modelos',
      },
    },
    appearance: {
      title: 'Aparência',
      appTheme: {
        label: 'Tema do aplicativo',
        description: 'Escolha o tema visual para o aplicativo',
        dark: 'Escuro',
        light: 'Claro',
        system: 'Sistema',
      },
      fontSize: {
        label: 'Tamanho de fonte',
        description: 'Ajuste o tamanho do texto nas mensagens do chat',
        small: 'Pequeno',
        default: 'Padrão',
        large: 'Grande',
        preview: 'A rápida raposa marrom pula sobre o cão preguiçoso.',
      },
      chatDensity: {
        label: 'Densidade do chat',
        description: 'Controle o espaçamento entre as mensagens',
        compact: 'Compacto',
        default: 'Padrão',
        comfortable: 'Confortável',
      },
      fileChanges: {
        label: 'Prévia de alterações de arquivo',
        description: 'Controle como as edições de arquivo do agente aparecem no chat',
        enabled: 'Mostrar diffs das alterações',
        modeExpanded: 'Sempre expandir',
        modeCollapsed: 'Sempre recolher',
        modeCollapseOlder: 'Recolher antigas',
        modeDescription:
          'Sempre expandir mostra cada diff aberto; Sempre recolher exige um clique; Recolher antigas mantém apenas a alteração mais recente visível',
      },
      codeTheme: {
        label: 'Tema de código',
        description: 'Escolha o tema de destaque de sintaxe para blocos de código',
        auto: 'Automático (seguir tema do app)',
        manual: 'Manual',
        darkPreference: 'Preferência escura',
        lightPreference: 'Preferência clara',
        oneDarkPro: 'One Dark Pro',
        githubDarkDimmed: 'GitHub Dark Dimmed',
        githubLight: 'GitHub Light',
        oneLight: 'One Light',
      },
    },
  },

  workspace: {
    title: 'Diretório de trabalho',
    description:
      'Escolha uma pasta no sistema de arquivos do servidor. As ferramentas de arquivo do agente resolvem caminhos relativos a partir desta pasta.',
    serverLabel: 'Servidor',
    home: 'Início',
    places: 'Locais',
    recent: 'Recentes',
    noRecent: 'Nenhuma pasta recente',
    manualPathLabel: 'Caminho do servidor',
    manualPathPlaceholder: '/caminho/para/o/projeto',
    browse: 'Abrir',
    showHidden: 'Mostrar ocultos',
    hideHidden: 'Ocultar ocultos',
    parent: 'Pasta superior',
    selectFolder: 'Selecionar esta pasta',
    useDefault: 'Usar padrão',
    close: 'Fechar',
    loading: 'Carregando pastas…',
    empty: 'Nenhuma subpasta encontrada.',
    truncatedNotice:
      'Esta pasta tem subpastas demais para listar. Mostrando as primeiras {count}; digite um caminho completo acima para abrir uma que não aparece.',
    loadError: 'Não foi possível abrir esta pasta.',
    selectionError: 'Não foi possível definir o diretório de trabalho.',
    validationError: 'Este caminho não pode ser usado como diretório de trabalho.',
    validationReasons: {
      notFound: 'A pasta não existe no servidor.',
      notDirectory: 'O caminho não aponta para uma pasta.',
      permissionDenied: 'O servidor não tem permissão para acessar esta pasta.',
    },
    chooseWorkdir: 'Escolher diretório de trabalho',
    changeWorkdir: 'Alterar diretório de trabalho: {name}',
    settingsLabel: 'Diretório de trabalho padrão',
    settingsDescription:
      'Novos chats em modo Agente usam esta pasta até que você escolha outra para o chat.',
    defaultLabel: 'Pasta padrão',
    defaultEmpty: 'Nenhuma pasta padrão selecionada',
    changeDefault: 'Escolher pasta',
    clearDefault: 'Limpar padrão',
    restrictToolsLabel: 'Restringir ferramentas ao diretório de trabalho',
    restrictToolsDescription:
      'Quando ativado, ferramentas integradas de arquivo e shell não podem usar caminhos fora do diretório de trabalho. Isso é uma proteção, não um sandbox — comandos shell ainda podem acessar outros caminhos no servidor.',
    restrictToolsInherit: 'Usar padrão do workspace ({state})',
    restrictToolsOn: 'Restrito ao diretório de trabalho',
    restrictToolsOff: 'Sem restrição',
    restrictToolsGlobalOn: 'ativado',
    restrictToolsGlobalOff: 'desativado',
    restrictToolsChatOverrideLabel: 'Restrição de caminhos das ferramentas neste chat',
    sidePanelTitle: 'Painel lateral do agente',
    sidePanelDescription:
      'Escolha quais painéis do workspace aparecem no modo Agente e organize a ordem deles.',
    widthLabel: 'Largura',
    widthDefaultHint: 'Arraste a borda da barra lateral para alterar. Padrão: {width}px.',
    sidePanelResetWidth: 'Redefinir largura',
    sidePanelShow: 'Mostrar {panel}',
    sidePanelMoveUp: 'Mover {panel} para cima',
    sidePanelMoveDown: 'Mover {panel} para baixo',
    sidePanelOpen: 'Abrir painel lateral do agente',
    sidePanelCollapse: 'Recolher painel lateral do agente',
    sidePanelClose: 'Fechar painel lateral do agente',
    sidePanelResize: 'Redimensionar painel lateral do agente',
    sidePanelNavigation: 'Painéis do agente',
    sidePanelSwitch: 'Mostrar painel {panel}',
    chatSidebarTitle: 'Barra lateral de chats',
    chatSidebarDescription:
      'Arraste a borda da barra lateral no desktop para ver títulos de chat mais longos.',
    chatSidebarResetWidth: 'Redefinir largura da barra lateral',
    chatSidebarResize: 'Redimensionar barra lateral de chats',
    breadcrumbIn: 'em',
    breadcrumbDirty: 'Alterações não commitadas',
    breadcrumbDirtyShort: 'Alterado',
  },

  sidebar: {
    groups: {
      today: 'Hoje',
      yesterday: 'Ontem',
      thisWeek: 'Esta semana',
    },
    searchPlaceholder: 'Buscar chats…',
    searchNoResultsHint: 'Tente outro título, pasta ou agente.',
    clearSearch: 'Limpar busca',
    loadingMore: 'Carregando mais chats…',
    loadMore: 'Carregar mais chats',
    currentChatGroup: 'Chat aberto',
    activity: {
      answering: 'Respondendo',
      waiting: 'Aguardando você',
    },
    // Rótulos de harness estilo terminal — nomes de marca, iguais nos dois idiomas.
    runner: {
      mango: 'mango',
      codex: 'codex',
      claude: 'claude',
      cursor: 'cursor',
      antigravity: 'antigravity',
    },
    git: {
      dirtyOne: '{count} alteração não commitada',
      dirtyOther: '{count} alterações não commitadas',
      // Descreve as setas ↑/↓ do resumo para quem não as enxerga.
      sync: '{ahead} à frente, {behind} atrás',
    },
  },

  commandPalette: {
    title: 'Paleta de comandos',
    open: 'Abrir paleta de comandos',
    placeholder: 'Buscar chats, ações e configurações…',
    emptyHint: 'Tente um título de chat, uma pasta, um agente ou uma aba de configurações.',
    sections: {
      sessions: 'Chats',
      actions: 'Ações',
      navigate: 'Ir para',
      environments: 'Ambientes',
    },
    hints: {
      navigate: 'navegar',
      run: 'executar',
      sections: 'seções',
    },
    keys: {
      /** The legend printed on the key, which is abbreviated per locale. */
      escape: 'Esc',
    },
    actions: {
      newChatWith: 'Novo chat com {runner}',
      switchToLight: 'Mudar para o tema claro',
      switchToDark: 'Mudar para o tema escuro',
      chooseWorkdir: 'Escolher diretório de trabalho',
      refreshQuota: 'Atualizar cota do {runner}',
      // A trilha não tem atalho de teclado para trocar de painel, então a
      // paleta é o caminho acessível — não uma conveniência.
      openGithubPanel: 'Abrir o painel do GitHub',
      reviewRequests: 'Revisões esperando por mim',
    },
  },

  git: {
    title: 'Repositório',
    refresh: 'Atualizar estado do repositório',
    renameDiff: {
      renamedUnchanged: 'Renomeado sem mudanças no conteúdo.',
      copiedUnchanged: 'Copiado sem mudanças no conteúdo.',
    },
    conflictDiff: {
      'both-modified': 'Conflito: os dois lados alteraram este arquivo.',
      'both-added': 'Conflito: os dois lados adicionaram este arquivo.',
      'deleted-by-us':
        'Conflito: o lado atual (HEAD) excluiu este arquivo e o lado que está chegando o alterou.',
      'deleted-by-them':
        'Conflito: o lado que está chegando excluiu este arquivo e o lado atual (HEAD) o alterou.',
      'added-by-us':
        'Conflito: só o lado atual (HEAD) adicionou um arquivo aqui. Isso acontece quando os dois lados renomeiam o mesmo arquivo.',
      'added-by-them':
        'Conflito: só o lado que está chegando adicionou um arquivo aqui. Isso acontece quando os dois lados renomeiam o mesmo arquivo.',
      'both-deleted':
        'Conflito: nenhum lado manteve um arquivo neste caminho. Isso acontece quando os dois lados renomeiam o mesmo arquivo.',
      sameAsOurs: 'O arquivo no disco é igual ao do lado atual (HEAD).',
      sameAsTheirs: 'O arquivo no disco é igual ao do lado que está chegando.',
    },
    loading: 'Lendo o repositório…',
    loadError: 'Não foi possível ler o estado do repositório.',
    unavailableTitle: 'Git não está disponível',
    unavailableHint: 'Instale o Git no servidor para inspecionar este diretório de trabalho.',
    noWorkdir: 'Escolha um diretório de trabalho para inspecionar o repositório.',
    noRepositoryTitle: 'Nenhum repositório Git',
    noRepositoryHint:
      'Inicialize o Git neste diretório de trabalho para acompanhar as alterações do agente.',
    initialize: 'Inicializar repositório',
    initializing: 'Inicializando…',
    initializeFailed: 'Não foi possível inicializar o repositório.',
    cleanTitle: 'Árvore de trabalho limpa',
    cleanHint: 'Nenhuma alteração local para revisar.',
    mergePendingTitle: 'Merge não concluído',
    mergePendingHint:
      'Os arquivos do merge são iguais aos deste branch, por isso nenhum aparece na lista. Escreva um resumo e faça o commit para concluir o merge.',
    mergePendingChangesHint:
      'Nada está preparado para o merge. Se você fizer o commit agora, ele termina com os arquivos como estão neste branch. Se uma alteração abaixo faz parte do merge, prepare-a antes.',
    operation: {
      titles: {
        merge: 'Merge não concluído',
        'cherry-pick': 'Cherry-pick não concluído',
        revert: 'Revert não concluído',
        rebase: 'Rebase não concluído',
        am: 'Patches não aplicados por completo',
      },
      merge:
        'Faça o commit para concluir o merge ou desista dele com "git merge --abort" no terminal.',
      cherryPick:
        'Enquanto não for concluído, um commit feito aqui pode levar o autor do commit escolhido, mesmo que seja outro trabalho. Execute "git cherry-pick --continue" no terminal para concluir ou "git cherry-pick --abort" para desistir.',
      cherryPickNothingStaged:
        'Não há nada preparado para ele, e um commit feito aqui pode levar o autor do commit escolhido, mesmo que seja outro trabalho. Se não sobrou nada dele para o commit, execute "git cherry-pick --skip" no terminal ou "git cherry-pick --abort" para desistir.',
      revert:
        'Faça o commit ou execute "git revert --continue" para concluir, ou "git revert --abort" para desistir.',
      revertNothingStaged:
        'Não há nada preparado para ele. Se não sobrou nada dele para o commit, execute "git revert --skip" no terminal ou "git revert --abort" para desistir.',
      replaying:
        'Resolva e prepare os conflitos, se houver, e execute "git {operation} --continue" no terminal. Ele mantém o autor e a mensagem do commit que está sendo aplicado, por isso não há caixa de commit aqui. "git {operation} --abort" desiste.',
      paused:
        'O Git parou aqui para você fazer mudanças. Faça os commits necessários e execute "git rebase --continue" no terminal. "git rebase --abort" volta ao ponto de partida.',
      betweenCommits:
        'Esta etapa já tem commit, e há mais commits na fila. Execute "git {operation} --continue" no terminal para seguir ou "git {operation} --abort" para desistir do restante.',
      appliedByHand:
        'Esta etapa já tem commit. Execute "git {operation} --skip" no terminal para seguir. Seu commit é mantido.',
      switchRefused:
        'Não é possível mudar de branch com um "git {operation}" em andamento. Antes, execute "git {operation} --continue" ou "git {operation} --abort" no terminal.',
    },
    detachedAt: 'HEAD destacado em {commit}',
    navigation: {
      changes: 'Alterações',
      history: 'Histórico',
    },
    menu: {
      open: 'Mais ações do repositório',
      stash: 'Stashes…',
      amend: 'Alterar o commit mais recente…',
      prune: 'Remover branches excluídas ao buscar',
    },
    branch: {
      menu: 'Mudar branch',
      itemMenu: 'Mais ações para {branch}',
      tracking: 'Acompanha {upstream}',
      switchTo: 'Mudar para {branch}',
      checkoutRemote: 'Obter {branch}',
      create: 'Criar branch',
      createPlaceholder: 'feat/nome-da-branch',
      created: 'Branch {branch} criada e selecionada.',
      switched: 'Branch alterada para {branch}.',
      actionError: 'Não foi possível mudar a branch.',
      empty: 'Nenhuma branch local encontrada.',
      localSection: 'Locais',
      remoteSection: 'Remotas',
      checkoutBlockedTitle: 'Alterações locais impedem esta troca',
      checkoutBlockedHint:
        'Salve o trabalho atual em um stash, incluindo arquivos não rastreados, e troque de branch com segurança.',
      conflictingPaths: 'Arquivos que seriam sobrescritos',
      cancel: 'Manter branch atual',
      stashAndSwitch: 'Salvar e trocar',
      stashMessage: 'Antes de mudar para {branch}',
      rename: 'Renomear',
      renameTitle: 'Renomear {branch}',
      renameLabel: 'Novo nome da branch',
      renameConfirm: 'Renomear branch',
      renameCancel: 'Cancelar',
      renamed: 'Branch renomeada para {branch}.',
      delete: 'Excluir',
      deleteTitle: 'Excluir {branch}?',
      deleteHint: 'Remove a branch local. Commits alcançáveis por outra branch permanecem.',
      deleteConfirm: 'Excluir branch',
      deleteCancel: 'Manter branch',
      deleted: 'Branch {branch} excluída.',
      deleteNotMergedTitle: 'A branch tem trabalho não integrado',
      deleteNotMergedHint:
        'Commits desta branch não existem em nenhuma outra. Excluir mesmo assim descarta esse trabalho.',
      deleteNotMergedConfirm: 'Excluir mesmo assim',
      deleteChanged:
        'Nada foi excluído: {branch} mudou depois da confirmação. Exclua de novo para ver onde ela está agora.',
    },
    keepCommits: {
      title: 'Estes commits não estão em nenhuma branch',
      hint: 'O HEAD está destacado, e nenhuma branch ou tag tem os commits até este. Se você continuar sem uma branch, não poderá mais chegar a eles por aqui, e o Git os exclui com o tempo.',
      nameLabel: 'Nome da branch que os mantém',
      create: 'Criar branch e continuar',
      created: 'Branch {branch} criada para manter os commits.',
      createFailed: 'Não foi possível criar a branch.',
      abandon: 'Continuar sem uma branch',
      cancel: 'Cancelar',
    },
    remote: {
      fetch: 'Buscar',
      pullOne: 'Baixar {count} commit',
      pullOther: 'Baixar {count} commits',
      pushOne: 'Enviar {count} commit',
      pushOther: 'Enviar {count} commits',
      publish: 'Publicar branch',
      fetched: 'Referências remotas atualizadas.',
      pulled: 'Branch avançada com fast-forward.',
      pushed: 'Branch enviada.',
      actionError: 'A operação remota falhou.',
      syncSummary: '↑{ahead} ↓{behind}',
      authRequired:
        'A autenticação do Git é necessária. Verifique o credential helper ou o agente SSH no servidor.',
      nonFastForward:
        'Esta branch não pode avançar com fast-forward. Resolva a divergência no terminal e atualize.',
      historyDiverged:
        'O histórico remoto divergiu. Busque e resolva no terminal antes de enviar de novo.',
      remoteChanged:
        'Nada foi enviado: a branch remota não está no commit que você aceitou substituir. Busque e confira antes de enviar de novo.',
      forcePush: 'Forçar push (com lease)',
      forcePushConfirmTitle: 'Forçar o push reescreve o remoto',
      forcePushConfirmHint:
        'O commit remoto abaixo é substituído pela sua branch. O envio é recusado se o remoto mudou desde então. Continue somente se esta branch for sua.',
      forcePushConfirm: 'Forçar push',
      forcePushCancel: 'Cancelar',
      forcePushed: 'Branch enviada com force-with-lease.',
    },
    history: {
      loading: 'Lendo histórico…',
      loadError: 'Não foi possível carregar o histórico de commits.',
      empty: 'Nenhum commit ainda.',
      loadMore: 'Carregar commits anteriores',
      loadingMore: 'Carregando…',
      back: 'Voltar ao histórico',
      filesChangedOne: '{count} arquivo alterado',
      filesChangedOther: '{count} arquivos alterados',
      additionsLabel: 'Adições: {count}',
      deletionsLabel: 'Exclusões: {count}',
      binary: 'Binário',
      commitDetails: 'Detalhes do commit',
    },
    diff: {
      back: 'Fechar diff',
      loading: 'Carregando diff…',
      loadError: 'Não foi possível carregar o diff do arquivo.',
      empty: 'Nenhuma alteração textual neste arquivo.',
      binary: 'Arquivo binário alterado. A visualização em texto não está disponível.',
      view: 'Ver diff de {path}',
      staged: 'Alterações preparadas',
      worktree: 'Alterações da árvore de trabalho',
    },
    newFolder: 'Pasta nova. Prepare-a para ver os arquivos dela.',
    groups: {
      staged: 'Preparadas',
      changes: 'Alterações',
      conflicted: 'Conflitos',
    },
    status: {
      modified: 'Modificado',
      added: 'Adicionado',
      deleted: 'Excluído',
      renamed: 'Renomeado',
      copied: 'Copiado',
      untracked: 'Não rastreado',
      conflicted: 'Em conflito',
      typeChanged: 'Tipo alterado',
    },
    submodule: {
      ownChanges: 'Arquivos alterados dentro deste submódulo. Faça o commit ou descarte lá.',
      newCommits:
        'Em outro commit. Prepare-o para registrar esse commit, ou execute "git submodule update" em um terminal para voltar.',
    },
    actions: {
      stage: 'Preparar {path}',
      unstage: 'Remover {path} da preparação',
      stageAll: 'Preparar tudo em {group}',
      unstageAll: 'Remover tudo de {group} da preparação',
      groupMenu: 'Mais ações em {group}',
      failed: 'A ação do Git falhou.',
      viewDiff: 'Ver diff de {path}',
    },
    discard: {
      restorePath: 'Descartar alterações da árvore de trabalho em {path}',
      deletePath: 'Excluir arquivo não rastreado {path}',
      discardAll: 'Descartar tudo em {group}',
      restoreAllButton: 'Descartar alterações rastreadas',
      deleteAllButton: 'Excluir arquivos não rastreados',
      restoreTitle: 'Descartar alterações da árvore de trabalho?',
      deleteTitle: 'Excluir arquivos não rastreados?',
      mixedTitle: 'Descartar alterações e excluir arquivos?',
      mixedHint:
        'Restaura o conteúdo não preparado dos arquivos rastreados e exclui do disco os arquivos não rastreados. A exclusão não pode ser desfeita.',
      confirmMixed: 'Descartar e excluir',
      mixedDone: 'Alterações descartadas e arquivos não rastreados excluídos.',
      restoreHint:
        'Restaura apenas o conteúdo não preparado da árvore de trabalho. As alterações preparadas permanecem no índice.',
      deleteHint: 'Exclui permanentemente do disco os arquivos não rastreados selecionados.',
      cancel: 'Cancelar',
      confirmRestore: 'Descartar alterações',
      confirmDelete: 'Excluir arquivos',
      restored: 'Alterações da árvore de trabalho descartadas.',
      deleted: 'Arquivos não rastreados excluídos.',
    },
    conflicts: {
      hint: 'Resolva os marcadores de conflito na árvore de trabalho e prepare os arquivos corrigidos.',
      markersTitle: 'Ainda há marcadores de conflito',
      markersHint:
        'Estes arquivos ainda têm linhas como <<<<<<< ou =======. Preparar marca o conflito como resolvido, e um commit incluiria essas linhas.',
      markersConfirm: 'Preparar mesmo assim',
      markersCancel: 'Continuar resolvendo',
    },
    commit: {
      titleLabel: 'Resumo',
      titlePlaceholder: 'ex. Corrige o redirecionamento após o login',
      titleCount: '{count}/72',
      bodyLabel: 'Descrição (opcional)',
      bodyPlaceholder: 'ex. O redirecionamento usava uma sessão expirada',
      generate: 'Gerar mensagem',
      generating: 'Gerando mensagem…',
      generateError: 'Não foi possível gerar uma mensagem de commit.',
      generateEmpty: 'O modelo respondeu sem um título.',
      truncatedNotice: 'O diff era grande e foi truncado antes da geração.',
      amendLabel: 'Alterar o commit mais recente',
      amendHint: 'Substitui o commit local mais recente.',
      amendExit: 'Sair do modo de alteração',
      replaying:
        'Nada foi commitado: um "git {operation}" está aplicando um commit. Prepare os arquivos resolvidos e execute "git {operation} --continue" no terminal.',
      amendTargetChanged:
        'Nada foi alterado: o commit mais recente mudou desde que você começou. Comece de novo para vê-lo.',
      submit: 'Criar commit',
      submitting: 'Criando commit…',
      success: 'Commit {hash} criado',
      error: 'Não foi possível criar o commit.',
      signingFailed:
        'O Git não conseguiu assinar o commit. Confira a sua chave de assinatura GPG ou SSH.',
      signingKeyLocked:
        'O Git não conseguiu assinar o commit: a chave precisa da senha, e o Git não tem como pedi-la aqui. Desbloqueie a chave no seu agente SSH ou GPG e crie o commit de novo.',
    },
    commitActions: {
      menu: 'Mais ações de commit',
      commit: 'Criar commit',
      stageAllAndCommit: 'Preparar tudo e commitar',
      nothingStagedHint: 'Nada foi preparado. Prepare arquivos ou escolha "{action}" no menu.',
      commitAndPush: 'Commit e push',
      commitAndSync: 'Commit e sync',
      stageFailed: 'Não foi possível preparar as alterações. Nenhum commit foi criado.',
      pullFailedFirst: 'Não foi possível baixar do remoto. Nenhum commit foi criado.',
      pullFailed: 'Commit criado, mas não foi possível baixar do remoto.',
      pushFailed: 'Commit criado, mas o push falhou.',
      pushed: 'Commit {hash} criado e enviado',
      synced: 'Commit {hash} criado e sincronizado',
    },
    pushTarget: {
      destination: 'O push vai para {remote}',
      push: 'Enviar branch para {remote}',
      pushCountOne: 'Enviar {count} commit para {remote}',
      pushCountOther: 'Enviar {count} commits para {remote}',
      pushed: 'Branch enviada para {remote}.',
      forcePushed: 'Branch enviada para {remote} com force-with-lease.',
      committedAndPushed: 'Commit {hash} criado e enviado para {remote}',
      committedAndSynced: 'Commit {hash} criado, remoto baixado e branch enviada para {remote}',
      upstreamGone: '{upstream} não existe mais no remoto',
      publishAgain: 'Publicar branch de novo',
    },
    headMessage: {
      loading: 'Lendo o commit mais recente…',
      loadError: 'Não foi possível ler a mensagem do commit mais recente.',
    },
    amendConfirm: {
      title: 'Alterar o commit reescreve o histórico',
      description:
        'A alteração substitui o commit mais recente. Continue somente quando for seguro reescrever o histórico local.',
      cancel: 'Cancelar',
      confirm: 'Confirmar alteração',
    },
    commitMessageOverwrite: {
      title: 'Substituir a mensagem atual?',
      description:
        'Uma sugestão foi gerada, mas o formulário já contém texto. Confirme para substituir o título e o corpo atuais.',
      cancel: 'Manter mensagem atual',
      confirm: 'Usar sugestão',
    },
    stash: {
      title: 'Stashes',
      messageLabel: 'Mensagem do stash',
      messagePlaceholder: 'ex. Refatoração do login pela metade (opcional)',
      includeUntracked: 'Incluir arquivos não rastreados',
      save: 'Salvar stash',
      saving: 'Salvando…',
      empty: 'Nenhum stash salvo.',
      loading: 'Carregando stashes…',
      loadError: 'Não foi possível carregar os stashes.',
      pop: 'Restaurar e remover',
      popLabel: 'Restaurar e remover o stash {message}',
      apply: 'Aplicar',
      applyLabel: 'Aplicar o stash {message} mantendo-o na pilha',
      drop: 'Descartar',
      dropLabel: 'Descartar o stash {message}',
      dropTitle: 'Descartar este stash?',
      dropHint:
        'Remove a entrada da pilha de stashes. O trabalho guardado nela não pode ser recuperado.',
      dropConfirm: 'Descartar stash',
      dropCancel: 'Manter stash',
      saveSuccess: 'Trabalho salvo em um stash.',
      nothingSaved: 'Nada foi salvo no stash: não há alterações.',
      nothingSavedTracked:
        'Nada foi salvo no stash: os arquivos rastreados não têm alterações. Para salvar arquivos novos, ative "{option}".',
      operationUnfinished:
        'Nada foi salvo no stash: há um "git {operation}" não concluído, e o stash o descartaria. Conclua-o antes ou desista dele com "git {operation} --abort" no terminal.',
      operationReplaying:
        'Nada foi salvo no stash: um "git {operation}" está aplicando um commit, e o stash o deixaria de fora. Antes, execute "git {operation} --continue" ou "git {operation} --abort" no terminal.',
      conflictsUnresolved:
        'Nada foi salvo no stash: ainda há arquivos em conflito. Resolva e prepare-os antes.',
      popSuccess: 'Stash restaurado e removido.',
      applySuccess: 'Stash aplicado. A entrada continua salva.',
      dropSuccess: 'Stash descartado.',
      actionError: 'A ação de stash falhou.',
      changedError:
        'Nada foi alterado: este stash não existe mais ou aparece mais de uma vez na lista. A lista foi atualizada.',
      close: 'Fechar stashes',
    },
    worktrees: {
      title: 'Worktrees',
      loading: 'Lendo as worktrees…',
      loadError: 'Não foi possível ler as worktrees deste repositório.',
      empty: 'Este repositório tem apenas a worktree principal.',
      add: 'Adicionar worktree',
      addTitle: 'Nova worktree',
      pathLabel: 'Caminho da worktree',
      pathHint: 'Absoluto, iniciado com ~ ou relativo à raiz do repositório.',
      pathPlaceholder: '../painel-feature',
      branchLabel: 'Branch',
      branchPlaceholder: 'feat/painel',
      modeLabel: 'Branch a ser usada',
      modeNew: 'Criar uma nova branch',
      modeExisting: 'Usar uma branch existente',
      submit: 'Criar worktree',
      submitting: 'Criando…',
      cancel: 'Cancelar',
      added: 'Worktree criada em {path}.',
      open: 'Worktree em {path}',
      removeLabel: 'Remover a worktree em {path}',
      removeTitle: 'Remover esta worktree?',
      removeHint:
        'Exclui o diretório de trabalho do disco. A branch e seus commits permanecem no repositório.',
      removeDetachedHint:
        'Exclui o diretório de trabalho do disco. Se ela tiver commits que nenhuma branch ou tag tem, você será consultado antes.',
      removeConfirm: 'Remover worktree',
      removeCancel: 'Manter worktree',
      removed: 'Worktree removida.',
      force: 'Descartar o trabalho não commitado dessa worktree',
      submodulesTitle: 'Esta worktree tem submódulos',
      submodulesHint:
        'O Git só a remove com "{option}" marcado. As alterações e os commits não enviados dentro dos submódulos são perdidos.',
      actionError: 'A ação de worktree falhou.',
      changedError:
        'Nada foi removido: essa worktree está em outro commit agora. A lista foi atualizada.',
      badges: {
        main: 'Principal',
        current: 'Este chat',
        otherChat: 'Outro chat',
        detached: 'Destacada',
        locked: 'Bloqueada',
        prunable: 'Removível',
      },
      otherChatReason:
        'Outro chat está trabalhando nesta worktree. Aponte-o para outro lugar antes de removê-la.',
      lockedReason: 'Bloqueada: {reason}',
      prunableReason: 'Removível: {reason}',
      detached: 'Destacada em {commit}',
    },
  },

  github: {
    title: 'GitHub',
    loading: 'Lendo o contexto do GitHub…',
    /**
     * O vocabulário de badges de pull request, com chaves em minúsculas porque o
     * único consumidor indexa com `state.toLowerCase()` e o bloco carrega
     * `draft`, que não é um estado de pull request.
     */
    states: {
      open: 'Aberto',
      closed: 'Fechado',
      merged: 'Integrado',
      draft: 'Rascunho',
    },

    panel: {
      inbox: 'Esperando por você',
      repo: 'Neste repositório',
      prs: 'Pull requests',
      issues: 'Issues',
      checks: 'Verificações',
      noWorkdir: 'Aponte este chat para uma pasta para ver os pull requests e as issues dela.',
      open: 'Abrir o painel do GitHub',
      back: 'Voltar para a lista',
      branchChip: '#{number} · {status}',
    },

    /** Resumo de uma linha das verificações, para o chip do painel Repositório. */
    chip: {
      checksFailing: 'verificações falhando',
      checksRunning: 'verificações em execução',
      checksPassing: 'verificações passaram',
      noChecks: 'sem verificações',
    },

    /**
     * Anotação por branch na lista de branches. Só `MERGED` ganha uma frase
     * própria. Diz que o pull request foi integrado, não que apagar a branch é
     * seguro — quem decide isso é a própria recusa do Git numa ponta não
     * integrada.
     */
    branchPr: {
      merged: 'integrado',
    },

    /**
     * Chaveado pelo valor de rede dos quatro estados de "sem conexão", para o
     * painel indexar direto pela resposta em vez de fazer um switch. Uma frase
     * por estado e uma dica dizendo o que fazer a respeito.
     */
    connection: {
      'gh-not-installed': 'A CLI do GitHub não está instalada onde este chat roda.',
      'not-authenticated': 'A CLI do GitHub não está autenticada onde este chat roda.',
      'no-remote': 'Este repositório não tem remoto configurado.',
      'not-a-github-remote': 'Este repositório não tem um remoto no GitHub.',
    },
    connectionHint: {
      'gh-not-installed': 'Instale a CLI do GitHub naquela máquina e atualize.',
      'not-authenticated': 'Execute isto naquela máquina e atualize.',
      'no-remote': 'Adicione um remoto com {command} naquela máquina e atualize.',
      'not-a-github-remote': 'O painel do GitHub só lê repositórios hospedados no GitHub.',
    },

    empty: {
      prs: 'Nenhum pull request corresponde a este filtro.',
      issues: 'Nenhuma issue corresponde a este filtro.',
      inbox: 'Nada aguardando a sua revisão.',
      checks: 'Este pull request não executa verificações.',
      threads: 'Nenhum comentário de revisão neste pull request.',
    },

    issueState: {
      OPEN: 'Aberta',
      CLOSED: 'Fechada',
    },
    reviewDecision: {
      APPROVED: 'Aprovado',
      CHANGES_REQUESTED: 'Mudanças solicitadas',
      REVIEW_REQUIRED: 'Revisão necessária',
    },
    /** Fica fora de `reviewDecision`: "nenhuma" é um null, não um membro da união. */
    reviewDecisionNone: 'Ainda sem revisão',
    /** Revisões sem veredito, em um pull request para o qual o GitHub não toma decisão. */
    reviewWithoutVerdict: {
      COMMENTED: 'Tem comentários de revisão',
      DISMISSED: 'Revisão descartada',
    },
    checkBucket: {
      pass: 'Passou',
      fail: 'Falhou',
      pending: 'Em execução',
      skipping: 'Ignorada',
      cancel: 'Cancelada',
    },
    mergeState: {
      BEHIND: 'Atrás da branch base',
      BLOCKED: 'Merge bloqueado',
      CLEAN: 'Pronto para integrar',
      DIRTY: 'Conflita com a branch base',
      DRAFT: 'Ainda é rascunho',
      HAS_HOOKS: 'Pronto para integrar, com hooks do repositório',
      UNKNOWN: 'Estado do merge desconhecido',
      UNSTABLE: 'Pode ser integrado, mas há verificações falhando',
    },
    mergeable: {
      MERGEABLE: 'Sem conflitos',
      CONFLICTING: 'Com conflitos',
      UNKNOWN: 'Verificando conflitos',
    },
    prFilter: {
      open: 'Abertos',
      mine: 'Meus',
      'review-requested': 'Revisão solicitada',
      all: 'Todos',
    },
    issueFilter: {
      open: 'Abertas',
      assigned: 'Atribuídas a mim',
      mine: 'Criadas por mim',
    },

    row: {
      number: '#{number}',
      draft: 'Rascunho',
      author: 'por {author}',
      bot: 'bot',
      diffStatOne: '+{additions} / -{deletions} em {files} arquivo',
      diffStatOther: '+{additions} / -{deletions} em {files} arquivos',
      assignees: 'Atribuída a {assignees}',
      unassigned: 'Sem responsável',
      labels: 'Labels',
    },

    actions: {
      openInBrowser: 'Abrir no navegador',
      copyUrl: 'Copiar URL',
      copyReference: 'Copiar owner/repo#123',
      copied: 'Copiado para a área de transferência.',
      pasteReference: 'Colar a referência na mensagem',
      reviewCommentsToComposer: 'Enviar os comentários de revisão para o compositor',
      issueToNewChat: 'Abrir um novo chat a partir desta issue',
      createPr: 'Criar pull request',
      markReady: 'Marcar como pronto para revisão',
      checkout: 'Fazer checkout desta branch',
      refresh: 'Atualizar',
      pushAndCreatePr: 'Publicar a branch e criar o pull request',
    },

    createPr: {
      titleLabel: 'Título',
      titlePlaceholder: 'ex. Corrige o redirecionamento após o login',
      bodyLabel: 'Descrição',
      bodyPlaceholder: 'ex. O redirecionamento usava uma sessão expirada',
      draftLabel: 'Criar como rascunho',
      submit: 'Criar pull request',
      cancel: 'Cancelar',
      success: 'Pull request #{number} criado.',
      createdUnreadable:
        'O pull request foi criado, mas não foi possível ler seus detalhes. Não o crie novamente.',
      openOnGithub: 'Abrir no GitHub',
      done: 'Concluir',
      pushHint:
        'O remoto ainda não tem todos os commits desta branch. Eles serão enviados antes de o pull request ser aberto.',
      pushError: 'Não foi possível publicar a branch, então o pull request não foi criado.',
      noBranch: 'Faça checkout de uma branch para criar um pull request.',
      onBaseBranch:
        'Os pull requests entram em {branch}, que é a branch atual. Para abrir um, primeiro crie uma nova branch no painel Repositório. Os seus commits vão junto.',
      readOnly:
        'As escritas no GitHub estão desativadas nesta máquina, então aqui os pull requests só podem ser lidos.',
    },

    /**
     * O texto que a ação "comentários de revisão" escreve no compositor. Fica
     * no i18n como qualquer outra frase visível: é uma mensagem que a pessoa lê
     * e edita antes de enviar, não um formato de rede.
     */
    reviewTask: {
      heading: 'Resolva estes comentários de revisão ainda abertos em {reference}:',
      withLine: '{path}:{line}',
      noLine: '{path}',
      comment: '{author}: {body}',
      unknownAuthor: 'alguém',
      truncated:
        'Este pull request tem mais conversas de revisão ou comentários do que couberam aqui — confira {reference} no GitHub para ver o restante.',
    },

    staleness: {
      updated: 'Atualizado {relative}',
      refreshing: 'Atualizando…',
    },

    errors: {
      prs: 'Não foi possível carregar os pull requests.',
      issues: 'Não foi possível carregar as issues.',
      inbox: 'Não foi possível carregar a sua fila de revisões.',
      checks: 'Não foi possível carregar as verificações.',
      threads: 'Não foi possível carregar os comentários de revisão.',
      action: 'A ação do GitHub falhou.',
    },

    markedReady: 'Pull request marcado como pronto para revisão.',
    writeFailed: {
      create: 'Não foi possível criar o pull request.',
      ready: 'Não foi possível marcar o pull request como pronto para revisão.',
      checkout: 'Não foi possível fazer checkout da branch do pull request.',
    },
    writeReason: {
      'pull-request-exists': 'Esta branch já tem um pull request aberto.',
      'no-commits': 'A branch não tem commits que faltem na branch base.',
      'head-is-base':
        'Nada foi enviado: esta é a branch que receberia o pull request. Primeiro, crie uma nova branch no painel Repositório. Os seus commits vão junto.',
      'base-unknown':
        'Nada foi enviado: esta pode ser a branch que receberia o pull request, e nenhum remoto do Git tem o nome atual do repositório do GitHub. Atualize a URL do remoto dele ou adicione um remoto para ele.',
      'branch-not-pushed': 'Primeiro, publique a branch no GitHub.',
      'description-too-long':
        'A descrição é longa demais para a máquina Windows em que este chat roda. Reduza para no máximo 29.000 caracteres.',
      'not-allowed':
        'A conta do GitHub conectada na máquina deste chat não tem permissão para isso.',
      'local-changes':
        'Há arquivos com alterações sem commit no caminho. Faça commit ou stash deles, ou mova-os, antes de tentar de novo.',
      'branch-in-other-worktree': 'A branch está em uso em outro worktree.',
      'branch-diverged':
        'A sua cópia local da branch tem commits que o pull request não tem, por isso ela não foi atualizada.',
      'applied-unreadable':
        'A alteração foi feita, mas não foi possível ler o pull request de volta. Atualize para vê-lo.',
    },
  },

  terminal: {
    title: 'Terminal',
    newSession: 'Novo terminal',
    closeSession: 'Fechar terminal',
    rename: 'Renomear terminal',
    renameLabel: 'Nome do terminal',
    popOut: 'Abrir em uma janela',
    openInWindow: 'Este terminal está aberto em outra janela.',
    takeOver: 'Trazer para cá',
    tabs: 'Sessões de terminal',
    empty: 'Nenhum terminal aberto para este chat',
    emptyHint: 'Abra um para executar comandos neste ambiente.',
    reconnecting: 'Reconectando…',
    disconnected: 'Desconectado do terminal.',
    notFound: 'Esta sessão de terminal não existe mais.',
    refused: 'Esta sessão de terminal não pode ser aberta daqui.',
    openFailed: 'Não foi possível abrir um terminal. Tente novamente.',
    closeFailed: 'Não foi possível fechar o terminal. Tente novamente.',
    renameFailed: 'Não foi possível renomear o terminal. Tente novamente.',
    listFailed: 'Não foi possível carregar os terminais.',
    exited: 'Processo encerrado com código {code}.',
    exitedBySignal: 'Processo encerrado por {signal}.',
    exitedConsentRevoked: 'Terminal fechado porque o acesso ao shell foi revogado.',
    dropped: '{bytes} bytes de saída foram descartados porque o visualizador não acompanhou.',
    runtimeDisconnected: 'O runtime se desconectou; esta sessão terminou.',
    inputNotConfirmed:
      'Sua entrada não foi entregue: não foi possível confirmar o acesso ao shell a tempo. Digite novamente.',
    inputRefused: 'Sua entrada não foi entregue ao shell.',
    closeConfirmTitle: 'Fechar este terminal?',
    closeConfirmDescription: 'O shell e tudo o que ele estiver executando serão interrompidos.',
    cancel: 'Cancelar',
    unavailableTitle: 'Terminal indisponível',
    unavailableTitleLimit: 'Limite de terminais atingido',
    manageSessions: 'Gerenciar terminais',
    unavailable: {
      disabled: 'Os terminais estão desligados neste hub.',
      limit: 'Você já tem o número máximo de terminais abertos.',
      notIsolated:
        'O runtime Local compartilha a conta do hub com outros usuários, então os terminais ficam desligados nele.',
      unavailable:
        'Este ambiente não pode abrir um terminal. Ele precisa de um shell e da permissão de shell.',
      runtimeUpdateRequired:
        'O runtime deste ambiente precisa de uma atualização antes que os terminais possam ser abertos com segurança.',
      runtimeUnavailable: 'O runtime não conseguiu abrir o terminal. Tente novamente.',
      disconnected: 'O ambiente não está conectado.',
    },
    page: {
      title: 'Terminal',
      openHere: 'Abrir aqui',
      hide: 'Ocultar',
      noSessions: 'Nenhum terminal aberto para este ambiente',
    },
    commands: {
      openPanel: 'Abrir painel do terminal',
      newSession: 'Nova sessão de terminal',
    },
  },

  common: {
    loading: 'Carregando…',
    appName: 'MangoStudio',
    downloadFilenamePrefix: 'mangostudio',
    mangoStudioLogo: 'Logo do MangoStudio',
    retry: 'Tentar novamente',
    noResultsFor: 'Nenhum resultado para “{query}”',
    contextIndicator: 'Indicador de uso de contexto',
    // Named by the sidebar, the account menu and the palette, which render before
    // the `settings` namespace is loaded.
    settings: 'Configurações',
    settingsNavigation: 'Navegação de configurações',
    openMenu: 'Abrir menu',
    closeMenu: 'Fechar menu',
    accountMenu: 'Menu da conta',
    disclaimer: 'A IA pode cometer erros. Confira os resultados.',
    dismissToast: 'Fechar notificação',
    notifications: 'Notificações',
  },

  library: {
    targets: {
      mangostudio: 'MangoStudio',
      claude: 'Claude Code',
      codex: 'Codex',
      cursor: 'Cursor',
      antigravity: 'Antigravity CLI',
    },
    title: 'Biblioteca',
    subtitle: 'O que cada agente enxerga, onde está e onde as cópias discordam.',
    tabs: {
      skills: 'Skills',
      subagents: 'Subagentes',
      commands: 'Comandos',
      instructions: 'Instruções',
      settings: 'Configurações',
      locations: 'Locais',
    },
    kinds: {
      skill: 'Skill',
      subagent: 'Subagente',
      command: 'Comando',
      instruction: 'Instrução',
      setting: 'Configuração',
      hook: 'Hook',
    },
    // Os mesmos substantivos dentro de uma frase ("Propagar skill gh"), onde o
    // rótulo acima poria uma maiúscula no meio dela.
    kindsInline: {
      skill: 'skill',
      subagent: 'subagente',
      command: 'comando',
      instruction: 'instrução',
      setting: 'configuração',
      hook: 'hook',
    },
    divergence: {
      single: 'Uma cópia',
      uniform: 'Cópias idênticas',
      divergent: 'Cópias diferentes',
      'not-comparable': 'Não comparável',
      incomparable: 'Versões de hash diferentes',
    },
    // Um rótulo por glifo da matriz. Nada aqui chama uma ausência de "faltando":
    // um recurso que o Cursor não tem costuma estar ausente de propósito.
    cellState: {
      'scan-incomplete': 'Não foi possível verificar a cobertura',
      present: 'Presente',
      absent: 'Ausente',
      shadowed: 'Duplicado, idêntico',
      divergent: 'Difere das outras cópias',
      'kept-different': 'Mantido diferente de propósito',
      'only-here': 'Só aqui',
      incomparable: 'Não dá para comparar',
    },
    cellStateShort: {
      'scan-incomplete': 'Verificação incompleta',
      present: 'Presente',
      absent: 'Ausente',
      shadowed: 'Duplicado',
      divergent: 'Difere',
      'kept-different': 'Mantido diferente',
      'only-here': 'Só aqui',
      incomparable: 'Não comparável',
    },
    cellHint: {
      'scan-incomplete': 'Não foi possível verificar alguns locais que este agente lê.',
      present: 'Este agente lê uma cópia deste recurso.',
      absent: 'Este agente não lê nenhuma cópia — o que muitas vezes é o correto.',
      shadowed: 'Duas cópias em locais diferentes, com o mesmo conteúdo.',
      divergent: 'O conteúdo aqui não é o mesmo das demais cópias.',
      'kept-different': 'Você decidiu que estas cópias devem ser diferentes.',
      'only-here': 'Este é o único agente que lê o recurso.',
      incomparable:
        'Os hashes destas cópias vieram de versões diferentes do runtime, então não dá para compará-los.',
    },
    invalidReason: {
      'path-escape': 'O caminho aponta para fora do local.',
      'invalid-slug': 'O nome não é utilizável como arquivo ou diretório.',
      'missing-entrypoint': 'O arquivo de entrada não existe.',
      'unexpected-entry-type': 'A entrada não é do tipo esperado.',
      unreadable: 'O conteúdo não pôde ser lido.',
      'too-large': 'O conteúdo excede o limite de leitura.',
      'invalid-metadata': 'Os metadados não puderam ser interpretados.',
      'unsafe-name': 'O nome de um dos arquivos internos não pode ser representado com segurança.',
    },
    scanDiagnostics: {
      heading: 'Não foi possível verificar alguns locais da biblioteca',
      legacy:
        'Este runtime não informa falhas de verificação dos locais. Atualize-o para distinguir locais vazios de falhas.',
      reason: {
        'permission-denied': 'Permissão negada. Verifique o acesso a este local.',
        'not-directory': 'O caminho deste local não aponta para um diretório.',
        unreadable: 'Não foi possível ler este local. Verifique o caminho e tente novamente.',
      },
    },
    unreadable: {
      heading: 'Entradas não reconhecidas',
      rule: 'Os nomes só podem usar letras, números, "_", "-" e ".", sem espaços ou outros caracteres.',
      reason: {
        'invalid-name': 'Este nome não corresponde ao padrão permitido.',
      },
    },
    format: {
      'markdown-plain': 'Markdown',
      'markdown-frontmatter': 'Markdown com frontmatter',
      mdc: 'MDC',
      'toml-agent': 'Agente TOML',
      'agent-profile-db': 'Perfil no banco',
      'json-settings': 'Configuração JSON',
      'toml-settings': 'Configuração TOML',
      'rules-dsl': 'Regras',
    },
    locationSettings: {
      description:
        'Só os diretórios ligados aqui são varridos. Isso vale para todas as máquinas; o estado ao lado de cada um é o que a máquina selecionada relata.',
      /**
       * Exibido no lugar das chaves até o hub detectar quais CLIs de agente
       * estão instaladas: a habilitação que mostraria é provisória.
       */
      detecting: 'Detectando agentes instalados…',
      scan: 'Varrer',
      /** Nome acessível: o switch de cada linha mostra só "Varrer" na tela. */
      scanLocation: 'Varrer {location}',
      alwaysOn: 'Sempre varrido',
      alwaysOnHint: 'Este diretório é do MangoStudio e ele não pode ficar cego a ele.',
      saveError: 'Não foi possível salvar a configuração de leitura.',
      entriesOne: '{count} entrada',
      entriesOther: '{count} entradas',
      missing: 'ainda não existe',
      readOnly: 'somente leitura',
      unsupported: 'indisponível nesta plataforma',
    },
    matrix: {
      resourceColumn: 'Recurso',
      selectAll: 'Selecionar todos os recursos visíveis',
      selectRow: 'Selecionar {resource}',
      // Toda célula é anunciada por extenso: o glifo sozinho não é acessível.
      cellLabel: '{resource} em {target}: {state}',
      openDetail: 'Abrir {resource}',
      legend: 'Legenda',
      empty: 'Nenhum recurso deste tipo foi encontrado.',
      emptyHint: 'Os locais que o MangoStudio lê podem estar vazios ou desativados.',
      emptyFiltered: 'Nenhum recurso corresponde a estes filtros.',
      clearFilters: 'Limpar filtros',
      selectedCount: 'Selecionados: {count}',
      clearSelection: 'Limpar seleção',
      propagate: 'Propagar',
      selectionOverLimit: 'Selecione no máximo {max} para propagar de uma vez.',
      loadError: 'Não foi possível carregar a biblioteca.',
      retry: 'Tentar novamente',
      locationGroup: 'Em {location}',
      locationGroupOther: 'Em outros locais',
    },
    filters: {
      search: 'Filtrar por nome',
      target: 'Agente',
      // O rótulo do seletor ("Agente:") já diz o que está sendo escolhido.
      anyTarget: 'Qualquer',
      location: 'Local',
      anyLocation: 'Qualquer',
      show: 'Mostrar',
      showAll: 'Tudo',
      showDivergent: 'Só divergentes',
      showKeptDifferent: 'Só mantidos diferentes',
      showSingleLocation: 'Só em um lugar',
      showShadowed: 'Só duplicados',
      sort: 'Ordenar',
      sortName: 'Nome',
      sortDivergence: 'Divergência',
      sortCoverage: 'Cobertura',
      sortModified: 'Modificação',
      groupByLocation: 'Agrupar por local',
      // The phone's one button for every control but the search.
      toggle: 'Filtros',
    },
    tooltip: {
      path: 'Caminho',
      hash: 'Conteúdo',
      modified: 'Modificado',
      alsoIn: 'Também em',
      absent: 'Nenhuma cópia em nenhum local que este agente lê.',
    },
    detail: {
      back: 'Voltar à matriz',
      contentHeading: 'Conteúdo',
      coverageHeading: 'Cobertura',
      // Par `*One` / `*Other`: o componente escolhe pela contagem (`usePlural`).
      copiesOne: '{count} cópia',
      copiesOther: '{count} cópias',
      modified: 'modificado {when}',
      compare: 'Comparar {left} ↔ {right}',
      compareHide: 'Fechar comparação',
      compareSelect: 'Escolha duas versões para comparar.',
      // Introduz um caminho posto em linha própria abaixo, sem marcador.
      via: 'Lido de',
      alsoIn: 'Também em',
      // O selo ao lado de cada cópia duplicada: se ela tem os mesmos bytes da
      // cópia que o agente de fato lê.
      shadowCopy: {
        identical: 'Idêntica',
        differs: 'Difere',
        unknown: 'Não comparável',
      },
      propagate: 'Propagar',
      remove: 'Remover',
      keptDifferent: {
        title: 'Mantido diferente de propósito',
        description:
          'Você aceitou estas versões, em todas as máquinas. Um conteúdo novo em uma das cópias traz o aviso de volta.',
        undo: 'Voltar a sinalizar',
        undoError: 'Não foi possível desfazer esta escolha. Tente de novo.',
      },
      notFound: 'Este recurso não existe mais na biblioteca.',
      loadError: 'Não foi possível verificar este recurso da biblioteca.',
      invalidInstance: 'Cópia ilegível em {location}',
      // 001 não normaliza fim de linha de propósito, então CRLF contra LF é uma
      // divergência real que num diff comum não aparece.
      whitespaceOnlyTitle: 'A diferença é só de espaços em branco',
      whitespaceOnlyDescription:
        'O texto é o mesmo depois de remover espaços, tabulações e quebras de linha. Um arquivo salvo com CRLF e outro com LF divergem de verdade, mesmo parecendo iguais.',
      entrypointOnly:
        'A comparação é do SKILL.md; os demais arquivos do diretório não entram nela.',
      identicalEntrypoint:
        'Os SKILL.md são idênticos, então a diferença está em outro arquivo do diretório.',
      notComparable:
        'Este tipo é somente leitura e cada agente guarda em um formato próprio, então comparar as cópias não diz nada acionável.',
      incomparable:
        'Os hashes destas cópias vieram de versões diferentes do runtime, então não dá para compará-los. Os arquivos ainda podem ser iguais. Atualize todos os runtimes conectados para a mesma versão e faça o scan de novo.',
    },
    diff: {
      error: 'Não foi possível ler o conteúdo desta cópia.',
      identical: 'As duas versões têm o mesmo texto.',
      truncated: 'O conteúdo foi truncado na leitura; a comparação pode estar incompleta.',
    },
    wizard: {
      title: 'Propagar {count} recursos',
      titleOne: 'Propagar {kind} {resource}',
      cancel: 'Cancelar',
      back: 'Voltar',
      continue: 'Continuar',
      stepConflict: 'Resolver conflitos',
      stepDestinations: 'Escolher destinos',
      stepReview: 'Revisar',
      stepResult: 'Resultado',
      previewError: 'Não foi possível montar a pré-visualização.',
      environmentsError: 'Não foi possível listar suas máquinas.',
      // Diferente de `previewError`: nada falhou, não havia o que perguntar.
      // Tentar de novo só reproduziria a mesma resposta vazia.
      noDestinations: 'Nenhum local habilitado pode receber este recurso.',
      noDestinationsHint:
        'Todos os locais deste tipo estão desativados nas configurações ou indisponíveis nesta plataforma.',
      // 009 rejeita um apply preso a uma leitura antiga; refazer é o caminho.
      stale: 'A biblioteca mudou desde esta leitura. Refaça a pré-visualização antes de aplicar.',
      restale: 'Refazer pré-visualização',
    },
    conflict: {
      description:
        'Estes recursos têm mais de uma versão legível. Não existe cópia canônica, então a escolha é sua.',
      resolved: 'Resolvido',
      unresolvedOne: '{count} recurso ainda precisa de uma decisão.',
      unresolvedOther: '{count} recursos ainda precisam de uma decisão.',
      keepPerLocation: {
        scanIncomplete:
          'Gere a prévia novamente quando todas as máquinas estiverem conectadas e for possível ler todas as suas cópias.',
        title: 'Manter diferentes',
        description:
          'Às vezes as cópias devem mesmo divergir. Elas deixam de ser sinalizadas até que algum dos conteúdos mude. Você pode desfazer isso na página do recurso.',
      },
      edit: {
        title: 'Editar antes de adotar',
        description:
          'Parta de uma versão ou escreva o texto final; ele vira a versão adotada, sem existir em lugar nenhum ainda.',
        placeholder: 'Conteúdo final',
        startFrom: 'Partir de uma versão',
        startFromNone: 'Escolha uma versão',
        loading: 'Lendo essa versão…',
        loadError: 'Não foi possível ler essa versão.',
        retry: 'Tentar de novo',
        tooLarge:
          'Essa versão passa de 512 KB, grande demais para editar aqui. Ela pode ser adotada como está.',
        notText:
          'Essa versão não é um texto UTF-8 válido, então editá-la aqui a danificaria. Ela pode ser adotada como está.',
        replaceTitle: 'Substituir seu texto pela versão {version}?',
        replaceHint: 'O que você escreveu será perdido.',
        replace: 'Substituir meu texto',
        keep: 'Manter meu texto',
        unavailable: 'Uma skill é um diretório e não pode ser adotada a partir de texto editado.',
        empty: 'Escreva o conteúdo antes de continuar.',
      },
    },
    destination: {
      description: 'Cada local marcado recebe uma escrita, com backup antes.',
      // A coisa mais útil que este passo tem a dizer: uma escrita pode cobrir
      // dois agentes, e marcar os dois locais cria uma segunda cópia à toa.
      servesMultipleTargets: 'Também atende {targets}',
      unwritableAction: 'Ver em Ambientes',
      none: 'Nenhum local aceita escrita para este tipo de recurso.',
      noneSelected: 'Marque ao menos um destino.',
      alsoChanges: 'Escrever aqui também muda a cópia em {paths}.',
      currentContent: 'Contém {hash}',
      empty: 'Vazio',
    },
    review: {
      summaryOne: 'Vai escrever {files} arquivo e guardar backup de {backups}.',
      summaryOther: 'Vai escrever {files} arquivos e guardar backup de {backups}.',
      groupCreate: 'Criar',
      groupOverwrite: 'Sobrescrever',
      groupAdapt: 'Converter',
      groupNoop: 'Já sincronizado',
      groupBlocked: 'Bloqueado',
      // Sobrescrever é a operação destrutiva; ela nunca acontece sem ser vista.
      overwriteDiff: 'O que vai ser substituído',
      apply: 'Aplicar',
      applying: 'Aplicando…',
      applyError: 'A aplicação falhou.',
      nothingToDo: 'Nada a escrever com estas escolhas.',
      keptOnly: 'Nenhum arquivo é escrito.',
      mixedEditFormats:
        'Seu texto editado não pode ser escrito em dois formatos ao mesmo tempo: {resources}. Volte e escolha destinos que usem o mesmo formato.',
      clashing:
        'Em um destino escolhido estes dividem arquivos, então não podem receber versões diferentes: {resources}. Escolha uma versão para os dois, ou copie só um deles.',
    },
    adaptation: {
      heading: 'Conversão de formato',
      fromTo: '{from} → {to}',
      strategy: {
        verbatim: 'Cópia literal',
        mechanical: 'Conversão mecânica',
        agent: 'Rascunho gerado por modelo',
      },
      strategyHint: {
        verbatim: 'Os bytes são copiados sem alteração.',
        mechanical: 'Uma transformação determinística de formato, sem modelo envolvido.',
        agent: 'Um modelo escreve o rascunho. Ele sempre precisa de revisão antes de ser aplicado.',
      },
      recommended: 'Recomendado',
      note: {
        'metadata-added': 'Metadados adicionados',
        'field-dropped': 'Campo descartado',
        'semantic-rewrite': 'Reescrita com mudança de sentido',
      },
      // `requiresReview` é sempre verdadeiro para a estratégia `agent`.
      acknowledge: 'Li o rascunho gerado e aceito escrevê-lo.',
      acknowledgeRequired: 'Confirme a revisão do rascunho gerado para continuar.',
      provenance: 'Gerado por {model} (prompt {version})',
    },
    blockedReason: {
      'read-only-location': 'Este local é somente leitura.',
      'unsupported-location': 'Este local não existe nesta plataforma.',
      'location-unwritable': 'O MangoStudio não tem permissão de escrita neste local.',
      'location-disabled':
        'Este local está desligado nas configurações de locais da biblioteca, então não é varrido.',
      'location-scan-failed':
        'Não foi possível verificar este local. Confira o acesso e gere a prévia novamente.',
      'slug-mismatch': 'Este local guarda um único recurso, e não é este.',
      'invalid-destination':
        'A cópia que está aqui não pôde ser lida, então sobrescrevê-la não é seguro.',
      'no-source-content': 'Nenhuma cópia legível existe para copiar.',
      'no-adapter-strategy': 'Nenhum conversor sabe levar este formato até o do destino.',
      'environment-offline': 'Esta máquina não está conectada no momento.',
      'environment-unsupported': 'Esta máquina não oferece acesso à biblioteca.',
      'environment-readonly': 'O dono desta máquina não permitiu escrever arquivos aqui.',
      'hash-domain-mismatch':
        'Esta máquina calcula hashes de diretório com uma versão diferente da origem, então uma escrita aqui não pode ser verificada.',
      'runtime-outdated':
        'O runtime desta máquina é antigo demais para dizer quais cópias são o mesmo arquivo. Atualize-o e gere a prévia novamente.',
      // A remoção usa este mesmo catálogo; só os motivos abaixo são exclusivos dela.
      'shared-copy':
        'Um local que usa este arquivo não pode ser incluído. Ative-o, ou remova você mesmo o link.',
      'shared-resource':
        'Outro recurso divide arquivos com esta cópia. Selecione-o também para remoção, ou remova você mesmo o link.',
      'location-unreadable':
        'Não foi possível ler {paths}, então o MangoStudio não sabe se há ali um link para esta cópia. Permita a leitura e gere a prévia novamente.',
      'invalid-instance':
        'Esta cópia não pôde ser lida por inteiro, então não dá para guardar um backup fiel dela. Remova você mesmo.',
    },
    skipReason: {
      'user-skipped': 'Não selecionado',
      'already-in-sync': 'Já sincronizado',
      'divergence-acknowledged': 'Divergência mantida de propósito',
      'not-attempted': 'Uma falha anterior interrompeu a cópia, então esta não foi feita',
    },
    failureReason: {
      'guard-rejected': 'A escrita foi recusada por uma checagem de segurança.',
      'adaptation-failed': 'A conversão de formato falhou.',
      'write-failed': 'A escrita no disco falhou.',
      'verification-failed': 'O conteúdo no disco após a escrita não confere com o esperado.',
    },
    removalFailureReason: {
      'guard-rejected': 'A remoção foi recusada por uma checagem de segurança.',
      'backup-failed': 'Não foi possível guardar um backup da cópia, então ela ficou onde estava.',
      'remove-failed': 'A remoção falhou.',
      'verification-failed': 'A cópia continuava lá depois de ser removida.',
    },
    removalKeptReason: {
      'user-kept': 'Você escolheu manter esta cópia.',
      absent: 'Não havia nada neste local.',
      blocked: 'Não é possível escrever neste local.',
      'not-attempted': 'Uma falha anterior interrompeu a remoção antes de chegar a esta cópia.',
      'rolled-back': 'Ela voltou para o lugar depois que uma remoção seguinte falhou.',
    },
    removal: {
      title: 'Remover {count} recursos',
      titleOne: 'Remover {kind} {resource}',
      remove: 'Remover',
      removing: 'Removendo…',
      stepLocations: 'Escolher cópias',
      stepConfirm: 'Confirmar',
      locationsDescription:
        'Escolha as cópias que devem sair. Nada vem marcado: manter a cópia é sempre a resposta segura.',
      absent: 'Sem cópia aqui',
      version: 'versão {hash}',
      noLocations: 'Nenhum local desse tipo tem uma cópia que possa ser removida.',
      noLocationsHint:
        'Todos os locais desse tipo estão desativados nas configurações ou indisponíveis nesta plataforma.',
      previewError: 'Não foi possível montar a prévia da remoção.',
      nothingSelected: 'Nada está selecionado, então não há o que remover.',
      removesWith: 'A cópia em {paths} divide arquivos com esta: saem as duas ou nenhuma.',
      incompleteSelection:
        'Uma cópia selecionada divide o arquivo com outra que não está selecionada.',
      // Apagar a versão que você não quer é uma forma legítima de resolver uma
      // divergência — só é preciso saber que é isso que está acontecendo.
      eliminatesGroupOne: 'Esta é a única cópia da versão {hash}.',
      eliminatesGroupOther:
        'As {count} cópias da versão {hash} estão selecionadas. Nenhuma vai restar.',
      eliminatesGroupHeading: 'Estas remoções levam junto a última cópia de uma versão',
      eliminatesGroupRowOne:
        '{resource}, versão {hash}: a única cópia é removida, e este conteúdo não existirá em nenhum outro lugar.',
      eliminatesGroupRowOther:
        '{resource}, versão {hash}: as {count} cópias são removidas, e este conteúdo não existirá em nenhum outro lugar.',
      confirmDescriptionOne: '{count} cópia será removida.',
      confirmDescriptionOther: '{count} cópias serão removidas.',
      lastCopyWarning:
        'Isto deixaria o recurso sem nenhuma cópia. O backup abaixo é o único caminho de volta, e só enquanto ele existir.',
      lastCopyAcknowledge: 'Entendo que isto remove a última cópia de {resource}.',
      acknowledgeRequired: 'Confirme a remoção da última cópia para continuar.',
      lastCopyRefused:
        'A biblioteca tem menos cópias do que esta prévia mostrou, então removê-las não deixaria nenhuma. Leia de novo para ver o que existe agora.',
      backupNote: 'Toda cópia removida vai para um backup e pode ser restaurada pelo resultado.',
      // A aplicação está presa a um hash de estado; entre a prévia e a
      // confirmação a pessoa pode ter editado justamente a cópia que vai sumir.
      stale: 'A biblioteca mudou desde esta leitura. Leia de novo antes de remover.',
      staleStaged:
        'Uma remoção interrompida deixou uma cópia temporária para trás. Nada foi apagado; confira estes caminhos e remova você mesmo.',
      applyError: 'A remoção falhou.',
      removedCount: 'Cópias removidas: {count}',
      resultRemovedHeading: 'Removido',
      resultLastCopy: 'Esta era a última cópia.',
      resultPartial:
        'Uma remoção falhou e não pôde ser desfeita por completo, então algumas cópias já sumiram. Use o backup abaixo.',
      resultRolledBack: 'Uma remoção falhou, então todas as cópias voltaram para o lugar.',
      resultNone: 'Nada foi removido.',
      resultKeptHeading: 'Continuam no lugar',
      restore: 'Devolver estas cópias',
    },
    result: {
      writtenCount: 'Cópias escritas: {count}',
      appliedHeading: 'Escrito',
      skippedHeading: 'Ignorado',
      failedHeading: 'Falhou',
      none: 'Nada foi escrito.',
      rolledBack: 'Nada foi escrito: a falha foi desfeita por completo.',
      // O caso alarmante: a compensação também falhou e sobrou escrita no disco.
      partial:
        'Uma falha não pôde ser desfeita por completo. Parte das escritas continua no disco — use Desfazer.',
      backupId: 'Backup {id}',
      undo: 'Desfazer',
      undoing: 'Desfazendo…',
      undoError: 'Não foi possível desfazer.',
      undone: 'Desfeito. Restaurados: {restored}. Removidos: {removed}.',
      undoSkippedOne: '{count} não foi tocado.',
      undoSkippedOther: '{count} não foram tocados.',
      alsoChanged: 'Também mudou a cópia em {paths}.',
      undoSkipReason: {
        'changed-since-apply': 'Mudou depois da aplicação; o desfazer não mexeu.',
        'backup-missing': 'O backup não está mais disponível.',
        'destination-moved':
          'Este lugar agora leva a {paths}. Deixe-o como era e desfaça novamente.',
        'undo-failed': 'Não foi possível desfazer: {detail}',
        'shared-copy':
          'A cópia em {paths} usa este mesmo arquivo, e o backup não a conhece. O desfazer não mexeu no arquivo, porque as duas mudariam.',
        'location-unreadable':
          'Não foi possível ler {paths}, então o MangoStudio não sabe se há ali um link para esta cópia. Permita a leitura e desfaça novamente.',
        'link-not-restored':
          'Era um link, e ele não voltou: o conteúdo a que levava não existe mais, ou o sistema não permitiu criá-lo. Recoloque esse conteúdo, ou no Windows ative o Modo de Desenvolvedor, e desfaça novamente.',
      },
      done: 'Concluir',
    },
    backups: {
      pinned: 'Fixados: {count}, ocupando {size}.',
      pinnedHint:
        'Backups fixados guardam a última cópia de um recurso, então a retenção nunca os apaga.',
      restoring: 'Restaurando…',
      restoreError: 'Não foi possível restaurar este backup.',
      purge: 'Descartar',
      purgeConfirm: 'Excluir definitivamente',
      purgeCancel: 'Manter',
      purgeError: 'Não foi possível excluir este backup.',
      usage: '{count} backups ocupando {size}.',
      usageOne: '1 backup ocupando {size}.',
      retention: 'Guardamos os últimos {count} ou {size}, o que vier primeiro.',
      manage: 'Gerenciar backups',
      back: 'Voltar à matriz',
      title: 'Backups',
      description:
        'Todas as cópias que o app está guardando de uma propagação ou de uma remoção, com a volta de cada uma.',
      empty: 'Nenhum backup está guardado no momento.',
      undoRemoval: 'Devolver as cópias',
      undoPropagation: 'Desfazer esta propagação',
      undoUnknown: 'Desfazer',
      undoUnknownHint:
        'Este backup é anterior ao registro do que o criou, então desfazê-lo pode devolver conteúdo ou remover o que foi escrito.',
      origin: {
        propagation: 'Propagação',
        removal: 'Remoção',
        unknown: 'Não registrado',
      },
      columnCreated: 'Criado',
      columnContents: 'Conteúdo',
      columnSize: 'Tamanho',
      columnOrigin: 'Origem',
      contentsUnknownOne: '{count} entrada',
      contentsUnknownOther: '{count} entradas',
      pinnedBadge: 'Fixado',
      evictsNext: 'Sai na próxima',
      evictsNextHint:
        'A próxima propagação vai apagar este backup para respeitar o limite de retenção.',
      bulkHint: 'Backups são restaurados e excluídos um conjunto por vez, de propósito.',
      retentionPerMachine: 'Estes limites valem para cada máquina separadamente.',
      machineUnknown: 'Máquina {id}',
      unreachable:
        'Não foi possível falar com estas máquinas, então os backups delas aparecem conforme o hub registrou por último: {machines}.',
      unavailableOffline: 'Restaurar exige esta máquina conectada.',
      unavailableManifest:
        'Este conjunto perdeu o registro do que guarda, então nada pode ser restaurado dele. Excluir continua funcionando.',
    },
    settings: {
      description:
        'Somente leitura. Configurações de agentes diferentes têm intenções parecidas, não sentido idêntico.',
      comparability: 'Comparação aproximada',
      concept: {
        'default-permission-mode': 'Modo de permissão padrão',
        'allow-list': 'Lista de permissões',
        'deny-list': 'Lista de bloqueios',
        'selected-model': 'Modelo escolhido',
        'reasoning-effort': 'Esforço de raciocínio',
      },
      conceptState: {
        detected: 'Detectado',
        'not-detected': 'Não configurado',
        'not-applicable': 'Não se aplica',
      },
      // Uma linha para os agentes sem nada a comparar, em vez de um cartão para
      // cada um que só repete o estado.
      undetectedLine: {
        'not-detected': 'Não configurado para {agents}',
        'not-applicable': 'Não se aplica a {agents}',
      },
      presentation: {
        redacted: 'Valor omitido por segurança',
        omitted: 'Existe, mas nunca é exibido',
      },
      sourceHeading: 'Arquivos lidos',
      sourceAbsent: 'Não existe',
      parseFailure: {
        'invalid-json': 'JSON inválido',
        'invalid-toml': 'TOML inválido',
        'invalid-rules': 'Não foi possível interpretar as regras',
        unreadable: 'Não pôde ser lido',
        'not-regular-file': 'Não é um arquivo comum',
        'too-large': 'Grande demais para ler',
      },
      empty: 'Nenhuma configuração foi encontrada para comparar.',
    },
  },

  environments: {
    title: 'Ambientes',
    nav: 'Ambientes',
    subtitle: 'O que está instalado, o que está errado e o que realmente roda quando você digita.',
    // Um binário que respondeu, mas cuja saída de versão não foi reconhecida.
    // Vale para runtimes e para CLIs de agente, por isso vive aqui e não dentro
    // de uma das duas seções.
    versionUnknown: 'versão desconhecida',
    tabs: {
      overview: 'Visão geral',
      // Rótulo apenas: a aba continua em /environments/runtimes e nenhum id de
      // runtime muda. "Toolchains" fica sem tradução, como "Runtime" e "PATH".
      runtimes: 'Toolchains',
      agents: 'Agentes',
      health: 'Diagnóstico',
      library: 'Biblioteca',
      machine: 'Esta máquina',
    },
    machine: {
      description:
        'O processo do MangoStudio que serve esta página, o que o mantém em execução e o que o doctor diz sobre a instalação.',
      refresh: 'Atualizar',
      reconnecting: 'Aguardando o servidor voltar…',
      hub: {
        title: 'Hub',
        running: 'Em execução',
        notRunning: 'Parado',
        url: 'Endereço',
        pid: 'Processo',
        launchLabel: 'Iniciado',
        launch: {
          service: 'pelo serviço',
          detached: 'em segundo plano',
          foreground: 'em um terminal',
        },
        uptime: 'Tempo ativo',
        version: 'Versão',
        logFile: 'Arquivo de log',
        noLogFile: 'nenhum (escreve no terminal)',
        healthLabel: 'Saúde',
        health: {
          ok: 'Saudável',
          unreachable: 'Sem resposta',
          /** Preso a um endereço de LAN, que a sonda de loopback não alcança. */
          unprobed: 'Não dá para verificar daqui',
        },
      },
      service: {
        title: 'Serviço',
        description:
          'Um serviço por usuário inicia o MangoStudio no login e o traz de volta após reiniciar, para que já esteja lá antes de você abrir o navegador.',
        installed: 'Instalado',
        notInstalled: 'Não instalado',
        unknown: 'Não foi possível verificar',
        supervisor: {
          linux: 'unidade de usuário do systemd',
          darwin: 'agente do launchd',
          win32: 'Tarefa agendada',
          unsupported: 'Sem supervisor nesta plataforma',
        },
        enabledLabel: 'No login',
        enabled: 'Ativado',
        disabled: 'Desativado',
        runningLabel: 'Estado',
        running: 'Em execução',
        stopped: 'Parado',
        // The card's state in one word opposite its title, so it never lacks a badge.
        stateOn: 'Ligado',
        stateOff: 'Desligado',
        stateUnknown: 'Desconhecido',
        lingerLabel: 'Após o logout',
        lingerOn: 'Continua em execução',
        lingerOff: 'Para no logout',
        runs: 'Executa',
        errors: {
          'no-systemd':
            'Esta máquina não tem systemd, então não há serviço de usuário para gerenciar.',
          'no-session-bus':
            'O barramento da sessão do usuário não é alcançável daqui, então o systemd não pôde ser consultado. Abra uma sessão gráfica nesta máquina, ou habilite linger para este usuário.',
        },
      },
      install: {
        title: 'Instalação',
        home: 'Diretório base',
        logsDir: 'Logs',
        configFile: 'Arquivo de configuração',
        noConfigFile: 'nenhum (padrões)',
        build: 'Build',
        standalone: 'binário standalone',
        sourceCheckout: 'checkout do código-fonte',
        container: 'contêiner',
      },
      runtime: {
        title: 'Binário do runtime',
        notBuilt:
          'Não compilado neste checkout do código-fonte. Execute "cargo build -p mangostudio-runtime --locked" para que o Local possa iniciar.',
        missing: 'não encontrado; o Local não pode iniciar',
        versionMismatch:
          'O binário do runtime informa uma versão diferente da do hub. O Local e os ambientes stdio recusarão a conexão até que as duas coincidam.',
      },
      hostSlot: {
        title: 'Consentimento do host',
        absent: 'sem arquivo de consentimento, então tudo é permitido',
        profile: {
          full: 'Acesso total',
          readonly: 'Somente leitura',
          none: 'Nada permitido',
          custom: 'Personalizado',
        },
      },
      doctor: {
        title: 'Doctor',
        summary: 'Avisos: {warnings}, falhas: {failures}',
        clear: 'Todas as verificações passaram.',
        checks: {
          'core.label.homeDirectory': 'Diretório base',
          'core.label.logsDirectory': 'Diretório de logs',
          'core.label.runDirectory': 'Diretório de execução',
          'core.label.config': 'Configuração',
          'core.label.database': 'Banco de dados',
          'core.label.frontend': 'Frontend',
          'core.label.authSecret': 'Segredo de autenticação',
          'core.label.instance': 'Instância',
          'core.label.runtime': 'Runtime',
          'core.label.runtimeBinary': 'Binário do runtime',
          'core.label.runtimeSlot': 'Slot do runtime ({slot})',
          'core.label.runtimeCache': 'Cache do runtime',
          'core.label.sshClient': 'Cliente SSH',
          'core.label.serverBuild': 'Build do servidor',
          'core.label.checkoutBuild': 'Build do checkout',
          'core.label.frontendBuild': 'Build do frontend',
          'core.detail.directoryWritable': '{path} (gravável)',
          'core.detail.directoryNotWritable': '{path} (sem permissão de escrita)',
          'core.detail.directoryWillBeCreated': '{path} (será criado)',
          'core.detail.directoryParentNotWritable':
            '{path} (diretório pai sem permissão de escrita)',
          'core.detail.configFile': '{host}:{port} ({path})',
          'core.detail.configDefaults': '{host}:{port} (padrões)',
          'core.detail.configWarnings': '{message}',
          'core.detail.configUnreadable': '{message}',
          'core.detail.databaseNotChecked':
            'Não verificado: não foi possível carregar a configuração.',
          'core.detail.databaseInMemory': 'em memória',
          'core.detail.databasePath': '{path}',
          'core.detail.frontendPresent': '{path} (presente)',
          'core.detail.frontendMissing': '{path} (ausente — somente API)',
          'core.detail.frontendEmbeddedFiles': 'embutido no binário ({count} arquivos)',
          'core.detail.frontendEmbeddedInServer': 'embutido no binário do servidor em execução',
          'core.detail.authSecretInvalid': '{message}',
          'core.detail.authSecretSet': 'definido ({minLength}+ caracteres)',
          'core.detail.instanceNotRunning': 'parada',
          'core.detail.instanceStale': 'arquivo de estado obsoleto (PID {pid})',
          'core.detail.instanceRunning':
            'em execução (PID {pid}, porta {port}, saúde não verificada)',
          'core.detail.runtimeStandalone': 'v{version} {platform}-{arch} standalone',
          'core.detail.runtimeDevelopment': 'v{version} {platform}-{arch} dev',
          'core.detail.runtimeBinaryNotBuilt':
            'não compilado neste checkout do código-fonte; o Local não pode iniciar. Execute "{command}" na raiz do repositório',
          'core.detail.runtimeBinaryMissing':
            'não encontrado em {path}; o Local não pode iniciar. Reinstale o MangoStudio para que ele fique ao lado do hub, ou defina MANGOSTUDIO_RUNTIME_BINARY',
          'core.detail.runtimeBinaryNoVersion': '{path} não informou uma versão ({reason})',
          'core.detail.runtimeBinaryNoVersionUnknown':
            '{path} não informou uma versão (motivo desconhecido)',
          'core.detail.runtimeBinaryMismatch':
            'v{version} não corresponde ao hub v{hubVersion}; reinstale para que ambos venham da mesma versão',
          'core.detail.runtimeBinaryOk': 'v{version} em {path}',
          'core.detail.runtimeSlotUnreadable':
            '{file} em {directory} {error}; execute "{command}" para reescrevê-lo',
          'core.detail.runtimeSlotPending':
            'aguardando consentimento; execute "{command}" nessa máquina',
          'core.detail.runtimeSlotConfigured': '{profile}  {directory}',
          'core.detail.runtimeSlotConfiguredVersion': 'v{version}  {profile}  {directory}',
          'core.detail.runtimeSlotDenied': '{profile} (negado: {denied})  {directory}',
          'core.detail.runtimeSlotDeniedVersion':
            'v{version}  {profile} (negado: {denied})  {directory}',
          'core.detail.runtimeCacheEmpty': 'vazio  {directory}',
          'core.detail.runtimeCacheVersions': '{versions}  {directory}',
          'core.detail.sshClientMissing':
            'nenhum ssh no PATH; os ambientes SSH não conseguem iniciar',
          'core.detail.sshClientNoVersion': '{path} não informou uma versão ({reason})',
          'core.detail.sshClientNoVersionUnknown':
            '{path} não informou uma versão (motivo desconhecido)',
          'core.detail.sshClientOk': '{version}  {path}',
          'core.detail.buildStampClean':
            '{sha} (compilado em {builtAt}, sem alterações, {buildType})',
          'core.detail.buildStampDirty':
            '{sha} (compilado em {builtAt}, com alterações, {buildType})',
          'core.detail.buildStampDirtyUnknown':
            '{sha} (compilado em {builtAt}, alterações desconhecidas, {buildType})',
          'core.detail.serverBuildMissing':
            'o servidor em execução não informou metadados de build',
          'core.detail.checkoutBuildDiffers':
            'o checkout {checkout} difere do servidor {server}; reinicie ou recompile se isso não for esperado',
          'core.detail.frontendBuildMissing':
            '{path} ausente; recompile os assets do frontend para comparar',
          'core.detail.frontendBuildDiffers': 'o frontend {frontend} difere do servidor {server}',
          'install.label.installedVia': 'Instalado via',
          'install.detail.installedVia': '{manager} · canal {channel}',
          'install.detail.installedViaLegacy':
            '{manager} · canal {channel} · layout legado, execute mangostudio upgrade para migrar',
          'update.label.update': 'Atualização',
          'update.detail.disabled': 'verificações desativadas',
          'update.detail.skippedEnv': 'ignorado (NO_UPDATE_NOTIFIER|DO_NOT_TRACK|CI)',
          'update.detail.skippedDev': 'ignorado (build de desenvolvimento)',
          'update.detail.notChecked': 'ainda não verificado',
          'update.detail.checkFailed': 'falha na verificação ({error})',
          'update.detail.available': '{version} disponível — execute: {command}',
          'update.detail.availableUnnamed': 'um build mais novo disponível — execute: {command}',
          'update.detail.upToDate': 'atualizado ({version}, verificado há {hours}h)',
          'cursor.label.connector': 'Conector Cursor',
          'cursor.detail.deprecated':
            'Provedor descontinuado. Use o runner Cursor CLI no seletor de runner do chat; esta chave não executa mais turnos.',
          'chatgpt.label.secrets': 'Segredos do ChatGPT',
          'chatgpt.label.tokens': 'Tokens do ChatGPT',
          'chatgpt.label.refresh': 'Renovação do ChatGPT',
          'chatgpt.label.port': 'Porta do ChatGPT',
          'chatgpt.label.auth': 'Autenticação do ChatGPT',
          'chatgpt.label.backend': 'Backend do ChatGPT',
          'chatgpt.detail.secretStoreUnavailable':
            'armazenamento de segredos indisponível — os tokens salvos do ChatGPT não podem ser lidos',
          'chatgpt.detail.secretStoreCorrupted':
            'o armazenamento de segredos devolveu dados corrompidos em uma gravação do tamanho de um token',
          'chatgpt.detail.secretStoreReachable':
            'armazenamento de segredos acessível (gravação do tamanho de um token verificada)',
          'chatgpt.detail.secretStoreWriteFailed':
            'a gravação do tamanho de um token falhou — {error}',
          'chatgpt.detail.connectorError': '{connector}: {error}',
          'chatgpt.detail.tokensReauthRequired':
            '{account} — a sessão expirou; entre com o ChatGPT novamente',
          'chatgpt.detail.tokensExpired':
            '{account} — o token de acesso expirou há {duration} (renova no próximo uso)',
          'chatgpt.detail.tokensValid': '{account} — o token de acesso expira em {duration}',
          'chatgpt.detail.refreshSkipped':
            '{connector}: ignorado — nenhum pacote de tokens legível',
          'chatgpt.detail.refreshRotated':
            '{account} — token de renovação rotacionado; o novo token de acesso expira em {duration}',
          'chatgpt.detail.refreshRejected':
            '{connector}: renovação recusada (invalid_grant) — entre com o ChatGPT novamente',
          'chatgpt.detail.portFree': '{port} livre (callback de login OAuth)',
          'chatgpt.detail.portInUse':
            '{port} em uso — novos logins do ChatGPT falharão até que seja liberada (o Codex CLI usa a mesma porta)',
          'chatgpt.detail.endpointReachable': '{url} (HTTP {status})',
          'chatgpt.detail.endpointFailed': '{url} ({error})',
          'skills.label.config': 'Config de skills',
          'skills.label.mango': 'Skills mango',
          'skills.label.agents': 'Skills agents',
          'skills.label.claude': 'Skills claude',
          'skills.label.skill': 'Skill {key}',
          'skills.detail.configFromDefault': '{dir} (padrão)',
          'skills.detail.configFromToml': '{dir} (do toml)',
          'skills.detail.configFromEnv': '{dir} (do ambiente)',
          'skills.detail.sourceUnreadable': '{dir} (não legível)',
          'skills.detail.sourceUnreadableDisabled': '{dir} (não legível, fonte desativada)',
          'skills.detail.sourceMissing': '{dir} (ainda sem diretório de skills)',
          'skills.detail.sourceMissingDisabled':
            '{dir} (ainda sem diretório de skills) (fonte desativada)',
          'skills.detail.sourceCountOne': '{dir} — 1 skill',
          'skills.detail.sourceCountMany': '{dir} — {count} skills',
          'skills.detail.sourceCountDisabledOne': '{dir} — 1 skill (fonte desativada)',
          'skills.detail.sourceCountDisabledMany': '{dir} — {count} skills (fonte desativada)',
          'skills.detail.invalid': '{error}',
          'skills.detail.shadowed': 'sobreposta pela fonte {source} (maior precedência)',
          'skills.detail.disabled': 'desativada nas configurações',
          'skills.detail.precedenceUnverified':
            'não foi possível varrer um local de skills de maior prioridade',
          'mcp.label.probeNote': 'Sonda MCP',
          'mcp.label.server': 'MCP {slug}',
          'mcp.label.command': 'Comando do MCP {slug}',
          'mcp.label.probe': 'Sonda do MCP {slug}',
          'mcp.detail.probeNote':
            'um servidor MangoStudio está em execução; a sonda inicia um segundo processo stdio por servidor (seguro para servidores por cliente)',
          'mcp.detail.serverEnabled': '{transport}, ativado',
          'mcp.detail.serverDisabled': '{transport}, desativado',
          'mcp.detail.commandMissing':
            'nenhum comando configurado (servidores MCP stdio exigem um comando)',
          'mcp.detail.commandMissingDisabled':
            'nenhum comando configurado (servidores MCP stdio exigem um comando, servidor desativado)',
          'mcp.detail.commandFound': '{command} encontrado no PATH',
          'mcp.detail.commandNotFound':
            '{command} não encontrado no PATH (o início falharia com ENOENT)',
          'mcp.detail.commandNotFoundDisabled':
            '{command} não encontrado no PATH (servidor desativado)',
          'mcp.detail.probeResult': '{result}',
          'library.label.locations': 'locais',
          'library.label.location': '{id}',
          'library.label.divergence': 'divergência',
          'library.detail.locationsAllWritable':
            '{present} de {supported} presentes, todos graváveis',
          'library.detail.locationsSomeWritable':
            '{present} de {supported} presentes, {writable} graváveis',
          'library.detail.notWritable': 'sem permissão de escrita',
          'library.detail.stagedRemoval':
            'uma remoção interrompida deixou "{path}" para trás; inspecione e depois apague manualmente',
          'library.detail.divergenceHint':
            'execute `mangostudio library --divergent` para listar os recursos que diferem entre os locais',
          'env.label.tool': '{tool}',
          'env.label.wslExecutable': 'Executável do WSL',
          'env.detail.versionAndPath': '{version}  {path}',
          'env.detail.versionUnknownAndPath': 'versão desconhecida  {path}',
          'env.detail.detected': 'detectado',
          'env.detail.notDetected': 'não detectado',
          'env.detail.needsAttention': 'precisa de atenção',
          'env.detail.notInstalled': 'não instalado',
          'env.detail.installed': 'instalado',
          'env.detail.installedManagedOne': 'instalado  1 versão gerenciada',
          'env.detail.installedManagedMany': 'instalado  {count} versões gerenciadas',
          'env.detail.managerVersion': '{version}',
          'env.detail.managerVersionManagedOne': '{version}  1 versão gerenciada',
          'env.detail.managerVersionManagedMany': '{version}  {count} versões gerenciadas',
          'env.detail.findingsJoined': '{findings}',
          'env.detail.wslExecutable': '{path} ({source})',
        },
      },
      logs: {
        title: 'Log',
        none: 'Sem arquivo de log: este servidor escreve no terminal em que foi iniciado.',
        readLocally:
          'Abra esta página na máquina em que o hub roda, ou execute "mangostudio logs" lá.',
        empty: 'O arquivo de log está vazio.',
        truncated: 'Últimas {count} linhas de {file}',
      },
      actions: {
        restart: 'Reiniciar',
        installService: 'Instalar serviço',
        uninstallService: 'Remover serviço',
        confirm: 'Continuar',
        cancel: 'Cancelar',
        confirmRestartTitle: 'Reiniciar o MangoStudio?',
        confirmRestartDescription:
          'Todos os chats e conexões caem por alguns segundos enquanto o servidor volta. Equivale a executar:',
        confirmInstallTitle: 'Instalar o serviço?',
        confirmInstallDescription:
          'O MangoStudio passará a iniciar no login. O servidor em execução entrega o lugar ao serviço, o que derruba as conexões por alguns segundos. Equivale a executar:',
        confirmUninstallTitle: 'Remover o serviço?',
        confirmUninstallDescription:
          'O MangoStudio deixará de iniciar no login. Se o serviço for o que está em execução agora, ele para junto. Equivale a executar:',
        runInstead: 'Execute isto em um terminal',
        refused: 'O servidor recusou esta ação.',
        failed: 'Não foi possível enviar a ação.',
        accepted: {
          'restarting-service':
            'Reinício solicitado através de {unit}. A página reconecta quando o servidor voltar.',
          'restarting-detached':
            'Reiniciando em segundo plano. A página reconecta quando o servidor voltar.',
          'service-installed-handover':
            '{unit} instalado. Entregando o lugar a ele agora; a página reconecta quando estiver no ar.',
          'service-installed': '{unit} instalado.',
          'service-removing':
            'Removendo {unit}. Este servidor para junto; inicie-o de novo com "mangostudio serve -d".',
          'service-removed': 'O serviço foi removido. Este servidor continua rodando.',
          /** Fica no lugar de `{unit}` quando a resposta não nomeia uma unidade. */
          unnamedUnit: 'o serviço',
        },
        guard: {
          container:
            'Este hub roda dentro de um contêiner; reinicie-o e gerencie o serviço a partir do host do contêiner.',
          'server-not-loopback':
            'O MangoStudio está acessível a partir de outras máquinas, então não se reinicia nem altera o serviço a partir de um navegador.',
          'client-not-loopback': 'Esta página não foi aberta na máquina em que o hub roda.',
        },
        reasons: {
          guard: 'Esta ação só está disponível em um navegador na máquina em que o hub roda.',
          foreground:
            'O servidor foi iniciado em um terminal, que é o dono dele. Pressione Ctrl-C lá e inicie de novo.',
          'windows-service':
            'Uma tarefa agendada não consegue se parar nem se reiniciar de dentro do próprio processo. Use o comando abaixo.',
          'already-installed': 'O serviço já está instalado.',
          'not-installed': 'Não há serviço para remover.',
          'unsupported-platform':
            'Nenhum gerenciador de serviço por usuário é suportado nesta plataforma.',
          'service-unreadable':
            'Não foi possível consultar o gerenciador de serviço; veja o erro acima.',
          'secret-not-persisted':
            'O segredo de autenticação existe só no ambiente deste processo, então um serviço não conseguiria iniciar com ele. Execute o comando abaixo uma vez em um terminal; ele guarda o segredo primeiro.',
          'install-failed':
            'O gerenciador de serviço não conseguiu instalar a unidade aqui. Execute o comando abaixo em um terminal.',
          'uninstall-failed':
            'O gerenciador de serviço não conseguiu remover a unidade aqui. Execute o comando abaixo em um terminal.',
          'config-unreadable':
            'Não é possível carregar o config.toml, então o MangoStudio não voltaria a iniciar. Corrija o arquivo primeiro; o comando abaixo mostra o que está errado.',
        },
      },
      update: {
        title: 'Atualização',
        available: 'O MangoStudio {latest} está disponível (você está na versão {current})',
        upgrade: 'Atualizar',
        dismiss: 'Dispensar',
        dismissAria: 'Dispensar o aviso de atualização',
        details: 'Detalhes',
        installedVia: 'Instalado via',
        channel: 'Canal',
        channelName: {
          stable: 'Estável',
          canary: 'Canary',
        },
        latest: 'Mais recente',
        upToDate: 'Atualizado ({version})',
        checksDisabled: 'Verificações desativadas',
        notCheckedYet: 'Ainda não verificado',
        checkFailed: 'Falha na verificação',
        updateAvailable: '{version} disponível',
        manager: {
          'self-managed': 'Script de instalação',
          npm: 'npm',
          bun: 'npm (bun global)',
          pnpm: 'npm (pnpm global)',
          homebrew: 'Homebrew',
          scoop: 'Scoop',
          cargo: 'Cargo',
          docker: 'Imagem Docker',
          source: 'Checkout do código-fonte',
          unknown: 'Desconhecido',
        },
        refusalReasons: {
          'source-checkout':
            'Este build roda a partir de um checkout do código-fonte. Recompile-o em vez de atualizar por aqui.',
          container:
            'Este hub roda dentro de um contêiner. Puxe a nova tag da imagem em vez disso.',
          'package-manager':
            'Um gerenciador de pacotes é o dono desta instalação. Execute o comando abaixo para atualizá-la.',
          'channel-unsupported':
            'O gerenciador de pacotes dono desta instalação não tem build neste canal.',
          'unknown-origin':
            'O MangoStudio não conseguiu saber como este build foi instalado, então não vai tentar substituí-lo.',
          'unsupported-target': 'Ainda não há build publicado para esta plataforma neste canal.',
          'windows-service':
            'Uma tarefa agendada não consegue substituir o próprio binário de dentro do próprio processo. Use o comando abaixo.',
          'in-progress': 'Já existe uma atualização em andamento a partir deste hub.',
        },
        dialog: {
          title: 'Atualizar para {latest}?',
          description:
            'O servidor reinicia assim que a nova versão estiver no lugar; terminais abertos caem junto.',
          latestUnknown: 'a versão mais recente',
        },
        stage: {
          resolve: 'Resolvendo o release…',
          download: 'Baixando…',
          verify: 'Verificando…',
          install: 'Instalando…',
          restart: 'Reiniciando…',
        },
        outcome: {
          upgraded: 'Atualizado para {version}.',
          alreadyCurrent: 'Já está na versão mais recente.',
          failedGeneric: 'A atualização falhou por um motivo desconhecido.',
          restart: {
            scheduled: 'O servidor está reiniciando com a nova versão.',
            'not-running': 'Ela entra em uso na próxima vez que você iniciar o servidor.',
            skipped: 'O servidor ainda roda a versão antiga; reinicie-o para usar a nova.',
            manual:
              'O servidor ainda roda a versão antiga e não consegue se reiniciar — reinicie-o para concluir.',
          },
        },
        streamEnded: 'A conexão caiu antes da atualização terminar.',
        streamFrameTooLong:
          'A saída da atualização tem uma linha longa demais para exibir, então foi interrompida.',
      },
    },
    // Nomes próprios de produtos — iguais em todos os idiomas, mas centralizados
    // aqui para que a UI nunca use um id cru como `nvm` ou `mangostudio`.
    names: {
      bun: 'Bun',
      node: 'Node.js',
      nvm: 'nvm',
      fnm: 'fnm',
      winget: 'winget',
      git: 'Git',
      volta: 'Volta',
      scoop: 'Scoop',
      mise: 'mise',
      mangostudio: 'MangoStudio',
      claude: 'Claude Code',
      codex: 'Codex',
      cursor: 'Cursor',
      antigravity: 'Antigravity CLI',
    },
    /** Qual máquina uma aba de diagnóstico está descrevendo. */
    /** Permissão por ambiente para rodar receitas de instalação naquela máquina. */
    trust: {
      label: 'Permitir instalações nesta máquina',
      hint: 'Roda receitas de instalação da allowlist lá, escrevendo no disco daquela máquina. Instalações remotas precisam do interruptor global de instalação e desta permissão por ambiente — a verificação de superfície local que protege esta máquina não diz nada sobre aquela.',
      updateFailed: 'Não foi possível alterar a permissão de instalação.',
    },
    scope: {
      label: 'Ambiente',
      disconnected: '{environment} não está conectado',
      disconnectedHint:
        'Nada é exibido em vez da última resposta desta máquina, porque uma lista de toolchains desatualizada é justamente o que alguém usaria para agir.',
      connect: 'Conectar',
      notPermitted: '{environment} não informa o que está instalado nele',
      notPermittedHint:
        'O runtime dessa máquina não oferece detecção de toolchains. Isso é uma configuração de lá, não uma falha daqui.',
      libraryNotPermitted: '{environment} não reporta recursos da biblioteca',
      libraryNotPermittedHint:
        'O runtime dessa máquina não oferece descoberta da biblioteca. Isso é uma configuração de lá, não uma falha daqui.',
      libraryDisconnectedHint:
        'Nada é mostrado no lugar da última matriz dessa máquina, porque uma cobertura desatualizada é exatamente o que alguém usaria para agir.',
      compare: 'Comparar',
      compareTitle: 'Comparar ambientes',
      compareHint: 'Duas máquinas, uma tabela. As linhas são o que o MangoStudio sabe procurar.',
      compareLeft: 'Ambiente à esquerda',
      compareRight: 'Ambiente à direita',
      compareClose: 'Fechar comparação',
      cellPresent: 'Presente',
      cellAbsent: 'Não instalado',
      cellNotPermitted: 'Não informado',
      cellFailed: 'Falha na verificação',
      cellUnknown: 'Ainda não verificado',
      rowGroupRuntime: 'Toolchains',
      rowGroupAgent: 'Agentes',
      rowGroupShell: 'Shells',
      presenceOn: 'em {environment}',
      presencePresent: '{environment}: instalado',
      presenceAbsent: '{environment}: não instalado',
    },
    status: {
      ok: 'Disponível',
      warn: 'Requer atenção',
      missing: 'Não encontrado',
      error: 'Falha na verificação',
    },
    origins: {
      path: 'no PATH',
      'well-known': 'local conhecido',
      'version-manager': 'gerenciador de versões',
      configured: 'configurado',
    },
    actions: {
      refresh: 'Verificar novamente',
      refreshFailed: 'A verificação falhou. Os dados abaixo podem estar desatualizados.',
      retry: 'Tentar novamente',
      copy: 'Copiar comando',
      copied: 'Comando copiado',
      copyFailed: 'Não foi possível copiar o comando.',
    },
    // Renomear é só exibição: o id no fio, os nomes de ferramenta que os
    // provedores enxergam e todos os caminhos da API continuam iguais.
    identity: {
      menu: 'Opções de identidade de {name}',
      rename: 'Renomear…',
      // Para um item cujo nome não é do registro (o de um servidor MCP é o nome
      // configurado): o mesmo diálogo, sem o campo de nome.
      customize: 'Definir avatar…',
      reset: 'Voltar ao padrão',
      dialogTitle: 'Renomear {name}',
      customizeDialogTitle: 'Definir avatar de {name}',
      nameLabel: 'Nome exibido',
      namePlaceholder: '{name}',
      nameHint: 'Deixe vazio para manter o nome padrão. Só muda o que você lê.',
      monogramLabel: 'Monograma',
      monogramHint: 'Um ou dois caracteres para o avatar. Deixe vazio para derivar do nome.',
      monogramInvalid: 'Use um ou dois caracteres, sem espaços.',
      preview: 'Prévia',
      imageLabel: 'Imagem',
      imageModeNone: 'Sem imagem',
      imageModeUpload: 'Enviar',
      imageModeUrl: 'Endereço',
      imageChoose: 'Escolher um arquivo…',
      imageReplaceFile: 'Escolher outro…',
      imageNoFile: 'Nenhum arquivo escolhido',
      imageStoredFile: 'Usando a imagem que você enviou',
      imageFileHint: 'PNG, JPEG ou WebP, até 512 KB. Arquivos SVG não são aceitos.',
      imageFileTooLarge: 'Esse arquivo tem mais de 512 KB. Escolha um menor.',
      imageRightsNotice: 'Envie apenas uma imagem cujos direitos de uso sejam seus.',
      imageUrlLabel: 'Endereço da imagem',
      imageUrlPlaceholder: 'https://exemplo.com/logo.png',
      imageUrlInvalid: 'Informe um endereço que comece com https://.',
      imageCacheLabel: 'Guardar esta imagem aqui',
      imageCacheOnNotice:
        'A imagem é baixada uma vez e servida por esta máquina. O site remoto não é contatado de novo.',
      imageCacheOffNotice:
        'Seu navegador busca a imagem no site remoto toda vez que ela aparece. Esse site consegue contar esses acessos, deduzir sua localização aproximada pelo seu IP e trocar a imagem depois de você salvar — inclusive por algo que você não quer exibir.',
      save: 'Salvar',
      cancel: 'Cancelar',
      saveFailed: 'Não foi possível salvar as alterações.',
      resetFailed: 'Não foi possível voltar a identidade ao padrão.',
    },
    loadError: 'Não foi possível carregar o estado do ambiente.',
    overview: {
      description: 'Com o que esta máquina roda agentes e o que precisa de atenção.',
      // Cada seção resume uma aba, então o link diz qual delas abre. Uma frase
      // por aba, e não um modelo em volta do rótulo: o rótulo leva maiúscula na
      // barra de abas, a frase não.
      open: {
        runtimes: 'Abrir toolchains',
        agents: 'Abrir agentes',
        health: 'Abrir diagnóstico',
        library: 'Abrir biblioteca',
        machine: 'Abrir esta máquina',
      },
      agentDetails: 'Detalhes',
      agentsEmpty: 'Nenhuma CLI de agente foi encontrada nesta máquina.',
      agentsEmptyHint: 'O MangoStudio pode instalar uma para você pela aba Agentes.',
      toolchainsEmpty: 'Nenhuma toolchain foi encontrada nesta máquina.',
      healthClear: 'Nada precisa de atenção.',
      libraryEmpty: 'Nenhum recurso de biblioteca foi encontrado ainda.',
      libraryPresent: 'Presentes: {count}',
      libraryDivergent: 'Divergentes: {count}',
      libraryNone: 'Ainda não lê nada',
      // A checklist "antes de começar" da visão geral. Cada linha lê o estado
      // que as abas Toolchains, Agentes e Esta máquina já buscam — não há um
      // endpoint dedicado por trás desta seção.
      setup: {
        title: 'Configuração',
        description: 'O que uma máquina nova precisa antes de rodar agentes nela.',
        status: {
          done: 'Concluído',
          todo: 'Pendente',
          optional: 'Opcional',
          /** A verificação da linha ainda está em andamento ou falhou. */
          unknown: 'Não verificado',
        },
        git: {
          label: 'Git',
          explanation: 'Os agentes usam o Git para inspecionar o histórico e fazer seus commits.',
        },
        node: {
          label: 'Um Node.js atual',
          explanation:
            'Algumas CLIs de agente e servidores MCP precisam de um LTS suportado do Node.js.',
        },
        bun: {
          label: 'Bun',
          explanation:
            'O próprio MangoStudio roda em Bun. Opcional aqui, a menos que um dos seus agentes também precise dele.',
        },
        agent: {
          label: 'Um modelo ou uma CLI de agente',
          explanation:
            'Um dos dois basta para conversar: uma chave de modelo, adicionada em Configurações → Conectores, ou uma CLI de agente instalada e autenticada.',
        },
        hubService: {
          label: 'MangoStudio rodando como serviço',
          explanation:
            'Um serviço por usuário mantém o MangoStudio rodando depois que você fecha a janela dele.',
        },
        gitDarwinRemedy: 'Rode isto em um terminal:',
        gitLinuxRemedy: 'Instale com o gerenciador de pacotes da sua distribuição Linux.',
      },
    },
    entities: {
      title: 'Ambientes de execução',
      description: 'Onde rodam as ferramentas do chat, os workspaces e os comandos Git.',
      virtual: 'Integrado',
      disabled: 'Desativado',
      offlineCache: 'Cache offline',
      offlineCacheHint:
        'Não foi possível alcançar a release, então isto iniciou com um runtime que o hub já havia verificado.',
      local: {
        reason: {
          'binary-missing':
            'O binário do runtime Local não foi encontrado. Em um checkout do código-fonte, execute "cargo build -p mangostudio-runtime --locked"; em um hub instalado, reinstale o MangoStudio ou defina MANGOSTUDIO_RUNTIME_BINARY.',
        },
      },
      boundElsewhereHint:
        'Outro registro de ambiente, neste hub ou em outro, está conectado a este runtime. Ele aceita uma conexão de hub por vez, então este registro tenta de novo no máximo uma vez por minuto, sem atrapalhar aquela conexão. Desconecte ou remova o outro registro para usar este.',
      status: {
        connected: 'Conectado',
        connecting: 'Conectando',
        disconnected: 'Desconectado',
        error: 'Falha na conexão',
        updating: 'Atualizando',
        pulling: 'Baixando imagem',
        boundElsewhere: 'Vinculado a outro',
      },
      handshakingLabel: 'Iniciando runtime',
      handshakingHint:
        'O processo do runtime foi iniciado e ainda não respondeu. A primeira inicialização pode levar vários segundos; o hub desiste se ele continuar em silêncio.',
      transport: {
        'in-process': 'Iniciado pelo hub',
        stdio: 'Processo local',
        wsl: 'WSL',
        websocket: 'WebSocket',
        http: 'URL direta',
        ssh: 'SSH',
        container: 'Contêiner',
      },
      connect: 'Conectar',
      disconnect: 'Desconectar',
      edit: 'Editar nome',
      remove: 'Remover',
      save: 'Salvar',
      cancel: 'Cancelar',
      nameLabel: 'Nome do ambiente',
      removeConfirm: 'Remover {name}? O MangoStudio esquece como acessar este ambiente.',
      usage: {
        title: 'Ele ainda está em uso e não pode ser removido.',
        chats: 'Chats ({count})',
        servers: 'Servidores MCP ({count})',
        more: 'e mais {count}',
        chatWithoutMessages: 'sem mensagens',
        startedChats:
          'Um chat com mensagens fica no ambiente dele, porque os arquivos, o histórico de desfazer e a sessão do agente estão lá. Exclua o chat para liberar o ambiente.',
        emptyChats: 'Um chat sem mensagens também pode ser aberto e receber outro ambiente.',
        serversHint: 'Edite um servidor para dar outro ambiente a ele, ou exclua-o.',
        openServers: 'Abrir servidores MCP',
      },
      removeDialogTitle: 'Remover ambiente',
      removeRuntimeBytes:
        'Também apagar o binário do runtime naquela máquina ({bytes}). As respostas em runtime.json e o log de auditoria permanecem.',
      runtimeKeptCustomPath:
        'O runtime permanece naquela máquina. Este ambiente inicia {path}, que não foi colocado lá pelo MangoStudio; se não precisar mais dele, apague-o lá você mesmo.',
      runtimeKeptShared:
        'O runtime permanece naquela máquina, porque também é usado por: {environments}. Você pode apagá-lo ao remover o último.',
      runtimeKeptOtherAccounts: 'ambientes de outras contas',
      runtimeNoLongerRemovable:
        'Nada foi removido, porque outro ambiente agora usa o runtime daquela máquina. Você ainda pode remover este; o runtime permanece.',
      actionFailed: 'A ação do ambiente falhou.',
      updateFailed: 'Não foi possível atualizar o ambiente.',
      removeFailed: 'Não foi possível remover o ambiente.',
      tokenLeft: {
        keychain:
          'Ambiente removido, mas o chaveiro da máquina do hub não removeu o token de conexão, que ainda pode estar lá. Para concluir, apague estas entradas de "mangostudio" nesse chaveiro: {entries}',
        file: 'Ambiente removido, mas o hub não conseguiu remover o token de conexão do arquivo secrets.json. Para concluir, apague estas entradas nesse arquivo: {entries}',
        unconfirmed:
          'Ambiente removido. O hub não conseguiu verificar se havia um token salvo. Se havia, apague estas entradas do chaveiro ou do secrets.json do hub: {entries}',
      },
      noManifest: 'As capacidades aparecem aqui quando o runtime está conectado.',
      git: 'Git {version}',
      gitUnavailable: 'Git indisponível',
      shells: 'Shells: {shells}',
      checkpoints: 'Checkpoints',
      platform: '{platform} · {arch}',
      runtimeVersionDrift:
        'Esta máquina roda o runtime {version}, que não é a versão distribuída por este MangoStudio. A conexão continua funcionando; atualize o runtime lá quando possível.',
      // A linha-resumo do toolchain: o que o shell desta máquina resolve
      // para Node e Bun, em um relance.
      toolchainSummaryNode: 'Node {version} ({source})',
      toolchainSummaryBun: 'Bun {version}',
      toolchainSummaryMissing: '{runtime} não instalado',
      permissions: {
        title: 'Permissões',
        profile: {
          full: 'Completo',
          readonly: 'Somente leitura',
          none: 'Nenhum',
          custom: 'Personalizado',
        },
        deniedIntro: 'Negadas nesta máquina:',
        setupCommand: 'Alterar o consentimento naquela máquina',
        allowShellHonesty:
          'O Shell está permitido, então o MangoStudio pode executar lá qualquer comando que a conta do runtime pode executar. Negar outras permissões não limita esses comandos.',
        capabilities: {
          fsRead: 'Ler arquivos',
          fsWrite: 'Escrever arquivos',
          shell: 'Shell',
          git: 'Git',
          probing: 'Sondagem',
          mcp: 'MCP',
          library: 'Biblioteca',
          checkpoints: 'Checkpoints',
          update: 'Atualizar runtime',
          externalAgents: 'Agentes externos',
        },
      },
      runtime: {
        title: 'Runtime',
        loading: 'Carregando status do runtime…',
        loadFailed: 'Não foi possível carregar o status do runtime.',
        actionFailed: 'A ação do runtime falhou.',
        stale: 'Desatualizado',
        noHealth: 'Sem health do runtime ainda. Conecte ou instale para ver versão e digest.',
        unenforcedContainment:
          'Este runtime é antigo demais para reconferir os caminhos das ferramentas na própria máquina. Um chat restrito ao diretório de trabalho ainda pode ser levado para fora dele por um link simbólico que esteja lá. Atualize o runtime.',
        version: 'v{version}',
        slot: 'slot {slot}',
        digest: '{digest}…',
        implementation: '{count} métodos · build {fingerprint}',
        actions: {
          install: 'Instalar runtime',
          reinstall: 'Reinstalar',
          upgrade: 'Atualizar',
          setup: 'Configurar consentimento',
          download: 'Apenas baixar',
        },
        staged: {
          offer: 'Instalar o runtime correspondente ({version}, {platform}) nesta máquina.',
          matched: 'Esta máquina está executando o runtime correspondente ({version}).',
          offerHint: 'Ou baixe-o para este hub e leve-o você mesmo.',
          downloadOffer: 'O runtime correspondente para esta máquina é {version} ({platform}).',
          title: 'Baixado para este hub',
          path: 'Arquivo em cache',
          verify: 'Verificar',
        },
        manual: {
          platform: 'Comandos para o build {platform}.',
          platformUnknown:
            'Escolha o que aquela máquina usa e rode estes comandos lá, em ordem, na mesma pasta.',
          platformLabel: 'Plataforma daquela máquina',
          platforms: {
            'linux-x64': 'Linux, x64',
            'linux-arm64': 'Linux, ARM64',
            'linux-x64-musl': 'Linux com musl (Alpine), x64',
            'linux-arm64-musl': 'Linux com musl (Alpine), ARM64',
            'darwin-arm64': 'macOS, Apple silicon',
            'darwin-x64': 'macOS, Intel',
            'windows-x64': 'Windows, x64 (PowerShell)',
            'windows-arm64': 'Windows, ARM64 (PowerShell)',
          },
          download: 'Baixar naquela máquina',
          verify: 'Verificar o download',
          install: 'Instalar',
          setup: 'Registrar consentimento',
        },
        consent: {
          title: 'Permissões do runtime',
          description: 'Escolha o que o MangoStudio pode fazer em {name}.',
          profileLabel: 'Perfil',
          allowLabel: 'Capacidades',
          cancel: 'Cancelar',
          confirm: 'Aplicar em {name}',
        },
      },
      pairing: {
        title: 'Pareamento',
        description: 'O runtime naquela máquina disca para o MangoStudio com esta credencial.',
        endpointUnset:
          'O MangoStudio não conhece o próprio endereço público. Defina `publicUrl` em `[server]` no config.toml (ou PUBLIC_URL) para que o comando abaixo aponte para algo alcançável.',
        endpointPlaceholder: '<host:porta do MangoStudio>',
        noToken: 'Nenhum token de pareamento ainda.',
        neverSeen: 'Emitido. Nenhum runtime o usou ainda.',
        lastSeen: 'Usado pela última vez em {when}.',
        issue: 'Emitir token',
        rotate: 'Emitir um novo token',
        revoke: 'Revogar',
        revokeConfirm:
          'Revogar este token de pareamento? O runtime que o usa desconecta imediatamente e não consegue reconectar até você emitir um novo.',
        issueFailed: 'Não foi possível emitir o token de pareamento.',
        revokeFailed: 'Não foi possível revogar o token de pareamento.',
        tokenIssued: 'Rode isto naquela máquina, na pasta em que você baixou o runtime.',
        tokenOnce:
          'O token é mostrado uma única vez. Emita um novo se perdê-lo — isso também aposenta este.',
        stepConnect: 'Conecte ao MangoStudio',
        stepConnectPowerShell: 'No Windows, no PowerShell',
        stepService: 'Manter rodando após sair da sessão',
        serviceHint:
          'Esse comando continua rodando. Quando este card mostrar Conectado, pare-o com Ctrl+C e instale o serviço, que se conecta de novo agora e depois de cada reinício.',
      },
      directUrl: {
        title: 'URL direta',
        description:
          'O MangoStudio disca este endereço. Rode mangostudio-runtime serve naquela máquina primeiro.',
        baseUrlLabel: 'URL base',
        baseUrlHint: 'http://host:porta ou https://… — o runtime serve WebSocket em /.',
        stepServe: 'Escute o MangoStudio naquela máquina',
        serveBehindProxy:
          'O runtime não serve HTTPS: configure um proxy reverso naquela máquina para encaminhar este endereço à porta abaixo.',
        stepServePowerShell: 'No Windows, no PowerShell',
        stepService: 'Manter rodando após sair da sessão',
        serviceHint:
          'Esse comando mostra o token para colar acima e continua rodando. Depois, pare-o com Ctrl+C e instale o serviço, que volta a escutar agora e depois de cada reinício.',
        tokenLabel: 'Token do serve',
        tokenHint:
          'Somente escrita. Cole o token impresso pelo serve. Salvar aqui não muda o token naquela máquina.',
        tokenSet: 'Há um token guardado no cofre de segredos.',
        tokenMissing: 'Nenhum token guardado ainda. Cole um para conectar.',
        tokenSave: 'Salvar token',
        tokenReplace: 'Substituir token salvo',
        tokenRefused:
          'O runtime recusou o token salvo. Cole o token que aquela máquina usa, salve e conecte de novo.',
        schemeMissing: 'Comece o endereço com http:// ou https://.',
        plaintextWarning:
          'Esta URL é HTTP sem TLS para um host público. Prefira https:// ou um endereço privado/LAN.',
        saveFailed: 'Não foi possível salvar as configurações de URL direta.',
      },
      ssh: {
        title: 'SSH',
        description:
          'O MangoStudio inicia o runtime naquela máquina com o seu próprio cliente ssh, em uma conexão que ele abre a cada sessão.',
        hostInvalid: 'Informe um host ou endereço que não comece com hífen.',
        runtimePathHint: 'Onde o mangostudio-runtime fica naquela máquina. Vazio significa {path}.',
        save: 'Salvar',
        saveFailed: 'Não foi possível salvar as configurações de SSH.',
        preflightTitle: 'Teste a partir de um terminal',
        preflightHint:
          'O MangoStudio roda o ssh em modo batch e não consegue responder a nenhuma pergunta, então a chave do host precisa ser aceita por você conectando uma vez.',
        preflightReach: 'Alcançar a máquina',
        preflightRuntime: 'Encontrar o runtime',
        reason: {
          'client-missing':
            'Esta máquina não tem cliente ssh no PATH. Instale o OpenSSH aqui — no Windows ele é um recurso opcional — e conecte de novo.',
          'auth-refused':
            'Aquela máquina recusou as credenciais oferecidas por esta. O MangoStudio nunca digita senha: adicione uma chave que o host aceite, ou aponte este ambiente para uma.',
          'host-key-unverified':
            'A chave do host é desconhecida, ou não é mais a que está no known_hosts. Conecte manualmente uma vez e confirme a impressão digital; o MangoStudio não aceita uma chave desconhecida por você.',
          unreachable:
            'Aquela máquina não respondeu. Verifique o endereço, a porta e se esta máquina consegue alcançá-la.',
          'runtime-missing':
            'Não há runtime no caminho abaixo naquela máquina. Instale um lá, ou aponte este ambiente para o binário que você já tem.',
          'runtime-not-executable':
            'O runtime está lá, mas não é executável. Rode chmod +x nele naquela máquina.',
          'setup-pending':
            'O runtime está instalado, mas ainda não foi configurado. Rode mangostudio-runtime setup naquela máquina para dizer o que ele pode fazer.',
          unknown:
            'O ssh não conseguiu iniciar o runtime. Clique em Conectar para ver o que ele relatou.',
        },
      },
      container: {
        badge: 'Isolado',
        title: 'Contêiner',
        description:
          'Ferramentas, workspaces e Git rodam dentro de um contêiner iniciado a partir de uma imagem que você já tem.',
        isolationNote:
          'O sandbox limita o agente, não o MangoStudio: ele mantém uma chamada de ferramenta longe do resto desta máquina. O motor de contêineres roda com o próprio usuário do MangoStudio, então isto não é uma barreira contra quem configura este ambiente.',
        ephemeralNote:
          'O sistema de arquivos do contêiner é descartado quando a conexão termina. O que precisa sobreviver — um projeto, um cache de pacotes, a home de um agente — precisa de um ponto de montagem abaixo.',
        imageLabel: 'Imagem',
        imageHint:
          'Qualquer imagem que traga um shell. Ela nunca é modificada: o runtime do MangoStudio é montado nela somente para leitura na inicialização.',
        imageInvalid: 'Use uma referência como nome:tag, sem espaços e sem traço inicial.',
        engineLabel: 'Motor',
        engine: {
          docker: 'Docker',
          podman: 'Podman',
        },
        engineReady: 'Disponível',
        engineUnavailable: 'Indisponível aqui',
        networkOffLabel: 'Desconectar a rede',
        networkOffHint:
          'Agentes normalmente precisam da rede para clonar, baixar e instalar. Desligue para um contêiner que não deve alcançar nada.',
        cpusLabel: 'Limite de CPU',
        cpusInvalid: 'Use um número maior que zero.',
        memoryLabel: 'Limite de memória (MiB)',
        memoryInvalid: 'Use um número inteiro de pelo menos 64.',
        limitsHint:
          'Limites restringem o que um processo descontrolado consome. Eles não fazem parte da barreira de isolamento.',
        runAsLabel: 'Executar como (usuário:grupo)',
        runAsInvalid: 'Use dois números separados por dois-pontos, como 1000:1000.',
        runAsHint:
          'Deixe vazio para usar o usuário da própria imagem, normalmente root. No Linux, id -u e id -g mostram os seus números. Um contêiner que não roda como root não consegue instalar pacotes do sistema.',
        mountsLabel: 'Montagens',
        mountsHint:
          'Caminhos absolutos, compartilhados entre esta máquina e o contêiner. Caminhos que dariam ao contêiner o controle desta máquina são recusados.',
        mountsRunAsHint:
          'Com Docker no Linux, um contêiner que roda como root faz o Git recusar os seus projetos montados, e os arquivos que ele grava ficam pertencendo ao root. Preencha \u201cExecutar como\u201d para evitar os dois problemas. Deixe vazio com Docker ou Podman sem root, em que o root do contêiner já é o seu usuário.',
        mountAdd: 'Adicionar montagem',
        mountHostLabel: 'Caminho nesta máquina',
        mountContainerLabel: 'Caminho no contêiner',
        mountReadonly: 'Somente leitura',
        mountRemove: 'Remover montagem',
        mountIncomplete: 'Informe um caminho dos dois lados de cada montagem, ou remova a linha.',
        mountTooLong: 'Um caminho de montagem pode ter no máximo 1024 caracteres.',
        mountContainerInvalid:
          'Um caminho no contêiner deve começar com /, sem espaços nem dois-pontos.',
        mountRefusal: {
          'too-many-mounts': 'Um ambiente pode montar no máximo {max} caminhos em seu contêiner.',
          whitespace: 'O caminho {host} tem espaços em branco no início ou no fim.',
          'not-absolute':
            'O caminho {host} não é absoluto. Um caminho relativo seria resolvido contra o diretório que o motor de contêineres herdou.',
          'contains-colon':
            'O caminho {host} contém dois-pontos, que separa os campos de uma especificação de montagem.',
          'engine-control':
            'Montar {host} daria ao contêiner controle do motor de contêineres, o que é uma forma de escapar do contêiner.',
          'denied-prefix':
            'Montar {host} exporia o {prefix} desta máquina, o que é uma forma de escapar do contêiner.',
          'host-root':
            'Montar {host} exporia todo o sistema de arquivos desta máquina, o que é uma forma de escapar do contêiner.',
          'shadows-runtime':
            '{runtimePath} é onde o runtime do MangoStudio é montado. Escolha outro caminho dentro do contêiner.',
          'shadows-image-root':
            'Montar sobre / substituiria a imagem da qual o contêiner é construído.',
          'duplicate-target':
            'Duas montagens miram {containerPath} dentro do contêiner. Dê a cada uma seu próprio caminho.',
        },
        save: 'Salvar configurações do contêiner',
        saveFailed: 'Não foi possível salvar as configurações do contêiner.',
        reason: {
          'engine-missing':
            'Esta máquina não tem um motor de contêineres no PATH. Instale o Docker ou o Podman aqui, ou aponte este ambiente para o outro.',
          'engine-unreachable':
            'O motor está instalado mas não respondeu. Inicie-o e verifique se a conta que roda o MangoStudio pode usá-lo.',
          'image-missing':
            'O motor não encontrou essa imagem. Confira o nome e a tag, e se esta máquina pode baixar desse registro.',
          'image-pull-failed':
            'O download da imagem não terminou. Pressione Conectar para ver o que o motor relatou.',
          'image-unsupported':
            'Essa imagem não tem shell, então o MangoStudio não consegue descobrir de qual build do runtime ela precisa. Use uma imagem que traga um.',
          'runtime-unavailable':
            'O MangoStudio não tem um build do runtime para a plataforma que essa imagem roda. Use uma imagem feita para uma plataforma que esta versão publica.',
          unknown:
            'O motor não conseguiu iniciar um runtime nessa imagem. Pressione Conectar para ver o que ele relatou.',
        },
      },
      add: {
        trigger: 'Adicionar ambiente',
        title: 'Adicionar um ambiente',
        description: 'Rode as ferramentas do chat, os workspaces e o Git em um processo separado.',
        reachLabel: 'Como você alcança esta máquina?',
        reachLocal: 'É esta máquina',
        reachWsl: 'Uma distribuição Linux nesta máquina',
        reachContainer: 'Em um contêiner isolado nesta máquina',
        containerHint:
          'Roda ferramentas, workspaces e Git dentro de um contêiner descartável nesta máquina, de modo que uma chamada de ferramenta não alcance o resto dela. Nada é instalado: o MangoStudio monta seu runtime em uma imagem que você já tem.',
        reachPaired: 'Outra máquina que consegue alcançar o MangoStudio',
        reachDirect: 'Eu alcanço por URL',
        stdioHint:
          'Inicia o runtime que acompanha o MangoStudio como um processo filho nesta máquina.',
        pairedHint:
          'O runtime naquela máquina disca para o MangoStudio, então funciona atrás de um roteador ou firewall sem nenhuma porta de entrada aberta.',
        pairedNext:
          'Depois de adicionar, o cartão emite um token de pareamento e imprime os dois comandos para rodar naquela máquina.',
        directHint:
          'O MangoStudio disca um runtime que já está escutando. Use isto em uma LAN ou quando você termina TLS na frente do serve.',
        directBaseUrlLabel: 'URL base',
        directTokenLabel: 'Token do serve',
        directPlaintextWarning:
          'Esta URL é HTTP sem TLS para um host público. Prefira https:// ou um endereço privado/LAN.',
        reachSsh: 'Uma máquina que eu alcanço por SSH',
        sshHint:
          'O MangoStudio inicia o runtime lá com o seu próprio cliente ssh, então chaves, seu agente, o ~/.ssh/config e o known_hosts valem normalmente. Não é preciso instalar nada antes — o card do ambiente pode enviar o runtime e configurar o consentimento para você depois de adicioná-lo.',
        sshHostLabel: 'Host',
        sshUserLabel: 'Usuário',
        sshPortLabel: 'Porta',
        sshIdentityFileLabel: 'Arquivo de identidade',
        sshRuntimePathLabel: 'Caminho do runtime',
        sshRuntimePathHint:
          'Onde o mangostudio-runtime fica naquela máquina. Deixe vazio para o caminho de instalação padrão.',
        sshDashInvalid: 'Um valor começando com hífen seria lido como uma opção do ssh.',
        sshPortInvalid: 'Use uma porta entre 1 e 65535.',
        sshPreflight:
          'Rode isto uma vez a partir de um terminal. Ele prova que a máquina é alcançável e, na primeira conexão, é o que coloca a chave do host no known_hosts — um passo que o MangoStudio deliberadamente não dá por você.',
        sshPreflightReach: 'Alcançar a máquina',
        idLabel: 'Identificador',
        idHint: 'Letras minúsculas, dígitos e hifens simples. Não pode ser alterado depois.',
        idInvalid: 'Use letras minúsculas, dígitos e hifens simples.',
        nameLabel: 'Nome de exibição',
        nameRequired: 'Dê um nome ao ambiente.',
        binaryPathLabel: 'Caminho do binário do runtime',
        binaryPathHint: 'Deixe vazio para usar o runtime instalado junto ao MangoStudio.',
        cwdLabel: 'Diretório de trabalho',
        cwdHint: 'Deixe vazio para herdar o diretório em que o MangoStudio foi iniciado.',
        wslHint:
          'Executa ferramentas, workspaces e Git dentro de uma distribuição Linux nesta máquina. A primeira conexão instala o runtime nela e inicia a distribuição, então demora um pouco.',
        wslDistroLabel: 'Distribuição',
        wslDefault: 'Padrão',
        wslConfigured: 'Já usada por {id}',
        wslEmpty: 'Nenhuma distribuição WSL está instalada nesta máquina.',
        optional: 'Opcional',
        submit: 'Adicionar ambiente',
        cancel: 'Cancelar',
        createFailed: 'Não foi possível criar o ambiente.',
        reachNewMachine: 'Configurar uma máquina nova…',
        newMachineHint:
          'Leva uma máquina que você alcança por SSH do zero até um ambiente funcionando: o runtime, as permissões dele, o que está instalado nela e a sua biblioteca.',
      },
    },
    onboarding: {
      title: 'Configurar uma máquina nova',
      progress: 'Etapa {step} de {total} · {name}',
      steps: {
        reach: 'Alcance',
        'end-state': 'Destino',
        install: 'Runtime',
        permissions: 'Permissões',
        provision: 'Preparação',
        tools: 'Ferramentas',
        library: 'Biblioteca',
        done: 'Pronto',
      },
      continue: 'Continuar',
      back: 'Voltar',
      finish: 'Concluir',
      close: 'Fechar',
      missingEnvironment: 'Esta etapa precisa do ambiente que a anterior cria.',
      reachIntro:
        'O MangoStudio usa o seu próprio cliente ssh, então chaves, o seu agente, o ~/.ssh/config e o known_hosts valem aqui. Nada precisa estar instalado na máquina antes.',
      reachWindows:
        'Apenas alvos Linux e macOS. Windows não é suportado por SSH — pareie a partir do card dele.',
      endStateLabel: 'Como o MangoStudio deve alcançá-la depois?',
      endStateSsh: 'Por SSH, sempre',
      endStateSshHint:
        'O MangoStudio inicia o runtime lá com o seu cliente ssh quando precisa. Nada roda naquela máquina no intervalo, e não há serviço para manter de pé.',
      endStatePaired: 'A máquina liga para o MangoStudio',
      endStatePairedHint:
        'Configurada uma vez por SSH, depois o runtime se conecta sozinho e continua conectado — atrás de um roteador, de um firewall, ou com o MangoStudio mudando de rede. Precisa de um serviço naquela máquina para sobreviver a reinicializações.',
      endStatePairingUnavailable:
        'O MangoStudio não conseguiu verificar se tem um endereço público para entregar à máquina. Nada foi feito naquela máquina ainda — tente de novo.',
      changeConnection: 'Alterar dados do SSH',
      permissionsSshIntro:
        'O runtime está na máquina. Diga o que o MangoStudio pode fazer com ele — isso fica registrado naquela máquina, não aqui.',
      permissionsPairedIntro:
        'Diga o que o MangoStudio pode fazer naquela máquina. A resposta é registrada lá durante o setup, na próxima etapa, e pode ser estreitada depois pelo card.',
      permissionsNone: 'Nenhuma permissão escolhida ainda.',
      permissionsChosen: 'Perfil: {profile}',
      permissionsChoose: 'Escolher permissões',
      permissionsChange: 'Alterar permissões',
      provisionSshIntro:
        'O MangoStudio envia o runtime correspondente, confere o checksum e o publica. Rodar de novo quando a máquina já tem esses bytes não faz nada.',
      provisionPairedIntro:
        'Uma execução por SSH: enviar o runtime, registrar as suas permissões, entregar uma credencial à máquina e instalar o serviço que a mantém conectada. Toda etapa pode ser repetida com segurança.',
      provisionStartSsh: 'Instalar o runtime',
      provisionStartPaired: 'Preparar a máquina',
      toolsIntro: 'O que o MangoStudio encontrou naquela máquina.',
      toolsProbing: 'Verificando o que está instalado…',
      toolsNone: 'Nenhum toolchain ou CLI de agente foi encontrado lá ainda.',
      toolsError: 'Não foi possível verificar o que está instalado naquela máquina.',
      toolsDisconnected:
        'Nada foi verificado ainda — o MangoStudio lê isso da máquina assim que ela conecta.',
      toolsInstallsNote:
        'Desligado por padrão. Instalar em {name} exige que esta chave e as permissões daquela máquina concordem; quem recusar diz que foi.',
      libraryIntro:
        'Skills, subagentes e instruções vivem por máquina. Copiar as suas para lá é uma revisão à parte — conflitos, consentimento por destino e desfazer — então acontece na biblioteca.',
      libraryOpen: 'Abrir a biblioteca de {name}',
      libraryNotPermitted:
        'As permissões desta máquina excluem a biblioteca, então não há o que copiar até isso mudar.',
      summaryReady: '{name} está configurada e conectada.',
      summaryPending:
        '{name} está configurada. Ela não está conectada agora — o card dela tem as ações para concluir ou tentar de novo.',
      summaryTransport: 'Transporte',
      summaryStatus: 'Status',
      summaryVersion: 'Versão do runtime',
      summaryDigest: 'Digest',
      summaryProfile: 'Perfil',
      summaryUnknown: 'Não informado',
      summaryAudit: 'Rode estes comandos naquela máquina para ver o que ficou registrado lá.',
      summaryServiceCommand: 'Conferir o serviço',
    },
    runtimes: {
      description:
        'Uma vez que dois binários com o mesmo nome existem, só um roda. Aqui está qual.',
      effectiveLabel: 'Efetivo',
      pathIndexLabel: 'PATH #{position}',
      managedByLabel: 'gerenciado por {manager}',
      versionCount: '{count} versões',
      singleVersion: '1 versão',
      aliasReachable: 'acessível por {count} caminhos',
      otherInstallations: 'Outras instalações',
      noEffective: 'Nenhum binário utilizável foi encontrado.',
      notInstalled: '{runtime} ainda não está instalado.',
      install: 'Instalar {runtime}',
      update: 'Atualizar {runtime}',
      uninstall: 'Desinstalar {runtime}',
      empty: 'Nenhum runtime foi detectado nesta máquina.',
      emptyHint: 'O MangoStudio pode instalar o que estiver faltando por você.',
      managedElsewhere: 'Gerenciado por {manager}, não pelo MangoStudio.',
      // Para uma instalação simples do sistema, que não tem um nome para
      // encaixar no modelo acima — é a sua própria frase, não um valor de
      // {manager} (evita a concordância "por o sistema").
      managedBySystem: 'Uma instalação do sistema, não gerenciada pelo MangoStudio.',
      nodeVersionManager: 'Gerenciador de versões do Node',
      prerequisiteHint:
        'Um gerenciador de pacotes do Windows que o MangoStudio usa para rodar outras receitas de instalação, não algo que ele instala sozinho.',
      useThisVersion: 'Usar esta versão',
      selected: 'Selecionado',
      backToAutomatic: 'Voltar ao automático',
      toolchainAuto: 'Os processos rodam a escolha automática: {version} via {source}.',
      // Para uma instalação simples do sistema, que não tem um nome para
      // encaixar no modelo acima — mesmo motivo de `managedBySystem`.
      toolchainAutoSystem:
        'Os processos rodam a escolha automática: {version}, uma instalação do sistema.',
      toolchainPinned: 'Os processos rodam {version} a partir de {path}.',
      // O pin aponta para um caminho que a última sondagem não encontrou mais,
      // então não pode estar em vigor: os processos voltam ao que o PATH resolver.
      toolchainPinMissing:
        'A instalação fixada em {path} não está mais instalada. Os processos voltam ao PATH até você escolher outra versão ou voltar ao automático.',
      toolchainUpdateFailed: 'A seleção de toolchain não pôde ser atualizada.',
    },
    // De onde o binário de uma instalação veio, anexado à linha da instalação
    // efetiva. Toda literal de `PathSource` tem uma entrada.
    pathSources: {
      system: 'instalação do sistema',
      nvm: 'via nvm',
      fnm: 'via fnm',
      volta: 'via Volta',
      winget: 'via winget',
      bun: 'via instalador do Bun',
      'mangostudio-managed': 'gerenciado pelo MangoStudio',
      scoop: 'via Scoop',
      mise: 'via mise',
    },
    versions: {
      title: 'Gerenciado por {manager}',
      empty: 'Nenhuma versão do Node.js é gerenciada por {manager} ainda.',
      managerMissing: '{manager} não está instalado.',
      installManager: 'Instalar {manager}',
      default: 'Padrão',
      current: 'Atual',
      installLts: 'Instalar LTS',
      setDefault: 'Definir como padrão',
    },
    lts: {
      'current-lts': 'LTS atual',
      'lts-outdated-patch': 'patch de LTS desatualizado',
      'lts-superseded': 'LTS substituído',
      'end-of-life': 'fim de vida',
      'current-release': 'release atual',
      unknown: 'status LTS indisponível',
    },
    // Uma chave por código de diagnóstico: a tradução é onde a consequência é
    // dita, então ela não pode ser esquecida.
    findings: {
      'not-found': '{runtime} não foi encontrado no PATH nem nos locais conhecidos.',
      'installed-but-not-on-path':
        '{runtime} está instalado em {path}, mas a pasta dele não está no PATH com que o MangoStudio foi iniciado.',
      'shadowed-by-earlier-path':
        'Digitar o comando roda {shadowedPath} (PATH #{shadowedPathIndex}), não {effectivePath} (PATH #{effectivePathIndex}).',
      'multiple-versions':
        'Há mais de uma versão de {runtime} instalada ({versions}); só a primeira do PATH roda.',
      'version-below-minimum':
        '{path} usa {version} e recursos que exigem {minimumVersion} ou superior vão falhar.',
      'version-below-minimum-for':
        '{version} está abaixo da {minimumVersion} que {consumer} exige.',
      'not-executable': '{path} existe, mas não respondeu a uma consulta de versão.',
      'outdated-lts': 'A versão {version} está em {ltsStatus} e deixará de receber correções.',
      'managed-but-not-on-path':
        'O alias {defaultAlias} do {manager} não está no PATH com que o MangoStudio foi iniciado.',
      'probe-timeout': 'A verificação de {path} excedeu o tempo limite e o resultado é incerto.',
      'cli-not-installed':
        'Nenhum comando do {targetId} foi encontrado, então o MangoStudio não o chama.',
      'config-home-missing':
        '{configHome} não existe, então ainda não há configuração para ler ou escrever.',
      'not-authenticated': 'O {targetId} não está autenticado e as chamadas vão ser recusadas.',
      'version-probe-failed':
        '{path} respondeu com uma versão que não foi reconhecida; as checagens de compatibilidade ficam de fora.',
      'location-unwritable':
        '{path} não é gravável, então o MangoStudio não consegue publicar recursos em {locationId}.',
      'prerequisite-missing':
        '{recipe} precisa de {requirement}, que não está instalado nesta máquina. {remedy}',
    },
    agents: {
      description:
        'Cada CLI de agente, a configuração que ela lê e os locais onde a Biblioteca pode escrever.',
      versionLabel: 'Versão',
      configHomeLabel: 'Configuração',
      authSignedIn: 'Autenticado',
      authSignedOut: 'Não autenticado',
      authUnknown: 'Estado de login desconhecido',
      authUnknownHint: 'A verificação por arquivo não enxerga chaveiros do sistema.',
      locations: 'Locais da biblioteca',
      locationWritable: 'gravável',
      locationReadOnly: 'somente leitura',
      locationMissing: 'ainda não existe',
      locationUnsupported: 'indisponível nesta plataforma',
      locationEntriesOne: '{count} item',
      locationEntriesOther: '{count} itens',
      notInstalled: 'Não instalada',
      empty: 'Nenhuma CLI de agente foi detectada.',
      emptyHint: 'O MangoStudio pode instalar uma CLI de agente para você nesta máquina.',
    },
    health: {
      description: 'Tudo que está errado ou vale saber, com o que precisa de ação primeiro.',
      empty: 'Nada precisa de atenção.',
      emptyHint: 'Todos os runtimes, gerenciadores de versão e CLIs de agente estão saudáveis.',
      incomplete: 'Algumas verificações falharam, então esta lista pode estar incompleta.',
      scope: {
        runtime: 'Runtime',
        'version-manager': 'Gerenciador de versões',
        agent: 'Agente',
      },
      needsAction: 'Precisa de ação',
      canWait: 'Pode esperar',
      forInformation: 'Para informação',
      nothingNeedsAction: 'Nada precisa de ação.',
    },
    install: {
      confirmTitle: 'Executar esta instalação?',
      confirmDescription: 'Isto roda um comando nesta máquina. Confira antes de continuar.',
      confirmUpdateTitle: 'Executar esta atualização?',
      confirmVersionTitle: 'Trocar a versão?',
      confirmUninstallTitle: 'Remover {target}?',
      confirmUninstallDescription: 'Isto remove {paths} desta máquina. Confira antes de continuar.',
      runUninstall: 'Remover',
      runUpdate: 'Executar atualização',
      runVersion: 'Trocar versão',
      // Mostrado no lugar da descrição de remoção quando a ferramenta detectada
      // fica fora de um diretório que o MangoStudio pode apagar (Bun de gerenciador de pacotes).
      uninstallRefused:
        'O MangoStudio não vai remover {path}: ele não está dentro de um diretório .bun, então a pasta pode conter outras ferramentas. Remova com o gerenciador de pacotes que o instalou.',
      // Mostrado no lugar do botão de executar quando o MangoStudio não pode
      // executar a receita nesta máquina — o comando copiável é a única oferta.
      unrunnable: {
        'vendor-undocumented':
          'O fabricante não documenta esta etapa, então o MangoStudio só mostra o comando.',
        'runtime-outdated':
          'O runtime deste ambiente é de uma versão mais antiga e não consegue receber scripts de instalação. Atualize o runtime ou execute o comando você mesmo.',
      },
      commandLabel: 'Comando',
      willWrite: 'Vai escrever em',
      requiresNetwork: 'Requer acesso à rede',
      downloadLabel: 'Instalador baixado',
      downloadOrigin: 'Instalador baixado de {url}',
      downloadSize: '{size} recebidos',
      profileSetup: 'Adicione ao seu perfil de shell depois da instalação:',
      profileAlreadyPresent: 'Já presente em {files}',
      run: 'Executar instalação',
      cancel: 'Cancelar',
      close: 'Fechar',
      cancelRun: {
        install: 'Cancelar instalação',
        update: 'Cancelar atualização',
        uninstall: 'Cancelar remoção',
        version: 'Cancelar troca de versão',
        download: 'Cancelar download',
      },
      consoleTitle: 'Saída do comando',
      autoscroll: 'Rolagem automática',
      waitingForOutput: 'Aguardando saída…',
      exitSummary: 'Encerrado com código {code} em {duration}',
      exitSummaryNoCode: 'Encerrado em {duration}',
      truncated: 'A saída foi truncada pelo servidor.',
      linesDroppedOne: '{count} linha antiga foi descartada.',
      linesDroppedOther: '{count} linhas antigas foram descartadas.',
      streamError: 'A conexão com a saída do comando caiu.',
      streamFrameTooLong: 'A saída tem uma linha longa demais para exibir, então foi interrompida.',
      reconnecting: 'Reconectando ao console…',
      unsupported: 'Esta instalação não é suportada nesta plataforma.',
      missingRequirements: 'Instale antes: {requirements}',
      chainLabel: 'Instalar {prerequisites} e depois {target}',
      chainDescription:
        'Isto roda {count} comandos nesta máquina, em ordem. Revise antes de continuar.',
      chainStep: 'Passo {index} de {count} · {name}',
      chainStopped: '{target} não foi instalado: {prerequisite} não terminou.',
      requirementUnavailable:
        '{target} precisa de {requirements}, e o MangoStudio não sabe instalar {requirements} nesta máquina. Instale por conta própria e verifique de novo.',
      runStatus: {
        install: {
          running: 'Instalando…',
          succeeded: 'Instalação concluída',
          failed: 'A instalação falhou',
          cancelled: 'Instalação cancelada',
          'timed-out': 'A instalação excedeu o tempo limite',
          'spawn-failed': 'A instalação não pôde ser iniciada',
          interrupted: 'O servidor parou durante a instalação; o resultado é desconhecido',
        },
        update: {
          running: 'Atualizando…',
          succeeded: 'Atualização concluída',
          failed: 'A atualização falhou',
          cancelled: 'Atualização cancelada',
          'timed-out': 'A atualização excedeu o tempo limite',
          'spawn-failed': 'A atualização não pôde ser iniciada',
          interrupted: 'O servidor parou durante a atualização; o resultado é desconhecido',
        },
        uninstall: {
          running: 'Removendo…',
          succeeded: 'Remoção concluída',
          failed: 'A remoção falhou',
          cancelled: 'Remoção cancelada',
          'timed-out': 'A remoção excedeu o tempo limite',
          'spawn-failed': 'A remoção não pôde ser iniciada',
          interrupted: 'O servidor parou durante a remoção; o resultado é desconhecido',
        },
        version: {
          running: 'Definindo a versão…',
          succeeded: 'Versão definida',
          failed: 'Não foi possível definir a versão',
          cancelled: 'Troca de versão cancelada',
          'timed-out': 'A troca de versão excedeu o tempo limite',
          'spawn-failed': 'A troca de versão não pôde ser iniciada',
          interrupted: 'O servidor parou durante a troca de versão; o resultado é desconhecido',
        },
        download: {
          running: 'Baixando…',
          succeeded: 'Download concluído',
          failed: 'O download falhou',
          cancelled: 'Download cancelado',
          'timed-out': 'O download excedeu o tempo limite',
          'spawn-failed': 'O download não pôde ser iniciado',
          interrupted: 'O servidor parou durante o download; o resultado é desconhecido',
        },
      },
      guardBlockedTitle: 'Instalação automática indisponível',
      copyCommandHint: 'Rode este comando em um terminal desta máquina:',
      guardBlocked: {
        container:
          'As instalações ficam desativadas dentro de um container: a alteração sumiria no próximo build da imagem.',
        'server-not-loopback':
          'As instalações ficam desativadas enquanto o MangoStudio pode ser acessado por outras máquinas.',
        'client-not-loopback':
          'Esta requisição não veio desta máquina, então ela não pode instalar nada aqui.',
        'client-unverified':
          'O MangoStudio confia em um reverse proxy, e esta requisição não trouxe endereço encaminhado, então não foi possível estabelecer de onde ela veio. Essa recusa é o que security.allowDirectLoopback = false pede; o proxy à frente deste hub precisa definir X-Forwarded-For.',
        disabled: 'As instalações estão desativadas na configuração deste servidor.',
        'environment-not-trusted':
          'Este ambiente não foi autorizado a instalar. Ative essa opção para a máquina em questão, no cartão dela em Ambientes.',
        'runtime-denied':
          'Essa máquina recusa shell, e toda instalação precisa dele. Execute mangostudio-runtime setup lá e conceda shell, ou instale manualmente.',
      },
      enableInstalls: {
        button: 'Ativar instalações nesta máquina',
        title: 'Ativar instalações nesta máquina?',
        description:
          'O MangoStudio vai aceitar comandos protegidos de instalação e atualização enviados por um navegador nesta máquina.',
        threatModel:
          'Ative isto apenas para um processo do MangoStudio rodando na mesma máquina do seu usuário. A configuração não substitui as verificações de superfície local que continuam valendo.',
        confirm: 'Ativar',
        success: 'As instalações estão ativadas nesta máquina agora. Tente de novo.',
        envOverride:
          'Uma variável de ambiente ainda substitui essa configuração, então as instalações continuam desativadas. Remova MANGO_ENV_INSTALLS_ENABLED, ou defina como true, e tente de novo.',
        failed: 'Não foi possível salvar a configuração.',
      },
    },
  },

  externalAgents: {
    target: {
      codex: 'Codex CLI',
      cursor: 'Cursor CLI',
      claude: 'Claude Code',
      antigravity: 'Antigravity CLI',
    },
    selector: {
      label: 'Quem executa este chat',
      mangostudioGroup: 'MangoStudio',
      externalGroup: 'Agentes externos',
      loading: 'Carregando agentes…',
      noneDiscovered: 'Nenhum agente externo encontrado nesta máquina.',
      signedIn: 'sessão iniciada',
      authUnknown: 'estado de login desconhecido',
      discoveryUndetermined: 'disponibilidade indeterminada',
      discoveryUndeterminedHint:
        'A verificação não confirmou este agente ou sua versão. Você ainda pode tentar enviar uma mensagem.',
      notInstalledIn: 'Não instalado em {environment}',
      unknownVersion: 'uma versão mais recente',
      continueInNewChat: 'Iniciar um novo chat',
      historyStays: 'Outro agente inicia um novo chat. Ele não vê o histórico deste.',
      copyLoginCommand: 'Copiar comando de login',
      signInHint: 'Execute isto em um terminal e tente novamente.',
      ownership: '{vendor} controla as próprias ferramentas e permissões.',
      unavailableHere: 'Este agente não pode rodar aqui agora.',
      /** O próximo passo sob `unavailableHere`, e sob um motivo sem nada para clicar. */
      unavailableTryElsewhere: 'Escolha outro runner no cabeçalho ou tente novamente em instantes.',
      forkFailed: 'Não foi possível criar o novo chat.',
    },
    /** Por que um envio não conseguiu abrir, quando a resposta não é sobre o agente em si. */
    openFailure: {
      capacity:
        'O número máximo de sessões de agentes externos está em uso. Feche uma ou tente novamente em instantes.',
    },
    sessions: {
      entry: 'Continuar uma sessão do seu terminal',
      title: 'Continuar uma sessão do seu terminal',
      subtitle:
        'Escolha uma sessão que você começou por CLI em {environment}. O MangoStudio continua a sessão — ele não copia o histórico.',
      loading: 'Procurando sessões…',
      empty: 'Nenhuma sessão encontrada nesta máquina.',
      emptyInWorkspace: 'Nenhuma sessão para esta pasta. Desligue o filtro para ver as demais.',
      needsFolder:
        'Este agente lista sessões de uma pasta por vez. Escolha uma pasta para este chat para vê-las.',
      needsFolderFilter:
        'Este agente lista sessões de uma pasta por vez. Ligue "Somente esta pasta" para vê-las.',
      thisWorkspaceOnly: 'Somente esta pasta',
      loadMore: 'Mostrar mais',
      noTitle: 'Sessão sem título',
      adopt: 'Continuar',
      adopting: 'Abrindo…',
      ageJustNow: 'agora mesmo',
      ageMinutes: 'há {count}min',
      ageHours: 'há {count}h',
      ageDays: 'há {count}d',
      loadFailed: 'Não foi possível carregar as sessões desta máquina.',
      adoptFailed: 'Não foi possível continuar essa sessão.',
      staleSession:
        'Essa sessão mudou depois que a lista foi carregada. A lista foi atualizada — escolha de novo.',
      heldSession: 'Essa sessão já está aberta em outro chat do MangoStudio.',
      unreachable: 'Não foi possível alcançar a máquina onde essas sessões estão.',
      isolationUnproven:
        'Esta máquina não comprovou que mantém os logins de fornecedor separados, então as sessões dela não são listadas.',
      unsupported: 'Este agente não publica uma lista das próprias sessões.',
      unsupportedClaude:
        'O Claude Code guarda o histórico em um formato interno que a própria documentação diz que pode mudar, então o MangoStudio não lê esse formato. Comece um chat do Claude aqui.',
    },
    usage: {
      turnLabel: 'Este turno',
      threadLabel: 'Este chat',
      input: 'entrada',
      output: 'saída',
      total: 'total',
      /** Nomeia o anel na barra do compositor; o detalhamento sai no tooltip. */
      indicatorLabel: 'Uso de tokens',
      contextLabel: 'Contexto',
      contextValue: '{used}/{limit} · {percent}%',
      contextUnknown: 'Janela de contexto desconhecida',
    },
    limits: {
      remaining: '{percent}% restante',
      resetsIn: 'renova em {duration}',
      // Unidades compactas do {duration} acima. Ficam no catálogo porque um
      // sufixo é texto visível como qualquer outro: 'min' não é 'm' em toda
      // língua, e a ordem horas-minutos também não é universal.
      durationMinutes: '{count}min',
      durationHours: '{count}h',
      durationHoursMinutes: '{hours}h {minutes}min',
      durationDays: '{count}d',
      unknown: 'Cota desconhecida',
      stale: 'Cota desatualizada',
      exhausted: 'Cota esgotada',
      refresh: 'Atualizar cota',
      refreshEmpty:
        'Nenhuma leitura nova da cota. O {runner} a informa enquanto uma conversa com ele está aberta: envie uma mensagem nela para atualizar.',
    },
    model: {
      label: 'Modelo do agente',
      effortLabel: 'Esforço de raciocínio',
      vendorDefault: 'Padrão do fornecedor',
    },
    disclosure: {
      title: 'Antes de usar o {vendor}',
      thirdParty:
        'O {vendor} é um produto de terceiros, com termos próprios, rodando na máquina que você escolheu.',
      dataFlow:
        'O que você enviar neste chat vai para o {vendor}, que decide o que fazer com isso e para onde mandar.',
      billing: 'O uso é cobrado na sua conta do {vendor}, não no MangoStudio.',
      ownership:
        'O {vendor} usa as próprias ferramentas, permissões e sandbox. As configurações de ferramentas do MangoStudio não valem aqui.',
      autoExecution:
        'Dependendo do nível escolhido, o {vendor} pode editar arquivos e rodar comandos sem perguntar de novo.',
      accept: 'Entendi, continuar',
      accepting: 'Salvando…',
      acceptFailed: 'Não foi possível salvar seu aceite, então o agente não foi ativado.',
      cancel: 'Cancelar',
      close: 'Fechar',
      inheritedConfigurationClaude:
        'O Claude Code também carrega os hooks, skills, plugins, servidores MCP, memória automática e o CLAUDE.md configurados naquela máquina fora do MangoStudio, e os executa como parte do seu turno.',
      permissionNow: 'Agora este chat está em: {level}.',
      terms: 'Termos de serviço do {vendor}',
      privacy: 'Política de privacidade do {vendor}',
      manageDescription:
        'A CLI de um agente de terceiros mostra um aviso antes de receber uma conversa pela primeira vez. Os avisos que você aceitou aparecem aqui.',
      manageEmpty: 'Nenhum agente externo aceito ainda',
      manageLoadFailed: 'Não foi possível carregar os avisos aceitos.',
      manageEmptyHint:
        'Um aviso é registrado na primeira vez que você usa o Claude Code, o Codex, o Cursor ou o Antigravity CLI no MangoStudio.',
      acknowledgedAt: 'Aceito em {date}',
      revoke: 'Retirar',
      revoking: 'Retirando…',
      revokeFailed: 'Não foi possível retirar seu aceite.',
      revokeHint:
        'Retirar interrompe qualquer turno em andamento e pergunta de novo na próxima vez.',
    },
    unavailable: {
      'not-installed': 'Não instalado nesta máquina',
      'signed-out': 'Instalado, mas sem sessão iniciada',
      'runtime-unsupported': 'Esta máquina roda uma versão que não consegue hospedá-lo',
      'runtime-denied': 'O dono desta máquina não liberou agentes externos',
      'environment-unreachable': 'Não foi possível alcançar esta máquina',
      'isolation-unproven': 'Esta máquina não provou que mantém as credenciais separadas',
      'version-unsupported':
        'Atualize este agente para a versão {version} ou mais recente nesta máquina',
      'disclosure-required': 'Leia e aceite o aviso de terceiros deste agente primeiro',
      'installed-but-unusable':
        'Instalado e conectado, mas não aceita nenhuma das permissões que o MangoStudio oferece',
      // A frase traz o próximo passo: o remédio desta razão não oferece nenhum controle.
      'launch-refused':
        'Instalado, mas o sistema operacional se recusou a iniciá-lo. Confira se o arquivo é executável ou reinstale-o e tente de novo.',
    },
    /** O próximo passo, não só o diagnóstico. */
    remedy: {
      install: 'Instalar este agente',
      update: 'Atualizar este agente',
      'sign-in': 'Entrar neste agente',
      'contact-admin': 'Fale com quem administra esta máquina',
      'accept-disclosure': 'Ler o aviso',
      none: 'Não há nada a fazer por aqui',
    },
    isolation: {
      title: 'Esta máquina não consegue separar os logins do fornecedor',
      why: 'O MangoStudio só roda um agente externo onde dá para provar que a conta usada no login é sua.',
      nextStep: 'Como resolver',
      next: {
        local:
          'Use este hub com um único usuário do MangoStudio, ou dê a cada um a sua própria máquina.',
        wsl: 'Dê a cada usuário do MangoStudio uma conta de usuário própria dentro da distribuição WSL.',
        ssh: 'Dê a cada usuário do MangoStudio uma conta própria na máquina remota, em vez de um login compartilhado.',
        container:
          'Dê a cada usuário do MangoStudio um contêiner próprio e remova qualquer montagem que exponha as credenciais dos agentes do host dentro dele.',
        paired:
          'Uma máquina pareada pertence a quem a pareou. Pareie a sua, ou use um ambiente que seja seu.',
        generic:
          'Dê a cada usuário do MangoStudio uma conta de sistema operacional própria naquela máquina.',
      },
    },
    permission: {
      label: 'Permissões',
      /** A chave do chip `modo: somente leitura` no compositor. */
      modeKey: 'modo',
      whatItCanDo: 'O que ele pode fazer',
      whoApproves: 'Quem aprova',
      unattendedLevelWarning: 'Este agente pode editar e rodar qualquer coisa.',
      unattendedRoutingWarning: 'As aprovações são respondidas sem você.',
      unsupportedGeneric: 'Este agente não oferece esta combinação',
      levelName: {
        'read-only': 'Somente leitura',
        default: 'Padrão',
        'full-access': 'Acesso total',
      },
      routingName: {
        user: 'Você',
        'auto-review': 'Revisão automática',
      },
      level: {
        'read-only': 'Somente leitura — pode olhar o workspace, mas não alterá-lo.',
        default:
          'Padrão — pode alterar o workspace e pergunta antes de qualquer coisa mais arriscada.',
        'full-access': 'Acesso total — pode agir sem perguntar, inclusive fora do workspace.',
      },
      routing: {
        user: 'Você responde cada pedido.',
        'auto-review': 'O agente revisa os próprios pedidos.',
      },
      /** Escolhas nomeadas para quem não quer aprender a matriz. */
      advanced: 'Ajuste fino',
      presetHeading: 'Modo',
      preset: {
        careful: {
          label: 'Cauteloso',
          description: 'Só lê. Nada é alterado sem você pedir de novo.',
        },
        balanced: {
          label: 'Equilibrado',
          description: 'Altera o workspace e pergunta antes de qualquer coisa mais arriscada.',
        },
        autonomous: {
          label: 'Autônomo',
          description: 'Segue sozinho.',
        },
      },
      /** O que cada preset significa para este fornecedor especificamente. */
      presetVendor: {
        careful: {
          claude: 'O Claude entra em modo de planejamento e recusa alterações.',
          codex: 'O Codex roda numa sandbox somente leitura.',
          cursor: 'O Cursor fica no modo de planejamento.',
          antigravity: 'O MangoStudio recusa todo pedido de permissão do Antigravity CLI.',
        },
        balanced: {
          claude: 'O Claude pede permissão para cada alteração fora do combinado.',
          codex: 'O Codex escreve no workspace e pede permissão para o resto.',
          cursor: 'O Cursor escreve no workspace e pergunta antes do resto.',
          antigravity: 'O Antigravity CLI pergunta antes de agir e você responde cada pedido aqui.',
        },
        autonomous: {
          claude: 'O Claude age sem perguntar, inclusive fora do workspace.',
          codex: 'O Codex age sem perguntar, inclusive fora da sandbox.',
          cursor: 'O Cursor age sem perguntar, inclusive fora do workspace.',
          antigravity: 'O Antigravity CLI só age sem perguntar quando a configuração dele permite.',
        },
      },
    },
    workspaceTrust: {
      title: 'Permitir que este agente leia a configura\u00e7\u00e3o desta pasta?',
      rules:
        'Ele carrega as regras e a configura\u00e7\u00e3o de projeto versionadas nesta pasta e as segue.',
      mcp: 'Ele inicia os servidores MCP definidos nesta pasta, com o acesso que esses servidores t\u00eam.',
      // Só o Antigravity CLI: além das regras de `.agents/` e do `mcp_config.json`, ele executa o que o `hooks.json` declara e carrega plugins.
      hooksAndPlugins:
        'Ele tamb\u00e9m executa os comandos de hook do `hooks.json` desta pasta e carrega os plugins dela, com o seu acesso.',
      scope:
        'Vale para esta pasta nesta máquina, em todos os chats que a utilizam, até você retirar em Configurações > Agentes externos.',
      warning:
        'Quem escreveu este reposit\u00f3rio escreveu essas instru\u00e7\u00f5es. S\u00f3 continue se confiar nele.',
      accept: 'Confiar nesta pasta',
      saving: 'Salvando\u2026',
      cancel: 'Agora n\u00e3o',
      saveFailed: 'N\u00e3o foi poss\u00edvel salvar sua escolha, ent\u00e3o nada foi enviado.',
      manageTitle: 'Pastas confi\u00e1veis',
      manageDescription:
        'Pastas em que voc\u00ea permitiu que um agente carregue as regras e os servidores MCP do pr\u00f3prio reposit\u00f3rio.',
      manageEmpty: 'Nenhuma pasta confi\u00e1vel ainda',
      manageLoadFailed: 'Não foi possível carregar as pastas confiáveis.',
      manageEmptyHint:
        'Uma pasta \u00e9 registrada quando voc\u00ea escolhe confiar nela antes de um agente rodar ali pela primeira vez.',
      manageHint:
        'Retirar vale para todos os chats que usam a pasta. Um turno em andamento continua; a pr\u00f3xima mensagem pergunta de novo.',
      grantedAt: '{vendor} \u00b7 {environment} \u00b7 Confiada em {date}',
      revoke: 'Retirar',
      revoking: 'Retirando\u2026',
      revokeFailed: 'N\u00e3o foi poss\u00edvel retirar a confian\u00e7a nesta pasta.',
    },
    unsupported: {
      codexProfileDisallowed: 'A configuração do Codex nesta máquina não permite esse perfil',
      codexVersionTooOld: 'O Codex CLI desta máquina é antigo demais — atualize para usá-lo aqui',
      cursorVersionTooOld: 'O Cursor CLI desta máquina é antigo demais — atualize para usá-lo aqui',
      cursorAcpUnavailable:
        'O Cursor CLI desta máquina não respondeu ao protocolo que o MangoStudio fala',
      cursorModeMissing: 'Esta conta do Cursor não oferece o modo que este nível exige',
      cursorNoFullAccess:
        'O Cursor não expõe isso pelo protocolo — configure no próprio Cursor CLI',
      cursorNoAutoReview:
        'O Cursor só responde às aprovações sozinho quando a configuração dele permite',
      antigravityVersionTooOld:
        'O Antigravity CLI desta máquina é antigo demais — atualize para usá-lo aqui',
      antigravityAcpUnavailable:
        'O Antigravity CLI desta máquina não respondeu ao protocolo que o MangoStudio fala',
      antigravityNoFullAccess:
        'O Antigravity CLI não expõe isso pelo protocolo — configure no próprio Antigravity CLI',
      antigravityNoAutoReview:
        'O Antigravity CLI só responde às aprovações sozinho quando a configuração dele permite',
      claudeVersionTooOld:
        'O Claude Code CLI desta máquina é antigo demais — atualize para usá-lo aqui',
      claudeModeMissing: 'O Claude Code desta máquina não oferece o modo que este nível precisa',
      claudeAutoNeedsSubscription:
        'A auto-revisão exige um plano de assinatura do Claude; esta máquina entra de outro jeito',
      claudeAutoDisabledByPolicy: 'Sua organização desativou o modo automático do Claude Code',
      claudeAutoUnverified:
        'O MangoStudio não conseguiu confirmar que esta conta do Claude permite o modo automático',
      claudeReadOnlyHasNoReviewer:
        'O Claude Code não tem o que revisar no modo somente leitura — ele nunca age',
      claudeFullAccessHasNoReviewer:
        'O Claude Code não revisa nada quando tudo já é permitido sem perguntar',
    },
    approval: {
      title: 'O agente está pedindo permissão',
      answered: 'Permissão respondida',
      expired: 'Permissão expirada',
      cancelled: 'Permissão cancelada',
      questionTitle: 'O agente está fazendo uma pergunta',
      questionAnswered: 'Pergunta respondida',
      questionExpired: 'Pergunta expirada',
      questionCancelled: 'Pergunta cancelada',
      expiredHint: 'O turno terminou antes de alguém responder, então este pedido morreu.',
      cancelledHint: 'O turno foi cancelado antes de alguém responder.',
      autoReviewedHint: 'Respondido automaticamente, sem você, conforme o modo deste chat.',
      truncatedHint: 'O agente enviou mais texto do que cabe aqui; foi cortado.',
      submitError: 'Não foi possível enviar sua resposta.',
      option: {
        accept: 'Permitir uma vez',
        acceptForSession: 'Permitir pelo resto desta sessão',
        decline: 'Recusar',
        cancel: 'Cancelar',
        grantTurn: 'Conceder para este turno',
        grantSession: 'Conceder pelo resto desta sessão',
        deny: 'Negar',
      },
    },
    activity: {
      attribution: 'Executado por {agent}.',
      statusRunning: 'Em andamento.',
      statusCompleted: 'Concluído.',
      statusFailed: 'Falhou.',
      statusCancelled: 'Cancelado.',
      truncatedHint: 'O agente enviou mais texto do que cabe aqui; foi cortado.',
    },
    turn: {
      usageInput: 'entrada',
      usageOutput: 'saída',
      usageReasoning: 'raciocínio',
      usageCacheRead: 'cache lido',
      usageCacheWrite: 'cache escrito',
      usageTotal: 'total',
      incomplete: 'Interrompido.',
      // Mostrado quando o chat tinha uma conversa anterior que esta resposta não continua. O primeiro
      // texto não diz a causa: o agente a recusou, ou outro chat a assumiu.
      conversationReset: {
        nonresumable:
          'Não foi possível continuar a conversa anterior, então esta resposta começou uma nova, sem as mensagens anteriores.',
        unavailable:
          'O agente não encontrou a conversa anterior, então esta resposta começou uma nova, sem as mensagens anteriores.',
      },
      // Mostrado enquanto um turno que o agente ainda não recebeu fica retido para reenvio.
      waiting: {
        'runtime-unreachable':
          'Aguardando o runtime reconectar. O turno é enviado assim que ele voltar; interrompa-o para cancelar.',
        'runtime-busy':
          'O runtime ainda não aceitou este turno. O agente pode estar ocupado com um turno anterior. O hub continua tentando; interrompa o turno para cancelar.',
      },
      terminal: {
        completed: 'Concluído.',
        'cancelled-by-user': 'Você interrompeu este turno.',
        interrupted: 'O agente interrompeu este turno.',
        'vendor-error': 'O agente relatou uma falha.',
        'runtime-disconnected': 'A conexão com a máquina caiu no meio do turno.',
        'hub-restarted': 'O MangoStudio reiniciou enquanto este turno rodava.',
        'acceptance-unknown':
          'O MangoStudio não conseguiu confirmar se o agente recebeu este turno. Envie novamente para tentar de novo.',
        'sequence-gap': 'Parte do fluxo do agente se perdeu, então este registro está incompleto.',
        'limit-exceeded': 'Este turno passou do limite de tamanho e foi interrompido.',
        'consent-revoked': 'O dono da máquina retirou a permissão para agentes externos.',
        'disclosure-withdrawn': 'Você retirou o aceite do aviso deste agente.',
        'session-lost': 'A máquina não tem mais a sessão deste turno.',
      },
    },
    // Rótulos de um aviso do próprio fornecedor. O texto do aviso é dele e não é traduzido;
    // só a palavra de severidade, que é do produto, é.
    notice: {
      info: 'Aviso',
      warning: 'Atenção',
      error: 'Problema informado',
    },
    steer: {
      button: 'Direcionar',
      buttonHint: 'Envie isto para o turno em andamento em vez de esperar ele terminar.',
      sentLabel: 'Você, no meio do turno',
      rejectedLabel: 'Isto não foi entregue',
      deliveryUnknownLabel: 'Entrega não confirmada',
      deliveryUnknownHint:
        'O agente pode ou não ter recebido isto. Confira a resposta dele antes de enviar de novo.',
      submitError: 'Isto não pôde ser enviado.',
      reason: {
        'turn-already-completed': 'O turno já havia terminado.',
        'not-supported': 'Este agente não pode ser direcionado.',
        'session-lost': 'A máquina não tem mais a sessão deste turno.',
        'turn-not-steerable': 'Este turno não pode receber nova entrada agora.',
        'id-reused': 'Isto já foi enviado com um texto diferente. Tente novamente.',
      },
    },
    /**
     * A revisão que o próprio agente faz do diretório de trabalho.
     *
     * Cada texto aqui diz explicitamente o que é revisado, porque o seletor de
     * permissões tem a opção "Revisão automática" e as duas coisas são
     * opostas: esta revisa o *seu* código, aquela responde aos pedidos *do
     * agente* no seu lugar. Quem achasse ter ligado revisão de código e na
     * verdade tivesse ligado aprovação automática estaria sendo mal informado.
     */
    review: {
      button: 'Revisar minhas mudanças',
      hint: 'O {vendor} revisa o código no seu diretório de trabalho — no índice, fora dele e não rastreado.',
      /** O que a transcrição registra como pedido do usuário. */
      userMessage: 'Revise minhas mudanças não commitadas.',
      running: 'Revisando…',
      noChanges: 'Nada a revisar — esta pasta não tem mudanças pendentes.',
      requiresGit: 'Esta pasta não é um repositório Git, então não há mudanças para revisar.',
      requiresWorkdir: 'Escolha uma pasta para este chat antes de pedir uma revisão.',
      unsupported: 'Este agente não revisa o seu diretório de trabalho.',
      failed: 'Não foi possível iniciar a revisão.',
    },
  },

  providers: {
    gemini: 'Google Gemini',
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    'openai-compatible': 'Compatível com OpenAI',
    deepseek: 'DeepSeek',
    cursor: 'Cursor',
    chatgpt: 'ChatGPT',
    openrouter: 'OpenRouter',
  },

  thinking: {
    streaming: 'Pensando…',
    thought: 'Pensou',
    withheld: 'Pensou, raciocínio não compartilhado',
    toggle: 'Ver raciocínio',
    enable: 'Raciocínio',
    enabled: 'Raciocínio ativo',
    disabled: 'Raciocínio desativado',
    on: 'ligado',
    off: 'desligado',
    setByAgent: 'Definido pelo agente selecionado. Mude na página de configurações do agente.',
    saveError: 'Não foi possível salvar a configuração de raciocínio.',
    effort: 'Esforço',
    effortLow: 'Baixo',
    effortMedium: 'Médio',
    effortHigh: 'Alto',
    effortXHigh: 'Extra alto',
    effortMax: 'Máximo',
    reasoningBadge: 'Raciocínio',
  },

  tools: {
    moreCount: '+{count} mais',
    argsLabel: 'argumentos',
    errorLabel: 'erro',
    resultLabel: 'resultado',
    stdoutLabel: 'stdout',
    stderrLabel: 'stderr',
    copyResult: 'Copiar resultado',
    copyStream: 'Copiar {stream}',
    resultCopied: 'Resultado copiado',
    outputTruncated: 'O comando imprimiu mais do que cabe aqui; a saída foi cortada.',
    status: {
      queued: 'Na fila',
      running: 'Executando',
      awaiting_user: 'Aguardando você',
      succeeded: 'Concluído',
      failed: 'Falhou',
      cancelled: 'Cancelado',
      timed_out: 'Tempo esgotado',
    },
    sources: {
      builtin: 'Integrada',
      skill: 'Skill',
      mcp: 'MCP',
      subagent: 'Subagente',
    },
    /** Por que uma chamada falhou, foi cancelada ou esgotou o tempo, um item por `ToolExecutionReasonCode`. */
    reasons: {
      timeout: 'Limite de tempo atingido',
      user_cancelled: 'Cancelada por você',
      turn_aborted: 'Turno interrompido',
      not_allowed: 'Não permitida',
      tool_disabled: 'Ferramenta desativada',
      unknown_tool: 'Ferramenta desconhecida',
      validation_failed: 'Argumentos inválidos',
      server_closed: 'Servidor encerrado',
      execution_error: 'Erro de execução',
      outcome_unknown: 'Resultado desconhecido',
    },
    /** O relógio de uma chamada em execução ao lado do limite de tempo configurado, ex.: `12s de 30s`. */
    elapsedOfLimit: '{elapsed} de {limit}',
    /** O limite de tempo ao qual uma chamada esgotada estava sujeita, ex.: `limite de 30s`. */
    timeLimit: 'limite de {limit}',
    /** O que a chamada produziu, alinhado à direita na linha da timeline. */
    summary: {
      item: '{count} item',
      items: '{count} itens',
      file: '{count} arquivo',
      files: '{count} arquivos',
      line: '{count} linha',
      lines: '{count} linhas',
      hit: '{count} ocorrência',
      hits: '{count} ocorrências',
      replacement: '{count} substituição',
      replacements: '{count} substituições',
      call: '{count} chamada',
      calls: '{count} chamadas',
      exitCode: 'saída {code}',
    },
    diff: {
      opCreate: 'Novo',
      opOverwrite: 'Sobrescrito',
      opUpdate: 'Editado',
      opDelete: 'Excluído',
      opMove: 'Movido',
      appliedCount: 'Aplicado em {count} ocorrências',
      previousContentHidden: 'Conteúdo anterior não exibido',
      truncatedOne: '+{count} linha oculta — veja o resultado bruto',
      truncatedOther: '+{count} linhas ocultas — veja o resultado bruto',
      showRaw: 'Ver bruto',
      hideRaw: 'Ver diff',
    },
    labels: {
      list_directory: 'Listar',
      read_file: 'Leu',
      write_file: 'Escreveu',
      edit_file: 'Editar',
      replace_range: 'Substituir trecho',
      apply_patch: 'Aplicar patch',
      create_file: 'Criar',
      delete_file: 'Excluir',
      move_file: 'Mover',
      glob: 'Glob',
      grep: 'Grep',
      generate_image: 'Gerar imagem',
      get_current_datetime: 'Data',
      bash: 'Bash',
      zsh: 'Zsh',
      powershell: 'PowerShell',
    },
    retry: {
      action: 'Tentar de novo',
      retrying: 'Tentando de novo…',
      confirmTitle: 'Executar {tool} novamente?',
      confirmDescription:
        'A chamada roda de novo com os mesmos argumentos e pode alterar o que a primeira execução já alterou.',
      confirmDescriptionOutcomeUnknown:
        'A primeira execução pode já ter surtido efeito antes de parar. Rodar de novo pode repetir esse efeito.',
      argumentsLabel: 'Argumentos',
      noArguments: 'Sem argumentos',
      confirmAction: 'Executar novamente',
      cancel: 'Cancelar',
      failed: 'Não foi possível tentar a chamada de novo.',
      byYou: 'Reexecutada por você',
    },
  },

  errors: {
    unknown: 'Ocorreu um erro desconhecido',
    textGenerationFailed: 'Falha ao obter uma resposta. Tente novamente.',
    connectionLost: 'A conexão com o hub caiu.',
    imageGenerationInterrupted: 'O turno foi interrompido antes desta imagem ser gerada.',
    // Autosave can fail from any page that toggles a setting, so these stay out of the
    // deferred `settings` namespace.
    settingsSaveFailed: 'Não foi possível salvar as configurações.',
    settingsSaveReverted:
      'Não foi possível salvar as configurações. Sua última alteração foi revertida.',
    notFound: {
      title: 'Página não encontrada',
      hint: 'O link pode estar errado, ou a página pode ter mudado de lugar.',
      home: 'Voltar ao MangoStudio',
    },
    lazyChunk: {
      title: 'Não foi possível carregar esta visualização',
      hint: 'A conexão pode ter caído, ou o MangoStudio foi atualizado com esta aba aberta. Tente de novo ou recarregue a página.',
      reload: 'Recarregar a página',
      staleTitle: 'O MangoStudio foi atualizado',
      staleHint:
        'Esta aba executa uma versão anterior, cujos arquivos não existem mais. Recarregue a página para continuar. O rascunho da sua mensagem é mantido e os anexos ainda não enviados são removidos. Uma resposta do MangoStudio em andamento é interrompida (você pode retomá-la); um agente externo continua trabalhando.',
    },
    bootstrap: {
      title: 'O MangoStudio não conseguiu terminar de carregar',
      lead: 'Uma das requisições de que toda página depende foi recusada.',
      rateLimited: 'Vieram requisições demais deste endereço. Espere um momento e tente de novo.',
      retry: 'Tentar de novo',
      detail: 'Detalhes: {message}',
      failed: 'Não carregado: {items}.',
      responsibilities: {
        chats: 'seus chats',
        catalog: 'a lista de modelos',
        agents: 'as configurações de agentes',
      },
    },
  },

  models: {
    loading: 'Carregando modelos…',
    unavailable: 'Modelos indisponíveis',
    noModelsAvailable: 'Nenhum modelo disponível',
    preview: 'Pré-visualização',
    providerLocked:
      'Este chat começou com {provider}. Inicie um novo chat para usar outro provedor.',
  },

  onboarding: {
    progress: 'Passo {step} de {total} · {name}',
    stepList: 'Passos da configuração',
    back: 'Voltar',
    continue: 'Continuar',
    skipStep: 'Pular por enquanto',
    skipAll: 'Pular a configuração',
    finish: 'Abrir o MangoStudio',
    deciding: 'Verificando o que esta máquina já tem…',
    saveFailed: 'Não foi possível salvar seu progresso. Nada foi perdido — tente de novo.',
    status: {
      satisfied: 'Pronto',
      skipped: 'Pulado',
      pending: 'A fazer',
      unknown: 'Verificando',
      unavailable: 'Indisponível',
    },
    steps: {
      welcome: 'Boas-vindas',
      folder: 'Pasta',
      toolchain: 'Toolchain',
      agents: 'Agentes',
      service: 'Sempre ativo',
      chat: 'Primeiro chat',
    },
    welcome: {
      title: 'O MangoStudio roda agentes de código na sua própria máquina',
      lead: 'Seus arquivos ficam aqui, o agente roda aqui, e nada acontece até você pedir.',
      folderPoint: 'Você aponta para uma pasta. Essa pasta é o projeto que o agente lê e edita.',
      runnerPoint:
        'Você escolhe quem responde: um modelo com a sua chave de API, ou uma CLI de agente já instalada neste computador.',
      controlPoint:
        'Todo passo aqui pode ser pulado e refeito depois em Configurações. Nenhum deles é sem volta.',
      action: 'Começar',
    },
    folder: {
      title: 'Escolha a pasta de trabalho',
      lead: 'É o projeto que o agente lê e edita. A raiz de um repositório costuma ser a escolha certa.',
      hint: 'Cada chat pode usar uma pasta diferente depois; isto define só onde o primeiro começa.',
      machineLabel: 'Máquina',
      machineHint:
        'Local é o computador que está rodando o MangoStudio. Máquinas adicionadas depois também aparecem aqui.',
      choose: 'Escolher uma pasta',
      change: 'Trocar de pasta',
      selected: 'Trabalhando em',
      empty: 'Nenhuma pasta escolhida ainda.',
    },
    toolchain: {
      title: 'Confira o toolchain',
      lead: 'Agentes rodam comandos no seu projeto — testes, builds, scripts. Isso precisa de Node ou Bun nesta máquina.',
      hint: 'Faltar um não é fatal: o chat continua funcionando, e só os comandos que dependem dele falham.',
      ready: 'Pronto',
      missing: 'Não encontrado',
      probeFailed:
        'Não foi possível perguntar a esta máquina quais runtimes ela tem. Isso não é o mesmo que não ter nenhum — tente de novo, ou pule este passo e verifique o toolchain depois.',
    },
    agents: {
      title: 'Escolha quem responde',
      lead: 'Um chat é respondido por um modelo configurado com a sua chave de API, ou por uma CLI de agente já instalada aqui.',
      hint: 'CLIs de agente entram com a conta do próprio fornecedor, no terminal delas. O MangoStudio nunca vê essas credenciais.',
      cliHeading: 'CLIs de agente nesta máquina',
      modelDescription: 'Usa a sua chave de API. Nada a instalar.',
      noneFound: 'Nenhuma CLI de agente foi encontrada aqui.',
      probeFailed:
        'N\u00e3o foi poss\u00edvel perguntar a esta m\u00e1quina quais CLIs de agente ela tem. Isso n\u00e3o \u00e9 o mesmo que n\u00e3o ter nenhuma \u2014 tente de novo, ou pule este passo e escolha depois.',
      noModels:
        'Nenhum provedor de modelo está configurado, então o MangoStudio não consegue responder sozinho. Adicione uma chave em Configura\u00e7\u00f5es \u2192 Conectores depois da configura\u00e7\u00e3o, ou escolha uma CLI de agente abaixo.',
      signedIn: 'Conectado',
      signedOut: 'Não conectado',
      signInUnknown: 'Estado de login desconhecido',
      // O comando abaixo é de um agente só; a linha diz qual.
      signInHint: 'Entre pelo terminal desta máquina e volte aqui.',
      isolated:
        'Outra conta já está usando os logins de agente deste computador, então eles não são oferecidos aqui. Use um modelo, ou pule este passo e adicione uma máquina sua em Ambientes depois.',
    },
    service: {
      title: 'Mantenha rodando',
      lead: 'Como serviço em segundo plano, o MangoStudio volta sozinho depois de você sair da sessão ou reiniciar.',
      hint: 'Opcional. Sem isso, o MangoStudio roda só enquanto o terminal que o iniciou continuar aberto.',
      installed: 'Instalado',
      notInstalled: 'Não instalado',
      // Título quando o supervisor não pôde ser consultado; o motivo codificado, se houver, e a linha bruta ficam abaixo.
      unreadable: 'Não foi possível verificar o serviço',
      install: 'Instalar o serviço',
      installing: 'Instalando…',
      commandTitle: 'Rode isto no computador que hospeda o MangoStudio:',
    },
    chat: {
      title: 'Faça a primeira pergunta',
      lead: 'Isto abre um chat na pasta escolhida e envia a primeira mensagem, para você ver o ciclo inteiro funcionando.',
      hint: 'A mensagem inicial é só uma sugestão — edite, ou escreva a sua.',
      promptLabel: 'Primeira mensagem',
      defaultPrompt:
        'Dê uma olhada neste projeto e me diga, em um parágrafo curto, o que ele faz e como está organizado.',
      send: 'Enviar',
      sending: 'Abrindo o chat…',
      answered: 'Respondeu. Configuração concluída.',
      operationStates: {
        accepted: 'O pedido foi aceito.',
        running: 'O pedido aceito está em execução.',
        completed: 'O pedido terminou. Abra a conversa para ver o resultado.',
        failed: 'O pedido aceito falhou. Você pode iniciar um novo pedido.',
        unresolved:
          'O resultado é incerto. Confira a conversa antes de iniciar outro pedido; o trabalho pode já ter sido executado.',
      },
      operationUnavailable: 'O estado do pedido está indisponível. Tente consultar novamente.',
      operationExpired:
        'O registro do pedido expirou. Confira a conversa antes de iniciar outro pedido.',
      retryStatus: 'Consultar estado novamente',
      recoveryFailed:
        'O chat foi criado, mas a configuração não conseguiu salvá-lo. Tente novamente.',
      chatUnavailable:
        'O chat desta configuração não está mais disponível. Você pode iniciar outro chat.',
      retryRecovery: 'Salvar o chat novamente',
      newRequest: 'Iniciar novo pedido',
      failed: 'A resposta não chegou.',
      // Abaixo da linha acima, quando o hub não deu um motivo.
      failedHint: 'Abra o chat e tente de novo por lá.',
      openChat: 'Abrir o chat',
      resume: 'Esta configuração já começou um chat. Enviar de novo continua nele.',
      needsFolder: 'Escolha uma pasta antes, ou pule aquele passo.',
      // Leva ao passo da pasta; não abre o seletor, então diz "ir", não "escolher".
      goToFolder: 'Ir para o passo da pasta',
      needsModel:
        'Nenhum modelo está ativado, então o MangoStudio ainda não pode responder. Em Conectores, adicione uma chave de API e escolha os modelos dela.',
      goToConnectors: 'Concluir e abrir Conectores',
      summary: 'Enviando para {runner} em {workdir}',
    },
    reenter: {
      title: 'Configuração inicial',
      description:
        'Percorra os passos iniciais de novo. Nada é removido — seus chats, logins e configurações de máquina continuam exatamente como estão.',
      action: 'Refazer a configuração',
    },
  },
} as const;

# Geração De Imagem

O MangoStudio suporta geração de imagem por dois caminhos: a tool `generate_image`, chamada por modelos durante chats de texto, e a geração direta por `POST /api/generate`, para clientes da API. A UI do Studio usa só o primeiro.

## Arquitetura

```
Frontend (turnos de chat, GalleryPage)
    │
    ▼
Rotas da API
    ├─ POST /api/generate        → Geração direta de imagem
    ├─ GET  /images/:filename      → Servir imagens geradas
    └─ Durante turnos de chat      → Execução da tool generate_image
         │
         ▼
Serviço de geração (generate-image.ts)
    ├─ Resolução de modelo (type: 'image')
    ├─ Geração de imagem pelo provedor
    │
    ▼
Storage (generated-image-storage.ts)
    ├─ Escrita de arquivos no diretório de imagens
    └─ Geração do path de URL
         │
         ▼
Repository (generated-image-repository.ts)
    ├─ Insere linha de artefato
    ├─ Consulta por IDs de mensagem
    └─ Paginação da galeria
```

## Fluxos De Geração De Imagem

### 1. Geração baseada em tool (durante o chat)

Quando a tool `generate_image` é invocada em um turno de chat de texto:

1. **Detecção da tool** — `stream-text-turn.ts` detecta a tool call `generate_image`.
2. **Tools padrão ao mesmo tempo** — Tools não relacionadas a imagem rodam junto com as imagens, para que uma tool que pergunta algo ao usuário não espere por elas.
3. **Planejamento da imagem** — `createGenerateImageToolPlan()` interpreta os argumentos do LLM, como prompt, quantidade, qualidade e modelo, junto com as configurações do usuário.
4. **Streaming por imagem** — `generateImagesForToolPlan()` produz resultados por imagem:
   - evento SSE `image_generation_started` para cada imagem planejada
   - `image_generation_completed` em caso de sucesso, com URL e metadados
   - `image_generation_failed` em caso de falha, com detalhes do erro
5. **Resumo do resultado** — `summarizeGenerateImageToolResult()` colapsa os resultados em um único tool result devolvido ao modelo.
6. **Persistência** — `insertGeneratedImageArtifact()` armazena os metadados de cada imagem na tabela `generated_images`.
7. **Renderização na UI** — O componente `GeneratedImagePart` no feed do chat renderiza as imagens concluídas.

### 2. Geração direta (clientes da API)

Quando um cliente chama o endpoint diretamente:

1. **Rota** — `POST /api/generate` com `chatId` e `prompt` obrigatórios; `model`, `imageQuality`, `referenceImageUrl`, `systemPrompt` e `promptSettings` opcionais (`GenerateImageBodySchema`). `referenceImageUrl` indica uma imagem enviada pelo próprio usuário (`/uploads/...`) ou uma data URL de imagem em base64. O tipo é lido dos bytes, e uma referência ausente, de outro usuário, que não é imagem ou que o provider não aceita responde 422. Só o Gemini aceita uma.
2. **Composição do prompt** — System prompt rules são aplicadas via `prompt-composer.ts`.
3. **Chamada ao provedor** — `provider.generateImage()` lida com a API específica do provedor.
4. **Persistência do turno** — `persistImageTurn()` cria mensagem do usuário + resposta da IA + artefatos de imagem em uma única transação.
5. **Resposta** — Retorna `GenerateImageResult` com as duas mensagens para renderização imediata.

## Seleção De Modelo

Escolha os modelos de imagem oferecidos pelo catálogo do conector configurado. Uma entrada não prova disponibilidade atual do fornecedor ou geração bem-sucedida: confirme o ciclo de vida e a compatibilidade do adapter. Este guia não recomenda um ID fixo.

A classificação usa padrões de ID em [`isImageModelId`](../../../apps/shared/src/utils/model-detection.ts) (prefixos de famílias de imagem e padrões `-image`), não uma flag de capacidade `imageGeneration`. O seletor filtra pelo tipo de modelo resultante. Consulte o helper atual ao adicionar uma família.

## Tamanhos De Imagem

Os presets de qualidade `512px`, `1K`, `2K` e `4K` viram um tamanho por provedor:

| Provedor              | Modelos               | Tamanho enviado                                                          |
| --------------------- | --------------------- | ------------------------------------------------------------------------ |
| OpenAI                | família `gpt-image-2` | `1K` 1024x1024, `2K` 2048x2048, `4K` 2880x2880                           |
| OpenAI                | outros modelos        | 1024x1024                                                                |
| Compatível com OpenAI | todos                 | 1024x1024, o único tamanho com que se pode contar em servidores próprios |
| Gemini                | por família           | o preset quando a família o oferece, senão o padrão dela                 |

Quando o tamanho difere do preset pedido, o resultado da tool diz isso e a imagem salva leva o preset usado. A Images API da OpenAI não tem campo para instruções, então um system prompt vai no início do prompt.

## Storage De Imagens Geradas

As imagens são armazenadas no sistema de arquivos sob o diretório configurado em `images.dir`, cujo padrão é `~/.mango/images/`.

**Padrão de nome do arquivo:** `{prefix}-{timestamp}-{uuid}.{ext}`

**Formatos suportados:** AVIF, GIF, JPEG, PNG, WebP

**Acesso por URL:** imagens são servidas por `GET /images/:filename`. A rota exige sessão ou chave de API, e uma imagem da galeria só é servida ao dono.

**Recuperação de espaço:** os arquivos não são ligados às linhas por chave estrangeira, então a API os remove por conta própria. Excluir um chat ou uma conta apaga os arquivos que suas linhas referenciavam, exceto qualquer arquivo que outra linha ainda referencie. Os nomes a remover são gravados na mesma transação que apaga as linhas, então um hub que para antes de apagar os arquivos os remove ao iniciar. Um arquivo que não pode ser removido continua nessa lista e é tentado de novo na próxima exclusão ou início.

Nada procura arquivos que nenhuma linha cita. Um arquivo assim pode vir de um turno que morreu entre gravar a imagem e registrá-la, mas também pode pertencer a um banco mais novo que você guardou para voltar uma versão (veja [backup](../operations/backup.md)). A API não consegue distinguir os dois casos, então mantém ambos.

Um arquivo conta como referenciado quando uma URL `/images/<nome>` aparece em uma das colunas listadas em `IMAGE_REFERENCE_SOURCES` (`apps/api/src/modules/generated-images/infrastructure/image-reference-sources.ts`): `generated_images.imageUrl`; `messages.imageUrl`, `referenceImage`, `text`, `expandedText`, `parts` e `providerState`; o `delta` das linhas de `message_checkpoint_deltas` de um turno em streaming; e `chats.lastProviderState` e `lastContextState`. Um teste de esquema falha quando uma coluna de texto é adicionada sem ser registrada ali ou classificada como sem URL de imagem.

## Galeria

A galeria em `apps/frontend/src/features/gallery/GalleryPage.tsx` oferece:

- **Infinite scroll** — paginação por cursor com `IntersectionObserver`
- **Grid responsivo** — de 2 a 4 colunas, dependendo da largura da viewport
- **Cards de imagem** — imagens lazy-loaded com overlay gradiente ao passar o mouse, exibindo o prompt
- **Modal view** — clique para ampliar, com opção de download
- **Filtragem** — consultas por `userId`, ordenadas por data de criação decrescente

### Query Da Galeria

```typescript
listGeneratedImagesForGallery(userId, { cursor, limit }, db);
// Retorna: GalleryEntry<GalleryItem>[] — até limit + 1 entradas, cada uma { item, source: 'artifact', rowid }
```

O repositório retorna entradas brutas, não uma página. O `listGalleryUseCase` as mescla com as mensagens de imagem legadas sob uma única ordem total (`createdAt` decrescente, depois a origem, depois `rowid` decrescente), corta em `limit` e monta a página `{ items, nextCursor }`. O cursor é `<artifact|message>:<createdAt>:<rowid>`; um timestamp numérico puro de um servidor antigo ainda é aceito, e um cursor vazio ou malformado é rejeitado com 400.

## Imagens Geradas Vs Uploads

| Aspecto                     | Imagens geradas           | Uploads (Attachments) |
| --------------------------- | ------------------------- | --------------------- |
| **Origem**                  | Criadas por modelos de IA | Enviadas por usuários |
| **Path de storage**         | `images.dir/`             | `uploads.dir/`        |
| **Tabela no DB**            | `generated_images`        | `chat_attachments`    |
| **Prefixo da URL**          | `/images/`                | `/uploads/`           |
| **Galeria**                 | Sim                       | Não                   |
| **Entrega como attachment** | Não                       | Sim                   |

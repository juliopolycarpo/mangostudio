# Attachments

O MangoStudio suporta upload de arquivos como attachments de chat e sua entrega aos provedores de IA durante a geração.

## Tipos De Arquivo Suportados

| Tipo       | Extensões                             | Tamanho máximo |
| ---------- | ------------------------------------- | -------------- |
| **Imagem** | JPEG, PNG, GIF, WebP, AVIF, HEIC/HEIF | 20 MB          |
| **PDF**    | PDF                                   | 20 MB          |
| **Texto**  | Texto plano, Markdown, CSV, JSON      | 20 MB          |

## Fluxo De Upload

```
Browser (botão Anexar, colar ou soltar)
    │
    ▼
POST /api/upload/chat   (chatId, file)
    ├─ verificação de auth (requireAuth)
    ├─ validação do arquivo (attachment-validation.ts)
    │   ├─ detecção de MIME (biblioteca file-type)
    │   ├─ verificação de magic bytes
    │   ├─ checagem de consistência extensão/MIME
    │   ├─ validação de tamanho (≤ 20 MB)
    │   └─ validação de UTF-8 (para arquivos de texto)
    │
    ▼
Storage (attachment-storage.ts)
    ├─ sanitiza nome do arquivo (normalização NFKD, proteção contra path traversal)
    ├─ monta path: {uploadsDir}/{chatTitle}_{chatId}/{date}/{id}-{name}.{ext}
    └─ Bun.write() em disco
        │
        ▼
Repository (attachment-repository.ts)
    └─ insertChatAttachment() → linha na tabela chat_attachments
```

Antes da requisição, o compositor recusa um arquivo vazio ou maior que 20 MB, informa o nome dele e
envia os demais. O hub verifica de novo: o schema da rota responde 422 com uma frase que informa o limite.

## Detalhes De Validação

`validateChatAttachmentFile()` em `attachment-validation.ts`:

1. **Checagem de vazio** — Rejeita arquivos com zero bytes.
2. **Checagem de tamanho** — Rejeita arquivos maiores que 20 MB (`CHAT_ATTACHMENT_MAX_SIZE_BYTES`).
3. **Detecção de tipo** — Usa `file-type` para detectar MIME a partir dos magic bytes.
4. **Classificação do tipo** — Mapeia para `image`, `pdf` ou `text`.
5. **Validação da extensão** — Confirma que a extensão do arquivo corresponde ao tipo detectado.
6. **Checagem de UTF-8** — Para arquivos de texto, verifica ausência de bytes nulos e encoding UTF-8 válido.

## Sanitização De Paths

`buildAttachmentStoragePath()` constrói paths de arquivo determinísticos e seguros:

```
{uploadsDir}/{sanitizedChatTitle}_{chatId}/{uploadedAt}/{attachmentId}-{safeOriginalName}.{ext}
```

`sanitizePathSegment()` aplica:

- normalização Unicode NFKD, removendo diacríticos
- substituição de bytes nulos, barras invertidas e separadores de path
- colapso de espaços em branco e hífens
- trim de separadores no início e no fim
- truncamento para 80 caracteres

## Vinculação Ao Turno

Attachments são associados a mensagens de chat via o método de repositório `linkAttachmentsToMessage()`:

1. O upload cria uma linha com `messageId: null`.
2. Quando uma mensagem é enviada, `linkAttachmentsToMessage()` atribui o ID da mensagem.
3. Re-vincular ao mesmo `messageId` é idempotente e vira no-op.
4. Re-vincular a outra mensagem não é permitido, porque o attachment já foi consumido.

## Entrega Ao Provedor

No momento da geração, `resolveProviderRuntimeAttachments()` em `runtime-attachment-resolver.ts`:

1. Valida que todos os IDs de attachment existem e pertencem ao usuário/chat.
2. Lê os bytes do arquivo em disco com `Bun.file()`.
3. Lê o que os fornecedores limitam (`attachment-facts.ts`): os pixels de uma imagem, e o número de páginas e a criptografia de um PDF. Um valor que não pode ser lido fica de fora.
4. Retorna `ProviderRuntimeAttachment[]` com `id`, `originalName`, `mimeType`, `sizeBytes`, `kind`, `bytes` e `imageSize` ou `pdf`.

### Suporte Por Provedor

`selectAttachments()` em `attachment-content.ts` decide, tanto para a requisição quanto para a nota sobre
o que ficou de fora. Um arquivo é enviado quando tudo isto vale:

1. O formato de requisição do provedor transporta o tipo (`AttachmentRoute.kinds`):

   | Provedor                    | Imagem | PDF | Texto |
   | --------------------------- | ------ | --- | ----- |
   | OpenAI (Responses)          | sim    | sim | sim   |
   | Gemini                      | sim    | sim | sim   |
   | Anthropic                   | sim    | sim | sim   |
   | ChatGPT                     | sim    | não | não   |
   | DeepSeek, OpenAI-compatible | sim    | não | não   |

2. Para uma imagem, o fornecedor documenta o formato (`AttachmentRoute.imageTypes`). OpenAI, ChatGPT,
   Anthropic, DeepSeek e endpoints OpenAI-compatible aceitam PNG, JPEG, WebP e GIF; Gemini aceita PNG, JPEG, WebP, HEIC e HEIF, e GIF em turnos de agente.
3. O modelo aceita o tipo: `imageInput`, `pdfInput` ou `textFileInput` em `ModelCapabilities`.
4. O arquivo cabe nos limites do fornecedor para uma requisição (`AttachmentRoute.limits`), contado junto
   com os arquivos antes dele. O fornecedor recusa a requisição inteira acima de um limite, então o arquivo
   fica de fora:

   | Provedor  | Limites                                                                                                                                                                                                         |
   | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Anthropic | Imagem: 7,5 MB e 8000 pixels por lado. PDFs: 600 páginas somadas, 100 em um modelo com janela de contexto abaixo de 1M de tokens, nenhum criptografado. Textos: a janela de contexto. Todos os arquivos: 75 MB. |
   | DeepSeek  | Imagem: 8192 pixels por lado, 4096 em uma mensagem com 15 ou mais imagens. Todos os arquivos: 31,4 MB.                                                                                                          |
   | OpenAI    | Imagem: 30 megapixels no `gpt-6-astra` e nos modelos GPT-5.6. PDFs e textos: 50 MB somados. Todos os arquivos: 375 MB.                                                                                          |
   | Gemini    | PDFs: 1000 páginas cada, 37,5 MB somados. Todos os arquivos: 67,5 MB.                                                                                                                                           |

   Os totais ficam abaixo do tamanho de requisição do fornecedor (128 MB, 48 MiB, 512 MB e 100 MB, com os
   arquivos em base64) para deixar espaço para a conversa. A OpenAI conta o limite de imagem como 30.000
   patches de 32 por 32 pixels. Modelos anteriores da OpenAI reduzem uma imagem maior, e para os posteriores
   a OpenAI não documenta o que acontece, então o arquivo é enviado. Nenhum limite é documentado para o
   backend do ChatGPT, e os de um endpoint OpenAI-compatible são dele próprio, então o MangoStudio não
   verifica nenhum ali.

As `ModelCapabilities` vêm do catálogo de modelos em memória, vazio depois de um restart. Um turno com
attachments carrega o catálogo antes de decidir. Se o catálogo ainda não tem o modelo, nada se sabe
sobre ele: o arquivo é enviado e o fornecedor decide.

DeepSeek e endpoints OpenAI-compatible também servem modelos só de texto, que falham em um turno com
imagem. Eles só a recebem para um modelo que comprovadamente a aceita (`AttachmentRoute.knownModelsOnly`):
os modelos Flash da DeepSeek, e modelos cujo endpoint informa isso na lista de modelos, como OpenRouter
(`architecture.input_modalities`) e Mistral (`capabilities.vision`). Qualquer outro modelo recebe a nota.

### Loop De Ferramentas

A primeira requisição do turno leva os arquivos. OpenAI e Gemini a continuam por cursor. Requisições a
Anthropic, DeepSeek, OpenAI-compatible e ChatGPT são reenviadas a cada passo de ferramenta a partir do
estado do próprio turno, com os arquivos incluídos e inalterados: o modelo continua a vê-los e um prefixo
em cache ainda coincide. Esse estado nunca é gravado no banco de dados. Quando um servidor não informa o
uso de tokens, a estimativa de contexto deixa de fora arquivos em base64.

### Notas De Fallback

Quando um arquivo não é enviado, uma nota no prompt do usuário diz qual e por quê:

```
[Attachment "report.pdf" (application/pdf, 1024 bytes) was not sent because MangoStudio does not send PDF attachments to this provider.]
```

Isso garante que o modelo saiba da existência do attachment mesmo quando não consegue processar seu conteúdo.

### Attachments Anteriores

Um arquivo é enviado com o turno em que foi anexado. OpenAI e Gemini o guardam do lado deles enquanto
o cursor existe (veja [Continuation](../architecture/continuation.md)). Quando o histórico salvo é
enviado no lugar, a qualquer provedor ou ao modelo que escreve um resumo de compactação, a mensagem
nomeia o arquivo:

```
[The user attached "report.pdf" (application/pdf, 1024 bytes) to this message. The file is not included here.]
```

Os bytes não são enviados de novo. Toda requisição seguinte os carregaria e cobraria, um provedor
escolhido no meio do chat receberia arquivos que o usuário deu a outro, e um arquivo que o fornecedor
recusa faria falhar todos os turnos seguintes. Para perguntar sobre um arquivo anterior, anexe-o de novo.

## Schema Do Banco De Dados

Tabela `chat_attachments`:

| Coluna         | Tipo            | Finalidade               |
| -------------- | --------------- | ------------------------ |
| `id`           | text (PK)       | ID do attachment         |
| `userId`       | text            | Dono                     |
| `chatId`       | text            | Chat pai                 |
| `messageId`    | text (nullable) | Mensagem vinculada       |
| `originalName` | text            | Nome original do arquivo |
| `path`         | text            | Path de storage          |
| `mimeType`     | text            | MIME detectado           |
| `sizeBytes`    | integer         | Tamanho do arquivo       |
| `kind`         | text            | `image` / `pdf` / `text` |
| `uploadedAt`   | text            | Timestamp ISO            |
| `createdAt`    | text            | Timestamp ISO            |

## Frontend

Attachments são renderizados no feed de chat via `MessageParts.tsx`. Imagens enviadas aparecem como thumbnails; outros arquivos aparecem como cards com ícone + nome do arquivo. O compositor recebe arquivos pelo botão Anexar (`AttachFilesButton.tsx`), ao colar e ao soltar, sempre por `useComposerAttachments`, e os mostra até o envio da mensagem. Os tipos aceitos e o limite de tamanho ficam em `apps/shared/src/chat/attachment-types.ts`, que a validação do hub também lê.

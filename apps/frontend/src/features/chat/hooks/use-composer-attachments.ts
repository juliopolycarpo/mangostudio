/**
 * What is on its way into the composer's pending list: files that are chosen,
 * pasted or dropped, and the resources the MCP menu attaches. The composer holds the send
 * while anything is, or the file would go out with the next message instead.
 *
 * Uploads are chat-scoped server-side, so this refuses before the request when
 * there is no chat yet — the same rule the MCP menu states in its own copy,
 * rather than a 404 the user has to interpret.
 */

import {
  CHAT_ATTACHMENT_MAX_SIZE_BYTES,
  CHAT_ATTACHMENT_MAX_SIZE_MB,
  type ChatAttachment,
} from '@mangostudio/shared/chat';
import { useCallback, useRef, useState } from 'react';

import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { resolveApiErrorMessage } from '@/lib/utils';
import { uploadChatAttachment } from '@/services/attachment-service';

export interface ComposerAttachmentUploads {
  /** The open chat's names currently in flight, so the composer can say what it is waiting on. */
  readonly uploading: readonly string[];
  /** The open chat's last failure; one from another chat waits there. */
  readonly error: string | null;
  readonly clearError: () => void;
  /**
   * Uploads every file and hands the finished attachments to the caller. An empty
   * file or one over the limit is not sent; `error` names it.
   */
  readonly upload: (files: readonly File[]) => void;
  /**
   * Counts `work` as in flight under `name` and hands over what it resolves to.
   * Rejects when `work` does; reporting that is the caller's.
   */
  readonly attach: (name: string, work: Promise<ChatAttachment[]>) => Promise<void>;
}

interface ChatUpload {
  readonly chatId: string | null;
  readonly name: string;
}

interface ChatNotice {
  readonly chatId: string | null;
  readonly message: string;
}

export function useComposerAttachments(
  chatId: string | null,
  onUploaded: (attachments: ChatAttachment[]) => void
): ComposerAttachmentUploads {
  const { t } = useI18n();
  const labels = t.chat.input;
  // Both name the chat they belong to: an upload outlives a chat switch.
  const [inFlight, setInFlight] = useState<readonly ChatUpload[]>([]);
  const [failure, setFailure] = useState<ChatNotice | null>(null);
  // Kept beside `failure`: a refusal shows at once, and must still be there when
  // an upload chosen with it fails later.
  const [refusal, setRefusal] = useState<ChatNotice | null>(null);
  // Read at call time so an upload started before a re-render still reports
  // into the current list rather than a captured one.
  const onUploadedRef = useRef(onUploaded);
  onUploadedRef.current = onUploaded;

  const attach = useCallback(
    async (name: string, work: Promise<ChatAttachment[]>) => {
      const entry: ChatUpload = { chatId, name };
      setInFlight((current) => [...current, entry]);
      try {
        onUploadedRef.current(await work);
      } finally {
        setInFlight((current) => current.filter((other) => other !== entry));
      }
    },
    [chatId]
  );

  const upload = useCallback(
    (chosen: readonly File[]) => {
      if (chosen.length === 0) return;
      setRefusal(null);
      if (!chatId) {
        setFailure({ chatId, message: labels.attachNeedsChat });
        return;
      }
      setFailure(null);
      const tooLarge = chosen.filter((file) => file.size > CHAT_ATTACHMENT_MAX_SIZE_BYTES);
      const empty = chosen.filter((file) => file.size === 0);
      const refusals = [
        ...(tooLarge.length > 0
          ? [
              formatMessage(labels.attachTooLarge, {
                name: joinNames(tooLarge),
                size: String(CHAT_ATTACHMENT_MAX_SIZE_MB),
              }),
            ]
          : []),
        ...(empty.length > 0
          ? [formatMessage(labels.attachEmpty, { name: joinNames(empty) })]
          : []),
      ];
      if (refusals.length > 0) setRefusal({ chatId, message: refusals.join(' ') });

      const files = chosen.filter((file) => !tooLarge.includes(file) && !empty.includes(file));
      const names = files.map((file) => file.name);

      void Promise.allSettled(
        // Attached one at a time rather than batched at the end: a large PDF
        // beside a small screenshot should not hold the screenshot's chip off
        // the row until both land.
        files.map((file) =>
          attach(
            file.name,
            uploadChatAttachment(chatId, file).then((attachment) => [attachment])
          )
        )
      ).then((results) => {
        const failed = names.filter((_, index) => results[index]?.status === 'rejected');
        // One message names one file; several name the count through the same
        // template, because listing five rejected filenames in a composer hint
        // is not something anyone reads.
        if (failed.length > 0) {
          const message = formatMessage(labels.attachFailed, { name: failed.join(', ') });
          // The hub's own words, once each: three files of a refused type share one reason.
          const reasons = new Set(
            results.flatMap((result) =>
              result.status === 'rejected' ? [resolveApiErrorMessage(result.reason, '')] : []
            )
          );
          setFailure({ chatId, message: [message, ...reasons].filter(Boolean).join(' ') });
        }
      });
    },
    [attach, chatId, labels]
  );

  const clearError = useCallback(() => {
    setFailure(null);
    setRefusal(null);
  }, []);
  const notices = [refusal, failure].flatMap((notice) =>
    notice?.chatId === chatId ? [notice.message] : []
  );
  return {
    uploading: inFlight.filter((entry) => entry.chatId === chatId).map((entry) => entry.name),
    error: notices.length > 0 ? notices.join(' ') : null,
    clearError,
    upload,
    attach,
  };
}

function joinNames(files: readonly File[]): string {
  return files.map((file) => file.name).join(', ');
}

/**
 * The files worth taking from a paste. A clipboard carrying formatted text
 * also carries an `text/html` item and, in some browsers, a rendered image of
 * the selection — pasting a copied paragraph must stay a paste, not an upload,
 * so only entries the platform typed as files count.
 */
export function filesFromClipboard(data: DataTransfer | null): File[] {
  if (!data) return [];
  const hasText = data.types.includes('text/plain');
  const files = Array.from(data.files);
  // Text alongside files is a rich-text paste; the text is the payload.
  return hasText && files.length > 0 && data.getData('text/plain').trim().length > 0 ? [] : files;
}

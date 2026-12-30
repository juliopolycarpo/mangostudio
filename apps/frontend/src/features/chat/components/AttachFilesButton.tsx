import { CHAT_ATTACHMENT_ACCEPT, CHAT_ATTACHMENT_MAX_SIZE_MB } from '@mangostudio/shared/chat';
import { Paperclip } from 'lucide-react';
import { useRef } from 'react';

import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';

/**
 * Opens the system's file chooser and hands over what was picked.
 *
 * Never disabled: like a drop, a file can be added while a reply runs, for the
 * next message. The chooser's filter is a hint; the hub decides what it stores.
 *
 * @example
 * <AttachFilesButton onFiles={uploads.upload} />
 */
export function AttachFilesButton({
  onFiles,
}: {
  readonly onFiles: (files: readonly File[]) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const hint = formatMessage(t.chat.input.attachFilesHint, {
    size: String(CHAT_ATTACHMENT_MAX_SIZE_MB),
  });
  return (
    <>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        aria-label={t.chat.input.attachFiles}
        title={hint}
        className="composer-chip composer-tool-chip"
      >
        <Paperclip size={ICON_SM} aria-hidden="true" className="shrink-0" />
        <span className="hidden sm:inline">{t.chat.input.attachFiles}</span>
      </button>
      {/* `hidden` keeps the native control out of the tab order and the
          accessibility tree; the button above is the control. */}
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        accept={CHAT_ATTACHMENT_ACCEPT}
        data-testid="composer-file-input"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          // Cleared, or picking the same file again would fire no change.
          event.target.value = '';
          onFiles(files);
        }}
      />
    </>
  );
}

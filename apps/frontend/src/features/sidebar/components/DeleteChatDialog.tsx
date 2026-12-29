import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useChatDeletionPreviewQuery } from '@/features/chat/queries';
import { useI18n } from '@/hooks/use-i18n';
import { usePlural } from '@/hooks/use-plural';

interface DeleteChatDialogProps {
  readonly chatId: string;
  readonly title: string;
  readonly isPending: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/**
 * Asks before a chat is deleted and says how many gallery images go with it.
 * Until the hub has answered, or when it cannot, the question still says that
 * images go too, only without the number.
 *
 * Usage: <DeleteChatDialog chatId={chat.id} title={chat.title} … />
 */
export function DeleteChatDialog({
  chatId,
  title,
  isPending,
  onConfirm,
  onCancel,
}: DeleteChatDialogProps) {
  const { t } = useI18n();
  const plural = usePlural();
  // Off once the delete is sent: the hub announces it, and a re-read would 404.
  const imageCount = useChatDeletionPreviewQuery(chatId, !isPending).data?.imageCount;

  let images: string | null = t.chat.deleteImagesAny;
  if (imageCount === 0) images = null;
  else if (imageCount !== undefined) {
    images = plural({ one: t.chat.deleteImagesOne, other: t.chat.deleteImagesOther }, imageCount);
  }

  return (
    <ConfirmDialog
      title={t.chat.deleteConfirmTitle}
      description={
        <>
          {t.chat.deleteConfirmDescription}{' '}
          {/* The number arrives after the dialog was read out, so it is announced on its own. */}
          <span aria-live="polite">{images}</span>
        </>
      }
      entityName={title}
      confirmLabel={t.chat.deleteTitle}
      cancelLabel={t.chat.deleteCancel}
      isPending={isPending}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

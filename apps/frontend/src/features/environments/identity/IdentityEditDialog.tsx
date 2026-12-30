/**
 * Rename one tool, pick its monogram, and choose what its avatar shows.
 *
 * Every field is an optional override, so an empty one means "use the default"
 * rather than "store an empty string" — which is why the live preview always
 * shows what the avatar will actually look like after saving, defaults and
 * images included.
 */

import { normalizeMonogram, TOOL_IMAGE_MAX_BYTES } from '@mangostudio/shared/tool-identity';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { ToolAvatar, type ToolImageDisplay } from '@/components/ui/ToolAvatar';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { buildToolIdentityPatch } from './dirty-patch';
import { deriveMonogram, isIdentityNameEditable, type ResolvedToolIdentity } from './resolve';
import { IMAGE_URL_PATTERN, ToolImageFields, type ToolImageMode } from './ToolImageFields';
import { useSaveToolIdentity } from './use-tool-identities';

/** Mirrors `ToolMonogramSchema`; the server is still the authority. */
const MONOGRAM_PATTERN = /^[^\s!-/:-@[-`{-~]{1,2}$/;

interface IdentityEditDialogProps {
  readonly identity: ResolvedToolIdentity;
  /** The product name, so the dialog can show what "empty" falls back to. */
  readonly defaultName: string;
  readonly onClose: () => void;
}

function initialMode(identity: ResolvedToolIdentity): ToolImageMode {
  return identity.storedImage?.source ?? 'monogram';
}

/**
 * A previewable address for a file that has not been uploaded yet, revoked when
 * the file is replaced or the dialog closes so the blob is not held for the
 * life of the page.
 */
function useFilePreviewUrl(file: File | null): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    // Absent in the test DOM, where there is nothing to preview anyway.
    if (!file || typeof URL.createObjectURL !== 'function') {
      setUrl(null);
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);

  return url;
}

export function IdentityEditDialog({ identity, defaultName, onClose }: IdentityEditDialogProps) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.identity;
  const save = useSaveToolIdentity();
  // Without a name field the draft name stays empty, which matches the absent
  // stored name `resolveToolIdentity` reports for such a subject: no name patch.
  const nameEditable = isIdentityNameEditable(identity.subjectKey);

  // Seeded from the stored overrides, never from the resolved values: a stored
  // monogram that happens to equal the derived one still has to come back as
  // stored, or the next rename would silently discard it.
  // Keep the opening baseline across realtime prop refreshes, just like the draft.
  const [opening] = useState(() => ({
    ...identity,
    storedImage: identity.storedImage ? { ...identity.storedImage } : null,
  }));
  const [name, setName] = useState(identity.storedName ?? '');
  const [monogram, setMonogram] = useState(identity.storedMonogram ?? '');
  const [imageMode, setImageMode] = useState<ToolImageMode>(() => initialMode(identity));
  const [file, setFile] = useState<File | null>(null);
  const [imageUrl, setImageUrl] = useState(identity.storedImage?.url ?? '');
  // Caching is the option that keeps the remote host out of the picture, so it
  // is what a new URL starts on.
  const [cacheImage, setCacheImage] = useState(identity.storedImage?.cached ?? true);

  const trimmedName = name.trim();
  const trimmedMonogram = monogram.trim();
  const trimmedUrl = imageUrl.trim();
  const monogramInvalid = trimmedMonogram.length > 0 && !MONOGRAM_PATTERN.test(trimmedMonogram);
  const urlInvalid = imageMode === 'url' && !IMAGE_URL_PATTERN.test(trimmedUrl);

  const hasStoredUpload = opening.storedImage?.source === 'upload';
  // Switching to upload without picking anything would ask the server to store
  // an image that does not exist.
  const fileMissing = imageMode === 'upload' && !file && !hasStoredUpload;
  // Checked here rather than left to the upload's rejection, because saving is
  // two requests: the rename lands first, and a file the server was always
  // going to refuse would leave that half applied for no reason. The server
  // still enforces the bound — this only keeps a known-bad file from starting.
  const fileTooLarge = imageMode === 'upload' && (file?.size ?? 0) > TOOL_IMAGE_MAX_BYTES;

  const previewName = trimmedName.length > 0 ? trimmedName : defaultName;
  const previewMonogram =
    trimmedMonogram.length > 0 && !monogramInvalid
      ? normalizeMonogram(trimmedMonogram)
      : deriveMonogram(previewName);
  const filePreviewUrl = useFilePreviewUrl(file);
  const previewImage = resolvePreviewImage(
    identity,
    imageMode,
    filePreviewUrl,
    trimmedUrl,
    urlInvalid
  );

  const blocked = monogramInvalid || urlInvalid || fileMissing || fileTooLarge;

  const handleSave = () => {
    if (blocked) return;
    save.mutate(
      {
        subjectKey: identity.subjectKey,
        ...buildToolIdentityPatch(opening, {
          name,
          monogram,
          imageMode,
          imageUrl,
          cacheImage,
        }),
        imageFile: imageMode === 'upload' ? file : null,
      },
      { onSuccess: onClose }
    );
  };

  return (
    <Dialog
      testId="identity-edit-dialog"
      onSubmit={handleSave}
      onClose={onClose}
      closeDisabled={save.isPending}
      title={formatMessage(nameEditable ? labels.dialogTitle : labels.customizeDialogTitle, {
        name: identity.name,
      })}
      truncateTitle
      description={labels.preview}
      leading={
        <ToolAvatar
          subjectKey={identity.subjectKey}
          monogram={previewMonogram}
          name={previewName}
          image={previewImage}
          size="lg"
        />
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={save.isPending}>
            {labels.cancel}
          </Button>
          <Button type="submit" variant="primary" disabled={blocked} loading={save.isPending}>
            {labels.save}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {nameEditable && (
          <Input
            id="tool-identity-name"
            label={labels.nameLabel}
            value={name}
            // The dialog exists to edit this field; opening it and landing
            // outside the form is the keyboard user's version of a dead end.
            // eslint-disable-next-line jsx-a11y/no-autofocus -- Focus the field this dialog edits.
            autoFocus
            maxLength={64}
            placeholder={formatMessage(labels.namePlaceholder, { name: defaultName })}
            onChange={(event) => setName(event.target.value)}
            hint={labels.nameHint}
          />
        )}

        <Input
          id="tool-identity-monogram"
          label={labels.monogramLabel}
          value={monogram}
          maxLength={2}
          placeholder={deriveMonogram(previewName)}
          error={monogramInvalid ? labels.monogramInvalid : undefined}
          onChange={(event) => setMonogram(event.target.value)}
          hint={labels.monogramHint}
        />

        <ToolImageFields
          mode={imageMode}
          onModeChange={setImageMode}
          file={file}
          onFileChange={setFile}
          hasStoredUpload={hasStoredUpload}
          fileTooLarge={fileTooLarge}
          url={imageUrl}
          onUrlChange={setImageUrl}
          cache={cacheImage}
          onCacheChange={setCacheImage}
          urlInvalid={urlInvalid && trimmedUrl.length > 0}
        />
      </div>

      {save.isError && <Callout tone="danger">{labels.saveFailed}</Callout>}
    </Dialog>
  );
}

/**
 * What the preview avatar should draw right now. A picked file is previewed
 * from its object URL — the only way to show the real image before it has been
 * uploaded — and anything unusable falls back to the monogram, exactly as the
 * saved avatar would.
 */
function resolvePreviewImage(
  identity: ResolvedToolIdentity,
  mode: ToolImageMode,
  filePreviewUrl: string | null,
  url: string,
  urlInvalid: boolean
): ToolImageDisplay | null {
  if (mode === 'monogram') return null;
  if (mode === 'url') return urlInvalid ? null : { src: url, remote: true };
  if (filePreviewUrl) return { src: filePreviewUrl, remote: false };
  return identity.storedImage?.source === 'upload' ? identity.image : null;
}

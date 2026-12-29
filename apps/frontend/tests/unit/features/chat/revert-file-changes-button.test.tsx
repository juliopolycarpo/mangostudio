/**
 * Something on the disk blocks a revert. The person has to find it, so the dialog
 * stays open, names it and offers the revert again.
 */

import { describe, expect, it } from 'bun:test';

import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { RevertConflictDetails } from '@mangostudio/shared/file-checkpoints';
import { en } from '@mangostudio/shared/i18n';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { RevertFileChangesButton } from '@/features/chat/components/RevertFileChangesButton';

import { render } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const labels = en.chat.fileCheckpoints;
const REVERT_PATH = '/api/chats/chat-1/checkpoints/message-1/revert';

describe('RevertFileChangesButton', () => {
  const scenario = installFetchScenario();

  function answerConflict(details?: RevertConflictDetails) {
    scenario.respondWithJson('POST', REVERT_PATH, {
      status: 409,
      body: { error: 'English for the log', code: ERROR_CODES.CONFLICT, details },
    });
  }

  async function confirmRevert() {
    const user = userEvent.setup();
    render(<RevertFileChangesButton chatId="chat-1" messageId="message-1" />);
    await user.click(screen.getByRole('button', { name: labels.revert }));
    await user.click(screen.getByRole('button', { name: labels.confirmAction }));
    return user;
  }

  it.each(['in-the-way', 'changed', 'no-copy', 'runtime-too-old'] as const)(
    'names the path and the way out when the reason is %s',
    async (reason) => {
      const { title, hint } = labels.conflicts[reason];
      answerConflict({ path: '/home/me/project/notes', reason });
      await confirmRevert();

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(title);
      expect(alert).toHaveTextContent('/home/me/project/notes');
      expect(alert).toHaveTextContent(hint);
    }
  );

  it('reverts from the same dialog once the file has moved', async () => {
    answerConflict({ path: '/home/me/project/notes', reason: 'in-the-way' });
    const user = await confirmRevert();
    await screen.findByRole('alert');

    scenario.respondWithJson('POST', REVERT_PATH, {
      body: { revertedFiles: 2, uncheckpointedSources: [] },
    });
    await user.click(screen.getByRole('button', { name: labels.confirmAction }));

    expect(await screen.findByText(labels.revertedOther.replace('{count}', '2'))).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('forgets the conflict when the dialog is cancelled', async () => {
    answerConflict({ path: '/home/me/project/notes', reason: 'in-the-way' });
    const user = await confirmRevert();
    await screen.findByRole('alert');

    await user.click(screen.getByRole('button', { name: labels.cancel }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: labels.revert }));

    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('closes with a toast when the conflict names no path, as after an update with this page open', async () => {
    answerConflict();
    await confirmRevert();

    expect(await screen.findByText(labels.failed)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('names the files a tool may have changed and says when there is nothing to restore', async () => {
    const user = userEvent.setup();
    scenario.respondWithJson('POST', REVERT_PATH, {
      body: {
        revertedFiles: 0,
        uncheckpointedSources: ['file'],
        unrecordedPaths: ['/home/me/project/a.txt'],
      },
    });
    render(
      <RevertFileChangesButton
        chatId="chat-1"
        messageId="message-1"
        uncheckpointedSources={['file']}
        unrecordedPaths={['/home/me/project/a.txt']}
        nothingRecorded
      />
    );
    await user.click(screen.getByRole('button', { name: labels.revert }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(labels.confirmBodyNothingRecorded);
    expect(dialog).not.toHaveTextContent(labels.confirmBody);
    expect(dialog).toHaveTextContent(labels.unrecordedFileNote);
    expect(dialog).toHaveTextContent('/home/me/project/a.txt');

    await user.click(screen.getByRole('button', { name: labels.confirmAction }));

    expect(await screen.findByText(labels.revertedWithUnrecorded, { exact: false })).toBeTruthy();
  });
});

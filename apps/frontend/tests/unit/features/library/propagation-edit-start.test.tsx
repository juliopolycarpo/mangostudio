/**
 * "Edit before adopting": the box starts from a version the person picks, and
 * no pick replaces typed text without asking.
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { LibraryResourceContent } from '@mangostudio/shared/library';
import userEvent from '@testing-library/user-event';

import { PropagationWizard } from '../../../../src/features/library/components/PropagationWizard';
import { formatMessage } from '../../../../src/lib/i18n-format';
import { act, screen, waitFor } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { destination, location, preview, previewEntry, sourceGroup } from './fixtures';

const scenario = installFetchScenario();
const labels = en.library.conflict.edit;

const divergent = preview([
  previewEntry({
    resourceKey: 'command:review',
    ref: { kind: 'command', slug: 'review' },
    sourceGroups: [
      sourceGroup({
        contentHash: 'aaaaaaaa',
        placements: [{ environmentId: 'local', locationId: 'claude-commands' }],
        contentLocationId: 'claude-commands',
      }),
      sourceGroup({
        contentHash: 'bbbbbbbb',
        placements: [{ environmentId: 'local', locationId: 'cursor-commands' }],
        contentLocationId: 'cursor-commands',
      }),
    ],
    destinations: [destination({ locationId: 'claude-commands' })],
  }),
]);

const contentPath = (locationId: string) =>
  `/api/library/resources/command%3Areview/content?location=${locationId}`;

function copy(locationId: string, content: string, truncated = false): LibraryResourceContent {
  return {
    key: 'command:review',
    locationId: locationId as LibraryResourceContent['locationId'],
    content,
    truncated,
    sizeBytes: content.length,
  };
}

async function openEdit() {
  const user = userEvent.setup();
  await renderWithRouter(
    <PropagationWizard
      resourceKeys={['command:review']}
      locationIds={['claude-commands']}
      onClose={() => undefined}
    />
  );
  await user.click(await screen.findByTestId('edit-then-adopt'));
  return user;
}

async function pick(user: ReturnType<typeof userEvent.setup>, hash: string) {
  await user.click(screen.getByRole('combobox', { name: labels.startFrom }));
  await user.click(await screen.findByRole('option', { name: new RegExp(`^${hash}`) }));
}

const box = () => screen.getByRole('textbox', { name: labels.placeholder });
const replaceButton = () => screen.queryByRole('button', { name: labels.replace });

describe('editing before adopting', () => {
  beforeEach(() => {
    scenario
      .respondWithJson('GET', '/api/environments', { body: [] })
      .respondWithJson('GET', '/api/library/locations', { body: [location()] })
      .respondWithJson('POST', '/api/library/propagate/preview', { body: divergent })
      .respondWithJson('GET', contentPath('claude-commands'), {
        body: copy('claude-commands', 'text from claude'),
      })
      .respondWithJson('GET', contentPath('cursor-commands'), {
        body: copy('cursor-commands', 'text from cursor'),
      });
  });

  it('starts the box from the picked version, and from another while untouched', async () => {
    const user = await openEdit();
    expect(box()).toHaveValue('');

    await pick(user, 'aaaaaa');
    await waitFor(() => expect(box()).toHaveValue('text from claude'));
    expect(screen.getByTestId('continue-button')).toBeEnabled();

    await pick(user, 'bbbbbb');
    await waitFor(() => expect(box()).toHaveValue('text from cursor'));
    expect(replaceButton()).not.toBeInTheDocument();

    // A file can change between two picks, so each pick reads it again.
    scenario.respondWithJson('GET', contentPath('claude-commands'), {
      body: copy('claude-commands', 'claude, edited on disk'),
    });
    await pick(user, 'aaaaaa');
    await waitFor(() => expect(box()).toHaveValue('claude, edited on disk'));
  });

  it('asks before a pick replaces typed text', async () => {
    const user = await openEdit();
    await pick(user, 'aaaaaa');
    await waitFor(() => expect(box()).toHaveValue('text from claude'));
    await user.type(box(), ', merged');

    await pick(user, 'bbbbbb');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      formatMessage(labels.replaceTitle, { version: 'bbbbbb' })
    );
    expect(box()).toHaveValue('text from claude, merged');
    await user.click(screen.getByRole('button', { name: labels.keep }));
    expect(replaceButton()).not.toBeInTheDocument();
    expect(box()).toHaveValue('text from claude, merged');
    expect(box()).toHaveFocus();

    // Picking it again asks again, and accepting replaces the text.
    await pick(user, 'bbbbbb');
    await user.click(await screen.findByRole('button', { name: labels.replace }));
    expect(box()).toHaveValue('text from cursor');
    expect(box()).toHaveFocus();
  });

  it('keeps what was typed while the version was still loading', async () => {
    const answer = scenario.fetchMock.getMockImplementation();
    const gate = Promise.withResolvers<void>();
    scenario.fetchMock.mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input as string | URL);
      if (url.includes('/content?')) await gate.promise;
      return answer?.(input, init) as Promise<Response>;
    });
    const user = await openEdit();

    await pick(user, 'aaaaaa');
    expect(screen.getByText(labels.loading)).toBeInTheDocument();
    await user.type(box(), 'typed meanwhile');
    await act(async () => {
      gate.resolve();
      await gate.promise;
    });

    expect(await screen.findByRole('button', { name: labels.replace })).toBeInTheDocument();
    expect(box()).toHaveValue('typed meanwhile');
  });

  it.each([
    ['is cut off by the size limit', copy('claude-commands', 'head', true), labels.tooLarge],
    ['is not UTF-8 text', copy('claude-commands', 'caf\uFFFD'), labels.notText],
  ])('does not load a version that %s', async (_what, body, message) => {
    scenario.respondWithJson('GET', contentPath('claude-commands'), { body });
    const user = await openEdit();

    await pick(user, 'aaaaaa');

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(box()).toHaveValue('');
  });

  it('says a version could not be read and offers to try again', async () => {
    scenario.respondWithJson('GET', contentPath('claude-commands'), {
      status: 404,
      body: { error: 'gone', code: 'NOT_FOUND' },
    });
    const user = await openEdit();

    await pick(user, 'aaaaaa');
    expect(await screen.findByText(labels.loadError)).toBeInTheDocument();

    scenario.respondWithJson('GET', contentPath('claude-commands'), {
      body: copy('claude-commands', 'back again'),
    });
    await user.click(screen.getByRole('button', { name: labels.retry }));
    await waitFor(() => expect(box()).toHaveValue('back again'));
  });
});

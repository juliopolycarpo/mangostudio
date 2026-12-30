/** Which of its states a machine-scoped tab shows, and in what order it decides. */

import { describe, expect, it, jest } from 'bun:test';

import type { Environment } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';

import { ScopedEnvironmentPage } from '../../../../src/features/environments/components/ScopedEnvironmentPage';
import type { EnvironmentScope } from '../../../../src/features/environments/use-environment-scope';
import { screen } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';

const REMOTE: Environment = {
  id: 'remote-dev',
  name: 'Remote dev',
  transportKind: 'stdio',
  config: {},
  enabled: true,
  allowInstalls: false,
  virtual: false,
  createdAt: 1,
  updatedAt: 1,
  status: { state: 'connected' },
};

const CONNECTED: EnvironmentScope = {
  environmentId: REMOTE.id,
  environment: REMOTE,
  environments: [REMOTE],
  hasChoice: false,
  isConnected: true,
  permitsProbing: true,
  permitsLibrary: true,
  select: () => undefined,
};

function renderPage(
  scope: Partial<EnvironmentScope>,
  props: Partial<ComponentProps<typeof ScopedEnvironmentPage>> = {}
) {
  return renderWithRouter(
    <ScopedEnvironmentPage
      header={<p>header</p>}
      loading={false}
      failed={false}
      onRetry={() => undefined}
      {...props}
      scope={{ ...CONNECTED, ...scope }}
    >
      <p>content</p>
    </ScopedEnvironmentPage>
  );
}

describe('ScopedEnvironmentPage', () => {
  it('shows the content under the header once there is something to show', async () => {
    await renderPage({});
    expect(screen.getByText('header')).toBeInTheDocument();
    expect(screen.getByText('content')).toBeInTheDocument();
  });

  it('puts missing consent before a load that will never finish', async () => {
    await renderPage({ permitsProbing: false }, { loading: true });
    expect(screen.getByTestId('environment-scope-notice')).toHaveAttribute(
      'data-reason',
      'not-permitted'
    );
    expect(screen.queryByTestId('environments-loading')).toBeNull();
    expect(screen.getByText('header')).toBeInTheDocument();
  });

  it('names a machine that is away instead of offering a retry', async () => {
    await renderPage({ isConnected: false }, { failed: true });
    expect(screen.getByTestId('environment-scope-notice')).toHaveAttribute(
      'data-reason',
      'disconnected'
    );
    expect(screen.queryByTestId('environments-error')).toBeNull();
  });

  it('offers a retry when a connected machine failed to answer', async () => {
    const onRetry = jest.fn();
    await renderPage({}, { failed: true, onRetry });
    await userEvent.click(screen.getByRole('button', { name: en.environments.actions.retry }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('content')).toBeNull();
  });
});

import { afterEach, describe, expect, it } from 'bun:test';

import { useWizardEnvironments } from '../../../../src/features/library/hooks/use-wizard-environments';
import { act, renderHook, waitFor } from '../../../support/harness/render';
import { createFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = createFetchScenario();

afterEach(() => {
  scenario.restore();
});

const MACHINES = [
  { id: 'local', name: 'This machine', enabled: true },
  { id: 'wsl-ubuntu', name: 'Ubuntu', enabled: true },
  { id: 'retired', name: 'Retired box', enabled: false },
];

describe('useWizardEnvironments', () => {
  it('puts the opening machine first and leaves disabled ones out', async () => {
    scenario.respondWithJson('GET', '/api/environments', { body: MACHINES }).install();
    const { result } = renderHook(() => useWizardEnvironments('wsl-ubuntu'));

    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.environmentIds).toEqual(['wsl-ubuntu', 'local']);
    expect(result.current.environmentName('retired')).toBe('Retired box');
    expect(result.current.environmentName('unknown-id')).toBe('unknown-id');
  });

  it('reports a failed load, then stays ready when a later refresh fails', async () => {
    const failure = { status: 500, body: { error: 'injected failure', code: 'INTERNAL' } };
    scenario.respondWithJson('GET', '/api/environments', failure).install();
    const { result } = renderHook(() => useWizardEnvironments());
    await waitFor(() => expect(result.current.status).toBe('error'));

    scenario.respondWithJson('GET', '/api/environments', { body: MACHINES });
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.status).toBe('ready'));

    scenario.respondWithJson('GET', '/api/environments', failure);
    const callsBefore = scenario.fetchMock.mock.calls.length;
    act(() => result.current.refetch());
    await waitFor(() => expect(scenario.fetchMock.mock.calls.length).toBe(callsBefore + 1));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.environmentIds).toEqual(['local', 'wsl-ubuntu']);
  });
});

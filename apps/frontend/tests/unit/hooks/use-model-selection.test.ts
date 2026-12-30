import { beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type { Connector } from '@mangostudio/shared/connectors';

import { act, renderHook } from '../../support/harness/render';

const mockUpdateConnectorModels = jest.fn();

void mock.module('../../../src/features/settings/connectors/api', () => ({
  updateConnectorModels: (...args: unknown[]): Promise<void> =>
    mockUpdateConnectorModels(...args) as Promise<void>,
}));

// Static imports are evaluated before any statement above runs, so the hook
// has to come in afterwards or it binds the real connectors api.
const { useModelSelection } =
  await import('../../../src/features/settings/connectors/hooks/use-model-selection');

/** The connector list the hook reads, standing in for `useConnectors`. */
function renderSelection(
  listed: Connector[],
  reloadConnectors: () => Promise<Connector[]> = () => Promise.resolve(listed),
  reloadModelCatalog: () => Promise<void> = () => Promise.resolve(),
  onToggleError: (err: unknown) => void = jest.fn()
) {
  const recordModelSwitch = jest.fn((id: string, modelId: string, enabled: boolean) => {
    for (const connector of list) {
      if (connector.id !== id) continue;
      connector.enabledModels = enabled
        ? [...connector.enabledModels, modelId]
        : connector.enabledModels.filter((model) => model !== modelId);
    }
  });
  let list = listed;
  const hook = renderHook(() =>
    useModelSelection(
      { connectors: list, reload: reloadConnectors, recordModelSwitch },
      reloadModelCatalog,
      onToggleError
    )
  );
  /** The list as another tab left it, read again. */
  const listChanged = (next: Connector[]) => {
    list = next;
    hook.rerender();
  };
  return { ...hook, listChanged };
}

function makeConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    id: 'c1',
    name: 'OpenAI',
    provider: 'openai',
    configured: true,
    source: 'bun-secrets',
    maskedSuffix: null,
    updatedAt: 0,
    lastValidatedAt: null,
    lastValidationError: null,
    enabledModels: [],
    userId: null,
    baseUrl: null,
    organizationId: null,
    projectId: null,
    ...overrides,
  };
}

describe('useModelSelection', () => {
  beforeEach(() => {
    mockUpdateConnectorModels.mockReset();
    mockUpdateConnectorModels.mockResolvedValue(undefined);
  });

  it('starts with no selected connector and empty search query', () => {
    const { result } = renderSelection([makeConnector()]);

    expect(result.current.selectedConnector).toBeNull();
    expect(result.current.modelSearchQuery).toBe('');
  });

  it('opens and closes the dialog of a listed connector', () => {
    const connector = makeConnector({ name: 'Test' });
    const { result } = renderSelection([connector]);

    act(() => result.current.openModals(connector));
    expect(result.current.selectedConnector).toEqual(connector);

    act(() => result.current.closeModal());
    expect(result.current.selectedConnector).toBeNull();
  });

  it('shows the list as it is now, not as it was when the dialog opened', () => {
    const connector = makeConnector({ enabledModels: ['m1'] });
    const { result, listChanged } = renderSelection([connector]);
    act(() => result.current.openModals(connector));

    act(() => listChanged([{ ...connector, enabledModels: ['m2'] }]));

    expect(result.current.selectedConnector?.enabledModels).toEqual(['m2']);
  });

  it('saves only the model switched, and reads the lists again', async () => {
    const connector = makeConnector({ enabledModels: ['m1', 'm2'] });
    const reloadConnectors = jest.fn().mockResolvedValue([]);
    const reloadModelCatalog = jest.fn().mockResolvedValue(undefined);
    const onToggleError = jest.fn();
    const { result } = renderSelection(
      [connector],
      reloadConnectors,
      reloadModelCatalog,
      onToggleError
    );
    act(() => result.current.openModals(connector));

    await act(() => result.current.handleToggleModel('m1', false));

    expect(mockUpdateConnectorModels).toHaveBeenCalledWith('c1', { modelId: 'm1', enabled: false });
    expect(result.current.selectedConnector?.enabledModels).toEqual(['m2']);
    expect(reloadConnectors).toHaveBeenCalled();
    expect(reloadModelCatalog).toHaveBeenCalled();
    expect(onToggleError).not.toHaveBeenCalled();
  });

  it('does nothing when toggling without a selected connector', async () => {
    const { result } = renderSelection([makeConnector()]);

    await act(() => result.current.handleToggleModel('m1', true));

    expect(mockUpdateConnectorModels).not.toHaveBeenCalled();
  });

  it('keeps the switch applied when the write persisted but a reload failed', async () => {
    const connector = makeConnector();
    const failure = new Error('catalog refresh failed');
    const onToggleError = jest.fn();
    const { result } = renderSelection(
      [connector],
      () => Promise.resolve([connector]),
      () => Promise.reject(failure),
      onToggleError
    );
    act(() => result.current.openModals(connector));

    await act(() => result.current.handleToggleModel('m1', true));

    expect(result.current.selectedConnector?.enabledModels).toEqual(['m1']);
    expect(onToggleError).toHaveBeenCalledWith(failure);
  });

  it('reverts only the failed switch while a later one stays', async () => {
    const connector = makeConnector();
    const onToggleError = jest.fn();
    let rejectA!: (reason?: unknown) => void;
    mockUpdateConnectorModels.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (rejectA = reject))
    );
    const reloadModelCatalog = jest.fn().mockResolvedValue(undefined);
    const { result } = renderSelection(
      [connector],
      () => Promise.resolve([connector]),
      reloadModelCatalog,
      onToggleError
    );
    act(() => result.current.openModals(connector));

    let toggleA!: Promise<void>;
    act(() => {
      toggleA = result.current.handleToggleModel('mA', true);
    });
    await act(() => result.current.handleToggleModel('mB', true));
    expect(result.current.selectedConnector?.enabledModels).toEqual(['mB', 'mA']);

    const failure = new Error('toggle A failed');
    await act(async () => {
      rejectA(failure);
      await toggleA;
    });

    expect(result.current.selectedConnector?.enabledModels).toEqual(['mB']);
    expect(onToggleError).toHaveBeenCalledTimes(1);
    expect(onToggleError).toHaveBeenCalledWith(failure);
    expect(reloadModelCatalog).toHaveBeenCalledTimes(1);
  });
});

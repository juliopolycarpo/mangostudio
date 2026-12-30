import { describe, expect, it } from 'bun:test';

import { probeOperationLabels } from '../../../src/features/settings/observability/utils';

describe('probeOperationLabels', () => {
  it('names every operation the API reports', () => {
    expect(
      probeOperationLabels({ healthcheck: 'Healthcheck', modelList: 'Model listing' })
    ).toEqual({ healthcheck: 'Healthcheck', 'model-list': 'Model listing' });
  });
});

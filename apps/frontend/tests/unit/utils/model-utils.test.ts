import { describe, expect, it } from 'bun:test';

import type { ModelCatalogResponse } from '@mangostudio/shared/catalog';

import { EMPTY_MODEL_CATALOG, getModelSelectorPlaceholder } from '@/utils/model-utils';

const labels = {
  loading: 'Loading models…',
  unavailable: 'Models unavailable',
  noModelsAvailable: 'No models available',
};

describe('getModelSelectorPlaceholder', () => {
  it('returns loading message when status is loading', () => {
    const catalog: ModelCatalogResponse = { ...EMPTY_MODEL_CATALOG, status: 'loading' };
    expect(getModelSelectorPlaceholder(catalog, labels)).toBe('Loading models…');
  });

  it('returns error message when status is error', () => {
    const catalog: ModelCatalogResponse = { ...EMPTY_MODEL_CATALOG, status: 'error' };
    expect(getModelSelectorPlaceholder(catalog, labels)).toBe('Models unavailable');
  });

  it('returns no models message when status is idle', () => {
    const catalog: ModelCatalogResponse = { ...EMPTY_MODEL_CATALOG, status: 'idle' };
    expect(getModelSelectorPlaceholder(catalog, labels)).toBe('No models available');
  });

  it('returns no models message when status is ready', () => {
    const catalog: ModelCatalogResponse = {
      ...EMPTY_MODEL_CATALOG,
      status: 'ready',
      configured: true,
    };
    expect(getModelSelectorPlaceholder(catalog, labels)).toBe('No models available');
  });
});

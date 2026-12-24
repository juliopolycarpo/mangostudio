/**
 * The shared model-picker option list.
 *
 * Three settings fields build the same list; what is pinned here is the order
 * — fallback first, then a selected model the catalog no longer carries, then
 * the live ones — so a retired model stays visible in its own field instead of
 * disappearing from it.
 */

import { describe, expect, it } from 'bun:test';

import { modelSelectOptions } from '../../../src/lib/model-select-options';

const FALLBACK = { value: 'current_model', label: 'Use the current model' };
const GPT_5 = { modelId: 'gpt-5', displayName: 'GPT-5' };
const GPT_5_ROW = { value: 'gpt-5', label: 'GPT-5' };

describe('modelSelectOptions', () => {
  it('puts the fallback first and maps each model to a row', () => {
    expect(modelSelectOptions(FALLBACK, 'gpt-5', [GPT_5])).toEqual([FALLBACK, GPT_5_ROW]);
  });

  it('adds a selected model the list no longer carries in front of the live ones', () => {
    expect(modelSelectOptions(FALLBACK, 'retired', [GPT_5])).toEqual([
      FALLBACK,
      { value: 'retired', label: 'retired' },
      GPT_5_ROW,
    ]);
  });

  it.each(['current_model', ''])('adds no row when the fallback %p is selected', (value) => {
    const fallback = { ...FALLBACK, value };
    expect(modelSelectOptions(fallback, value, [GPT_5])).toEqual([fallback, GPT_5_ROW]);
  });

  it('is just the fallback when no model is offered', () => {
    expect(modelSelectOptions(FALLBACK, 'current_model', [])).toEqual([FALLBACK]);
  });
});

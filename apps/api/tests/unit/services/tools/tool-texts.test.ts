/**
 * The Tools page falls back to the hub's English for a tool it has no text for, so a missing text
 * shows up only in another language. Only the registry says which tools there are.
 */

import { describe, expect, it } from 'bun:test';

// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- Compares the dictionaries with the registry; nothing here is shown to a user.
import { en, ptBR } from '@mangostudio/shared/i18n';

import { registerTools } from '../../../../src/services/tools/register-tools';
import { getAllTools } from '../../../../src/services/tools/registry';
import { expectedToolNames } from '../../../support/registration-expectations';
import { useIsolatedToolRegistry } from '../../../support/setup/tool-registry-baseline';

describe.each([
  ['en', en.settings.tools],
  ['pt-BR', ptBR.settings.tools],
])('tool texts in %s', (_locale, texts) => {
  useIsolatedToolRegistry(registerTools);

  it('cover the registered tools and no other', () => {
    expect(Object.keys(texts.builtin).sort()).toEqual(expectedToolNames());
  });

  it('cover the parameters of the registered tools and no other', () => {
    const ownTexts = Object.entries(texts.parametersOf).flatMap(([tool, parameters]) =>
      Object.keys(parameters).map((name) => `${tool}.${name}`)
    );
    const read = getAllTools().flatMap(({ definition, settings }) =>
      settings.parameterDescriptors.map(({ name }) => {
        const own = `${definition.name}.${name}`;
        return ownTexts.includes(own) ? own : name;
      })
    );

    expect([...Object.keys(texts.parameters), ...ownTexts].sort()).toEqual(
      [...new Set(read)].sort()
    );
  });
});

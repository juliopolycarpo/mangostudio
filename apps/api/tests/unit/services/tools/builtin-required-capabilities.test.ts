import { describe, expect, it } from 'bun:test';

import { getTool } from '../../../../src/services/tools';
import type { RegisteredTool } from '../../../../src/services/tools/types';
import { expectedToolNames } from '../../../support/registration-expectations';

/**
 * The runtime consent every builtin asks for. A machine that denies one of these
 * is never offered the tool, so a wrong entry here is a consent bypass. An empty
 * list is a hub-only tool.
 */
const BUILTIN_REQUIRED_CAPABILITIES: Readonly<
  Record<string, NonNullable<RegisteredTool['settings']['requiredCapabilities']>>
> = {
  apply_patch: ['fsWrite'],
  ask_user_question: [],
  bash: ['shell'],
  create_file: ['fsWrite'],
  delegate_to_agent: [],
  delete_file: ['fsWrite'],
  edit_file: ['fsWrite'],
  generate_image: [],
  get_current_datetime: [],
  glob: ['fsRead'],
  grep: ['fsRead'],
  list_directory: ['fsRead'],
  move_file: ['fsWrite'],
  powershell: ['shell'],
  read_file: ['fsRead'],
  replace_range: ['fsWrite'],
  skill: [],
  todo_read: [],
  todo_write: [],
  write_file: ['fsWrite'],
  zsh: ['shell'],
};

describe('builtin required capabilities', () => {
  it('lists every registered builtin', () => {
    expect(Object.keys(BUILTIN_REQUIRED_CAPABILITIES).sort()).toEqual(expectedToolNames());
  });

  for (const [name, expected] of Object.entries(BUILTIN_REQUIRED_CAPABILITIES)) {
    it(`${name} requires [${expected.join(', ')}]`, () => {
      const tool = getTool(name);
      expect(tool, `builtin "${name}" is not registered`).toBeDefined();
      expect(tool?.settings.requiredCapabilities ?? []).toEqual(expected);
    });
  }
});

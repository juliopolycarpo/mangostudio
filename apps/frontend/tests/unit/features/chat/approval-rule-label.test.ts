import { describe, expect, it } from 'bun:test';

import { readableRuleLabel } from '../../../../src/features/chat/lib/approval-rule-label';

const RULE = 'acceptWithExecpolicyAmendment';
const PREFIX = 'Allow, and always allow commands starting with ';

describe('readableRuleLabel', () => {
  it.each([
    [['npm', 'publish'], 'npm publish'],
    // Word boundaries stay visible: one argument must not read as two.
    [['rm -rf', 'x'], "'rm -rf' x"],
    [['echo', "it's", ''], "echo 'it'\\''s' ''"],
    [['sh', '-c', 'a ["b"]'], `sh -c 'a ["b"]'`],
  ])('writes %j as a command', (words, command) => {
    expect(readableRuleLabel(RULE, PREFIX + JSON.stringify(words))).toBe(PREFIX + command);
  });

  it.each([
    ['another option', 'acceptForSession', `${PREFIX}["npm"]`],
    ['a label with no prefix list', RULE, 'Allow, and always allow commands like this'],
    ['a cut label', RULE, `${PREFIX}["npm","publ`],
    ['a word with a line break', RULE, PREFIX + JSON.stringify(['a\nb'])],
  ])('leaves %s as the agent wrote it', (_name, optionId, label) => {
    expect(readableRuleLabel(optionId, label)).toBe(label);
  });
});

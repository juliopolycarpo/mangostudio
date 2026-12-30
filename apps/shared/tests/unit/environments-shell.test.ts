import { describe, expect, it } from 'bun:test';

import { powerShellQuote, powerShellUnquote } from '../../src/environments/shell';

describe('powerShellQuote', () => {
  // Checked against the parsers of Windows PowerShell 5.1 and PowerShell 7.7.
  it.each([
    ['C:\\plain path', "'C:\\plain path'"],
    ["O'Brien", "'O''Brien'"],
    ['a\u2018b\u2019c', "'a\u2018\u2018b\u2019\u2019c'"],
    ['a\u201Ab\u201Bc', "'a\u201A\u201Ab\u201B\u201Bc'"],
    // The prime and the full-width apostrophe are ordinary characters to PowerShell.
    ['5\u2032\uFF07', "'5\u2032\uFF07'"],
    ['', "''"],
  ])('writes %j as %j and reads it back', (value, literal) => {
    expect(powerShellQuote(value)).toBe(literal);
    expect(powerShellUnquote(literal)).toBe(value);
  });
});

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { parseTomlDocument, TomlParseError } from '../../../src/lib/toml';
import { editTomlFile, editTomlSource, type TomlEdit } from '../../../src/lib/toml-edit';

const EXAMPLE_CONFIG = resolve(import.meta.dir, '../../../../../.mango/config.toml.example');

const setSecret: TomlEdit = { section: 'auth', key: 'secret', value: 'new' };
const removeSecret: TomlEdit = { ...setSecret, value: undefined };

interface TextEditCase {
  readonly name: string;
  readonly source: string;
  readonly edit: TomlEdit;
  readonly expected: string;
}

const TEXT_EDITS: readonly TextEditCase[] = [
  {
    name: 'replaces a value and keeps the comment behind it',
    source: '# top\n[auth]\n  secret   =  "old"   # why\nurl = ""\n',
    edit: setSecret,
    expected: '# top\n[auth]\n  secret   =  "new"   # why\nurl = ""\n',
  },
  {
    name: 'tells a # in the old value from the comment',
    source: '[auth]\nsecret = "a#b\\"#c" # why #2\n',
    edit: setSecret,
    expected: '[auth]\nsecret = "new" # why #2\n',
  },
  {
    name: 'writes a value with quotes, a # and a line break',
    source: '[auth]\nsecret = "old" # why\n',
    edit: { ...setSecret, value: 'a"b#c\nd\\' },
    expected: '[auth]\nsecret = "a\\"b#c\\nd\\\\" # why\n',
  },
  {
    name: 'finds quoted keys and headers',
    source: '[ "auth" ] # table\n"secret" = \'old\'\n',
    edit: setSecret,
    expected: '[ "auth" ] # table\n"secret" = "new"\n',
  },
  {
    name: 'quotes a new key that needs it',
    source: '[auth]\n# note\n',
    edit: { section: 'auth', key: 'my "key" #1', value: true },
    expected: '[auth]\n"my \\"key\\" #1" = true\n# note\n',
  },
  {
    name: 'replaces a dotted key',
    source: '# top\nauth.secret = "old" # why\n',
    edit: setSecret,
    expected: '# top\nauth.secret = "new" # why\n',
  },
  {
    name: 'adds beside dotted keys',
    source: 'auth.url = "u" # why\n\n[server]\nport = 1\n',
    edit: setSecret,
    expected: 'auth.url = "u" # why\nauth.secret = "new"\n\n[server]\nport = 1\n',
  },
  {
    name: 'removes the only dotted key of a section',
    source: '# top\nauth.secret = "old"\n',
    edit: removeSecret,
    expected: '# top\n',
  },
  {
    name: 'skips a header and a key that are text in a multi-line string',
    source: 'note = """\n[auth]\nsecret = "no"\n"""\n[auth]\nsecret = "old"\n',
    edit: setSecret,
    expected: 'note = """\n[auth]\nsecret = "no"\n"""\n[auth]\nsecret = "new"\n',
  },
  {
    name: 'replaces a multi-line string',
    source: "[auth]\nsecret = '''\na # b\n''' # why\nurl = \"\"\n",
    edit: setSecret,
    expected: '[auth]\nsecret = "new" # why\nurl = ""\n',
  },
  {
    name: 'adds behind an array across lines',
    source: '[auth]\nhosts = [\n  "a", # first ]\n  "b",\n] # end\n\n# next\n[server]\n',
    edit: setSecret,
    expected:
      '[auth]\nhosts = [\n  "a", # first ]\n  "b",\n] # end\nsecret = "new"\n\n# next\n[server]\n',
  },
  {
    name: 'removes an array across lines',
    source: '[auth]\nsecret = [\n  "a", # first\n] # end\n# kept\n',
    edit: removeSecret,
    expected: '[auth]\n# kept\n',
  },
  {
    name: 'adds a section to a file without a final newline',
    source: '# top\n[server]\nport = 1 # p',
    edit: setSecret,
    expected: '# top\n[server]\nport = 1 # p\n\n[auth]\nsecret = "new"\n',
  },
  {
    name: 'adds a key to a last line without a final newline',
    source: '[auth] # table',
    edit: setSecret,
    expected: '[auth] # table\nsecret = "new"\n',
  },
  {
    name: 'replaces a last line without a final newline',
    source: '[auth]\nsecret = "old" # why',
    edit: setSecret,
    expected: '[auth]\nsecret = "new" # why',
  },
  {
    name: 'keeps CRLF when it replaces',
    source: '[auth]\r\nsecret = "old"\r\nurl = ""\r\n',
    edit: setSecret,
    expected: '[auth]\r\nsecret = "new"\r\nurl = ""\r\n',
  },
  {
    name: 'keeps CRLF when it adds a section',
    source: '# top\r\n[server]\r\nport = 1\r\n',
    edit: setSecret,
    expected: '# top\r\n[server]\r\nport = 1\r\n\r\n[auth]\r\nsecret = "new"\r\n',
  },
  {
    name: 'keeps the header when it removes the last key of a section',
    source: '[auth]\n# note\nsecret = "old" # why\n\n[server]\nport = 1\n',
    edit: removeSecret,
    expected: '[auth]\n# note\n\n[server]\nport = 1\n',
  },
  {
    name: 'does not mistake a key of a subtable for one of the section',
    source: '[auth.sub]\nsecret = "sub" # why\n',
    edit: setSecret,
    expected: '[auth.sub]\nsecret = "sub" # why\n\n[auth]\nsecret = "new"\n',
  },
  {
    name: 'changes nothing when the key to remove is absent',
    source: '# top\n[[auth_list]]\nsecret = "item"\n',
    edit: removeSecret,
    expected: '# top\n[[auth_list]]\nsecret = "item"\n',
  },
  {
    name: 'starts an empty file',
    source: '',
    edit: setSecret,
    expected: '[auth]\nsecret = "new"\n',
  },
];

describe('editTomlSource', () => {
  it.each(TEXT_EDITS)('$name', ({ source, edit, expected }) => {
    expect(editTomlSource(source, [edit])).toBe(expected);
  });

  it.each([
    ['an inline table', '# top\nauth = { url = "u" }\n[server]\nport = 1\n', { url: 'u' }],
    ['an array of tables', '# top\n[[auth]]\nsecret = "item"\n[server]\nport = 1\n', {}],
    ['a plain value', '# top\nauth = 3\n[server]\nport = 1\n', {}],
  ])('rewrites the document when the section is %s', (_name, source, kept) => {
    expect(parseTomlDocument(editTomlSource(source, [setSecret]))).toEqual({
      auth: { ...kept, secret: 'new' },
      server: { port: 1 },
    });
  });

  it('applies several edits in one pass', () => {
    const edits = [removeSecret, { section: 'server', key: 'open', value: false }];
    expect(editTomlSource('[auth]\nsecret = "old"\n# note\n', edits)).toBe(
      '[auth]\n# note\n\n[server]\nopen = false\n'
    );
  });

  it('changes only the edited line of the example config', () => {
    const example = readFileSync(EXAMPLE_CONFIG, 'utf8');
    const edited = editTomlSource(example, [setSecret]);
    expect(edited).toBe(example.replace('\nsecret = ""\n', '\nsecret = "new"\n'));
    expect(edited).not.toBe(example);
  });

  it('refuses text that does not parse without quoting it', () => {
    expect(() => editTomlSource('[auth]\nsecret = sk-leak\n', [setSecret])).toThrow(TomlParseError);
  });
});

describe('editTomlFile', () => {
  it('names the file, and not its content, when it does not parse', () => {
    const edit = () => editTomlFile('/home/j/config.toml', [setSecret], () => 'secret = sk-leak');
    expect(edit).toThrow('Cannot parse TOML file "/home/j/config.toml": "Invalid TOML document."');
  });
});

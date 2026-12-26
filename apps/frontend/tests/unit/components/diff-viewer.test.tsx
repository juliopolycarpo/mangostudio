import { describe, expect, it, jest, mock } from 'bun:test';

import type { GitDiffResponse } from '@mangostudio/shared/git';
import { en } from '@mangostudio/shared/i18n';
import { messages as gitMessages } from '@mangostudio/shared/i18n/en-git';

import { flushAsyncRender, render, screen, waitFor } from '../../support/harness/render';

const hooks = {
  diff: undefined as GitDiffResponse | undefined,
};

void mock.module('../../../src/features/workspace/hooks/use-git-state', () => ({
  useGitDiff: () => ({ data: hooks.diff, isLoading: false, error: null }),
}));

// Records which grammars the viewer asks for, so a test can pin the extension-to-language map.
const preloadCodeLanguagesFake = jest.fn((_languages: readonly string[], _theme: string) =>
  Promise.resolve(true)
);

// Every token gets a known colour, so the style each line carries is the
// viewer's doing and not the highlighter's.
void mock.module('@/lib/shiki', () => ({
  CODE_THEMES: ['one-dark-pro', 'github-dark-dimmed', 'github-light', 'one-light'],
  highlightLineTokens: (line: string) => [{ content: line, offset: 0, color: '#d73a49' }],
  preloadCodeLanguages: preloadCodeLanguagesFake,
}));

// After the mocks, never before: a static import is evaluated first and would
// bind the viewer to the real highlighter and the real git hooks.
const { DiffViewer } = await import('../../../src/features/workspace/DiffViewer');

const PATH = 'apps/frontend/src/components/settings/GeneralSettings.tsx';

const CHANGED_LINES = '@@ -1,2 +1,2 @@\n context line\n-old line\n+new line\n';

function renderViewer(path: string = PATH, diff: string = CHANGED_LINES) {
  hooks.diff = { path, binary: false, diff };
  return render(
    <DiffViewer
      chatId="chat-1"
      selection={{ path, staged: false, title: `View diff for ${path}` }}
    />
  );
}

describe('DiffViewer', () => {
  it('pulls syntax colours toward the foreground on added and removed lines only', async () => {
    renderViewer();

    const styleOf = (text: string) => screen.getByText(text).getAttribute('style') ?? '';
    // The highlighter loads after the first paint; the context line is the one
    // that keeps the theme's colour, so it says when the tokens are in.
    await waitFor(() => expect(styleOf('context line')).toContain('#d73a49'));

    // Shiki's colours are tuned for the theme's own background; on the app's
    // success and danger fills they fell below 4.5:1, so those lines carry a
    // `color-mix(in srgb, <token> 50%, var(--color-fg))` instead of the raw
    // colour. happy-dom does not parse `color-mix` and drops the declaration, so
    // what this can pin is that the raw theme colour is not applied there.
    expect(styleOf('new line')).not.toContain('#d73a49');
    expect(styleOf('old line')).not.toContain('#d73a49');
  });

  const extensionCases: readonly [string, string][] = [
    ['crates/app/src/lib.rs', 'rust'],
    ['tsconfig.jsonc', 'json'],
    ['changes/fix.diff', 'diff'],
    ['src/components/Card.vue', 'vue'],
    ['src/routes/+page.svelte', 'svelte'],
  ];
  for (const [path, grammar] of extensionCases) {
    it(`asks for the ${grammar} grammar when the file is ${path}`, async () => {
      preloadCodeLanguagesFake.mockClear();
      renderViewer(path);
      await flushAsyncRender();

      expect(
        preloadCodeLanguagesFake.mock.calls.map(([languages]) => languages),
        `preloadCodeLanguages languages for ${path} | expected: [["${grammar}"]]`
      ).toEqual([[grammar]]);
    });
  }

  it('says how a file conflicts, above the lines that differ', async () => {
    hooks.diff = { path: PATH, binary: false, diff: CHANGED_LINES, conflict: 'both-modified' };
    render(<DiffViewer chatId="chat-1" selection={{ path: PATH, title: 'Conflicted' }} />);
    await flushAsyncRender();

    expect(screen.getByText(gitMessages.git.conflictDiff['both-modified'])).toBeInTheDocument();
    expect(screen.getByText('new line')).toBeInTheDocument();
  });

  const unchangedConflicts = [
    ['deleted-by-them', gitMessages.git.conflictDiff.sameAsOurs],
    ['deleted-by-us', gitMessages.git.conflictDiff.sameAsTheirs],
  ] as const;
  for (const [conflict, sentence] of unchangedConflicts) {
    it(`never says a ${conflict} file has no changes`, async () => {
      hooks.diff = { path: PATH, binary: false, diff: '', conflict };
      render(<DiffViewer chatId="chat-1" selection={{ path: PATH, title: 'Conflicted' }} />);
      await flushAsyncRender();

      expect(screen.getByText(gitMessages.git.conflictDiff[conflict])).toBeInTheDocument();
      expect(screen.getByText(sentence)).toBeInTheDocument();
      expect(screen.queryByText(en.git.diff.empty)).toBeNull();
    });
  }

  const pureRenames = [
    ['rename', gitMessages.git.renameDiff.renamedUnchanged],
    ['copy', gitMessages.git.renameDiff.copiedUnchanged],
  ] as const;
  for (const [kind, sentence] of pureRenames) {
    it(`says a pure ${kind} changed nothing in the file`, async () => {
      renderViewer(
        PATH,
        `diff --git a/old b/new\nsimilarity index 100%\n${kind} from old\n${kind} to new\n`
      );
      await flushAsyncRender();
      expect(screen.getByText(sentence)).toBeInTheDocument();
    });
  }

  it('says a new folder is one, instead of a file without changes', async () => {
    renderViewer('docs/', '');
    await flushAsyncRender();
    expect(screen.getByText(gitMessages.git.newFolder)).toBeInTheDocument();
    expect(screen.queryByText(en.git.diff.empty)).toBeNull();
  });

  it('draws exactly the lines the hunk header counts, with no row for the final newline', async () => {
    const { container } = renderViewer();
    await flushAsyncRender();

    // `git diff` ends in a newline; the empty string after it once became a
    // context row numbered one past the hunk.
    expect(Array.from(container.querySelectorAll('code'), (code) => code.textContent)).toEqual([
      'context line',
      'old line',
      'new line',
    ]);
  });
});

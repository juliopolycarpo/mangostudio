import { describe, expect, it } from 'bun:test';

import { selectRenameSection } from '../../../../src/modules/git/domain/rename-diff';

const SOURCE_EDIT = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-rename from x\n+y\n';
const COPY = 'diff --git a/a b/b\nsimilarity index 100%\ncopy from a\ncopy to b\n';

describe('selectRenameSection', () => {
  it("keeps the copy and drops the source's own edit", () => {
    expect(selectRenameSection(`${SOURCE_EDIT}${COPY}`)).toBe(COPY);
  });

  it('returns the whole diff when Git paired nothing', () => {
    expect(selectRenameSection(SOURCE_EDIT)).toBe(SOURCE_EDIT);
  });
});

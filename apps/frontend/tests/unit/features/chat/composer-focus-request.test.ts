/**
 * A request for the composer's focus made before there is a composer, as when a chat is
 * chosen from another page.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import {
  onComposerFocusRequest,
  requestComposerFocus,
  resetComposerDraftsForTest,
} from '../../../../src/features/chat/lib/composer-draft-store';

function addButton(): HTMLButtonElement {
  return document.body.appendChild(document.createElement('button'));
}

/** How often a composer that mounts now is asked to take the focus. */
function mountComposer(): number {
  let asked = 0;
  onComposerFocusRequest(() => {
    asked += 1;
    return true;
  })();
  return asked;
}

afterEach(() => {
  resetComposerDraftsForTest();
  document.body.replaceChildren();
});

describe('a focus request with no composer mounted', () => {
  it('is answered once, by the next composer', () => {
    addButton().focus();
    requestComposerFocus();

    expect([mountComposer(), mountComposer()]).toEqual([1, 0]);
  });

  it('is answered when what had the focus is gone', () => {
    const row = addButton();
    row.focus();
    requestComposerFocus();
    row.remove();

    expect(mountComposer()).toBe(1);
  });

  it('keeps waiting past a composer that cannot take it', () => {
    addButton().focus();
    requestComposerFocus();
    onComposerFocusRequest(() => false)();

    expect(mountComposer()).toBe(1);
  });

  it('is dropped once the person has moved on to another control', () => {
    addButton().focus();
    requestComposerFocus();
    addButton().focus();

    const asked = mountComposer();

    expect(asked, `expected focus requests after moving on: 0 | received: ${asked}`).toBe(0);
  });
});

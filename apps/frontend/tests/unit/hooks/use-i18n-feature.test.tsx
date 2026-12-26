/**
 * `useI18n(settingsMessages)` over a feature namespace: the English keys the
 * feature's chunk imported render at once, with no request, in both locales and
 * across a switch, and a feature key read without its messages is a compile error.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { en, ptBR } from '@mangostudio/shared/i18n';
import { messages as eagerEnglish } from '@mangostudio/shared/i18n/en';
import { messages as githubMessages } from '@mangostudio/shared/i18n/en-github';
import { messages as libraryMessages } from '@mangostudio/shared/i18n/en-library';
import { messages as settingsMessages } from '@mangostudio/shared/i18n/en-settings';
import { act, render, screen } from '@testing-library/react';

import { I18nProvider, useI18n } from '../../../src/hooks/use-i18n';
import {
  createLocaleDictionaryStore,
  LOCALE_STORAGE_KEY,
} from '../../../src/lib/locale-dictionaries';
import { createFakeDictionaryLoader } from '../../support/mocks/fake-locale-dictionaries';

function LibraryProbe() {
  const { t } = useI18n(libraryMessages);
  return (
    <div>
      <p data-testid="feature-text">{t.library.removal.confirmDescriptionOther}</p>
      <p data-testid="eager-key-text">{t.library.targets.claude}</p>
    </div>
  );
}

/** A settings screen: every key of `settings` comes from the feature's chunk. */
function SettingsProbe() {
  const { t, setLocale } = useI18n(settingsMessages);
  return (
    <div>
      <p data-testid="settings-text">{t.settings.tabs.general}</p>
      <p data-testid="core-text">{t.auth.loginButton}</p>
      <button type="button" onClick={() => setLocale('pt-BR')}>
        to-pt
      </button>
      <button type="button" onClick={() => setLocale('en')}>
        to-en
      </button>
    </div>
  );
}

function SeveralFeaturesProbe() {
  const { t } = useI18n(settingsMessages, libraryMessages, githubMessages);
  return (
    <p data-testid="mixed-text">
      {[
        t.settings.tabs.general,
        t.library.removal.confirmDescriptionOther,
        t.github.createPr.pushError,
      ].join(' | ')}
    </p>
  );
}

function ReadsFeatureKeysWithoutPassingThem() {
  const { t } = useI18n();
  return (
    <>
      {/* @ts-expect-error `library.removal` is a Library-chunk key: `useI18n().t.library` has only the eager keys. */}
      <p>{t.library.removal.confirmDescriptionOther}</p>
      {/* @ts-expect-error `settings` has no eager key: only `useI18n(settingsMessages).t` has the namespace. */}
      <p>{t.settings.tabs.general}</p>
    </>
  );
}

/** The app's store shape: the English the entry chunk ships, and a pending Portuguese chunk. */
function storeWithFakePtLoader() {
  const ptLoader = createFakeDictionaryLoader();
  const store = createLocaleDictionaryStore({
    eager: { locale: 'en', messages: eagerEnglish },
    loaders: { 'pt-BR': ptLoader.load },
    onLoadError: () => undefined,
  });
  return { store, ptLoader };
}

function renderWithin(
  store: ReturnType<typeof storeWithFakePtLoader>['store'],
  child: React.ReactNode
) {
  render(<I18nProvider dictionaries={store}>{child}</I18nProvider>);
}

/** Lets a settled dictionary promise reach React state. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function click(name: string) {
  act(() => screen.getByRole('button', { name }).click());
}

function expectSettingsScreen(dictionary: typeof en) {
  expect(screen.getByTestId('settings-text')).toHaveTextContent(dictionary.settings.tabs.general);
  expect(screen.getByTestId('core-text')).toHaveTextContent(dictionary.auth.loginButton);
}

afterEach(() => {
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe('useI18n with a feature namespace', () => {
  it('renders the feature English keys on the first commit, with no request', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    const { store, ptLoader } = storeWithFakePtLoader();

    renderWithin(store, <LibraryProbe />);

    expect(screen.getByTestId('feature-text')).toHaveTextContent(
      en.library.removal.confirmDescriptionOther
    );
    expect(screen.getByTestId('eager-key-text')).toHaveTextContent(en.library.targets.claude);
    expect(ptLoader.calls, `expected dictionary requests: 0 | received: ${ptLoader.calls}`).toBe(0);
  });

  it('renders Portuguese from the one Portuguese dictionary, not the English keys', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    const { store, ptLoader } = storeWithFakePtLoader();

    renderWithin(store, <LibraryProbe />);
    ptLoader.resolveNext(ptBR);
    await settle();

    expect(screen.getByTestId('feature-text')).toHaveTextContent(
      ptBR.library.removal.confirmDescriptionOther
    );
  });

  it('combines several feature namespaces, one of them with no eager key', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    const { store } = storeWithFakePtLoader();

    renderWithin(store, <SeveralFeaturesProbe />);

    expect(screen.getByTestId('mixed-text')).toHaveTextContent(
      [
        en.settings.tabs.general,
        en.library.removal.confirmDescriptionOther,
        en.github.createPr.pushError,
      ].join(' | ')
    );
  });

  it('keeps the component readable only through the messages it was given', () => {
    // The `@ts-expect-error`s above are the assertion; referencing the probe keeps it from being dead code.
    expect(ReadsFeatureKeysWithoutPassingThem).toBeFunction();
  });
});

describe('switching locale on a settings screen', () => {
  it('goes to Portuguese and back, keeping the current text until the dictionary arrives', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    const { store, ptLoader } = storeWithFakePtLoader();
    renderWithin(store, <SettingsProbe />);

    click('to-pt');
    expectSettingsScreen(en);
    ptLoader.resolveNext(ptBR);
    await settle();
    expectSettingsScreen(ptBR);

    click('to-en');
    await settle();
    expectSettingsScreen(en);
  });

  it('starts in Portuguese and switches to an English namespace that was never on screen', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    const { store, ptLoader } = storeWithFakePtLoader();
    renderWithin(store, <SettingsProbe />);
    ptLoader.resolveNext(ptBR);
    await settle();
    expectSettingsScreen(ptBR);

    click('to-en');
    await settle();

    expectSettingsScreen(en);
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
  });

  it('renders the English settings text when the Portuguese chunk fails, at startup and on a switch', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    const { store, ptLoader } = storeWithFakePtLoader();
    renderWithin(store, <SettingsProbe />);
    ptLoader.rejectNext(new Error('pt-BR chunk 404'));
    await settle();
    expectSettingsScreen(en);

    click('to-pt');
    ptLoader.rejectNext(new Error('pt-BR chunk 404'));
    await settle();
    expectSettingsScreen(en);
  });
});

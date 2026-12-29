import type {
  CoreMessages,
  FeatureNamespace,
  LoadedMessages,
  Locale,
} from '@mangostudio/shared/i18n';
import type { ReactNode } from 'react';
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { StartupSpinner } from '@/components/layout/StartupSpinner';
import { writeBrowserStorage } from '@/lib/browser-storage';
import {
  type AnyFeatureMessages,
  detectLocale,
  LOCALE_STORAGE_KEY,
  localeDictionaries,
  type LocaleDictionaryStore,
  type ResolvedDictionary,
  withFeatureMessages,
} from '@/lib/locale-dictionaries';

/** The namespace a feature's English messages carry. */
type NamespaceOf<Feature> = Feature extends AnyFeatureMessages
  ? Extract<keyof Feature, FeatureNamespace>
  : never;

/** What `useI18n(...features)` returns: `t` holds the eager keys plus those of the features passed. */
interface I18nContextValue<Namespaces extends FeatureNamespace = never> {
  t: LoadedMessages<Namespaces>;
  locale: Locale;
  setLocale: (locale: Locale) => void;
}

interface I18nProviderState {
  /** The dictionary on screen; its `locale` is the rendered one, not the saved preference. */
  dictionary: ResolvedDictionary;
  setLocale: (locale: Locale) => void;
}

const I18nContext = createContext<I18nProviderState | null>(null);

interface I18nProviderProps {
  children: ReactNode;
  /** Where dictionaries come from; tests pass an in-memory store. */
  dictionaries?: LocaleDictionaryStore;
}

/**
 * Provides the active locale and its dictionary to `useI18n()`.
 *
 * The startup locale's dictionary is normally already loaded by the time this
 * mounts: `preloadStartupLocale()` starts it before the first render, while
 * the session request is still in flight. Waiting here never delays the
 * router's own loading, which starts outside this component. Until it
 * settles, a spinner renders instead of English text that would flip to
 * Portuguese a moment later. A runtime switch keeps the current dictionary on
 * screen until the next one arrives, and a failed load renders the eager one.
 * `document.documentElement.lang` follows the dictionary on screen, not the
 * saved preference, so it is `en` after a failed load and while the startup
 * spinner shows (the `index.html` default).
 *
 * Usage: `<I18nProvider><App /></I18nProvider>`
 */
export function I18nProvider({ children, dictionaries = localeDictionaries }: I18nProviderProps) {
  const [startupLocale] = useState(detectLocale);
  const [active, setActive] = useState<ResolvedDictionary | null>(() =>
    dictionaries.resolved(startupLocale)
  );
  const latestSwitch = useRef(0);

  useEffect(() => {
    if (active) return;
    let cancelled = false;
    void dictionaries.load(startupLocale).then((resolved) => {
      if (!cancelled) setActive(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [active, dictionaries, startupLocale]);

  const renderedLocale = active?.locale;
  useLayoutEffect(() => {
    if (renderedLocale) document.documentElement.lang = renderedLocale;
  }, [renderedLocale]);

  const showLocale = useCallback(
    (next: Locale) => {
      latestSwitch.current += 1;
      const request = latestSwitch.current;
      void dictionaries.load(next).then((resolved) => {
        if (request === latestSwitch.current) setActive(resolved);
      });
    },
    [dictionaries]
  );

  const changeLocale = useCallback(
    (next: Locale) => {
      writeBrowserStorage('localStorage', LOCALE_STORAGE_KEY, next);
      showLocale(next);
    },
    [showLocale]
  );

  // The choice is per browser, not on the hub: another tab hears of it from storage only.
  useEffect(() => {
    const follow = (event: StorageEvent) => {
      if (event.key === LOCALE_STORAGE_KEY) showLocale(detectLocale());
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, [showLocale]);

  const value = useMemo(
    () => (active ? { dictionary: active, setLocale: changeLocale } : null),
    [active, changeLocale]
  );

  if (!value) return <StartupSpinner />;
  return <I18nContext value={value}>{children}</I18nContext>;
}

/**
 * The active locale, its setter and the dictionary. `t` holds the eager keys. A
 * feature namespace (`settings`, `onboarding`, `library`, `git`, …) keeps some or
 * all of its keys out of the entry chunk; they are in `t` only when the component
 * passes the feature's English messages, so `useI18n().t.settings` does not
 * type-check and `useI18n(settingsMessages).t.settings` does.
 *
 * A component that imports those messages is part of the feature's lazy chunk, so
 * the keys come with the code and nothing is fetched or awaited; another locale's
 * dictionary already holds them.
 *
 * Usage: `const { t } = useI18n(settingsMessages); return <h1>{t.settings.tabs.general}</h1>;`
 */
export function useI18n<const Features extends readonly AnyFeatureMessages[] = readonly []>(
  ...features: Features
): I18nContextValue<NamespaceOf<Features[number]>> {
  const ctx = use(I18nContext);
  if (!ctx) throw new Error('useI18n deve ser usado dentro de I18nProvider');
  const { dictionary, setLocale } = ctx;
  // Each feature's English keys are merged one at a time; every step is a
  // `withFeatureMessages` result for the keys named so far, and the last one has them all.
  // The cast is the type this call promised: the features it was given.
  const t = features.reduce<CoreMessages>(
    (messages, feature) => withFeatureMessages(messages, feature),
    dictionary.messages
  ) as LoadedMessages<NamespaceOf<Features[number]>>;
  // Memoized so a caller can keep the whole result in a dependency list.
  return useMemo(
    () => ({ t, locale: dictionary.locale, setLocale }),
    [t, dictionary.locale, setLocale]
  );
}

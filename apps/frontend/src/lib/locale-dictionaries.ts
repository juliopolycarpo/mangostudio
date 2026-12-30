import type {
  CoreMessages,
  FeatureMessages,
  FeatureNamespace,
  LoadedMessages,
  Locale,
  Messages,
} from '@mangostudio/shared/i18n';
import { messages as en } from '@mangostudio/shared/i18n/en';

import { readBrowserStorage } from '@/lib/browser-storage';
import { isChunkFetchFailure } from '@/lib/retryable-lazy';
import { staleBuildMonitor } from '@/lib/stale-build';

/** Where the user's language choice is persisted between visits. */
export const LOCALE_STORAGE_KEY = 'mangostudio:locale';

/**
 * A locale together with the dictionary that renders it. `messages` is the
 * eager part; a lazy locale's dictionary carries every feature key too, the
 * eager locale's gets them from the feature's chunk (`withFeatureMessages`).
 */
export interface ResolvedDictionary {
  locale: Locale;
  messages: CoreMessages;
}

/**
 * Fetches one locale's complete dictionary; in the bundle, a dynamic `import()`
 * of its chunk.
 */
type DictionaryLoader = () => Promise<Messages>;

/**
 * Hands out locale dictionaries: the eager one synchronously, every other one
 * from its own chunk, loaded once and shared by every caller.
 */
export interface LocaleDictionaryStore {
  /**
   * Resolves the dictionary for `locale`. Never rejects: a failed load resolves
   * to the eager dictionary, whose `locale` is then the one actually rendered.
   */
  load(locale: Locale): Promise<ResolvedDictionary>;
  /** The settled dictionary for `locale`, or `null` while it is not loaded yet. */
  resolved(locale: Locale): ResolvedDictionary | null;
}

interface LocaleDictionaryStoreOptions {
  /** The dictionary bundled in the entry chunk; the fallback for a failed load. */
  eager: ResolvedDictionary;
  /** One loader per locale that is not the eager one. */
  loaders: Partial<Record<Locale, DictionaryLoader>>;
  /** Told about each failed load, which has already fallen back to the eager dictionary. */
  onLoadError: (locale: Locale, error: unknown) => void;
}

type Entry =
  | { status: 'loading'; promise: Promise<ResolvedDictionary> }
  | { status: 'ready'; value: ResolvedDictionary }
  | { status: 'failed' };

/**
 * One feature's English messages: what an `en-<namespace>` module exports and a
 * `<feature>-i18n.ts` re-exports, so a union with one member per feature namespace.
 */
export type AnyFeatureMessages = { [N in FeatureNamespace]: FeatureMessages<N> }[FeatureNamespace];

/** The feature namespace a `FeatureMessages` value carries. */
type FeatureNamespaceOf<Feature extends AnyFeatureMessages> = Extract<
  keyof Feature,
  FeatureNamespace
>;

/**
 * Whether `messages` already holds every key `feature` would add. A dictionary
 * loaded for another locale is complete (its chunk carries every namespace), and
 * so is the English one in tests; only the eager English dictionary is not.
 * The type predicate is where a plain `CoreMessages` becomes a `LoadedMessages`.
 */
export function carriesFeatureKeys<Feature extends AnyFeatureMessages>(
  messages: CoreMessages,
  feature: Feature
): messages is LoadedMessages<FeatureNamespaceOf<Feature>> {
  return holdsEveryKey(messages, feature);
}

/** A message tree node: strings are the leaves, every other value is a record of more nodes. */
function isMessageRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Whether `present` has every key of `added`, descending into a key both sides
 * hold as a record: a split key (`environments.entities`) is half in each, so
 * "present" there means every sub-key of the other half, not just the key.
 */
function holdsEveryKey(present: Record<string, unknown>, added: Record<string, unknown>): boolean {
  return Object.entries(added).every(([key, addedValue]) => {
    if (!(key in present)) return false;
    const presentValue = present[key];
    return isMessageRecord(presentValue) && isMessageRecord(addedValue)
      ? holdsEveryKey(presentValue, addedValue)
      : true;
  });
}

/** `present` with the keys of `added` laid over it, joining a key both sides hold as a record instead of replacing it. */
function joinMessages(
  present: Record<string, unknown> | undefined,
  added: Record<string, unknown>
): Record<string, unknown> {
  const joined: Record<string, unknown> = { ...present };
  for (const [key, addedValue] of Object.entries(added)) {
    const presentValue = joined[key];
    joined[key] =
      isMessageRecord(presentValue) && isMessageRecord(addedValue)
        ? joinMessages(presentValue, addedValue)
        : addedValue;
  }
  return joined;
}

/** Merged dictionaries by the base object they extend and the feature messages added, so one pair keeps one identity. */
const featureMerges = new WeakMap<CoreMessages, WeakMap<object, CoreMessages>>();

/**
 * `messages` with the English keys a feature's lazy chunk carries. The chunk
 * imports its `en-<namespace>` module and passes it here (through `useI18n`), so
 * the strings arrive with the code that renders them and no request is made for
 * them. Another locale's dictionary already has the keys and comes back as is.
 * The same arguments return the same object, so the result is safe in a dependency list.
 *
 * Usage: `const t = withFeatureMessages(dictionary.messages, libraryMessages);`
 */
export function withFeatureMessages<Base extends CoreMessages, Feature extends AnyFeatureMessages>(
  messages: Base,
  feature: Feature
): Base & LoadedMessages<FeatureNamespaceOf<Feature>> {
  // The answer for a pair is remembered, a complete dictionary's too: `useI18n` asks on every
  // render, and walking every key of a complete locale each time would be wasted work.
  const known = featureMerges.get(messages)?.get(feature);
  // Every merge is a copy of the `messages` it came from, so it keeps all of `Base`.
  if (known) return known as Base & LoadedMessages<FeatureNamespaceOf<Feature>>;

  let result: CoreMessages = messages;
  if (!carriesFeatureKeys(messages, feature)) {
    // `joinMessages` lays the feature keys over `messages`, which the check below proves.
    result = joinMessages(messages, feature) as unknown as CoreMessages;
    if (!carriesFeatureKeys(result, feature)) {
      throw new Error(
        `expected the English keys of ${Object.keys(feature).join(', ')} merged into the dictionary | received: keys missing after the merge`
      );
    }
  }
  const byFeature = featureMerges.get(messages) ?? new WeakMap<object, CoreMessages>();
  byFeature.set(feature, result);
  featureMerges.set(messages, byFeature);
  return result as Base & LoadedMessages<FeatureNamespaceOf<Feature>>;
}

/**
 * Creates a store that loads each non-eager locale at most once at a time, and
 * again only after a failure.
 *
 * Usage:
 * ```ts
 * const store = createLocaleDictionaryStore({
 *   eager: { locale: 'en', messages: en },
 *   loaders: { 'pt-BR': () => import('@mangostudio/shared/i18n/pt-BR').then((m) => m.messages) },
 *   onLoadError: (locale, error) => console.warn(locale, error),
 * });
 * const { locale, messages } = await store.load('pt-BR');
 * ```
 */
export function createLocaleDictionaryStore(
  options: LocaleDictionaryStoreOptions
): LocaleDictionaryStore {
  const { eager, loaders, onLoadError } = options;
  const entries = new Map<Locale, Entry>();

  function start(locale: Locale): Promise<ResolvedDictionary> {
    const loader = loaders[locale];
    const loaded = loader
      ? loader()
      : Promise.reject(
          new Error(
            `No dictionary loader for locale "${locale}"; expected one of: ${Object.keys(loaders).join(', ')}`
          )
        );
    const promise = loaded.then(
      (messages) => {
        const value = { locale, messages };
        entries.set(locale, { status: 'ready', value });
        return value;
      },
      (error: unknown) => {
        entries.set(locale, { status: 'failed' });
        onLoadError(locale, error);
        return eager;
      }
    );
    entries.set(locale, { status: 'loading', promise });
    return promise;
  }

  function load(locale: Locale): Promise<ResolvedDictionary> {
    if (locale === eager.locale) return Promise.resolve(eager);
    const entry = entries.get(locale);
    if (entry?.status === 'ready') return Promise.resolve(entry.value);
    if (entry?.status === 'loading') return entry.promise;
    return start(locale);
  }

  function resolved(locale: Locale): ResolvedDictionary | null {
    if (locale === eager.locale) return eager;
    const entry = entries.get(locale);
    if (entry?.status === 'ready') return entry.value;
    if (entry?.status === 'failed') return eager;
    return null;
  }

  return { load, resolved };
}

/**
 * The app's store: English is in the entry chunk except for the feature keys,
 * which each feature's lazy chunk imports; Portuguese is one chunk with every
 * namespace in it.
 *
 * Usage: `const { messages } = await localeDictionaries.load('pt-BR');`
 */
export const localeDictionaries: LocaleDictionaryStore = createLocaleDictionaryStore({
  eager: { locale: 'en', messages: en },
  loaders: {
    'pt-BR': () => import('@mangostudio/shared/i18n/pt-BR').then((module) => module.messages),
  },
  onLoadError: (locale, error) => {
    console.warn(`[i18n] Could not load the "${locale}" dictionary; rendering "en".`, error);
    // A dictionary chunk the hub no longer has is the same upgrade-under-an-open-tab case.
    if (isChunkFetchFailure(error)) void staleBuildMonitor.check();
  },
});

/**
 * The locale to start in: the stored choice, else the browser language.
 *
 * Usage: `const locale = detectLocale(); // 'pt-BR' for navigator.language 'pt-PT'`
 */
export function detectLocale(): Locale {
  const stored = readBrowserStorage('localStorage', LOCALE_STORAGE_KEY);
  if (stored === 'pt-BR' || stored === 'en') return stored;
  if (navigator.language.startsWith('pt')) return 'pt-BR';
  return 'en';
}

/**
 * Starts loading the startup locale's dictionary. Call it once at boot, before
 * the first render, so the chunk downloads alongside the session request
 * instead of after it.
 *
 * Usage (in `main.tsx`): `preloadStartupLocale();`
 */
export function preloadStartupLocale(
  store: LocaleDictionaryStore = localeDictionaries
): Promise<ResolvedDictionary> {
  return store.load(detectLocale());
}

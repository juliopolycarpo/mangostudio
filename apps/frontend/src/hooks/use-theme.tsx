import type { ReactNode } from 'react';
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';

import type { CodeThemeId } from '@/lib/code-themes';

const STORAGE_KEY = 'mango-studio-theme';
const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';

export interface CodeThemeConfig {
  mode: 'manual' | 'auto';
  /** Dark preference in auto mode. */
  darkTheme: CodeThemeId;
  /** Light preference in auto mode. */
  lightTheme: CodeThemeId;
  /**
   * Theme used in manual mode. Absent until one is chosen there, and in configs
   * stored when manual mode wrote `darkTheme`, which is then the answer.
   */
  manualTheme?: CodeThemeId;
}

/** The theme manual mode uses. */
export function manualCodeTheme(config: CodeThemeConfig): CodeThemeId {
  return config.manualTheme ?? config.darkTheme;
}

export interface ThemeConfig {
  /** Visual theme: dark, light, or follow OS preference. */
  appTheme: 'dark' | 'light' | 'system';
  /** Code highlighting theme config. */
  codeTheme: CodeThemeConfig;
  /** Chat message font size. */
  fontSize: 'small' | 'default' | 'large';
  /** Spacing between chat messages. */
  chatDensity: 'compact' | 'default' | 'comfortable';
}

const DEFAULT_CODE_THEME: CodeThemeConfig = {
  mode: 'auto',
  darkTheme: 'one-dark-pro',
  lightTheme: 'github-light',
};

const DEFAULT_CONFIG: ThemeConfig = {
  appTheme: 'dark',
  codeTheme: DEFAULT_CODE_THEME,
  fontSize: 'default',
  chatDensity: 'default',
};

type ResolvedTheme = 'dark' | 'light';

interface ThemeContextValue {
  config: ThemeConfig;
  /** The resolved visual theme (never 'system'). */
  resolvedTheme: ResolvedTheme;
  /** The resolved code theme based on config mode and current app theme. */
  resolvedCodeTheme: CodeThemeId;
  setConfig: (patch: Partial<ThemeConfig>) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function readStoredConfig(): ThemeConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      // Migrate legacy string codeTheme to CodeThemeConfig
      if (typeof parsed.codeTheme === 'string') {
        parsed.codeTheme = { ...DEFAULT_CODE_THEME, darkTheme: parsed.codeTheme };
      }
      return { ...DEFAULT_CONFIG, ...(parsed as Partial<ThemeConfig>) };
    }
  } catch {
    // localStorage unavailable or corrupted — use defaults
  }
  return DEFAULT_CONFIG;
}

// Followed whatever the chosen theme is. Followed only under "System", a change made
// while a fixed theme was on would be missed, and choosing "System" would then apply
// the preference from before it.
function subscribeToSystemTheme(onChange: () => void): () => void {
  const query = window.matchMedia(SYSTEM_DARK_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

const readSystemIsDark = () => window.matchMedia(SYSTEM_DARK_QUERY).matches;

export function ThemeProvider({ children }: { children: ReactNode }) {
  // Initialize synchronously from localStorage to avoid a flash on mount.
  const [config, setConfig] = useState<ThemeConfig>(readStoredConfig);
  const systemIsDark = useSyncExternalStore(subscribeToSystemTheme, readSystemIsDark);

  // resolvedTheme is purely derived — never stored as independent state.
  const resolvedTheme = useMemo<ResolvedTheme>(
    () => (config.appTheme === 'system' ? (systemIsDark ? 'dark' : 'light') : config.appTheme),
    [config.appTheme, systemIsDark]
  );

  const resolvedCodeTheme = useMemo<CodeThemeId>(() => {
    if (config.codeTheme.mode === 'manual') return manualCodeTheme(config.codeTheme);
    return resolvedTheme === 'dark' ? config.codeTheme.darkTheme : config.codeTheme.lightTheme;
  }, [config.codeTheme, resolvedTheme]);

  // Persist config & apply data attributes whenever config or resolved theme changes.
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch {
      // ignore write failures (private browsing, quota exceeded, etc.)
    }
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.dataset.fontSize = config.fontSize;
    document.documentElement.dataset.chatDensity = config.chatDensity;
  }, [config, resolvedTheme]);

  const applyPatch = useCallback((patch: Partial<ThemeConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  const value = useMemo(
    () => ({ config, resolvedTheme, resolvedCodeTheme, setConfig: applyPatch }),
    [config, resolvedTheme, resolvedCodeTheme, applyPatch]
  );

  return <ThemeContext value={value}>{children}</ThemeContext>;
}

export function useTheme(): ThemeContextValue {
  const ctx = use(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside ThemeProvider');
  return ctx;
}

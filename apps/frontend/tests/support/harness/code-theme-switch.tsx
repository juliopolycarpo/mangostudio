import { useTheme } from '@/hooks/use-theme';

/** A button that moves the code theme to a manual pair, for tests of live re-highlighting. */
export function CodeThemeSwitch() {
  const { setConfig } = useTheme();
  return (
    <button
      type="button"
      onClick={() =>
        setConfig({
          codeTheme: {
            mode: 'manual',
            darkTheme: 'github-dark-dimmed',
            lightTheme: 'github-light',
          },
        })
      }
    >
      switch code theme
    </button>
  );
}

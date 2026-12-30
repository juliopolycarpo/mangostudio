import { useEffect, useState } from 'react';

/**
 * Whether the window matches a media query now. For behaviour that CSS alone
 * cannot switch, such as a drawer that traps focus only where it is a drawer.
 *
 * // Usage: const isDesktop = useMediaQuery('(min-width: 1024px)');
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);

  useEffect(() => {
    const mediaQuery = window.matchMedia(query);
    const handleChange = () => setMatches(mediaQuery.matches);
    mediaQuery.addEventListener('change', handleChange);
    handleChange();
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, [query]);

  return matches;
}

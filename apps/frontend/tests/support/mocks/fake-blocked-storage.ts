/**
 * A browser that blocks site data: reading either storage getter throws.
 *
 * Usage: `const restore = blockBrowserStorage(); ... restore();`
 */
export function blockBrowserStorage(): () => void {
  const originals = (['localStorage', 'sessionStorage'] as const).map((area) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, area);
    Object.defineProperty(window, area, {
      configurable: true,
      get(): never {
        throw new DOMException(`Access to ${area} is denied.`, 'SecurityError');
      },
    });
    return { area, descriptor };
  });
  return () => {
    for (const { area, descriptor } of originals) {
      if (descriptor) Object.defineProperty(window, area, descriptor);
      else Reflect.deleteProperty(window, area);
    }
  };
}

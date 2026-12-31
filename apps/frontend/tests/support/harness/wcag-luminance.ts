/** One sRGB channel (0-255) as linear light, per WCAG 2.1. */
function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.1 relative luminance of a `#rrggbb` colour. */
export function relativeLuminance(hex: string): number {
  const rgb = Number.parseInt(hex.slice(1), 16);
  return (
    0.2126 * channelLuminance((rgb >> 16) & 255) +
    0.7152 * channelLuminance((rgb >> 8) & 255) +
    0.0722 * channelLuminance(rgb & 255)
  );
}

import { useEffect, useRef, useState } from 'react';

/** A pane's width and the two callbacks its resize handle reports to. */
export interface ResizableWidth {
  /** What to draw: the width of the resize going on, or else the saved one. */
  readonly width: number;
  readonly onResize: (width: number) => void;
  readonly onResizeEnd: () => void;
}

/**
 * The live width of a pane whose width is a saved setting. It follows every step of a
 * resize and saves once, at its end.
 *
 * A saved width that arrives while a resize goes on is left out: it is the end of the
 * resize before, and taking it would undo the first step of a quick second key press.
 *
 * @example
 * const sidebar = useResizableWidth(settings.chatSidebarWidth, setChatSidebarWidth);
 * <EdgeResizeHandle {...sidebar} edge="right" min={240} max={420} label={label} />
 */
export function useResizableWidth(
  savedWidth: number,
  onSave?: (width: number) => void
): ResizableWidth {
  const [width, setWidth] = useState(savedWidth);
  /** The width of the resize going on, or null between two of them. */
  const resizedTo = useRef<number | null>(null);

  useEffect(() => {
    if (resizedTo.current === null) setWidth(savedWidth);
  }, [savedWidth]);

  return {
    width,
    onResize: (nextWidth) => {
      resizedTo.current = nextWidth;
      setWidth(nextWidth);
    },
    onResizeEnd: () => {
      const finalWidth = resizedTo.current;
      resizedTo.current = null;
      if (finalWidth !== null) onSave?.(finalWidth);
    },
  };
}

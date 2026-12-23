import { CHAT_SIDEBAR_WIDTH_DEFAULT } from '@mangostudio/shared/workspaces';
import { type ReactNode, useEffect, useState } from 'react';

import { Sidebar, type SidebarProps } from '@/features/sidebar/components/Sidebar';

/** The sidebar's own props; the shell answers only its live width preview. */
type LayoutProps = Omit<SidebarProps, 'onWidthPreview'> & { children: ReactNode };

export function Layout({
  children,
  width = CHAT_SIDEBAR_WIDTH_DEFAULT,
  ...sidebarProps
}: LayoutProps) {
  // The sidebar is fixed-positioned, so `main` reserves its space through this
  // variable. It has to follow the drag preview, not the persisted width, or the
  // content column stays put while the sidebar grows over it.
  const [previewWidth, setPreviewWidth] = useState(width);

  useEffect(() => setPreviewWidth(width), [width]);

  return (
    <div
      className="flex h-screen overflow-hidden bg-canvas text-fg selection:bg-accent-subtle"
      style={{ ['--chat-sidebar-width' as string]: `${previewWidth}px` }}
    >
      <Sidebar {...sidebarProps} width={width} onWidthPreview={setPreviewWidth} />
      <main className="relative flex h-full w-full min-w-0 flex-1 flex-col md:ml-(--chat-sidebar-width)">
        {children}
      </main>
    </div>
  );
}

import { CHAT_SIDEBAR_WIDTH_DEFAULT } from '@mangostudio/shared/workspaces';
import type { ReactNode } from 'react';

import { Sidebar, type SidebarProps } from '@/features/sidebar/components/Sidebar';
import { useResizableWidth } from '@/hooks/use-resizable-width';

/** The sidebar's own props; the shell holds its live width and reports the one to save. */
type LayoutProps = Omit<SidebarProps, 'width' | 'onResize' | 'onResizeEnd'> & {
  children: ReactNode;
  /** The saved width of the sidebar. */
  width?: number;
  onWidthChange?: (width: number) => void;
};

export function Layout({
  children,
  width = CHAT_SIDEBAR_WIDTH_DEFAULT,
  onWidthChange,
  ...sidebarProps
}: LayoutProps) {
  // The sidebar is fixed-positioned, so `main` reserves its space through this
  // variable. It has to follow the live width, not the persisted one, or the
  // content column stays put while the sidebar grows over it.
  const sidebar = useResizableWidth(width, onWidthChange);

  return (
    <div
      className="flex h-screen overflow-hidden bg-canvas text-fg selection:bg-accent-subtle"
      style={{ ['--chat-sidebar-width' as string]: `${sidebar.width}px` }}
    >
      <Sidebar {...sidebarProps} {...sidebar} />
      <main className="relative flex h-full w-full min-w-0 flex-1 flex-col md:ml-(--chat-sidebar-width)">
        {children}
      </main>
    </div>
  );
}

import { createContext, type ComponentChildren } from "preact";

export interface WorkspaceChrome {
  sidebarButton: ComponentChildren;
  roleCrumb: { label: string; historical?: boolean; onOpen: () => void } | null;
  mattersControl: ComponentChildren;
}

export const WorkspaceChromeContext = createContext<WorkspaceChrome | null>(null);

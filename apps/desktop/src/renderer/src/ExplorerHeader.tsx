import type { WorkspaceDescriptor } from "@kripl/core";

interface ExplorerHeaderProps {
  workspace: WorkspaceDescriptor | null;
  onRefresh(): void;
  onOpenSettings(): void;
  onOpenWorkspace(): void;
  onShowShortcuts(): void;
}

export function ExplorerHeader({ workspace, onRefresh, onOpenSettings, onOpenWorkspace, onShowShortcuts }: ExplorerHeaderProps) {
  return (
    <div className="panel-heading">
          <span>Explorer</span>
          <div className="panel-actions">
            {workspace && (
              <button className="icon-button" type="button" onClick={onRefresh} title="Refresh workspace">
                ↻
              </button>
            )}
            <button
              className="icon-button"
              type="button"
              onClick={onOpenSettings}
              title="Settings: model server, context/memory, git"
            >
              ⚙️
            </button>
            <button className="icon-button" type="button" onClick={onOpenWorkspace} title="Open project">
              +
            </button>
            <button
              className="icon-button"
              type="button"
              onClick={onShowShortcuts}
              title="Keyboard shortcuts cheat sheet"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <rect
                  x="2.5"
                  y="6"
                  width="19"
                  height="12"
                  rx="2"
                  stroke="currentColor"
                  strokeWidth="1.8"
                />
                <path
                  d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 13h.01M18 13h.01M9 13h6"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        </div>
  );
}

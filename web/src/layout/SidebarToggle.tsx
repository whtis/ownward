interface SidebarToggleProps {
  expanded: boolean;
  controls: string;
  label: string;
  action: string;
  onClick: () => void;
}

export function SidebarToggle({ expanded, controls, label, action, onClick }: SidebarToggleProps) {
  return (
    <button
      type="button"
      class="nx-icon-btn nx-sidebar-toggle"
      data-act={action}
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onClick}
    >
      <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">
        <rect x="3" y="4" width="14" height="12" rx="2" />
        <path d="M8 4v12" />
      </svg>
    </button>
  );
}

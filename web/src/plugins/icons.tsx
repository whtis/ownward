// 插件中心统一线性图标（20×20 / 16×16，1.5px 描边，零 emoji，色板全取 /style.css token）
import type { JSX } from "preact";

export function ChannelGlyph({ id }: { id: string }): JSX.Element {
  if (id === "lark") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M3.2 9.4 16.8 3.4l-4.2 13.4-3-5.2z" />
        <path d="m9.6 11.6 3.6-3.6" />
      </svg>
    );
  }
  if (id === "github") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="6" cy="5.2" r="2" />
        <circle cx="6" cy="14.8" r="2" />
        <circle cx="14.2" cy="7.2" r="2" />
        <path d="M6 7.2v5.6M14.2 9.2c0 3-8.2 1.8-8.2 5.6" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.8v3.2l2.2 1.4" />
    </svg>
  );
}

export function RemoteAppGlyph({ id, category }: { id: string; category?: string }): JSX.Element {
  if (id === "ibkr") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M3.2 8.2 10 3.8l6.8 4.4" />
        <path d="M4.2 15.8h11.6M6 8.6v7.2M10 8.6v7.2M14 8.6v7.2" />
      </svg>
    );
  }
  if (id === "longbridge" || category === "broker") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M3 13.8h14" />
        <path d="M4.5 13.8V8.2c1.6 2.6 3.5 3.6 5.5 3.6s3.9-1 5.5-3.6v5.6" />
        <path d="M10 6v5.8" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="6.5" />
      <path d="M3.8 10h12.4M10 3.5c2 1.9 2.8 4.1 2.8 6.5S12 14.6 10 16.5C8 14.6 7.2 12.4 7.2 10S8 5.4 10 3.5z" />
    </svg>
  );
}

export function LocalPluginGlyph({ id, hasWeb, hasMonitor }: { id: string; hasWeb?: boolean; hasMonitor?: boolean }): JSX.Element {
  if (id.includes("content") || hasWeb) {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <rect x="3.2" y="3.8" width="13.6" height="12.4" rx="2" />
        <path d="M3.2 7.6h13.6M8.2 7.6v8.6" />
      </svg>
    );
  }
  if (id.includes("ownup") || hasMonitor) {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M3 12.8h2.8l2-5.4 2.8 8.2 2.2-5.6 1.8 2.8H17" />
      </svg>
    );
  }
  if (id.includes("support") || id.includes("triage")) {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path d="M10 3.2 15.8 5.6v4.6c0 3.5-2.4 5.7-5.8 6.8-3.4-1.1-5.8-3.3-5.8-6.8V5.6z" />
        <path d="m7.6 10.2 1.6 1.6 3.4-3.6" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M10 3.2 16 6.6v6.8L10 16.8 4 13.4V6.6z" />
      <path d="M10 10 16 6.6M10 10 4 6.6M10 10v6.8" />
    </svg>
  );
}

export function SearchIcon(): JSX.Element {
  return (
    <svg class="nx-plg-svg" viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="8.8" cy="8.8" r="5.2" />
      <path d="m13 13 3.6 3.6" />
    </svg>
  );
}

export function RefreshIcon({ spin = false }: { spin?: boolean }): JSX.Element {
  return (
    <svg class={`nx-plg-svg${spin ? " is-spin" : ""}`} viewBox="0 0 20 20" aria-hidden="true">
      <path d="M16 10a6 6 0 1 1-1.6-4.1" />
      <path d="M16 3.8v3.6h-3.6" />
    </svg>
  );
}

export function PlusIcon(): JSX.Element {
  return (
    <svg class="nx-plg-svg" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M10 4.5v11M4.5 10h11" />
    </svg>
  );
}

export function ChevronRightIcon(): JSX.Element {
  return (
    <svg class="nx-plg-svg" viewBox="0 0 20 20" aria-hidden="true">
      <path d="m7.8 5.2 4.8 4.8-4.8 4.8" />
    </svg>
  );
}

export function ExternalIcon(): JSX.Element {
  return (
    <svg class="nx-plg-svg" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M11.5 4.2h4.3v4.3M15.8 4.2l-6.4 6.4" />
      <path d="M14.6 11.4v3.4a1.2 1.2 0 0 1-1.2 1.2H5.2A1.2 1.2 0 0 1 4 14.8V6.6a1.2 1.2 0 0 1 1.2-1.2h3.4" />
    </svg>
  );
}

export function PinIcon(): JSX.Element {
  return (
    <svg class="nx-plg-svg" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M12.4 3.6 16.4 7.6 14 10l.8 2.8-2 2-3.4-3.4-4.2 4.2-1-1 4.2-4.2-3.4-3.4 2-2 2.8.8z" />
    </svg>
  );
}

export function ShieldIcon(): JSX.Element {
  return (
    <svg class="nx-plg-svg" viewBox="0 0 20 20" aria-hidden="true">
      <path d="M10 3.2 15.6 5.5v4.5c0 3.4-2.3 5.6-5.6 6.8-3.3-1.2-5.6-3.4-5.6-6.8V5.5z" />
    </svg>
  );
}

export function CopyIcon(): JSX.Element {
  return (
    <svg class="nx-plg-svg" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="7.4" y="7.4" width="8.6" height="8.6" rx="1.6" />
      <path d="M12.6 7.4V5.6A1.6 1.6 0 0 0 11 4H5.6A1.6 1.6 0 0 0 4 5.6V11a1.6 1.6 0 0 0 1.6 1.6h1.8" />
    </svg>
  );
}

export function InstalledNavIcon(): JSX.Element {
  return (
    <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="3.2" y="3.2" width="5.8" height="5.8" rx="1.4" />
      <rect x="11" y="3.2" width="5.8" height="5.8" rx="1.4" />
      <rect x="3.2" y="11" width="5.8" height="5.8" rx="1.4" />
      <rect x="11" y="11" width="5.8" height="5.8" rx="1.4" />
    </svg>
  );
}

export function ViewsNavIcon(): JSX.Element {
  return (
    <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">
      <path d="m10 3.4 6.6 3.5L10 10.4 3.4 6.9z" />
      <path d="M3.4 10.2 10 13.7l6.6-3.5M3.4 13.4 10 16.9l6.6-3.5" />
    </svg>
  );
}

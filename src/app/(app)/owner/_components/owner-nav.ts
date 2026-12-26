export interface OwnerNavItem {
  slug: string;
  label: string;
  href: string;
  built: boolean;
}

export const OWNER_NAV: OwnerNavItem[] = [
  { slug: "overview", label: "Overview", href: "/owner", built: true },
  { slug: "files", label: "Files & Documents", href: "/owner/files", built: true },
  { slug: "projects", label: "Projects", href: "/owner/projects", built: false },
  { slug: "ai-agents", label: "AI Agents", href: "/owner/ai-agents", built: false },
  { slug: "infrastructure", label: "Infrastructure", href: "/owner/infrastructure", built: false },
  { slug: "ai-models", label: "AI Models & Providers", href: "/owner/ai-models", built: false },
  { slug: "releases", label: "Releases & Approvals", href: "/owner/releases", built: false },
  { slug: "business", label: "Business & Analytics", href: "/owner/business", built: false },
  { slug: "security", label: "Security & Backups", href: "/owner/security", built: false },
  { slug: "activity", label: "Activity History", href: "/owner/activity", built: false },
  { slug: "settings", label: "Settings", href: "/owner/settings", built: false },
];

"use client";
import { useTheme } from "@/context/ThemeContext";

export function ComingSoon({ title }: { title: string }) {
  const { resolvedColors: T } = useTheme();
  return (
    <div
      className="rounded-3xl border p-10 text-center"
      style={{ backgroundColor: "var(--dash-surface)", borderColor: "var(--dash-border)" }}
    >
      <div className="text-xl font-black" style={{ color: T.headerColor }}>{title}</div>
      <p className="mt-2 text-sm" style={{ color: T.textMuted }}>
        Not built yet — this section is a placeholder in the Owner Command
        Center&apos;s initial release. No data is faked here.
      </p>
    </div>
  );
}

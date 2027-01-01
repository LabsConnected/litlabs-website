"use client";
import { FileLibrary } from "./_components/FileLibrary";

export default function OwnerFilesPage() {
  return (
    <div className="flex flex-col gap-4">
      <header className="rounded-3xl border px-5 py-4" style={{ backgroundColor: "var(--dash-surface)", borderColor: "var(--dash-border)" }}>
        <div className="text-[10px] font-black uppercase tracking-[0.24em]" style={{ color: "var(--dash-text-muted)" }}>
          Owner Command Center
        </div>
        <div className="mt-1 text-2xl font-black" style={{ color: "var(--dash-text-primary)" }}>Files &amp; Documents</div>
      </header>
      <FileLibrary />
    </div>
  );
}

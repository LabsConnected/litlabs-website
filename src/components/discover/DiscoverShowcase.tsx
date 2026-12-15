"use client";

/**
 * DiscoverShowcase — published projects, shown off (Larry, 2026-12-13).
 * Cards come from /api/discover/showcase (ready deployments only, no fake
 * projects) with a live scaled preview of the real site, creator profile,
 * open/share/remix, and like/save through the matching feed post.
 */
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Bookmark, ExternalLink, Heart, MapPin, Search, Share2, Sparkles } from "lucide-react";

interface ShowcaseItem {
  projectId: string;
  title: string;
  url: string;
  category: string;
  local: boolean;
  publishedAt: string | null;
  creator: { name: string; username: string | null; avatarUrl: string | null };
  postId: string | null;
  counts: { likes: number; saves: number; shares: number };
}

const FILTERS = ["all", "trending", "local"] as const;

export default function DiscoverShowcase() {
  const [items, setItems] = useState<ShowcaseItem[] | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("all");
  const [category, setCategory] = useState("all");
  const [acted, setActed] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    fetch("/api/discover/showcase", { credentials: "include", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { items: [] }))
      .then((data) => { if (!cancelled) setItems(Array.isArray(data.items) ? data.items : []); })
      .catch(() => { if (!cancelled) setItems([]); });
    return () => { cancelled = true; };
  }, []);

  const categories = useMemo(
    () => ["all", ...[...new Set((items ?? []).map((i) => i.category))].sort()],
    [items],
  );
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = (items ?? []).filter((i) =>
      (filter !== "local" || i.local) &&
      (category === "all" || i.category === category) &&
      (!q || `${i.title} ${i.creator.name} ${i.category}`.toLowerCase().includes(q)),
    );
    if (filter === "trending") {
      list = [...list].sort((a, b) =>
        (b.counts.likes + b.counts.saves * 2 + b.counts.shares * 3) -
        (a.counts.likes + a.counts.saves * 2 + a.counts.shares * 3));
    }
    return list;
  }, [items, query, filter, category]);

  async function act(item: ShowcaseItem, kind: "like" | "save" | "share") {
    if (kind === "share") {
      try { await navigator.share({ title: item.title, url: item.url }); }
      catch { await navigator.clipboard?.writeText(item.url).catch(() => {}); }
      if (item.postId) void fetch(`/api/posts/${item.postId}/share`, { method: "POST", credentials: "include" });
      setActed((s) => ({ ...s, [item.projectId]: "Link shared" }));
      return;
    }
    if (!item.postId) { setActed((s) => ({ ...s, [item.projectId]: "Share it to Discover first" })); return; }
    const res = await fetch(`/api/posts/${item.postId}/${kind}`, { method: "POST", credentials: "include" }).catch(() => null);
    setActed((s) => ({ ...s, [item.projectId]: res?.ok ? (kind === "like" ? "Liked" : "Saved") : "Sign in to do that" }));
  }

  return (
    <section aria-label="Published projects" className="mb-6" data-testid="discover-showcase">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-base font-black">Published projects</h2>
        <span className="text-xs opacity-60">Real sites people built and published with LiTT</span>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="relative min-w-44 flex-1 sm:max-w-64">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 opacity-50" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search projects or creators"
            aria-label="Search published projects"
            className="min-h-11 w-full rounded-full border border-white/15 bg-white/5 py-2 pl-9 pr-3 text-sm outline-none" />
        </label>
        {FILTERS.map((f) => (
          <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}
            className={`min-h-11 rounded-full px-4 text-sm font-bold capitalize ${filter === f ? "bg-emerald-400 text-black" : "bg-white/5"}`}>
            {f === "all" ? "All" : f}
          </button>
        ))}
        <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Project category"
          className="min-h-11 rounded-full border border-white/15 bg-black px-3 text-sm capitalize">
          {categories.map((c) => <option key={c} value={c}>{c === "all" ? "All categories" : c}</option>)}
        </select>
      </div>

      {items === null ? (
        <p className="py-6 text-sm opacity-60">Loading published projects…</p>
      ) : visible.length === 0 ? (
        <div className="rounded-2xl border border-white/10 p-5 text-sm opacity-80">
          No published projects here yet. Publish a site in Studio and it shows up on Discover automatically.
          <Link href="/studio" className="ml-2 font-bold underline">Open Studio</Link>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {visible.map((item) => (
            <article key={item.projectId} className="overflow-hidden rounded-2xl border border-white/10 bg-white/[0.03]">
              <div className="relative h-44 overflow-hidden bg-black">
                <iframe title={`${item.title} preview`} src={item.url} loading="lazy" tabIndex={-1}
                  className="pointer-events-none absolute left-0 top-0 h-[704px] w-[1280px] origin-top-left"
                  style={{ transform: "scale(0.34)" }} sandbox="allow-scripts allow-same-origin" />
                {item.local && (
                  <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-1 text-[11px] font-bold">
                    <MapPin size={11} /> Local
                  </span>
                )}
              </div>
              <div className="p-4">
                <h3 className="truncate text-[15px] font-black">{item.title}</h3>
                <p className="mt-0.5 text-xs capitalize opacity-60">{item.category}</p>
                {item.creator.username ? (
                  <Link href={`/u/${item.creator.username}`} className="mt-2 inline-flex min-h-8 items-center gap-2 text-sm font-bold underline-offset-4 hover:underline">
                    {item.creator.avatarUrl && <img src={item.creator.avatarUrl} alt="" className="h-6 w-6 rounded-full object-cover" />}
                    {item.creator.name}
                  </Link>
                ) : <p className="mt-2 text-sm font-bold">{item.creator.name}</p>}
                <div className="mt-3 flex flex-wrap gap-2">
                  <a href={item.url} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-emerald-400 px-4 text-sm font-black text-black">
                    <ExternalLink size={15} /> Open
                  </a>
                  <button type="button" onClick={() => void act(item, "like")} aria-label={`Like ${item.title}`}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-white/5 px-3 text-sm font-bold">
                    <Heart size={15} /> {item.counts.likes}
                  </button>
                  <button type="button" onClick={() => void act(item, "save")} aria-label={`Save ${item.title}`}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-white/5 px-3 text-sm font-bold">
                    <Bookmark size={15} /> {item.counts.saves}
                  </button>
                  <button type="button" onClick={() => void act(item, "share")} aria-label={`Share ${item.title}`}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-white/5 px-3 text-sm font-bold">
                    <Share2 size={15} /> Share
                  </button>
                  <Link href={`/studio?prompt=${encodeURIComponent(`Remix a site like "${item.title}" (${item.url}) in my own style`)}`}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-white/5 px-3 text-sm font-bold">
                    <Sparkles size={15} /> Remix
                  </Link>
                </div>
                {acted[item.projectId] && <p className="mt-2 text-xs opacity-70">{acted[item.projectId]}</p>}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

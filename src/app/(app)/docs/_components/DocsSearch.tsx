"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { useTheme } from "@/context/ThemeContext";
import { DOCS_SEARCH_INDEX, type DocsSearchEntry } from "./docs-search-index";

/**
 * Docs search — client-side over the static index generated from the real
 * docs content (docs-search-index.ts). No external service, no cost.
 * Ranked: title match first, then page/group, then snippet text.
 * Keyboard: Ctrl/Cmd+K focuses, arrows move, Enter opens, Escape closes.
 */
export function searchDocs(query: string, limit = 8): DocsSearchEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const scored: { entry: DocsSearchEntry; score: number }[] = [];
  for (const entry of DOCS_SEARCH_INDEX) {
    const title = entry.title.toLowerCase();
    const pageGroup = `${entry.page} ${entry.group}`.toLowerCase();
    const text = entry.text.toLowerCase();
    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      if (title.includes(term)) score += 10;
      else if (pageGroup.includes(term)) score += 4;
      else if (text.includes(term)) score += 2;
      else {
        matchedAll = false;
        break;
      }
    }
    if (matchedAll) {
      // Whole pages rank above their own sections on ties.
      if (!entry.href.includes("#")) score += 1;
      scored.push({ entry, score });
    }
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.entry);
}

export default function DocsSearch() {
  const { resolvedColors: T } = useTheme();
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const results = useMemo(() => searchDocs(query), [query]);
  const showResults = open && query.trim().length > 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const close = () => {
    setOpen(false);
    setActive(0);
  };

  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((a) => Math.min(a + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter" && showResults && results[active]) {
      e.preventDefault();
      close();
      router.push(results[active].href);
    } else if (e.key === "Escape") {
      close();
      inputRef.current?.blur();
    }
  };

  return (
    <div className="relative" data-testid="docs-search">
      <label htmlFor="docs-search-input" className="sr-only">
        Search the documentation
      </label>
      <Search
        size={18}
        aria-hidden
        className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2"
        style={{ color: T.accentColor }}
      />
      <input
        ref={inputRef}
        id="docs-search-input"
        type="text"
        inputMode="search"
        role="combobox"
        aria-expanded={showResults}
        aria-controls="docs-search-results"
        aria-activedescendant={
          showResults && results[active]
            ? `docs-search-option-${active}`
            : undefined
        }
        autoComplete="off"
        placeholder="Search the docs…"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(close, 150)}
        onKeyDown={onInputKey}
        className="w-full rounded-xl border py-3.5 pl-11 pr-20 text-[15px] outline-none"
        style={{
          backgroundColor: T.boxBg,
          borderColor: T.borderColor,
          color: T.headerColor,
        }}
      />
      {query ? (
        <button
          type="button"
          aria-label="Clear search"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setQuery("");
            inputRef.current?.focus();
          }}
          className="absolute right-3 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-lg"
          style={{ color: T.textColor }}
        >
          <X size={16} />
        </button>
      ) : (
        <kbd
          aria-hidden
          className="pointer-events-none absolute right-4 top-1/2 hidden -translate-y-1/2 rounded-md border px-1.5 py-0.5 text-[11px] font-bold opacity-60 sm:block"
          style={{ borderColor: T.borderColor, color: T.textColor }}
        >
          Ctrl K
        </kbd>
      )}

      {showResults && (
        <div
          id="docs-search-results"
          role="listbox"
          aria-label="Documentation search results"
          className="absolute inset-x-0 top-full z-30 mt-2 overflow-hidden rounded-xl border shadow-2xl"
          style={{ backgroundColor: T.boxBg, borderColor: T.borderColor }}
        >
          {results.length === 0 ? (
            <p
              className="px-4 py-4 text-sm leading-relaxed"
              style={{ color: T.textColor }}
              data-testid="docs-search-empty"
            >
              No docs match “{query.trim()}”. Try “preview”, “deploy”,
              “terminal”, or “approval”.
            </p>
          ) : (
            <ul className="max-h-[60vh] divide-y overflow-y-auto" style={{ borderColor: T.borderColor }}>
              {results.map((entry, i) => (
                <li key={entry.href} style={{ borderColor: T.borderColor }}>
                  <Link
                    id={`docs-search-option-${i}`}
                    role="option"
                    aria-selected={i === active}
                    href={entry.href}
                    onMouseEnter={() => setActive(i)}
                    onClick={close}
                    className="block px-4 py-3"
                    style={{
                      backgroundColor:
                        i === active ? `${T.accentColor}14` : "transparent",
                    }}
                  >
                    <span
                      className="block text-[10px] font-black uppercase tracking-[0.2em]"
                      style={{ color: T.accentColor }}
                    >
                      {entry.group} · {entry.page}
                    </span>
                    <span
                      className="mt-0.5 block text-sm font-bold"
                      style={{ color: T.headerColor }}
                    >
                      {entry.title}
                    </span>
                    <span
                      className="mt-0.5 block text-[13px] leading-relaxed opacity-70"
                      style={{ color: T.textColor }}
                    >
                      {entry.text}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

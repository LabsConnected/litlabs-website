import "server-only";

/**
 * Image resolution for the static-site visual enrichment pass.
 *
 * Provider chain — every entry is free by construction; nothing here ever
 * hits a paid provider:
 *   1. Pexels stock search   (PEXELS_API_KEY — free tier, professional photography)
 *   2. Pixabay               (PIXABAY_API_KEY — free tier, commercial, no attribution)
 *   3. Openverse             (no key — CC-licensed real photography, commercial-safe)
 *   4. Wikimedia Commons     (no key — CC/PD real photography with provider
 *                             title/description/categories; the lane that
 *                             keeps supply alive when Openverse's anonymous
 *                             quota is exhausted, staging 2026-12-30)
 *   5. LoremFlickr           (no key — real CC-licensed Flickr photos by keyword)
 *
 * REAL PHOTOGRAPHY ONLY (Larry ruling 2026-12-12): AI-generated imagery
 * is out of site builds entirely — no generator lane, not even as a
 * last resort. When no real photo resolves, the slot returns null and
 * the caller ships its honest labeled placeholder, never a fake.
 *
 * RELEVANCE GATE (2026-11-28): candidates from the metadata-carrying
 * providers (Pexels alt text, Openverse title/tags) are scored against
 * the slot topic by ./relevance and only on-topic candidates resolve.
 * Picsum — the old final floor — is keyword-agnostic BY DESIGN (any seed
 * yields a valid but random photo), which is exactly how a hot-spring
 * picture landed in a bike-shop gallery; it is therefore no longer in
 * the chain. When every on-topic source flakes, the slot resolves to
 * null and the caller degrades to its honest placeholder + reporting
 * instead of an off-topic photo.
 *
 * Returns the first publicly-fetchable ON-TOPIC URL. Callers download +
 * save via insertAssetFromUrl, which validates the payload before it
 * ever reaches the workspace.
 */

import { metadataRelevanceScorer, type ImageCandidateSignals } from "./relevance";

export interface ResolvedImage {
  url: string;
  provider: string;
  attribution: string | null;
  /**
   * Gallery verification (2026-12-19): the winning candidate's OWN
   * provider description, carried so the placement layer can check
   * the photo against the label it will actually carry on the page
   * (see ./gallery-verification) — resolve-time scoring alone judged
   * it against whatever query variant produced it, including the
   * callers' degraded fallback queries. Absent when the provider
   * returns no description (LoremFlickr): such a photo cannot be
   * verified, and the field's absence says so honestly.
   */
  signals?: ImageCandidateSignals;
}

/** One provider-lane outcome for run evidence: "unconfigured" means the
 *  provider's credential env was absent (never attempted); "failed" means
 *  it was probed and did not yield a fetchable image. */
export type ProviderAttempt = {
  provider: string;
  status: "resolved" | "failed" | "unconfigured";
};

const PROBE_TIMEOUT_MS = 12_000;
const PEXELS_API_URL = "https://api.pexels.com/v1/search";
const PIXABAY_API_URL = "https://pixabay.com/api/";
const OPENVERSE_API_URL = "https://api.openverse.org/v1/images/";
const LOREMFLICKR_BASE = "https://loremflickr.com";
const COMMONS_API_URL = "https://commons.wikimedia.org/w/api.php";

function sanitizeKeywords(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s,]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length > 2)
    .slice(0, 6)
    .join(",");
}

/** Stock-vocabulary substitutions: providers label photos "vet",
 *  "checkup", "dog" — slot subjects say "veterinarian examining
 *  puppy" (2026-12-13 dog proof, consistent provider misses). */
const QUERY_SYNONYMS: Record<string, string> = {
  veterinarian: "vet",
  examining: "checkup",
  examination: "checkup",
  puppy: "dog",
  kitten: "cat",
  portrait: "",
  after: "",
  before: "",
  freshly: "",
  happy: "",
  fluffy: "",
};

/**
 * Query variants for one slot, strictest first: the full subject, its
 * stock-vocabulary substitution, head/tail reductions, and the bare
 * subject token. Every variant's candidates are still relevance-scored
 * against the ORIGINAL slot topic, so variants widen recall only —
 * never admit off-topic photos. Distinct gallery slots need distinct
 * photos: broader variants give each slot its own candidate pool
 * instead of every slot collapsing onto the one photo that matched.
 */
export function queryVariants(keywords: string): string[] {
  const tokens = keywords.replace(/,/g, " ").toLowerCase().split(/\s+/).filter(Boolean);
  const substituted = tokens.map((t) => QUERY_SYNONYMS[t] ?? t).filter(Boolean).join(" ");
  const subject = tokens.find((t) =>
    ["dog", "puppy", "cat", "kitten", "pet", "horse", "bird", "fish"].includes(t),
  );
  const subjectToken = subject === "puppy" ? "dog" : subject === "kitten" ? "cat" : subject;
  const variants = [
    tokens.join(" "),
    substituted,
    tokens.slice(0, 3).join(" "),
    tokens.slice(-2).join(" "),
    subjectToken && substituted ? `${substituted.split(" ")[0]} ${subjectToken}` : "",
    subjectToken ?? "",
    tokens[tokens.length - 1] ?? "",
  ];
  return variants.filter((v, i, arr) => v && arr.indexOf(v) === i).slice(0, 6);
}

/** Retryable upstream condition — worth one more attempt before
 *  disqualifying the provider. Definitive answers (4xx other than
 *  402/408/429, non-image payloads) are permanent, never retried.
 *  402 is transient here on purpose: free hosts intermittently answer
 *  402 for identical requests (observed 2026-11-10), so one paid-gate
 *  blip must not kill the lane for the whole slot. */
type ProbeOutcome = "ok" | "transient" | "permanent";

function probeOutcome(resp: Response | null): ProbeOutcome {
  if (!resp) return "transient";
  if (resp.ok && (resp.headers.get("content-type") ?? "").startsWith("image/")) return "ok";
  if (resp.status === 402 || resp.status === 408 || resp.status === 429 || resp.status >= 500) return "transient";
  return "permanent";
}

function isTransientStatus(status: number): boolean {
  return status === 402 || status === 408 || status === 429 || status >= 500;
}

/** Per-attempt signal: the probe's own timeout, cut short by the caller's
 *  overall enrichment deadline when one is given. Without the overall
 *  signal a stalled provider can burn the full probe timeout on every
 *  attempt — and the caller retries across providers, so the total is
 *  unbounded (CI #820: the resume loop hung past vitest's 5s timeout).
 *  AbortSignal.any is NOT used here on purpose: jsdom (the test env)
 *  does not implement it, so combine manually with an AbortController. */
function fetchSignal(overall?: AbortSignal): AbortSignal {
  const perAttempt = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  if (!overall) return perAttempt;
  if (overall.aborted || perAttempt.aborted) {
    const already = new AbortController();
    already.abort();
    return already.signal;
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  perAttempt.addEventListener("abort", onAbort, { once: true });
  overall.addEventListener("abort", onAbort, { once: true });
  return controller.signal;
}

/** Probe a candidate URL — a HEAD or ranged GET that must come back 200.
 *  One immediate retry on transient failures: a dropped connection or
 *  single-request 503 must not disqualify an otherwise healthy provider;
 *  a blip lasting longer falls through to the next provider as before. */
async function probe(url: string, overall?: AbortSignal): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (overall?.aborted) return false;
    let resp: Response | null = null;
    try {
      resp = await fetch(url, {
        method: "GET",
        headers: { Range: "bytes=0-512" },
        signal: fetchSignal(overall),
        redirect: "follow",
      });
    } catch {
      resp = null;
    }
    const outcome = probeOutcome(resp);
    if (outcome === "ok") return true;
    if (outcome === "permanent") return false;
  }
  return false;
}

interface PexelsPhoto {
  src?: { large?: string; large2x?: string; original?: string };
  photographer?: string;
  alt?: string;
}

/** One Pexels search request (with the shared transient retry).
 *  Returns the raw photo list, or null when the query failed. */
async function fetchPexelsPhotos(
  query: string,
  key: string,
  overall?: AbortSignal,
): Promise<PexelsPhoto[] | null> {
  const url = new URL(PEXELS_API_URL);
  url.searchParams.set("query", query);
  url.searchParams.set("per_page", "15");
  url.searchParams.set("orientation", "landscape");
  let resp: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (overall?.aborted) return null;
    try {
      resp = await fetch(url, {
        headers: { Authorization: key },
        signal: fetchSignal(overall),
      });
    } catch {
      resp = null;
    }
    if (resp !== null && !isTransientStatus(resp.status)) break;
  }
  if (!resp?.ok) return null;
  const data = (await resp.json()) as { photos?: PexelsPhoto[] };
  return data.photos ?? [];
}

async function tryPexels(
  keywords: string,
  seed: number,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage | null> {
  const key = process.env.PEXELS_API_KEY?.trim();
  if (!key) {
    attempts?.push({ provider: "pexels", status: "unconfigured" });
    return null;
  }
  if (overall?.aborted) return null;
  for (const query of queryVariants(keywords).slice(0, 3)) {
   if (overall?.aborted) return null;
   try {
    const photos = await fetchPexelsPhotos(query, key, overall);
    if (!photos) continue;
    // Relevance gate: score every returned photo's alt text against the
    // slot topic and take the best-scoring candidate that passes. Skip
    // results whose URL was already resolved this run — a repeated photo
    // would fail the content-hash dedupe downstream anyway. If nothing
    // passes, the provider counts as failed for this slot and the chain
    // falls through instead of shipping an off-topic photo.
    const accepted: Array<{ url: string; photographer?: string; score: number; alt?: string }> = [];
    for (const p of photos) {
      const u = p.src?.large2x ?? p.src?.large ?? p.src?.original;
      if (!u || avoidUrls?.has(u)) continue;
      const verdict = await metadataRelevanceScorer.score(keywords, {
        altText: p.alt,
        url: u,
      });
      if (verdict.accept) accepted.push({ url: u, photographer: p.photographer, score: verdict.score, alt: p.alt });
    }
    if (accepted.length === 0) continue;
    // Seed-rotate among near-best candidates so distinct slots with
    // similar subjects land on distinct photos, not the same winner.
    accepted.sort((a, b) => b.score - a.score);
    const pool = accepted.filter((c) => c.score >= accepted[0].score - 0.01);
    const best = pool[Math.abs(seed) % pool.length];
    attempts?.push({ provider: "pexels", status: "resolved" });
    return {
      url: best.url,
      provider: "pexels",
      attribution: best.photographer ? `Photo by ${best.photographer} on Pexels` : "Pexels",
      signals: { altText: best.alt, url: best.url },
    };
   } catch {
    continue;
   }
  }
  attempts?.push({ provider: "pexels", status: "failed" });
  return null;
}

interface PixabayHit {
  largeImageURL?: string;
  webformatURL?: string;
  tags?: string;
  user?: string;
  type?: string;
  isAiGenerated?: boolean;
}

/**
 * Pixabay (pixabay.com/api) — free tier, commercial use, attribution
 * not required (Larry approval 2026-12-24; Pexels key issuance was
 * paused, so this is the second keyed lane). Terms that shape this
 * code: photo-only + safesearch filters keep illustrations out of
 * subject slots, but they do NOT keep AI stock out — Pixabay serves
 * AI-generated hits inside the photo category, flagged per hit as
 * isAiGenerated, and those are rejected below (real-photography
 * rule). Permanent hotlinking is prohibited, which the existing
 * enrich placement already honors by downloading every resolved URL
 * into project assets; API responses must be cached 24 hours —
 * bounded process-local cache below (expired entries evicted, entry
 * count capped oldest-first, so distinct searches cannot retain
 * hits for the worker's whole lifetime; a restart simply re-asks,
 * inside the 100 req/min free limit).
 */
const PIXABAY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PIXABAY_CACHE_MAX_ENTRIES = 100;
const pixabayCache = new Map<string, { expires: number; hits: PixabayHit[] }>();

/** Evict expired entries, then oldest-first down to the entry cap.
 *  Map order is insertion order; cache hits refresh an entry's
 *  position (without extending its TTL), so the front of the map is
 *  the least recently used search. */
function prunePixabayCache(now: number): void {
  for (const [cacheKey, entry] of pixabayCache) {
    if (entry.expires <= now) pixabayCache.delete(cacheKey);
  }
  while (pixabayCache.size > PIXABAY_CACHE_MAX_ENTRIES) {
    const oldest = pixabayCache.keys().next().value;
    if (oldest === undefined) break;
    pixabayCache.delete(oldest);
  }
}

async function fetchPixabayPhotos(
  query: string,
  key: string,
  overall?: AbortSignal,
): Promise<PixabayHit[] | null> {
  const cacheKey = query.toLowerCase();
  prunePixabayCache(Date.now());
  const cached = pixabayCache.get(cacheKey);
  if (cached) {
    // Refresh recency for oldest-first eviction; the 24h expiry is
    // NOT extended — TTL runs from the original API response.
    pixabayCache.delete(cacheKey);
    pixabayCache.set(cacheKey, cached);
    return cached.hits;
  }
  const url = new URL(PIXABAY_API_URL);
  url.searchParams.set("key", key);
  url.searchParams.set("q", query);
  url.searchParams.set("image_type", "photo");
  url.searchParams.set("safesearch", "true");
  url.searchParams.set("orientation", "horizontal");
  url.searchParams.set("per_page", "20");
  let resp: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (overall?.aborted) return null;
    try {
      resp = await fetch(url, { signal: fetchSignal(overall) });
    } catch {
      resp = null;
    }
    if (resp !== null && !isTransientStatus(resp.status)) break;
  }
  if (!resp?.ok) return null;
  const data = (await resp.json()) as { hits?: PixabayHit[] };
  const hits = (data.hits ?? []).filter(
    (h) =>
      h.isAiGenerated !== true &&
      (h.type === undefined || h.type === "photo") &&
      (h.largeImageURL || h.webformatURL),
  );
  prunePixabayCache(Date.now());
  pixabayCache.delete(cacheKey);
  pixabayCache.set(cacheKey, { expires: Date.now() + PIXABAY_CACHE_TTL_MS, hits });
  prunePixabayCache(Date.now());
  return hits;
}

function pixabaySignals(h: PixabayHit, url: string): ImageCandidateSignals {
  return {
    altText: h.tags,
    tags: (h.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean),
    url,
  };
}

function pixabayImage(h: PixabayHit, url: string): ResolvedImage {
  return {
    url,
    provider: "pixabay",
    attribution: h.user ? `Photo by ${h.user} on Pixabay` : "Pixabay",
    signals: pixabaySignals(h, url),
  };
}

async function tryPixabay(
  keywords: string,
  seed: number,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage | null> {
  const key = process.env.PIXABAY_API_KEY?.trim();
  if (!key) {
    attempts?.push({ provider: "pixabay", status: "unconfigured" });
    return null;
  }
  if (overall?.aborted) return null;
  for (const query of queryVariants(keywords).slice(0, 3)) {
    if (overall?.aborted) return null;
    try {
      const hits = await fetchPixabayPhotos(query, key, overall);
      if (!hits) continue;
      const accepted: Array<{ img: ResolvedImage; score: number }> = [];
      for (const h of hits) {
        const u = h.largeImageURL ?? h.webformatURL;
        if (!u || avoidUrls?.has(u)) continue;
        const verdict = await metadataRelevanceScorer.score(keywords, pixabaySignals(h, u));
        if (verdict.accept) accepted.push({ img: pixabayImage(h, u), score: verdict.score });
      }
      if (accepted.length === 0) continue;
      accepted.sort((a, b) => b.score - a.score);
      const pool = accepted.filter((c) => c.score >= accepted[0].score - 0.01);
      attempts?.push({ provider: "pixabay", status: "resolved" });
      return pool[Math.abs(seed) % pool.length].img;
    } catch {
      continue;
    }
  }
  attempts?.push({ provider: "pixabay", status: "failed" });
  return null;
}

interface OpenverseResult {
  url?: string;
  title?: string;
  creator?: string;
  license?: string;
  license_version?: string;
  license_url?: string;
  tags?: Array<{ name?: string } | string>;
}

/**
 * Openverse (api.openverse.org) — CC-licensed real photography, no API key.
 * `license_type=commercial` excludes NC/ND licenses up front so every
 * result is safe to ship in a paid product; `size=large` keeps downloads
 * comfortably above the >8KB acceptance floor. The `seed` rotates which
 * result is picked so repeated calls for one topic don't collide.
 */
async function tryOpenverse(
  keywords: string,
  seed: number,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage | null> {
  if (overall?.aborted) return null;
  // Query variants, strictest first: the full keyword string, then the
  // leading tokens. Stock metadata rarely carries every body-copy token
  // the floor extracts ("coffee roast espresso beans cafe menu detail"),
  // and Openverse AND-ranks on the whole query — the full string
  // returned 1 result where "coffee" alone returns 10 (verified live
  // 2026-12-01). Each variant's candidates are still relevance-scored
  // against THAT variant's tokens, so a reduced query can only widen
  // recall for the dominant subject, never admit off-topic images.
  const variants = queryVariants(keywords);
  for (const query of variants) {
    const picked = await tryOpenverseQuery(query, keywords, seed, overall, avoidUrls);
    if (overall?.aborted) return null;
    if (picked) {
      attempts?.push({ provider: "openverse", status: "resolved" });
      return picked;
    }
  }
  attempts?.push({ provider: "openverse", status: "failed" });
  return null;
}

/** Openverse anonymous quota (staging 2026-12-30): no PEXELS/PIXABAY
 *  key is configured on staging, so Openverse anonymous was the only
 *  metadata lane — and its shared-IP quota answers 429, collapsing
 *  gallery supply run over run (3 -> 0 -> 1 photos) while every slot
 *  re-asked every query variant with a transient retry, burning the
 *  enrichment deadline. Successful searches are cached (Openverse
 *  encourages caching) and a 429 cools the lane down process-wide so
 *  later slots fall through to Commons immediately instead of
 *  re-probing a quota that will not reset inside one build. */
const OPENVERSE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const OPENVERSE_COOLDOWN_MS = 5 * 60 * 1000;
const openverseCache = new Map<string, { expires: number; results: OpenverseResult[] }>();
let openverseCooldownUntil = 0;

/** One Openverse search request (with the shared transient retry),
 *  pre-filtered to fetchable, licensed results. Null on failure. */
async function fetchOpenverseResults(
  query: string,
  overall?: AbortSignal,
): Promise<OpenverseResult[] | null> {
  const cacheKey = query.toLowerCase();
  const cached = openverseCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.results;
  if (Date.now() < openverseCooldownUntil) return null;
  const url = new URL(OPENVERSE_API_URL);
  url.searchParams.set("q", query);
  url.searchParams.set("license_type", "commercial");
  url.searchParams.set("size", "large");
  url.searchParams.set("page_size", "20");
  let resp: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (overall?.aborted) return null;
    try {
      resp = await fetch(url, { signal: fetchSignal(overall) });
    } catch {
      resp = null;
    }
    if (resp?.status === 429) {
      // Quota, not a blip: no retry, cool the lane down.
      openverseCooldownUntil = Date.now() + OPENVERSE_COOLDOWN_MS;
      return null;
    }
    if (resp !== null && !isTransientStatus(resp.status)) break;
  }
  if (!resp?.ok) return null;
  const data = (await resp.json()) as { results?: OpenverseResult[] };
  const results = (data.results ?? []).filter(
    (r) => typeof r.url === "string" && r.url.startsWith("https://") && r.license,
  );
  if (openverseCache.size >= 100) {
    const oldest = openverseCache.keys().next().value;
    if (oldest !== undefined) openverseCache.delete(oldest);
  }
  openverseCache.set(cacheKey, { expires: Date.now() + OPENVERSE_CACHE_TTL_MS, results });
  return results;
}

function openverseAttribution(r: OpenverseResult): string {
  const license = [r.license, r.license_version].filter(Boolean).join(" ");
  return (
    `${license ? `${license} — ` : ""}${r.title || "image"}` +
    `${r.creator ? ` by ${r.creator}` : ""} (openverse.org)`
  );
}

function openverseSignals(r: OpenverseResult): ImageCandidateSignals {
  return {
    title: r.title,
    tags: (r.tags ?? [])
      .map((t) => (typeof t === "string" ? t : (t.name ?? "")))
      .filter(Boolean),
    url: r.url!,
  };
}

async function tryOpenverseQuery(
  query: string,
  topicKeywords: string,
  seed: number,
  overall?: AbortSignal,
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage | null> {
  try {
    const results = await fetchOpenverseResults(query, overall);
    if (!results || results.length === 0) return null;
    // Rotate by seed, skipping URLs already resolved this run — and gate
    // on relevance: Openverse titles/tags are the provider's own topic
    // labels, so a candidate that doesn't match the slot topic is
    // skipped for the next one in rotation instead of landing off-topic.
    const start = Math.abs(seed) % results.length;
    let picked: OpenverseResult | undefined;
    for (let i = 0; i < results.length; i++) {
      const candidate = results[(start + i) % results.length];
      if (avoidUrls?.has(candidate.url!)) continue;
      const tags = (candidate.tags ?? [])
        .map((t) => (typeof t === "string" ? t : (t.name ?? "")))
        .filter(Boolean);
      // FR-093: score against the ORIGINAL slot topic, not the degraded
      // query variant — variants widen recall only.
      const verdict = await metadataRelevanceScorer.score(topicKeywords, {
        title: candidate.title,
        tags,
        url: candidate.url,
      });
      if (verdict.accept) {
        picked = candidate;
        break;
      }
    }
    if (!picked) return null;
    return {
      url: picked.url!,
      provider: "openverse",
      attribution: openverseAttribution(picked),
      signals: openverseSignals(picked),
    };
  } catch {
    return null;
  }
}

function loremFlickrUrl(keywords: string, seed: number): string {
  const kw = sanitizeKeywords(keywords) || "photo";
  return `${LOREMFLICKR_BASE}/1600/900/${encodeURIComponent(kw)}?lock=${seed}`;
}


/**
 * Resolve one image slot to a fetchable URL. `seed` dedupes identical
 * keywords so two "coffee" slots don't return the same photo. Network
 * failures degrade to the next provider — never throws.
 *
 * `exclude` skips providers the caller already tried and whose DOWNLOAD
 * failed after a successful probe — a provider that serves a broken or
 * oversized payload must not be re-selected for the same slot.
 *
 * `avoidUrls` skips candidate URLs the caller already resolved this run,
 * preventing duplicate photos across slots/gallery fills.
 */
export async function resolveSlotImage(
  keywords: string,
  seed: number,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  exclude?: ReadonlySet<string>,
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage | null> {
  const kw = keywords.trim() || "professional photography";
  if (overall?.aborted) return null;

  if (!exclude?.has("pexels")) {
    const pexels = await tryPexels(kw, seed, overall, attempts, avoidUrls);
    if (pexels) return pexels;
    if (overall?.aborted) return null;
  }

  if (!exclude?.has("pixabay")) {
    const pixabay = await tryPixabay(kw, seed, overall, attempts, avoidUrls);
    if (pixabay) return pixabay;
    if (overall?.aborted) return null;
  }

  if (!exclude?.has("openverse")) {
    const openverse = await tryOpenverse(kw, seed, overall, attempts, avoidUrls);
    if (openverse) return openverse;
    if (overall?.aborted) return null;
  }

  if (!exclude?.has("wikimedia")) {
    const commons = await collectCommonsCandidates(kw, overall, attempts, avoidUrls);
    if (commons.length > 0) return commons[Math.abs(seed) % commons.length];
    if (overall?.aborted) return null;
  }

  // Final real-photo fallback — probe before committing so a flaky host
  // can't write a broken reference into the site. LoremFlickr constructs
  // its URL from the slot keywords, so it is on-topic by construction.
  // There is NO AI-generator backstop (Larry ruling 2026-12-12): when
  // every real-photo source fails, the slot resolves null and the
  // caller ships its honest labeled placeholder. Picsum is NOT here
  // anymore either: it is keyword-agnostic by design and the relevance
  // gate rejects it by policy — recorded as failed so the run evidence
  // shows the floor was removed on purpose, not lost to an outage.
  // Reduced variants too: LoremFlickr AND-matches its keyword list, so
  // a four-token subject often 500s where "dog,grooming" resolves.
  const candidates: Array<{ url: string; provider: string }> = queryVariants(kw)
    .slice(0, 4)
    .map((variant, i) => ({ url: loremFlickrUrl(variant, seed + i * 101), provider: "loremflickr" }));
  for (const c of candidates) {
    if (overall?.aborted) return null;
    if (exclude?.has(c.provider)) continue;
    if (avoidUrls?.has(c.url)) continue;
    const ok = await probe(c.url, overall);
    attempts?.push({ provider: c.provider, status: ok ? "resolved" : "failed" });
    if (ok) {
      return { url: c.url, provider: c.provider, attribution: null };
    }
  }
  if (!exclude?.has("picsum")) {
    attempts?.push({ provider: "picsum", status: "failed" });
  }
  return null;
}

// ─── Candidate lists (run-6 yield fix, 2026-12-20) ───────────────────
//
// resolveSlotImage collapses each provider's result list to ONE pick
// (seed-rotated among near-best recall scores) and discards the rest.
// The placement layer's gallery verification (a stricter bar than
// recall) then had at most three shots per slot — the initial pick
// plus two full re-resolves — at finding a photo whose own
// description covers its label. Run 6's dog-grooming build starved
// exactly there: Pexels returns 15 photos per query, several of which
// would verify, but the pipeline only ever offered the slot three of
// them, chosen by recall score rather than by the placement bar.
// These collectors return the full accepted list (same relevance
// gate, same providers, same free-only chain) so the caller can
// verify-then-download: check every candidate's description against
// the label FIRST, download only a verified one. Nothing here lowers
// any bar — the recall gate is identical; only the discard is gone.

const MAX_SLOT_CANDIDATES = 10;

interface CommonsPage {
  title?: string;
  categories?: Array<{ title?: string }>;
  imageinfo?: Array<{
    url?: string;
    thumburl?: string;
    width?: number;
    height?: number;
    mime?: string;
    extmetadata?: Record<string, { value?: string } | undefined>;
  }>;
}

/**
 * Wikimedia Commons — free, no key, real photography with the
 * provider's own title, description, and categories to verify
 * against (staging 2026-12-30: with no Pexels/Pixabay key configured
 * and Openverse's anonymous quota answering 429, this is the lane
 * that keeps a requested gallery supplied; LoremFlickr carries no
 * description and is never placed). Commercial-safe licenses only
 * (CC0 / public domain / CC BY / CC BY-SA — never NC or ND), raster
 * photographs only, and the location-archive / artwork / signage
 * shapes Commons is full of are excluded before relevance scoring;
 * the placement verifier still judges every candidate against its
 * label exactly as it judges Pexels/Openverse candidates.
 */
const COMMONS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const commonsCache = new Map<string, { expires: number; pages: CommonsPage[] }>();
const COMMONS_EXCLUDE_RE =
  /\b(geograph|painting|artwork|museum|graffiti|logo|poster|engraving|illustration|drawing|sculpture|statue|storefront|shopfront|signage|canvas|watercolou?r|etching|woodcut|lithograph|sketch|cartoon|rcin)\b|oil on|royal collection/i;
const COMMONS_CATEGORY_NOISE_RE =
  /^(cc[- ]|gfdl|fal$|license|files |images |photographs taken|self-published|taken with|flickr|.*photographed in|.*images by|.*missing|artworks|featured pictures|quality images|valued images)/i;

function stripCommonsHtml(raw: string | undefined, cap: number): string {
  if (!raw) return "";
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, cap);
}

async function fetchCommonsPages(
  query: string,
  overall?: AbortSignal,
  offset = 0,
): Promise<CommonsPage[] | null> {
  const cacheKey = `${query.toLowerCase()}@${offset}`;
  const cached = commonsCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.pages;
  const url = new URL(COMMONS_API_URL);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", query);
  url.searchParams.set("gsrnamespace", "6");
  url.searchParams.set("gsrlimit", "50");
  if (offset > 0) url.searchParams.set("gsroffset", String(offset));
  url.searchParams.set("prop", "imageinfo|categories");
  url.searchParams.set("iiprop", "url|size|mime|extmetadata");
  url.searchParams.set("iiurlwidth", "1600");
  url.searchParams.set("cllimit", "50");
  let resp: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (overall?.aborted) return null;
    try {
      resp = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "LiTT/1.0 (https://litlabs.net)" },
        signal: fetchSignal(overall),
      });
    } catch {
      resp = null;
    }
    if (resp !== null && !isTransientStatus(resp.status)) break;
  }
  if (!resp?.ok) return null;
  const data = (await resp.json().catch(() => null)) as {
    query?: { pages?: Record<string, CommonsPage> };
  } | null;
  const pages = Object.values(data?.query?.pages ?? {});
  if (commonsCache.size >= 100) {
    const oldest = commonsCache.keys().next().value;
    if (oldest !== undefined) commonsCache.delete(oldest);
  }
  commonsCache.set(cacheKey, { expires: Date.now() + COMMONS_CACHE_TTL_MS, pages });
  return pages;
}

/** Commons search shapes for one subject: the subject's own Commons
 *  category (singular + plural — "Dog grooming", "Coffee shops")
 *  carries the provider's classification as tags, and intitle:
 *  variants catch files named for the subject. Plain multi-word
 *  Commons search ANDs poorly and returns storefront archives, so
 *  it is not used. Bounded to four queries; results are cached. */
const COMMONS_TOKEN_EXPANSIONS: Record<string, string> = {
  groom: "grooming",
  bath: "bathing",
  brush: "brushing",
  trim: "trimming",
  cut: "cutting",
  clean: "cleaning",
  wash: "washing",
  bake: "baking",
  cook: "cooking",
  roof: "roofing",
  paint: "painting",
  repair: "repairing",
  train: "training",
};

function commonsSubjectForms(keywords: string): string[] {
  const variants = queryVariants(keywords).slice(0, 2);
  const subject = variants[0] ?? keywords;
  // Distilled subjects arrive stemmed ("dog groom"); Commons
  // categories and file titles carry the full form ("Dog
  // grooming"). Expand activity tokens before searching or the
  // category query misses the pool entirely.
  const expand = (form: string) =>
    form
      .split(/\s+/)
      .map((t) => COMMONS_TOKEN_EXPANSIONS[t] ?? t)
      .join(" ");
  const expanded = expand(subject);
  const tokens = expanded.split(/\s+/).filter(Boolean);
  // Long slot subjects ("dog grooming bath", "happy groomed dog")
  // name no Commons category; their animal+activity core does
  // ("Dog grooming"). Reduced forms widen recall only — every
  // candidate is still relevance-scored and placement-verified
  // against the full subject.
  const animals = ["dog", "puppy", "cat", "kitten", "pet", "horse", "bird", "fish"];
  const animal = tokens.find((t) => animals.includes(t));
  const activity = tokens.find((t) =>
    Object.values(COMMONS_TOKEN_EXPANSIONS).includes(t),
  );
  const synonymAnimal =
    animal === "puppy" ? "dog" : animal === "kitten" ? "cat" : null;
  return [
    animal && activity ? `${animal} ${activity}` : "",
    synonymAnimal && activity ? `${synonymAnimal} ${activity}` : "",
    expanded,
    tokens.slice(0, 2).join(" "),
    tokens.slice(-2).join(" "),
    subject,
  ].filter((f, i, arr) => f && arr.indexOf(f) === i);
}

function commonsQueries(keywords: string): string[] {
  const forms = commonsSubjectForms(keywords);
  const queries: string[] = [];
  for (const form of forms) {
    // Commons category titles are case-sensitive past the first
    // letter ("Dog grooming", not "Dog Grooming").
    const categoryForm = form.charAt(0).toUpperCase() + form.slice(1);
    if (form.includes(" ")) {
      queries.push(`incategory:"${categoryForm}"`);
      if (!categoryForm.endsWith("s")) queries.push(`incategory:"${categoryForm}s"`);
    }
  }
  for (const form of forms) {
    const formTokens = form.split(/\s+/).filter(Boolean).slice(0, 3);
    if (formTokens.length > 0) {
      queries.push(formTokens.map((t) => `intitle:${t}`).join(" "));
    }
  }
  return queries.filter((q, i, arr) => arr.indexOf(q) === i).slice(0, 6);
}

function commonsCandidate(page: CommonsPage): ResolvedImage | null {
  const info = page.imageinfo?.[0];
  if (!info) return null;
  if (info.mime !== "image/jpeg" && info.mime !== "image/png") return null;
  if ((info.width ?? 0) < 900 || (info.height ?? 0) < 450) return null;
  const url = info.thumburl ?? info.url;
  if (!url || !url.startsWith("https://")) return null;
  const meta = info.extmetadata ?? {};
  const license = stripCommonsHtml(meta.LicenseShortName?.value, 60);
  if (!/^(CC0|Public domain|CC BY(-SA)?(\s|$))/i.test(license)) return null;
  if (/\b(NC|ND)\b/i.test(license)) return null;
  const title = (page.title ?? "").replace(/^File:/i, "").replace(/\.[a-z0-9]+$/i, "").trim();
  let description = stripCommonsHtml(meta.ImageDescription?.value, 400);
  // Flickr-import boilerplate ("TERMS OF USE: You must link…") is not
  // a description of the photo; cut it so its tokens cannot score.
  description = description.split(/TERMS OF USE/i)[0].trim().slice(0, 280);
  if (COMMONS_EXCLUDE_RE.test(`${title} ${description}`)) return null;
  const tags = (page.categories ?? [])
    .map((c) => (c.title ?? "").replace(/^Category:/i, "").trim())
    .filter((t) => t && !COMMONS_CATEGORY_NOISE_RE.test(t))
    .slice(0, 12);
  const artist = stripCommonsHtml(meta.Artist?.value, 80);
  return {
    url,
    provider: "wikimedia",
    attribution: `${license}${artist ? ` — ${artist}` : ""} (Wikimedia Commons)`,
    signals: { title, altText: description || undefined, tags, url },
  };
}

async function collectCommonsCandidates(
  keywords: string,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage[]> {
  const byUrl = new Map<string, { img: ResolvedImage; score: number }>();
  for (const query of commonsQueries(keywords)) {
    if (overall?.aborted) break;
    // Category pools run past one 50-file page and relevance
    // rejects most of the first page (storefronts, show signage);
    // the second page is where the usable supply sits. Cached, so
    // repeat slots pay nothing.
    const offsets = query.startsWith("incategory:") ? [0, 50] : [0];
    let pages: CommonsPage[] = [];
    for (const offset of offsets) {
      try {
        const fetched = await fetchCommonsPages(query, overall, offset);
        if (fetched) pages = [...pages, ...fetched];
      } catch {
        // Lane degrades to whatever pages did land.
      }
    }
    if (pages.length === 0) continue;
    for (const page of pages) {
      const candidate = commonsCandidate(page);
      if (!candidate || avoidUrls?.has(candidate.url) || byUrl.has(candidate.url)) continue;
      // Recall against the full subject OR its reduced core form:
      // the head-noun rule rejects a "Dog grooming" category photo
      // for the slot subject "dog grooming bath" (head: bath) even
      // though placement verification covers 2/3 of that label.
      // Reduced forms widen recall only; placement still verifies
      // against the full label.
      let best = 0;
      for (const form of [keywords, ...commonsSubjectForms(keywords)]) {
        const verdict = await metadataRelevanceScorer.score(form, candidate.signals ?? {});
        if (verdict.accept) best = Math.max(best, verdict.score);
      }
      if (best === 0) continue;
      byUrl.set(candidate.url, { img: candidate, score: best });
    }
  }
  const out = [...byUrl.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SLOT_CANDIDATES)
    .map((c) => c.img);
  attempts?.push({ provider: "wikimedia", status: out.length > 0 ? "resolved" : "failed" });
  return out;
}

async function collectPexelsCandidates(
  keywords: string,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage[]> {
  const key = process.env.PEXELS_API_KEY?.trim();
  if (!key) {
    attempts?.push({ provider: "pexels", status: "unconfigured" });
    return [];
  }
  const byUrl = new Map<string, { img: ResolvedImage; score: number }>();
  for (const query of queryVariants(keywords).slice(0, 3)) {
    if (overall?.aborted) break;
    let photos: PexelsPhoto[] | null = null;
    try {
      photos = await fetchPexelsPhotos(query, key, overall);
    } catch {
      photos = null;
    }
    if (!photos) continue;
    for (const p of photos) {
      const u = p.src?.large2x ?? p.src?.large ?? p.src?.original;
      if (!u || avoidUrls?.has(u) || byUrl.has(u)) continue;
      const verdict = await metadataRelevanceScorer.score(keywords, {
        altText: p.alt,
        url: u,
      });
      if (!verdict.accept) continue;
      byUrl.set(u, {
        score: verdict.score,
        img: {
          url: u,
          provider: "pexels",
          attribution: p.photographer ? `Photo by ${p.photographer} on Pexels` : "Pexels",
          signals: { altText: p.alt, url: u },
        },
      });
    }
  }
  const out = [...byUrl.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SLOT_CANDIDATES)
    .map((c) => c.img);
  attempts?.push({ provider: "pexels", status: out.length > 0 ? "resolved" : "failed" });
  return out;
}

async function collectPixabayCandidates(
  keywords: string,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage[]> {
  const key = process.env.PIXABAY_API_KEY?.trim();
  if (!key) {
    attempts?.push({ provider: "pixabay", status: "unconfigured" });
    return [];
  }
  const byUrl = new Map<string, { img: ResolvedImage; score: number }>();
  for (const query of queryVariants(keywords).slice(0, 3)) {
    if (overall?.aborted) break;
    let hits: PixabayHit[] | null = null;
    try {
      hits = await fetchPixabayPhotos(query, key, overall);
    } catch {
      hits = null;
    }
    if (!hits) continue;
    for (const h of hits) {
      const u = h.largeImageURL ?? h.webformatURL;
      if (!u || avoidUrls?.has(u) || byUrl.has(u)) continue;
      const verdict = await metadataRelevanceScorer.score(keywords, pixabaySignals(h, u));
      if (!verdict.accept) continue;
      byUrl.set(u, { score: verdict.score, img: pixabayImage(h, u) });
    }
  }
  const out = [...byUrl.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SLOT_CANDIDATES)
    .map((c) => c.img);
  attempts?.push({ provider: "pixabay", status: out.length > 0 ? "resolved" : "failed" });
  return out;
}

async function collectOpenverseCandidates(
  keywords: string,
  seed: number,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage[]> {
  const out: ResolvedImage[] = [];
  const seen = new Set<string>();
  for (const query of queryVariants(keywords)) {
    if (overall?.aborted || out.length >= MAX_SLOT_CANDIDATES) break;
    let results: OpenverseResult[] | null = null;
    try {
      results = await fetchOpenverseResults(query, overall);
    } catch {
      results = null;
    }
    if (!results || results.length === 0) continue;
    const start = Math.abs(seed) % results.length;
    for (let i = 0; i < results.length && out.length < MAX_SLOT_CANDIDATES; i++) {
      const candidate = results[(start + i) % results.length];
      const u = candidate.url!;
      if (seen.has(u) || avoidUrls?.has(u)) continue;
      seen.add(u);
      // FR-093: score against the ORIGINAL slot topic, not the
      // degraded query variant — variants widen recall only.
      const verdict = await metadataRelevanceScorer.score(keywords, openverseSignals(candidate));
      if (!verdict.accept) continue;
      out.push({
        url: u,
        provider: "openverse",
        attribution: openverseAttribution(candidate),
        signals: openverseSignals(candidate),
      });
    }
  }
  attempts?.push({ provider: "openverse", status: out.length > 0 ? "resolved" : "failed" });
  return out;
}

/**
 * Every recall-accepted candidate for one slot, best first, across
 * the metadata-carrying providers; LoremFlickr's keyword-constructed
 * URLs (no description — unverifiable by construction) only when no
 * metadata candidate exists at all. The caller verifies each
 * candidate against the slot's label before downloading any of them
 * (see ./gallery-verification). Never throws.
 */
export async function resolveSlotCandidates(
  keywords: string,
  seed: number,
  overall?: AbortSignal,
  attempts?: ProviderAttempt[],
  avoidUrls?: ReadonlySet<string>,
): Promise<ResolvedImage[]> {
  const kw = keywords.trim() || "professional photography";
  if (overall?.aborted) return [];
  try {
    // Runs 15/16 gallery reliability: merge both metadata providers
    // (Pexels first) instead of returning the first non-empty lane —
    // a lane whose candidates all mismatch at placement previously
    // starved the slot while the other lane was never asked.
    const pexels = await collectPexelsCandidates(kw, overall, attempts, avoidUrls);
    if (overall?.aborted) return pexels;
    const pixabay = await collectPixabayCandidates(kw, overall, attempts, avoidUrls);
    if (overall?.aborted) return [...pexels, ...pixabay];
    const openverse = await collectOpenverseCandidates(kw, seed, overall, attempts, avoidUrls);
    if (overall?.aborted) return [...pexels, ...pixabay, ...openverse];
    const commons = await collectCommonsCandidates(kw, overall, attempts, avoidUrls);
    const seen = new Set<string>();
    const merged = [...pexels, ...pixabay, ...openverse, ...commons].filter((c) => {
      if (seen.has(c.url)) return false;
      seen.add(c.url);
      return true;
    });
    if (merged.length > 0 || overall?.aborted) return merged.slice(0, MAX_SLOT_CANDIDATES + 6);
    return queryVariants(kw)
      .slice(0, 4)
      .map((variant, i) => ({
        url: loremFlickrUrl(variant, seed + i * 101),
        provider: "loremflickr",
        attribution: null,
      }))
      .filter((c) => !avoidUrls?.has(c.url));
  } catch {
    return [];
  }
}

/** Test-only: provider caches/cooldown are process state; tests that
 *  stub fetch must start from a clean lane. */
export function __resetResolverCachesForTests(): void {
  openverseCache.clear();
  commonsCache.clear();
  openverseCooldownUntil = 0;
  pixabayCache.clear();
}

import "server-only";

import { validatePlanAgainstPack, topicTokenSet, sharesTopicToken } from "./topic-packs/pack-validation";
import { designFromBrief } from "./brief-design";
import {
  sectionsFromBrief,
  refusedSectionsFromBrief,
  userConstraintsFromBrief,
  sectionMatchesRefused,
  copyMentionsRefused,
  scrubRefusedBookingCopy,
  requestedGalleryPhotoCount,
} from "./brief-sections";
import { formFieldsFromBrief } from "./brief-form-fields";
import {
  parseImageBlueprintSlots,
  stampImageBlueprint,
  validateImageBlueprint,
  type ImageBlueprintSlot,
} from "../studio/image-blueprint";
import {
  extractTimesInText,
  parseBusinessHours,
} from "../business-hours";
import { hoursClaimDaySet, scrubUntraceableFoundingYears } from "../publish/fabrication-guard";

/**
 * Deterministic site composer — the JSON-first generation path for the
 * local small lane.
 *
 * A 1.5B-class model is reliable at short structured output (a plan) and
 * unreliable at thousands of tokens of layout CSS. site.compose moves the
 * fragile part out of the model entirely: the model emits a small
 * validated plan (title, theme, accent, ordered sections with copy), this
 * module assembles a complete styled index.html from a server-side
 * section library and design system, and the write lands through the
 * normal files.write handler — same path guard, destructive-rewrite
 * guard, approval gate, and enrichment pass as any other mutation.
 *
 * The result is a REAL HTML file in the workspace: follow-up edits use
 * files.read/apply_patch on it exactly like hand-written output, and a
 * files.write full-control path remains available — templates accelerate
 * generation, they never lock the user in.
 *
 * Every model-supplied string is HTML-escaped before it enters the
 * document: the composed page cannot carry markup, script, or injected
 * attributes — the plan is data, not HTML.
 */

// ─── Public types ────────────────────────────────────────────────────

export interface SitePlanSection {
  kind: string;
  heading?: string;
  subheading?: string;
  kicker?: string;
  text?: string;
  button?: string;
  cta?: string;
  href?: string;
  image?: string;
  variant?: string;
  items?: Array<Record<string, unknown>>;
  links?: Array<Record<string, unknown>>;
  plans?: Array<Record<string, unknown>>;
  images?: unknown[];
  /** form/booking sections: the field list the visitor fills in. */
  fields?: Array<Record<string, unknown>>;
  /** form/booking flavour: quote | contact | reservation | intake. */
  formKind?: string;
  /** areas sections: town names (alternative to items). */
  towns?: string[];
}

export interface SitePlan {
  title: string;
  description?: string;
  /** Full <title> text when it differs from the brand title (SEO shape). */
  seoTitle?: string;
  theme?: string;
  accentHue?: number;
  nav?: Array<{ label: string; target?: string }>;
  hero?: SitePlanSection;
  sections: SitePlanSection[];
  /**
   * Declared image blueprint for this build. When present it is
   * validated at generation time — duplicate or foreign-project
   * slots fail the plan before anything is composed or placed.
   */
  imageBlueprint?: ImageBlueprintSlot[];
  /** Section kinds the user's brief explicitly refused (2026-12-29).
   *  Stamped by repair/composer from the brief so execution-time
   *  validation and HTML assembly honour the same constraint the
   *  approval card showed. */
  refusedSections?: string[];
  /** Gallery photo count the brief explicitly requested (2026-12-30).
   *  Stamped into the approved plan like refusedSections: on the
   *  approval-resume segment the enrich pass may only see a bare
   *  approve, and without the stamp it bought to the 3-photo floor
   *  while the finale judge held the brief's four. */
  galleryMinPhotos?: number;
  /** The user's own constraints in plain words, for the approval
   *  card's constraint ledger (e.g. "No gallery section"). */
  userConstraints?: string[];
}

export interface SitePlanValidation {
  ok: boolean;
  errors: string[];
  plan?: SitePlan;
}

// ─── Escaping ────────────────────────────────────────────────────────

function esc(value: unknown, maxLen = 400): string {
  // Slice on code points, never code units: a cut through an astral
  // character leaves a lone surrogate that encodeURIComponent and
  // strict parsers reject (PR #1366 round 1).
  const s = [...String(value ?? "")].slice(0, maxLen).join("");
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function slugify(value: string, fallback: string): string {
  const s = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s || fallback;
}

function unesc(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

// ─── Themes ──────────────────────────────────────────────────────────

interface Theme {
  bg: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  muted: string;
  border: string;
  onAccent: string;
  accentHue: number;
  displayFont: string;
  bodyFont: string;
  heroOverlay: string;
}

const THEMES: Record<string, Theme> = {
  light: {
    bg: "#fafaf9", surface: "#ffffff", surfaceAlt: "#f4f4f2",
    text: "#1c1917", muted: "#57534e", border: "#e7e5e4",
    onAccent: "#ffffff", accentHue: 215,
    displayFont: "Georgia,'Times New Roman',serif",
    bodyFont: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    heroOverlay: "linear-gradient(180deg,rgba(0,0,0,.35),rgba(0,0,0,.55))",
  },
  dark: {
    bg: "#0c0c0f", surface: "#16161c", surfaceAlt: "#1e1e26",
    text: "#f4f4f5", muted: "#a1a1aa", border: "#2a2a33",
    onAccent: "#ffffff", accentHue: 260,
    displayFont: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    bodyFont: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    heroOverlay: "linear-gradient(180deg,rgba(0,0,0,.45),rgba(0,0,0,.7))",
  },
  warm: {
    bg: "#fdf8f2", surface: "#fffdfa", surfaceAlt: "#f6ede1",
    text: "#2d2118", muted: "#7a6553", border: "#eaddcf",
    onAccent: "#ffffff", accentHue: 24,
    displayFont: "Georgia,'Times New Roman',serif",
    bodyFont: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    heroOverlay: "linear-gradient(180deg,rgba(40,20,5,.35),rgba(40,20,5,.6))",
  },
  forest: {
    bg: "#f4f7f4", surface: "#ffffff", surfaceAlt: "#e6efe6",
    text: "#16211a", muted: "#4d6353", border: "#d4e0d4",
    onAccent: "#ffffff", accentHue: 150,
    displayFont: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    bodyFont: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    heroOverlay: "linear-gradient(180deg,rgba(5,30,15,.4),rgba(5,30,15,.65))",
  },
  ocean: {
    bg: "#f3f7fa", surface: "#ffffff", surfaceAlt: "#e3edf4",
    text: "#101d26", muted: "#4c6373", border: "#d2dfe8",
    onAccent: "#ffffff", accentHue: 200,
    displayFont: "Georgia,'Times New Roman',serif",
    bodyFont: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    heroOverlay: "linear-gradient(180deg,rgba(5,25,40,.4),rgba(5,25,40,.65))",
  },
  mono: {
    bg: "#ffffff", surface: "#fafafa", surfaceAlt: "#f0f0f0",
    text: "#111111", muted: "#555555", border: "#dddddd",
    onAccent: "#ffffff", accentHue: 0,
    displayFont: "'Courier New',Courier,monospace",
    bodyFont: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    heroOverlay: "linear-gradient(180deg,rgba(0,0,0,.4),rgba(0,0,0,.65))",
  },
};

const THEME_NAMES = Object.keys(THEMES);

const STOP_WORDS = new Set([
  "about", "best", "every", "from", "have", "more", "only", "over",
  "site", "some", "than", "that", "them", "they", "this", "very",
  "when", "where", "which", "with", "your",
]);

// ─── Design system CSS ───────────────────────────────────────────────

function designSystemCss(theme: Theme, accentHue: number): string {
  const accent = `hsl(${accentHue} 70% 45%)`;
  const accentSoft = `hsl(${accentHue} 70% 45% / 0.12)`;
  return `
:root{
  --bg:${theme.bg};--surface:${theme.surface};--surface-alt:${theme.surfaceAlt};
  --text:${theme.text};--muted:${theme.muted};--border:${theme.border};
  --accent:${accent};--accent-soft:${accentSoft};--on-accent:${theme.onAccent};
  --radius:14px;--radius-sm:9px;
  --shadow:0 1px 2px rgba(16,24,40,.06),0 4px 16px rgba(16,24,40,.08);
  --shadow-lg:0 8px 30px rgba(16,24,40,.14);
  --font-display:${theme.displayFont};--font-body:${theme.bodyFont};
  --hero-overlay:${theme.heroOverlay};
  --maxw:1120px;
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;font-family:var(--font-body);background:var(--bg);color:var(--text);
  font-size:16px;line-height:1.6;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
img{max-width:100%;height:auto;display:block}
h1,h2,h3,h4{font-family:var(--font-display);line-height:1.15;margin:0 0 .5em;
  font-size:clamp(1.55rem,3.2vw,2.5rem);letter-spacing:-.01em}
h1{font-size:clamp(2.3rem,5.4vw,4rem)}
h3{font-size:clamp(1.15rem,2vw,1.4rem)}
p{margin:0 0 1em}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.container{max-width:var(--maxw);margin:0 auto;padding:0 24px}
.skip-link{position:absolute;left:-9999px;top:0;background:var(--accent);color:var(--on-accent);
  padding:8px 16px;border-radius:0 0 var(--radius-sm) 0;z-index:100}
.skip-link:focus{left:0}
::selection{background:var(--accent);color:var(--on-accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:var(--radius-sm)}
.site-nav{position:sticky;top:0;z-index:50;background:color-mix(in srgb,var(--bg) 88%,transparent);
  backdrop-filter:blur(10px);border-bottom:1px solid var(--border)}
.site-nav .container{display:flex;align-items:center;justify-content:space-between;
  padding-top:16px;padding-bottom:16px;gap:16px}
.brand{font-family:var(--font-display);font-weight:700;font-size:1.15rem;color:var(--text);
  text-decoration:none;letter-spacing:-.01em;flex:0 1 auto;min-width:0;max-width:34%;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis}
.nav-links{display:flex;gap:2px;flex-wrap:nowrap;list-style:none;margin:0;padding:0;min-width:0}
.nav-cta{padding:8px 20px;white-space:nowrap;flex:0 0 auto}
.nav-toggle{display:none;background:transparent;border:1.5px solid var(--border);border-radius:var(--radius-sm);
  color:var(--text);padding:8px 16px;font-weight:600;cursor:pointer}
.nav-links a{color:var(--muted);padding:8px 10px;white-space:nowrap;border-radius:var(--radius-sm);
  font-size:.93rem;font-weight:500;transition:color .15s,background .15s}
.nav-links a:hover{color:var(--text);background:var(--surface-alt);text-decoration:none}
.btn{display:inline-block;background:var(--accent);color:var(--on-accent);padding:12px 24px;
  border-radius:var(--radius-sm);font-weight:600;font-size:.98rem;border:none;cursor:pointer;
  transition:transform .15s,box-shadow .15s,filter .15s}
.btn:hover{transform:translateY(-2px);box-shadow:var(--shadow-lg);filter:brightness(1.06);text-decoration:none}
.btn-outline{background:transparent;color:var(--text);border:1.5px solid var(--border)}
.btn-outline:hover{border-color:var(--accent);color:var(--accent)}
.hero{position:relative;display:flex;align-items:center;min-height:min(88vh,760px);
  background-size:cover;background-position:center;color:#fff}
.hero::before{content:"";position:absolute;inset:0;background:var(--hero-overlay)}
.hero .container{position:relative;z-index:1;padding-top:72px;padding-bottom:72px}
.hero.no-image{background:linear-gradient(135deg,var(--accent) 0%,hsl(${accentHue} 70% 30%) 100%)}
.hero.no-image::before{display:none}
.hero-split .container{display:grid;grid-template-columns:1.1fr .9fr;gap:48px;align-items:center}
.hero .lead{font-size:clamp(1.05rem,2vw,1.3rem);max-width:34em;opacity:.94;margin-bottom:1.6em}
.hero .actions{display:flex;gap:16px;flex-wrap:wrap}
.hero-media img{border-radius:var(--radius);box-shadow:var(--shadow-lg);width:100%;object-fit:cover;aspect-ratio:4/3}
.section{padding:76px 0}
.section.alt{background:var(--surface-alt)}
.section-head{max-width:640px;margin:0 auto 48px;text-align:center}
.section-head .kicker{display:inline-block;color:var(--accent);font-weight:700;font-size:.8rem;
  letter-spacing:.14em;text-transform:uppercase;margin-bottom:8px}
.section-head p{color:var(--muted);font-size:1.06rem}
.grid{display:grid;gap:24px;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:28px;box-shadow:var(--shadow);transition:transform .2s,box-shadow .2s}
.card:hover{transform:translateY(-4px);box-shadow:var(--shadow-lg)}
.card .icon{width:44px;height:44px;border-radius:var(--radius-sm);background:var(--accent-soft);
  display:flex;align-items:center;justify-content:center;margin-bottom:16px;color:var(--accent)}
.card h3{margin-bottom:.4em}
.card-price{font-family:var(--font-display);font-size:1.35rem;font-weight:700;color:var(--accent);margin:.1em 0 .4em}
.card p{color:var(--muted);margin:0;font-size:.96rem}
.gallery-grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
.gallery-grid img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:var(--radius);
  transition:transform .25s,box-shadow .25s}
.gallery-grid img:hover{transform:scale(1.02);box-shadow:var(--shadow-lg)}
.quote{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:32px;box-shadow:var(--shadow)}
.quote p{font-family:var(--font-display);font-size:1.12rem;font-style:italic;margin-bottom:16px}
.quote cite{color:var(--muted);font-style:normal;font-size:.9rem;font-weight:600}
.quote cite::before{content:"— "}
.quote figcaption{display:flex;align-items:center;gap:10px}
.quote-avatar{flex:0 0 auto;width:36px;height:36px;border-radius:50%;background:var(--accent-soft);
  color:var(--accent);display:inline-flex;align-items:center;justify-content:center;
  font-family:var(--font-body);font-weight:700;font-size:.78rem;letter-spacing:.02em}
.plan{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:32px;box-shadow:var(--shadow);display:flex;flex-direction:column}
.plan.featured{border-color:var(--accent);box-shadow:var(--shadow-lg);position:relative}
.plan.featured::before{content:"Popular";position:absolute;top:-11px;left:50%;transform:translateX(-50%);
  background:var(--accent);color:var(--on-accent);font-size:.72rem;font-weight:700;
  padding:4px 16px;border-radius:99px;letter-spacing:.06em;text-transform:uppercase}
.plan .price{font-family:var(--font-display);font-size:2.2rem;font-weight:700;margin:.2em 0 .4em}
.plan ul{list-style:none;margin:0 0 24px;padding:0;flex:1}
.plan li{padding:8px 0 8px 28px;position:relative;color:var(--muted);font-size:.95rem;border-bottom:1px solid var(--border)}
.plan li:last-child{border-bottom:none}
.plan li::before{content:"";position:absolute;left:0;top:14px;width:16px;height:16px;border-radius:50%;
  background:var(--accent-soft) center/10px no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23777' stroke-width='3'%3E%3Cpath d='M5 13l4 4L19 7'/%3E%3C/svg%3E")}
.stats{display:grid;gap:24px;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));text-align:center}
.stat .num{font-family:var(--font-display);font-size:clamp(2rem,4vw,3rem);font-weight:700;color:var(--accent)}
.stat .lbl{color:var(--muted);font-size:.92rem;text-transform:uppercase;letter-spacing:.08em}
.prose{max-width:44em;font-size:1.06rem}
.prose p{color:var(--muted)}
.cta-band{background:linear-gradient(120deg,var(--accent),hsl(${accentHue} 70% 32%));color:#fff;
  border-radius:var(--radius);padding:64px 40px;text-align:center;position:relative;overflow:hidden}
.cta-band h2{color:#fff}
.cta-band p{opacity:.9;max-width:36em;margin:0 auto 1.6em}
.cta-band .btn{background:#fff;color:${theme.text}}
.split-2{display:grid;grid-template-columns:1fr 1fr;gap:48px;align-items:center}
.split-2 img{border-radius:var(--radius);box-shadow:var(--shadow-lg);width:100%;object-fit:cover;aspect-ratio:4/3}
.contact-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:20px}
.contact-item{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-sm);
  padding:24px;text-align:center}
.contact-item strong{display:block;margin-bottom:8px;font-family:var(--font-display)}
.contact-item span{color:var(--muted);font-size:.95rem}
.steps{list-style:none;margin:0;padding:0;display:grid;gap:20px;max-width:820px;margin-inline:auto}
.steps li{display:flex;gap:20px;background:var(--surface);border:1px solid var(--border);
  border-radius:var(--radius);padding:24px 28px;box-shadow:var(--shadow)}
.step-num{flex:0 0 auto;width:44px;height:44px;border-radius:50%;background:var(--accent);
  color:var(--on-accent);font-family:var(--font-display);font-weight:700;font-size:1.15rem;
  display:flex;align-items:center;justify-content:center}
.steps h3{margin-bottom:.3em}
.steps p{color:var(--muted);margin:0;font-size:.96rem}
.faq-list{max-width:820px;margin:0 auto;display:grid;gap:12px}
.faq-item{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-sm);
  padding:16px 24px;box-shadow:var(--shadow)}
.faq-item summary{font-family:var(--font-display);font-weight:600;font-size:1.05rem;cursor:pointer}
.faq-item p{color:var(--muted);margin:.7em 0 0}
.litt-form{max-width:680px;margin:0 auto;background:var(--surface);border:1px solid var(--border);
  border-radius:var(--radius);padding:32px;box-shadow:var(--shadow);display:grid;gap:16px}
.litt-form .form-intro{color:var(--muted);margin:0}
.litt-form label{display:grid;gap:8px;font-weight:600;font-size:.93rem;text-align:left}
.litt-form input,.litt-form select,.litt-form textarea{font:inherit;font-weight:400;color:var(--text);
  background:var(--bg);border:1.5px solid var(--border);border-radius:var(--radius-sm);
  padding:12px 12px;width:100%}
.litt-form input:focus,.litt-form select:focus,.litt-form textarea:focus{outline:2px solid var(--accent);outline-offset:1px}
.litt-form .btn{justify-self:start}
.litt-form [data-litt-form-status]{font-size:.9rem;color:var(--muted);margin:0}
.areas-list{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;list-style:none;margin:0 0 24px;padding:0}
.areas-list li{background:var(--surface);border:1px solid var(--border);border-radius:99px;
  padding:8px 16px;font-weight:500;box-shadow:var(--shadow)}
.areas-note{text-align:center;color:var(--muted);max-width:40em;margin:0 auto 20px}
.areas-cta{text-align:center}
.hours-table{max-width:560px;margin:0 auto;width:100%;border-collapse:collapse;background:var(--surface);
  border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;box-shadow:var(--shadow)}
.hours-table td{padding:12px 24px;border-bottom:1px solid var(--border);font-size:.97rem}
.hours-table tr:last-child td{border-bottom:none}
.hours-table td:last-child{text-align:right;color:var(--muted)}
.menu-group{max-width:760px;margin:0 auto 36px}
.menu-group>h3{text-align:center;margin-bottom:16px}
.menu-row{display:flex;align-items:baseline;gap:12px;padding:8px 0;border-bottom:1px solid var(--border)}
.menu-row:last-child{border-bottom:none}
.menu-row .m-name{font-weight:600}
.menu-row .m-desc{color:var(--muted);font-size:.93rem;display:block;font-weight:400}
.menu-row .m-dots{flex:1;border-bottom:2px dotted var(--border);transform:translateY(-4px)}
.menu-row .m-price{font-family:var(--font-display);font-weight:700;color:var(--accent);white-space:nowrap}
.site-footer{background:var(--surface-alt);border-top:1px solid var(--border);padding:48px 0 28px;margin-top:0}
.site-footer .cols{display:flex;justify-content:space-between;gap:32px;flex-wrap:wrap;margin-bottom:28px}
.site-footer .foot-brand{font-family:var(--font-display);font-weight:700;font-size:1.1rem}
.site-footer .foot-note{color:var(--muted);font-size:.92rem;max-width:30em;margin-top:8px}
.site-footer .foot-links{display:flex;gap:8px;flex-wrap:wrap;list-style:none;margin:0;padding:0}
.site-footer .foot-links a{color:var(--muted);padding:8px 8px;border-radius:var(--radius-sm);font-size:.92rem}
.site-footer .foot-links a:hover{color:var(--text);background:var(--surface)}
.site-footer .legal{color:var(--muted);font-size:.82rem;border-top:1px solid var(--border);padding-top:20px;
  display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
.reveal{opacity:0;transform:translateY(18px);animation:rise .6s ease forwards}
@keyframes rise{to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation-duration:.001s!important;transition-duration:.001s!important}
  html{scroll-behavior:auto}
  .reveal{opacity:1;transform:none}
}
@media (max-width:900px){
  .section{padding:52px 0}
  .hero-split .container,.split-2{grid-template-columns:1fr}
  .hero{min-height:auto}.hero .container{padding-top:56px;padding-bottom:56px}
  .nav-links{display:none}
  .nav-links.open{display:flex;flex-direction:column;position:absolute;top:100%;left:0;right:0;
    background:var(--bg);border-bottom:1px solid var(--border);padding:8px 24px 16px;gap:2px}
  .site-nav{position:sticky}
  .nav-toggle{display:inline-flex;align-items:center;padding:8px 12px;flex:0 0 auto}
  .nav-cta{padding:8px 16px;flex:0 0 auto}
  .site-nav .container{gap:8px;padding-left:16px;padding-right:16px}
  .brand{font-size:1rem;max-width:calc(100% - 190px)}
  .nav-links a{padding:12px 8px;min-height:44px;display:flex;align-items:center}
}
`.trim();
}

// ─── Section renderers ───────────────────────────────────────────────

const SVG_ICONS: Record<string, string> = {
  check: '<path d="M5 13l4 4L19 7"/>',
  star: '<path d="M12 2l3 6.5 7 .8-5.2 4.7 1.4 6.9L12 17.5 5.8 21l1.4-6.9L2 9.3l7-.8z"/>',
  bolt: '<path d="M13 2L4 14h6l-1 8 9-12h-6z"/>',
  leaf: '<path d="M12 22C7 17 4 13 4 9a8 8 0 0 1 16 0c0 4-3 8-8 13z"/><path d="M12 22V9"/>',
  cup: '<path d="M4 8h12v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M16 9h2a3 3 0 0 1 0 6h-2"/><path d="M7 2v3M11 2v3"/>',
  phone: '<path d="M5 4h4l2 5-3 2a13 13 0 0 0 5 5l2-3 5 2v4a2 2 0 0 1-2 2A19 19 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
  pin: '<path d="M12 22s-7-6.4-7-12a7 7 0 0 1 14 0c0 5.6-7 12-7 12z"/><circle cx="12" cy="10" r="3"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  heart: '<path d="M12 21C6 16 3 12.5 3 9a5 5 0 0 1 9-3 5 5 0 0 1 9 3c0 3.5-3 7-9 12z"/>',
};

function svgIcon(name: unknown): string {
  const key = String(name ?? "").toLowerCase().trim();
  const path = SVG_ICONS[key] ?? SVG_ICONS.check;
  return `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

function sectionHead(sec: SitePlanSection, defaultHeading: string): string {
  const heading = esc(sec.heading ?? defaultHeading, 120);
  const sub = esc(sec.subheading ?? "", 240);
  const kicker = esc(sec.kicker ?? "", 40);
  const kickerHtml = kicker && !/^litt$/i.test(kicker) ? `<span class="kicker">${kicker}</span>` : "";
  return `<div class="section-head">${kickerHtml}` +
    `<h2>${heading}</h2>` +
    (sub ? `<p>${sub}</p>` : "") +
    `</div>`;
}

function renderFeatures(sec: SitePlanSection): string {
  const items = (sec.items ?? []).slice(0, 9);
  const cards = items.map((it) => {
    const icon = `<div class="icon">${svgIcon(it.icon)}</div>`;
    // Services carry prices (2026-12-12 content archetype): a price
    // the plan declared must be VISIBLE on the card — the renderer
    // used to drop it, so a services-and-prices build showed names
    // with no prices anywhere.
    const price = String(it.price ?? "").trim()
      ? `<div class="card-price">${esc(it.price, 30)}</div>`
      : "";
    return `<div class="card">${icon}<h3>${esc(it.title ?? it.name ?? "Feature", 80)}</h3>${price}<p>${esc(it.text ?? it.description ?? "", 280)}</p></div>`;
  }).join("\n");
  return `<div class="grid">${cards}</div>`;
}

function renderGallery(sec: SitePlanSection): string {
  const imgs = (sec.images ?? (sec.items ?? [])).slice(0, 8);
  const html = imgs.map((img) => {
    const kw = typeof img === "string" ? img : String((img as Record<string, unknown>)?.keywords ?? (img as Record<string, unknown>)?.q ?? "");
    const alt = esc(kw || sec.heading || "Photo", 120);
    return `<img data-litt-image="${esc(kw || "photography", 80)}" data-litt-slot="gallery" alt="${alt}" loading="eager">`;
  }).join("\n");
  return `<div class="gallery-grid">${html}</div>`;
}

/**
 * Strip dash-attributions ("— Pet Services", "-- Sarah Chen") from a
 * testimonial quote: the attribution is the invented fact, and the
 * fabrication guard rightly flags any quote carrying one — sample
 * label or not (dog proof 2026-12-12: quote text itself carried
 * "— Pet Services" past the sample-labeled cite).
 */
export function stripQuoteAttribution(quote: string): string {
  return quote
    .replace(/\s*(?:—|–|―|--)\s*[A-Z][A-Za-z'’.-]+(?:\s+[A-Z][A-Za-z'’.-]+){0,3}(?=\s*(?:[.!?]|$))/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// ─── Testimonial provenance (PR #1362 Greptile round 2) ─────────────
//
// A review is a fact, and bag-of-words containment is not provenance:
// the round-1 filter kept any quote whose content words appeared
// SOMEWHERE in the brief, so the brief's own marketing copy ("careful
// dog grooming, nail trims, and friendly staff") reshuffled into
// "Friendly staff, careful grooming and nail trims!" passed as a
// customer review. A quote now traces only when it matches the brief
// contiguously, or matches a span the brief itself presents as a
// review — inside quotation marks, or following an attribution verb
// ("Priya Nair wrote:", "Tom Becker said:").

export function normalizeBriefText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Longest run of consecutive words from `a` that appears consecutively in `b`. */
function longestCommonWordRun(a: string[], b: string[]): number {
  let best = 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0;
      if (cur[j] > best) best = cur[j];
    }
    prev = cur;
  }
  return best;
}

/**
 * The spans of the brief that are presented as customer words:
 * quoted passages, and the sentence following an attribution verb.
 * Returned normalized (see normalizeBriefText).
 */
export function briefReviewSpans(brief: string): string[] {
  const spans: string[] = [];
  for (const m of brief.matchAll(/“([^”]{10,})”|"([^"]{10,})"/g)) {
    spans.push(m[1] ?? m[2] ?? "");
  }
  for (const m of brief.matchAll(/\b(?:said|says|wrote|reviewed|told us|shared)\b\s*[:—–-]?\s*/gi)) {
    const rest = brief.slice((m.index ?? 0) + m[0].length);
    const sentence = rest.split(/(?<=[.!?])\s/)[0] ?? "";
    if (sentence.trim().length >= 10) spans.push(sentence);
  }
  return spans.map(normalizeBriefText).filter(Boolean);
}

/**
 * Does this quote trace to the brief as a review? Verbatim
 * contiguous match, or a near-verbatim match against a review-shaped
 * span (60%+ of the quote's words in one unbroken run — an excerpt
 * with a word or two edited, never a reshuffle).
 */
export function quoteTracesToBrief(quote: string, brief: string): boolean {
  const q = normalizeBriefText(quote);
  if (q.length < 24 || !brief) return false;
  const b = normalizeBriefText(brief);
  if (!b) return false;
  if (b.includes(q)) return true;
  const qWords = q.split(" ");
  for (const span of briefReviewSpans(brief)) {
    if (span.includes(q)) return true;
    if (span.length >= 24 && q.includes(span)) return true;
    const run = longestCommonWordRun(qWords, span.split(" "));
    if (run >= 4 && run * 5 >= qWords.length * 3) return true;
  }
  return false;
}

function renderTestimonials(sec: SitePlanSection, briefText?: string): string {
  const items = (sec.items ?? []).slice(0, 6);
  // Testimonials are facts (Run 13 follow-up, 2026-12-22): repair
  // has already dropped every item that is sample-marked or does
  // not trace to the user's brief, so what reaches the renderer is
  // a real review — it renders as itself, with its own attribution
  // or none. The old renderer stamped every quote "Sample review —
  // replace with a real customer review." and cited "Sample
  // review"; that stamp WAS the placeholder content Run 13 shipped.
  // A sample-marked item that somehow arrives here anyway is
  // skipped, never stamped onto the page.
  //
  // Provenance choke point (PR #1362 Greptile round 2): repair is
  // not the only road to this renderer — a pack-less compose and a
  // site.patch list re-render reach it directly, and both shipped
  // invented reviews because nothing here asked where the quote
  // came from. An item now renders only with provenance: explicitly
  // owner-supplied, or traced against the brief/facts plumbed into
  // this compose/edit.
  //
  // Round 3: a plan-carried tracedToBrief stamp is a claim, not
  // proof. Repair recomputes the stamp from the brief and strips
  // forged ones, but on the roads repair never sees the stamp
  // arrives exactly as the model wrote it — so when a trace
  // source is at hand the quote must re-earn its render against
  // it, stamp or no stamp. With no source at hand the stamp
  // stands: repair upstream is the only road that reaches this
  // renderer without one, and it recomputes the stamp itself.
  const cards = items
    .filter((it) => {
      const q = stripQuoteAttribution(String(it.quote ?? it.text ?? ""));
      if (q.trim().length === 0) return false;
      if (/sample review|replace (?:this|it) with/i.test(q)) return false;
      if (it.ownerSupplied === true) return true;
      if (briefText) return quoteTracesToBrief(q, briefText);
      return it.tracedToBrief === true;
    })
    .map((it) => {
      const quote = stripQuoteAttribution(String(it.quote ?? it.text ?? ""));
      const author = String(it.author ?? it.name ?? "").trim();
      const cite = author && !/^sample/i.test(author) ? author : "";
      // Avatars render as initials, never an <img> (2026-12-18 live
      // rerun: testimonial avatar images failed to load on the built
      // page). An initials disc is deterministic and always loads;
      // the initials are the shown attribution's own, and an
      // unattributed review gets no disc and no cite rather than a
      // placeholder person.
      const initials = cite
        ? cite.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase()
        : "";
      const figcaption = cite
        ? `<figcaption><span class="quote-avatar" aria-hidden="true">${esc(initials, 4)}</span><cite>${esc(cite, 60)}</cite></figcaption>`
        : "";
      return `<figure class="quote"><p>&ldquo;${esc(quote, 320)}&rdquo;</p>${figcaption}</figure>`;
    }).join("\n");
  return `<div class="grid">${cards}</div>`;
}

function renderPricing(sec: SitePlanSection): string {
  const plans = (sec.plans ?? sec.items ?? []).slice(0, 4);
  const html = plans.map((p, i) => {
    const feats = (Array.isArray(p.features) ? p.features : [])
      .slice(0, 8)
      .map((f) => `<li>${esc(f, 90)}</li>`)
      .join("");
    const cta = esc(p.cta ?? sec.button ?? "Choose plan", 40);
    const href = esc(p.href ?? "#contact", 120);
    return `<div class="plan${i === 1 && plans.length > 1 ? " featured" : ""}">` +
      `<h3>${esc(p.name ?? "Plan", 60)}</h3>` +
      `<div class="price">${esc(p.price ?? "", 30)}</div>` +
      `<ul>${feats}</ul><a class="btn" href="${href}">${cta}</a></div>`;
  }).join("\n");
  return `<div class="grid">${html}</div>`;
}

function renderStats(sec: SitePlanSection): string {
  const items = (sec.items ?? []).slice(0, 6);
  const html = items.map((it) =>
    `<div class="stat"><div class="num">${esc(it.value ?? it.num ?? "", 20)}</div>` +
    `<div class="lbl">${esc(it.label ?? it.title ?? "", 60)}</div></div>`,
  ).join("\n");
  return `<div class="stats">${html}</div>`;
}

function renderAbout(sec: SitePlanSection): string {
  const text = esc(sec.text ?? sec.subheading ?? "", 1200);
  const paragraphs = text.split(/\n{2,}|\n/).filter(Boolean).map((p) => `<p>${p}</p>`).join("\n");
  const img = sec.image
    ? `<img data-litt-image="${esc(sec.image, 80)}" alt="${esc(sec.heading ?? "About", 100)}" loading="lazy">`
    : "";
  if (img) {
    return `<div class="split-2"><div class="prose"><h2>${esc(sec.heading ?? "About", 120)}</h2>${paragraphs}</div><div>${img}</div></div>`;
  }
  return `<div class="prose" style="margin:0 auto"><h2>${esc(sec.heading ?? "About", 120)}</h2>${paragraphs}</div>`;
}

function renderCta(sec: SitePlanSection): string {
  const button = esc(sec.button ?? sec.cta ?? "Get started", 40);
  const href = esc(sec.href ?? "#contact", 120);
  const text = esc(sec.text ?? sec.subheading ?? "", 300);
  return `<div class="cta-band"><h2>${esc(sec.heading ?? "Ready?", 120)}</h2>` +
    (text ? `<p>${text}</p>` : "") +
    `<a class="btn" href="${href}">${button}</a></div>`;
}

function renderContact(sec: SitePlanSection): string {
  const items = (sec.items ?? []).slice(0, 6);
  const html = items.map((it) =>
    `<div class="contact-item"><strong>${esc(it.label ?? it.title ?? "", 60)}</strong><span>${esc(it.value ?? it.text ?? "", 120)}</span></div>`,
  ).join("\n");
  return `<div class="contact-grid">${html}</div>`;
}

function renderProcess(sec: SitePlanSection): string {
  const items = (sec.items ?? []).slice(0, 8);
  const html = items.map((it, i) =>
    `<li><span class="step-num">${i + 1}</span><div><h3>${esc(it.title ?? it.name ?? `Step ${i + 1}`, 80)}</h3>` +
    `<p>${esc(it.text ?? it.description ?? "", 320)}</p></div></li>`,
  ).join("\n");
  return `<ol class="steps">${html}</ol>`;
}

function renderFaq(sec: SitePlanSection): string {
  const items = (sec.items ?? []).slice(0, 10);
  const html = items.map((it) => {
    const q = esc(it.question ?? it.q ?? it.title ?? "", 200);
    const a = esc(it.answer ?? it.a ?? it.text ?? "", 600);
    return `<details class="faq-item"><summary>${q}</summary><p>${a}</p></details>`;
  }).join("\n");
  return `<div class="faq-list">${html}</div>`;
}

const FORM_FIELD_TYPES = new Set(["text", "tel", "email", "select", "textarea", "date", "time", "number"]);

/**
 * The platform form, exactly as Studio's own forms render it: POSTs to
 * /api/forms/submit with a hidden deploymentId the published-site
 * server fills in at serve time, plus the standard honeypot. The same
 * inline upgrade script as the canvas export is injected once per page
 * (see FORM_UPGRADE_SCRIPT) so submissions land in the site owner's
 * lead inbox with an inline thank-you instead of a raw JSON page.
 */
function renderForm(sec: SitePlanSection, booking: boolean): string {
  const formName = esc(sec.formKind ?? (booking ? "booking" : "contact"), 40);
  const fields = (sec.fields ?? []).slice(0, 12);
  const controls = fields.map((f) => {
    const name = String(f.name ?? "").replace(/[^A-Za-z0-9_ -]/g, "").slice(0, 40);
    if (!name) return "";
    const label = esc(f.label ?? name, 80);
    const type = FORM_FIELD_TYPES.has(String(f.type ?? "text")) ? String(f.type) : "text";
    const required = f.required === true ? " required" : "";
    const placeholder = f.placeholder ? ` placeholder="${esc(f.placeholder, 80)}"` : "";
    let control: string;
    if (type === "textarea") {
      control = `<textarea name="${esc(name, 40)}" rows="4"${placeholder}${required}></textarea>`;
    } else if (type === "select") {
      const options = (Array.isArray(f.options) ? f.options : [])
        .slice(0, 12)
        .map((o) => `<option value="${esc(o, 60)}">${esc(o, 60)}</option>`)
        .join("");
      control = `<select name="${esc(name, 40)}"${required}><option value="">Choose…</option>${options}</select>`;
    } else {
      control = `<input type="${type}" name="${esc(name, 40)}"${placeholder}${required}>`;
    }
    return `<label>${label}${control}</label>`;
  }).join("\n");
  const intro = sec.text ? `<p class="form-intro">${esc(sec.text, 400)}</p>` : "";
  const submit = esc(sec.button ?? sec.cta ?? (booking ? "Request this time" : "Send request"), 40);
  const honeypot = `<input type="text" name="website" value="" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px;opacity:0;height:0" aria-hidden="true">`;
  return `<form class="litt-form" action="/api/forms/submit" method="post" data-litt-form="1" data-litt-form-name="${formName}">` +
    `<input type="hidden" name="deploymentId" value="">${honeypot}${intro}${controls}` +
    `<button class="btn" type="submit">${submit}</button></form>`;
}

function renderAreas(sec: SitePlanSection): string {
  const fromItems = (sec.items ?? []).map((it) => String(it.town ?? it.name ?? it.title ?? "")).filter(Boolean);
  const towns = (fromItems.length ? fromItems : (sec.towns ?? [])).slice(0, 24);
  const chips = towns.map((t) => `<li>${esc(t, 60)}</li>`).join("");
  const note = sec.text ?? sec.subheading ?? "";
  const href = typeof sec.href === "string" && /^https?:\/\//i.test(sec.href) ? sec.href : "";
  return `<ul class="areas-list">${chips}</ul>` +
    (note ? `<p class="areas-note">${esc(note, 300)}</p>` : "") +
    (href ? `<div class="areas-cta"><a class="btn btn-outline" href="${esc(href, 300)}" target="_blank" rel="noopener">Get directions</a></div>` : "");
}

function renderHours(sec: SitePlanSection): string {
  const items = (sec.items ?? []).slice(0, 8);
  const rows = items.map((it) =>
    `<tr><td>${esc(it.day ?? it.label ?? it.title ?? "", 40)}</td><td>${esc(it.hours ?? it.value ?? it.text ?? "", 60)}</td></tr>`,
  ).join("\n");
  const note = sec.text ? `<p class="areas-note">${esc(sec.text, 300)}</p>` : "";
  return `<table class="hours-table">${rows}</table>${note}`;
}

function renderMenu(sec: SitePlanSection): string {
  const items = (sec.items ?? []).slice(0, 24);
  const hasPrice = items.some((it) => String(it.price ?? "").trim());
  if (!hasPrice) return renderFeatures(sec);
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const it of items) {
    const g = String(it.group ?? "");
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(it);
  }
  const html = [...groups.entries()].map(([group, rows]) => {
    const rowsHtml = rows.map((it) =>
      `<div class="menu-row"><div><span class="m-name">${esc(it.title ?? it.name ?? "Item", 80)}</span>` +
      (it.text || it.description ? `<span class="m-desc">${esc(it.text ?? it.description, 200)}</span>` : "") +
      `</div><span class="m-dots"></span><span class="m-price">${esc(it.price ?? "", 20)}</span></div>`,
    ).join("\n");
    return `<div class="menu-group">${group ? `<h3>${esc(group, 60)}</h3>` : ""}${rowsHtml}</div>`;
  }).join("\n");
  return html;
}

/**
 * Inline submit upgrade for pages carrying a platform form — mirrors
 * the canvas export's script: intercept the submit, POST JSON to
 * /api/forms/submit, show an inline status. Without a deploymentId
 * (unpublished preview) it says so instead of pretending to send.
 * Self-contained, no outer references; serialized into the page.
 */
const FORM_UPGRADE_SCRIPT = `<script>
(function(){
  function showStatus(form,msg){var el=form.querySelector("[data-litt-form-status]");
    if(!el){el=document.createElement("p");el.setAttribute("data-litt-form-status","1");form.appendChild(el);}
    el.textContent=msg;}
  var forms=document.querySelectorAll("form[data-litt-form]");
  for(var i=0;i<forms.length;i++){(function(form){
    form.addEventListener("submit",function(e){
      e.preventDefault();
      var idInput=form.querySelector('input[name="deploymentId"]');
      var deploymentId=(idInput&&idInput.value)||"";
      if(!deploymentId){showStatus(form,"This form connects automatically when the site is published.");return;}
      var data=new FormData(form);var fields={};
      data.forEach(function(v,k){if(k!=="deploymentId")fields[k]=String(v);});
      var payload={deploymentId:deploymentId,formName:form.getAttribute("data-litt-form-name")||null,
        page:window.location.pathname||null,fields:fields,website:fields["website"]||""};
      var btn=form.querySelector('[type="submit"]');
      if(btn)btn.setAttribute("disabled","disabled");
      showStatus(form,"Sending\\u2026");
      fetch(form.action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)})
        .then(function(r){return r.json();})
        .then(function(res){
          if(btn)btn.removeAttribute("disabled");
          if(res&&res.ok){showStatus(form,"Thanks \\u2014 your request was sent. We\\u2019ll be in touch soon.");form.reset();}
          else{showStatus(form,"Something went wrong sending your request \\u2014 please call us instead.");}
        })
        .catch(function(){
          if(btn)btn.removeAttribute("disabled");
          showStatus(form,"Something went wrong sending your request \\u2014 please call us instead.");
        });
    });
  })(forms[i]);}
})();
</script>`;

function renderFooter(sec: SitePlanSection, title: string): string {
  const links = (sec.links ?? sec.items ?? []).slice(0, 8);
  const linkHtml = links.length
    ? `<ul class="foot-links">${links.map((l) => `<li><a href="${esc(l.href ?? "#", 120)}">${esc(l.label ?? l.text ?? "Link", 40)}</a></li>`).join("")}</ul>`
    : "";
  const text = esc(sec.text ?? sec.subheading ?? "", 200);
  return `<div class="cols"><div><div class="foot-brand">${esc(title, 60)}</div>` +
    (text ? `<div class="foot-note">${text}</div>` : "") +
    `</div>${linkHtml}</div>` +
    // Theme law (Larry): no forced LiTT branding in a customer site's
    // own stored content — every site keeps its own identity. The
    // platform badge exists only as a serve-time injection on
    // PUBLISHED sites (serve-published.ts, dismissible, opt-out via
    // data-litt-badge="0"); it must not be baked into the file the
    // customer owns. (Run 13, 2026-12-21: the composed footer carried
    // "Built with LiTT" in the stored index.html itself.)
    `<div class="legal"><span>&copy; ${new Date().getFullYear()} ${esc(title, 60)}</span></div>`;
}

export const KNOWN_KINDS = new Set([
  "features", "services", "cards", "gallery", "testimonials", "pricing",
  "stats", "about", "cta", "contact", "footer", "text", "prose", "menu",
  "process", "faq", "form", "booking", "areas", "hours",
]);

function renderSection(
  sec: SitePlanSection,
  index: number,
  opts?: { briefText?: string },
): { id: string; html: string; label: string } {
  const kind = String(sec.kind ?? "").toLowerCase();
  const id = slugify(`${kind}-${index + 1}`, `section-${index + 1}`);
  const label = String(sec.heading ?? kind);
  let inner: string;
  let alt = index % 2 === 1;
  switch (kind) {
    case "features": case "services": case "cards":
      inner = sectionHead(sec, "Features") + renderFeatures(sec); break;
    case "menu":
      inner = sectionHead(sec, "Menu") + renderMenu(sec); break;
    case "process":
      inner = sectionHead(sec, "How it works") + renderProcess(sec); break;
    case "faq":
      inner = sectionHead(sec, "Questions") + renderFaq(sec); break;
    case "form":
      inner = sectionHead(sec, "Contact us") + renderForm(sec, false); break;
    case "booking":
      inner = sectionHead(sec, "Book") + renderForm(sec, true); break;
    case "areas":
      inner = sectionHead(sec, "Service area") + renderAreas(sec); break;
    case "hours":
      inner = sectionHead(sec, "Hours") + renderHours(sec); break;
    case "gallery":
      inner = sectionHead(sec, "Gallery") + renderGallery(sec); break;
    case "testimonials":
      inner = sectionHead(sec, "Testimonials") + renderTestimonials(sec, opts?.briefText); break;
    case "pricing":
      inner = sectionHead(sec, "Pricing") + renderPricing(sec); break;
    case "stats":
      return { id, html: `<section id="${id}" class="section alt reveal"><div class="container">${renderStats(sec)}</div></section>`, label: String(sec.heading ?? "Stats") };
    case "about": case "text": case "prose":
      inner = renderAbout(sec); alt = false; break;
    case "cta":
      inner = renderCta(sec); break;
    case "contact":
      inner = sectionHead(sec, "Contact") + renderContact(sec); break;
    default:
      inner = sectionHead(sec, "More") + `<div class="prose" style="margin:0 auto"><p>${esc(sec.text ?? sec.subheading ?? "", 800)}</p></div>`;
  }
  return {
    id,
    label,
    html: `<section id="${id}" class="section${alt ? " alt" : ""} reveal"><div class="container">${inner}</div></section>`,
  };
}

function renderHero(hero: SitePlanSection | undefined, title: string, description: string | undefined): { navCta: string; html: string } {
  const h: SitePlanSection = hero ?? { kind: "hero" };
  const variant = String(h.variant ?? (h.image ? "split" : "center")).toLowerCase();
  const headline = esc(h.heading ?? title, 140);
  const sub = esc(h.subheading ?? h.text ?? description ?? "", 280);
  const cta = esc(h.cta ?? h.button ?? "Learn more", 40);
  const ctaHref = esc(h.href ?? "#main", 120);
  // Hero fallback: models frequently omit `hero.image`, which renders a
  // flat color band — derive photo keywords from the title so the
  // enrichment pass can still materialize a real background image.
  const heroImage = h.image ?? (title.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter((w) => w.length > 3 && !STOP_WORDS.has(w)).slice(0, 3).join(" ") || undefined);
  const bgAttr = heroImage ? ` data-litt-bg="${esc(heroImage, 80)}"` : "";
  const cls = heroImage ? "hero" : "hero no-image";
  if (variant === "split" && heroImage) {
    return {
      navCta: cta,
      html:
        `<section class="hero hero-split no-image"><div class="container"><div>` +
        `<h1>${headline}</h1><p class="lead">${sub}</p>` +
        `<div class="actions"><a class="btn" href="${ctaHref}">${cta}</a><a class="btn btn-ghost" href="#services-1">See services</a></div></div>` +
        `<div class="hero-media"><img data-litt-image="${esc(heroImage, 80)}" alt="${headline}" fetchpriority="high"></div>` +
        `</div></section>`,
    };
  }
  return {
    navCta: cta,
    html:
      `<section class="${cls}"${bgAttr}><div class="container" style="max-width:760px;text-align:center">` +
      `<h1>${headline}</h1><p class="lead" style="margin-left:auto;margin-right:auto">${sub}</p>` +
      `<div class="actions" style="justify-content:center"><a class="btn" href="${ctaHref}">${cta}</a><a class="btn btn-ghost" href="#services-1">See services</a></div>` +
      `</div></section>`,
  };
}

// ─── Plan validation ─────────────────────────────────────────────────

const MAX_SECTIONS = 20;
const MAX_PLAN_BYTES = 8000;
/** §4.5 option A: pack-attached plans get headroom for completeness. */
const PACK_MAX_SECTIONS = 20;
const PACK_MAX_PLAN_BYTES = 12000;

export interface ValidateSitePlanOptions {
  /**
   * The topic pack this plan must satisfy, when one is attached.
   * Pack rules (required sections/blocks, image subjects, copy rules)
   * run on top of structural validation; caps rise per §4.5A.
   */
  pack?: import("./topic-packs/types").TopicPack;
  /** Owning project — a declared blueprint naming any other project
   *  is foreign and fails validation. */
  projectId?: string;
  /** The user's brief: refused sections in it are stripped and
   *  exempt from pack completeness (2026-12-29). */
  userBrief?: string;
  /** Business-profile facts the owner provided (tool handler):
   *  a founding year stated here traces and is kept; an
   *  untraceable founding adjunct is scrubbed pre-write
   *  (2027-01-01 Golden attempt 7). */
  providedFacts?: string;
}

export { scrubRefusedBookingCopy } from "./brief-sections";

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown, maxLen: number): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, maxLen) : undefined;
}

function strArr(v: unknown, maxItems: number, maxLen: number): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().slice(0, maxLen));
  return out.length ? out.slice(0, maxItems) : undefined;
}

function objArr(v: unknown, maxItems: number): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter(isObj);
  return out.length ? out.slice(0, maxItems) : undefined;
}

/**
 * Price provenance (2026-12-18): a price on a composed page has
 * exactly two possible sources, and they are not interchangeable.
 * PACK prices (a topic pack's demoServices) are template content the
 * product ships on purpose — they render plainly, as prices. MODEL
 * prices (anything a model put on a plan item itself) are invented
 * until the owner confirms them — they keep the honest sample label.
 * Before this distinction existed, every price wore the sample stamp
 * (the pack texts carry it, and the deterministic composer copied it
 * into its service texts), so a brief that asked for "services with
 * prices" shipped a page where every price was labelled a sample
 * (Dec 18 live rerun). Plan items carry the distinction as
 * `priceSource: "pack" | "model"` so every downstream consumer —
 * renderer, judges, the publish fabrication guard — can tell the two
 * apart instead of guessing from the copy.
 */
export const SAMPLE_PRICE_NOTE = "Sample price — update with your real price.";

/** Remove the sample-price sentence from a pack demo service's text. */
export function stripSamplePriceNote(text: string): string {
  return text
    .replace(/\s*Sample price\s*[—–-]\s*update with your real price\.?/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** A pack demo service as a plan item: pack-sourced, stamp-free. */
export function packDemoServiceItem(
  demo: { title: string; text: string; price: string },
): Record<string, unknown> {
  return {
    title: demo.title,
    price: demo.price,
    text: stripSamplePriceNote(demo.text),
    priceSource: "pack",
  };
}

/**
 * Deterministic pack-plan repair (Larry, 2026-12-12): a pack-attached
 * compose plan must reach the approval card promptly, not bounce
 * through repeated slow model retries for fixable completeness gaps
 * (missing section, off-list image, missing must-mention, invented
 * phone/hours, dark theme on a light archetype). Repair fills gaps
 * from the pack itself and labels every placeholder as a placeholder
 * — never invented facts presented as real. Structural garbage
 * (no title, no sections) still fails validation honestly.
 */
const PHONE_RE = /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g;

// ─── Brief-stated opening hours ─────────────────────────────
//
// The hours grammar lives in ONE shared parser now
// (src/lib/business-hours.ts, PR #1362 architectural rebuild):
// the brief is parsed once into a normalized seven-day
// schedule, and a row survives only when its day and both of
// its times match what the schedule states for that day — the
// same schedule the publish guard checks finished pages
// against. The composer's profile is the permissive one, as
// before: abbreviated weekday names (Mon, Tue, ...) are
// accepted, and a range whose statement names no day applies
// to every day. Hours trace per row (round 2): the round-1
// test kept EVERY row whenever the brief mentioned any
// weekday next to any time, so "open Monday 9-5" laundered a
// Monday "8 AM - 8 PM" row.

const COMPOSER_HOURS_OPTIONS = {
  abbreviatedWeekdays: true,
  daylessRangeAppliesToAllDays: true,
} as const;

export interface BriefHours {
  /** day index (Mon=0) → set of "open-close" minute-pair keys the brief states for it. */
  byDay: Map<number, Set<string>>;
  closedDays: Set<number>;
}

export function parseBriefHours(brief: string): BriefHours {
  const schedule = parseBusinessHours(brief, COMPOSER_HOURS_OPTIONS);
  const byDay = new Map<number, Set<string>>();
  schedule.days.forEach((day, d) => {
    if (day.ranges.length === 0) return;
    byDay.set(d, new Set(day.ranges.map((r) => `${r.open}-${r.close}`)));
  });
  return { byDay, closedDays: new Set(schedule.closedDays) };
}

/**
 * Does one plan hours row state only what the brief stated for
 * its day? Round 14 (coverage): EVERY range in the row must
 * trace, not only the first pair — a stitched row ("9 AM –
 * 1 PM, 2 PM – 5 PM" over a brief stating only the morning)
 * used to survive repair verbatim because only times[0] and
 * times[1] were checked, and the unsupported afternoon reached
 * the page. The row is the whole rendered claim: days or times
 * stated in either rendered field (day or hours) are checked,
 * a mixed closed-plus-times row never traces, and an odd time
 * count (an unpaired time) never traces. A row that does not
 * trace is dropped by repair — never trimmed to its supported
 * ranges, because repair does not rewrite model row copy and a
 * trimmed split shift would misstate the day; surviving rows
 * stand, and if none survive the section collapses to the
 * by-appointment line (the existing honest fallback).
 */
function hoursRowTracesToBrief(
  it: Record<string, unknown>,
  briefHours: BriefHours,
): boolean {
  const dayText = String(it.day ?? it.label ?? it.title ?? "");
  const hoursText = String(it.hours ?? it.value ?? it.text ?? "");
  const rowText = `${dayText} ${hoursText}`;
  // Round 17: a collective row label ("Each day", "All
  // days", "Weekdays") names its whole group by the guard's
  // claim grammar — never day-less, never pooled.
  const days = hoursClaimDaySet(rowText, { abbreviated: true });
  const times = extractTimesInText(rowText);
  // No day and no time claimed (the by-appointment line) — nothing
  // to trace, nothing invented.
  if (days.size === 0 && times.length === 0) return true;
  if (/\bclosed\b/i.test(rowText)) {
    // A closure claim with times attached is two claims, and
    // they contradict: it never traces as either.
    if (times.length > 0) return false;
    return days.size > 0 && [...days].every((d) => briefHours.closedDays.has(d));
  }
  if (days.size === 0 || times.length < 2 || times.length % 2 !== 0) return false;
  // Times pair up in text order; every pair must be one range
  // the brief states for every day the row names.
  for (let i = 0; i + 1 < times.length; i += 2) {
    const key = `${times[i]}-${times[i + 1]}`;
    if (![...days].every((d) => briefHours.byDay.get(d)?.has(key) === true)) {
      return false;
    }
  }
  return true;
}

function stripPhones(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(PHONE_RE, "").replace(/\s{2,}/g, " ").replace(/[\s:,-]+$/, "").trim();
  }
  if (Array.isArray(value)) return value.map(stripPhones);
  if (isObj(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = stripPhones(v);
    return out;
  }
  return value;
}

/**
 * Deep-scrub untraceable founding-year adjuncts from every string
 * in a plan (Golden attempt 7, 2027-01-01). Trace source is the
 * owner's own words: their brief plus their business-profile
 * facts. Only the adjunct is removed — counts, ratings, and
 * testimonials still honest-fail at the fabrication guard, and no
 * placeholder or extra model turn is introduced.
 */
function scrubPlanFoundingYears<T>(value: T, traceFacts: string | undefined): T {
  if (typeof value === "string") {
    return scrubUntraceableFoundingYears(value, traceFacts) as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => scrubPlanFoundingYears(v, traceFacts)) as T;
  }
  if (isObj(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = scrubPlanFoundingYears(v, traceFacts);
    }
    return out as T;
  }
  return value;
}

function foundingTraceFacts(
  userBrief: string | undefined,
  providedFacts: string | undefined,
): string | undefined {
  const parts = [userBrief, providedFacts].filter(
    (x): x is string => typeof x === "string" && x.trim().length > 0,
  );
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function repairSitePlan(
  raw: Record<string, unknown>,
  pack: import("./topic-packs/types").TopicPack,
  opts?: { userBrief?: string; providedFacts?: string },
): Record<string, unknown> {
  const plan = scrubPlanFoundingYears(
    stripPhones(JSON.parse(JSON.stringify(raw))) as Record<string, unknown>,
    foundingTraceFacts(opts?.userBrief, opts?.providedFacts),
  );
  const GENERIC_TITLE = /^(your business|your website|litt chat|untitled( project)?|business|website|home|index)$/i;
  const heroHeading = isObj(plan.hero) ? str(plan.hero.heading, 80) : undefined;
  let title = str(plan.title, 80) ?? "";
  if (!title || GENERIC_TITLE.test(title.trim())) {
    title = heroHeading && !GENERIC_TITLE.test(heroHeading.trim())
      ? heroHeading.replace(/\s*[|\u2013\u2014-]\s*.*$/, "").trim()
      : pack.label;
  }
  plan.title = title;
  const cityMatch = `${heroHeading ?? ""}`.match(/\bin ([A-Z][A-Za-z]+(?: [A-Z][A-Za-z]+)?)\b/)
    ?? title.match(/^([A-Z][A-Za-z]+(?: [A-Z][A-Za-z]+)?) (?:Dog|Cat|Pet|Grooming|Salon|Studio|Plumbing|Roofing|Auto|Cleaning|Construction)\b/);
  const city = cityMatch?.[1] ?? "";
  const fillPattern = (pattern: string) => pattern
    .replace(/\{Business\}/g, title)
    .replace(/\{City\}/g, city)
    .replace(/\{State\}/g, "")
    .replace(/\s+in\s*(?=[,|\u2013\u2014-]|$)/g, "")
    .replace(/\s*([,|])\s*$/g, "")
    .replace(/\s{2,}/g, " ").trim();
  // Light photo-led archetype default: a model-chosen dark theme on a
  // pack build becomes the pack's own (light) default. A design the
  // USER's brief explicitly stated is not model-chosen, so it wins
  // over both the plan and the pack default (2026-12-18 defect:
  // "dark design with green accents" must not repair into a light
  // theme with an orange hue). No brief supplied → behavior unchanged.
  const briefDesign = opts?.userBrief ? designFromBrief(opts.userBrief) : undefined;
  // Sections the brief itself named (2026-12-18): repair consults
  // them for heading choices below, so a brief-requested section is
  // visible as what it is on the approval card. No brief supplied →
  // every behaviour below is unchanged.
  const briefSections = opts?.userBrief ? sectionsFromBrief(opts.userBrief) : undefined;
  // Sections the brief explicitly REFUSED (2026-12-29, Paws Up
  // Austin): repair must never top them back up from the pack, and
  // any the plan already carries are stripped below. The refusal
  // and the plain-words constraints are stamped onto the plan so
  // the approval card, execution validation and HTML assembly all
  // enforce the same constraint.
  const refused = opts?.userBrief
    ? refusedSectionsFromBrief(opts.userBrief)
    : new Set<string>(
        Array.isArray(raw.refusedSections)
          ? raw.refusedSections.filter((k): k is string => typeof k === "string")
          : [],
      );
  if (refused.size > 0) plan.refusedSections = [...refused];
  const galleryMin = opts?.userBrief
    ? requestedGalleryPhotoCount(opts.userBrief)
    : typeof raw.galleryMinPhotos === "number" && raw.galleryMinPhotos > 0
      ? Math.min(12, Math.floor(raw.galleryMinPhotos))
      : null;
  if (galleryMin && !refused.has("gallery")) plan.galleryMinPhotos = galleryMin;
  const userConstraints = opts?.userBrief
    ? userConstraintsFromBrief(opts.userBrief)
    : Array.isArray(raw.userConstraints)
      ? raw.userConstraints.filter((c): c is string => typeof c === "string")
      : [];
  if (userConstraints.length > 0) plan.userConstraints = userConstraints;
  // Fields the brief explicitly named for its form (2026-12-18):
  // authoritative the same way brief sections and design are — the
  // form merge below guarantees them under the brief's own labels.
  const briefFormFields = opts?.userBrief ? formFieldsFromBrief(opts.userBrief) : undefined;
  const theme = str(plan.theme, 16)?.toLowerCase();
  if (briefDesign?.theme) {
    // A theme the brief itself stated wins over the plan's theme
    // (Runs 13/14: "warm and professional" repaired into the plan's
    // ocean because only dark was honored here).
    plan.theme = briefDesign.theme;
  } else if (!theme || theme === "dark" || !THEMES[theme]) {
    plan.theme = pack.themeDefaults?.theme ?? "light";
  }
  if (briefDesign?.accentHue !== undefined) {
    plan.accentHue = briefDesign.accentHue;
  } else if (plan.accentHue === undefined && pack.themeDefaults?.accentHue !== undefined) {
    plan.accentHue = pack.themeDefaults.accentHue;
  }
  if (!str(plan.description, 200) || String(plan.description).trim().length < 30) {
    plan.description = fillPattern(pack.seo.descriptionPattern);
  }
  if (copyMentionsRefused(String(plan.description ?? ""), refused)) {
    plan.description = `${title} — quality service, clear communication, and care you can count on.`;
  }
  // SEO title: regenerate when missing OR when a model-supplied title
  // lacks the pack pattern's topic literal -- validation bounces that
  // shape (2026-12-12: "must include pet services in") and the retry
  // turn is the one provider failures kill.
  const seoLiteral = pack.seo.titlePattern
    .split(/\{[^}]+\}/)
    .map((part) => part.trim().toLowerCase().replace(/\s+(in|at|for)$/, ""))
    .filter((part) => part.length >= 3)
    .sort((a, b) => b.length - a.length)[0];
  const seoTitle = str(plan.seoTitle, 140);
  if (!seoTitle || /your area|your business|litt chat/i.test(seoTitle) || !seoTitle.toLowerCase().includes(title.toLowerCase()) || (seoLiteral && !seoTitle.toLowerCase().includes(seoLiteral))) {
    plan.seoTitle = fillPattern(pack.seo.titlePattern);
  }
  const rawSections = (Array.isArray(plan.sections) ? plan.sections.filter(isObj) : []) as Array<Record<string, unknown>>;
  // Kind inference (2026-12-12 dog rebuild): models regularly emit
  // sections keyed by type/name or heading only, with no kind field.
  // Validation then bounces every section and the retry turn is the
  // one provider failures kill. Infer the kind deterministically
  // from the section's own shape/heading; a section with no usable
  // shape is dropped and the pack top-up below synthesizes the
  // required replacement.
  const KIND_SYNONYMS: Record<string, string> = {
    service: "services", offerings: "services", packages: "pricing",
    prices: "pricing", reviews: "testimonials", testimonial: "testimonials",
    photos: "gallery", images: "gallery", questions: "faq",
    book: "booking", reservation: "booking", appointment: "booking",
    story: "about", welcome: "about", location: "contact",
    "service area": "areas", "service areas": "areas", steps: "process",
    "how it works": "process", highlights: "features", benefits: "features",
  };
  const inferKind = (sec: Record<string, unknown>): string | undefined => {
    const declared = [sec.kind, sec.type, sec.sectionType, sec.name]
      .map((v) => (typeof v === "string" ? v.trim().toLowerCase() : ""))
      .find(Boolean);
    if (declared) {
      if (KNOWN_KINDS.has(declared)) return declared;
      if (KIND_SYNONYMS[declared]) return KIND_SYNONYMS[declared];
    }
    const heading = String(sec.heading ?? sec.title ?? "").toLowerCase();
    for (const [word, kind] of Object.entries(KIND_SYNONYMS)) {
      if (heading.includes(word)) return kind;
    }
    for (const kind of KNOWN_KINDS) if (heading.includes(kind)) return kind;
    const items = Array.isArray(sec.items) ? sec.items.filter(isObj) : [];
    if (Array.isArray(sec.images) && sec.images.length) return "gallery";
    if (Array.isArray(sec.plans) && sec.plans.length) return "pricing";
    if (Array.isArray(sec.fields) && sec.fields.length) return "booking";
    if (Array.isArray(sec.towns) && sec.towns.length) return "areas";
    if (items.some((it) => it.quote)) return "testimonials";
    if (items.some((it) => it.question)) return "faq";
    if (items.some((it) => it.price)) return "pricing";
    if (items.some((it) => it.day && it.hours)) return "hours";
    if (items.length) return "features";
    if (str(sec.text, 1200)) return "text";
    return undefined;
  };
  const sections: Array<Record<string, unknown>> = [];
  for (const sec of rawSections) {
    const kind = inferKind(sec);
    if (!kind) continue;
    sec.kind = kind;
    sections.push(sec);
  }
  // Singleton dedupe (duplicate Hours/Contact/Gallery shipped when
  // model + pack top-up both emitted them): keep first, merge gallery.
  {
    const SINGLETONS = new Set(["hours","gallery","contact","footer","areas","faq","process"]);
    const seenKind = new Map<string, Record<string, unknown>>();
    for (let i = sections.length - 1; i >= 0; i--) {
      const kind = String(sections[i].kind).toLowerCase();
      if (!SINGLETONS.has(kind)) continue;
      const first = seenKind.get(kind);
      if (!first) { seenKind.set(kind, sections[i]); continue; }
      // iterating backwards: sections[i] is earlier = keeper
      if (kind === "gallery") {
        const imgs: unknown[] = [...(Array.isArray(sections[i].images) ? (sections[i].images as unknown[]) : []), ...(Array.isArray(first.images) ? (first.images as unknown[]) : [])];
        sections[i].images = [...new Set(imgs.filter((x): x is string => typeof x === "string"))];
      }
      sections.splice(sections.indexOf(first), 1);
      seenKind.set(kind, sections[i]);
    }
  }
  // Refused sections leave here, by kind or synonym heading
  // ("Happy guests" is the gallery the brief refused).
  for (let i = sections.length - 1; i >= 0; i--) {
    if (sectionMatchesRefused(sections[i], refused)) sections.splice(i, 1);
  }
  plan.sections = sections;
  // Focus from headings/title only — image keywords themselves must
  // not defeat the check (a cat keyword in a dog gallery is the bug).
  const copyText = [title, String(isObj(plan.hero) ? plan.hero.heading ?? "" : ""), ...sections.map((s) => String(s.heading ?? ""))]
    .join(" ").toLowerCase();
  const dogFocused = /\b(dogs?|pupp(?:y|ies))\b/.test(copyText) && !/\bcats?\b/.test(copyText);
  const catFocused = /\bcats?\b/.test(copyText) && !/\b(dogs?|pupp(?:y|ies))\b/.test(copyText);
  const subjectOk = (s: string) =>
    !(dogFocused && /\b(cats?|kittens?)\b/i.test(s)) && !(catFocused && /\b(dogs?|pupp(?:y|ies))\b/i.test(s));
  const allowedSubjects = [...pack.images.required, ...pack.images.allowed].filter(subjectOk);
  const heroSubjects = pack.hero.imageSubjects.filter(subjectOk);
  const hero = isObj(plan.hero) ? plan.hero : {};
  plan.hero = hero;
  // Off-list hero subjects bounce pre-approval (2026-12-12 compose
  // read-back proof: "coffee shop" vs restaurant-food subjects) — snap
  // to a pack hero subject deterministically instead of a model retry.
  const heroImage = str(hero.image, 80);
  if (!heroImage || !subjectOk(heroImage) ||
      !heroSubjects.some((s) => s.toLowerCase() === heroImage.toLowerCase())) {
    hero.image = heroSubjects[0] ?? allowedSubjects[0];
  }
  if (!str(hero.heading, 140)) hero.heading = title;
  if (!str(hero.cta, 40) && !str(hero.button, 40)) hero.cta = pack.hero.cta;
  if ((refused.has("booking") || refused.has("form")) &&
      copyMentionsRefused(`${String(hero.cta ?? "")} ${String(hero.button ?? "")} ${String(hero.href ?? "")}`, refused)) {
    hero.cta = "Contact us";
    delete hero.button;
    hero.href = "#contact";
  }

  // Archetype polish (2026-12-12): starter wording never ships.
  // Pack demo content carries real topic copy; the generic fallback
  // is honest topic copy from the pack itself, never placeholder
  // instructions addressed to the owner.
  const demo = pack.demoContent;
  const aboutTextRaw = demo?.about
    ? demo.about.replace(/\{Business\}/g, title)
    : `Welcome to ${title}. ${pack.summary}`;
  const aboutText = copyMentionsRefused(aboutTextRaw, refused)
    ? `Welcome to ${title}. Quality service, clear communication, and care you can count on.`
    : aboutTextRaw;
  const footerTextRaw = demo?.footer
    ? demo.footer.replace(/\{Business\}/g, title)
    : `${title} — ${pack.summary} Book online or get in touch to get started.`;
  const footerText = copyMentionsRefused(footerTextRaw, refused)
    ? `${title} — quality service and clear communication. Get in touch to get started.`
    : footerTextRaw;
  const isStarterText = (v: unknown): boolean =>
    /starter wording|starter footer|tell your story here|good to know \d|sample (title|text|feature)/i.test(String(v ?? ""));
  const genericItems = (label: string, n: number, fields: string[]): Array<Record<string, unknown>> => {
    if (demo?.features?.length && fields.includes("title") && fields.includes("text")) {
      return demo.features.slice(0, Math.max(n, 1)).map((d) => ({ ...d }));
    }
    return Array.from({ length: n }, () => {
      const item: Record<string, unknown> = {};
      for (const f of fields) {
        item[f] = f === "quote"
          ? "Sample review — replace this with a real customer review."
          : f === "author" ? "Sample review"
          : f === "title" ? label
          : pack.summary;
      }
      if (!item.title && fields.includes("text")) item.title = label;
      return item;
    });
  };

  const synthesize = (req: import("./topic-packs/types").PackSectionReq): Record<string, unknown> => {
    const sec: Record<string, unknown> = { kind: req.kind, heading: req.headingHints?.[0] ?? req.label };
    const n = Math.max(req.minItems ?? 1, 1);
    if (req.kind === "gallery") {
      sec.images = allowedSubjects.slice(0, Math.max(n, pack.completeness.galleryMinImages, 4));
    } else if (req.kind === "hours") {
      // Run 13 follow-up (2026-12-22): the pack's demoHours no
      // longer stand in for the business's hours. They are template
      // day/time rows the brief never gave: the fabrication guard
      // flags them as invented, the placeholder settlement then
      // rewrites them to "[Your opening hours]", and the stored
      // page ships placeholder text (Run 13's exact chain). The
      // honest synthesized hours block is the by-appointment line —
      // a section with no day/time claims at all.
      sec.items = [{ day: "Visit", hours: "By appointment — book online for current hours" }];
      sec.text = "By appointment — book online for current availability.";
    } else if (req.kind === "contact") {
      sec.items = [{ title: "Book online", text: "Use the booking form below and we will confirm your visit." }];
    } else if (req.kind === "booking" || req.kind === "form") {
      const block = pack.requiredBlocks.find((b) => b.block === "booking" || b.block === "form");
      sec.formKind = block?.formKind ?? (req.kind === "booking" ? "reservation" : "contact");
      const names = block?.fields?.length ? block.fields : ["name", "phone", "date"];
      sec.fields = names.map((name) => ({
        name: name.replace(/\s+/g, "_"),
        label: name.replace(/\b\w/g, (c) => c.toUpperCase()),
        type: name === "phone" ? "tel" : name === "date" ? "date" : name === "email" ? "email" : "text",
      }));
    } else if (req.kind === "about" || req.kind === "text" || req.kind === "prose") {
      sec.text = aboutText;
    } else if (req.kind === "footer") {
      sec.text = footerText;
    } else if (req.kind === "testimonials") {
      // Run 13 follow-up (2026-12-22): never synthesized. A
      // testimonials section is created only from reviews the user
      // actually provided (the required-sections loop below skips
      // this kind when the plan has none, and the post-loop filter
      // drops items that do not trace to the brief). An empty shell
      // here is removed by that filter if it is ever assigned.
      sec.items = [];
    } else if (req.kind === "pricing") {
      sec.plans = [{ name: "Sample package", price: "Ask for pricing", features: ["Sample pricing — final quote confirmed before work starts"] }];
    } else if (req.kind === "faq") {
      sec.items = genericItems(req.label, Math.max(n, 3), ["question", "answer"]).map((it, i) => ({
        question: ["How do I get started?","What does it cost?","How soon can you help?"][i % 3], answer: "Use the request form and we will confirm details, timing, and pricing with you directly.",
      }));
    } else if (req.kind === "areas") {
      sec.towns = [title.replace(/\s+(dog grooming|grooming|salon|studio|services?)$/i, "").trim() || "Local area"];
    } else if (req.kind === "services" && pack.demoServices?.length) {
      // Content archetype (2026-12-12): a synthesized services
      // section carries real demo service names + prices, never
      // "Services 1 / Starter wording" placeholders. Demo entries
      // are pack template content: pack-sourced, prices plain
      // (price provenance, above).
      sec.items = pack.demoServices.slice(0, Math.max(n, 1)).map(packDemoServiceItem);
    } else {
      sec.items = genericItems(req.label, n, req.requiredFields?.length ? req.requiredFields : ["title", "text"]);
    }
    return sec;
  };

  // Top up / fix existing sections, then synthesize missing ones.
  const used = new Set<Record<string, unknown>>();
  for (const req of pack.requiredSections) {
    if (refused.has(req.kind)) continue;
    let sec = sections.find((s) => String(s.kind).toLowerCase() === req.kind && !used.has(s));
    if (!sec && req.kind === "testimonials") {
      // Run 13 follow-up (2026-12-22): a missing testimonials
      // section is left missing. Synthesizing one produced the
      // "Sample review — replace this with a real customer review."
      // cards Run 13 shipped; pack validation now accepts the
      // absence (presence-conditional), so there is nothing to fill.
      continue;
    }
    if (!sec) {
      sec = synthesize(req);
      sections.push(sec);
      // A brief that asked for an about section gets a heading that
      // says so when the pack offers one ("About us"), not only the
      // pack's lead label ("How we care") — the approval card shows
      // headings, and the user asked for the section by name
      // (2026-12-18 live plan failure).
      if (req.kind === "about" && briefSections?.about) {
        const hint = req.headingHints?.find((h) => /about/i.test(h));
        if (hint) sec.heading = hint;
      }
    }
    used.add(sec);
    const min = req.minItems ?? 0;
    if (req.kind === "gallery") {
      // Runs 13/14 (2026-12-24): the plan's on-topic gallery subjects
      // ("dog grooming bath", "happy groomed dog", …) were dropped
      // for not exactly matching the pack list, then topped up with
      // the pack's generic subjects in list order — veterinarian,
      // agility, dog walker, adoption on a grooming site. Those
      // labels verify hardest and read off-topic, and the gallery
      // shipped 0-1 photos. A plan subject survives when it is
      // subject-safe and shares a topic token with the pack's own
      // subjects/match vocabulary; top-up prefers pack subjects
      // sharing tokens with the kept subjects and page copy.
      // Topic evidence is a subject word, never a function word
      // (PR #1366 round 1: "astronaut with helmet" survived repair
      // on the strength of "with"). Distinct subjects only:
      // duplicates never count toward coverage.
      const topicTokens = topicTokenSet(pack);
      const seenSubjects = new Set<string>();
      const images = (Array.isArray(sec.images) ? sec.images.filter((x): x is string => typeof x === "string") : [])
        .filter((x) => {
          const key = x.trim().toLowerCase();
          if (!key || seenSubjects.has(key)) return false;
          seenSubjects.add(key);
          return subjectOk(x) && sharesTopicToken(x, topicTokens);
        });
      const keptTokens = new Set(
        (images.length ? images.join(" ") : copyText)
          .toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2),
      );
      const topUp = [...allowedSubjects]
        .map((s) => ({
          s,
          score: s.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2 && keptTokens.has(w)).length,
        }))
        .sort((a, b) => b.score - a.score);
      for (const { s, score } of topUp) {
        if (images.length >= Math.max(min, pack.completeness.galleryMinImages, 4)) break;
        // Unplaceable subjects never fill above the required
        // minimum; below it the ranked order still meets the hard
        // completeness bar, placeable subjects first.
        if (images.length >= Math.max(min, pack.completeness.galleryMinImages) && score === 0) continue;
        if (!images.some((x) => x.toLowerCase() === s.toLowerCase())) images.push(s);
      }
      sec.images = images.slice(0, 8);
      delete sec.items;
    } else if (req.kind === "hours") {
      // Hours are facts: never present invented times as real.
      // A row survives only when the brief states THOSE times for
      // THAT day (PR #1362 Greptile round 2: the round-1 test kept
      // every row when the brief mentioned any weekday next to any
      // time, so "open Monday 9–5" laundered a Monday 8–8 row).
      // Everything else — non-matching model rows and the pack's
      // demoHours alike — collapses to the by-appointment line
      // (Run 13 follow-up, 2026-12-22: demoHours rows were flagged
      // as invented, then settlement-rewritten to "[Your opening
      // hours]" on the stored page). "By appointment" survives
      // either way.
      const briefHours = opts?.userBrief ? parseBriefHours(opts.userBrief) : null;
      const rows = Array.isArray(sec.items) ? sec.items.filter(isObj) : [];
      const kept = briefHours
        ? rows.filter((it) => hoursRowTracesToBrief(it, briefHours))
        : [];
      sec.items = kept.length > 0
        ? kept
        : [{ day: "Visit", hours: "By appointment — book online for current hours" }];
      if (!str(sec.text, 400)) sec.text = "By appointment — book online for current availability.";
    } else if (req.kind === "booking" || req.kind === "form") {
      const block = pack.requiredBlocks.find((b) => b.block === "booking" || b.block === "form");
      if (block?.formKind) sec.formKind = block.formKind;
      const fields = Array.isArray(sec.fields) ? sec.fields.filter(isObj) : [];
      const have = new Set(fields.map((f) => String(f.name ?? "").toLowerCase().replace(/\s+/g, "_")));
      for (const name of block?.fields ?? []) {
        const key = name.replace(/\s+/g, "_");
        if (!have.has(key)) {
          fields.push({ name: key, label: name.replace(/\b\w/g, (c) => c.toUpperCase()), type: name === "phone" ? "tel" : name === "date" ? "date" : "text" });
        }
      }
      sec.fields = fields;
    } else if (req.kind === "services" && pack.demoServices?.length) {
      // Content archetype (2026-12-12 dog proof): the model emitted
      // starter-wording service placeholders with no names/prices and
      // repair topped them up with more of the same. Replace every
      // placeholder-shaped item with a demo service (real name, pack
      // price), keep real model items, and top up to the pack
      // minimum from the demo list. A real item missing a price gets
      // NO invented price — only demo entries carry one, and theirs
      // is pack template content, rendered plainly (price
      // provenance, above).
      const isPlaceholderItem = (it: Record<string, unknown>): boolean => {
        const title = String(it.title ?? it.name ?? "");
        const text = String(it.text ?? it.description ?? "");
        return /starter wording|sample (title|text|feature)/i.test(`${title} ${text}`) ||
          new RegExp(`^${req.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\d+$`, "i").test(title.trim()) ||
          /^(services?|features?|cards?) \d+$/i.test(title.trim());
      };
      const existing = (Array.isArray(sec.items) ? sec.items.filter(isObj) : [])
        .filter((it) => String(it.title ?? it.name ?? "").trim() && !isPlaceholderItem(it));
      const usedTitles = new Set(existing.map((it) => String(it.title ?? it.name ?? "").trim().toLowerCase()));
      const demos = pack.demoServices.filter((d) => !usedTitles.has(d.title.toLowerCase()));
      const items: Array<Record<string, unknown>> = [...existing];
      for (const d of demos) {
        if (items.length >= Math.max(min, existing.length)) break;
        items.push(packDemoServiceItem(d));
      }
      // A section that was ALL placeholders becomes the full demo set
      // (up to the pack minimum), not a single demo card.
      if (existing.length === 0) {
        sec.items = pack.demoServices.slice(0, Math.max(min, 1)).map(packDemoServiceItem);
      } else {
        sec.items = items;
      }
    } else if (min > 0 && Array.isArray(sec.items)) {
      const fields = req.requiredFields?.length ? req.requiredFields : ["title", "text"];
      while (sec.items.length < min) sec.items.push(...genericItems(req.label, 1, fields));
      for (const it of sec.items.filter(isObj)) {
        for (const f of fields) {
          if (!String(it[f] ?? "").trim()) it[f] = f === "author" ? "Sample review" : `Sample ${f} — update with your real details.`;
        }
      }
    } else if (min > 0 && !Array.isArray(sec.items) && req.kind !== "about") {
      const fresh = synthesize(req);
      Object.assign(sec, fresh);
    }
    if ((req.kind === "about" || req.kind === "text" || req.kind === "prose") &&
        (!str(sec.text, 1200) && !str(sec.subheading, 1200) || isStarterText(sec.text))) {
      sec.text = aboutText;
    }
    if (req.kind === "footer" && (!str(sec.text, 400) || isStarterText(sec.text))) {
      sec.text = footerText;
    }
    if ((req.kind === "features" || req.kind === "cards") && Array.isArray(sec.items)) {
      const items = sec.items.filter(isObj);
      const placeholder = (it: Record<string, unknown>) =>
        isStarterText(it.text ?? it.description) || /^(good to know|features?|cards?) \d+$/i.test(String(it.title ?? it.name ?? "").trim());
      if (items.length && items.every(placeholder) && demo?.features?.length) {
        sec.items = demo.features.slice(0, Math.max(min, 1)).map((d) => ({ ...d }));
      }
    }
  }
  // A brief that asked for a photo gallery gets a gallery section
  // that reads as one on the approval card: a testimonial-flavoured
  // pack heading ("Happy guests") hides it (2026-12-18 live plan
  // failure). Only the heading changes; the images are untouched.
  if (briefSections?.gallery) {
    for (const sec of sections) {
      if (String(sec.kind).toLowerCase() !== "gallery") continue;
      if (!/gallery|photo|our work/i.test(String(sec.heading ?? ""))) sec.heading = "Gallery";
    }
  }
  for (const sec of sections) {
    if (/^litt$/i.test(String(sec.kicker ?? "").trim())) delete sec.kicker;
  }
  // Testimonials are facts (Run 13 follow-up, 2026-12-22): a review
  // survives repair only if its words trace to the user's own brief
  // — the one place real customer words can come from. The old rule
  // labeled every testimonial a sample and shipped the label as page
  // content ("Sample review — replace this with a real customer
  // review." — Run 13 carried two). Now: sample-marked and untraced
  // items are dropped, a section left with nothing is removed
  // entirely (pack validation accepts the absence), and a kept
  // review renders as the real thing it is — no sample stamp, no
  // invented attribution (stripQuoteAttribution still removes any
  // dash-attribution baked into the quote text).
  //
  // Round 2 (PR #1362 Greptile): the trace is quoteTracesToBrief —
  // a contiguous or review-shaped-span match, never bag-of-words —
  // and an item whose attribution the brief does not carry is
  // DROPPED with its quote, not de-attributed and kept: an invented
  // name lent the quote credibility, and deleting the name while
  // keeping the words laundered the pair into an anonymous
  // endorsement the owner never supplied either.
  const briefText = opts?.userBrief ?? "";
  const briefNorm = normalizeBriefText(briefText);
  // A section that survives the filter but sits below the pack's
  // testimonials floor is dropped too: pack validation binds a
  // PRESENT section to the floor, and bouncing the whole build over
  // one real-but-lonely review would trade an honest page for a
  // failed run. Absence stays the honest outcome.
  const testimonialsFloor = Math.max(
    pack.completeness.testimonialsMin ?? 0,
    pack.requiredSections.find((r) => r.kind === "testimonials")?.minItems ?? 0,
  );
  for (let si = sections.length - 1; si >= 0; si--) {
    const sec = sections[si];
    if (String(sec.kind).toLowerCase() !== "testimonials") continue;
    const items = (Array.isArray(sec.items) ? sec.items.filter(isObj) : []).filter((it) => {
      const quote = stripQuoteAttribution(String(it.quote ?? it.text ?? ""));
      // Provenance stamps are recomputed here from the brief: a
      // model-supplied stamp is forged until repair re-earns it.
      delete it.tracedToBrief;
      delete it.ownerSupplied;
      if (!quote || /sample|replace (?:this|it) with/i.test(quote)) return false;
      if (!quoteTracesToBrief(quote, briefText)) return false;
      // The attribution is a fact too (round 2): a named author the
      // brief does not carry drops the whole item — the quote is
      // NOT kept as an anonymous endorsement. A sample-marked
      // author is placeholder metadata, not an attribution: it is
      // deleted and the traced quote stands on its own.
      const author = String(it.author ?? it.name ?? "").trim();
      if (author && !/^sample/i.test(author)) {
        const authorNorm = normalizeBriefText(author);
        if (!authorNorm || !briefNorm.includes(authorNorm)) return false;
      } else if (author) {
        delete it.author;
        delete it.name;
      }
      it.quote = quote;
      it.tracedToBrief = true;
      // Avatars render as initials (renderTestimonials), never an
      // external image: a plan-supplied avatar URL is an asset
      // nothing resolved, and the Dec 18 live rerun shipped three
      // that failed to load. Strip the fields so no downstream
      // consumer can emit them either.
      delete it.avatar;
      delete it.avatarUrl;
      delete it.avatar_url;
      delete it.image;
      delete it.photo;
      return true;
    });
    if (items.length === 0 || items.length < testimonialsFloor) {
      sections.splice(si, 1);
    } else {
      sec.items = items;
    }
  }
  for (const sec of sections) {
    if (String(sec.kind).toLowerCase() === "contact" && Array.isArray(sec.items)) {
      for (const it of sec.items.filter(isObj)) {
        if (!String(it.text ?? "").trim() || /add your (phone|address)/i.test(String(it.text))) {
        it.text = refused.has("booking") || refused.has("form")
          ? "Get in touch and we will reply with next steps."
          : "Book online using the form below.";
      }
      }
    }
  }
  // Must-mention copy + banned phrases.
  let repairedCopy = JSON.stringify(plan).toLowerCase();
  for (const fact of pack.copy.mustMention) {
    if (copyMentionsRefused(fact, refused)) continue;
    if (!repairedCopy.includes(fact.toLowerCase())) {
      const target = sections.find((s) => ["features", "about", "footer"].includes(String(s.kind).toLowerCase())) ?? sections[sections.length - 1];
      if (target) target.text = `${String(target.text ?? "")} Please note: ${fact}.`.trim();
      repairedCopy = JSON.stringify(plan).toLowerCase();
    }
  }
  // Duplicate form fields/sections (Larry 2026-12-13): model + pack
  // top-up produced Name/Your name, Phone/phone_number twice, and
  // form+booking both. Canonicalize field identity, merge into ONE form.
  const canonField = (f: Record<string, unknown>): string => {
    const raw = `${String(f.name ?? "")} ${String(f.label ?? "")}`.toLowerCase().replace(/[^a-z]+/g, " ").trim();
    if (/\b(e ?mail)\b/.test(raw)) return "email";
    if (/\b(phone|tel|mobile|cell)\b/.test(raw)) return "phone";
    if (/\b(date|day|when)\b/.test(raw)) return "date";
    if (/\b(time)\b/.test(raw)) return "time";
    // Breed is its own field, checked BEFORE the pet rule: the old
    // single (pet|dog|breed) bucket canonicalized "dog breed" to
    // "pet" and the merge below renamed it pet_name — a brief that
    // asked for a breed field shipped a form with "Pet name" twice
    // over and no breed anywhere (2026-12-18 live rerun).
    if (/\b(breed)\b/.test(raw)) return "breed";
    if (/\b(pet|dog)\b/.test(raw)) return "pet";
    if (/\b(service|treatment|package)\b/.test(raw)) return "service";
    if (/\b(note|message|detail|comment|request)\b/.test(raw)) return "notes";
    if (/\b(name)\b/.test(raw)) return "name";
    return raw.replace(/\s+/g, "_") || "field";
  };
  const formSections = sections.filter((x) => ["form", "booking"].includes(String(x.kind).toLowerCase()));
  if (formSections.length > 0) {
    const keep = formSections[0];
    const seen = new Set<string>();
    const merged: Array<Record<string, unknown>> = [];
    for (const sec of formSections) {
      for (const f of (Array.isArray(sec.fields) ? sec.fields.filter(isObj) : [])) {
        const key = canonField(f);
        if (seen.has(key)) continue;
        seen.add(key);
        // Pack validation requires exact "pet name"; canonicalize TO it,
        // never delete the top-up as duplicate of loose "pet" (bounce loop).
        // Breed canonicalizes to its own field name, distinct from
        // pet_name — the Dec 18 brief asked for both side by side.
        merged.push(
          key === "pet" ? { ...f, name: "pet_name", label: "Pet name" }
          : key === "breed" ? { ...f, name: "dog_breed", label: /breed/i.test(String(f.label ?? "")) ? f.label : "Dog breed" }
          : { ...f },
        );
      }
    }
    // Brief-named fields are authoritative (2026-12-18): every field
    // the brief listed must be in the form under the brief's own
    // label, first, in brief order — whatever the model and the pack
    // top-up produced. Fields the brief did not name keep their
    // merged order after them.
    if (briefFormFields?.length) {
      const usedFields = new Set<Record<string, unknown>>();
      const ordered: Array<Record<string, unknown>> = [];
      for (const bf of briefFormFields) {
        const key = canonField({ name: bf.name, label: bf.label });
        const existing = merged.find((f) => !usedFields.has(f) && canonField(f) === key);
        if (existing) {
          usedFields.add(existing);
          ordered.push({ ...existing, label: bf.label });
        } else {
          ordered.push({
            name: bf.name, label: bf.label, type: bf.type,
            ...(bf.required ? { required: true } : {}),
          });
        }
      }
      for (const f of merged) if (!usedFields.has(f)) ordered.push(f);
      keep.fields = ordered;
    } else {
      keep.fields = merged;
    }
    for (const extra of formSections.slice(1)) sections.splice(sections.indexOf(extra), 1);
  }
  // Price provenance (2026-12-18): whatever path a services item
  // arrived by, it leaves repair carrying its source. Pack-sourced
  // items render plainly (any sample stamp left in their text is
  // stripped); a model item carrying a price of its own is marked
  // model-sourced and keeps the honest sample label in its text.
  for (const sec of sections) {
    if (String(sec.kind).toLowerCase() !== "services" || !Array.isArray(sec.items)) continue;
    for (const it of sec.items.filter(isObj)) {
      if (it.priceSource === "pack") {
        if (typeof it.text === "string") it.text = stripSamplePriceNote(it.text);
        if (typeof it.description === "string") it.description = stripSamplePriceNote(it.description);
      } else if (String(it.price ?? "").trim()) {
        it.priceSource = "model";
        const textKey = typeof it.text === "string" && it.text.trim() ? "text" : typeof it.description === "string" ? "description" : "text";
        const current = String(it[textKey] ?? "");
        if (!/sample price/i.test(current)) {
          it[textKey] = `${current} ${SAMPLE_PRICE_NOTE}`.trim();
        }
      }
    }
  }
  // Dedupe gallery subjects + service titles (no repeats).
  for (const sec of sections) {
    if (Array.isArray(sec.images)) {
      sec.images = [...new Set(sec.images.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean))];
    }
    if (String(sec.kind).toLowerCase() === "services" && Array.isArray(sec.items)) {
      const seenT = new Set<string>();
      sec.items = sec.items.filter((it) => {
        if (!isObj(it)) return false;
        const t = String(it.title ?? it.name ?? "").trim().toLowerCase();
        if (!t || seenT.has(t)) return false;
        seenT.add(t);
        return true;
      });
    }
  }

  // Full-love standard (Larry 2026-12-13): every pack build carries
  // services 6+, gallery 4+, how, why, area, FAQ 5+, quote form, footer.
  const ensureKind = (kind: string, heading: string, make: () => Record<string, unknown>) => {
    let sec = sections.find((x) => String(x.kind).toLowerCase() === kind);
    if (!sec) {
      sec = { kind, heading, ...make() };
      // A refused kind is never ensured back in (2026-12-29): the
      // caller tops up a detached dummy that never reaches the plan.
      if (!refused.has(kind)) sections.push(sec);
    }
    return sec;
  };
  const svc = ensureKind("services", "Services", () => ({ items: [] }));
  if (!Array.isArray(svc.items)) svc.items = [];
  {
    const haveTitles = new Set((svc.items as Array<Record<string, unknown>>).map((i) => String(i.title ?? i.name ?? "").trim().toLowerCase()));
    for (const d of pack.demoServices ?? []) {
      if ((svc.items as unknown[]).length >= 6) break;
      if (haveTitles.has(d.title.trim().toLowerCase())) continue;
      haveTitles.add(d.title.trim().toLowerCase());
      (svc.items as unknown[]).push(packDemoServiceItem(d));
    }
    const extras = ["Consultation", "Maintenance", "Follow-up care", "Custom work"];
    for (const title2 of extras) {
      if ((svc.items as unknown[]).length >= 6) break;
      if (haveTitles.has(title2.toLowerCase())) continue;
      (svc.items as unknown[]).push({ title: title2, text: pack.summary });
    }
  }
  const gal = ensureKind("gallery", "Gallery", () => ({ images: [] }));
  {
    const heroSubj = String((plan.hero as Record<string, unknown>)?.image ?? "").toLowerCase();
    const have = (Array.isArray(gal.images) ? gal.images.filter((x): x is string => typeof x === "string") : [])
      .filter((x) => x.toLowerCase() !== heroSubj);
    // Fill is relevance-ranked, never raw pack order (PR #1366
    // round 1: fill-to-six walked allowedSubjects in list order and
    // added "veterinarian examining puppy" to a grooming gallery).
    // Rank by subject-token overlap with the kept gallery subjects
    // (page copy when the gallery starts empty); a subject sharing
    // nothing with a non-empty gallery is unplaceable and never
    // fills — a smaller honest gallery beats an off-topic one.
    const rankTokens = new Set(
      (have.length ? have.join(" ") : copyText)
        .toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2),
    );
    const ranked = [...allowedSubjects]
      .map((subj) => ({
        subj,
        score: subj.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2 && rankTokens.has(w)).length,
      }))
      .sort((a, b) => b.score - a.score);
    for (const { subj, score } of ranked) {
      if (have.length >= 6) break;
      // Unplaceable subjects never fill above the required minimum.
      if (have.length >= pack.completeness.galleryMinImages && score === 0) continue;
      if (subj.toLowerCase() === heroSubj || have.some((x) => x.toLowerCase() === subj.toLowerCase())) continue;
      have.push(subj);
    }
    gal.images = have.slice(0, 8);
  }
  ensureKind("process", "How it works", () => ({ items: [
    { title: "Tell us what you need", text: "Share the details in the request form." },
    { title: "We confirm the plan", text: "We reply with next steps and timing to confirm." },
    { title: "We get it done", text: "Quality work, checked before we call it finished." },
  ] }));
  ensureKind("features", "Why choose us", () => ({ items: demo?.features?.length ? demo.features.slice(0, 4).map((d) => ({ ...d })) : [
    { title: "Local and accountable", text: pack.summary },
    { title: "Clear communication", text: "Straight answers before, during, and after the job." },
    { title: "Quality checked", text: "We check the finished work before calling it done." },
  ] }));
  ensureKind("areas", "Service area", () => ({ towns: [title.replace(/\s+(dog grooming|grooming|salon|studio|services?)$/i, "").trim() || "Local area"] }));
  const faq = ensureKind("faq", "Frequently asked questions", () => ({ items: [] }));
  if (!Array.isArray(faq.items)) faq.items = [];
  const faqSeed = [
    ["How do I get started?", "Use the request form and we will confirm the next step."],
    ["What does it cost?", "Pricing depends on the job — ask for a quote; no price is promised here."],
    ["How soon can you help?", "Timing depends on availability; we confirm it with you directly."],
    ["What areas do you serve?", "See the service area section; ask if your town is not listed."],
    ["What should I prepare?", "Share photos and details in your request so we can plan properly."],
  ];
  while ((faq.items as unknown[]).length < 5) {
    const [question, answer] = faqSeed[(faq.items as unknown[]).length];
    (faq.items as unknown[]).push({ question, answer });
  }
  if (!refused.has("form") && !refused.has("booking") &&
      !sections.some((x) => ["form", "booking"].includes(String(x.kind).toLowerCase()))) {
    sections.push(synthesize({ kind: "form", label: "Request a quote", headingHints: ["Request a quote"] } as never));
  }
  ensureKind("footer", "Footer", () => ({ text: footerText }));
  // Footer last, section cap.
  const footerIdx = sections.findIndex((s) => String(s.kind).toLowerCase() === "footer");
  if (footerIdx >= 0 && footerIdx !== sections.length - 1) {
    const [footer] = sections.splice(footerIdx, 1);
    sections.push(footer);
  }
  // Final refusal sweep: nothing above (top-up, merge, ensure) may
  // leave a refused section or booking-promotion copy in the plan
  // the approval card freezes.
  const finalSections = sections.filter((sec) => !sectionMatchesRefused(sec, refused));
  plan.sections = scrubRefusedBookingCopy(
    finalSections.slice(0, PACK_MAX_SECTIONS), refused,
  ) as Array<Record<string, unknown>>;
  if (isObj(plan.hero)) plan.hero = scrubRefusedBookingCopy(plan.hero, refused);
  // Final founding-year sweep: copy synthesized above (pack
  // top-ups, footer) gets the same untraceable-adjunct scrub as
  // the model copy scrubbed on entry.
  return scrubPlanFoundingYears(
    plan,
    foundingTraceFacts(opts?.userBrief, opts?.providedFacts),
  );
}

/**
 * Strict structural validation of a model-emitted site plan. Returns
 * {ok:false, errors:[...]} with actionable messages the model can fix on
 * a retry — never a silent default that produces a page the user did not
 * ask for.
 */
export function validateSitePlan(raw: unknown, opts?: ValidateSitePlanOptions): SitePlanValidation {
  const errors: string[] = [];
  const pack = opts?.pack;
  const maxSections = pack ? PACK_MAX_SECTIONS : MAX_SECTIONS;
  const maxBytes = pack ? PACK_MAX_PLAN_BYTES : MAX_PLAN_BYTES;
  if (!isObj(raw)) {
    return { ok: false, errors: ["plan must be a JSON object"] };
  }
  if (JSON.stringify(raw).length > maxBytes) {
    return { ok: false, errors: [`plan exceeds ${maxBytes} bytes — simplify it`] };
  }
  const title = str(raw.title, 80);
  if (!title) errors.push('title is required (the site name, e.g. "Ember Roast")');
  // Refused sections (2026-12-29): from the brief when supplied,
  // else the stamp repair/composer froze into the approved plan.
  // They are stripped from the normalized plan and exempt from
  // pack completeness — execution can never resurrect them.
  const refused = opts?.userBrief
    ? refusedSectionsFromBrief(opts.userBrief)
    : new Set<string>(
        Array.isArray(raw.refusedSections)
          ? raw.refusedSections.filter((k): k is string => typeof k === "string")
          : [],
      );
  const sections = (Array.isArray(raw.sections) ? raw.sections.filter(isObj) : [])
    .filter((sec) => !sectionMatchesRefused(sec, refused));
  if (sections.length === 0) errors.push("sections must be a non-empty array — pick at least 2-3 section kinds");
  if (sections.length > maxSections) errors.push(`too many sections (${sections.length} > ${maxSections})`);
  for (const [i, s] of sections.entries()) {
    const kind = str(s.kind, 24)?.toLowerCase();
    if (!kind) {
      errors.push(`sections[${i}].kind is required`);
    } else if (!KNOWN_KINDS.has(kind)) {
      errors.push(`sections[${i}].kind "${kind}" is not one of: ${[...KNOWN_KINDS].join(", ")}`);
    }
    const needsItems = ["features", "services", "cards", "menu", "testimonials", "stats", "contact", "process"].includes(kind ?? "");
    if (needsItems && !objArr(s.items, 9)) {
      errors.push(`sections[${i}] (${kind}) needs an items array of {title,text} objects`);
    }
    if (kind === "gallery" && !strArr(s.images, 8, 80) && !objArr(s.items, 8)) {
      errors.push(`sections[${i}] (gallery) needs an images array of short keyword strings`);
    }
    if (kind === "pricing" && !objArr(s.plans, 4) && !objArr(s.items, 4)) {
      errors.push(`sections[${i}] (pricing) needs a plans array of {name,price,features[]}`);
    }
    if ((kind === "about" || kind === "text" || kind === "prose") && !str(s.text, 1200) && !str(s.subheading, 1200)) {
      errors.push(`sections[${i}] (${kind}) needs a text field with the section's real copy`);
    }
    if (kind === "faq") {
      const items = objArr(s.items, 10);
      if (!items) {
        errors.push(`sections[${i}] (faq) needs an items array of {question,answer} objects`);
      } else if (items.some((it) => !str(it.question ?? it.q ?? it.title, 200) || !str(it.answer ?? it.a ?? it.text, 600))) {
        errors.push(`sections[${i}] (faq) every item needs a question and an answer`);
      }
    }
    if (kind === "hours") {
      const items = objArr(s.items, 8);
      if (!items) {
        errors.push(`sections[${i}] (hours) needs an items array of {day,hours} objects`);
      } else if (items.some((it) => !str(it.day ?? it.label ?? it.title, 40) || !str(it.hours ?? it.value ?? it.text, 60))) {
        errors.push(`sections[${i}] (hours) every item needs a day and its hours`);
      }
    }
    if (kind === "areas" && !objArr(s.items, 24) && !strArr(s.towns, 24, 60)) {
      errors.push(`sections[${i}] (areas) needs an items array of {town} objects or a towns array of names`);
    }
    if (kind === "form" || kind === "booking") {
      const fields = objArr(s.fields, 12);
      if (!fields) {
        errors.push(`sections[${i}] (${kind}) needs a fields array of {name,label,type} objects`);
      } else {
        for (const [j, f] of fields.entries()) {
          if (!str(f.name, 40)) errors.push(`sections[${i}] (${kind}) fields[${j}] needs a name`);
          const t = str(f.type, 16)?.toLowerCase();
          if (t && !FORM_FIELD_TYPES.has(t)) {
            errors.push(`sections[${i}] (${kind}) fields[${j}].type "${t}" is not one of: ${[...FORM_FIELD_TYPES].join(", ")}`);
          }
          if (t === "select" && !strArr(f.options, 12, 60)) {
            errors.push(`sections[${i}] (${kind}) fields[${j}] is a select and needs an options array`);
          }
        }
      }
      const fk = str(s.formKind, 16)?.toLowerCase();
      if (fk && !["quote", "contact", "reservation", "intake"].includes(fk)) {
        errors.push(`sections[${i}] (${kind}) formKind "${fk}" is not one of: quote, contact, reservation, intake`);
      }
    }
  }
  const theme = str(raw.theme, 16)?.toLowerCase();
  if (theme && !THEMES[theme]) {
    errors.push(`theme "${theme}" is not one of: ${THEME_NAMES.join(", ")}`);
  }
  let accentHue: number | undefined;
  if (raw.accentHue !== undefined) {
    const n = Number(raw.accentHue);
    if (!Number.isFinite(n) || n < 0 || n > 360) {
      errors.push("accentHue must be a number 0-360");
    } else {
      accentHue = Math.round(n);
    }
  }
  const hero = isObj(raw.hero) ? (raw.hero as unknown as SitePlanSection) : undefined;
  if (hero?.variant && !["center", "split", "banner"].includes(String(hero.variant))) {
    errors.push('hero.variant must be "center", "split", or "banner"');
  }
  if (errors.length) return { ok: false, errors };
  const nav = objArr(raw.nav, 8)?.map((l) => ({ label: String(l.label ?? l.text ?? "").slice(0, 30), target: str(l.target ?? l.href, 120) }));
  const galleryMin = opts?.userBrief
    ? requestedGalleryPhotoCount(opts.userBrief)
    : typeof raw.galleryMinPhotos === "number" && raw.galleryMinPhotos > 0
      ? Math.min(12, Math.floor(raw.galleryMinPhotos))
      : null;
  const traceFacts = foundingTraceFacts(opts?.userBrief, opts?.providedFacts);
  const plan: SitePlan = {
    title: scrubUntraceableFoundingYears(title!, traceFacts),
    description: scrubRefusedBookingCopy(
      scrubPlanFoundingYears(str(raw.description, 200), traceFacts),
      refused,
    ) as string | undefined,
    seoTitle: scrubPlanFoundingYears(str(raw.seoTitle, 140), traceFacts),
    theme,
    accentHue,
    nav: scrubPlanFoundingYears(nav, traceFacts),
    hero: hero
      ? (scrubRefusedBookingCopy(
          scrubPlanFoundingYears(hero, traceFacts),
          refused,
        ) as SitePlanSection)
      : hero,
    sections: scrubRefusedBookingCopy(
      scrubPlanFoundingYears(sections.slice(0, maxSections), traceFacts),
      refused,
    ) as SitePlanSection[],
    ...(refused.size > 0 ? { refusedSections: [...refused] } : {}),
    ...(galleryMin && !refused.has("gallery") ? { galleryMinPhotos: galleryMin } : {}),
    ...(Array.isArray(raw.userConstraints)
      ? { userConstraints: raw.userConstraints.filter((c): c is string => typeof c === "string") }
      : opts?.userBrief && userConstraintsFromBrief(opts.userBrief).length > 0
        ? { userConstraints: userConstraintsFromBrief(opts.userBrief) }
        : {}),
  };
  // Image blueprint (2026-12-16): a declared blueprint is judged
  // before composition — duplicate/foreign slots never reach
  // placement. Without a declared blueprint the composer derives
  // and stamps one from the actual slots it emits.
  if (raw.imageBlueprint !== undefined) {
    if (!Array.isArray(raw.imageBlueprint)) {
      return { ok: false, errors: ["imageBlueprint must be an array of slots"] };
    }
    const slots = raw.imageBlueprint.filter(isObj) as unknown as ImageBlueprintSlot[];
    if (slots.length !== raw.imageBlueprint.length) {
      return { ok: false, errors: ["imageBlueprint slots must be objects"] };
    }
    plan.imageBlueprint = slots;
    const owner = opts?.projectId ?? slots[0]?.projectId ?? "";
    const blueprintErrors = validateImageBlueprint(owner, slots);
    if (blueprintErrors.length) {
      return {
        ok: false,
        errors: blueprintErrors.map((e) => `image blueprint: ${e}`),
      };
    }
  }
  // Topic packs (§4.3.3): pack completeness runs on the normalized plan
  // and reports in the same actionable format — the model repairs from
  // these strings exactly like structural errors.
  if (pack) {
    const packErrors = validatePlanAgainstPack(plan, pack, { refusedKinds: refused });
    if (packErrors.length) return { ok: false, errors: packErrors };
  }
  return { ok: true, errors: [], plan };
}

// ─── Assembly ────────────────────────────────────────────────────────

export function composeSiteHtml(
  plan: SitePlan,
  opts: { projectId?: string; page?: string; briefText?: string } = {},
): string {
  const theme = THEMES[plan.theme ?? "light"] ?? THEMES.light;
  const accentHue = plan.accentHue ?? theme.accentHue;
  const css = designSystemCss(theme, accentHue);

  // Generated output honours refusals too (2026-12-29): a refused
  // section in the plan — by kind or synonym heading — never
  // renders, whatever path produced the plan.
  const refused = new Set<string>([
    ...(plan.refusedSections ?? []),
    ...(opts.briefText ? refusedSectionsFromBrief(opts.briefText) : []),
  ]);
  const visibleSections = scrubRefusedBookingCopy(
    plan.sections.filter((s) => !sectionMatchesRefused(s, refused)),
    refused,
  ) as SitePlanSection[];
  const rendered = visibleSections
    .filter((s) => String(s.kind ?? "").toLowerCase() !== "footer")
    .map((s, i) => renderSection(s, i, { briefText: opts.briefText }));
  const footerSec = visibleSections.find((s) => String(s.kind ?? "").toLowerCase() === "footer");

  // Nav: model-supplied entries win; otherwise derive from section
  // headings (real anchors → functioning navigation by construction).
  const navItems = plan.nav?.length
    ? plan.nav.map((l) => ({ label: l.label, href: l.target && l.target.startsWith("#") ? l.target : `#${slugify(l.target ?? l.label, "section")}` }))
    : rendered
        .filter((r) => r.label && r.label.length > 1)
        .slice(0, 6)
        .map((r) => ({ label: r.label.slice(0, 24), href: `#${r.id}` }));
  const navHtml = navItems.map((l) => `<li><a href="${esc(l.href, 120)}">${esc(l.label, 30)}</a></li>`).join("");

  const footerHtml = `<footer class="site-footer"><div class="container">${
    footerSec ? renderFooter(footerSec, plan.title) : renderFooter({ kind: "footer" }, plan.title)
  }</div></footer>`;

  const hasForm = visibleSections.some((s) => {
    const k = String(s.kind ?? "").toLowerCase();
    return k === "form" || k === "booking";
  });

  const heroPlan = plan.hero
    ? (scrubRefusedBookingCopy({ ...plan.hero }, refused) as SitePlanSection)
    : plan.hero;
  if (heroPlan && (refused.has("booking") || refused.has("form")) &&
      /book|booking|appointment|reserve/i.test(`${heroPlan.cta ?? ""} ${heroPlan.button ?? ""} ${heroPlan.href ?? ""}`)) {
    heroPlan.cta = "Contact us";
    delete heroPlan.button;
    heroPlan.href = "#contact";
  }
  const hero = renderHero(
    heroPlan,
    plan.title,
    scrubRefusedBookingCopy(plan.description, refused) as string | undefined,
  );
  const bookingSec = rendered.find((r) => /booking|contact|form/.test(r.id));
  const navCtaHref = bookingSec ? `#${bookingSec.id}` : "#main";
  const body = [
    hero.html,
    `<main id="main">`,
    ...rendered.map((r) => r.html),
    `</main>`,
    footerHtml,
    ...(hasForm ? [FORM_UPGRADE_SCRIPT] : []),
  ].join("\n");

  // Completeness head (Runs 13/14: "Completeness / 4 errors" both
  // runs — og:title, og:description, og:image, favicon; the composer
  // emitted none of them). og:image is declared only when the plan
  // carries a resolved image path; an unresolved slot is not a
  // picture, and enrichment stamps og:image when a real photo lands.
  // The favicon is the business's own initial on its accent color —
  // never LiTT branding on a customer site.
  // og:image must be absolute for scrapers (PR #1366 round 1: a
  // relative path was emitted). Emit it only when an absolute URL
  // is known — the image itself, or a relative path joined to a
  // stated site origin — and omit it honestly otherwise.
  const siteOrigin = typeof (plan as unknown as Record<string, unknown>).siteUrl === "string"
    ? String((plan as unknown as Record<string, unknown>).siteUrl).trim().replace(/\/+$/, "")
    : "";
  // Decode one entity pass before esc() re-escapes: a plan image
  // URL copied from HTML may already carry "&amp;", and stamping
  // it verbatim emits "&amp;amp;" (PR #1366 round 3).
  const decodeEntities = (value: string) =>
    value.replace(/&(amp|quot|apos|lt|gt|#39|#x27);/gi, (whole, name: string) => {
      switch (name.toLowerCase()) {
        case "amp": return "&";
        case "quot": return '"';
        case "apos": case "#39": case "#x27": return "'";
        case "lt": return "<";
        case "gt": return ">";
        default: return whole;
      }
    });
  const ogCandidateRaw = [plan.hero?.image, ...plan.sections.flatMap((s) => s.images ?? [])]
    .find((v): v is string => typeof v === "string" && /^(https?:\/\/|\/)/.test(v.trim()))
    ?.trim();
  const ogCandidate = ogCandidateRaw ? decodeEntities(ogCandidateRaw) : undefined;
  const ogImage = ogCandidate
    ? /^https?:\/\//.test(ogCandidate)
      ? ogCandidate
      : /^https?:\/\//.test(siteOrigin)
        ? `${siteOrigin}${ogCandidate}`
        : undefined
    : undefined;
  // First code point, not charAt(0): an emoji-led title ("🐶 Happy
  // Paws") produced a lone surrogate and encodeURIComponent threw.
  const faviconInitial = esc(([...plan.title.trim()][0] || "•").toUpperCase(), 4);
  const faviconSvg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><rect width='64' height='64' rx='14' fill='hsl(${accentHue} 70% 45%)'/><text x='32' y='44' font-family='Georgia,serif' font-size='36' fill='#ffffff' text-anchor='middle'>${faviconInitial}</text></svg>`;
  const metaDescription = scrubRefusedBookingCopy(plan.description, refused) as string | undefined;
  const composed = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(plan.seoTitle ?? plan.title, 140)}</title>
<meta name="description" content="${esc(metaDescription ?? `${plan.title}`, 160)}">
<meta property="og:title" content="${esc(plan.seoTitle ?? plan.title, 140)}">
<meta property="og:description" content="${esc(metaDescription ?? `${plan.title}`, 160)}">
<meta property="og:type" content="website">${ogImage ? `\n<meta property="og:image" content="${esc(ogImage.trim(), 300)}">` : ""}
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(faviconSvg)}">
<style>${css}</style>
</head>
<body id="top" data-theme="${esc(plan.theme ?? "light", 16)}">
<a class="skip-link" href="#main">Skip to content</a>
<nav class="site-nav"><div class="container">
<a class="brand" href="#top">${esc(plan.title, 40)}</a>
<ul class="nav-links" id="nav-links">${navHtml}</ul>
<a class="btn nav-cta" href="${navCtaHref}">${hero.navCta}</a>
<button class="nav-toggle" type="button" aria-label="Menu" aria-expanded="false" aria-controls="nav-links">Menu</button>
</div></nav>
<script>document.querySelector(".nav-toggle")?.addEventListener("click",function(){var l=document.getElementById("nav-links");var open=l.classList.toggle("open");this.setAttribute("aria-expanded",String(open))});</script>
${body}
</body>
</html>`;
  // Builder enforcement: every emitted image slot carries its
  // project-scoped blueprint into placement. A page that cannot be
  // blueprinted cleanly (duplicate/foreign/placeholder) is not
  // emitted at all.
  if (opts.projectId) {
    if (plan.imageBlueprint) {
      const declared = validateImageBlueprint(opts.projectId, plan.imageBlueprint);
      if (declared.length) {
        throw new Error(`image blueprint: ${declared.join("; ")}`);
      }
    }
    const stamped = stampImageBlueprint(composed, {
      projectId: opts.projectId,
      page: opts.page ?? "index.html",
    });
    if (stamped.errors.length) {
      throw new Error(`image blueprint: ${stamped.errors.join("; ")}`);
    }
    return stamped.html;
  }
  return composed;
}

// ─── Section-level patching ──────────────────────────────────────────
//
// Semantic edit path for composed pages: the model names a region
// (hero / footer / a section kind like "menu" or an id like "features-2")
// plus replacement fields, and the server splices the change in — no
// verbatim search strings, which 1.5B-class models cannot reliably copy
// out of a 10KB+ document. Scalar fields (heading, text, cta, image) are
// patched surgically so everything else is preserved byte-for-byte; list
// fields (items/plans/images/links) re-render that one region
// deterministically through the same section library.

export interface SectionEditResult {
  ok: boolean;
  html?: string;
  error?: string;
  region?: string;
  /**
   * Patch honesty (PR #1362 Greptile round 3): set when a
   * testimonials list re-render emptied a section that previously
   * rendered reviews — the splice succeeded but every review
   * dropped at the provenance filter. Callers must surface this
   * instead of reporting unqualified success.
   */
  droppedTestimonials?: { before: number; after: number };
}

interface RegionBounds {
  start: number;
  end: number;
  kind: string;
  index: number;
}

function findRegion(html: string, section: string): RegionBounds | null {
  const wanted = section.trim().toLowerCase();
  if (!wanted) return null;
  if (wanted === "footer") {
    const m = /<footer[\s>]/i.exec(html);
    if (!m) return null;
    const close = /<\/footer>/i.exec(html.slice(m.index));
    if (!close) return null;
    return { start: m.index, end: m.index + close.index + close[0].length, kind: "footer", index: 0 };
  }
  if (wanted === "hero" || wanted === "header") {
    const m = /<section[^>]*class="[^"]*hero[^"]*"[^>]*>/i.exec(html);
    if (!m) return null;
    const close = /<\/section>/i.exec(html.slice(m.index + m[0].length));
    if (!close) return null;
    return { start: m.index, end: m.index + m[0].length + close.index + close[0].length, kind: "hero", index: 0 };
  }
  // Generic sections carry id="<kind>-<n>". Accept a bare kind (first
  // match), an explicit id ("features-2"), or "kind n" phrasing.
  const idMatch = /^([a-z]+?)(?:[-\s](\d+))?$/.exec(wanted);
  if (!idMatch) return null;
  const kind = idMatch[1];
  const nth = idMatch[2] ? parseInt(idMatch[2], 10) : 1;
  const re = new RegExp(`<section[^>]*id="${kind.replace(/[^a-z]/g, "")}-(\\d+)"[^>]*>`, "gi");
  let m: RegExpExecArray | null;
  let seen = 0;
  while ((m = re.exec(html)) !== null) {
    seen += 1;
    const idx = parseInt(m[1], 10) - 1;
    const isTarget = idMatch[2] ? idx === nth - 1 : seen === 1;
    if (!isTarget) continue;
    const close = /<\/section>/i.exec(html.slice(m.index + m[0].length));
    if (!close) return null;
    return { start: m.index, end: m.index + m[0].length + close.index + close[0].length, kind, index: idx };
  }
  return null;
}

function pageTitle(html: string): string {
  return unesc(/<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "Site").trim() || "Site";
}

/** Replace the inner text of the first tag matching `re` inside `region`. */
function replaceTagText(region: string, re: RegExp, value: string): string | null {
  const m = re.exec(region);
  const tag = m ? /<([a-zA-Z][a-zA-Z0-9]*)/.exec(m[0])?.[1] : null;
  if (!m || !tag) return null;
  const openEnd = m.index + m[0].length;
  const closeRe = new RegExp(`</${tag}>`, "i");
  const close = closeRe.exec(region.slice(openEnd));
  if (!close) return null;
  return region.slice(0, openEnd) + esc(value, 400) + region.slice(openEnd + close.index);
}

const LIST_FIELDS = new Set(["items", "plans", "images", "links", "fields"]);

export function applySectionEdit(
  html: string,
  section: string,
  fields: Record<string, unknown>,
  opts: { projectId?: string; page?: string; briefText?: string } = {},
): SectionEditResult {
  const result = applySectionEditInner(html, section, fields, opts.briefText);
  if (!result.ok || !result.html) return result;
  // Placement after an edit: re-rendered regions lose their
  // blueprint attributes, so re-stamp against the owning project
  // (explicit, or the project the page already carries). Duplicate
  // or foreign slots introduced by the edit fail the edit.
  const projectId =
    opts.projectId ?? parseImageBlueprintSlots(html)[0]?.projectId;
  if (!projectId) return result;
  const stamped = stampImageBlueprint(result.html, {
    projectId,
    page: opts.page ?? "index.html",
  });
  if (stamped.errors.length) {
    return {
      ok: false,
      error: `image blueprint: ${stamped.errors.join("; ")}`,
      region: result.region,
    };
  }
  return { ...result, html: stamped.html };
}

function applySectionEditInner(
  html: string,
  section: string,
  fields: Record<string, unknown>,
  briefText?: string,
): SectionEditResult {
  const bounds = findRegion(html, section);
  if (!bounds) {
    return { ok: false, error: `no "${section}" region found in the page — this file was not generated by site.compose or the section name is wrong. Use files.read + apply_patch instead.` };
  }
  const region = html.slice(bounds.start, bounds.end);
  const f = { ...fields, kind: bounds.kind } as unknown as SitePlanSection;
  const hasListField = [...LIST_FIELDS].some((k) => fields[k] !== undefined);

  // List fields → deterministic re-render of just this region.
  if (hasListField) {
    let replacement: string;
    if (bounds.kind === "footer") {
      replacement = `<footer class="site-footer"><div class="container">${renderFooter(f, pageTitle(html))}</div></footer>`;
    } else if (bounds.kind === "hero") {
      replacement = renderHero(f, pageTitle(html), undefined).html;
    } else {
      replacement = renderSection(f, bounds.index, { briefText }).html;
    }
    let droppedTestimonials: { before: number; after: number } | undefined;
    if (bounds.kind === "testimonials") {
      const before = (region.match(/<figure class="quote"/g) ?? []).length;
      const after = (replacement.match(/<figure class="quote"/g) ?? []).length;
      if (before > 0 && after === 0) droppedTestimonials = { before, after };
    }
    return {
      ok: true,
      html: html.slice(0, bounds.start) + replacement + html.slice(bounds.end),
      region: bounds.kind,
      ...(droppedTestimonials ? { droppedTestimonials } : {}),
    };
  }

  // Scalar fields → surgical text replacements inside the region.
  let next = region;
  const heading = fields.heading ?? fields.title;
  const subheading = fields.subheading ?? fields.lead;
  const text = fields.text;
  const cta = fields.cta ?? fields.button;
  const image = fields.image;
  let changed = 0;

  if (typeof heading === "string" && heading.trim()) {
    const r = bounds.kind === "hero" ? replaceTagText(next, /<h1[^>]*>/i, heading) : replaceTagText(next, /<(h2|h3)[^>]*>/i, heading);
    if (r) { next = r; changed++; }
  }
  if (typeof subheading === "string" && subheading.trim()) {
    const r = replaceTagText(next, /<p[^>]*class="[^"]*lead[^"]*"[^>]*>/i, subheading) ?? replaceTagText(next, /<p[^>]*>/i, subheading);
    if (r) { next = r; changed++; }
  }
  if (typeof text === "string" && text.trim()) {
    let r: string | null = null;
    if (bounds.kind === "footer") {
      r = replaceTagText(next, /<div[^>]*class="[^"]*foot-note[^"]*"[^>]*>/i, text);
      if (!r) {
        const brand = /<div[^>]*class="[^"]*foot-brand[^"]*"[^>]*>[^<]*<\/div>/i.exec(next);
        if (brand) {
          const at = brand.index + brand[0].length;
          r = next.slice(0, at) + `<div class="foot-note">${esc(text, 200)}</div>` + next.slice(at);
        }
      }
    }
    r ??= replaceTagText(next, /<p[^>]*>/i, text);
    if (r) { next = r; changed++; }
  }
  if (typeof cta === "string" && cta.trim()) {
    const r = replaceTagText(next, /<a[^>]*class="[^"]*btn[^"]*"[^>]*>/i, cta);
    if (r) { next = r; changed++; }
  }
  if (typeof image === "string" && image.trim()) {
    let r: string | null = null;
    if (/data-litt-(image|bg)="[^"]*"/i.test(next)) {
      r = next
        .replace(/data-litt-(image|bg)="[^"]*"/i, `data-litt-image="${esc(image, 80)}"`)
        .replace(/data-litt-blueprint-query="[^"]*"/i, `data-litt-blueprint-query="${esc(image, 80)}"`);
    } else if (/<img\b/i.test(next)) {
      r = next.replace(/<img\b/i, `<img data-litt-image="${esc(image, 80)}"`);
    }
    if (r) { next = r; changed++; }
  }

  if (changed === 0) {
    return {
      ok: false,
      error:
        `nothing to change: give the fields to update (heading, subheading, text, cta, image) ` +
        `for the "${bounds.kind}" region, or items/plans/images for a full section rebuild.`,
    };
  }
  return { ok: true, html: html.slice(0, bounds.start) + next + html.slice(bounds.end), region: bounds.kind };
}


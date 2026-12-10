# LiTT Fusion Branding Candidate — 2026-12-06

## Candidate

- SHA: `48527acc4f346fea02267f0286e6d5db65e97452`
- Branch: `agent/cli-fusion-branding-20261206`
- Worktree: `C:\LiTT\Worktrees\cli-fusion-branding-20261206`
- Base: qualified candidate `78d9807267d84d2c90ceae509810ecf73fcfe461` (presentation-polish worktree untouched, clean)
- Build meta: `sourceSha: 48527acc` verified in `dist/.build-meta.json`

## What changed (packages/litt-cli only)

- NEW `src/ink/fusion-brand.tsx` — FusionLockup: approved ANSI wordmark
  (purple-gradient letterforms, neon lime i-dot, purple→lime underline,
  silver `T H I N K . B U I L D .` tagline) + `◆` signature activity
  diamond. `fusionActivityFor()` maps real `holoState`/`isProcessing`
  to idle/thinking/generating/executing/completed/failed.
- `src/ink/header.tsx` — TreeLockup → FusionLockup; new `activity` prop.
- `src/ink/app.tsx` — passes `fusionActivityFor(holoState, isProcessing)`.
- `src/ink/shell/welcome.tsx` — doc comment only.
- DELETED `src/ink/litt-tree.tsx`, `src/__tests__/litt-tree.test.ts`,
  `scripts/check-tree-art.mjs` (mascot removal; no remaining importers).
- NEW `src/__tests__/fusion-brand.test.ts` — 14 tests: grid invariants,
  segment fidelity, lime i-dot, gradient direction, tagline color,
  diamond state colors, holoState mapping, ASCII fallback, mixHex.

## Spec compliance

- Truecolor ANSI (`38;2;r;g;b`) verified in live ConPTY capture.
- Diamond states: idle=dim purple (#7C3AED), thinking=pulse purple,
  generating=purple↔lime, executing=lime, completed=solid lime,
  failed=amber (#FBBF24). Animation: single 700 ms interval, exists
  ONLY while thinking/generating; idle render-loop test still passes.
- Compact variant (<60 cols): `LiTT ◆` + tagline, 2 rows — verified at
  50-column ConPTY.
- No new dependencies. Ink/React only. Intelligence, auth, execution,
  approval paths untouched (diff is ink/-only + test).

## Verification

- `pnpm exec tsc --noEmit` — clean.
- `pnpm exec vitest run` targeted: fusion-brand (14) + header-badge,
  slash-command-ux, idle-render, shell-ansi-grid,
  local-interactive-cockpit, approval-preview-ux — 64+14 tests, 0 fail.
  Full 3,737-test suite NOT re-run (UI-only diff; Codex's suite was green
  on the identical base).
- `pnpm build` — clean; bundle + build-meta regenerated.
- Real TUI ConPTY captures: `C:\LiTT\Temp\fusion-tui-wide.ans` (120×34),
  `fusion-tui-narrow.ans` (50×30) — raw ANSI incl. truecolor.
- SVG preview (all 6 diamond states + compact):
  `C:\LiTT\Temp\fusion-preview.svg`; raw ANSI: `fusion-preview.ans`.

## Status

AWAITING OWNER APPROVAL — not installed. Stable install
(`C:\LiTT\Install\litt`, junction `C:\LiTT\Runtime\CLI\litt`) and
`dist.prev-*` rollback snapshots untouched. Presentation-polish
worktree/branch preserved as rollback base.

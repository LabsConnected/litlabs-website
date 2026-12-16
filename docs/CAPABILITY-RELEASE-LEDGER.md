# Capability and release ledger

One authoritative ledger. PASS requires execution evidence (exact SHA,
command or live check, date). Mocked tests are labeled mocked. Nothing is
stable on intent, merged code, or another surface's proof.

Updated: 2026-12-15 (integration candidate; see UNIFIED-ENVIRONMENT-QUALIFICATION.md section 9).

## Release state

| Item | Verdict | Evidence |
| --- | --- | --- |
| Deployment approval gate | PASS gate / deploy unapproved | Railway autodeploy disabled, verified 2026-12-15 before the integration branch; main `9645fecf` (PR #1273 merged 2026-12-16 02:27 UTC), live still `3d4918f8`. Merge no longer deploys; manual deploy still needs Larry approving the exact SHA. |
| Authoritative release SHA | **BLOCKED** | Integration branch combines #1273 `d27bcfed` + #1271 `8e57d6dd` + #1272 `effe83d1` + #1269 `6ba3d4fb` on main `9645fecf` / live `3d4918f8`; candidate SHA exists only when exact-head CI is green and Larry approves that SHA. Local Canonical still differs. |
| Live health | PASS with waiver | env/build/database/storage/auth ok at `2195ac2f`; terminal degraded 404, slept by decision, waived explicitly. |
| Homepage + wide logo live | PASS | Verified live 2026-12-15 (PR #1263 deploy). |
| Provider fallback + distinct voices code | PASS code / **BLOCKED live proof** | PR #1264 live at `4015ca0d` 2026-12-15 16:00 ET; Larry phone voice + summary-fallback proof still owed. |
| Studio simple chat | **FAIL live** | "What's up" snagged in Larry's hands 2026-12-15 18:52 ET. Fix PR #1270 merged to main `3d4918f8`; live/phone proof owed. |
| Phone model selector | **FAIL live** | Selector not in phone chat composer. Fix in integration candidate (PR #1271 `8e57d6dd` + #1272 FREE ONLY chip); live proof owed. |
| Clean project start | **FAIL live** | Studio opens old `LabsConnected` project. Fix in integration candidate (PR #1271); old-project deletion needs exact-list approval, none deleted. |
| BYOK Stage 1 vault | PASS code / **BLOCKED live** | PR #1267 merged, 10/10 CI. Migrations `20261215160000`/`20261215170000` not applied; `BYOK_CREDENTIAL_ENCRYPTION_KEY` in Railway unverified. |
| BYOK Stage 2 revocation/status | PASS code / **BLOCKED live** | PR #1269 `6ba3d4fb` in integration candidate; mocked tests labeled mocked; migration `20261215200000` unapplied. |
| Ollama pairing (Stage 3) | PASS design / **BLOCKED live** | PR #1269 in integration candidate: hashed code/token, outbound relay, no public Ollama. Local-agent client not shipped; migration `20261215200000` unapplied and depends on Stage 1 tables. |
| Free failover live | **BLOCKED** | Main chain Gemini→OpenRouter-free→Groq; Mistral/Cloudflare not in `INCLUDED_FALLBACK_CHAIN`. Live lane-by-lane proof owed. |
| OWNER free-only / no silent paid | PASS code / **BLOCKED live** | Default-deny paid, OWNER premium refused, customer isolation tested. Live proof owed. |
| Config parity | **FAIL** | `.env.example` missing BYOK/Mistral/Cloudflare names; local vs Railway env sets differ; Ollama names absent in Railway by design. |
| Auth parity | **FAIL by design** | Clerk TEST local vs production live; OWNER + customer must be proven in production. |
| DB parity | **FAIL** | BYOK migrations in main, not applied; local migrations stop 2026-12-03. |
| Terminal dependency | **BLOCKED** | Slept to stop bills; workspace features broken until Larry approves wake or plain disable. |
| Local uncommitted work preserved | **BLOCKED** | Inventory + Larry-approved patch/bundle pending; cleanup hold, nothing touched. |
| Android accepted CLI | PASS | Accepted runtime hash matches Windows, free-only, PC Ollama reachable (2026-12-15). DIRECT free lane unconfigured on phone. |
| Backup warning | **BLOCKED** | Windows stage2 restore warning unresolved at last ledger check; backup lane owns it. |
| Customer journey E2E | **BLOCKED** | OWNER + normal customer Sign up→Publish not yet proven on one SHA. |

## Qualification order

1. Railway autodeploy disabled + verified 2026-12-15 (gate). No merge/deploy without Larry approving the exact SHA.
2. Preserve local uncommitted work (inventory, approved copy).
3. Integration branch built (#1273+#1271+#1272+#1269); CI green on the
   exact head = candidate release SHA. Do not merge on red/pending CI.
4. Env-name checklist via secure entry; Larry-approved DB migrations with
   backup/rollback, in order `160000` → `170000` → `200000`.
5. Parity CLI + Playwright acceptance on PC, Android viewport, Cloud —
   same SHA everywhere.
6. Larry approves exact SHA → manual deploy → health confirms SHA →
   Larry phone proof (selector, voices, simple chat, journey).
7. Only then mark capabilities PASS, with evidence rows above updated.

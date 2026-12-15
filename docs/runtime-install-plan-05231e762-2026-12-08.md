# Runtime installation plan — Windows and Android (2026-12-08)

**Plan only. Nothing here has been executed.** Both installations require separate
authorization after code promotion, which is complete at
`05231e762b56f95e3405943acd3799d64aedc8cf`.

Scope: install the qualified build on the two owned runtimes, side-by-side and
reversible. No production deployment, no published package, no paid service, no
migration, no change to Nexus V5.

## 0. Current state (measured, not assumed)

| Runtime | Installed | Version | Entry | Build stamped |
|---|---|---|---|---|
| Windows | `C:\LiTT\Install\litt-u8-58f35b03` via npm global link at `C:\nvm4w\nodejs\litt` | `litt 0.1.1` | `packages/litt-cli/dist/index.js` | `58f35b03` (built 2026-12-07, node v22.22.3) |
| Android (Termux) | `~/bin/litt` launcher (9298 B, 2026-12-07 12:59) | `litt 0.1.1` | `~/litt-rc-u8/packages/litt-cli/dist/index.js` (from `~/.litt-install-path.sh`) | side-by-side candidate only |

Host toolchain: node `v22.22.3`, pnpm `10.33.4`. Phone: node `v24.23.0`, pnpm `12.21.0`,
device Tinno Celero3 5G+, Android 14, Termux 0.118.3. Devin's backup supervisor
(`litt-backup-sched supervise`) is running and must not be interrupted.

## 1. Windows

### 1.1 Stage (additive; installed runtime untouched)

```bash
cd /c/LiTT/Canonical-2026
git fetch origin
git worktree add C:/LiTT/Install/litt-05231e762 05231e762b56f95e3405943acd3799d64aedc8cf
```

Build in dependency order — a fresh checkout that builds `agent-core` before `models`
fails on a missing `@litt/models` dist:

```bash
cd /c/LiTT/Install/litt-05231e762/packages/litt-models     && pnpm install --frozen-lockfile && pnpm build
cd ../litt-agent-core                                      && pnpm install --frozen-lockfile && pnpm build
cd ../litt-cli                                             && pnpm install --frozen-lockfile && pnpm build
```

`pnpm build` writes `dist/.build-meta.json` from `git rev-parse HEAD`, so this worktree
stamps **`05231e762`**, not `5dddc3b8`. That is expected: `05231e762` is the merge of the
frozen SHA plus docs-only commits, and `dist/index.js` is byte-identical across both
(`sha256 51388ddd…c8c0a`).

### 1.2 Verify before switching

```bash
node C:/LiTT/Install/litt-05231e762/packages/litt-cli/dist/index.js --version   # litt 0.1.1
cat C:/LiTT/Install/litt-05231e762/packages/litt-cli/dist/.build-meta.json      # sourceSha 05231e762…
node C:/LiTT/Install/litt-05231e762/packages/litt-cli/dist/index.js doctor       # capabilities report
node C:/LiTT/Install/litt-05231e762/packages/litt-cli/dist/index.js ask "Say hello"
```

### 1.3 Switch (single reversible step)

The installed launcher is an npm global link. Re-point it, keeping the previous
directory on disk:

```bash
npm install -g "C:/LiTT/Install/litt-05231e762/packages/litt-cli"
litt --version          # litt 0.1.1
litt doctor             # Model: ollama:litt-builder:8k (PC default)
```

### 1.4 Windows rollback

```bash
npm install -g "C:/LiTT/Install/litt-u8-58f35b03/packages/litt-cli"
litt --version
# remove the staged worktree only after acceptance:
git -C /c/LiTT/Canonical-2026 worktree remove C:/LiTT/Install/litt-05231e762
```

## 2. Android (Termux)

### 2.1 Preconditions

- Thermal headroom: check `/sys/class/thermal/thermal_zone*/temp` and stay below 40 °C.
- Confirm Devin's backup jobs are idle — `litt-backup health`. Do **not** kill them; wait.
- Back up the two launcher files first (this is the rollback):

```bash
ssh litt-phone 'cp -a ~/bin/litt ~/bin/litt.bak-58f35b03 && \
                cp -a ~/.litt-install-path.sh ~/.litt-install-path.sh.bak-58f35b03'
```

### 2.2 Stage

Sync the promoted tree to a new directory (bundle or `git clone` + checkout), then build
in order. `scripts/install-termux.sh` already encodes the order and writes the launcher:

```bash
ssh litt-phone
cd ~/litt-05231e762
bash scripts/install-termux.sh        # models → agent-core → cli, then ~/.local/bin/litt
```

The script **appends** to `~/.litt-install-path.sh`; afterwards rewrite the file so only
the new entry remains:

```bash
printf 'export LITT_CLI_ENTRY="%s/packages/litt-cli/dist/index.js"\n' "$HOME/litt-05231e762" \
  > ~/.litt-install-path.sh
cat ~/.litt-install-path.sh
```

### 2.3 Verify

```bash
litt --version                 # litt 0.1.1
litt doctor                    # build SHA, model, routing
LITT_EXPECT_SHA=05231e762 bash ~/termux-qualify-candidate.sh
```

The harness requires fresh **manual** evidence for whatever build it is pointed at: group
14 stays `SKIP` unless the record names `Build: 05231e762` (or `5dddc3b8` when testing a
bundle stamped with the frozen SHA) and contains the seven `: PASS` lines. The existing
owner-confirmed record for `5dddc3b8` applies only to that build.

Physical checks to repeat on the installed build: keyboard hide/show ×3, focus after
cancellation, focus after a completed response, touch selection, paste, portrait,
landscape.

### 2.4 Android rollback

```bash
ssh litt-phone 'cp -a ~/bin/litt.bak-58f35b03 ~/bin/litt && \
                cp -a ~/.litt-install-path.sh.bak-58f35b03 ~/.litt-install-path.sh && \
                litt --version'
# then, once accepted, remove the staged tree:
ssh litt-phone 'rm -rf ~/litt-05231e762'
```

## 3. Acceptance criteria before either runtime is called installed

| Criterion | Both runtimes |
|---|---|
| `litt --version` reports `0.1.1` | required |
| `doctor` reports the expected build SHA and `ollama:litt-builder:8k` PC default | required |
| One real `litt ask` round-trip succeeds | required |
| Termux harness 14/14, 0 skipped (fresh manual record for the build under test) | Android only |
| Rollback path exercised or proven reachable (backups present, previous dir intact) | required |

## 4. Explicitly out of scope

Production/staging deployment, npm publishing, database migration, paid services, forced
git operations, feature work, Nexus V5 changes, and any interruption of Devin's backup
transfers.

# Termux qualification contracts (2026-12-07)

Three defects found by the Android qualification of candidate `51a4b851` were
not capability failures in the product. They were **contract** failures: the
build order, the counting rule, and the launcher chain were undocumented or
documented in a way the runner could not honour. This file records the
contracts so the next candidate does not rediscover them.

## 1. Fresh-install build order

Dependencies are real imports, not conventions:

```
@litt/models  →  @litt/agent-core  →  @litlabs1/litt-cli
```

`@litt/agent-core` imports `@litt/models`' compiled output, and
`@litlabs1/litt-cli` imports both. Building `agent-core` first on a fresh
checkout fails on a missing `@litt/models/dist`. `scripts/install-termux.sh`
built agent-core first until 2026-12-07; it now builds models → agent-core →
CLI, and says why.

Verification after install:

```sh
cd ~/litt-canonical/packages/litt-cli
cat dist/.build-meta.json     # sourceSha must equal the checked-out HEAD
litt --version
```

`pnpm install` per package is acceptable for a device build, but it must not
reorder the builds.

## 2. Acceptance counting: 12 groups, N assertions

The qualification document defines **12 acceptance groups** (capability
areas). The runner emits **one result line per assertion**; the 2026-12-07 run
emitted 17. Those numbers measure different things and must never be compared
as "12 expected vs 17 produced".

Rules:

1. A **group** passes only when **every assertion that belongs to it** passes.
2. A `SKIP` is not a pass, and a group with a skipped assertion is
   `unproven`, never `passed`.
3. The runner must print `group=<name>` on every assertion line, plus a
   final per-group summary.
4. A run of 14 passed / 3 failed / 0 skipped is **not** "14 of 12". It means
   three assertion failures, and the groups owning them are failed — in that
   run: file reading, cancellation, and the mobile cockpit.
5. Coverage is never reduced to make the counts match. If a group gains an
   assertion, the expected assertion count grows; the group count stays 12.

Suggested summary shape (the runner owns the exact formatting):

```
GROUP file-read          FAIL   (2 assertions: 1 pass, 1 fail)
GROUP cancellation       FAIL   (3 assertions: 2 pass, 1 fail)
GROUP mobile-cockpit     FAIL   (2 assertions: 1 pass, 1 fail)
GROUP <nine others>      PASS
RESULT 9/12 groups passed, 3 failed, 0 unproven
```

Record the candidate SHA beside both counts. A green group on one SHA says
nothing about another SHA.

## 3. The actual launcher and the swap procedure

`~/bin/litt` is the launcher that resolves on this device (Termux PATH puts
`~/bin` ahead of `$PREFIX/bin`). It is **not** the file the installer writes.
The chain the installer creates is:

```
~/litt-launcher.sh                     written by scripts/lib/write-launcher.sh
  ├── ~/.local/bin/litt  -> ~/litt-launcher.sh
  └── $PREFIX/bin/litt   -> ~/litt-launcher.sh   (best effort)
~/litt-install-path.sh                 exports LITT_CLI_ENTRY=<...>/dist/index.js
```

`~/bin/litt` may be a symlink into that chain, a stale copy of the launcher,
or a hand-written wrapper. **Resolve it before swapping** — do not assume it
points where the installer points.

The launcher ends with `exec node "$LITT_ENTRY" ...`, which is required for
cancellation: the node process replaces the shell, so a SIGINT aimed at the
launcher pid reaches node. A wrapper that runs `node ... &` or `node ...`
without `exec` breaks signal delivery and produces the "ignored SIGINT"
symptom even though the CLI is correct.

### Resolve first

```sh
command -v litt
readlink -f "$(command -v litt)"
ls -l ~/bin/litt ~/.local/bin/litt "$PREFIX/bin/litt" 2>/dev/null
grep -n 'LITT_CLI_ENTRY' ~/.litt-install-path.sh | tail -3
```

Record the current `litt --version`, the resolved launcher target, and the
current `LITT_CLI_ENTRY` before changing anything.

### Swap to a new candidate

```sh
# 1. Build the candidate in its own directory (never in place).
cd ~/litt-canonical
git fetch origin <branch> && git checkout <candidate-sha>
cd packages/litt-models && pnpm build
cd ../litt-agent-core && pnpm build
cd ../litt-cli && pnpm build
cat dist/.build-meta.json          # sourceSha == <candidate-sha>

# 2. Point the launcher's entry at the candidate, keeping the old value.
cp ~/.litt-install-path.sh ~/.litt-install-path.sh.bak-$(date +%s)
printf 'export LITT_CLI_ENTRY="%s"\n' "$PWD/dist/index.js" >> ~/.litt-install-path.sh

# 3. Verify through the launcher the device actually resolves.
hash -r
command -v litt                    # must still be ~/bin/litt
litt --version
litt doctor
```

If `~/bin/litt` is a standalone copy rather than a symlink, update that copy
too (or replace it with a symlink to `~/litt-launcher.sh`) and confirm it
still `exec`s node. A swap that updates only `~/.local/bin/litt` leaves the
resolved launcher on the old entry.

### Rollback

```sh
cp ~/.litt-install-path.sh.bak-<timestamp> ~/.litt-install-path.sh
hash -r && litt --version
```

Keep the previous build directory until two clean runs **and** one
lock/unlock restart cycle have passed. Never delete the only working build to
make room for the candidate.

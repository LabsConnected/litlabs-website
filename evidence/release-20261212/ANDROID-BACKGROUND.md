# Android background execution limitation

**Status: known platform limitation, not a LiTT code defect. No fix is planned
for the maintenance-only release.**

## Observed behavior

- The phone's Tailscale peer stays reachable (`tailscale ping` responds) while
  Termux sshd ports 22/8022 stop accepting connections after the app has been
  idle/backgrounded.
- sshd can be restarted and then dies again after a few minutes without an
  active wake lock.
- Holding `termux-wake-lock` during qualification kept sshd and sessions alive
  for the full 20+ minute run.
- No readable `am_kill` / `am_proc_died` event for Termux was available without
  elevated Android permissions. The pattern is consistent with Android Doze /
  background process freezing, not with a LiTT process crash.

## Impact on daily use

- Local commands on the phone (`litt ask` deterministic, local files) continue
  to work while Termux is alive.
- PC-assisted inference and device probes need the SSH bridge; after a long idle
  period `litt devices` may report the phone as unreachable until Termux is
  brought forward and sshd is accepting connections again.
- A cold, screen-locked probe can take ~1.6 s; steady SSH RTT measured
  549–765 ms under normal load.

## Operating guidance

1. Bring Termux to the foreground and confirm `sshd` is listening before a
   remote/PC-assisted session.
2. If a long unattended session is required, acquire `termux-wake-lock` for the
   session and release it afterward with `termux-wake-unlock`. Do not leave a
   wake lock or new daemon installed permanently.
3. Retry a failed probe after waking the device; do not treat a single failed
   probe as proof that the phone is offline.
4. Keep authentication/config untouched when restarting Termux or sshd.

No background watchdog, auto-restart service or new daemon was added. The
maintenance policy explicitly avoids services that would drain the phone.

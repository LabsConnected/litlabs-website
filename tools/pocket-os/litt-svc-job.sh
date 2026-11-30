#!/data/data/com.termux/files/usr/bin/sh
# litt-svc-job — Termux:API JobScheduler entry (job-id 9201, ~15 min).
#
# OS-level supervisor ensure: JobScheduler starts the Termux app process
# to run this even when every daemon (watch/memwatch/sched) is dead —
# the recovery path that does NOT depend on .bashrc, an interactive
# login, sshd, or another in-app daemon. Cannot run while Termux is
# force-stopped or under extreme battery restriction (Android limit).
# Cost: one ~100ms process wake per 15 min; litt-svc ensure itself is a
# single flock probe when healthy.
STATE=/data/data/com.termux/files/home/litt-supervisor/state
mkdir -p "$STATE" 2>/dev/null
# heartbeat stamp (bounded log) so JobScheduler firing is externally
# verifiable — a job that silently never runs is indistinguishable from
# a healthy supervisor otherwise.
HB=$STATE/job-ensure.log
echo "$(date '+%F %T') job-fired" >>"$HB"
sz=$(wc -c <"$HB" 2>/dev/null || echo 0)
[ "${sz:-0}" -gt 65536 ] && { tail -100 "$HB" >"$HB.tmp" && mv "$HB.tmp" "$HB"; }
exec /data/data/com.termux/files/home/bin/litt-svc ensure >>"$STATE/supervisor.log" 2>&1

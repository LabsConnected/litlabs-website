# Studio blockers (separate from the local runtime release)

The LiTT CLI + NEXUS local runtime is frozen and usable. Studio remains a
separate, **NO-GO for deployment** track.

## Blocking gates

1. **Nine isolated Studio owner steps were not executed.** This machine has no
   `e2e/` suite, no `playwright.e2e.config.ts`, and no `E2E_*` Clerk development
   secrets needed for an isolated run.
2. **Production is on an older SHA.** The deployed production build does not
   contain this release's commits, so Studio pre-flight reports a SHA mismatch
   by design.
3. **Approval-gated browser interaction is proven only against a controlled
   local origin**, not production Clerk/Studio.
4. **No production deployment, migration, credential change or paid provider
   call is authorized** by this release.

## What is not blocked

- Studio production pre-flight health/routes/Clerk route/terminal config/API
  health checks pass.
- The local CLI runtime and NEXUS V6 do not depend on the Studio E2E gate.

## Closure requirements

Deployment becomes eligible only after an isolated Studio run with the missing
E2E assets and Clerk dev secrets, or an explicitly approved owner run against
the deployed SHA. Until then, keep the production freeze and do not trigger
deployment workflows.

# Northflank production Amp provider

This branch moves the existing Amp provider listener to Northflank. Vercel Sandbox remains the compute and durable disk backend. The existing Vercel OIDC provider code and image build remain unchanged for rollback.

## Runtime configuration

Build `/provider/northflank/Dockerfile` from the repository root on the `northflank-provider` branch. Use one replica (0.2 vCPU / 512 MiB is the tested pilot plan), no public ports, no paid volumes, and keep automatic builds disabled until reviewed. No listener time limit.

Runtime variables:
- `NF_VERCEL_TEAM_ID`, `NF_VERCEL_PROJECT_ID`: the **same** team and project as the original daemon.
- `NF_ORB_IMAGE_DIGEST`: a ready manifest in that project's existing `daemon.orb-image` registry. Existing Orbs do not change image.
- `NF_PROVIDER_OWNER_ID`: stable random UUID for this registration, retained across redeploys.
- `NF_LEGACY_ORBS_JSON`: mapping of each existing original `amp-…` Sandbox name to its immutable Vercel `createdAt` timestamp in milliseconds, captured from the named-Sandbox list at migration time. Required even if `{}` for a fresh registration. This is migration evidence, not an allowlist of new threads. Do not commit real inventory or account IDs.

Mount `/run/secrets/amp-provider-token` and `/run/secrets/vercel-token` using Northflank runtime secret files. The Amp token must belong to the **original registration**, not the separate test registration. Use the existing project-scoped Vercel access token, not the old daemon OIDC/control token. Do not print secrets or use them as build arguments.

## Migration

1. Verify the separate Northflank test provider can create, pause, resume and survive a container restart with workspace files intact. Record the legacy Vercel inventory (names, creation timestamps, current snapshot IDs); pause every active Orb. Keep the two original saved snapshots unchanged.
2. Disable the old Vercel provider's scheduled and other restart paths, verify zero old listener instances, and prevent new consumers of that registration during cutover. Keep the Vercel project and orb-image daemon. Stop the Northflank test listener; retain its credentials/config securely for rollback. Do not point its separate registration at this production adapter.
3. Rotate the token on the *same existing Amp registration* only after the old listener is stopped; save the replacement securely. Enter the replacement into the Northflank Amp secret file; leave the Vercel token intact. Configure the production variables and migration inventory. Build and preflight with zero replicas, then start exactly one listener.
4. Resume one non-critical original thread. Verify it uses the original named sandbox, matching creation timestamp and existing snapshot; validate its old files. Then create a new thread and check pause/resume. Do not delete or replace the legacy Orb to fix a resume failure.
5. If rollback is necessary, stop Northflank, verify zero consumers, install the rotated token in the original Vercel daemon, and start only when daemon quota permits. Restore schedules deliberately. Preserve the original registration.

## Behavior

The production Sandbox name is exactly the Amp ORB_ID (`amp-…`). Existing untagged Sandboxes can be used only when their exact name and stable creation timestamp match the cutover inventory; mismatches and missing legacy Orbs fail closed, never re-created implicitly. New Orbs get a durable `northflankProviderOwner` tag and can be created freely; unrelated existing names/tags are rejected. Existing snapshot/image untouched on resume; expired snapshots fail closed. Explicit Amp delete operations affect only verified owned resources. Image lookup and Sandbox SDK authentication are explicit. The guest bootstrap uses Vercel's default non-root user with the correct home and SDK environment, fixing the sudo/login-shell failure proven in the live test.

Files and snapshots live on Vercel. Local locks/logs are transient; one listener per registration is required. The existing Vercel-style project caching feature remains unsupported, as it was in the original dispatcher; per-thread pause/resume uses Vercel snapshots. The existing Windows-only cross-spawn advisory remains deferred for Linux. Monitor concurrent startup RAM, token expiration and free-tier usage.

This branch is intentionally excluded from Vercel Git auto-deployment. Do not merge it into the original Vercel default branch without a separate review.

Validation: 22/22 offline tests (12 Northflank and 10 original lifecycle tests), TypeScript checks and shell syntax passed. The production adapter has not yet been connected to the existing registration; live migration is a distinct verification step.

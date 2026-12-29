# Northflank external Amp Orb provider

This is a separate multi-Orb provider, not a migration of the existing Vercel daemon. The Northflank container only runs the listener and dispatcher; Orb execution, data, and snapshots remain in the selected Vercel Sandbox project. The original OIDC dispatcher is unchanged.

## Deploy

Create an isolated Northflank combined service on a supported free plan with one replica (0.2 vCPU / 512 MiB for the validated deployment), no ports, no paid volumes, and a Git build context at the repository root. Select `/provider/northflank/Dockerfile`, branch `redu-provider-pilot`. Keep automatic builds off until reviewed. Set these **runtime** variables, not build arguments:

- `REDU_TEAM_ID`: Vercel team ID.
- `REDU_PROJECT_ID`: existing Vercel Sandbox project ID.
- `REDU_IMAGE_DIGEST`: exact ready manifest digest from that project's `daemon.orb-image` VCR repository.
- `NF_PROVIDER_OWNER_ID`: unique stable random UUID assigned to this provider, preserved across all future deployments. For an existing deployment, reuse its current ownership UUID, not a new one.

Mount two separate encrypted runtime secret files at `/run/secrets/amp-provider-token` and `/run/secrets/vercel-token`. Use a dedicated Amp registration token and a short-lived Vercel access token scoped to the exact project. Do not expose secrets in source, logs, command arguments or build configuration. Run a read-only credential preflight against the registry and Sandbox read endpoints, without the listener, before enabling it.

## Runtime and safety

Each valid Amp Orb ID `amp-<id>` maps to `nf-pilot-<id>`. The stable Vercel ownership tag prevents adopting or mutating unrelated sandboxes. The dispatcher checks it on each operation. The old provider's `amp-…` names remain outside the new provider's namespace. The listener supports multiple new Orbs, runs continuously, and needs no local database. Do not run two listeners on the same token; stop the old replica before changing the image or host.

New Orbs use the pinned VCR image, a persistent 2-vCPU sandbox with a 40-minute timeout and 30-day snapshot retention. Resume uses the existing owned sandbox/snapshot, not a new image; an expired/missing snapshot fails closed rather than overwriting existing data. Pause and delete only affect matching owned names. Vercel retains durable ownership tags while sandboxes exist; the original-style multi-Orb lifecycle has no permanent deletion tombstone. A later authorized spawn can recreate a deleted name. Per-Orb local locks serialize jobs within one listener; bootstrap uses a guest lock to avoid double starts. A local lock or log may disappear on container replacement; no Orb data depends on Northflank ephemeral disk.

## RCA and validation

The first live spawn created the Vercel Sandbox but Amp never registered the guest. A login shell after sudo/setpriv attempted to use root's home and lock file: permission denied. Live synthetic probes also demonstrated that sudo stripped injected environment variables. The fix uses Vercel's default non-root `user`, a non-login shell, explicit HOME/USER/LOGNAME, a fixed guest lock path, and SDK env. The Orb token is not included in argv. The existing user test thread then completed successfully without replacing the sandbox. Keep privileged execution exclusively for the one-time hostname/work-directory setup.

The Northflank build of the live inline adapter passed 22 tests, including multi-Orb isolation, retry handling and the non-sudo guest launch. This checked-in variant parameterizes deployment identifiers instead of baking personal configuration into source. Run `node --test provider/redu/test/pilot.test.mjs provider/northflank/test.mjs` with dependencies installed. `cross-spawn` 7.0.6's audit finding was identified as Windows-only; dependency update was deliberately deferred for the Linux provider. Monitor actual RAM/CPU under concurrent starts, token expiry and Northflank/Vercel free-tier billing. Pause/resume/delete on a disposable live Orb and container replacement are still to be observed; do not claim them validated based on build tests alone.

Do not rotate the production registration or alter Vercel production schedules when deploying this separate provider. Migration of old `amp-…` names/registration requires a separate continuity-preserving design and explicit approval.

Local macOS validation of the parameterized checked-in variant: 18/18 Northflank and root lifecycle tests pass; the broader run passed 32/33, with the existing Linux-only Redu systemd entrypoint test unavailable on macOS (`/usr/bin/flock` absent). The deployed Linux inline build passed 22/22. Root typecheck and entrypoint shell syntax checks pass.

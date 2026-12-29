# Redu pilot: move the listener, not an existing Orb

**Review only by default.** This branch prepares a separate provider for one
owner-approved test. Nothing in the install steps changes Amp, Vercel schedules,
daemon scale, the image, or an existing thread. Opening the draft PR doesn't
start the service. Git deployments for this branch alone are disabled.

Amp sends small job requests to a persistent outbound connection from Redu.
The Redu process calls the Vercel control API. The image, workspace, snapshots,
and agent commands stay on Vercel Sandbox. This avoids Vercel **daemon** memory
for the pilot listener; Sandbox compute, snapshots, and any Amp usage still
count. Low bandwidth is an expectation, **not** a measured guarantee.

## 1. Gate the pilot (no install yet)

- Confirm approved direct SSH, hostname/host key, and permission to install an
  isolated service. A working account/identity API alone is not shell access.
- Inspect `free -h`, `df -h /opt /var`, CPU/load, existing services, and
  `systemctl --version`. No reboot or changes to other workloads. This example
  targets a glibc Linux host with systemd, including LoadCredential, Node 24,
  npm, coreutils timeout and util-linux flock. The service PATH is
  `/usr/local/bin:/usr/bin:/bin`; a Node installation only in a login-shell
  manager is not enough. On a host with less than 512 MiB **available** RAM or
  1 GiB free disk, shared memory pressure or unsupported features, stop. These
  are conservative admission thresholds, not measured requirements.
- Record Redu's current shared outbound bytes/allowance **before** downloading
  dependencies. The free VM's 5 GB cap is a resource-loss risk: excess usage
  can delete free resources. If the meter, host headroom, recovery/backups or
  outbound connectivity cannot be checked, stop. For this pilot require at
  least 1 GB shared headroom; agree a small test budget/time box first, e.g.
  50 MB outgoing and 30 minutes, then stop even if debugging is unfinished.
  The unit's memory/CPU limits and IPAccounting are not an egress cutoff. Do
  not turn this into a 24/7 deployment on the strength of a short sample.
- Check DNS/TLS/HTTPS outbound to ampcode.com and api.vercel.com (and npm for
  setup). No incoming ports, Docker daemon, proxies of Orb images, or public
  start endpoints. Do not reuse the production scale/control token.

## 2. Prepare a disabled service

1. Use a reviewed, pinned commit of this branch in a clean checkout. Stage its tracked files under **a new** /opt/redu-orb (for example,
   from a reviewed git archive), with no .git, node_modules, credentials
   or unrelated files. If that target/unit already exists, verify
   its owner and contents; don't overwrite another deployment. Install as an
   unprivileged build user; finish with root-owned, service-readable files,
   not writable by the runtime user. From that provider directory run:

       npm ci --omit=dev --include=optional --ignore-scripts
       node ./node_modules/@ampcode/cli/install.cjs
       AMP_SKIP_UPDATE_CHECK=1 ./node_modules/.bin/amp --version
       node --test redu/test/pilot.test.mjs

   Keep the repository layout: the offline tests also read the root vercel.json. No global CLI or unpinned installer is required.
2. Create **a different** Amp registration named e.g. “Redu pilot”. Do not edit
   the current production registration or make the pilot the workspace default.
   Store a separate scoped, expiring Vercel access token with only the
   permissions needed for Sandbox lifecycle and registry metadata in the
   target project/team. Verify actual scope; if only overly broad credentials
   are available, **stop for approval**. Never use the daemon's OIDC or control
   credential or attempt to extract a Sensitive variable.
3. As an operator, create root-only directory `/etc/redu-orb-pilot` (0700).
   Provision the two single-line secret files `amp-provider-token` and
   `vercel-token` (root-owned, 0600) through a password manager/secret manager
   or hidden input. Do not paste secrets into chat, argv, command history,
   Git, logs, shell tracing, or an environment dump. systemd LoadCredential
   supplies read-only runtime copies. Only the Amp listener needs its own
   provider token; never forward either long-lived token into the sandbox.
4. Install `redu/config.example` as `/etc/redu-orb-pilot/config` (root-owned,
   0600). Fill with the **same Vercel team and Sandbox project**, one ready
   manifest digest for `daemon.orb-image` from the project's VCR inventory,
   and one exact disposable Amp Orb ID. An unavailable/unlisted digest fails
   closed, never pulls arbitrary ORB_IMAGE, and never selects "latest".
   Systemd reads this file; it's not a shell script. Do not set generic
   Vercel auth variables, debug flags, project snapshots or custom Orb types.
5. Install `redu/redu-orb-pilot.service` into
   `/etc/systemd/system/redu-orb-pilot.service`. Run
   `sudo systemd-analyze verify /etc/systemd/system/redu-orb-pilot.service`
   and `sudo systemctl daemon-reload`. **Do not enable, start or create an Orb
   without the owner's separate live-test approval.** The service is
   intentionally static/manual: no boot enable, no public listener, bounded
   restarts, no permanent debug output.

## 3. Live acceptance (disposable only, explicit opt-in)

1. Inventory existing named sandboxes/snapshot IDs read-only and keep the
   inventory private for the before/after comparison. Select **only** the
   new pilot registration and a new isolated test thread/repo. If the Orb ID
   is not known up front, start with an intentionally invalid allowlist and
   create just the approved disposable test thread. The first job must refuse
   before Vercel access. Confirm its actual Orb ID from Amp/thread details
   (usually amp- plus the thread UUID); do not guess or use a production
   thread. Update config and restart the pilot service, then retry that same
   test thread. If the ID or ownership cannot be established, stop.
2. Begin the time box, manually start the unit, verify **only the pilot** is
   online in Amp, and monitor unit restarts/memory and host impact. Put a
   harmless unique marker file in the disposable Orb. Pause; verify stopped +
   snapshot. Resume the same thread and verify the marker after disk restore.
   Pause and delete **only this test Orb**. Vercel orphan-snapshot GC is
   asynchronous: confirm no remaining pilot sandbox/snapshots after it settles;
   compare production inventory unchanged. If GC is still pending, report it
   as pending, never delete all snapshots or enumerate-and-delete by prefix.
3. Stop the unit after evidence is captured, on resource pressure, auth/limit
   errors, mismatches or budget expiry. Run `systemctl show redu-orb-pilot
   -p ActiveState -p NRestarts -p MemoryCurrent -p MemoryPeak -p IPIngressBytes
   -p IPEgressBytes` before stopping (unsupported/empty counters are not zero).
   Compare account meter after it updates; note baseline, peak RSS, uptime,
   traffic and the budget remaining. No debug logs, token material or Orb
   contents in evidence. Unknown metering means no continuous rollout.
4. Preserve private `/var/lib/redu-orb-pilot/pilot.json` while reconciling.
   It binds the Vercel scope, name, image, and random ownership tag; a
   completed delete leaves a tombstone. No adoption, automatic replacement,
   or second create after an uncertain result. A nonmatching tag, missing
   state/target, or interrupted create requires **read-only** reconciliation by
   an operator, not deleting the ledger or trying another production ID.
   If a failed run leaves a disposable resource, stop the listener, identify
   the exact owner-tagged sandbox and its snapshots, obtain approval before
   manual cleanup. Retire only the pilot registration, credentials, unit and
   its files after verifying cleanup; never rotate production for a pilot.

## Future production cutover / rollback (not implemented by this pilot)

A pilot can reuse the **project and VCR image**, not the existing thread's
sandbox by switching provider registrations. Pilot sandbox names use
`redu-pilot-…`; production uses original `amp-…` names. Do not rename
production sandboxes, repoint this pilot or bypass its ownership checks.

If approved after testing, separately design and review a production
external dispatcher preserving the **original names, registration, storage
scope and snapshots**. Inventory and pause/drain live Orbs; disable/prevent
all start paths including schedules/manual endpoint, stop the old listener,
and verify zero consumers before switching. Keep the same Amp registration:
reuse a legitimately saved token, or rotate it in Amp **only at cutover** and
save the replacement in a secret manager. Do not run two listeners on one
token. Use a separate Vercel API credential on Redu, never daemon OIDC.
Resume one approved existing test thread, verify disk continuity, then expand.

To roll back: stop Redu and prove the listener is gone. If you rotated the
Amp token, provision that same replacement as Vercel's sensitive
AMP_ORB_PROVIDER_TOKEN, redeploy the original reviewed production revision
and start **one** daemon only when quota and the owner permit. If that quota
is exhausted, rollback cannot provide an immediate running listener.
Reconcile and deliberately restore prior schedules, not blanket enablement.

References: [Amp dispatch contract](https://ampcode.com/docs/orbs/self-hosted#dispatch-contract),
[Vercel Sandbox](https://vercel.com/docs/sandbox), and
[per-branch Git deploy control](https://vercel.com/docs/project-configuration/git-configuration).

import { randomUUID } from 'node:crypto'
import { readFile, open, rename } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'

const DAY = 86400000
const REPO = 'daemon.orb-image'
const CHECKS = {
  config: 'Invalid or ambiguous pilot configuration.',
  scope: 'Job is not approved for this pilot.',
  ownership: 'Ownership check failed; nothing was adopted.',
  uncertain: 'Pilot state is uncertain. Inspect it before continuing.',
  snapshot: 'No resumable pilot snapshot. Refusing to replace the sandbox.',
  image: 'Pinned ready image not found in the selected project.',
  setup: 'Orb setup did not succeed.',
}
class Stop extends Error {}
function requireThat(test, reason) { if (!test) throw new Stop(CHECKS[reason]) }
export function safeError(e) { return e instanceof Stop ? e.message : 'Pilot operation failed. Check service status and the scoped Vercel dashboard.' }

export function readConfig(env) {
  const { REDU_TEAM_ID: teamId, REDU_PROJECT_ID: projectId, REDU_IMAGE_DIGEST: digest, REDU_ALLOWED_ORB: orb } = env
  requireThat(!['VERCEL_TOKEN', 'VERCEL_OIDC_TOKEN', 'VERCEL_OIDC_TOKEN_FILE', 'VERCEL_CONTROL_TOKEN', 'VERCEL_ENV', 'VERCEL_URL', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID', 'DEBUG_FETCH', 'NODE_DEBUG'].some(k => env[k] !== undefined), 'config')
  requireThat(/^team_[A-Za-z0-9]+$/.test(teamId) && /^prj_[A-Za-z0-9]+$/.test(projectId)
    && /^sha256:[a-f0-9]{64}$/.test(digest) && /^amp-[a-z0-9][a-z0-9-]{0,47}$/.test(orb), 'config')
  // Deliberately not a production Amp sandbox name.
  return { teamId, projectId, digest, orb, name: 'redu-pilot-' + orb.slice(4) }
}

export function readJob(env, c) {
  const { ORB_ID, ORB_TOKEN, ORB_OPERATION: op, AMP_URL } = env
  requireThat(ORB_ID === c.orb && ['spawn', 'pause', 'delete'].includes(op)
    && !env.ORB_SNAPSHOT_ID && !env.ORB_TYPE, 'scope')
  if (op === 'spawn') requireThat(ORB_TOKEN && !/\s/.test(ORB_TOKEN)
    && (!AMP_URL || AMP_URL === 'https://ampcode.com' || AMP_URL === 'https://ampcode.com/'), 'scope')
  return { op, orbToken: ORB_TOKEN, ampUrl: AMP_URL }
}

// One process per job. The dispatch shell holds an exclusive flock across the
// entire operation, including ledger updates. Credentials never enter the ledger.
export function ledger(dir) {
  requireThat(dir && isAbsolute(dir), 'config')
  const file = join(dir, 'pilot.json')
  return {
    async load() {
      try {
        const value = JSON.parse(await readFile(file, 'utf8'))
        requireThat(value && typeof value === 'object' && !Array.isArray(value), 'uncertain')
        return value
      }
      catch (e) { if (e.code === 'ENOENT') return null; throw e }
    },
    async save(state) {
      const temp = join(dir, 'pending-' + randomUUID())
      const fd = await open(temp, 'wx', 0o600)
      try { await fd.writeFile(JSON.stringify(state)); await fd.sync() } finally { await fd.close() }
      await rename(temp, file)
      const parent = await open(dir, 'r')
      try { await parent.sync() } finally { await parent.close() }
    },
  }
}

export async function credential(dir) {
  requireThat(dir && isAbsolute(dir), 'config')
  const value = (await readFile(join(dir, 'vercel-token'), 'utf8')).replace(/\r?\n$/, '')
  requireThat(value.length > 0 && !/\s/.test(value), 'config')
  return value
}

export function vercelClient(c, token, { Sandbox, APIError }, fetcher = fetch) {
  const auth = { teamId: c.teamId, projectId: c.projectId, token }
  const signal = AbortSignal.timeout(250_000)
  return {
    async find() {
      try { return await Sandbox.get({ ...auth, name: c.name, resume: false, signal }) }
      catch (e) { if (e instanceof APIError && e.response.status === 404) return null; throw e }
    },
    async create(owner) {
      const url = new URL('https://api.vercel.com/v1/vcr/repository/' + REPO + '/images')
      url.searchParams.set('teamId', c.teamId); url.searchParams.set('projectId', c.projectId)
      const res = await fetcher(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal })
      // A missing/unlisted digest fails closed; do not pick a newer image.
      requireThat(res.ok && (await res.json()).images?.some(x =>
        x.status === 'ready' && x.kind === 'manifest' && x.manifestDigest === c.digest), 'image')
      return Sandbox.create({ ...auth, name: c.name, image: REPO + '@' + c.digest,
        resources: { vcpus: 2 }, timeout: 40 * 60000, persistent: true,
        snapshotExpiration: 30 * DAY, keepLastSnapshots: { count: 1, expiration: 30 * DAY, deleteEvicted: true },
        tags: { reduPilotOwner: owner }, signal })
    },
  }
}

// A stopped named sandbox can have no attached session in SDK 3.9.0.
async function statusOf(box) {
  try { return box.status } catch {
    for await (const session of await box.listSessions({limit: 1, sortOrder: 'desc'})) {
      if (session.status === 'stopped') return 'stopped'
      break
    }
    throw new Stop(CHECKS.uncertain)
  }
}

async function bootstrap(box, job) {
  const setup = await box.runCommand({ cmd: '/bin/bash', args: ['-c', 'hostname localhost && mkdir -p /vercel/sandbox && command -v flock >/dev/null'], sudo: true })
  requireThat(setup.exitCode === 0, 'setup')
  // flock is local to the guest. Concurrent/replayed spawn must not start two
  // bootstraps. The lock is released on exit or pause; no token in argv/disk.
  await box.runCommand({ cmd: '/usr/bin/setpriv',
    args: ['--reuid=user', '--regid=user', '--init-groups', '--', '/bin/bash', '-lc',
      'exec flock --nonblock --conflict-exit-code 0 --no-fork "$HOME/.redu-orb-bootstrap.lock" amp orb bootstrap'],
    env: { HOME: '/home/user', USER: 'user', ORB_TOKEN: job.orbToken, ...(job.ampUrl ? { AMP_URL: job.ampUrl } : {}) },
    sudo: true, detached: true })
}

export async function dispatch(c, job, state, cloud) {
  const scope = [c.teamId, c.projectId, c.name, c.digest].join(':')
  let record = await state.load()
  if (record) requireThat(record.scope === scope && /^[0-9a-f-]{36}$/.test(record.owner)
    && ['creating', 'owned', 'deleting', 'deleted'].includes(record.phase), 'ownership')
  if (record?.phase === 'deleted') { requireThat(job.op !== 'spawn', 'scope'); return }
  if (record?.phase === 'deleting') requireThat(job.op === 'delete', 'uncertain')

  let box = await cloud.find() // Never auto-resume or implicitly create to inspect.
  if (!record && box) throw new Stop(CHECKS.ownership)
  if (!record && job.op !== 'spawn') {
    if (job.op === 'delete') await state.save({ scope, owner: randomUUID(), phase: 'deleted' })
    return
  }
  if (!record) {
    record = { scope, owner: randomUUID(), phase: 'creating' }
    await state.save(record) // durable intent before the only allowed create
    box = await cloud.create(record.owner) // create-only: an intervening collision fails
  } else if (!box) {
    if (job.op === 'delete' && record.phase === 'deleting') { await state.save({ ...record, phase: 'deleted' }); return }
    throw new Stop(CHECKS.uncertain) // no automatic recreate after timeout, lost disk, or expiry
  }
  requireThat(box.name === c.name && box.tags?.reduPilotOwner === record.owner, 'ownership')
  if (record.phase === 'creating') { record = { ...record, phase: 'owned' }; await state.save(record) }
  const status = await statusOf(box)
  requireThat(['running', 'stopped'].includes(status), 'uncertain')
  if (job.op === 'spawn') {
    if (status === 'stopped') {
      let saved = false
      for await (const snap of await box.listSnapshots()) {
        if (snap.id === box.currentSnapshotId && snap.status === 'created') saved = true
      }
      requireThat(saved, 'snapshot')
    }
    // This SDK resumes a stopped handle on its first runCommand; it does
    // not call getOrCreate or delete a sandbox when a snapshot has expired.
    return bootstrap(box, job)
  }
  if (job.op === 'delete') await state.save({ ...record, phase: 'deleting' })
  if (status === 'running') await box.stop()
  if (job.op === 'delete') {
    // Server-side GC is restricted to snapshots of THIS sandbox that are not
    // in use elsewhere. Never enumerate or delete snapshots project-wide.
    await box.delete({ deleteOrphanSnapshots: true })
    await state.save({ ...record, phase: 'deleted' })
  }
}

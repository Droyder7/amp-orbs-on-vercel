import { pathToFileURL } from 'node:url'
import { APIError, Sandbox } from '@vercel/sandbox'
import { readConfig, readJob, credential, vercelClient, safeError } from '../redu/pilot.mjs'

function insist(ok, message) { if (!ok) throw new Error(message) }
export function configFor(env) {
  // Each valid job gets its own named sandbox. The actual registration is isolated.
  const c = readConfig({ ...env, REDU_ALLOWED_ORB: env.ORB_ID })
  const owner = env.NF_PROVIDER_OWNER_ID
  insist(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(owner ?? ''), 'Invalid Northflank provider ownership ID.')
  return { ...c, owner, name: 'nf-pilot-' + c.orb.slice(4) }
}
function owned(box, c) {
  insist(box.name === c.name && box.tags?.reduPilotOwner === c.owner, 'Foreign sandbox: refusing all operations.')
}
async function statusOf(box) {
  try { return box.status } catch {
    for await (const s of await box.listSessions({ limit: 1, sortOrder: 'desc' })) {
      if (s.status === 'stopped') return s.status
      break
    }
    throw new Error('Sandbox state uncertain.')
  }
}
async function bootstrap(box, job) {
  const setup = await box.runCommand({ cmd: '/bin/bash', args: ['-c', 'hostname localhost && mkdir -p /vercel/sandbox && command -v flock >/dev/null'], sudo: true })
  insist(setup.exitCode === 0, 'Orb setup failed.')
  // Vercel non-sudo command already runs as user and preserves SDK env.
  await box.runCommand({ cmd: '/bin/bash',
    args: ['-c', 'test "$(id -un)" = user && test "$HOME" = /home/user && test -n "$ORB_TOKEN" && exec flock --nonblock --conflict-exit-code 0 --no-fork /home/user/.redu-orb-bootstrap.lock amp orb bootstrap'],
    env: { HOME: '/home/user', USER: 'user', LOGNAME: 'user', ORB_TOKEN: job.orbToken, ...(job.ampUrl ? { AMP_URL: job.ampUrl } : {}) }, sudo: false, detached: true })
}
export async function handle(c, job, cloud) {
  let box = await cloud.find()
  if (box) owned(box, c)
  if (!box && job.op !== 'spawn') return
  if (!box) {
    // Create-only; a racing or ambiguous create fails closed, never adopts a foreign sandbox.
    box = await cloud.create(c.owner)
    owned(box, c)
  }
  const status = await statusOf(box)
  insist(status === 'running' || status === 'stopped', 'Sandbox state uncertain.')
  if (job.op === 'spawn') {
    if (status === 'stopped') {
      let saved = false
      for await (const s of await box.listSnapshots()) {
        if (s.id === box.currentSnapshotId && s.status === 'created') saved = true
      }
      insist(saved, 'No resumable snapshot; refusing to replace existing data.')
    }
    return bootstrap(box, job)
  }
  if (status === 'running') await box.stop()
  if (job.op === 'delete') await box.delete({ deleteOrphanSnapshots: true })
}
async function main() {
  const c = configFor(process.env)
  const job = readJob(process.env, c)
  const token = await credential(process.env.CREDENTIALS_DIRECTORY)
  await handle(c, job, vercelClient(c, token, { Sandbox, APIError }))
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(safeError(e)); process.exitCode = 1 })
}

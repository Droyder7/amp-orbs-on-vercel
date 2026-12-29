import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { APIError, Sandbox } from '@vercel/sandbox'

class GuardError extends Error {}
function insist(ok, message) { if (!ok) throw new GuardError(message) }
const validOrb = name => /^amp-[a-z0-9][a-z0-9-]{0,47}$/.test(name ?? '')
const validOwner = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value ?? '')
export function configFor(env) {
  const { NF_VERCEL_TEAM_ID:teamId, NF_VERCEL_PROJECT_ID:projectId, NF_ORB_IMAGE_DIGEST:digest, NF_PROVIDER_OWNER_ID:owner, ORB_ID:orb } = env
  insist(!['VERCEL_TOKEN','VERCEL_OIDC_TOKEN','VERCEL_OIDC_TOKEN_FILE','VERCEL_CONTROL_TOKEN','DEBUG_FETCH','NODE_DEBUG'].some(k=>env[k]!==undefined),'Unexpected credentials or debug configuration.')
  insist(/^team_[A-Za-z0-9]+$/.test(teamId ?? '') && /^prj_[A-Za-z0-9]+$/.test(projectId ?? '') && /^sha256:[a-f0-9]{64}$/.test(digest ?? '') && validOwner(owner) && validOrb(orb),'Invalid external provider configuration.')
  let legacy
  try { legacy=JSON.parse(env.NF_LEGACY_ORBS_JSON) } catch { throw new GuardError('Existing Orb inventory is missing or invalid.') }
  insist(legacy && typeof legacy==='object' && !Array.isArray(legacy) && Object.entries(legacy).every(([name,ts])=>validOrb(name)&&Number.isSafeInteger(ts)&&ts>0),'Existing Orb inventory is invalid.')
  return {teamId,projectId,digest,owner,orb,name:orb,legacyCreatedAt:Object.hasOwn(legacy,orb)?legacy[orb]:undefined}
}
export function readJob(env,c) {
  const {ORB_ID,ORB_OPERATION:op,ORB_TOKEN:orbToken,AMP_URL:ampUrl}=env
  insist(ORB_ID===c.name && ['spawn','pause','delete'].includes(op),'Invalid dispatch job.')
  if(op==='spawn') insist(orbToken && !/\s/.test(orbToken) && (!ampUrl || ampUrl==='https://ampcode.com' || ampUrl==='https://ampcode.com/'),'Invalid bootstrap credentials or server.')
  // Match the original Vercel provider: project-caching ORB_SNAPSHOT_ID is not implemented.
  // Per-thread Vercel snapshots are preserved independently.
  return {op,orbToken,ampUrl}
}
async function credential(dir) {
  insist(dir?.startsWith('/'),'Invalid credential mount.')
  const token=(await readFile(join(dir,'vercel-token'),'utf8')).replace(/\r?\n$/,'')
  insist(token.length>0 && !/\s/.test(token),'Invalid external Vercel token.')
  return token
}
export function vercelClient(c, token, sdk={Sandbox,APIError}, fetcher=fetch) {
  const auth={teamId:c.teamId,projectId:c.projectId,token}
  const signal=AbortSignal.timeout(250_000)
  return {
    async find() {
      try { return await sdk.Sandbox.get({...auth,name:c.name,resume:false,signal}) }
      catch(e){if(e instanceof sdk.APIError && e.response.status===404)return null;throw e}
    },
    async create(owner) {
      const repo='daemon.orb-image'
      const url=new URL('https://api.vercel.com/v1/vcr/repository/'+repo+'/images')
      url.searchParams.set('teamId',c.teamId);url.searchParams.set('projectId',c.projectId)
      const res=await fetcher(url,{headers:{Authorization:'Bearer '+token},redirect:'error',signal})
      insist(res.ok && (await res.json()).images?.some(x=>x.status==='ready'&&x.kind==='manifest'&&x.manifestDigest===c.digest),'Configured Vercel image is unavailable.')
      return sdk.Sandbox.create({...auth,name:c.name,image:repo+'@'+c.digest,resources:{vcpus:2},timeout:40*60_000,persistent:true,snapshotExpiration:30*24*60*60_000,keepLastSnapshots:{count:1,expiration:30*24*60*60_000,deleteEvicted:true},tags:{northflankProviderOwner:owner},signal})
    }
  }
}
function owned(box,c) {
  insist(box.name===c.name,'Sandbox name mismatch.')
  const tag=box.tags?.northflankProviderOwner
  if(c.legacyCreatedAt!==undefined) {
    insist(Number(box.createdAt)===c.legacyCreatedAt && (!tag || tag===c.owner),'Existing Orb identity mismatch; refusing operations.')
    return
  }
  insist(tag===c.owner,'Foreign sandbox: refusing all operations.')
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
    args: ['-c', 'test "$(id -un)" = user && test "$HOME" = /home/user && test -n "$ORB_TOKEN" && exec flock --nonblock --conflict-exit-code 0 --no-fork /home/user/.amp-orb-bootstrap.lock amp orb bootstrap'],
    env: { HOME: '/home/user', USER: 'user', LOGNAME: 'user', ORB_TOKEN: job.orbToken, ...(job.ampUrl ? { AMP_URL: job.ampUrl } : {}) }, sudo: false, detached: true })
}
export async function handle(c, job, cloud) {
  let box = await cloud.find()
  if (box) owned(box, c)
  if (!box && job.op !== 'spawn') return
  if (!box) {
    // Create-only; a racing or ambiguous create fails closed, never adopts a foreign sandbox.
    insist(c.legacyCreatedAt === undefined, 'Existing migrated Orb is missing; refusing replacement.')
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
  const c=configFor(process.env)
  await handle(c,readJob(process.env,c),vercelClient(c,await credential(process.env.CREDENTIALS_DIRECTORY)))
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(e=>{console.error(e instanceof GuardError?e.message:e instanceof APIError?'Vercel request failed (HTTP '+e.response.status+').':'Provider operation failed; inspect the scoped service.');process.exitCode=1})
}

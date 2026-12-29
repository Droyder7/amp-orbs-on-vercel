import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile, stat, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { APIError, Sandbox } from '@vercel/sandbox'
import { readConfig, readJob, dispatch, ledger, credential, safeError, vercelClient } from '../pilot.mjs'

const env = { REDU_ALLOWED_ORB: 'amp-test-orb', REDU_TEAM_ID: 'team_fixture', REDU_PROJECT_ID: 'prj_fixture', REDU_IMAGE_DIGEST: 'sha256:' + 'a'.repeat(64) }
const c = readConfig(env)
const secret = () => randomUUID()
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'redu-pilot-test-'))
  t.after(() => rm(dir, { recursive: true, force: true })); return dir
}
function job(op) { return readJob({ ORB_ID: c.orb, ORB_OPERATION: op, ORB_TOKEN: secret() }, c) }
function cloud() {
  const calls = []
  const api = {
    box: null, calls, async find() { calls.push('find'); return api.box },
    async create(owner) {
      calls.push('create')
      return api.box = { name: c.name, tags: { reduPilotOwner: owner }, status: 'running', runs: [],
        async runCommand(x) { calls.push('run'); this.status = 'running'; this.runs.push(x); return { exitCode: 0 } },
        async stop() { calls.push('stop'); this.status = 'stopped'; this.currentSnapshotId = 'fixture-snap' },
        async listSnapshots() { calls.push('listOwned'); return [{ id: this.currentSnapshotId, status: 'created' }] },
        async delete(x) { assert.deepEqual(x, { deleteOrphanSnapshots: true }); calls.push('deleteOwned'); api.box = null } }
    },
  }
  return api
}
test('auth is explicit; no defaults, OIDC, control token, generic credentials or multi-Orb selectors', () => {
  for (const key of Object.keys(env)) assert.throws(() => readConfig({ ...env, [key]: undefined }))
  for (const key of ['VERCEL_OIDC_TOKEN', 'VERCEL_TOKEN', 'VERCEL_ENV', 'VERCEL_CONTROL_TOKEN']) assert.throws(() => readConfig({ ...env, [key]: secret() }))
  for (const orb of ['*', 'amp-a,amp-b', '../amp-test', 'production', 'amp-a\n']) assert.throws(() => readConfig({ ...env, REDU_ALLOWED_ORB: orb }))
  assert.notEqual(c.name, c.orb)
})
test('rejects unapproved job, image snapshot clone, custom type or server; no Vercel calls', () => {
  const good = { ORB_OPERATION: 'spawn', ORB_ID: c.orb, ORB_TOKEN: secret() }
  for (const change of [{ ORB_ID: 'amp-another' }, { ORB_OPERATION: 'restart' }, { ORB_TOKEN: '' }, { ORB_SNAPSHOT_ID: 'production' }, { ORB_TYPE: 'extra' }, { AMP_URL: 'https://example.invalid' }]) {
    assert.throws(() => readJob({ ...good, ...change }, c))
  }
})
test('real SDK get uses explicit credentials and project; 404 is absence, 403 is not', async () => {
  for (const status of [404, 403]) {
    const token = secret()
    const requests = []
    const stub = async (url, options) => {
      requests.push(String(url))
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + token)
      return Response.json({ error: { code: status === 404 ? 'not_found' : 'forbidden', message: 'fixture' } }, {status})
    }
    const scoped = vercelClient(c, token, { APIError, Sandbox: {get: p => Sandbox.get({ ...p, fetch: stub })} })
    if (status === 404) assert.equal(await scoped.find(), null)
    else await assert.rejects(scoped.find(), e => e.response.status === 403)
    assert.ok(requests[0].includes(c.name) && requests[0].includes(c.projectId) && requests[0].includes(c.teamId))
  }
})
test('resolve only the exact ready digest; create once with pinned resource policy', async () => {
  const token = secret(), owner = secret(), requests = []
  const fake = { create: async x => { requests.push(x); return {} } }
  for (const manifestDigest of ['wrong', c.digest]) {
    const vc = vercelClient(c, token, { Sandbox: fake, APIError }, async (url, opts) => {
      assert.equal(url.origin, 'https://api.vercel.com'); assert.equal(url.pathname, '/v1/vcr/repository/daemon.orb-image/images')
      assert.equal(url.searchParams.get('teamId'), c.teamId); assert.equal(url.searchParams.get('projectId'), c.projectId)
      assert.equal(opts.headers.Authorization, 'Bearer ' + token); assert.equal(opts.redirect, 'error')
      return Response.json({ images: [{ kind: 'manifest', status: 'ready', manifestDigest }] })
    })
    if (manifestDigest !== c.digest) await assert.rejects(vc.create(owner))
    else await vc.create(owner)
  }
  assert.equal(requests.length, 1)
  const [x] = requests
  assert.deepEqual([x.projectId, x.teamId, x.token, x.name], [c.projectId, c.teamId, token, c.name])
  assert.deepEqual(x.tags, { reduPilotOwner: owner }); assert.equal(x.image, 'daemon.orb-image@' + c.digest)
  assert.equal(x.timeout, 2400000); assert.equal(x.resources.vcpus, 2); assert.equal(x.persistent, true)
  assert.deepEqual(x.keepLastSnapshots, { count: 1, deleteEvicted: true, expiration: 2592000000 })
  assert.equal(x.snapshotExpiration, 2592000000)
})
test('one create, repeated spawn/pause/resume/delete, private durable ledger and no resurrection', async t => {
  const dir = await temp(t), state = ledger(dir), api = cloud(), first = job('spawn')
  await dispatch(c, job('pause'), state, api)
  await dispatch(c, first, state, api); await dispatch(c, first, state, api)
  const boot = api.box.runs.find(x => x.detached)
  assert.equal(boot.env.ORB_TOKEN, first.orbToken); assert.ok(!JSON.stringify(boot.args).includes(first.orbToken))
  assert.deepEqual(Object.keys(boot.env).sort(), ['HOME','ORB_TOKEN','USER']); assert.match(boot.args.at(-1), /flock/)
  assert.ok(!JSON.stringify(await state.load()).includes(first.orbToken)); assert.equal((await stat(join(dir, 'pilot.json'))).mode & 0o777, 0o600)
  await dispatch(c, job('pause'), state, api); await dispatch(c, job('pause'), state, api)
  await dispatch(c, job('spawn'), ledger(dir), api); await dispatch(c, job('delete'), state, api)
  await dispatch(c, job('delete'), state, api); await assert.rejects(dispatch(c, job('spawn'), state, api))
  assert.equal(api.calls.filter(x => x === 'create').length, 1); assert.equal(api.calls.filter(x => x === 'stop').length, 2)
  assert.equal(api.calls.filter(x => x === 'deleteOwned').length, 1)
  assert.equal((await state.load()).phase, 'deleted')
})
test('never adopts existing sandbox, even if name matches or ledger was lost', async t => {
  const state = ledger(await temp(t)), api = cloud()
  await api.create(secret()); api.calls.length = 0
  for (const op of ['spawn','pause','delete']) await assert.rejects(dispatch(c, job(op), state, api), /Ownership/)
  assert.deepEqual(api.calls, ['find','find','find'])
})
test('rechecks tag/namespace and scope after each restart, fails closed on renamed or foreign resource', async t => {
  const state = ledger(await temp(t)), api = cloud()
  await dispatch(c, job('spawn'), state, api); api.box.tags = {}; api.calls.length = 0
  await assert.rejects(dispatch(c, job('delete'), state, api), /Ownership/)
  await assert.rejects(dispatch({ ...c, teamId: 'team_other' }, job('pause'), state, api), /Ownership/)
  assert.deepEqual(api.calls, ['find'])
})
test('expired snapshot does not replace sandbox; missing resource after ambiguous create does not retry create', async t => {
  const state = ledger(await temp(t)), api = cloud()
  await dispatch(c, job('spawn'), state, api); await dispatch(c, job('pause'), state, api)
  api.box.listSnapshots = async () => []; api.calls.length = 0
  await assert.rejects(dispatch(c, job('spawn'), state, api), /snapshot/); assert.deepEqual(api.calls, ['find'])
  api.box = null; await state.save({ ...(await state.load()), phase: 'creating' })
  await assert.rejects(dispatch(c, job('spawn'), state, api), /uncertain/); assert.ok(!api.calls.includes('create'))
})
test('lost response after a successful create/delete can reconcile only owned resources', async t => {
  const state = ledger(await temp(t)), api = cloud(), create = api.create
  api.create = async owner => { await create(owner); throw new Error('lost reply') }
  await assert.rejects(dispatch(c, job('spawn'), state, api)); await dispatch(c, job('spawn'), state, api)
  const del = api.box.delete.bind(api.box)
  api.box.delete = async opts => { await del(opts); throw new Error('lost reply') }
  await assert.rejects(dispatch(c, job('delete'), state, api)); await dispatch(c, job('delete'), state, api)
  assert.equal((await state.load()).phase, 'deleted'); assert.equal(api.calls.filter(x => x === 'create').length, 1)
})
test('credential file and public errors do not echo input or raw SDK output', async t => {
  const dir = await temp(t), token = secret()
  await writeFile(join(dir, 'vercel-token'), token + '\n', {mode: 0o600})
  assert.equal(await credential(dir), token); assert.ok(!safeError(new Error(token)).includes(token))
  await writeFile(join(dir, 'vercel-token'), token + '\n' + token)
  await assert.rejects(credential(dir), e => !safeError(e).includes(token))
})
test('systemd dispatch entrypoint rejects out-of-scope job before needing credentials or network', async t => {
  const dir = await temp(t), token = secret(), path = fileURLToPath(new URL('../dispatch', import.meta.url))
  const result = spawnSync(path, [], { env: { ...env, PATH: process.env.PATH, STATE_DIRECTORY: dir,
    ORB_ID: 'amp-not-allowed', ORB_OPERATION: 'spawn', ORB_TOKEN: token }, encoding:'utf8' })
  assert.equal(result.status, 1, result.stderr); assert.match(result.stderr, /not approved/); assert.ok(!result.stderr.includes(token))
})
test('service guards and branch-only preview opt-out', async () => {
  const s = await readFile(new URL('../redu-orb-pilot.service', import.meta.url), 'utf8')
  for (const v of ['DynamicUser=yes','NoNewPrivileges=yes','MemoryMax=448M','RestartSec=30','StartLimitBurst=3','LimitCORE=0','StandardError=null','IPAccounting=yes','LoadCredential=vercel-token:']) assert.ok(s.includes(v))
  assert.ok(!s.includes('WantedBy='))
  const v = JSON.parse(await readFile(new URL('../../../vercel.json', import.meta.url), 'utf8'))
  assert.deepEqual(v.git.deploymentEnabled, { 'redu-provider-pilot': false })
  assert.equal(v.daemons['amp-orb-provider'].instances.iad1, 0)
})
test('handle with no attached session can resume only a proven stopped pilot', async t => {
  const state = ledger(await temp(t)), api = cloud()
  await dispatch(c, job('spawn'), state, api); await dispatch(c, job('pause'), state, api)
  const originalRun = api.box.runCommand
  Object.defineProperty(api.box, 'status', {configurable: true, get() { throw new Error('No active session') }})
  api.box.listSessions = async () => [{status:'running'}]
  await assert.rejects(dispatch(c, job('spawn'), state, api), /uncertain/)
  api.box.listSessions = async () => [{status:'stopped'}]
  api.box.runCommand = function (x) {
    Object.defineProperty(this, 'status', {configurable:true, value:'running', writable:true})
    return originalRun.call(this,x)
  }
  await dispatch(c, job('spawn'), state, api)
})
test('a delete received first blocks future delayed spawns, and a corrupt ledger is not treated as missing', async t => {
  const dir = await temp(t), state = ledger(dir), api = cloud()
  await dispatch(c, job('delete'), state, api); await assert.rejects(dispatch(c, job('spawn'), state, api))
  await writeFile(join(dir, 'pilot.json'), 'null'); await assert.rejects(dispatch(c, job('spawn'), state, api))
  assert.deepEqual(api.calls, ['find'])
})
test('existing production dispatch entry point remains implicit OIDC, name, resource policy and VCR lookup intact', () => {
  const loader = fileURLToPath(new URL('./legacy-loader.mjs',import.meta.url))
  const entry = fileURLToPath(new URL('../../dispatch.mjs',import.meta.url))
  const p = spawnSync(process.execPath, ['--import',loader,entry], {env:{PATH:process.env.PATH, ORB_ID:'amp-legacy-fixture',ORB_OPERATION:'spawn',ORB_TOKEN:secret()},encoding:'utf8'})
  assert.equal(p.status,0,p.stderr); assert.match(p.stdout,/legacy-oidc-vcr/); assert.match(p.stdout,/legacy-oidc-spawn/)
})

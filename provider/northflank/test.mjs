import test from 'node:test'
import assert from 'node:assert/strict'
import { configFor, handle } from './dispatch.mjs'
import { readJob } from '../redu/pilot.mjs'
const env = { REDU_TEAM_ID:'team_example', REDU_PROJECT_ID:'prj_example', REDU_IMAGE_DIGEST:'sha256:'+'a'.repeat(64), ORB_OPERATION:'spawn', ORB_TOKEN:'synthetic', NF_PROVIDER_OWNER_ID:'78b75602-1b7f-4b93-865f-5dac64ddc27e' }
const owner='78b75602-1b7f-4b93-865f-5dac64ddc27e'
const c = id => configFor({ ...env, ORB_ID:id })
function box(cfg, tag=owner) {
  return { name:cfg.name, tags:{reduPilotOwner:tag}, status:'running', currentSnapshotId:'snap', calls:[],
    async runCommand(options) { this.calls.push(options); return {exitCode:0} },
    async stop(){this.calls.push('stop');this.status='stopped'},
    async *listSnapshots(){yield {id:'snap',status:'created'}},
    async delete(o){this.calls.push(['delete',o])}
  }
}
test('different valid Amp IDs get isolated names, not production or Redu names',()=>{
  assert.equal(c('amp-one').name,'nf-pilot-one')
  assert.equal(c('amp-two').name,'nf-pilot-two')
  assert.throws(()=>c('production'))
  assert.throws(()=>c('amp-../escape'))
})
test('invalid URL or unknown operation rejected',()=>{
  assert.throws(()=>readJob({...env, ORB_ID:'amp-one', AMP_URL:'https://other.example'},c('amp-one')))
  assert.throws(()=>readJob({...env, ORB_ID:'amp-one', ORB_OPERATION:'other'},c('amp-one')))
})
test('foreign same-name sandbox is protected on every operation',async()=>{
  const cfg=c('amp-one'); const b=box(cfg,'foreign')
  for (const op of ['spawn','pause','delete']) await assert.rejects(handle(cfg,{op},{find:async()=>b}),/Foreign/)
  assert.deepEqual(b.calls,[])
})
test('separate Orb lifecycles and remote ownership survive provider restart',async()=>{
  const saved=new Map()
  const cloud=cfg=>({find:async()=>saved.get(cfg.name),create:async o=>{assert.equal(o,owner);const b=box(cfg,o);saved.set(cfg.name,b);return b}})
  const a=c('amp-one'), b=c('amp-two')
  for(const cfg of [a,b]) await handle(cfg,{op:'spawn',orbToken:'synthetic'},cloud(cfg))
  assert.equal(saved.size,2)
  await handle(a,{op:'pause'},cloud(a));assert.equal(saved.get(a.name).status,'stopped')
  await handle(a,{op:'spawn',orbToken:'synthetic'},cloud(a))
  await handle(b,{op:'delete'},cloud(b));assert.ok(saved.get(b.name).calls.some(x=>Array.isArray(x)&&x[0]==='delete'))
  assert.ok(saved.get(a.name).calls.every(x=>!Array.isArray(x)))
})
test('missing expired snapshot never overwrites an existing stopped sandbox',async()=>{
  const cfg=c('amp-one'),b=box(cfg);b.status='stopped';b.listSnapshots=async function*(){}
  await assert.rejects(handle(cfg,{op:'spawn',orbToken:'synthetic'},{find:async()=>b}),/No resumable/)
  assert.deepEqual(b.calls,[])
})
test('pause and delete never create unknown sandboxes',async()=>{
  const cfg=c('amp-one');for(const op of ['pause','delete']) await handle(cfg,{op},{find:async()=>null,create:async()=>{throw Error('unexpected create')}})
})
test('guest launch uses default user, real home and environment, without a login shell or sudo',async()=>{
  const cfg=c('amp-one'),b=box(cfg)
  await handle(cfg,{op:'spawn',orbToken:'synthetic-only'},{find:async()=>b})
  const launch=b.calls[1]
  assert.equal(launch.sudo,false);assert.equal(launch.cmd,'/bin/bash')
  assert.equal(launch.args[0],'-c');assert.ok(launch.args[1].includes('/home/user/.redu-orb-bootstrap.lock'))
  assert.equal(launch.env.HOME,'/home/user');assert.equal(launch.env.ORB_TOKEN,'synthetic-only')
  assert.ok(!launch.args.join(' ').includes('synthetic-only'))
})
test('missing or invalid provider ownership configuration is rejected',()=>{
  assert.throws(()=>configFor({...env, ORB_ID:'amp-one',NF_PROVIDER_OWNER_ID:''}))
  assert.throws(()=>configFor({...env, ORB_ID:'amp-one',NF_PROVIDER_OWNER_ID:'other'}))
})

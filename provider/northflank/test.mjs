import test from 'node:test'
import assert from 'node:assert/strict'
import { configFor,readJob,handle,vercelClient } from './dispatch.mjs'
const owner='78b75602-1b7f-4b93-865f-5dac64ddc27e', legacyTime=1700000000000
const env={NF_VERCEL_TEAM_ID:'team_test',NF_VERCEL_PROJECT_ID:'prj_test',NF_ORB_IMAGE_DIGEST:'sha256:'+'a'.repeat(64),NF_PROVIDER_OWNER_ID:owner,NF_LEGACY_ORBS_JSON:JSON.stringify({'amp-legacy':legacyTime}),ORB_OPERATION:'spawn',ORB_TOKEN:'synthetic'}
const cfg=id=>configFor({...env,ORB_ID:id})
function box(c,tag=owner,createdAt=legacyTime){return {name:c.name,tags:tag?{northflankProviderOwner:tag}:{},createdAt:new Date(createdAt),status:'running',currentSnapshotId:'snap-existing',calls:[],async runCommand(o){this.calls.push(o);return {exitCode:0}},async stop(){this.calls.push('stop');this.status='stopped'},async *listSnapshots(){yield {id:'snap-existing',status:'created'}},async delete(o){this.calls.push(['delete',o])}}}
test('original Amp IDs map unchanged, external namespace cannot be adopted',()=>{
  assert.equal(cfg('amp-legacy').name,'amp-legacy');assert.equal(cfg('amp-new').name,'amp-new')
  assert.throws(()=>cfg('nf-pilot-legacy'));assert.throws(()=>cfg('amp-../escape'))
})
test('missing, malformed, or invalid legacy inventory fails closed',()=>{
  for(const raw of ['', '[]', '{"nf-pilot-old":1}', '{"amp-old":"1"}']) assert.throws(()=>configFor({...env,ORB_ID:'amp-one',NF_LEGACY_ORBS_JSON:raw}))
})
test('legacy without tag resumes exact old sandbox and snapshot, no creation or replacement',async()=>{
  const c=cfg('amp-legacy'),b=box(c,null);b.status='stopped'
  await handle(c,{op:'spawn',orbToken:'synthetic'},{find:async()=>b,create:async()=>{throw Error('unexpected create')}})
  assert.equal(b.calls.length,2);assert.equal(b.calls[1].sudo,false);assert.equal(b.currentSnapshotId,'snap-existing')
  assert.ok(b.calls.every(x=>!Array.isArray(x)))
})
test('same legacy name with different creation time or foreign tag fails closed on all operations',async()=>{
  const c=cfg('amp-legacy')
  for(const b of [box(c,null,legacyTime+1),box(c,'foreign')]){
    for(const op of ['spawn','pause','delete'])await assert.rejects(handle(c,{op},{find:async()=>b}),/identity mismatch/)
    assert.deepEqual(b.calls,[])
  }
})
test('missing legacy sandbox never gets recreated',async()=>{
  await assert.rejects(handle(cfg('amp-legacy'),{op:'spawn'},{find:async()=>null,create:async()=>{throw Error('unexpected create')}}),/refusing replacement/)
})
test('untracked existing names require correct ownership tag',async()=>{
  const c=cfg('amp-other'),b=box(c,null)
  for(const op of ['spawn','pause','delete'])await assert.rejects(handle(c,{op},{find:async()=>b}),/Foreign/)
  assert.deepEqual(b.calls,[])
})
test('new Orbs create with stable owner and correct name, repeated operations stay separate',async()=>{
  const db=new Map(),api=c=>({find:async()=>db.get(c.name),create:async o=>{assert.equal(o,owner);const b=box(c,o);db.set(c.name,b);return b}})
  const a=cfg('amp-new-a'),b=cfg('amp-new-b')
  for(const c of [a,b])await handle(c,{op:'spawn',orbToken:'synthetic'},api(c))
  await handle(a,{op:'pause'},api(a));assert.equal(db.get(a.name).status,'stopped')
  await handle(a,{op:'spawn',orbToken:'synthetic'},api(a))
  await handle(b,{op:'delete'},api(b));assert.ok(db.get(b.name).calls.some(x=>Array.isArray(x)&&x[0]==='delete'))
  assert.ok(db.get(a.name).calls.every(x=>!Array.isArray(x)))
})
test('expired stopped snapshot never causes replacement',async()=>{
  const c=cfg('amp-legacy'),b=box(c,null);b.status='stopped';b.listSnapshots=async function*(){}
  await assert.rejects(handle(c,{op:'spawn'},{find:async()=>b}),/No resumable/)
  assert.deepEqual(b.calls,[])
})
test('non-sudo bootstrap preserves token and home, never passes token in argv',async()=>{
  const c=cfg('amp-new'),b=box(c)
  await handle(c,{op:'spawn',orbToken:'synthetic-only'},{find:async()=>b})
  const launch=b.calls[1];assert.equal(launch.sudo,false);assert.equal(launch.cmd,'/bin/bash');assert.equal(launch.args[0],'-c');assert.equal(launch.env.HOME,'/home/user');assert.equal(launch.env.ORB_TOKEN,'synthetic-only');assert.ok(!launch.args.join(' ').includes('synthetic-only'))
})
test('invalid job/server rejected; project-cache metadata ignored like original provider',()=>{
  const c=cfg('amp-new'),e={...env,ORB_ID:c.name}
  assert.throws(()=>readJob({...e,AMP_URL:'https://other.example'},c));assert.throws(()=>readJob({...e,ORB_OPERATION:'invalid'},c))
  assert.equal(readJob({...e,ORB_SNAPSHOT_ID:'snapshot-cache',ORB_TYPE:'custom'},c).op,'spawn')
})
test('explicit Vercel credentials, read-only lookup and pinned image creation',async()=>{
  const c=cfg('amp-new');let looked,created,request
  class FakeError extends Error{}
  const sdk={APIError:FakeError,Sandbox:{async get(o){looked=o;return null},async create(o){created=o;return box(c,o.tags.northflankProviderOwner)}}}
  const api=vercelClient(c,'synthetic-token',sdk,async(url,o)=>{request={url,o};return {ok:true,json:async()=>({images:[{status:'ready',kind:'manifest',manifestDigest:c.digest}]})}})
  await api.find();assert.equal(looked.resume,false);assert.equal(looked.projectId,c.projectId);assert.equal(looked.name,c.name)
  await api.create(owner);assert.equal(created.image,'daemon.orb-image@'+c.digest);assert.equal(created.projectId,c.projectId);assert.equal(created.tags.northflankProviderOwner,owner);assert.equal(request.o.redirect,'error')
})
test('pause or delete unknown name never creates new sandbox',async()=>{
  for(const op of ['pause','delete'])await handle(cfg('amp-new'),{op},{find:async()=>null,create:async()=>{throw Error('unexpected create')}})
})

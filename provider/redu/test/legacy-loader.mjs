// Offline-only module wiring for the unchanged production entry point.
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
globalThis.fetch = async (url, init) => {
  assert.equal(url.hostname, 'api.vercel.com')
  assert.equal(url.searchParams.get('teamId'), 'team_fixture')
  assert.equal(url.searchParams.get('projectId'), 'prj_fixture')
  assert.match(init.headers.Authorization, /^Bearer \w+\./)
  console.log('legacy-oidc-vcr')
  return Response.json({images:[{status:'ready',kind:'manifest',createdAt:'2001-01-01',manifestDigest:'sha256:'+'b'.repeat(64)}]})
}
const fakeOidc = `export async function getVercelOidcToken(){
  return 'fixture.'+Buffer.from(JSON.stringify({owner_id:'team_fixture',project_id:'prj_fixture'})).toString('base64url')+'.test'
}`
const fakeSandbox = `import assert from 'node:assert/strict'
export class APIError extends Error {}
function noAuth(p){ for(const key of ['token','projectId','teamId']) assert.ok(!(key in p)) }
export const Snapshot = {}
export const Sandbox = { get: async p => { noAuth(p); assert.equal(p.resume,false); const e=new APIError(); e.response={status:404}; throw e },
 getOrCreate: async p => { noAuth(p); assert.equal(p.name,'amp-legacy-fixture'); assert.equal(p.resources.vcpus,2); assert.equal(p.timeout,2400000);
 assert.equal(p.image,'daemon.orb-image@sha256:'+'b'.repeat(64)); console.log('legacy-oidc-spawn'); return {runCommand:async()=>({exitCode:0})} } }`
registerHooks({resolve(spec,ctx,next){
  if(spec==='@vercel/sandbox'||spec==='@vercel/oidc') return {url:'data:text/javascript,'+encodeURIComponent(spec==='@vercel/oidc'?fakeOidc:fakeSandbox),shortCircuit:true}
  return next(spec,ctx)
}})

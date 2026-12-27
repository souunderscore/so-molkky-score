import test from 'node:test';
import assert from 'node:assert/strict';
import {FirebaseControlStore} from './firebase-store.mjs';
const env={FIREBASE_WEB_API_KEY:'key',FIREBASE_PROJECT_ID:'test',DATABASE_URL:'https://test.firebasedatabase.app',DB_SERVICE_CONFIG:JSON.stringify({uid:'service',email:'s@test.invalid',password:'synthetic'})};
function fixture(){
  let auth=0,db=0;const cache={entry:null},statuses=[],tokens=[];
  const fake=async(url,opts)=>{
    if(url.startsWith('https://identitytoolkit')){
      auth++;return Response.json({localId:'service',idToken:'token-'+auth,expiresIn:'3600'});
    }
    db++;tokens.push(new URL(url).searchParams.get('auth'));
    const status=statuses.shift()||200;
    return new Response('null',{status,headers:{etag:'"1"'}});
  };
  return {cache,statuses,tokens,get auth(){return auth;},get db(){return db;},store:(e=env)=>new FirebaseControlStore(e,fake,'control',null,cache)};
}
test('completed Firebase token is reused across requests and child stores',async()=>{
  const f=fixture();await f.store().read();await f.store().at('rooms/one').read();await f.store().read();
  assert.equal(f.auth,1);assert.equal(f.db,3);assert.deepEqual(f.tokens,['token-1','token-1','token-1']);
});
test('expired tokens and changed configuration cause fresh authentication',async()=>{
  const f=fixture();await f.store().read();f.cache.entry.expiresAt=Date.now()-1;await f.store().read();
  const other={...env,DB_SERVICE_CONFIG:JSON.stringify({uid:'service',email:'s@test.invalid',password:'rotated'})};
  await f.store(other).read();assert.equal(f.auth,3);
});
test('401 refreshes a revoked cached token once; 403 is not retried',async()=>{
  const f=fixture();await f.store().read();f.statuses.push(401,200);await f.store().read();assert.equal(f.auth,2);assert.deepEqual(f.tokens,['token-1','token-1','token-2']);
  f.statuses.push(403);await assert.rejects(f.store().read(),e=>e.message==='DB_PERMISSION_DENIED'&&e.upstreamStatus===403&&e.stage==='firebase.db.read');assert.equal(f.auth,2);
  f.statuses.push(401,401);await assert.rejects(f.store().read(),/DB_PERMISSION_DENIED/);assert.equal(f.auth,3);
});
test('auth and database HTTP failures expose only sanitized stage and status',async()=>{
  let fake=async()=>new Response('private provider message',{status:429});
  await assert.rejects(new FirebaseControlStore(env,fake).read(),e=>e.message==='SERVICE_AUTH_FAILED'&&e.stage==='firebase.auth'&&e.upstreamStatus===429&&!e.message.includes('private'));
  const f=fixture();f.statuses.push(503);
  await assert.rejects(f.store().read(),e=>e.message==='DB_UNAVAILABLE'&&e.stage==='firebase.db.read'&&e.upstreamStatus===503);
});
test('unknown write outcome is never retried at the storage transport layer',async()=>{
  const f=fixture();f.statuses.push(200,503);await assert.rejects(f.store().mutate(()=>({state:{n:1},reply:true})),e=>e.message==='COMMIT_UNKNOWN'&&e.stage==='firebase.db.write'&&e.upstreamStatus===503);
  assert.equal(f.db,2);assert.equal(f.auth,1);
});

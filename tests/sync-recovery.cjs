const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const {webcrypto}=require('node:crypto');
const source=fs.readFileSync(path.join(__dirname,'..','stream-client.js'),'utf8');
function fixture(){
  const storage=new Map(),timers=new Map(),delays=[],window={};let seq=0;
  const ctx={window,URL,URLSearchParams,crypto:webcrypto,location:{href:'https://score.test/?input=test'},localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},setTimeout:(fn,ms)=>{let id=++seq;timers.set(id,fn);delays.push(ms);return id;},clearTimeout:id=>timers.delete(id)};
  vm.runInNewContext(source,ctx);
  const c=new window.MolkkyStreamClient(),calls=[];let remote={generation:1,current:{id:webcrypto.randomUUID(),version:1,json:'{"n":0}',opId:webcrypto.randomUUID()}};
  c.ready=true;c.locked=false;c.applyRemote(remote);
  const ok=(operation,body)=>{
    calls.push({operation,body});
    if(operation==='inspect')return structuredClone(remote);
    assert.equal(body.version,remote.current.version);
    remote={generation:1,current:{id:body.matchId,version:remote.current.version+1,opId:body.opId,json:body.json}};
    return structuredClone(remote);
  };
  const settle=async()=>{for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));};
  return {c,calls,storage,timers,delays,ok,settle,get remote(){return remote;},set remote(v){remote=v;},async step(){assert.equal(timers.size,1);const [id,fn]=timers.entries().next().value;timers.delete(id);fn();await settle();}};
}
test('temporary save failure retries at 1s and keeps accepting throws without extra network calls',async()=>{
  const f=fixture(),{c}=f;let first=true,failedOp;
  c.api=async(op,body)=>{if(op==='save'&&first){first=false;failedOp=body.opId;throw Error('SERVICE_UNAVAILABLE');}return f.ok(op,body);};
  c.publish({n:1},{});await f.settle();
  assert.equal(c.retrying,true);assert.equal(c.canEdit(),true);assert.equal(c.hasPending(),true);assert.deepEqual(f.delays,[1000]);
  c.publish({n:2},{});c.publish({n:3},{});await f.settle();assert.equal(f.calls.length,0);
  assert.equal(JSON.parse(f.storage.get(c.storageKey)).pending.json,'{"n":3}');
  await f.step();
  assert.deepEqual(f.calls.map(x=>x.operation),['inspect','save','save']);
  assert.equal(f.calls[1].body.opId,failedOp);assert.equal(f.remote.current.json,'{"n":3}');
  assert.equal(c.hasPending(),false);assert.equal(c.retrying,false);assert.equal(c.lastError,null);assert.equal(f.timers.size,0);
});
test('three failed retry cycles escalate even when each inspect succeeds',async()=>{
  const f=fixture(),{c}=f;let writes=0,opId;
  c.api=async(op,body)=>{if(op==='save'){writes++;opId??=body.opId;assert.equal(body.opId,opId);throw Error('SERVICE_UNAVAILABLE');}return f.ok(op,body);};
  c.publish({n:1},{});await f.settle();await f.step();await f.step();await f.step();
  assert.deepEqual(f.delays,[1000,3000,5000]);assert.equal(writes,4);assert.equal(c.retrying,false);assert.equal(c.offline,true);assert.equal(c.hasPending(),true);assert.equal(c.canEdit(),true);assert.equal(f.timers.size,0);
  c.publish({n:2},{});await f.settle();assert.equal(writes,4);
  c.api=async(op,body)=>f.ok(op,body);
  await c.reconnect();assert.equal(c.hasPending(),false);assert.equal(c.offline,false);assert.equal(f.remote.current.json,'{"n":2}');
});
test('lost successful response is acknowledged by inspect without repeating the write',async()=>{
  const f=fixture(),{c}=f;
  c.api=async(op,body)=>{const result=f.ok(op,body);if(op==='save')throw Error('network response lost');return result;};
  c.publish({n:1},{});await f.settle();assert.equal(f.remote.current.version,2);
  await f.step();assert.deepEqual(f.calls.map(x=>x.operation),['save','inspect']);assert.equal(f.remote.current.version,2);
  assert.equal(c.hasPending(),false);assert.equal(c.retrying,false);
});
test('conflict on reconnect stops retries, locks editing and preserves unsent record',async()=>{
  const f=fixture(),{c}=f;
  c.api=async(op,body)=>{if(op==='save')throw Error('SERVICE_UNAVAILABLE');return f.ok(op,body);};
  c.publish({n:1},{});await f.settle();f.remote={...f.remote,current:{...f.remote.current,version:2,opId:webcrypto.randomUUID(),json:'{"n":9}'}};
  await f.step();assert.equal(c.lastError,'SCORE_CONFLICT');assert.equal(c.locked,true);assert.equal(c.hasPending(),true);assert.equal(c.retrying,false);assert.equal(f.timers.size,0);assert.equal(f.remote.current.json,'{"n":9}');
});
test('permanent link errors are never hidden behind automatic retry',async()=>{
  const f=fixture(),{c}=f;c.api=async()=>{throw Error('LINK_DISABLED');};
  c.publish({n:1},{});await f.settle();assert.equal(c.locked,true);assert.equal(c.retrying,false);assert.equal(c.hasPending(),true);assert.equal(f.timers.size,0);
});
test('connection inspection failure retries without an outbox and clears status on success',async()=>{
  const f=fixture(),{c}=f;let first=true;c.api=async(op,body)=>{if(first){first=false;throw Error('SERVICE_UNAVAILABLE');}return f.ok(op,body);};
  await c.refresh();assert.equal(c.retrying,true);assert.equal(c.hasPending(),false);
  await f.step();assert.equal(c.retrying,false);assert.equal(c.offline,false);assert.equal(c.lastError,null);
});
test('stale inspection failure does not report reconnect after a newer save succeeds',async()=>{
  const f=fixture(),{c}=f;let rejectInspect;
  c.api=async(op,body)=>{if(op==='inspect')return new Promise((_,reject)=>{rejectInspect=reject;});return f.ok(op,body);};
  const inspect=c.refresh();c.publish({n:1},{});await f.settle();assert.equal(f.remote.current.version,2);
  rejectInspect(Error('SERVICE_UNAVAILABLE'));await inspect;
  assert.equal(c.lastError,null);assert.equal(c.retrying,false);assert.equal(f.timers.size,0);
});

test('temporary retries keep the banner hidden; exhausted retries show manual action',()=>{
  const html=fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8');
  const controls=html.slice(html.indexOf('function updateStreamControls()'),html.indexOf('async function managedNewMatch('));
  function element(){return {children:[],hidden:true,replaceChildren(){this.children=[];},append(e){this.children.push(e);},setAttribute(){}};}
  const box=element(),hint=element(),stream={active:true,retrying:true,lastError:'SERVICE_UNAVAILABLE',offline:true,storageFailed:false,locked:false,hasPending:()=>true,canEdit:()=>true,async reconnect(){stream.clicked=true;}};
  const ctx=vm.createContext({stream,updateOperationsMenu(){},openOperationsMenu(){},_streamTransition:false,document:{getElementById:id=>id==='stream-status'?box:hint,createElement:element,querySelectorAll:()=>[]}});
  vm.runInContext(controls+'\nupdateStreamControls();',ctx);
  assert.equal(box.hidden,true);assert.equal(hint.textContent,'自動再接続中…');
  stream.retrying=false;vm.runInContext('updateStreamControls()',ctx);assert.equal(box.hidden,false);
  assert.ok(box.children.some(e=>e.textContent==='再接続'));assert.ok(box.children.some(e=>e.textContent==='確認'));
  stream.locked=true;stream.offline=false;stream.lastError='SCORE_CONFLICT';stream.message='競合';vm.runInContext('updateStreamControls()',ctx);
  assert.equal(box.children[0].textContent,'競合');assert.ok(!box.children.some(e=>e.textContent==='再接続'));
});

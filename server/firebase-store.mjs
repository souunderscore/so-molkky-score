// Auth credentials are server-only. This adapter only accesses the new control
// namespace; it never reads or writes the legacy /game score.
const enc=new TextEncoder();
// Reuse only completed, short-lived tokens within a Worker isolate. Never share
// a pending fetch/Promise across requests (Workers I/O is request-scoped).
const workerFetch=(...args)=>fetch(...args);
const workerTokenCache={entry:null};
const safetyMs=60_000;
function failure(code,stage,status=null,kind=null){
  return Object.assign(new Error(code),{stage,upstreamStatus:status,failureKind:kind});
}
function networkKind(error){return ['TimeoutError','AbortError'].includes(error?.name)?'timeout':'network';}
async function cancel(response){try{await response.body?.cancel();}catch{}}

export async function readJson(response,limit=524288){
  if(!response.body)throw Error('INVALID_RESPONSE');
  const reader=response.body.getReader();let size=0,chunks=[];
  for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>limit){await reader.cancel();throw Error('RESPONSE_TOO_LARGE');}chunks.push(value);}
  const all=new Uint8Array(size);let offset=0;for(const part of chunks){all.set(part,offset);offset+=part.length;}
  return JSON.parse(new TextDecoder().decode(all));
}
export class FirebaseControlStore{
  constructor(env,fetchImpl=workerFetch,path='control',auth=null,tokenCache=fetchImpl===workerFetch?workerTokenCache:{entry:null}){
    this.env=env;this.fetch=fetchImpl;this.tokenCache=tokenCache;
    if(!env.FIREBASE_WEB_API_KEY||!env.FIREBASE_PROJECT_ID||!env.DB_SERVICE_CONFIG||!env.DATABASE_URL)throw Error('NOT_CONFIGURED');
    this.service=JSON.parse(env.DB_SERVICE_CONFIG);
    const url=new URL(env.DATABASE_URL);
    if(url.protocol!=='https:'||!url.hostname.endsWith('.firebasedatabase.app')||url.username||url.password||url.search||url.hash)throw Error('NOT_CONFIGURED');
    this.database=url.origin;this.path=path;this.auth=auth;
    // The cache is memory-only, bounded to one configuration, and is invalidated
    // by a change of credentials/project/database. Never log this key or token.
    this.tokenKey=JSON.stringify([env.FIREBASE_PROJECT_ID,env.FIREBASE_WEB_API_KEY,env.DB_SERVICE_CONFIG,this.database]);
  }
  at(path){return new FirebaseControlStore(this.env,this.fetch,path,this,this.tokenCache);}
  async idToken(){
    if(this.auth)return this.auth.idToken();
    const cached=this.tokenCache.entry;
    if(cached?.key===this.tokenKey&&cached.expiresAt>Date.now())return cached.token;
    const startedAt=Date.now();
    let r;
    try{r=await this.fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key='+encodeURIComponent(this.env.FIREBASE_WEB_API_KEY),{
      method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(12000),body:JSON.stringify({email:this.service.email,password:this.service.password,returnSecureToken:true})});}
    catch(error){throw failure('SERVICE_AUTH_FAILED','firebase.auth',null,networkKind(error));}
    if(!r.ok){await cancel(r);throw failure('SERVICE_AUTH_FAILED','firebase.auth',r.status,'http');}
    let d;try{d=await readJson(r,32768);}catch{throw failure('SERVICE_AUTH_FAILED','firebase.auth',r.status,'response');}
    if(d.localId!==this.service.uid||typeof d.idToken!=='string'||!d.idToken)throw failure('SERVICE_AUTH_FAILED','firebase.auth',r.status,'invalid_identity');
    const expiresIn=Number(d.expiresIn);
    // Missing expiry: preserve reuse within this request only, never across requests.
    if(Number.isFinite(expiresIn)&&expiresIn*1000>safetyMs){
      this.tokenCache.entry={key:this.tokenKey,token:d.idToken,expiresAt:startedAt+Math.min(expiresIn,3600)*1000-safetyMs};
    }else{
      this.requestToken=d.idToken;
    }
    return d.idToken;
  }
  invalidateToken(token){
    if(this.auth)return this.auth.invalidateToken(token);
    if(this.requestToken===token)this.requestToken=null;
    const cached=this.tokenCache.entry;
    if(cached?.key===this.tokenKey&&cached.token===token)this.tokenCache.entry=null;
  }
  async request(method,body,etag){
    const stage='firebase.db.'+({GET:'read',PUT:'write',PATCH:'patch'}[method]||'request');
    const root=this.authRoot();
    for(let attempt=0;attempt<2;attempt++){
      const token=root.requestToken||await this.idToken();
      let response;
      try{response=await this.fetch(this.database+'/stream_v1'+(this.path?'/'+this.path:'')+'.json?auth='+encodeURIComponent(token),{
        method,headers:{'Content-Type':'application/json',...(method==='PATCH'?{}:{'X-Firebase-ETag':'true'}),...(etag?{'if-match':etag}:{})},
        signal:AbortSignal.timeout(12000),...(body===undefined?{}:{body:JSON.stringify(body)})});}
      catch(error){throw failure('DB_UNAVAILABLE',stage,null,networkKind(error));}
      if(response.status===401||response.status===403){
        await cancel(response);
        // A rejected authorization did not commit a write. Refresh once on 401;
        // do not retry rule rejections (403) or unknown write outcomes here.
        if(response.status===401){this.invalidateToken(token);if(attempt===0)continue;}
        throw failure('DB_PERMISSION_DENIED',stage,response.status,'http');
      }
      return response;
    }
  }
  authRoot(){return this.auth?this.auth.authRoot():this;}
  async parseDb(response,stage){try{return await readJson(response);}catch{throw failure('DB_UNAVAILABLE',stage,response.status,'response');}}
  async read(){
    const r=await this.request('GET');if(!r.ok){await cancel(r);throw failure('DB_UNAVAILABLE','firebase.db.read',r.status,'http');}
    return await this.parseDb(r,'firebase.db.read');
  }
  async patchPaths(paths){
    const r=await this.at('').request('PATCH',paths);
    if(!r.ok){await cancel(r);throw failure('COMMIT_UNKNOWN','firebase.db.patch',r.status,'http');}
    await cancel(r);
  }
  async archiveLink(id,generation,key,record){
    // The room generation makes the whole atomic archive write fail after
    // disable or discard. A delayed request cannot recreate deleted archives.
    await this.patchPaths({['rooms/'+id+'/generation']:generation,['archives/'+id+'/'+key]:record});
  }
  async purgeLink(id){
    // Management first revokes capabilities and sets the generation to null.
    // Existing rules then permit this atomic deletion without a rules change.
    try{await this.patchPaths({['rooms/'+id]:null,['archives/'+id]:null,['control/links/'+id]:null});}
    catch(error){
      const control=await this.at('control').read();
      if(!control?.links?.[id]&&await this.at('rooms/'+id).read()===null&&await this.at('archives/'+id).read()===null)return;
      throw error;
    }
  }
  async mutate(transition){
    for(let attempt=0;attempt<6;attempt++){
      const read=await this.request('GET');if(!read.ok){await cancel(read);throw failure('DB_UNAVAILABLE','firebase.db.read',read.status,'http');}
      const etag=read.headers.get('etag');if(!etag){await read.body?.cancel();throw failure('NO_ETAG','firebase.db.read',read.status,'missing_etag');}
      const current=await this.parseDb(read,'firebase.db.read'),out=transition(structuredClone(current));
      if(out instanceof Promise)throw Error('ASYNC_TRANSITION');
      const data=out.state;if(enc.encode(JSON.stringify(data)).length>524288)throw Error('CONTROL_TOO_LARGE');
      let write;try{write=await this.request('PUT',data,etag);}catch(error){if(error.message==='DB_PERMISSION_DENIED'||error.stage==='firebase.auth')throw error;throw failure('COMMIT_UNKNOWN',error.stage||'firebase.db.write',error.upstreamStatus,error.failureKind);}
      if(write.status===412){await write.body?.cancel();continue;}
      if(!write.ok){await cancel(write);throw failure('COMMIT_UNKNOWN','firebase.db.write',write.status,'http');}
      await write.body?.cancel();return out.reply;
    }
    throw Error('CONFLICT_RETRY');
  }
}
